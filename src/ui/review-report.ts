import { classifyChatOpinion, type ReviewDimensions } from './review-policy.js';
import type {
  RepairInput,
  RepairInputRequest,
  RepairIssue,
  RepairIssueInput,
  ReviewReport,
  ReviewReportInput,
} from './review-report-types.js';

import {
  assertReportPayloadClean,
  findForbiddenNestedKeys,
  invalidInput,
  policyError,
} from './review-report-guard.js';
import {
  computeReview,
  normalizeAcs,
  normalizeInvalidation,
  renderAcRows,
  renderHeader,
  reportHasIncompleteAcEvidence,
} from './review-report-ac.js';
export { reportHasIncompleteAcEvidence, reportReviewDimensions } from './review-report-ac.js';

export type * from './review-report-types.js';
export {
  assertReportEnvelopeReadOnly,
  buildReportEnvelope,
} from './review-report-envelope.js';
export { buildRepairReverifyReport } from './review-report-reverify.js';
export { findForbiddenReviewReportFields } from './review-report-guard.js';

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export function buildHandoffReviewReport(input: ReviewReportInput): ReviewReport {
  assertReportPayloadClean(input);
  const { rows, unverifiedItems } = normalizeAcs(input.acs);
  const incompleteEvidence = reportHasIncompleteAcEvidence(input.acs);
  const review = computeReview(input.deterministic, incompleteEvidence);
  const invalidation = normalizeInvalidation(input.invalidation);
  const lines = [
    ...renderHeader({
      runId: input.runId,
      scope: input.scope,
      round: input.round,
      commitSha: input.commitSha,
      baseSha: input.baseSha,
      spec: input.spec,
      packet: input.packet,
      review,
    }),
    '## Gates',
    ...input.gates.map((gate) => `- ${gate.id}: ${gate.status}`),
    '',
    '## Per-AC',
    '',
    ...renderAcRows(rows),
    '## Invalidation',
    ...(invalidation.length > 0
      ? invalidation.map((entry) => `- ${entry.reason}${entry.detail !== undefined ? `: ${entry.detail}` : ''}`)
      : ['- none']),
    '',
    'Handoff parameters are not part of this report or packet.json; they are generated transiently',
    'after sealing and never persisted. The packet digest above is written outside the packet.',
    '',
  ];
  return {
    worktreeKey: input.worktreeKey,
    runId: input.runId,
    scope: input.scope,
    phase: input.phase,
    round: input.round,
    commitSha: input.commitSha,
    baseSha: input.baseSha,
    spec: input.spec,
    packetDigest: { path: input.packet.path, sha256: input.packet.sha256, external: true },
    reportPath: input.reportPath,
    acks: rows,
    gates: input.gates,
    invalidation,
    review,
    incompleteEvidence,
    unverifiedItems,
    markdown: lines.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Repair input from chat opinions (never a verdict)
// ---------------------------------------------------------------------------

function flattenHits(input: unknown): string[] {
  return findForbiddenNestedKeys(input, []);
}

export function classifyRepairOpinion(opinion: string): {
  kind: 'repair_input';
  allowedStepAction: 'request_repair';
  review: ReviewDimensions;
  reasonCode: 'WAITING_VERIFIER';
} {
  const disposition = classifyChatOpinion(opinion);
  return {
    kind: 'repair_input',
    allowedStepAction: disposition.allowedStepAction,
    review: disposition.review,
    reasonCode: 'WAITING_VERIFIER',
  };
}

function withoutPreviousContract(request: RepairInputRequest): unknown {
  const previous = request.previous;
  return {
    worktreeKey: request.worktreeKey,
    runId: request.runId,
    scope: request.scope,
    round: request.round,
    opinion: request.opinion,
    issues: request.issues,
    previousRound: previous?.round,
  };
}

const LOCATION_PATTERN = /^[^:\s]+\.\w+:\d+$|^[^\s]+:\d+$/;

function normalizeIssue(issue: RepairIssueInput): RepairIssue {
  const summary = issue.summary.trim().replace(/\s+/g, ' ');
  if (summary.length === 0) {
    invalidInput('Repair issue summary must be non-empty');
  }
  const acId = issue.acId?.trim() || null;
  const location = issue.location?.trim() || null;
  if (location !== null && !LOCATION_PATTERN.test(location)) {
    invalidInput(`Repair issue location must be file:line: ${location}`);
  }
  if (acId === null && location === null) {
    invalidInput('Repair issue needs an AC id or a file:line location');
  }
  return { acId, location, summary };
}

export function buildRepairInputFromOpinion(request: RepairInputRequest): RepairInput {
  const hits = flattenHits(withoutPreviousContract(request));
  if (hits.length > 0) {
    policyError(`Forbidden field(s) in chat opinion input: ${hits.join(', ')}`, 'POLICY_FORBIDDEN_FIELD');
  }
  const opinion = request.opinion.trim();
  if (opinion.length === 0) {
    invalidInput('Chat opinion must be non-empty');
  }
  if (!Number.isSafeInteger(request.round) || request.round < 1) {
    invalidInput('Repair round must be a positive integer');
  }
  for (const issue of request.issues) {
    const summary = issue.summary.trim().replace(/\s+/g, ' ');
    if (summary.length === 0) {
      invalidInput('Repair issue summary must be non-empty');
    }
  }
  const normalized = request.issues.map(normalizeIssue);
  const unique = new Map<string, RepairIssue>();
  for (const issue of normalized) {
    const key = issue.location !== null ? issue.location : `ac:${issue.acId ?? ''}:${issue.summary}`;
    if (!unique.has(key)) {
      unique.set(key, issue);
    }
  }
  const issues = [...unique.values()];
  if (issues.length === 0) {
    invalidInput('Repair input requires at least one concrete issue (AC id or file:line)');
  }
  const opinionKind = /^changes[_ ]requested\b/i.test(opinion) || /\bCHANGES_REQUESTED\b/.test(opinion)
    ? 'changes_requested'
    : 'plain_opinion';
  return {
    kind: 'repair_input',
    repairInputOnly: true,
    opinionKind,
    worktreeKey: request.worktreeKey,
    runId: request.runId,
    scope: request.scope,
    round: request.round,
    previous: {
      round: request.previous.round,
      commitSha: request.previous.commitSha,
      packet: { ...request.previous.packet },
    },
    opinion,
    issues,
    recommendedStepAction: 'request_repair',
    review: classifyRepairOpinion(opinion).review,
  };
}

