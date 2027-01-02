import { describe, expect, it } from 'vitest';
import {
  NO_RECEIPT_REVIEW_DIMENSIONS,
  P1_HANDOFF_DECISION,
  P2_IDENTITY_DECISION,
  REVIEW_DIMENSIONS,
  REVOKED_REVIEW_DIMENSIONS,
  ReviewDimensionsSchema,
  assertNoIndependentPass,
  assertNoVerifierVerdictPayload,
  assertPersistedReviewAllowed,
  buildNoReceiptReview,
  buildRevokedReview,
  classifyChatOpinion,
  getReviewPolicy,
  makeUiResult,
  pendingVerifierReviewFields,
  staleReviewFields,
  type UiPhase,
  type UiResultKind,
} from '../../src/ui/review-policy.js';
import { UiProtocolError } from '../../src/ui/protocol.js';

function expectPolicyError(fn: () => unknown, reasonCode: string, exitCode = 2): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const protocolError = err as UiProtocolError;
    expect(protocolError.reasonCode).toBe(reasonCode);
    expect(protocolError.exitCode).toBe(exitCode);
    return;
  }
  throw new Error(`Expected UiProtocolError(${reasonCode}) but no error was thrown`);
}

describe('T12 review policy: P2 BLOCKED truth table', () => {
  it('declares all seven review dimensions and exact no-receipt persisted values', () => {
    expect(REVIEW_DIMENSIONS).toEqual([
      'deterministic',
      'reviewOpinion',
      'modelIdentity',
      'context',
      'readOnly',
      'receipt',
      'overall',
    ]);
    expect(NO_RECEIPT_REVIEW_DIMENSIONS).toEqual({
      deterministic: 'pass',
      reviewOpinion: 'missing',
      modelIdentity: 'unknown',
      context: 'unknown',
      readOnly: 'unknown',
      receipt: 'missing',
      overall: 'pending',
    });
    expect(ReviewDimensionsSchema.parse(NO_RECEIPT_REVIEW_DIMENSIONS)).toEqual(
      NO_RECEIPT_REVIEW_DIMENSIONS,
    );
    expect(
      ReviewDimensionsSchema.safeParse({
        ...NO_RECEIPT_REVIEW_DIMENSIONS,
        receipt: undefined,
      }).success,
    ).toBe(false);
  });

  it('keeps P1 and P2 BLOCKED, native card closed, and independent_pass disabled', () => {
    expect(P1_HANDOFF_DECISION).toBe('BLOCKED');
    expect(P2_IDENTITY_DECISION).toBe('BLOCKED');
    const policy = getReviewPolicy();
    expect(policy.p1Handoff).toBe('BLOCKED');
    expect(policy.p2Identity).toBe('BLOCKED');
    expect(policy.independentPassEnabled).toBe(false);
    expect(policy.nativeCardEnabled).toBe(false);
    expect(policy.receiptAdapterEnabled).toBe(false);
    expect(policy.manualFreshChatDefault).toBe(true);
    expect(policy.persistedReview).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
  });

  it('builds pending_verifier and revoked review fields for locked writers', () => {
    expect(buildNoReceiptReview()).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(buildNoReceiptReview('fail')).toEqual({
      ...NO_RECEIPT_REVIEW_DIMENSIONS,
      deterministic: 'fail',
      overall: 'blocked',
    });
    expect(buildRevokedReview()).toEqual(REVOKED_REVIEW_DIMENSIONS);
    expect(pendingVerifierReviewFields()).toEqual({
      phase: 'pending_verifier',
      review: NO_RECEIPT_REVIEW_DIMENSIONS,
      receiptRefs: [],
    });
    expect(staleReviewFields()).toEqual({
      phase: 'stale',
      review: REVOKED_REVIEW_DIMENSIONS,
      receiptRefs: [],
    });
  });

  it('allows only pending_verifier or revoked review dimensions to be persisted', () => {
    expect(() =>
      assertPersistedReviewAllowed({
        phase: 'pending_verifier',
        review: NO_RECEIPT_REVIEW_DIMENSIONS,
        resultKind: 'pending_verifier',
      }),
    ).not.toThrow();
    expect(() =>
      assertPersistedReviewAllowed({
        phase: 'stale',
        review: REVOKED_REVIEW_DIMENSIONS,
        resultKind: 'stale',
      }),
    ).not.toThrow();
    expect(() =>
      assertPersistedReviewAllowed({
        phase: 'blocked',
        review: REVOKED_REVIEW_DIMENSIONS,
        resultKind: 'blocked',
      }),
    ).not.toThrow();

    const reservedPhases: UiPhase[] = ['reviewing', 'reviewed_unverified', 'succeeded'];
    for (const phase of reservedPhases) {
      expectPolicyError(
        () => assertPersistedReviewAllowed({ phase, review: NO_RECEIPT_REVIEW_DIMENSIONS }),
        'INDEPENDENT_PASS_DISABLED',
      );
    }
    const forgedReviews = [
      { ...NO_RECEIPT_REVIEW_DIMENSIONS, reviewOpinion: 'approve' },
      { ...NO_RECEIPT_REVIEW_DIMENSIONS, modelIdentity: 'verified' },
      { ...NO_RECEIPT_REVIEW_DIMENSIONS, context: 'verified' },
      { ...NO_RECEIPT_REVIEW_DIMENSIONS, readOnly: 'verified' },
      { ...NO_RECEIPT_REVIEW_DIMENSIONS, receipt: 'verified' },
      { ...NO_RECEIPT_REVIEW_DIMENSIONS, overall: 'reviewed_unverified' },
      { ...NO_RECEIPT_REVIEW_DIMENSIONS, overall: 'independent_pass' },
    ];
    for (const review of forgedReviews) {
      expectPolicyError(
        () => assertPersistedReviewAllowed({ phase: 'pending_verifier', review }),
        'POLICY_FORBIDDEN_FIELD',
      );
    }
    const forbiddenKinds: UiResultKind[] = ['independent_pass', 'reviewed_unverified'];
    for (const resultKind of forbiddenKinds) {
      expectPolicyError(
        () =>
          assertPersistedReviewAllowed({
            phase: 'pending_verifier',
            review: NO_RECEIPT_REVIEW_DIMENSIONS,
            resultKind,
          }),
        'INDEPENDENT_PASS_DISABLED',
      );
    }
  });

  it('refuses independent_pass even when asserted with success true', () => {
    expect(() => assertNoIndependentPass(makeUiResult('pending_verifier'))).not.toThrow();
    expectPolicyError(
      () => assertNoIndependentPass({ kind: 'independent_pass', success: true }),
      'INDEPENDENT_PASS_DISABLED',
    );
    expectPolicyError(
      () =>
        assertNoIndependentPass({
          result: { kind: 'independent_pass', success: true },
          phase: 'succeeded',
        }),
      'INDEPENDENT_PASS_DISABLED',
    );
  });
});

