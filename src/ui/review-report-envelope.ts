import { UI_PROTOCOL_VERSION, type UiChoice, type UiPhase, type UiTrust } from './protocol.js';
import { REVOKED_REVIEW_DIMENSIONS, reviewNextActionForPhase, type ReviewDimensions } from './review-policy.js';
import { assertReportPayloadClean, findForbiddenNestedKeys, invalidInput, policyError, RESERVED_PHASES } from './review-report-guard.js';
import { computeReview, normalizeAcs, normalizeInvalidation, reportHasIncompleteAcEvidence } from './review-report-ac.js';
import type { ReportEnvelope, ReviewReportInput } from './review-report-types.js';

// ---------------------------------------------------------------------------
// Read-only report envelope (ui report): writes nothing, remembers nothing
// ---------------------------------------------------------------------------

function reportTrust(input: ReviewReportInput): UiTrust {
  return input.trust ?? {
    approvalSource: 'none',
    provenance: 'unverified_draft',
    writeMode: 'none',
    independentPassEnabled: false,
  };
}

function reportResultKind(phase: UiPhase): string {
  if (phase === 'stale') {
    return 'stale';
  }
  if (phase === 'blocked') {
    return 'blocked';
  }
  return 'pending_verifier';
}

function reportReason(phase: UiPhase): string {
  if (phase === 'stale') {
    return 'STALE';
  }
  if (phase === 'blocked') {
    return 'BLOCKED';
  }
  return 'WAITING_VERIFIER';
}

function reportMessage(phase: UiPhase): string {
  if (phase === 'stale') {
    return 'Read-only report: the run is stale with revoked eligibility/evidence/review; this report writes nothing and cannot remember restored drift.';
  }
  if (phase === 'blocked') {
    return 'Read-only report: the run is blocked; this report writes nothing and never claims a pass.';
  }
  return 'Read-only report: persisted state remains pending_verifier with no verifiable review receipt; chat opinions are repair input only, not a recorded review.';
}

export function buildReportEnvelope(input: ReviewReportInput): ReportEnvelope {
  assertReportPayloadClean(input);
  if ((RESERVED_PHASES as readonly string[]).includes(input.phase)) {
    policyError(`Reserved review phase ${input.phase} is unreachable while P2 is BLOCKED`, 'INDEPENDENT_PASS_DISABLED');
  }
  const { rows, unverifiedItems } = normalizeAcs(input.acs);
  const incompleteEvidence = reportHasIncompleteAcEvidence(input.acs);
  const stale = input.phase === 'stale' || input.phase === 'blocked';
  const review: ReviewDimensions = stale
    ? { ...REVOKED_REVIEW_DIMENSIONS }
    : computeReview(input.deterministic, incompleteEvidence);
  const invalidation = normalizeInvalidation(input.invalidation);
  const kind = reportResultKind(input.phase);
  const trust = reportTrust(input);
  const acs = rows.map((row) => ({
    id: row.id,
    mode: row.mode,
    status: row.status,
    risk: row.risk,
    rollback: row.rollback,
    unverified: row.unverified,
    evidenceRefs: row.evidenceRefs,
  }));
  const choices: UiChoice[] = [];
  return {
    protocolVersion: UI_PROTOCOL_VERSION,
    runId: input.runId,
    rev: input.rev ?? 0,
    scope: input.scope,
    phase: input.phase,
    nextAction: reviewNextActionForPhase(input.phase) ?? (input.phase === 'pending_verifier' ? 'prepare_handoff' : null),
    opId: null,
    reasonCode: reportReason(input.phase),
    choices,
    facts: {
      round: input.round,
      commitSha: input.commitSha,
      baseSha: input.baseSha,
      specPath: input.spec.path,
      specSha256: input.spec.sha256,
      packet: { path: input.packet.path, sha256: input.packet.sha256 },
      review,
      invalidation,
      acs,
      unverifiedItems,
      incompleteEvidence,
    },
    artifacts: { reportPath: input.reportPath },
    trust,
    result: { kind, success: false },
    userMessage: reportMessage(input.phase),
  };
}

function walkForbidden(value: unknown, prefix: string[], hits: string[]): void {
  hits.push(...findForbiddenNestedKeys(value, prefix));
}

/** Asserts a `ui report` envelope is read-only: pending/blocked/stale only, no pass, no handoff params. */
export function assertReportEnvelopeReadOnly(envelope: unknown): void {
  if (envelope === null || typeof envelope !== 'object') {
    invalidInput('Report envelope must be an object');
  }
  const value = envelope as Record<string, unknown>;
  const result = value.result as { kind?: unknown; success?: unknown } | undefined;
  if (result?.kind === 'independent_pass' || result?.kind === 'reviewed_unverified' || result?.success === true) {
    policyError('Report envelope cannot claim a pass while P2 is BLOCKED', 'INDEPENDENT_PASS_DISABLED');
  }
  if ((RESERVED_PHASES as readonly string[]).includes(String(value.phase))) {
    policyError('Reserved review phases are unreachable while P2 is BLOCKED', 'INDEPENDENT_PASS_DISABLED');
  }
  const review = (value.facts as { review?: { overall?: unknown } } | undefined)?.review;
  if (review?.overall === 'independent_pass' || review?.overall === 'reviewed_unverified') {
    policyError('Report facts cannot claim a pass while P2 is BLOCKED', 'INDEPENDENT_PASS_DISABLED');
  }
  const hits: string[] = [];
  walkForbidden(value.facts, ['facts'], hits);
  walkForbidden(value.artifacts, ['artifacts'], hits);
  if (hits.length > 0) {
    policyError(`Forbidden field(s) in report envelope: ${hits.join(', ')}`, 'POLICY_FORBIDDEN_FIELD');
  }
  if ('handoff' in value || (value.facts !== null && typeof value.facts === 'object' && 'handoff' in (value.facts as object))) {
    policyError('Handoff parameters are never part of the read-only report', 'POLICY_FORBIDDEN_FIELD');
  }
}

