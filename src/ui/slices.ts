import { z } from 'zod';
import type { ProductionFile } from './stage1-snapshot.js';
import type { UiReceiptRef } from './store-run.js';

export interface Stage1BindingEntry {
  acId: string;
  mode: 'ui' | 'logic';
  testFile: string;
  testId: string;
  caseName: string;
  projectName?: string;
  viewport?: string;
  state?: string;
  assertion: { file: string; line: number; column?: number };
  testContentHash: string;
  productionTreeDigest: string;
  baselineTreeDigest: string;
  productionChanged: boolean;
  commandExitCode: number;
  expectedBusinessFailure: string;
  commandResult: string;
  hashScope?: string;
  green?: boolean;
  greenCommandExitCode?: number;
  greenResult?: string;
  recordedAt: string;
}

export interface Stage1SliceRecord {
  kind: 'stage1_slice';
  stage: 1;
  runId: string;
  round: number;
  acIds: string[];
  snapshot: {
    headSha: string;
    statusHash: string;
    indexHash: string;
    productionTreeDigest: string;
    testContentHashes: Record<string, string>;
    /** Production tree captured before the red, used to replay red on the original snapshot. */
    productionFiles: ProductionFile[];
    /** Managed directory holding the captured production bytes for the run. */
    productionSnapshotDir: string;
  };
  bindings: Stage1BindingEntry[];
  implemented: boolean;
  updatedAt: string;
}

export const Stage1SliceRecordSchema = z
  .object({
    kind: z.literal('stage1_slice'),
    stage: z.literal(1),
    runId: z.string().min(1),
    round: z.number().int().min(1),
    acIds: z.array(z.string().min(1)).min(1),
    snapshot: z
      .object({
        headSha: z.string().min(1),
        statusHash: z.string().min(1),
        indexHash: z.string().min(1),
        productionTreeDigest: z.string().min(1),
        testContentHashes: z.record(z.string(), z.string()),
        productionFiles: z
          .array(
            z
              .object({
                path: z.string().min(1),
                hash: z.string().min(1),
                origin: z.enum(['head', 'snapshot']),
              })
              .strict(),
          )
          .default([]),
        productionSnapshotDir: z.string().default(''),
      })
      .strict(),
    bindings: z.array(z.unknown()),
    implemented: z.boolean(),
    updatedAt: z.string().min(1),
  })
  .passthrough();

export function readStage1SliceRecord(receiptRefs: readonly unknown[]): Stage1SliceRecord | undefined {
  for (let index = receiptRefs.length - 1; index >= 0; index -= 1) {
    const candidate = receiptRefs[index];
    const parsed = Stage1SliceRecordSchema.safeParse(candidate);
    if (parsed.success) {
      return parsed.data as Stage1SliceRecord;
    }
  }
  return undefined;
}

export function writeStage1SliceRecord(
  receiptRefs: readonly unknown[],
  record: Stage1SliceRecord,
): UiReceiptRef[] {
  const retained = receiptRefs.filter(
    (item) => Stage1SliceRecordSchema.safeParse(item).success === false,
  );
  return [...retained, record] as UiReceiptRef[];
}

export function invalidateStage1SliceRecord(
  receiptRefs: readonly unknown[],
  reason: string,
  now: string,
): UiReceiptRef[] {
  return receiptRefs.map((item) => {
    const parsed = Stage1SliceRecordSchema.safeParse(item);
    if (!parsed.success) return item;
    return {
      ...parsed.data,
      invalidated: { reason, at: now },
    };
  }) as UiReceiptRef[];
}

export function completedAcIdsFromRecord(record: Stage1SliceRecord | undefined): string[] {
  if (!record || record.implemented !== true) return [];
  return record.bindings
    .filter((binding) => (binding as Stage1BindingEntry).green === true)
    .map((binding) => (binding as Stage1BindingEntry).acId);
}
