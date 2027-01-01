import { assertReportPayloadClean, invalidInput } from './review-report-guard.js';
import {
  computeReview,
  normalizeAcs,
  renderAcRows,
  reportHasIncompleteAcEvidence,
} from './review-report-ac.js';
import type { RepairReverifyInput, RepairReverifyReport } from './review-report-types.js';

// ---------------------------------------------------------------------------
// Repair re-verification report
// ---------------------------------------------------------------------------

export function buildRepairReverifyReport(input: RepairReverifyInput): RepairReverifyReport {
  assertReportPayloadClean(input);
  if (!Number.isSafeInteger(input.round) || input.round < 1) {
    invalidInput('Re-verify round must be a positive integer');
  }
  const repair = input.repair;
  if (repair.kind !== 'repair_input' || repair.repairInputOnly !== true || repair.recommendedStepAction !== 'request_repair') {
    invalidInput('Repair re-verify requires repair input derived from a chat opinion');
  }
  if (
    repair.worktreeKey !== input.worktreeKey ||
    repair.runId !== input.runId ||
    repair.scope !== input.scope
  ) {
    invalidInput('Repair input belongs to a different run/scope');
  }
  if (
    !Number.isSafeInteger(repair.previous.round) ||
    repair.previous.round < 1 ||
    !Number.isSafeInteger(input.old.round) ||
    input.old.round < 1
  ) {
    invalidInput('Repair input carries an invalid previous round');
  }
  if (repair.previous.round !== input.old.round || repair.previous.commitSha !== input.old.commitSha) {
    invalidInput('Repair input is for a stale round or commit; old opinions are historical only');
  }
  if (repair.round > input.round || input.old.round >= input.round) {
    invalidInput('Re-verify round must be newer than the opinion it addresses');
  }
  if (input.fixed.commitSha === input.old.commitSha) {
    invalidInput('Fixed commit H2 must differ from the old H');
  }
  const issueKeys = new Set<string>();
  for (const issue of repair.issues) {
    const key = `${issue.acId ?? ''}|${issue.location ?? ''}`;
    if (issueKeys.has(key)) {
      invalidInput('Repair issues must be unique per AC/location');
    }
    issueKeys.add(key);
  }
  if (input.reruns.length === 0) {
    invalidInput('Re-verify requires rerun gates on the fixed commit');
  }
  for (const rerun of input.reruns) {
    if (rerun.commitSha !== input.fixed.commitSha) {
      invalidInput(`Rerun gate ${rerun.gate} must run on the fixed commit H2`);
    }
  }
  const { rows, unverifiedItems } = normalizeAcs(input.acs);
  const incompleteEvidence = reportHasIncompleteAcEvidence(input.acs);
  const failingRerun = input.reruns.some((rerun) => rerun.status !== 'pass');
  const deterministic: 'pass' | 'fail' | 'unknown' =
    input.deterministic === 'fail' || (input.deterministic === 'pass' && failingRerun)
      ? 'fail'
      : input.deterministic === 'pass' && input.reruns.every((rerun) => rerun.status === 'pass')
        ? 'pass'
        : 'unknown';
  const review = computeReview(deterministic, incompleteEvidence);
  const issues = repair.issues.map((issue) => ({ ...issue, handling: 'fixed' as const }));
  const conclusion = review.overall === 'pending' ? 'pending_verifier' : `blocked (${review.overall})`;
  const lines = [
    `# Repair re-verification — ${input.runId}`,
    '',
    `- scope: ${input.scope}`,
    `- round: ${input.round}`,
    `- old H: ${input.old.commitSha}`,
    `- fixed H: ${input.fixed.commitSha}`,
    `- old packet sha256: ${input.old.packet.sha256}`,
    `- fixed packet sha256: ${input.fixed.packet.sha256}`,
    '',
    '## Issues from the chat opinion (repair input only)',
    ...issues.map((issue) => {
      const where = [issue.acId, issue.location].filter((part) => part !== null).join(' @ ');
      return `- ${where}: ${issue.summary} — fixed: additive fix on H2 (no history rewrite, round ${input.round})`;
    }),
    '',
    '## Rerun gates',
    ...input.reruns.map((rerun) => `- ${rerun.gate}: ${rerun.status} on ${rerun.commitSha}`),
    '',
    '## Changed assertions',
    ...input.changedAssertions.map((item) => `- ${item.acId}: ${item.change}`),
    '',
    '## Changed evidence',
    ...(input.changedEvidence.length > 0
      ? input.changedEvidence.map((item) => `- ${item.acId}: ${item.evidenceRef} (sha256 ${item.digest})`)
      : ['- none']),
    '',
    '## Per-AC',
    '',
    ...renderAcRows(rows),
    '## Residual risk',
    ...input.residualRisk.map((risk) => `- ${risk}`),
    '',
    `New conclusion: ${conclusion}`,
    `- review: deterministic ${review.deterministic}, reviewOpinion ${review.reviewOpinion}, ` +
      `modelIdentity ${review.modelIdentity}, context ${review.context}, readOnly ${review.readOnly}, ` +
      `receipt ${review.receipt}, overall ${review.overall}`,
    '',
  ];
  return {
    round: input.round,
    oldCommitSha: input.old.commitSha,
    fixedCommitSha: input.fixed.commitSha,
    issues,
    reruns: input.reruns,
    changedAssertions: input.changedAssertions,
    changedEvidence: input.changedEvidence,
    acs: rows,
    residualRisk: input.residualRisk,
    review,
    incompleteEvidence,
    unverifiedItems,
    markdown: lines.join('\n'),
  };
}

