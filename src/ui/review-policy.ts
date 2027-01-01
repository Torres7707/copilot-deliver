import { z } from 'zod';
import {
  UI_EXIT_CODES,
  UiProtocolError,
  assertNoForbiddenUiFields,
  type UiPhase,
  type UiResultKind,
  type UiStepAction,
} from './protocol.js';

export { makeUiResult } from './protocol.js';
export type { UiPhase, UiResultKind, UiStepAction } from './protocol.js';

export const REVIEW_DIMENSIONS = [
  'deterministic',
  'reviewOpinion',
  'modelIdentity',
  'context',
  'readOnly',
  'receipt',
  'overall',
] as const;
export type ReviewDimension = (typeof REVIEW_DIMENSIONS)[number];

export const REVIEW_DETERMINISTIC_VALUES = ['pass', 'fail', 'unknown'] as const;
export const REVIEW_OPINION_VALUES = ['approve', 'changes_requested', 'missing', 'unverified'] as const;
export const REVIEW_IDENTITY_VALUES = ['verified', 'unknown', 'mismatch'] as const;
export const REVIEW_RECEIPT_VALUES = ['verified', 'missing', 'invalid'] as const;
export const REVIEW_OVERALL_VALUES = [
  'pending',
  'reviewed_unverified',
  'independent_pass',
  'blocked',
] as const;

export const ReviewDimensionsSchema = z
  .object({
    deterministic: z.enum(REVIEW_DETERMINISTIC_VALUES),
    reviewOpinion: z.enum(REVIEW_OPINION_VALUES),
    modelIdentity: z.enum(REVIEW_IDENTITY_VALUES),
    context: z.enum(REVIEW_IDENTITY_VALUES),
    readOnly: z.enum(REVIEW_IDENTITY_VALUES),
    receipt: z.enum(REVIEW_RECEIPT_VALUES),
    overall: z.enum(REVIEW_OVERALL_VALUES),
  })
  .strict();
export type ReviewDimensions = z.infer<typeof ReviewDimensionsSchema>;

/** Persisted state for a finalized run while P2 identity/receipt is BLOCKED. */
export const NO_RECEIPT_REVIEW_DIMENSIONS: ReviewDimensions = {
  deterministic: 'pass',
  reviewOpinion: 'missing',
  modelIdentity: 'unknown',
  context: 'unknown',
  readOnly: 'unknown',
  receipt: 'missing',
  overall: 'pending',
};

/** Review dimensions after invalidation (stale) or circuit breaker. */
export const REVOKED_REVIEW_DIMENSIONS: ReviewDimensions = {
  deterministic: 'unknown',
  reviewOpinion: 'missing',
  modelIdentity: 'unknown',
  context: 'unknown',
  readOnly: 'unknown',
  receipt: 'missing',
  overall: 'blocked',
};

/** Frozen feasibility decisions: P1 native handoff BLOCKED, P2 identity/receipt BLOCKED. */
export const P1_HANDOFF_DECISION = 'BLOCKED' as const;
export const P2_IDENTITY_DECISION = 'BLOCKED' as const;
export const REVIEW_INDEPENDENT_PASS_ENABLED = false as const;
export const NATIVE_HANDOFF_CARD_ENABLED = false as const;
export const MANUAL_FRESH_CHAT_DEFAULT = true as const;

export const RESERVED_REVIEW_PHASES = [
  'reviewing',
  'reviewed_unverified',
  'succeeded',
] as const satisfies readonly UiPhase[];

export interface ReviewPolicy {
  p1Handoff: typeof P1_HANDOFF_DECISION;
  p2Identity: typeof P2_IDENTITY_DECISION;
  independentPassEnabled: false;
  nativeCardEnabled: false;
  manualFreshChatDefault: true;
  receiptAdapterEnabled: false;
  persistedReview: ReviewDimensions;
  allowedPersistedPhases: readonly UiPhase[];
}

export function getReviewPolicy(): ReviewPolicy {
  return {
    p1Handoff: P1_HANDOFF_DECISION,
    p2Identity: P2_IDENTITY_DECISION,
    independentPassEnabled: REVIEW_INDEPENDENT_PASS_ENABLED,
    nativeCardEnabled: NATIVE_HANDOFF_CARD_ENABLED,
    manualFreshChatDefault: MANUAL_FRESH_CHAT_DEFAULT,
    receiptAdapterEnabled: false,
    persistedReview: { ...NO_RECEIPT_REVIEW_DIMENSIONS },
    allowedPersistedPhases: ['pending_verifier', 'stale', 'blocked'],
  };
}

export function buildNoReceiptReview(
  deterministic: 'pass' | 'fail' | 'unknown' = 'pass',
): ReviewDimensions {
  return {
    ...NO_RECEIPT_REVIEW_DIMENSIONS,
    deterministic,
    overall: deterministic === 'pass' ? 'pending' : 'blocked',
  };
}

export function buildRevokedReview(): ReviewDimensions {
  return { ...REVOKED_REVIEW_DIMENSIONS };
}

export function pendingVerifierReviewFields(): {
  phase: 'pending_verifier';
  review: ReviewDimensions;
  receiptRefs: [];
} {
  return {
    phase: 'pending_verifier',
    review: buildNoReceiptReview(),
    receiptRefs: [],
  };
}

export function staleReviewFields(): {
  phase: 'stale';
  review: ReviewDimensions;
  receiptRefs: [];
} {
  return {
    phase: 'stale',
    review: buildRevokedReview(),
    receiptRefs: [],
  };
}

