import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateRedObservation, type RedCaseObservation } from './red.js';
import { materializeBaselineTree } from './stage1-snapshot.js';
import { defaultStage1Runner, type Stage1EvidenceMode } from './stage1-runner.js';
import type { Stage1Context, Stage1TestRunner } from './stage1-shared.js';
import type { Stage1BindingEntry, Stage1SliceRecord } from './slices.js';
import type { UiRunState } from './store-run.js';

export interface Stage1SuiteContext {
  ctx: Stage1Context;
  run: UiRunState;
  record: Stage1SliceRecord;
  acModes: Record<string, Stage1EvidenceMode>;
  specPath: string;
  specSha: string;
  commitSha: string;
}

export interface GreenVerification {
  ok: boolean;
  status: string;
  exitCode: number;
  cases: RedCaseObservation[];
  commands: string[];
  acId?: string;
  debug?: unknown;
}

function normalizeCaseFile(file: string): string {
  return file.replace(/^\.?\/+/, '').replaceAll('\\', '/');
}

function matchesBinding(
  item: RedCaseObservation,
  binding: Stage1BindingEntry,
  matches: readonly RedCaseObservation[],
): boolean {
  const file = normalizeCaseFile(item.file);
  const testFile = normalizeCaseFile(binding.testFile);
  const shortTestFile = normalizeCaseFile(binding.testFile.replace(/^tests\//, ''));
  const sameFile = file === testFile || file === shortTestFile;
  const sameCase =
    item.caseName === binding.caseName ||
    (item.testId !== undefined && item.testId === binding.testId);
  const sameProject =
    binding.projectName === undefined ||
    item.projectName === undefined ||
    item.projectName === binding.projectName;
  const explicitViewport =
    binding.viewport !== undefined &&
    matches.some(
      (candidate) =>
        candidate.viewport !== undefined &&
        (normalizeCaseFile(candidate.file) === testFile ||
          normalizeCaseFile(candidate.file) === shortTestFile) &&
        (candidate.caseName === binding.caseName ||
          (candidate.testId !== undefined && candidate.testId === binding.testId)),
    );
  const sameViewport = explicitViewport
    ? item.viewport === binding.viewport
    : binding.viewport === undefined ||
      item.viewport === undefined ||
      item.viewport === binding.viewport;
  return sameFile && sameCase && sameViewport && sameProject;
}

async function runSuite(
  input: Stage1SuiteContext,
  options: { cwd?: string; testFiles?: string[] } = {},
): Promise<{ cases: RedCaseObservation[]; commandExitCode: number; commands: string[] }> {
  const runner: Stage1TestRunner = input.ctx.runTests ?? defaultStage1Runner;
  const request = {
    repoRoot: input.ctx.repoRoot,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    runId: input.run.runId,
    round: input.run.round,
    acIds: input.record.acIds,
    acModes: input.acModes,
    specPath: input.specPath,
    specSha: input.specSha,
    commitSha: input.commitSha,
    ...(input.ctx.baseSha !== undefined ? { baseSha: input.ctx.baseSha } : {}),
    config: input.ctx.config,
    ...(input.ctx.frozenConfig !== undefined ? { frozenConfig: input.ctx.frozenConfig } : {}),
    ...(options.testFiles !== undefined ? { testFiles: options.testFiles } : {}),
  };
  const result = await runner(request);
  return {
    cases: result.cases,
    commandExitCode: result.commandExitCode,
    commands: [],
  };
}

/**
 * Verifies the implemented slice is truly green: the controlled suite must exit zero and every
 * bound AC must be observed as a passing case of the very same test file and case name.
 */
export async function verifySliceGreen(
  input: Stage1SuiteContext,
): Promise<GreenVerification> {
  const observation = await runSuite(input, {
    testFiles: input.record.bindings.map((binding) => binding.testFile),
  });
  if (observation.commandExitCode !== 0) {
    return {
      ok: false,
      status: 'GREEN_COMMAND_FAILED',
      exitCode: observation.commandExitCode,
      cases: observation.cases,
      commands: observation.commands,
    };
  }
  for (const binding of input.record.bindings) {
    const matches = observation.cases.filter((item) => item.acId === binding.acId);
    if (matches.length === 0) {
      return {
        ok: false,
        status: 'GREEN_CASE_MISSING',
        exitCode: observation.commandExitCode,
        cases: observation.cases,
        commands: observation.commands,
        acId: binding.acId,
      };
    }
    const boundMatches = matches.filter((item) => matchesBinding(item, binding, matches));
    if (boundMatches.length === 0) {
      return {
        ok: false,
        status: 'GREEN_CASE_MISMATCH',
        exitCode: observation.commandExitCode,
        cases: observation.cases,
        commands: observation.commands,
        acId: binding.acId,
      };
    }
    if (!boundMatches.every((item) => item.status === 'passed')) {
      return {
        ok: false,
        status: 'GREEN_CASE_NOT_PASSED',
        exitCode: observation.commandExitCode,
        cases: observation.cases,
        commands: observation.commands,
        acId: binding.acId,
      };
    }
  }
  return {
    ok: true,
    status: 'GREEN',
    exitCode: observation.commandExitCode,
    cases: observation.cases,
    commands: observation.commands,
  };
}

/**
 * Replays the (possibly modified) bound tests against the original production snapshot in an
 * isolated copy of the repository. A weakened test that no longer fails on the original
 * production is refused, so a slice cannot buy its green by editing the assertion.
 */
export async function replayRedOnBaseline(
  input: Stage1SuiteContext & { testFiles: string[] },
): Promise<GreenVerification> {
  const replayDir = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-stage1-replay-'));
  try {
    await materializeBaselineTree({
      repoRoot: input.ctx.repoRoot,
      replayDir,
      productionFiles: input.record.snapshot.productionFiles,
      snapshotDir: input.record.snapshot.productionSnapshotDir,
      testFiles: input.testFiles,
    });
    const observation = await runSuite(input, { cwd: replayDir, testFiles: input.testFiles });
    const evaluation = evaluateRedObservation(observation);
    if (!evaluation.ok) {
      return {
        ok: false,
        status: evaluation.reasonCode,
        exitCode: observation.commandExitCode,
        cases: observation.cases,
        commands: observation.commands,
      };
    }
    return {
      ok: true,
      status: 'RED_REPLAYED',
      exitCode: observation.commandExitCode,
      cases: observation.cases,
      commands: observation.commands,
    };
  } finally {
    await rm(replayDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
