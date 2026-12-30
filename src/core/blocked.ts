import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AttemptedRepair, RunStage } from './run-state.js';
import type { AcceptanceCriterion } from './spec-parser.js';

export type BlockedProblemType =
  | 'contract-conflict'
  | 'missing-requirement'
  | 'max-repair-rounds'
  | 'verification-error';

export interface BlockedDecisionOption {
  title: string;
  description: string;
  tradeoffs: string;
}

export interface BlockedReportInput {
  featureName: string;
  slug: string;
  date?: string;
  branch: string;
  stage: RunStage;
  problemType: BlockedProblemType;
  errorOutput: string;
  errorFingerprint: string;
  attemptedFixes: AttemptedRepair[];
  impactedAcs: AcceptanceCriterion[];
  optionA?: BlockedDecisionOption;
  optionB?: BlockedDecisionOption;
}

const MAX_ERROR_OUTPUT_CHARS = 4000;

function truncateErrorOutput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return '(no error output captured)';
  }
  if (trimmed.length <= MAX_ERROR_OUTPUT_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_ERROR_OUTPUT_CHARS)}\n... [truncated ${trimmed.length - MAX_ERROR_OUTPUT_CHARS} chars]`;
}

function getDefaultOptions(problemType: BlockedProblemType): {
  optionA: BlockedDecisionOption;
  optionB: BlockedDecisionOption;
} {
  switch (problemType) {
    case 'contract-conflict':
      return {
        optionA: {
          title: 'Update the frozen API/schema contract',
          description:
            'Revise the upstream schema or contract definition to match the spec, regenerate artifacts, and re-run delivery.',
          tradeoffs:
            'Unblocks full AC coverage as specified, but requires contract owner review and downstream consumer coordination.',
        },
        optionB: {
          title: 'Narrow or adjust the feature spec',
          description:
            'Scope the affected acceptance criteria to fields/behaviors already supported by the current frozen contract.',
          tradeoffs:
            'Avoids contract churn and unblocks delivery faster, but defers part of the originally requested behavior.',
        },
      };
    case 'missing-requirement':
      return {
        optionA: {
          title: 'Clarify the missing requirement in the spec',
          description:
            'Record the expected behavior and edge cases in the specification or issue thread, then resume delivery.',
          tradeoffs:
            'Produces deterministic tests and minimal rework, at the cost of a short human clarification step.',
        },
        optionB: {
          title: 'Split out ambiguous criteria as follow-up work',
          description:
            'Deliver the unambiguous subset of ACs now and move undecided criteria to a separate issue.',
          tradeoffs:
            'Ships incremental value immediately, but requires tracking follow-up scope separately.',
        },
      };
    case 'verification-error':
      return {
        optionA: {
          title: 'Fix the failing verification or evidence input',
          description:
            'Resolve the missing or failing verification/evidence artifact and re-run Stage 3 checks.',
          tradeoffs:
            'Preserves full mechanical AC traceability without weakening gates, requiring investigation of the Stage 3 output.',
        },
        optionB: {
          title: 'Review manually and document a scoped waiver',
          description:
            'Inspect the branch manually and, if justified, land an explicit time-bounded waiver in base config before retrying.',
          tradeoffs:
            'Unblocks urgent delivery, but temporarily lowers automated guarantee coverage until the waiver expires.',
        },
      };
    case 'max-repair-rounds':
    default:
      return {
        optionA: {
          title: 'Provide targeted engineering guidance and resume',
          description:
            'Diagnose the root cause behind the repeated error fingerprint, push a hint or fix on this branch, and re-run verification.',
          tradeoffs:
            'Keeps the automated pipeline moving with minimal context loss, requiring a focused human debugging pass.',
        },
        optionB: {
          title: 'Take over on the draft PR branch manually',
          description:
            'Finish the implementation directly on this draft PR branch and satisfy all checks before requesting human review.',
          tradeoffs:
            'Avoids additional agent rounds when the failure is architectural, but requires direct manual implementation time.',
        },
      };
  }
}

export function renderBlockedMarkdown(input: BlockedReportInput): string {
  const date = input.date ?? new Date().toISOString().slice(0, 10);
  const defaults = getDefaultOptions(input.problemType);
  const optionA = input.optionA ?? defaults.optionA;
  const optionB = input.optionB ?? defaults.optionB;

  const attemptedLines =
    input.attemptedFixes.length > 0
      ? input.attemptedFixes.map(
          (fix) => `- **Round ${fix.round}** (\`${fix.fingerprint}\`): ${fix.summary}`,
        )
      : ['- None (circuit breaker tripped immediately before repair rounds began).'];

  const acLines =
    input.impactedAcs.length > 0
      ? input.impactedAcs.map((ac) =>
          ac.description.length > 0 ? `- **${ac.id}**: ${ac.description}` : `- **${ac.id}**`,
        )
      : ['- None parsed from specification.'];

  return [
    `# BLOCKED: ${input.featureName}`,
    '',
    '## Context',
    '',
    `- **Feature**: ${input.featureName} (\`${input.slug}\`)`,
    `- **Date**: ${date}`,
    `- **Branch**: \`${input.branch}\``,
    `- **Stuck Stage**: \`${input.stage}\``,
    `- **Problem Type**: \`${input.problemType}\``,
    `- **Error Fingerprint**: \`${input.errorFingerprint}\``,
    '',
    '## Concrete Error Output',
    '',
    '```text',
    truncateErrorOutput(input.errorOutput),
    '```',
    '',
    '## Attempted Fixes',
    '',
    ...attemptedLines,
    '',
    '## Impacted Acceptance Criteria',
    '',
    ...acLines,
    '',
    '## Decision Options',
    '',
    `### Option A: ${optionA.title}`,
    '',
    optionA.description,
    '',
    `- **Tradeoffs**: ${optionA.tradeoffs}`,
    '',
    `### Option B: ${optionB.title}`,
    '',
    optionB.description,
    '',
    `- **Tradeoffs**: ${optionB.tradeoffs}`,
    '',
  ].join('\n');
}

export async function writeBlockedFile(
  worktreePath: string,
  input: BlockedReportInput,
): Promise<string> {
  const filePath = path.join(worktreePath, 'BLOCKED.md');
  const content = renderBlockedMarkdown(input);
  await writeFile(filePath, content, 'utf8');
  return filePath;
}
