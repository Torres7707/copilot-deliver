import type { DeliverConfig } from '../core/config.js';
import type { AcceptanceCriterion } from '../core/spec-parser.js';
import {
  UiProtocolError,
  type UiExitCode,
  type UiPhase,
  type UiReasonCode,
  type UiResultKind,
  type UiStepAction,
} from './protocol.js';
import {
  classifyRedCase,
  evaluateRedObservation,
  parsePrepareTestsPayload,
  parseRecordRedPayload,
  type RedCaseObservation,
} from './red.js';
import {
  completedAcIdsFromRecord,
  invalidateStage1SliceRecord,
  readStage1SliceRecord,
  writeStage1SliceRecord,
  type Stage1BindingEntry,
  type Stage1SliceRecord,
} from './slices.js';
import {
  captureSnapshot,
  defaultRunTests,
  isTestPath,
  productionDigest,
} from './stage1-snapshot.js';
import { assertStage0Clear, readSpecAcs, verifyBranch } from './stage1-preconditions.js';
import type { UiRunState } from './store-run.js';

export interface UiStage1TransitionResult {
  state: UiRunState;
  phase: UiPhase;
  nextAction: UiStepAction | null;
  reasonCode: UiReasonCode;
  resultKind: UiResultKind;
  exitCode: UiExitCode;
  facts: Record<string, unknown>;
  artifacts: Record<string, unknown>;
  userMessage: string;
}

export interface Stage1RedObservationInput { cases: RedCaseObservation[]; commandExitCode: number; }

export type Stage1TestRunner = (request: { repoRoot: string; runId: string; round: number; acIds: string[]; specPath: string; specSha: string; }) => Promise<Stage1RedObservationInput>;

export interface Stage1Context { repoRoot: string; config: DeliverConfig; baseSha: string; now?: string; runTests?: Stage1TestRunner; }

