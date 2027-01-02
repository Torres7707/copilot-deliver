import { lstat } from 'node:fs/promises';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';
import { parsePrepareTestsPayload } from './red.js';
import {
  Stage1SliceRecordSchema,
  readStage1SliceRecord,
  type Stage1SliceRecord,
} from './slices.js';
import { Stage0ClearReceiptSchema } from './stage0.js';
import { computeScopeKey, uiScopeDir, type WorktreeScope } from './scope.js';
import { isEnoent } from './store-atomic.js';
import { loadUiRunState } from './store.js';
import type { UiReceiptRef, UiRunState } from './store-run.js';

export interface GenerationScope {
  scopeId: string;
  generation: number;
}

export interface ScopedRunCandidate {
  run: UiRunState;
  scopeId: string;
  branchRef: string;
  generation: number;
}

/** Existing contiguous generations 1..N for one owned worktreeKey/branchRef scope family. */
export async function listExistingGenerationScopes(
  root: string,
  stateDir: string,
  worktreeKey: string,
  branchRef: string,
): Promise<GenerationScope[]> {
  const scopes: GenerationScope[] = [];
  for (let generation = 1; ; generation += 1) {
    const scopeId = computeScopeKey(worktreeKey, branchRef, generation);
    const scopeDir = uiScopeDir(root, stateDir, scopeId);
    try {
      await lstat(scopeDir);
    } catch (err) {
      if (isEnoent(err)) break;
      throw err;
    }
    scopes.push({ scopeId, generation });
  }
  return scopes;
}

export async function collectOwnedBranchRuns(
  root: string,
  stateDir: string,
  worktreeKey: string,
  branchRef: string,
  runId: string,
): Promise<ScopedRunCandidate[]> {
  const candidates: ScopedRunCandidate[] = [];
  const generations = await listExistingGenerationScopes(root, stateDir, worktreeKey, branchRef);
  for (const { scopeId, generation } of generations) {
    const run = await loadUiRunState({ repoRoot: root, stateDir, scope: scopeId, runId });
    if (run !== null) candidates.push({ run, scopeId, branchRef, generation });
  }
  return candidates;
}

const LOCAL_BRANCH_REF_PATTERN = /^refs\/heads\/[^\s]+$/;

export async function listOtherLocalBranchRefs(
  root: string,
  currentBranchRef: string,
  commandRunner?: CommandRunner,
): Promise<string[]> {
  const refs: string[] = [];
  const add = (ref: string): void => {
    if (ref === currentBranchRef || refs.includes(ref)) return;
    if (!LOCAL_BRANCH_REF_PATTERN.test(ref) || ref.includes('..')) return;
    refs.push(ref);
  };
  add('refs/heads/main');
  add('refs/heads/master');
  const runner = commandRunner ?? new NodeCommandRunner();
  const result = await runner.run(
    'git',
    ['for-each-ref', '--format=%(refname)', 'refs/heads'],
    { cwd: root },
  );
  if (result.exitCode === 0) {
    for (const line of result.stdout.split('\n')) add(line.trim());
  }
  return refs;
}

export function candidateRank(
  candidate: ScopedRunCandidate,
  currentScope: WorktreeScope,
): number {
  if (candidate.run.phase !== 'stale') {
    return candidate.branchRef === currentScope.branchRef ||
      candidate.run.branchBinding?.branchRef === currentScope.branchRef
      ? 1
      : 2;
  }
  return candidate.branchRef === currentScope.branchRef ? 3 : 4;
}

export function hasStage0ClearReceipt(run: UiRunState): boolean {
  return run.receiptRefs.some((receipt) => {
    const parsed = Stage0ClearReceiptSchema.safeParse(receipt);
    return parsed.success && parsed.data.status === 'clear';
  });
}

export function isSliceRecordInvalidated(record: Stage1SliceRecord | undefined): boolean {
  if (record === undefined) return false;
  return 'invalidated' in record && record.invalidated !== undefined;
}

export function clearSliceCompletionForAcs(
  receiptRefs: readonly UiReceiptRef[],
  targetAcIds?: readonly string[],
): UiReceiptRef[] {
  let index = -1;
  let found: Stage1SliceRecord | undefined;
  for (let i = 0; i < receiptRefs.length; i += 1) {
    const parsed = Stage1SliceRecordSchema.safeParse(receiptRefs[i]);
    if (parsed.success) {
      index = i;
      // The schema validates every field; only `bindings` stays unknown[] in its inferred type.
      found = parsed.data as Stage1SliceRecord;
    }
  }
  if (found === undefined || index < 0) {
    return [...receiptRefs];
  }
  const targets = targetAcIds !== undefined ? new Set(targetAcIds) : undefined;
  const bindings = found.bindings.map((binding) =>
    targets === undefined || targets.has(binding.acId) ? { ...binding, green: false } : binding,
  );
  const nextRecord: Stage1SliceRecord = {
    kind: found.kind,
    stage: found.stage,
    runId: found.runId,
    round: found.round,
    acIds: found.acIds,
    snapshot: found.snapshot,
    bindings,
    implemented: bindings.some((binding) => binding.green === true),
    updatedAt: found.updatedAt,
  };
  // `UiReceiptRef` is an open record; the validated slice record is a fixed interface.
  const nextReceipt = nextRecord as unknown as UiReceiptRef;
  return [...receiptRefs.slice(0, index), nextReceipt, ...receiptRefs.slice(index + 1)];
}

export function assertPrepareTestsPreLockEligible(run: UiRunState, payload: unknown): void {
  if (run.phase !== 'stage1' && run.phase !== 'repair') {
    throw new UiProtocolError(`prepare_tests is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'prepare_tests', phase: run.phase },
    });
  }
  if (!hasStage0ClearReceipt(run)) {
    throw new UiProtocolError('Stage 0 clear receipt is required before Stage 1', {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'prepare_tests', phase: run.phase },
    });
  }
  parsePrepareTestsPayload(payload);
}

export function assertRunGatesEligible(run: UiRunState): void {
  const allowed =
    run.phase === 'stage2' || (run.phase === 'repair' && run.stage === 'stage-2-implement');
  if (!allowed) {
    throw new UiProtocolError(`run_gates is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'run_gates', phase: run.phase, stage: run.stage },
    });
  }
  if (!hasStage0ClearReceipt(run)) {
    throw new UiProtocolError('Stage 0 clear receipt is required before gates', {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'run_gates', phase: run.phase },
    });
  }
  const record = readStage1SliceRecord(run.receiptRefs);
  if (
    record === undefined ||
    isSliceRecordInvalidated(record) ||
    record.implemented !== true ||
    record.bindings.length === 0 ||
    record.bindings.some((binding) => binding.green !== true)
  ) {
    throw new UiProtocolError('run_gates requires an implemented slice whose bound tests are green', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
      details: { action: 'run_gates', phase: run.phase, stage: run.stage },
    });
  }
}

export function assertImplementSliceEligible(run: UiRunState): void {
  if (run.phase === 'repair' && run.stage === 'stage-1-contract-tests') {
    throw new UiProtocolError('implement_slice cannot skip Stage 1 contract tests during repair', {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'implement_slice', phase: run.phase, stage: run.stage },
    });
  }
  const record = readStage1SliceRecord(run.receiptRefs);
  if (record === undefined || record.bindings.length === 0 || isSliceRecordInvalidated(record)) {
    throw new UiProtocolError('implement_slice requires a current Stage 1 red binding', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
      details: { action: 'implement_slice', phase: run.phase, stage: run.stage },
    });
  }
}
