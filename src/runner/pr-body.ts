import type { AuditReport } from '../audit/index.js';
import type { ParsedSpec } from '../core/spec-parser.js';
import type { EvidenceResult } from '../evidence/index.js';
import type { VerifyReport } from '../verify/index.js';
import type { BlockedProblemType } from './blocked.js';
import type { AttemptedRepair, RunStage } from './index.js';

export interface PrBodyInput {
  spec: ParsedSpec;
  runId: string;
  branch: string;
  baseRef: string;
  issueNumber?: number;
  stage0Summary?: string;
  evidence: EvidenceResult;
  verifyReport: VerifyReport;
  auditReport: AuditReport;
  implementerModel: string;
  verifierModel: string;
  verifierSummary: string;
}

export interface DraftBlockedPrBodyInput {
  spec: ParsedSpec;
  runId: string;
  branch: string;
  baseRef: string;
  issueNumber?: number;
  stage: RunStage;
  problemType: BlockedProblemType;
  blockerReason: string;
  errorFingerprint: string;
  attemptedRepairs: AttemptedRepair[];
  blockedFilePath: string;
}

function formatVerifySummaryLines(report: VerifyReport): string[] {
  const lines: string[] = [
    `- **Overall Verify**: ${report.ok ? 'PASS' : 'FAIL'}${report.testsRun !== undefined ? ` (${report.testsRun} test(s) run)` : ''}`,
  ];
  for (const stage of report.stages) {
    const status = stage.skipped ? 'SKIPPED' : stage.passed ? 'PASS' : 'FAIL';
    lines.push(
      `  - \`${stage.name}\`: ${status} (exit=${stage.exitCode}, ${stage.durationMs}ms)${stage.reason ? ` — ${stage.reason}` : ''}`,
    );
  }
  if (report.canary) {
    lines.push(
      `- **Negative Canary**: enabled=${report.canary.enabled}, caughtFailure=${report.canary.caughtFailure}, restored=${report.canary.restored}${report.canary.reason ? ` (${report.canary.reason})` : ''}`,
    );
  }
  return lines;
}

function formatAuditSummaryLines(report: AuditReport): string[] {
  const errorCount = report.findings.filter((f) => f.severity === 'error' && !f.waived).length;
  const lines: string[] = [
    `- **Anti-Cheat Audit**: ${report.ok ? 'PASS' : 'FAIL'} (mode=\`${report.mode}\`, configSource=\`${report.configSource}\`, findings=${report.findings.length}, unwaivedErrors=${errorCount})`,
    `- **Waivers**: ${report.activeWaivers.length} active, ${report.expiredWaivers.length} expired`,
  ];
  for (const waiver of report.activeWaivers) {
    lines.push(
      `  - Active waiver \`${waiver.id}\` (rule=\`${waiver.rule}\`, until=${waiver.until}): ${waiver.reason}`,
    );
  }
  return lines;
}

export function buildPrBody(input: PrBodyInput): string {
  const screenshotCount = input.evidence.manifest.entries.reduce(
    (sum, entry) => sum + entry.screenshots.length,
    0,
  );
  const summaryLines = [
    '## Minimal Visual Summary',
    '',
    `- **Feature**: ${input.spec.title} (\`${input.spec.slug}\`)`,
    `- **Run ID**: \`${input.runId}\``,
    `- **Branch**: \`${input.branch}\` -> \`${input.baseRef}\``,
    ...(input.issueNumber !== undefined ? [`- **Issue**: Closes #${input.issueNumber}`] : []),
    `- **Evidence Summary**: ${input.evidence.manifest.summary.verified}/${input.evidence.manifest.summary.total} AC verified, ${screenshotCount} screenshot(s) stamped`,
    `- **Commit SHA**: \`${input.evidence.manifest.commitSha}\``,
  ];
  if (input.stage0Summary) {
    summaryLines.push(`- **Stage 0 Check**: ${input.stage0Summary}`);
  }

  return [
    ...summaryLines,
    '',
    '## Acceptance Criteria Traceability',
    '',
    input.evidence.markdownTable.trim(),
    '',
    '## Independent Verifier Review',
    '',
    `- **Implementer Model**: \`${input.implementerModel.trim() || '(not configured)'}\``,
    `- **Verifier Model**: \`${input.verifierModel.trim() || '(not configured)'}\` (fresh context, read-only, clean tree confirmed)`,
    '',
    input.verifierSummary.trim() || '(Verifier returned an empty summary.)',
    '',
    '## Verify & Anti-Cheat Audit Summary',
    '',
    ...formatVerifySummaryLines(input.verifyReport),
    ...formatAuditSummaryLines(input.auditReport),
    '',
    '## Merge Danger Checklist',
    '',
    '- [ ] Review AC evidence table and stamped screenshots for visual regressions',
    '- [ ] Confirm no unauthorized protected-path edits or unexpected waivers',
    '- [ ] Confirm changes stay strictly within spec scope (no unrequested behavior)',
    '- [ ] Confirm required CI checks and CODEOWNERS reviews are green',
    '- [ ] Merge manually after review (auto-merge is intentionally disabled)',
    '',
  ].join('\n');
}

export function buildDraftBlockedPrBody(input: DraftBlockedPrBodyInput): string {
  const repairLines =
    input.attemptedRepairs.length > 0
      ? input.attemptedRepairs.map(
          (repair) => `- Round ${repair.round} (\`${repair.fingerprint}\`): ${repair.summary}`,
        )
      : ['- None (blocked immediately before repair rounds).'];

  return [
    '## Delivery Blocked — Human Decision Required',
    '',
    `- **Feature**: ${input.spec.title} (\`${input.spec.slug}\`)`,
    `- **Run ID**: \`${input.runId}\``,
    `- **Branch**: \`${input.branch}\` -> \`${input.baseRef}\``,
    ...(input.issueNumber !== undefined ? [`- **Related Issue**: #${input.issueNumber}`] : []),
    `- **Stuck Stage**: \`${input.stage}\``,
    `- **Problem Type**: \`${input.problemType}\``,
    `- **Error Fingerprint**: \`${input.errorFingerprint}\``,
    `- **Details**: See \`BLOCKED.md\` committed on this branch (\`${input.blockedFilePath}\`)`,
    '',
    '### Reason',
    '',
    input.blockerReason,
    '',
    '### Attempted Repairs',
    '',
    ...repairLines,
    '',
    '### Next Step',
    '',
    'Review Options A and B in `BLOCKED.md`, decide the path forward, and either resume or take over this draft PR branch. Merging remains human-gated.',
    '',
  ].join('\n');
}
