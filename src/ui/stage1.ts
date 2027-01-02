import { UiProtocolError, type UiReasonCode } from './protocol.js';
import {
  classifyRedCase,
  evaluateRedObservation,
  parsePrepareTestsPayload,
  parseRecordRedPayload,
  type RedCaseObservation,
} from './red.js';
import {
  completedAcIdsFromRecord,
  readStage1SliceRecord,
  writeStage1SliceRecord,
  type Stage1BindingEntry,
  type Stage1SliceRecord,
} from './slices.js';
import {
  captureBaselineProduction,
  captureProductionTree,
  captureSnapshot,
  changedTestFiles,
  isTestPath,
  productionDigest,
  resolveHeadSha,
  stage1BaselineDir,
} from './stage1-snapshot.js';
import { assertStage0Clear, readSpecAcs, verifyBranch } from './stage1-preconditions.js';
import { defaultStage1Runner } from './stage1-runner.js';
import {
  acMode,
  acModesOf,
  normalizeCaseFile,
  specShaOf,
  stage1RepairResult,
  type Stage1Context,
  type UiStage1TransitionResult,
} from './stage1-shared.js';
import type { UiRunState } from './store-run.js';

export { applyImplementSlice } from './stage1-implement.js';
export type {
  Stage1Context,
  Stage1RedObservationInput,
  Stage1TestRunner,
  UiStage1TransitionResult,
} from './stage1-shared.js';



function assertionFromFailure(observation: RedCaseObservation): { file: string; line: number; column?: number } | undefined {
  const location = observation.failures.find((failure) => failure.location !== undefined)?.location;
  return location;
}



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
  const snapshotDir = stage1BaselineDir(ctx.repoRoot, ctx.config.runner.stateDir, run.runId);
  const productionFiles = await captureBaselineProduction(ctx.repoRoot, snapshotDir);
  if (completed.length === 0) {
    const drifted = productionFiles.filter((entry) => entry.origin === 'snapshot');
    if (drifted.length > 0) {
      throw new UiProtocolError(
        `Production files changed before red tests: ${drifted.map((entry) => entry.path).join(', ')}`,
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
      productionTreeDigest: productionDigest(productionFiles),
      testContentHashes: {},
      productionFiles,
      productionSnapshotDir: snapshotDir,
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
        pending.map((acId) => [acId, acMode(acs, acId) ?? 'ui']),
      ),
      sources: Object.fromEntries(
        pending.map((acId) => [acId, acs.find((ac) => ac.id === acId)?.sourceFiles ?? []]),
      ),
    },
    artifacts: {},
    userMessage: `Stage 1 tests prepared for ${pending.join(', ')}. Write failing AC tests before production edits.`,
  };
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
  const currentProduction = await captureProductionTree(ctx.repoRoot);
  const baselineProduction = record.snapshot.productionTreeDigest;
  if (productionDigest(currentProduction) !== baselineProduction) {
    const changed = currentProduction.filter((entry) => entry.origin === 'snapshot');
    const message = changed.length > 0
      ? `Production files changed after baseline snapshot: ${changed.map((entry) => entry.path).join(', ')}`
      : 'Production tree changed after baseline snapshot';
    throw new UiProtocolError(message, { reasonCode: 'PRECONDITION_FAILED', exitCode: 2 });
  }
  const changedTests = await changedTestFiles(ctx.repoRoot);
  if (changedTests.length === 0) {
    throw new UiProtocolError('record_red requires at least one test change', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
    });
  }
  const runner = ctx.runTests ?? defaultStage1Runner;
  const observation = await runner({
    repoRoot: ctx.repoRoot,
    runId: run.runId,
    round: run.round,
    acIds: record.acIds,
    acModes: acModesOf(acs, record.acIds),
    specPath: run.specPath ?? 'docs/specs/order-export.md',
    specSha: specShaOf(run),
    commitSha: await resolveHeadSha(ctx.repoRoot),
    baseSha: ctx.baseSha,
    config: ctx.config,
    ...(ctx.frozenConfig !== undefined ? { frozenConfig: ctx.frozenConfig } : {}),
  });
  const evaluation = evaluateRedObservation(observation);
  const fail = async (
    reason: UiReasonCode,
    facts: Record<string, unknown>,
    message: string,
  ): Promise<UiStage1TransitionResult> => stage1RepairResult(run, reason, facts, message, now);

  if (!evaluation.ok) {
    const rejected = evaluation.results.find((result) => result.kind !== 'real_red');
    return fail(
      'PRECONDITION_FAILED',
      {
        status: evaluation.results.some((r) => r.kind === 'logic_sources_present')
          ? 'logic_sources_present'
          : (rejected?.kind ?? evaluation.reasonCode),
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
    const mode = acMode(acs, caseResult.acId) ?? 'ui';
    const classified = classifyRedCase({
      ...caseResult,
      sources: caseResult.sources ?? acs.find((ac) => ac.id === caseResult.acId)?.sourceFiles,
    });
    if (classified.kind !== 'real_red') {
      return fail(
        'PRECONDITION_FAILED',
        { status: classified.kind, stage: 1, acId: caseResult.acId },
        `Case ${caseResult.acId} is not a real red (${classified.kind}).`,
      );
    }
    if (mode === 'ui') {
      const viewport = caseResult.viewport?.trim() ?? '';
      const state = caseResult.state?.trim() ?? '';
      if (viewport.length === 0 || state.length === 0) {
        return fail(
          'PRECONDITION_FAILED',
          { status: 'MISSING_VIEWPORT_STATE', stage: 1, acId: caseResult.acId },
          `AC ${caseResult.acId} is a UI criterion without viewport/state binding.`,
        );
      }
    }
    const assertion = classified.assertion ?? assertionFromFailure(caseResult);
    if (!assertion) {
      return fail(
        'PRECONDITION_FAILED',
        { status: 'NO_ASSERTION', stage: 1, acId: caseResult.acId },
        'Real failure requires an assertion location.',
      );
    }
    if (!isTestPath(caseResult.file)) {
      return fail(
        'PRECONDITION_FAILED',
        { status: 'TEST_FILE_NOT_TEST', stage: 1, acId: caseResult.acId },
        `Bound case ${caseResult.acId} does not resolve to a test file.`,
      );
    }
    const testHash =
      testContentHashes[normalizeCaseFile(caseResult.file)] ??
      testContentHashes[normalizeCaseFile(hint.testFile)];
    if (testHash === undefined) {
      return fail(
        'PRECONDITION_FAILED',
        { status: 'TEST_FILE_UNCHANGED', stage: 1, acId: caseResult.acId },
        `No test change recorded for ${caseResult.file}.`,
      );
    }
    bindings.push({
      acId: caseResult.acId,
      mode,
      testFile: normalizeCaseFile(caseResult.file),
      testId: caseResult.testId ?? caseResult.caseName,
      caseName: caseResult.caseName,
      ...(caseResult.projectName !== undefined ? { projectName: caseResult.projectName } : {}),
      ...(caseResult.viewport !== undefined ? { viewport: caseResult.viewport } : {}),
      ...(caseResult.state !== undefined ? { state: caseResult.state } : {}),
      assertion,
      testContentHash: testHash,
      productionTreeDigest: baselineProduction,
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
    return fail(
      'PRECONDITION_FAILED',
      { status: 'MISSING_CASE', stage: 1, acIds: uniqueBound },
      'Each AC requires a bound red case.',
    );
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
      productionTreeDigest: baselineProduction,
    },
    artifacts: { testFiles: Object.keys(testContentHashes) },
    userMessage: 'Real business red recorded. Continue with implement_slice.',
  };
}
