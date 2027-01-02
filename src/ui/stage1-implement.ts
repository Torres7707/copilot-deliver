import { UiProtocolError } from './protocol.js';
import { readStage1SliceRecord, writeStage1SliceRecord, type Stage1SliceRecord } from './slices.js';
import {
  captureProductionTree,
  changedTestFiles,
  readFileHashes,
  resolveHeadSha,
} from './stage1-snapshot.js';
import { assertStage0Clear, readSpecAcs, verifyBranch } from './stage1-preconditions.js';
import { replayRedOnBaseline, verifySliceGreen } from './stage1-green.js';
import {
  acModesOf,
  specShaOf,
  stage1RepairResult,
  type Stage1Context,
  type UiStage1TransitionResult,
} from './stage1-shared.js';
import type { UiRunState } from './store-run.js';

export async function applyImplementSlice(
  run: UiRunState,
  payload: unknown,
  ctx: Stage1Context,
): Promise<UiStage1TransitionResult> {
  if (run.phase !== 'stage2') {
    throw new UiProtocolError(`implement_slice is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
    });
  }
  if (
    payload !== undefined &&
    (typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload) ||
      Object.keys(payload as object).length > 0)
  ) {
    throw new UiProtocolError('implement_slice accepts an empty object only', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  assertStage0Clear(run);
  await verifyBranch(run, ctx.repoRoot);
  const record = readStage1SliceRecord(run.receiptRefs);
  if (!record || record.bindings.length === 0) {
    throw new UiProtocolError('No red binding recorded; record_red must run first', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
    });
  }
  const now = ctx.now ?? new Date().toISOString();
  const changedTests = await changedTestFiles(ctx.repoRoot);
  const currentProduction = await captureProductionTree(ctx.repoRoot);
  const changedFiles = [
    ...currentProduction
      .filter((entry) => entry.origin === 'snapshot')
      .map((entry) => ({ path: entry.path, hash: entry.hash })),
    ...changedTests,
  ];
  const boundTestFiles = record.bindings.map((binding) => binding.testFile);
  const trackedTestHashes: Record<string, string> = { ...record.snapshot.testContentHashes };
  for (const binding of record.bindings) {
    trackedTestHashes[binding.testFile] ??= binding.testContentHash;
  }
  const trackedTestFiles = Object.keys(trackedTestHashes);
  const currentTestHashes = await readFileHashes(ctx.repoRoot, trackedTestFiles);
  const changedBoundTests = trackedTestFiles.some((testFile) => {
    const currentHash = currentTestHashes.get(testFile);
    return currentHash !== undefined && currentHash !== trackedTestHashes[testFile];
  });
  const acs = await readSpecAcs(run, ctx.repoRoot);
  const suiteContext = {
    ctx,
    run,
    record,
    acModes: acModesOf(acs, record.acIds),
    specPath: run.specPath ?? 'docs/specs/order-export.md',
    specSha: specShaOf(run),
    commitSha: await resolveHeadSha(ctx.repoRoot),
  };
  if (changedBoundTests) {
    const replay = await replayRedOnBaseline({
      ...suiteContext,
      testFiles: [...new Set([...boundTestFiles, ...changedTests.map((entry) => entry.path)])],
    });
    if (!replay.ok) {
      return stage1RepairResult(
        run,
        'PRECONDITION_FAILED',
        { status: 'RED_REPLAY_FAILED', stage: 1, replay: replay.status },
        'Modified tests failed red replay on the original production snapshot; repair returned to Stage 1.',
        now,
      );
    }
  }
  const green = await verifySliceGreen(suiteContext);
  if (!green.ok) {
    return stage1RepairResult(
      run,
      'PRECONDITION_FAILED',
      {
        status: green.status,
        stage: 2,
        acId: green.acId,
        exitCode: green.exitCode,
      },
      `Slice is not green (${green.status}); the bound ACs must pass before the gates run.`,
      now,
    );
  }
  const nextRecord: Stage1SliceRecord = {
    ...record,
    bindings: record.bindings.map((binding) => ({
      ...binding,
      green: true,
      greenCommandExitCode: green.exitCode,
      greenResult: `exit ${green.exitCode}`,
    })),
    implemented: true,
    updatedAt: now,
  };
  const state: UiRunState = {
    ...run,
    phase: 'stage2',
    status: 'running',
    stage: 'stage-2-implement',
    receiptRefs: writeStage1SliceRecord(run.receiptRefs, nextRecord),
    updatedAt: now,
  };
  return {
    state,
    phase: 'stage2',
    nextAction: 'run_gates',
    reasonCode: 'OK',
    resultKind: 'in_progress',
    exitCode: 0,
    facts: {
      status: 'slice_implemented',
      stage: 2,
      acIds: record.acIds,
      allGreen: true,
      greenExitCode: green.exitCode,
      changedFiles: changedFiles.map((entry) => entry.path),
      changedTestFiles: changedTests.map((entry) => entry.path),
    },
    artifacts: {},
    userMessage: 'Slice implemented with bound tests green. Return to T15 to run gates.',
  };
}
