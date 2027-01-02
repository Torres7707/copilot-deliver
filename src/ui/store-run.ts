import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { type RunStage, type RunStatus } from '../core/run-state.js';
import { UI_PROTOCOL_VERSION, UiProtocolError, type UiPhase } from './protocol.js';
import {
  assertSafeUiRunId,
  uiQuarantineDir,
  uiRunFilePath,
  uiRunQuarantineMarkerPath,
  uiScopeDir,
} from './scope.js';
import { toUiIoError } from './store-io.js';
import {
  assertSafeRegularFile,
  atomicWriteJson,
  isEnoent,
  readFileIfExists,
  resolveRunScopeIdentity,
  resolveSafeDirPath,
} from './store-atomic.js';
import { readRecordFileIfExists } from './store-file-io.js';
import {
  assertRecordNotQuarantined,
  listQuarantineMarkers,
  quarantineRecord,
} from './store-quarantine.js';
import {
  UiRunStateSchema,
  type UiBranchBinding,
  type UiInvalidation,
  type UiOpRef,
  type UiOrigin,
  type UiReceiptRef,
  type UiReview,
  type UiRunState,
  type UiSpecDigest,
} from './store-run-schema.js';

export * from './store-run-schema.js';

export interface CreateUiRunStateInput {
  runId: string;
  slug: string;
  input: string;
  origin: UiOrigin;
  specDigest: UiSpecDigest;
  phase?: UiPhase;
  status?: RunStatus;
  stage?: RunStage;
  specPath?: string;
  approvalRef?: string;
  baseSha?: string;
  startHead?: string;
  expectedHead?: string;
  tree?: string;
  policyDigest?: string;
  round?: number;
  op?: UiOpRef;
  receiptRefs?: UiReceiptRef[];
  review?: UiReview;
  invalidation?: UiInvalidation[];
  branchBinding?: UiBranchBinding;
  autoSelectable?: boolean;
  maxRepairRounds?: number;
  repairRound?: number;
  branch?: string;
  worktreePath?: string;
  generation?: number;
  now?: string;
}

export interface UiRunStoreOptions {
  repoRoot: string;
  stateDir: string;
  scope: string;
}

export interface UiRunFileOptions extends UiRunStoreOptions {
  runId: string;
}

