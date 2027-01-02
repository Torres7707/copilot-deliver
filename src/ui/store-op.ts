import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  UI_PROTOCOL_VERSION,
  UiEnvelopeSchema,
  UiProtocolError,
  assertUiStepAction,
  type UiEnvelope,
  type UiStepAction,
} from './protocol.js';
import {
  assertSafeUiToken,
  parseUiQuarantineMarkerName,
  uiIdDigest,
  uiOpFilePath,
  uiQuarantineDir,
  uiRunOpsDir,
} from './scope.js';
import { toUiIoError } from './store-io.js';
import {
  atomicWriteJson,
  isCaseAlias,
  isEnoent,
  resolveRunScopeIdentity,
  resolveSafeDirPath,
} from './store-atomic.js';
import { removeRecordFileIfExists } from './store-file-io.js';
import { listQuarantineMarkers } from './store-quarantine.js';
import {
  UiOpRecordSchema,
  loadUiOpRecord,
  type UiOpFileOptions,
  type UiOpRecord,
  type UiOpStoreOptions,
} from './store-op-record.js';
import {
  loadUiRunState,
  saveUiRunState,
  type UiRunState,
} from './store-run.js';

export * from './store-op-record.js';

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export type UiOpBeginResult =
  | { kind: 'started'; record: UiOpRecord }
  | { kind: 'replay'; record: UiOpRecord }
  | { kind: 'pending'; record: UiOpRecord };

export type UiOpReconcileDecision =
  | { outcome: 'applied'; result: UiEnvelope; revAfter?: number }
  | { outcome: 'not_applied' }
  | { outcome: 'unknown'; detail?: string };

export type UiOpReconcileResult =
  | { kind: 'replay'; record: UiOpRecord }
  | { kind: 'recovered'; record: UiOpRecord }
  | { kind: 'not_applied' };

function validateOpResultEnvelope(record: UiOpRecord, candidate: UiEnvelope): UiEnvelope {
  const parsedResult = UiEnvelopeSchema.safeParse(candidate);
  if (!parsedResult.success) {
    throw new UiProtocolError('Invalid op result envelope', {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: { issues: parsedResult.error.issues },
    });
  }
  const result = parsedResult.data;
  if (
    result.runId !== record.runId ||
    result.scope !== record.scope ||
    result.opId !== record.opId ||
    result.rev !== record.revBefore + 1
  ) {
    throw new UiProtocolError('Op result envelope does not match op identity or rev', {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: {
        opId: record.opId,
        expectedRev: record.revBefore + 1,
        resultRunId: result.runId,
        resultScope: result.scope,
        resultOpId: result.opId,
        resultRev: result.rev,
      },
    });
  }
  return result;
}

