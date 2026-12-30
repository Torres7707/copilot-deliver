import type { AuditReport } from '../audit/index.js';
import {
  type ClarificationQuestion,
  type Stage0Verdict,
  Stage0VerdictSchema,
} from '../core/copilot-driver.js';
import { ExternalToolError } from '../core/errors.js';
import type { ParsedSpec } from '../core/spec-parser.js';
import type { EvidenceResult } from '../evidence/index.js';
import type { VerifyReport } from '../verify/index.js';
import type { AttemptedRepair } from './index.js';

export const QUESTION_COMMENT_MARKER = '<!-- copilot-deliver:question -->';

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export interface ContractConflictInfo {
  reason: string;
  rawMatch: string;
}

export interface Stage0PromptInput {
  spec: ParsedSpec;
  runId?: string;
  specPath?: string;
  priorQuestions?: ClarificationQuestion[];
  answer?: string;
}

export interface Stage1PromptInput {
  spec: ParsedSpec;
  specPath: string;
  runId?: string;
}

export interface Stage2PromptInput {
  spec: ParsedSpec;
  specPath: string;
  runId?: string;
  round: number;
  failureFeedback?: string;
  errorFingerprint?: string;
  attemptedRepairs?: AttemptedRepair[];
}

export interface Stage3VerifierPromptInput {
  spec: ParsedSpec;
  runId?: string;
  evidence: EvidenceResult;
  verifyReport: VerifyReport;
  auditReport: AuditReport;
  changedFiles: string[];
}

export interface ClarificationMarkdownInput {
  runId: string;
  input: string;
  summary: string;
  questions: ClarificationQuestion[];
  isIssue: boolean;
}

function formatAcList(spec: ParsedSpec): string {
  if (spec.acceptanceCriteria.length === 0) {
    return '- (No explicit AC-* identifiers found in spec)';
  }
  return spec.acceptanceCriteria
    .map((ac) => {
      const mode = ac.evidenceMode === 'logic' ? 'logic' : 'ui';
      const head = `- ${ac.id} [evidence mode: ${mode}]`;
      return ac.description ? `${head}: ${ac.description}` : head;
    })
    .join('\n');
}

/**
 * Framework-agnostic evidence contract per acceptance criterion mode.
 * The unit-test framework is never named here: it is read from
 * `.copilot-deliver.json` (`evidence.unit`).
 */
function buildEvidenceModeRules(specPath: string): string[] {
  const qSpecPath = shellSingleQuote(specPath);
  return [
    '### Evidence Mode Rules',
    '- An acceptance criterion listed as `[evidence mode: ui]` needs a Playwright test, a screenshot, and an axe accessibility check.',
    '- An acceptance criterion listed as `[evidence mode: logic]` needs a unit/component test written for the unit-test runner configured in `.copilot-deliver.json` (`evidence.unit`), whose FULL test title contains the token `AC-n` (for example `AC-2`), plus a machine-readable report and a coverage report produced by the configured `evidence.unit.reportCommand`.',
    '- The mode shown here is read from the frozen spec; it is declared in the spec itself with an inline tag (`[logic]`, `[evidence: logic]`, `[逻辑]`) or an `Evidence` table column. Never edit the spec to change a mode.',
    '- The evidence mode is a property of the frozen spec: never change an acceptance criterion mode, and never downgrade a `ui` criterion to `logic` to escape screenshots or axe checks.',
    '- A test whose title merely contains the token `AC-n` is **not** evidence for that criterion: its assertions must really verify the criterion wording. When a criterion is pure logic (parsing, escaping, rounding, validation), declare it `logic` in the spec and put the `AC-n` token in the title of the unit test that verifies it. Never let an unrelated, pre-existing test that happens to contain the same number stand in for the new behavior.',
    '- Use exactly one audit command: `copilot-deliver audit`. Do not invent a second, project-specific wrapper for the same check.',
    `- After the implementation, run \`copilot-deliver evidence --spec ${qSpecPath} --test-report <evidence.unit.reportPath> --coverage-report <evidence.unit.coverageReportPath>\` so the logic evidence is generated.`,
  ];
}

function formatOutOfScope(spec: ParsedSpec): string {
  if (spec.outOfScope.length === 0) {
    return '- (None listed)';
  }
  return spec.outOfScope.map((item) => `- ${item}`).join('\n');
}

