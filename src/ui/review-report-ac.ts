import { NO_RECEIPT_REVIEW_DIMENSIONS, buildNoReceiptReview, type ReviewDimensions } from './review-policy.js';
import { invalidInput } from './review-report-guard.js';
import type {
  ReviewReportAcInput,
  ReviewReportAck,
  ReviewReportInput,
  ReviewReportPacketRef,
  ReviewReport,
} from './review-report-types.js';

// ---------------------------------------------------------------------------
export interface NormalizedAc extends ReviewReportAck {
  evidenceRefs: readonly string[];
}
export function normalizeAcs(acs: readonly ReviewReportAcInput[]): { rows: NormalizedAc[]; unverifiedItems: { acId: string; item: string }[] } {
  const seen = new Set<string>();
  const rows: NormalizedAc[] = [];
  const unverifiedItems: { acId: string; item: string }[] = [];
  for (const ac of acs) {
    if (typeof ac.id !== 'string' || ac.id.trim().length === 0) {
      invalidInput('AC id must be non-empty');
    }
    if (seen.has(ac.id)) {
      invalidInput(`Duplicate AC id in report: ${ac.id}`);
    }
    seen.add(ac.id);
    const reasons: string[] = [];
    if (ac.evidenceRefs.length === 0) {
      reasons.push('no evidence attached');
    }
    if (ac.green !== 'pass') {
      reasons.push('green check did not pass');
    }
    if (ac.red === 'missing') {
      reasons.push('red test was not recorded');
    }
    for (const item of ac.unverified) {
      if (!reasons.includes(item)) {
        reasons.push(item);
      }
    }
    const status: 'verified' | 'unverified' =
      ac.status === 'verified' && reasons.length === 0 ? 'verified' : 'unverified';
    if (status === 'unverified' && reasons.length === 0) {
      reasons.push('evidence could not be verified');
    }
    for (const item of reasons) {
      unverifiedItems.push({ acId: ac.id, item });
    }
    rows.push({
      id: ac.id,
      mode: ac.mode,
      status,
      risk: ac.risks.length > 0 ? ac.risks.join('; ') : 'none identified',
      rollback: ac.rollback.trim().length > 0 ? ac.rollback : 'none recorded',
      unverified: reasons,
      evidenceRefs: [...ac.evidenceRefs],
    });
  }
  return { rows, unverifiedItems };
}
export function reportHasIncompleteAcEvidence(acs: readonly Pick<ReviewReportAcInput, 'status' | 'green' | 'red' | 'evidenceRefs'>[]): boolean {
  if (acs.length === 0) {
    return true;
  }
  return acs.some(
    (ac) => ac.status !== 'verified' || ac.green !== 'pass' || ac.red !== 'recorded' || ac.evidenceRefs.length === 0,
  );
}
export function computeReview(deterministic: 'pass' | 'fail' | 'unknown', incomplete: boolean): ReviewDimensions {
  if (deterministic === 'fail') {
    return { ...buildNoReceiptReview('fail') };
  }
  if (deterministic === 'unknown' || incomplete) {
    return {
      ...NO_RECEIPT_REVIEW_DIMENSIONS,
      deterministic: 'unknown',
      overall: 'pending',
    };
  }
  return { ...NO_RECEIPT_REVIEW_DIMENSIONS };
}
export function normalizeInvalidation(
  invalidation: readonly (string | { reason: string; detail?: string })[],
): { reason: string; detail?: string }[] {
  return invalidation.map((entry) =>
    typeof entry === 'string' ? { reason: entry } : { reason: entry.reason, ...(entry.detail !== undefined ? { detail: entry.detail } : {}) },
  );
}
export function renderAcRows(rows: readonly ReviewReportAck[]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    lines.push(`## ${row.id}`);
    lines.push(`- mode: ${row.mode}`);
    lines.push(`- status: ${row.status}`);
    lines.push(`- Risk: ${row.risk}`);
    lines.push(`- Rollback: ${row.rollback}`);
    lines.push(`- Evidence: ${row.evidenceRefs.length > 0 ? row.evidenceRefs.join(', ') : 'none'}`);
    lines.push(`- Unverified: ${row.unverified.length > 0 ? row.unverified.join('; ') : 'none'}`);
    lines.push('');
  }
  return lines;
}
export function renderHeader(input: {
  runId: string;
  scope: string;
  round: number;
  commitSha: string;
  baseSha: string;
  spec: ReviewReportInput['spec'];
  packet: ReviewReportPacketRef;
  review: ReviewDimensions;
}): string[] {
  return [
    `# Review report — ${input.runId}`,
    '',
    `- run: ${input.runId}`,
    `- scope: ${input.scope}`,
    `- round: ${input.round}`,
    `- commit H: ${input.commitSha}`,
    `- base B: ${input.baseSha}`,
    `- spec: ${input.spec.path} (${input.spec.action}, sha256 ${input.spec.sha256})`,
    `- packet: ${input.packet.path}`,
    `- packet sha256: ${input.packet.sha256}`,
    `- review: deterministic ${input.review.deterministic}, reviewOpinion ${input.review.reviewOpinion}, ` +
      `modelIdentity ${input.review.modelIdentity}, context ${input.review.context}, readOnly ${input.review.readOnly}, ` +
      `receipt ${input.review.receipt}, overall ${input.review.overall}`,
    '',
  ];
}

export function reportReviewDimensions(report: Pick<ReviewReport, 'review'>): ReviewDimensions {
  return { ...report.review };
}
