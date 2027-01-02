import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  UI_PROTOCOL_VERSION,
  UiEnvelopeSchema,
  UiProtocolError,
  UiStepActionSchema,
} from './protocol.js';
import {
  UI_SCOPE_PATTERN,
  uiOpFilePath,
  uiOpQuarantineMarkerPath,
  uiQuarantineDir,
} from './scope.js';
import { resolveRunScopeIdentity } from './store-atomic.js';
import { readRecordFileIfExists } from './store-file-io.js';
import {
  assertRecordNotQuarantined,
  quarantineRecord,
} from './store-quarantine.js';
import type { UiRunStoreOptions } from './store-run.js';

export const UiOpStatusSchema = z.enum(['pending', 'completed']);
export type UiOpStatus = z.infer<typeof UiOpStatusSchema>;

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const UiOpRecordSchema = z
  .object({
    protocolVersion: z.literal(UI_PROTOCOL_VERSION),
    opId: z.string().min(1),
    runId: z.string().min(1),
    scope: z.string().regex(UI_SCOPE_PATTERN),
    action: UiStepActionSchema,
    inputHash: Sha256HexSchema,
    status: UiOpStatusSchema,
    revBefore: z.number().int().min(0),
    revAfter: z.number().int().min(0).optional(),
    result: UiEnvelopeSchema.optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.status === 'completed' && !value.result) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result'],
        message: 'Completed op requires a stored result',
      });
    }
    if (value.status === 'pending' && value.result) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result'],
        message: 'Pending op must not store a result',
      });
    }
    if (value.status === 'completed' && value.result) {
      if (
        value.result.runId !== value.runId ||
        value.result.scope !== value.scope ||
        value.result.opId !== value.opId ||
        value.result.rev !== value.revBefore + 1
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['result'],
          message: 'Completed op result must match op identity and revBefore+1',
        });
      }
      if (value.revAfter !== undefined && value.revAfter !== value.result.rev) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['revAfter'],
          message: 'Completed op revAfter must match result rev',
        });
      }
    }
  });
export type UiOpRecord = z.infer<typeof UiOpRecordSchema>;

export interface UiOpStoreOptions extends UiRunStoreOptions {
  runId: string;
}

export interface UiOpFileOptions extends UiOpStoreOptions {
  opId: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const nested = source[key];
      if (nested !== undefined) {
        result[key] = canonicalize(nested);
      }
    }
    return result;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value)) ?? 'undefined';
}

export function computeUiOpInputHash(input: unknown): string {
  return createHash('sha256').update(canonicalJson(input), 'utf8').digest('hex');
}

async function quarantineOpRecord(
  options: UiOpFileOptions,
  opPath: string,
  markerPath: string,
  raw: string,
  reason: 'CORRUPT_RECORD' | 'UNSUPPORTED_VERSION',
  metadata?: Record<string, unknown>,
): Promise<never> {
  const info = await quarantineRecord({
    filePath: opPath,
    quarantineDir: uiQuarantineDir(options.repoRoot, options.stateDir, options.scope),
    markerPath,
    reason,
    rootDir: options.repoRoot,
    metadata: {
      kind: 'op',
      runId: options.runId,
      opId: options.opId,
      scope: options.scope,
      ...(metadata ?? {}),
    },
  });
  throw new UiProtocolError(
    reason === 'UNSUPPORTED_VERSION'
      ? `Unsupported ui op record version in ${opPath}`
      : `Corrupt ui op record: ${opPath}`,
    {
      reasonCode: reason,
      exitCode: 1,
      details: { ...info, rawLength: raw.length },
    },
  );
}

async function parseUiOpRecord(
  options: UiOpFileOptions,
  opPath: string,
  markerPath: string,
  raw: string,
): Promise<UiOpRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return quarantineOpRecord(options, opPath, markerPath, raw, 'CORRUPT_RECORD', {
      parseError: true,
    });
  }
  const version =
    typeof parsed === 'object' && parsed !== null && 'protocolVersion' in parsed
      ? (parsed as { protocolVersion?: unknown }).protocolVersion
      : undefined;
  if (version !== UI_PROTOCOL_VERSION) {
    return quarantineOpRecord(options, opPath, markerPath, raw, 'UNSUPPORTED_VERSION', {
      protocolVersion: version,
    });
  }
  const result = UiOpRecordSchema.safeParse(parsed);
  if (
    !result.success ||
    result.data.opId !== options.opId ||
    result.data.runId !== options.runId ||
    result.data.scope !== options.scope
  ) {
    return quarantineOpRecord(options, opPath, markerPath, raw, 'CORRUPT_RECORD', {
      issues: result.success ? [] : result.error.issues,
    });
  }
  return result.data;
}

async function assertOpQuarantineClear(
  options: UiOpFileOptions,
  markerPath: string,
): Promise<void> {
  await assertRecordNotQuarantined(
    markerPath,
    uiQuarantineDir(options.repoRoot, options.stateDir, options.scope),
    'op',
    { runId: options.runId, opId: options.opId },
    'Op',
    { rootDir: options.repoRoot },
  );
}

export async function loadUiOpRecord(
  options: UiOpFileOptions,
): Promise<UiOpRecord | null> {
  const opPath = uiOpFilePath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
    options.opId,
  );
  const markerPath = uiOpQuarantineMarkerPath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
    options.opId,
  );
  await assertOpQuarantineClear(options, markerPath);
  const resolvedScope = await resolveRunScopeIdentity(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
    { label: 'ui run directory' },
  );
  if (!resolvedScope.exists) {
    return null;
  }
  const raw = await readRecordFileIfExists(opPath, { rootDir: options.repoRoot, label: 'ui op record' });
  if (raw === null) {
    return null;
  }
  return parseUiOpRecord(options, opPath, markerPath, raw);
}