export function buildStage0Prompt(input: Stage0PromptInput): string {
  const sections: string[] = [
    'Use the `deliver-spec-seams` skill to evaluate this specification before writing code.',
    'Default posture: **escalate only on blocker**. Return `status: "clear"` unless a genuine blocking ambiguity prevents writing accurate contract-backed acceptance tests.',
    '',
    `## Spec: ${input.spec.title} (${input.spec.slug})`,
    '',
    '### Acceptance Criteria',
    formatAcList(input.spec),
    '',
    '### Out of Scope',
    formatOutOfScope(input.spec),
  ];

  if (input.spec.contractSection.length > 0) {
    sections.push('', '### Contract Notes', input.spec.contractSection);
  }

  sections.push('', '### Full Specification', input.spec.raw.trim());

  if (input.priorQuestions && input.priorQuestions.length > 0) {
    sections.push('', '### Previous Clarification Questions');
    for (const q of input.priorQuestions) {
      sections.push(`- **${q.id}**: ${q.question}`);
    }
  }

  if (input.answer !== undefined) {
    sections.push('', '### Human Answer', input.answer.trim());
  }

  sections.push(
    '',
    '## Required Output Format',
    'Respond with a single JSON object (optionally inside a ```json fenced block) matching:',
    '```json',
    JSON.stringify(
      {
        status: 'clear',
        summary: 'Concise summary of readiness or blocker',
        blindspots: [],
        risks: [],
      },
      null,
      2,
    ),
    '```',
    'If blocked on missing/ambiguous requirements, set `status` to `"needs_clarification"` and include `questions` with `{ id, question, options: [{ label, value, recommended? }], reason? }`.',
    'If a frozen backend/schema contract directly conflicts with the spec, output `CONTRACT_CONFLICT: <reason>`.',
  );

  if (input.runId) {
    const qRunId = shellSingleQuote(input.runId);
    const specFlag = input.specPath ? ` --spec ${shellSingleQuote(input.specPath)}` : '';
    sections.push(
      '',
      '## Checkpoint Completion Command',
      'When finished, record your Stage 0 verdict with:',
      `- Clear: \`copilot-deliver checkpoint --run ${qRunId} --stage 0 --status clear --summary "<summary>"${specFlag}\``,
      `- Clarification needed: \`copilot-deliver checkpoint --run ${qRunId} --stage 0 --status needs_clarification --summary "<summary>" --questions-json '<json>'\``,
      `- Contract conflict: \`copilot-deliver checkpoint --run ${qRunId} --stage 0 --status contract_conflict --reason "<reason>"${specFlag}\``,
    );
  }

  return sections.join('\n');
}

export function buildStage1Prompt(input: Stage1PromptInput): string {
  const lines = [
    'Use the `deliver-implement-guard` skill for Stage 1 (failing acceptance tests).',
    `Write failing acceptance tests annotated with every acceptance criterion ID for spec \`${input.spec.slug}\` (source: \`${input.specPath}\`).`,
    '',
    'Rules:',
    '- Do NOT modify protected configuration files, schemas, or frozen verification scripts.',
    '- Do NOT skip, focus, or weaken existing tests.',
    '- If the frozen contract cannot satisfy the specification, stop immediately and output `CONTRACT_CONFLICT: <clear reason>`.',
    '',
    '### Acceptance Criteria',
    formatAcList(input.spec),
    '',
    ...buildEvidenceModeRules(input.specPath),
    '',
    '### Out of Scope',
    formatOutOfScope(input.spec),
    '',
    '### Specification',
    input.spec.raw.trim(),
  ];

  if (input.runId) {
    const qRunId = shellSingleQuote(input.runId);
    const qSpecPath = shellSingleQuote(input.specPath);
    lines.push(
      '',
      '## Checkpoint Completion Command',
      `When finished, run: \`copilot-deliver checkpoint --run ${qRunId} --stage 1 --status done --summary "<tests added>" --spec ${qSpecPath}\``,
      `If blocked by a contract conflict, run: \`copilot-deliver checkpoint --run ${qRunId} --stage 1 --status contract_conflict --reason "<reason>" --spec ${qSpecPath}\``,
    );
  }

  return lines.join('\n');
}