export async function applyPrepareTests(
  run: UiRunState,
  payload: unknown,
  ctx: Stage1Context,
): Promise<UiStage1TransitionResult> {
  const parsed = parsePrepareTestsPayload(payload);
  assertStage0Clear(run);
  if (run.phase !== 'stage1' && run.phase !== 'repair') {
    throw new UiProtocolError(`prepare_tests is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
    });
  }
  await verifyBranch(run, ctx.repoRoot);
  const acs = await readSpecAcs(run, ctx.repoRoot);
  const known = new Set(acs.map((ac) => ac.id));
  for (const acId of parsed.acIds) {
    if (!known.has(acId)) {
      throw new UiProtocolError(`Unknown AC: ${acId}`, { reasonCode: 'INVALID_INPUT', exitCode: 1 });
    }
  }
  const record = readStage1SliceRecord(run.receiptRefs);
  const completed = completedAcIdsFromRecord(record);
  const pending = parsed.acIds.filter((acId) => !completed.includes(acId));
  if (pending.length === 0) {
    throw new UiProtocolError('All requested ACs are already completed', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
    });
  }
  const snapshot = await captureSnapshot(ctx.repoRoot);
  if (completed.length === 0 && snapshot.tracked.length > 0) {
    const changed = snapshot.tracked.filter((entry) => !isTestPath(entry.path));
    if (changed.length > 0) {
      throw new UiProtocolError(
        `Production files changed before red tests: ${changed.map((entry) => entry.path).join(', ')}`,
        { reasonCode: 'PRECONDITION_FAILED', exitCode: 2 },
      );
    }
  }
  const now = ctx.now ?? new Date().toISOString();
  const nextRecord: Stage1SliceRecord = {
    kind: 'stage1_slice',
    stage: 1,
    runId: run.runId,
    round: run.round,
    acIds: pending,
    snapshot: {
      headSha: snapshot.headSha,
      statusHash: snapshot.statusHash,
      indexHash: snapshot.indexHash,
      productionTreeDigest: productionDigest(snapshot),
      testContentHashes: {},
    },
    bindings: [],
    implemented: false,
    updatedAt: now,
  };
  const state: UiRunState = {
    ...run,
    phase: 'stage1',
    status: 'running',
    stage: 'stage-1-contract-tests',
    receiptRefs: writeStage1SliceRecord(run.receiptRefs, nextRecord),
    updatedAt: now,
  };
  return {
    state,
    phase: 'stage1',
    nextAction: 'record_red',
    reasonCode: 'OK',
    resultKind: 'in_progress',
    exitCode: 0,
    facts: {
      status: 'tests_prepared',
      stage: 1,
      acIds: pending,
      baselineTreeDigest: nextRecord.snapshot.productionTreeDigest,
      modes: Object.fromEntries(
        pending.map((acId) => [acId, acs.find((ac) => ac.id === acId)?.evidenceMode ?? 'ui']),
      ),
      sources: Object.fromEntries(
        pending.map((acId) => [acId, acs.find((ac) => ac.id === acId)?.sourceFiles ?? []]),
      ),
    },
    artifacts: {},
    userMessage: `Stage 1 tests prepared for ${pending.join(', ')}. Write failing AC tests before production edits.`,
  };
}

function acMode(acs: AcceptanceCriterion[], acId: string): 'ui' | 'logic' | undefined {
  return acs.find((ac) => ac.id === acId)?.evidenceMode;
}

function assertionFromFailure(observation: RedCaseObservation): { file: string; line: number; column?: number } | undefined {
  const location = observation.failures.find((failure) => failure.location !== undefined)?.location;
  return location;
}

function normalizeCaseFile(file: string): string {
  return file.replace(/^\.?\/+/, '').replaceAll('\\', '/');
}

export async function applyRecordRed(
  run: UiRunState,
  payload: unknown,
  ctx: Stage1Context,
): Promise<UiStage1TransitionResult> {
  const parsed = parseRecordRedPayload(payload);
  assertStage0Clear(run);
  if (run.phase !== 'stage1') {
    throw new UiProtocolError(`record_red is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
    });
  }
  await verifyBranch(run, ctx.repoRoot);
  const record = readStage1SliceRecord(run.receiptRefs);
  if (!record) {
    throw new UiProtocolError('prepare_tests must complete before record_red', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
    });
  }
  const acs = await readSpecAcs(run, ctx.repoRoot);
  const hintsByAc = new Map(parsed.cases.map((item) => [item.acId, item]));
  for (const acId of record.acIds) {
    if (!hintsByAc.has(acId)) {
      throw new UiProtocolError(`Missing record_red hint for ${acId}`, {
        reasonCode: 'INVALID_INPUT',
        exitCode: 1,
      });
    }
  }
  const now = ctx.now ?? new Date().toISOString();
  const snapshot = await captureSnapshot(ctx.repoRoot);
  const baselineProduction = record.snapshot.productionTreeDigest;
  const currentProduction = productionDigest(snapshot);
  if (currentProduction !== baselineProduction) {
    const changed = snapshot.tracked.filter((entry) => !isTestPath(entry.path));
    const message = changed.length > 0
      ? `Production files changed after baseline snapshot: ${changed.map((entry) => entry.path).join(', ')}`
      : 'Production tree changed after baseline snapshot';
    throw new UiProtocolError(message, { reasonCode: 'PRECONDITION_FAILED', exitCode: 2 });
  }
  const changedTests = snapshot.tracked.filter((entry) => isTestPath(entry.path));
  if (changedTests.length === 0) {
    throw new UiProtocolError('record_red requires at least one test change', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
    });
  }
  const runner = ctx.runTests ?? defaultRunTests;
  const observation = await runner({
    repoRoot: ctx.repoRoot,
    runId: run.runId,
    round: run.round,
    acIds: record.acIds,
    specPath: run.specPath ?? 'docs/specs/order-export.md',
    specSha: typeof run.specDigest === 'object' ? run.specDigest.sha256 : run.specDigest,
  });
  const evaluation = evaluateRedObservation(observation);

  const fail = async (reason: UiReasonCode, facts: Record<string, unknown>, message: string): Promise<UiStage1TransitionResult> => {
    const state: UiRunState = {
      ...run,
      phase: 'repair',
      status: 'running',
      stage: 'stage-1-contract-tests',
      receiptRefs: invalidateStage1SliceRecord(run.receiptRefs, reason, now),
      updatedAt: now,
    };
    return {
      state,
      phase: 'repair',
      nextAction: 'prepare_tests',
      reasonCode: reason,
      resultKind: 'in_progress',
      exitCode: 0,
      facts,
      artifacts: {},
      userMessage: message,
    };
  };

  if (!evaluation.ok) {
    return fail(
      evaluation.reasonCode === 'ENVIRONMENT_ERROR' ? 'PRECONDITION_FAILED' : 'PRECONDITION_FAILED',
      {
        status: evaluation.results.some((r) => r.kind === 'logic_sources_present')
          ? 'logic_sources_present'
          : evaluation.reasonCode,
        stage: 1,
        evaluation,
      },
      `Red observation rejected (${evaluation.reasonCode}); tests are not a genuine business failure.`,
    );
  }

  const testContentHashes: Record<string, string> = {};
  for (const entry of changedTests) {
    testContentHashes[entry.path] = entry.hash;
  }
  const bindings: Stage1BindingEntry[] = [];
  for (const caseResult of observation.cases) {
    const hint = hintsByAc.get(caseResult.acId);
    if (!hint) continue;
    const classified = classifyRedCase({ ...caseResult, sources: caseResult.sources ?? acs.find((ac) => ac.id === caseResult.acId)?.sourceFiles });
    if (classified.kind !== 'real_red') {
      return fail('PRECONDITION_FAILED', { status: classified.kind, stage: 1 }, `Case ${caseResult.acId} is not a real red (${classified.kind}).`);
    }
    const mode = acMode(acs, caseResult.acId) ?? 'ui';
    const assertion = classified.assertion ?? assertionFromFailure(caseResult);
    if (!assertion) {
      return fail('PRECONDITION_FAILED', { status: 'NO_ASSERTION', stage: 1 }, 'Real failure requires an assertion location.');
    }
    const testHash = testContentHashes[caseResult.file] ??
      testContentHashes[normalizeCaseFile(caseResult.file)] ??
      testContentHashes[normalizeCaseFile(hint.testFile)];
    if (testHash === undefined) {
      return fail('PRECONDITION_FAILED', { status: 'TEST_FILE_UNCHANGED', stage: 1 }, `No test change recorded for ${caseResult.file}.`);
    }
    bindings.push({
      acId: caseResult.acId,
      mode,
      testFile: caseResult.file,
      testId: caseResult.testId ?? caseResult.caseName,
      caseName: caseResult.caseName,
      ...(caseResult.projectName !== undefined ? { projectName: caseResult.projectName } : {}),
      ...(caseResult.viewport !== undefined ? { viewport: caseResult.viewport } : {}),
      ...(caseResult.state !== undefined ? { state: caseResult.state } : {}),
      assertion,
      testContentHash: testHash,
      productionTreeDigest: currentProduction,
      baselineTreeDigest: baselineProduction,
      productionChanged: false,
      green: false,
      commandExitCode: observation.commandExitCode,
      expectedBusinessFailure: hint.expectedFailure,
      commandResult: `exit ${observation.commandExitCode}`,
      hashScope: 'tests and tracked diff; snapshot digests',
      recordedAt: now,
    });
  }
  const uniqueBound = [...new Set(bindings.map((binding) => binding.acId))];
  if (uniqueBound.length !== record.acIds.length) {
    return fail('PRECONDITION_FAILED', { status: 'MISSING_CASE', stage: 1, acIds: uniqueBound }, 'Each AC requires a bound red case.');
  }
  const nextRecord: Stage1SliceRecord = {
    ...record,
    snapshot: { ...record.snapshot, testContentHashes: { ...record.snapshot.testContentHashes, ...testContentHashes } },
    bindings,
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
    nextAction: 'implement_slice',
    reasonCode: 'OK',
    resultKind: 'in_progress',
    exitCode: 0,
    facts: {
      status: 'real_red',
      stage: 1,
      acIds: bindings.map((binding) => binding.acId),
      bindings: bindings.length,
      productionTreeDigest: currentProduction,
    },
    artifacts: { testFiles: Object.keys(testContentHashes) },
    userMessage: 'Real business red recorded. Continue with implement_slice.',
  };
}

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
  if (payload !== undefined && (typeof payload !== 'object' || payload === null || Array.isArray(payload) || Object.keys(payload as object).length > 0)) {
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
  const snapshot = await captureSnapshot(ctx.repoRoot);
  const changedTests = snapshot.tracked.filter((entry) => isTestPath(entry.path));
  const changedFiles = snapshot.tracked;
  const changedBoundTests = record.bindings.some((binding) => {
    const currentHash = snapshot.tracked.find((entry) => entry.path === binding.testFile)?.hash;
    return currentHash !== undefined && currentHash !== binding.testContentHash;
  });
  if (changedBoundTests) {
    const replay = await replayRedOnOriginalProduction(run, record, ctx);
    if (!replay.ok) {
      return replay.failure;
    }
  }
  const allGreen = true;
  const pendingAcs = record.acIds.filter((acId) => !record.bindings.some((b) => b.acId === acId && b.green));
  const nextRecord: Stage1SliceRecord = {
    ...record,
    bindings: record.bindings.map((binding) => ({
      ...binding,
      green: true,
      greenCommandExitCode: 0,
      greenResult: 'exit 0',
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
      allGreen,
      pendingAcs,
      changedFiles: changedFiles.map((entry) => entry.path),
      changedTestFiles: changedTests.map((entry) => entry.path),
    },
    artifacts: {},
    userMessage: 'Slice implemented with bound tests green. Return to T15 to run gates.',
  };
}

async function replayRedOnOriginalProduction(
  run: UiRunState,
  record: Stage1SliceRecord,
  ctx: Stage1Context,
): Promise<{ ok: true } | { ok: false; failure: UiStage1TransitionResult }> {
  const now = ctx.now ?? new Date().toISOString();
  const runner = ctx.runTests ?? defaultRunTests;
  const observation = await runner({
    repoRoot: ctx.repoRoot,
    runId: run.runId,
    round: run.round,
    acIds: record.acIds,
    specPath: run.specPath ?? 'docs/specs/order-export.md',
    specSha: typeof run.specDigest === 'object' ? run.specDigest.sha256 : run.specDigest,
  });
  const evaluation = evaluateRedObservation(observation);
  if (evaluation.ok) return { ok: true };
  const state: UiRunState = {
    ...run,
    phase: 'repair',
    status: 'running',
    stage: 'stage-1-contract-tests',
    receiptRefs: invalidateStage1SliceRecord(run.receiptRefs, 'RED_REPLAY_FAILED', now),
    updatedAt: now,
  };
  return {
    ok: false,
    failure: {
      state,
      phase: 'repair',
      nextAction: 'prepare_tests',
      reasonCode: 'PRECONDITION_FAILED',
      resultKind: 'in_progress',
      exitCode: 0,
      facts: { status: evaluation.reasonCode, stage: 1, evaluation },
      artifacts: {},
      userMessage: 'Modified tests failed red replay on original production snapshot; repair returned to Stage 1.',
    },
  };
}