describe('T12 review policy: chat opinions and verifier verdicts', () => {
  it('treats every chat opinion as repair input only, never a recorded review', () => {
    const opinions = [
      'APPROVE',
      { text: 'APPROVE', verdict: 'APPROVE' },
      { text: 'looks good', model: 'verifier-model', receipt: { id: 'r1' } },
      { reviewOpinion: 'approve', overall: 'independent_pass', chatId: 'same-chat' },
      { text: 'CHANGES_REQUESTED', issues: ['missing evidence'] },
    ];
    for (const opinion of opinions) {
      const disposition = classifyChatOpinion(opinion);
      expect(disposition.kind).toBe('repair_input');
      expect(disposition.allowedStepAction).toBe('request_repair');
      expect(disposition.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
      expect(disposition.reasonCode).toBe('WAITING_VERIFIER');
      expect(disposition.independentPassEnabled).toBe(false);
      expect(disposition.nativeCardEnabled).toBe(false);
    }
  });

  it('rejects verifier verdicts and forbidden fields in ui step payloads', () => {
    expect(() => assertNoVerifierVerdictPayload({ status: 'clear', summary: 'ok' })).not.toThrow();
    expect(() => assertNoVerifierVerdictPayload({ text: 'APPROVE' })).not.toThrow();
    const forbidden = [
      { verdict: 'APPROVE' },
      { verdict: 'CHANGES_REQUESTED' },
      { approved: true },
      { receipt: { id: 'r1' } },
      { reviewOpinion: 'approve' },
      { overall: 'independent_pass' },
      { independentPass: true },
      { reviewedUnverified: true },
      { model: 'verifier' },
      { success: true },
    ];
    for (const payload of forbidden) {
      expectPolicyError(
        () => assertNoVerifierVerdictPayload(payload),
        'POLICY_FORBIDDEN_FIELD',
      );
    }
  });

  it('exposes the protocol helpers needed by downstream wiring', () => {
    expect(makeUiResult('pending_verifier')).toEqual({
      kind: 'pending_verifier',
      success: false,
    });
    expect(buildNoReceiptReview('fail')).toMatchObject({
      deterministic: 'fail',
      overall: 'blocked',
      receipt: 'missing',
    });
    expect(buildNoReceiptReview('unknown')).toMatchObject({
      deterministic: 'unknown',
      overall: 'blocked',
    });
  });
});