function policyError(message: string, reasonCode: 'INDEPENDENT_PASS_DISABLED' | 'POLICY_FORBIDDEN_FIELD'): never {
  throw new UiProtocolError(message, {
    reasonCode,
    exitCode: UI_EXIT_CODES.policyRefusal,
  });
}

/** No persisted or returned result may claim independent_pass while P2 is BLOCKED. */
export function assertNoIndependentPass(
  value: unknown,
): void {
  const result =
    typeof value === 'object' && value !== null && 'result' in value
      ? (value as { result?: unknown }).result
      : value;
  if (
    typeof result === 'object' &&
    result !== null &&
    'kind' in result &&
    ((result as { kind?: unknown }).kind === 'independent_pass' ||
      (result as { kind?: unknown }).kind === 'reviewed_unverified')
  ) {
    policyError('independent_pass and reviewed_unverified are disabled while P2 is BLOCKED', 'INDEPENDENT_PASS_DISABLED');
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'phase' in value &&
    (RESERVED_REVIEW_PHASES as readonly string[]).includes(
      String((value as { phase?: unknown }).phase),
    )
  ) {
    policyError(`Reserved review phase is disabled while P2 is BLOCKED`, 'INDEPENDENT_PASS_DISABLED');
  }
}

function isExactReview(value: unknown, expected: ReviewDimensions): boolean {
  const parsed = ReviewDimensionsSchema.safeParse(value);
  if (!parsed.success) {
    return false;
  }
  return REVIEW_DIMENSIONS.every((dimension) => parsed.data[dimension] === expected[dimension]);
}

/** Gate for locked writers (finalize / next / step) before persisting review state. */
export function assertPersistedReviewAllowed(input: {
  phase: UiPhase;
  review?: unknown;
  resultKind?: UiResultKind;
}): void {
  if ((RESERVED_REVIEW_PHASES as readonly string[]).includes(input.phase)) {
    policyError(`Reserved review phase ${input.phase} is unreachable while P2 is BLOCKED`, 'INDEPENDENT_PASS_DISABLED');
  }
  if (
    input.resultKind === 'independent_pass' ||
    input.resultKind === 'reviewed_unverified'
  ) {
    policyError(`Result kind ${input.resultKind} is disabled while P2 is BLOCKED`, 'INDEPENDENT_PASS_DISABLED');
  }
  if (input.phase === 'pending_verifier') {
    if (input.review !== undefined && !isExactReview(input.review, NO_RECEIPT_REVIEW_DIMENSIONS)) {
      policyError('Pending_verifier requires unknown/missing review dimensions', 'POLICY_FORBIDDEN_FIELD');
    }
    return;
  }
  if (input.phase === 'stale' || input.phase === 'blocked') {
    if (input.review !== undefined && !isExactReview(input.review, REVOKED_REVIEW_DIMENSIONS)) {
      policyError('Invalidated review must be revoked to unknown/missing dimensions', 'POLICY_FORBIDDEN_FIELD');
    }
    return;
  }
  if (input.review !== undefined && !isExactReview(input.review, NO_RECEIPT_REVIEW_DIMENSIONS)) {
    policyError('Unproven review dimensions cannot be persisted', 'POLICY_FORBIDDEN_FIELD');
  }
}

export interface ChatOpinionDisposition {
  kind: 'repair_input';
  allowedStepAction: 'request_repair';
  review: ReviewDimensions;
  reasonCode: 'WAITING_VERIFIER';
  independentPassEnabled: false;
  nativeCardEnabled: false;
}

/** Chat opinions (including APPROVE text) are repair input only, never a receipt or review. */
export function classifyChatOpinion(_opinion: unknown): ChatOpinionDisposition {
  return {
    kind: 'repair_input',
    allowedStepAction: 'request_repair',
    review: buildNoReceiptReview(),
    reasonCode: 'WAITING_VERIFIER',
    independentPassEnabled: false,
    nativeCardEnabled: false,
  };
}

const VERIFIER_VERDICT_FIELDS = [
  'receipt',
  'reviewOpinion',
  'overall',
  'independentPass',
  'reviewedUnverified',
  'reviewVerdict',
] as const;
const VERIFIER_VERDICT_FIELD_SET = new Set<string>(
  VERIFIER_VERDICT_FIELDS.map((field) => field.toLowerCase()),
);

function collectVerdictFields(value: unknown, hits: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectVerdictFields(item, hits);
    }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (VERIFIER_VERDICT_FIELD_SET.has(key.toLowerCase())) {
      hits.push(key);
    }
    collectVerdictFields(nested, hits);
  }
}

/** Rejects verifier verdict fields and forbidden ui step fields (exit 2). */
export function assertNoVerifierVerdictPayload(input: unknown): void {
  assertNoForbiddenUiFields(input);
  const hits: string[] = [];
  collectVerdictFields(input, hits);
  if (hits.length > 0) {
    policyError(`Verifier verdict field(s) forbidden in ui step payload: ${hits.join(', ')}`, 'POLICY_FORBIDDEN_FIELD');
  }
}

export function reviewNextActionForPhase(phase: UiPhase): UiStepAction | null {
  if (phase === 'pending_verifier') {
    return 'prepare_handoff';
  }
  if (phase === 'repair' || phase === 'awaiting_clarification') {
    return 'request_repair';
  }
  if (phase === 'stale' || phase === 'blocked') {
    return 'recheck';
  }
  return null;
}

export function makePendingVerifierResult(): { kind: 'pending_verifier'; success: false } {
  return { kind: 'pending_verifier', success: false };
}
