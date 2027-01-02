import { z } from 'zod';
import { RunStateSchema } from '../core/run-state.js';
import { UI_PROTOCOL_VERSION, UiPhaseSchema } from './protocol.js';

export const UiOriginSchema = z.enum(['ui_trusted', 'legacy_explicit']);
export type UiOrigin = z.infer<typeof UiOriginSchema>;

export const UiSpecDigestSchema = z.union([
  z.string().min(1),
  z
    .object({
      path: z.string().min(1).optional(),
      sha256: z.string().min(1),
      action: z.enum(['create', 'adopt']).optional(),
      mode: z.string().min(1).optional(),
      acIds: z.array(z.string().min(1)).optional(),
      acSetDigest: z.string().min(1).optional(),
      contractDigest: z.string().min(1).optional(),
    })
    .passthrough(),
]);
export type UiSpecDigest = z.infer<typeof UiSpecDigestSchema>;

export const UiOpRefSchema = z.union([
  z.string().min(1),
  z.object({ opId: z.string().min(1) }).passthrough(),
]);
export type UiOpRef = z.infer<typeof UiOpRefSchema>;

export const UiReceiptRefSchema = z.union([
  z.string().min(1),
  z.record(z.string(), z.unknown()),
]);
export type UiReceiptRef = z.infer<typeof UiReceiptRefSchema>;

export const UiInvalidationSchema = z.union([
  z.string().min(1),
  z.object({ reason: z.string().min(1) }).passthrough(),
]);
export type UiInvalidation = z.infer<typeof UiInvalidationSchema>;

export const UiReviewSchema = z
  .object({
    deterministic: z.string().min(1).optional(),
    reviewOpinion: z.string().min(1).optional(),
    modelIdentity: z.string().min(1).optional(),
    context: z.string().min(1).optional(),
    readOnly: z.string().min(1).optional(),
    receipt: z.string().min(1).optional(),
    overall: z.string().min(1).optional(),
  })
  .passthrough();
export type UiReview = z.infer<typeof UiReviewSchema>;

export const UiBranchBindingSchema = z
  .object({
    branchRef: z.string().min(1),
    sourceRef: z.string().min(1).optional(),
    targetRef: z.string().min(1).optional(),
    startHead: z.string().min(1).optional(),
    opId: z.string().min(1).optional(),
    boundAt: z.string().min(1).optional(),
    consumed: z.boolean().optional(),
    consumedAt: z.string().min(1).optional(),
    approvalRef: z.string().min(1).optional(),
  })
  .passthrough();
export type UiBranchBinding = z.infer<typeof UiBranchBindingSchema>;

export const UiRunStateSchema = RunStateSchema.extend({
  protocolVersion: z.literal(UI_PROTOCOL_VERSION),
  phase: UiPhaseSchema,
  rev: z.number().int().min(0),
  origin: UiOriginSchema,
  specDigest: UiSpecDigestSchema,
  approvalRef: z.string().min(1).optional(),
  baseSha: z.string().min(1).optional(),
  startHead: z.string().min(1).optional(),
  expectedHead: z.string().min(1).optional(),
  tree: z.string().min(1).optional(),
  policyDigest: z.string().min(1).optional(),
  round: z.number().int().min(1),
  op: UiOpRefSchema.optional(),
  receiptRefs: z.array(UiReceiptRefSchema),
  review: UiReviewSchema.optional(),
  invalidation: z.array(UiInvalidationSchema),
  branchBinding: UiBranchBindingSchema.optional(),
  autoSelectable: z.boolean(),
  generation: z.number().int().min(1).optional(),
});
export type UiRunState = z.infer<typeof UiRunStateSchema>;