export function buildUiRunState(seed: CreateUiRunStateInput): UiRunState {
  const now = seed.now ?? new Date().toISOString();
  const candidate: Record<string, unknown> = {
    runId: seed.runId,
    slug: seed.slug,
    input: seed.input,
    status: seed.status ?? 'running',
    stage: seed.stage ?? 'stage-0-disambiguate',
    repairRound: seed.repairRound ?? 0,
    maxRepairRounds: seed.maxRepairRounds ?? 3,
    ...(seed.branch !== undefined ? { branch: seed.branch } : {}),
    ...(seed.worktreePath !== undefined ? { worktreePath: seed.worktreePath } : {}),
    ...(seed.specPath !== undefined ? { specPath: seed.specPath } : {}),
    ...(seed.generation !== undefined ? { generation: seed.generation } : {}),
    protocolVersion: UI_PROTOCOL_VERSION,
    phase: seed.phase ?? 'stage0',
    rev: 1,
    origin: seed.origin,
    specDigest: seed.specDigest,
    ...(seed.approvalRef !== undefined ? { approvalRef: seed.approvalRef } : {}),
    ...(seed.baseSha !== undefined ? { baseSha: seed.baseSha } : {}),
    ...(seed.startHead !== undefined ? { startHead: seed.startHead } : {}),
    ...(seed.expectedHead !== undefined ? { expectedHead: seed.expectedHead } : {}),
    ...(seed.tree !== undefined ? { tree: seed.tree } : {}),
    ...(seed.policyDigest !== undefined ? { policyDigest: seed.policyDigest } : {}),
    round: seed.round ?? 1,
    ...(seed.op !== undefined ? { op: seed.op } : {}),
    receiptRefs: seed.receiptRefs ?? [],
    ...(seed.review !== undefined ? { review: seed.review } : {}),
    invalidation: seed.invalidation ?? [],
    ...(seed.branchBinding !== undefined ? { branchBinding: seed.branchBinding } : {}),
    autoSelectable: seed.autoSelectable ?? false,
    createdAt: now,
    updatedAt: now,
  };
  const parsed = UiRunStateSchema.safeParse(candidate);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid ui run state: ${summary}`, {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

async function quarantineRunRecord(
  options: UiRunFileOptions,
  runPath: string,
  markerPath: string,
  raw: string,
  reason: 'CORRUPT_RECORD' | 'UNSUPPORTED_VERSION',
  metadata?: Record<string, unknown>,
): Promise<never> {
  const info = await quarantineRecord({
    filePath: runPath,
    quarantineDir: uiQuarantineDir(options.repoRoot, options.stateDir, options.scope),
    markerPath,
    reason,
    rootDir: options.repoRoot,
    metadata: { kind: 'run', runId: options.runId, scope: options.scope, ...(metadata ?? {}) },
  });
  throw new UiProtocolError(
    reason === 'UNSUPPORTED_VERSION'
      ? `Unsupported ui run record version in ${runPath}`
      : `Corrupt ui run record: ${runPath}`,
    {
      reasonCode: reason,
      exitCode: 1,
      details: { ...info, rawLength: raw.length },
    },
  );
}

async function parseUiRunRecord(
  options: UiRunFileOptions,
  runPath: string,
  markerPath: string,
  raw: string,
): Promise<UiRunState> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return quarantineRunRecord(options, runPath, markerPath, raw, 'CORRUPT_RECORD', {
      parseError: true,
    });
  }
  const version =
    typeof parsed === 'object' && parsed !== null && 'protocolVersion' in parsed
      ? (parsed as { protocolVersion?: unknown }).protocolVersion
      : undefined;
  if (version !== UI_PROTOCOL_VERSION) {
    return quarantineRunRecord(options, runPath, markerPath, raw, 'UNSUPPORTED_VERSION', {
      protocolVersion: version,
    });
  }
  const result = UiRunStateSchema.safeParse(parsed);
  if (!result.success || result.data.runId !== options.runId) {
    return quarantineRunRecord(options, runPath, markerPath, raw, 'CORRUPT_RECORD', {
      issues: result.success ? [] : result.error.issues,
      recordedRunId: result.success ? result.data.runId : undefined,
    });
  }
  return result.data;
}

async function assertRunQuarantineClear(
  options: UiRunStoreOptions,
  runId: string,
  markerPath: string,
): Promise<void> {
  await assertRecordNotQuarantined(
    markerPath,
    uiQuarantineDir(options.repoRoot, options.stateDir, options.scope),
    'run',
    { runId },
    'Run',
    { rootDir: options.repoRoot },
  );
}

export async function loadUiRunState(options: UiRunFileOptions): Promise<UiRunState | null> {
  const runPath = uiRunFilePath(options.repoRoot, options.stateDir, options.scope, options.runId);
  const markerPath = uiRunQuarantineMarkerPath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
  );
  await assertRunQuarantineClear(options, options.runId, markerPath);
  const resolvedScope = await resolveRunScopeIdentity(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
    { label: 'ui run record' },
  );
  if (!resolvedScope.exists) {
    return null;
  }
  const raw = await readRecordFileIfExists(runPath, { rootDir: options.repoRoot, label: 'ui run record' });
  if (raw === null) {
    return null;
  }
  return parseUiRunRecord(options, runPath, markerPath, raw);
}

export async function createUiRunState(
  options: UiRunStoreOptions & { seed: CreateUiRunStateInput },
): Promise<UiRunState> {
  const runPath = uiRunFilePath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.seed.runId,
  );
  const markerPath = uiRunQuarantineMarkerPath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.seed.runId,
  );
  await assertRunQuarantineClear(options, options.seed.runId, markerPath);
  const resolvedDir = await resolveRunScopeIdentity(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.seed.runId,
    {
    create: true,
    label: 'ui run directory',
    },
  );
  const safeRunPath = path.join(resolvedDir.path, path.basename(runPath));
  const existing = await assertSafeRegularFile(safeRunPath, { label: 'ui run record' });
  if (existing.exists) {
    throw new UiProtocolError(`Run ${options.seed.runId} already exists in scope`, {
      reasonCode: 'RUN_ALREADY_EXISTS',
      exitCode: 2,
      details: { runId: options.seed.runId, scope: options.scope, path: runPath },
    });
  }
  const state = buildUiRunState(options.seed);
  if (state.runId !== options.seed.runId) {
    throw new UiProtocolError('Run seed runId mismatch', {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: { expected: options.seed.runId, actual: state.runId },
    });
  }
  await atomicWriteJson(runPath, state, { rootDir: options.repoRoot, label: 'ui run record' });
  return state;
}

export async function saveUiRunState(
  options: UiRunFileOptions & { state: UiRunState; expectedRev: number; now?: string },
): Promise<UiRunState> {
  const existing = await loadUiRunState(options);
  if (!existing) {
    throw new UiProtocolError(`Unknown ui run: ${options.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
      details: { runId: options.runId, scope: options.scope },
    });
  }
  if (existing.rev !== options.expectedRev) {
    throw new UiProtocolError(
      `Stale rev for ${options.runId}: expected ${options.expectedRev}, actual ${existing.rev}`,
      {
        reasonCode: 'STALE_REV',
        exitCode: 2,
        details: {
          runId: options.runId,
          expectedRev: options.expectedRev,
          actualRev: existing.rev,
        },
      },
    );
  }
  if (options.state.runId !== options.runId) {
    throw new UiProtocolError('Run state runId mismatch', {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: { expected: options.runId, actual: options.state.runId },
    });
  }
  const candidate = {
    ...options.state,
    protocolVersion: UI_PROTOCOL_VERSION,
    rev: options.expectedRev + 1,
    createdAt: existing.createdAt,
    updatedAt: options.now ?? options.state.updatedAt,
  };
  const parsed = UiRunStateSchema.safeParse(candidate);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid ui run state: ${summary}`, {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  const runPath = uiRunFilePath(
    options.repoRoot,
    options.stateDir,
    options.scope,
    options.runId,
  );
  await atomicWriteJson(runPath, parsed.data, {
    rootDir: options.repoRoot,
    label: 'ui run record',
  });
  return parsed.data;
}

export async function listUiRunStates(options: UiRunStoreOptions): Promise<UiRunState[]> {
  const scopeDir = uiScopeDir(options.repoRoot, options.stateDir, options.scope);
  const quarantineDir = uiQuarantineDir(options.repoRoot, options.stateDir, options.scope);
  const markers = await listQuarantineMarkers(quarantineDir, { rootDir: options.repoRoot });
  if (markers.length > 0) {
    throw new UiProtocolError(`Scope ${options.scope} has quarantined records`, {
      reasonCode: 'QUARANTINED_RECORD',
      exitCode: 1,
      details: { scope: options.scope, markers },
    });
  }
  const resolvedScope = await resolveSafeDirPath(options.repoRoot, scopeDir, {
    create: false,
    label: 'ui scope directory',
  });
  if (!resolvedScope.exists) {
    return [];
  }
  let entries;
  try {
    entries = await readdir(resolvedScope.path, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) {
      return [];
    }
    throw toUiIoError(err, 'list ui run records', { path: resolvedScope.path });
  }
  const states: UiRunState[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.tmp-')) {
      continue;
    }
    const runId = entry.name.slice(0, -'.json'.length);
    try {
      // A reserved run id can never own a state file, so such a file is not a run record.
      assertSafeUiRunId(runId);
    } catch {
      continue;
    }
    const runPath = uiRunFilePath(options.repoRoot, options.stateDir, options.scope, runId);
    const markerPath = uiRunQuarantineMarkerPath(
      options.repoRoot,
      options.stateDir,
      options.scope,
      runId,
    );
    const raw = await readFileIfExists(runPath, {
      rootDir: options.repoRoot,
      label: 'ui run record',
    });
    if (raw === null) {
      continue;
    }
    const state = await parseUiRunRecord(
      { ...options, runId },
      runPath,
      markerPath,
      raw,
    );
    states.push(state);
  }
  states.sort((a, b) => {
    const updated = b.updatedAt.localeCompare(a.updatedAt);
    if (updated !== 0) {
      return updated;
    }
    const created = b.createdAt.localeCompare(a.createdAt);
    if (created !== 0) {
      return created;
    }
    return a.runId.localeCompare(b.runId);
  });
  return states;
}