export function buildStage2Prompt(input: Stage2PromptInput): string {
  const sections: string[] = [
    'Use the `deliver-implement-guard` skill for Stage 2 (guarded implementation).',
    input.round === 0
      ? `Implement the minimal production changes required to satisfy \`${input.spec.slug}\` (source: \`${input.specPath}\`) and make all verification and anti-cheat audit checks pass.`
      : `Repair round ${input.round}: fix the failing verification or audit checks below for \`${input.spec.slug}\` without weakening tests or editing protected paths.`,
    '',
    'Rules:',
    '- Keep changes minimal and strictly scoped to the acceptance criteria.',
    '- Never weaken lint, tsconfig, retry settings, or test assertions.',
    '- Never read, log, or commit `.env*` files.',
    '- If the frozen contract is incompatible with the required behavior, stop immediately and output `CONTRACT_CONFLICT: <clear reason>`.',
    '',
    '### Acceptance Criteria',
    formatAcList(input.spec),
    '',
    ...buildEvidenceModeRules(input.specPath),
    '',
    '### Out of Scope',
    formatOutOfScope(input.spec),
  ];

  if (input.round > 0 && input.failureFeedback) {
    sections.push('', '### Current Failure Output');
    if (input.errorFingerprint) {
      sections.push(`Fingerprint: \`${input.errorFingerprint}\``);
    }
    sections.push('```text', input.failureFeedback.trim(), '```');
  }

  if (input.attemptedRepairs && input.attemptedRepairs.length > 0) {
    sections.push('', '### Prior Repair Attempts');
    for (const repair of input.attemptedRepairs) {
      sections.push(`- Round ${repair.round} (\`${repair.fingerprint}\`): ${repair.summary}`);
    }
  }

  if (input.runId) {
    const qRunId = shellSingleQuote(input.runId);
    const qSpecPath = shellSingleQuote(input.specPath);
    sections.push(
      '',
      '## Checkpoint Completion Command',
      `When finished, run: \`copilot-deliver checkpoint --run ${qRunId} --stage 2 --status done --summary "<summary>" --spec ${qSpecPath}\``,
      `If blocked by a contract conflict, run: \`copilot-deliver checkpoint --run ${qRunId} --stage 2 --status contract_conflict --reason "<reason>" --spec ${qSpecPath}\``,
    );
  }

  return sections.join('\n');
}

export function buildStage3VerifierPrompt(input: Stage3VerifierPromptInput): string {
  const verifySummary = input.verifyReport.stages.map(
    (stage) =>
      `- ${stage.name}: ${stage.skipped ? 'skipped' : stage.passed ? 'passed' : 'failed'} (exit ${stage.exitCode})`,
  );
  const auditSummary = `mode=${input.auditReport.mode}, ok=${input.auditReport.ok}, findings=${input.auditReport.findings.length}, activeWaivers=${input.auditReport.activeWaivers.length}`;

  return [
    'You are the independent `deliver-verifier` agent performing a single end-of-run review.',
    'STRICT READ-ONLY MODE: Do NOT edit, write, create, or delete files, and do NOT execute shell commands.',
    '',
    `## Spec: ${input.spec.title} (${input.spec.slug})`,
    '',
    '### Acceptance Criteria',
    formatAcList(input.spec),
    '',
    '### Evidence Modes',
    '- A `ui` acceptance criterion is backed by a Playwright test, a screenshot with a recorded SHA-256, and an axe report with 0 violations.',
    '- For every criterion, open the source of the bound test and confirm its **assertions** verify the criterion wording (matching keywords of the requirement). A passing test whose title only carries the `AC-n` number is not evidence: report it as `UNVERIFIED` and reject approval.',
    '- A `logic` acceptance criterion is backed by a unit/component test whose full test title contains the token `AC-n` (written for the unit-test runner configured in `.copilot-deliver.json`) and by a coverage report that meets the configured thresholds.',
    '- A `logic` acceptance criterion without coverage evidence is **not verified**: mark it `UNVERIFIED` and reject approval.',
    '',
    '### Out of Scope',
    formatOutOfScope(input.spec),
    '',
    '### Evidence Table',
    input.evidence.markdownTable.trim(),
    '',
    '### Deterministic Verify Summary',
    ...(verifySummary.length > 0 ? verifySummary : ['- (No verify stages reported)']),
    '',
    '### Anti-Cheat Audit Summary',
    `- ${auditSummary}`,
    '',
    '### Changed Files',
    ...(input.changedFiles.length > 0
      ? input.changedFiles.map((entry) => `- ${entry}`)
      : ['- (No pending uncommitted entries)']),
    '',
    'Provide a concise independent assessment covering: (1) AC completeness and edge cases, (2) out-of-scope discipline, (3) any remaining residual risks for the human reviewer.',
    'For every acceptance criterion, open the source of the bound test and verify that its assertions really cover the criterion wording (the requirement keywords must appear in the assertions). A criterion whose evidence is only an unrelated pre-existing test that happens to contain the same `AC-n` number must be reported as `UNVERIFIED`.',
    'End your response with an explicit verdict line: `Verdict: APPROVE` or `Verdict: CHANGES_REQUESTED` (or JSON `{ "verdict": "APPROVE" | "CHANGES_REQUESTED" }`).',
  ].join('\n');
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) {
        start = i;
      }
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return candidates;
}

