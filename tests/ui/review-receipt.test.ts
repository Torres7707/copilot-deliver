import { describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { NO_RECEIPT_REVIEW_DIMENSIONS } from '../../src/ui/review-policy.js';
import {
  BoundedReceiptSchema,
  REVIEW_RECEIPT_ADAPTER_ENABLED,
  assertReceiptAdapterDisabled,
  isConcreteModelIdentity,
  normalizeModelIdentity,
  resolveReviewFromReceipt,
  validateBoundedReceipt,
  type BoundedReceipt,
  type ExpectedReceiptBinding,
} from '../../src/ui/review-receipt.js';

const RUN_ID = 'run-01JABCDEFGH';
const COMMIT_SHA = 'a'.repeat(40);
const PACKET_SHA = 'b'.repeat(64);
const NOW = '2027-01-01T12:00:00.000Z';

function expected(overrides?: Partial<ExpectedReceiptBinding>): ExpectedReceiptBinding {
  return {
    runId: RUN_ID,
    round: 2,
    commitSha: COMMIT_SHA,
    packetSha256: PACKET_SHA,
    now: NOW,
    ...(overrides ?? {}),
  };
}

function receipt(overrides?: Partial<BoundedReceipt>): BoundedReceipt {
  return {
    version: 1,
    receiptId: 'receipt-1',
    runId: RUN_ID,
    round: 2,
    commitSha: COMMIT_SHA,
    packetSha256: PACKET_SHA,
    sessionId: 'session-verifier',
    turnId: 'turn-1',
    reviewerModel: 'vendor-b/model-2',
    implementerModels: ['vendor-a/model-1'],
    freshContext: true,
    isFork: false,
    readOnlyBefore: 'snap-before',
    readOnlyAfter: 'snap-before',
    readOnlyVerified: true,
    verdict: 'APPROVE',
    issuedAt: '2027-01-01T11:55:00.000Z',
    expiresAt: '2027-01-01T12:15:00.000Z',
    ...(overrides ?? {}),
  };
}

function expectReceiptError(
  fn: () => unknown,
  reasonCode: string,
  exitCode = 2,
): void {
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

describe('T12 bounded receipt adapter (reserved, disabled under P2 BLOCKED)', () => {
  it('keeps the adapter disabled and never derives a review verdict from receipts', () => {
    expect(REVIEW_RECEIPT_ADAPTER_ENABLED).toBe(false);
    expect(() => assertReceiptAdapterDisabled()).toThrow(UiProtocolError);
    expectReceiptError(() => assertReceiptAdapterDisabled(), 'INDEPENDENT_PASS_DISABLED');
    expect(resolveReviewFromReceipt({ expected: expected() })).toEqual(
      NO_RECEIPT_REVIEW_DIMENSIONS,
    );
    expectReceiptError(
      () => resolveReviewFromReceipt({ receipt: receipt(), expected: expected() }),
      'INDEPENDENT_PASS_DISABLED',
    );
    expectReceiptError(
      () =>
        resolveReviewFromReceipt({
          receipt: { verdict: 'APPROVE' },
          expected: expected(),
        }),
      'RECEIPT_INVALID',
    );
  });

  it('validates a complete bounded receipt in the reserved internal adapter', () => {
    const value = receipt();
    expect(BoundedReceiptSchema.parse(value)).toEqual(value);
    expect(validateBoundedReceipt(value, expected())).toEqual(value);
  });

  it('rejects wrong run, round, commit H, and packet SHA', () => {
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ runId: 'run-other' }), expected()),
      'RECEIPT_INVALID',
    );
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ round: 1 }), expected()),
      'RECEIPT_INVALID',
    );
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ commitSha: 'c'.repeat(40) }), expected()),
      'RECEIPT_INVALID',
    );
    expectReceiptError(
      () =>
        validateBoundedReceipt(receipt({ packetSha256: 'd'.repeat(64) }), expected()),
      'RECEIPT_INVALID',
    );
    expectReceiptError(() => validateBoundedReceipt({ verdict: 'APPROVE' }, expected()), 'RECEIPT_INVALID');
  });

  it('normalizes model identities and rejects Auto, Fusion, dynamic routing, and same model', () => {
    expect(normalizeModelIdentity('  Vendor-A / Model-1  ')).toBe('vendor-a/model-1');
    expect(isConcreteModelIdentity('vendor-a/model-1')).toBe(true);
    for (const model of ['', 'Auto', 'Fusion', 'auto-route:latest', 'dynamic', 'alias?']) {
      expect(isConcreteModelIdentity(model)).toBe(false);
      expectReceiptError(
        () => validateBoundedReceipt(receipt({ reviewerModel: model }), expected()),
        'RECEIPT_INVALID',
      );
    }
    expectReceiptError(
      () =>
        validateBoundedReceipt(
          receipt({ implementerModels: ['VENDOR-A/MODEL-1', 'vendor-a/model-1'] }),
          expected(),
        ),
      'SAME_MODEL',
    );
    expectReceiptError(
      () =>
        validateBoundedReceipt(
          receipt({ reviewerModel: 'vendor-a/model-1', implementerModels: ['vendor-a/model-1'] }),
          expected(),
        ),
      'SAME_MODEL',
    );
  });

  it('rejects same chat, non-fresh or forked context, and unverified read-only snapshots', () => {
    expectReceiptError(
      () =>
        validateBoundedReceipt(
          receipt(),
          expected({ implementerChatId: 'chat-1', reviewerChatId: 'chat-1' }),
        ),
      'SAME_CHAT',
    );
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ freshContext: false }), expected()),
      'RECEIPT_INVALID',
    );
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ isFork: true }), expected()),
      'RECEIPT_INVALID',
    );
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ readOnlyVerified: false }), expected()),
      'READONLY_VIOLATION',
    );
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ readOnlyAfter: 'snap-other' }), expected()),
      'READONLY_VIOLATION',
    );
  });

  it('rejects changes_requested verdict, expired receipts, and replayed receipts', () => {
    expectReceiptError(
      () => validateBoundedReceipt(receipt({ verdict: 'CHANGES_REQUESTED' }), expected()),
      'RECEIPT_INVALID',
    );
    expectReceiptError(
      () =>
        validateBoundedReceipt(
          receipt({ expiresAt: '2027-01-01T11:00:00.000Z' }),
          expected(),
        ),
      'RECEIPT_EXPIRED',
    );
    expectReceiptError(
      () =>
        validateBoundedReceipt(
          receipt({ expiresAt: 'not-a-date' }),
          expected(),
        ),
      'RECEIPT_INVALID',
    );
    expectReceiptError(
      () =>
        validateBoundedReceipt(receipt(), expected({ seenReceiptIds: ['receipt-1'] })),
      'RECEIPT_REPLAYED',
    );
    expectReceiptError(
      () =>
        validateBoundedReceipt(receipt(), expected({ seenSessions: ['session-verifier:turn-1'] })),
      'RECEIPT_REPLAYED',
    );
  });
});
