import { z } from 'zod';
import { UI_EXIT_CODES, UiProtocolError } from './protocol.js';
import { NO_RECEIPT_REVIEW_DIMENSIONS, type ReviewDimensions } from './review-policy.js';

/** Reserved bounded-receipt adapter; absent while P2 identity/receipt is BLOCKED. */
export const REVIEW_RECEIPT_ADAPTER_ENABLED = false as const;

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export const BoundedReceiptSchema = z
  .object({
    version: z.literal(1),
    receiptId: z.string().min(1),
    runId: z.string().min(1),
    round: z.number().int().min(1),
    commitSha: z.string().regex(HEX40),
    packetSha256: z.string().regex(HEX64),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    reviewerModel: z.string().min(1),
    implementerModels: z.array(z.string().min(1)).min(1),
    freshContext: z.boolean(),
    isFork: z.boolean(),
    readOnlyBefore: z.string().min(1),
    readOnlyAfter: z.string().min(1),
    readOnlyVerified: z.boolean(),
    verdict: z.enum(['APPROVE', 'CHANGES_REQUESTED']),
    issuedAt: z.string().min(1),
    expiresAt: z.string().min(1),
  })
  .strict();
export type BoundedReceipt = z.infer<typeof BoundedReceiptSchema>;

export interface ExpectedReceiptBinding {
  runId: string;
  round: number;
  commitSha: string;
  packetSha256: string;
  now?: string;
  seenReceiptIds?: readonly string[];
  seenSessions?: readonly string[];
  implementerChatId?: string;
  reviewerChatId?: string;
  beforeDigest?: string;
  afterDigest?: string;
}

const DYNAMIC_MODEL_TOKENS = new Set([
  'auto',
  'fusion',
  'dynamic',
  'router',
  'routing',
  'route',
  'any',
]);

export function normalizeModelIdentity(model: string): string {
  return model.trim().replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').toLowerCase();
}

export function isConcreteModelIdentity(model: string): boolean {
  const normalized = normalizeModelIdentity(model);
  if (normalized.length < 3 || /[?*[\]{}]/.test(normalized)) {
    return false;
  }
  const tokens = normalized.split(/[\s/:@-]+/).filter((part) => part.length > 0);
  if (tokens.length === 0 || tokens.some((token) => DYNAMIC_MODEL_TOKENS.has(token))) {
    return false;
  }
  return true;
}

function receiptError(
  message: string,
  reasonCode:
    | 'RECEIPT_INVALID'
    | 'RECEIPT_EXPIRED'
    | 'RECEIPT_REPLAYED'
    | 'SAME_MODEL'
    | 'SAME_CHAT'
    | 'READONLY_VIOLATION'
    | 'INDEPENDENT_PASS_DISABLED',
): never {
  throw new UiProtocolError(message, {
    reasonCode,
    exitCode: UI_EXIT_CODES.policyRefusal,
  });
}

/** Reserved internal validator; checks every binding before any adapter could exist. */
export function validateBoundedReceipt(
  input: unknown,
  expected: ExpectedReceiptBinding,
): BoundedReceipt {
  const parsed = BoundedReceiptSchema.safeParse(input);
  if (!parsed.success) {
    receiptError('Invalid bounded review receipt schema', 'RECEIPT_INVALID');
  }
  const value = parsed.data;
  if (
    value.runId !== expected.runId ||
    value.round !== expected.round ||
    value.commitSha !== expected.commitSha ||
    value.packetSha256 !== expected.packetSha256
  ) {
    receiptError('Review receipt does not bind current run, round, H, and packet SHA', 'RECEIPT_INVALID');
  }
  if (
    expected.seenReceiptIds?.includes(value.receiptId) ||
    expected.seenSessions?.includes(`${value.sessionId}:${value.turnId}`)
  ) {
    receiptError('Review receipt is replayed', 'RECEIPT_REPLAYED');
  }
  if (
    expected.implementerChatId !== undefined &&
    expected.reviewerChatId !== undefined &&
    expected.implementerChatId === expected.reviewerChatId
  ) {
    receiptError('Same-chat opinion is not an independent review', 'SAME_CHAT');
  }
  if (!isConcreteModelIdentity(value.reviewerModel)) {
    receiptError('Reviewer model identity is not concrete and verifiable', 'RECEIPT_INVALID');
  }
  const implementer = new Set(value.implementerModels.map(normalizeModelIdentity));
  if (value.implementerModels.some((model) => !isConcreteModelIdentity(model))) {
    receiptError('Implementer model identity set is not concrete', 'RECEIPT_INVALID');
  }
  if (implementer.size !== value.implementerModels.length) {
    receiptError('Implementer model set has duplicate normalized identities', 'SAME_MODEL');
  }
  if (implementer.has(normalizeModelIdentity(value.reviewerModel))) {
    receiptError('Reviewer model overlaps implementer model set', 'SAME_MODEL');
  }
  if (!value.freshContext || value.isFork) {
    receiptError('Review must use a fresh non-fork context', 'RECEIPT_INVALID');
  }
  if (
    !value.readOnlyVerified ||
    value.readOnlyBefore !== value.readOnlyAfter ||
    (expected.beforeDigest !== undefined && value.readOnlyBefore !== expected.beforeDigest) ||
    (expected.afterDigest !== undefined && value.readOnlyAfter !== expected.afterDigest)
  ) {
    receiptError('Read-only before/after snapshots are missing or differ', 'READONLY_VIOLATION');
  }
  if (value.verdict !== 'APPROVE') {
    receiptError('Only an explicit APPROVE receipt can advance review', 'RECEIPT_INVALID');
  }
  const issued = Date.parse(value.issuedAt);
  const expires = Date.parse(value.expiresAt);
  const now = Date.parse(expected.now ?? new Date().toISOString());
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || !Number.isFinite(now)) {
    receiptError('Review receipt timestamps are invalid', 'RECEIPT_INVALID');
  }
  if (now >= expires) {
    receiptError('Review receipt has expired', 'RECEIPT_EXPIRED');
  }
  if (expires <= issued) {
    receiptError('Review receipt expires before it was issued', 'RECEIPT_INVALID');
  }
  if (now < issued) {
    receiptError('Review receipt is issued in the future', 'RECEIPT_INVALID');
  }
  return value;
}

export function assertReceiptAdapterDisabled(): never {
  receiptError('No verified receipt adapter exists while P2 is BLOCKED', 'INDEPENDENT_PASS_DISABLED');
}

/** Only a future verified adapter may return anything other than no-receipt dimensions. */
export function resolveReviewFromReceipt(input: {
  receipt?: unknown;
  expected: ExpectedReceiptBinding;
}): ReviewDimensions {
  if (input.receipt === undefined) {
    return { ...NO_RECEIPT_REVIEW_DIMENSIONS };
  }
  validateBoundedReceipt(input.receipt, input.expected);
  return assertReceiptAdapterDisabled();
}