export function extractJsonFromOutput(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ExternalToolError('Expected JSON output from Copilot, received empty output');
  }

  const direct = tryParseJson(trimmed);
  if (direct.ok) {
    return direct.value;
  }

  const jsonFencedRegex = /```json\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = jsonFencedRegex.exec(trimmed)) !== null) {
    const block = match[1]?.trim();
    if (!block) {
      continue;
    }
    const parsed = tryParseJson(block);
    if (parsed.ok) {
      return parsed.value;
    }
  }

  const anyFencedRegex = /```\s*([\s\S]*?)```/g;
  while ((match = anyFencedRegex.exec(trimmed)) !== null) {
    const block = match[1]?.trim();
    if (!block) {
      continue;
    }
    const parsed = tryParseJson(block);
    if (parsed.ok) {
      return parsed.value;
    }
  }

  for (const candidate of extractBalancedJsonObjects(trimmed)) {
    const parsed = tryParseJson(candidate);
    if (parsed.ok) {
      return parsed.value;
    }
  }

  throw new ExternalToolError('Unable to extract a valid JSON payload from Copilot output');
}

export function parseStage0Verdict(raw: string): Stage0Verdict {
  const extracted = extractJsonFromOutput(raw);
  const result = Stage0VerdictSchema.safeParse(extracted);
  if (!result.success) {
    const summary = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ExternalToolError(`Invalid Stage 0 verdict JSON: ${summary}`, {
      details: { issues: result.error.issues },
    });
  }
  return result.data;
}

export function detectContractConflict(output: string): ContractConflictInfo | null {
  const markerMatch = /(?:^|\n)\s*CONTRACT_CONFLICT:\s*(.+)/i.exec(output);
  if (markerMatch && markerMatch[1]) {
    const reason = markerMatch[1].trim();
    return {
      reason: reason.length > 0 ? reason : 'Frozen contract conflict reported',
      rawMatch: markerMatch[0].trim(),
    };
  }

  try {
    const parsed = extractJsonFromOutput(output);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record.status === 'contract_conflict') {
        const rawReason = record.reason ?? record.message ?? record.summary;
        const reason =
          typeof rawReason === 'string' && rawReason.trim().length > 0
            ? rawReason.trim()
            : 'Frozen contract conflict reported';
        return {
          reason,
          rawMatch: JSON.stringify(record),
        };
      }
    }
  } catch {
    // Non-JSON output without CONTRACT_CONFLICT marker means no contract conflict.
  }

  return null;
}

export function formatClarificationMarkdown(input: ClarificationMarkdownInput): string {
  const lines: string[] = [
    QUESTION_COMMENT_MARKER,
    `<!-- copilot-deliver:run-id:${input.runId} -->`,
    '### Clarification Needed Before Implementation',
    '',
    input.summary.trim(),
    '',
  ];

  input.questions.forEach((question, index) => {
    lines.push(`**${index + 1}. ${question.question}** (\`${question.id}\`)`);
    if (question.reason) {
      lines.push(`> ${question.reason}`);
    }
    question.options.forEach((option, optionIndex) => {
      const recommendedTag = option.recommended ? ' **(Recommended)**' : '';
      lines.push(`${optionIndex + 1}. ${option.label}${recommendedTag} (\`${option.value}\`)`);
    });
    lines.push('');
  });

  if (input.isIssue) {
    lines.push(
      'Reply to this issue with your choices to resume automatically, or run:',
      `\`copilot-deliver run ${input.input} --resume ${input.runId} --answer "<your answer>"\``,
    );
  } else {
    lines.push(
      'Resume this run with:',
      `\`copilot-deliver run ${input.input} --resume ${input.runId} --answer "<your answer>"\``,
    );
  }

  return `${lines.join('\n')}\n`;
}