export async function beginUiOp(
  options: UiOpFileOptions & {
    action: UiStepAction | string;
    inputHash: string;
    expectedRev: number;
    now?: string;
  },
): Promise<UiOpBeginResult> {
  const action = assertUiStepAction(options.action);
  if (!Sha256HexSchema.safeParse(options.inputHash).success) {
    throw new UiProtocolError(`Invalid op input hash: ${options.inputHash}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const existing = await loadUiOpRecord(options);
  if (existing) {
    if (existing.inputHash !== options.inputHash || existing.action !== action) {
      throw new UiProtocolError(`Op ${options.opId} was already used with different input`, {
        reasonCode: 'OP_INPUT_MISMATCH',
        exitCode: 2,
        details: {
          opId: options.opId,
          existingAction: existing.action,
          existingInputHash: existing.inputHash,
        },
      });
    }
    return existing.status === 'completed'
      ? { kind: 'replay', record: existing }
      : { kind: 'pending', record: existing };
  }

  const run = await loadUiRunState(options);
  if (!run) {
    throw new UiProtocolError(`Unknown ui run: ${options.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
      details: { runId: options.runId, scope: options.scope },
    });
  }
  if (run.rev !== options.expectedRev) {
    throw new UiProtocolError(
      `Stale rev for ${options.runId}: expected ${options.expectedRev}, actual ${run.rev}`,
      {
        reasonCode: 'STALE_REV',
        exitCode: 2,
        details: {
          runId: options.runId,
          expectedRev: options.expectedRev,
          actualRev: run.rev,
        },
      },
    );
  }
  const now = options.now ?? new Date().toISOString();
  const candidate = {
    protocolVersion: UI_PROTOCOL_VERSION,
    opId: options.opId,
    runId: options.runId,
    scope: options.scope,
    action,
    inputHash: options.inputHash,
    status: 'pending' as const,
    revBefore: options.expectedRev,
    createdAt: now,
    updatedAt: now,
  };
  const parsed = UiOpRecordSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new UiProtocolError('Invalid pending op record', {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  const opPath = uiOpFilePath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
    options.opId,
  );
  await atomicWriteJson(opPath, parsed.data, { rootDir: options.repoRoot, label: 'ui op record' });
  return { kind: 'started', record: parsed.data };
}

export async function completeUiOp(
  options: UiOpFileOptions & {
    inputHash: string;
    result: UiEnvelope;
    revAfter?: number;
    now?: string;
  },
): Promise<UiOpRecord> {
  const existing = await loadUiOpRecord(options);
  if (!existing) {
    throw new UiProtocolError(`Unknown ui op: ${options.opId}`, {
      reasonCode: 'UNKNOWN_OP',
      exitCode: 1,
      details: { opId: options.opId, runId: options.runId, scope: options.scope },
    });
  }
  if (existing.inputHash !== options.inputHash) {
    throw new UiProtocolError(`Op ${options.opId} input hash mismatch`, {
      reasonCode: 'OP_INPUT_MISMATCH',
      exitCode: 2,
      details: { opId: options.opId, existingInputHash: existing.inputHash },
    });
  }
  if (existing.status === 'completed') {
    return existing;
  }
  const validatedResult = validateOpResultEnvelope(existing, options.result);
  const now = options.now ?? new Date().toISOString();
  const candidate = {
    ...existing,
    status: 'completed' as const,
    result: validatedResult,
    ...(options.revAfter !== undefined ? { revAfter: options.revAfter } : {}),
    updatedAt: now,
  };
  const parsed = UiOpRecordSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new UiProtocolError('Invalid completed op record', {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  const opPath = uiOpFilePath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
    options.opId,
  );
  await atomicWriteJson(opPath, parsed.data, { rootDir: options.repoRoot, label: 'ui op record' });
  return parsed.data;
}

export async function commitUiOpState(
  options: UiOpFileOptions & {
    inputHash: string;
    expectedRev: number;
    nextState: UiRunState;
    result: UiEnvelope;
    now?: string;
  },
): Promise<{ state: UiRunState; record: UiOpRecord }> {
  const existing = await loadUiOpRecord(options);
  if (!existing) {
    throw new UiProtocolError(`Unknown ui op: ${options.opId}`, {
      reasonCode: 'UNKNOWN_OP',
      exitCode: 1,
      details: { opId: options.opId, runId: options.runId, scope: options.scope },
    });
  }
  if (existing.inputHash !== options.inputHash) {
    throw new UiProtocolError(`Op ${options.opId} input hash mismatch`, {
      reasonCode: 'OP_INPUT_MISMATCH',
      exitCode: 2,
      details: { opId: options.opId, existingInputHash: existing.inputHash },
    });
  }
  if (existing.revBefore !== options.expectedRev) {
    throw new UiProtocolError(
      `Op ${options.opId} revBefore ${existing.revBefore} does not match expectedRev ${options.expectedRev}`,
      {
        reasonCode: 'STALE_REV',
        exitCode: 2,
        details: {
          opId: options.opId,
          revBefore: existing.revBefore,
          expectedRev: options.expectedRev,
        },
      },
    );
  }
  if (existing.status === 'completed') {
    const run = await loadUiRunState(options);
    if (!run) {
      throw new UiProtocolError(`Unknown ui run: ${options.runId}`, {
        reasonCode: 'UNKNOWN_RUN',
        exitCode: 1,
        details: { runId: options.runId, scope: options.scope },
      });
    }
    return { state: run, record: existing };
  }
  validateOpResultEnvelope(existing, options.result);
  const state = await saveUiRunState({
    ...options,
    state: options.nextState,
    expectedRev: options.expectedRev,
    now: options.now,
  });
  const record = await completeUiOp({
    repoRoot: options.repoRoot,
    stateDir: options.stateDir,
    scope: options.scope,
    runId: options.runId,
    opId: options.opId,
    inputHash: options.inputHash,
    result: options.result,
    revAfter: state.rev,
    now: options.now,
  });
  return { state, record };
}

export async function reconcileUiOp(
  options: UiOpFileOptions & {
    inputHash?: string;
    reconcile: (record: UiOpRecord) => Promise<UiOpReconcileDecision>;
    now?: string;
  },
): Promise<UiOpReconcileResult> {
  const existing = await loadUiOpRecord(options);
  if (!existing) {
    throw new UiProtocolError(`Unknown ui op: ${options.opId}`, {
      reasonCode: 'UNKNOWN_OP',
      exitCode: 1,
      details: { opId: options.opId, runId: options.runId, scope: options.scope },
    });
  }
  if (options.inputHash !== undefined && existing.inputHash !== options.inputHash) {
    throw new UiProtocolError(`Op ${options.opId} input hash mismatch`, {
      reasonCode: 'OP_INPUT_MISMATCH',
      exitCode: 2,
      details: { opId: options.opId, existingInputHash: existing.inputHash },
    });
  }
  if (existing.status === 'completed') {
    return { kind: 'replay', record: existing };
  }
  const decision = await options.reconcile(existing);
  if (decision.outcome === 'unknown') {
    throw new UiProtocolError(`Pending op ${options.opId} requires manual reconciliation`, {
      reasonCode: 'OP_RECONCILIATION_REQUIRED',
      exitCode: 1,
      details: { opId: options.opId, runId: options.runId, detail: decision.detail },
    });
  }
  if (decision.outcome === 'not_applied') {
    const opPath = uiOpFilePath(
      options.repoRoot,
      options.stateDir,
      options.scope,
      options.runId,
      options.opId,
    );
    await removeRecordFileIfExists(opPath, { rootDir: options.repoRoot, label: 'ui op record' });
    return { kind: 'not_applied' };
  }
  const record = await completeUiOp({
    repoRoot: options.repoRoot,
    stateDir: options.stateDir,
    scope: options.scope,
    runId: options.runId,
    opId: options.opId,
    inputHash: existing.inputHash,
    result: decision.result,
    revAfter: decision.revAfter,
    now: options.now,
  });
  return { kind: 'recovered', record };
}

async function assertNoQuarantinedOps(options: UiOpStoreOptions): Promise<void> {
  const quarantineDir = uiQuarantineDir(options.repoRoot, options.stateDir, options.scope);
  const markers = await listQuarantineMarkers(quarantineDir, { rootDir: options.repoRoot });
  const runDigest = uiIdDigest(options.runId);
  const runMarkers = markers.filter((marker) => {
    const parsed = parseUiQuarantineMarkerName(path.basename(marker.markerPath));
    if (parsed?.kind === 'op' && parsed.runDigest === runDigest) {
      return true;
    }
    // A marker whose name cannot be parsed, or whose recorded identity differs only by
    // case, is attributed by its recorded metadata.
    if (marker.metadata?.kind !== 'op') {
      return false;
    }
    const recordedRunId = marker.metadata.runId;
    return (
      recordedRunId === options.runId ||
      (typeof recordedRunId === 'string' && isCaseAlias(options.runId, recordedRunId))
    );
  });
  if (runMarkers.length > 0) {
    throw new UiProtocolError(`Run ${options.runId} has quarantined op records`, {
      reasonCode: 'QUARANTINED_RECORD',
      exitCode: 1,
      details: {
        runId: options.runId,
        scope: options.scope,
        markers: runMarkers,
      },
    });
  }
}

export async function listUiOps(options: UiOpStoreOptions): Promise<UiOpRecord[]> {
  await assertNoQuarantinedOps(options);
  const resolvedScope = await resolveRunScopeIdentity(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
    { label: 'ui ops directory' },
  );
  if (!resolvedScope.exists) {
    return [];
  }
  const opsDir = uiRunOpsDir(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
  );
  const resolvedOps = await resolveSafeDirPath(options.repoRoot, opsDir, {
    create: false,
    label: 'ui ops directory',
  });
  if (!resolvedOps.exists) {
    return [];
  }
  let entries;
  try {
    entries = await readdir(resolvedOps.path, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) {
      return [];
    }
    throw toUiIoError(err, 'list ui op records', { path: resolvedOps.path });
  }
  const records: UiOpRecord[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.tmp-')) {
      continue;
    }
    const opId = entry.name.slice(0, -'.json'.length);
    try {
      assertSafeUiToken(opId, 'opId');
    } catch {
      continue;
    }
    const record = await loadUiOpRecord({ ...options, opId });
    if (record) {
      records.push(record);
    }
  }
  records.sort((a, b) => {
    const created = a.createdAt.localeCompare(b.createdAt);
    return created !== 0 ? created : a.opId.localeCompare(b.opId);
  });
  return records;
}
