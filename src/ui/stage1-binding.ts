import type { ParsedPlaywrightReport } from '../evidence/playwright-parser.js';
import {
  bindEvidenceReport,
  type EvidenceBindingExpectation,
  type EvidenceSpecAc,
} from './bindings.js';
import type { RedCaseObservation } from './red.js';
import type { Stage1EvidenceMode } from './stage1-runner.js';
import type { Stage1RunnerRequest } from './stage1-runner.js';

export interface Stage1AcBindingSummary {
  acId: string;
  status: 'bound' | 'unverified';
  reasonCodes: string[];
}

export interface Stage1UiBindingResult {
  cases: RedCaseObservation[];
  bindings: Stage1AcBindingSummary[];
}

/**
 * Builds the T04 binding expectation for this round: the exact spec path and digest, the
 * requested ACs with their evidence mode, and the execution identity of the round.
 */
export function buildBindingExpectation(
  request: Stage1RunnerRequest,
  startedAtMs: number,
): EvidenceBindingExpectation {
  const acs: EvidenceSpecAc[] = request.acIds.map((id) => ({
    id,
    mode: (request.acModes[id] ?? 'ui') as Stage1EvidenceMode,
  }));
  return {
    specPath: request.specPath,
    specSha256: request.specSha,
    acs,
    runId: request.runId,
    round: request.round,
    commitSha: request.commitSha,
    ...(request.baseSha !== undefined ? { baseSha: request.baseSha } : {}),
    roundStartedAt: new Date(startedAtMs).toISOString(),
    mode: 'ui',
  };
}

/**
 * Binds the v2 Playwright report to the requested ACs through the T04 binding engine.
 *
 * The binding uses the explicit spec path, spec digest, and explicit AC declaration of every
 * test, plus the latest attempt of each case identity. A title that merely mentions an AC, a
 * report bound to another spec, or an invalid latest attempt never produces a bound case.
 */
export function mapBoundUiCases(
  report: ParsedPlaywrightReport,
  request: Stage1RunnerRequest,
  startedAtMs: number,
): Stage1UiBindingResult {
  const binding = bindEvidenceReport({
    report,
    expectation: buildBindingExpectation(request, startedAtMs),
  });
  const bindings: Stage1AcBindingSummary[] = request.acIds.map((acId: string) => {
    const ac = binding.acs[acId];
    return {
      acId,
      status: ac?.status ?? 'unverified',
      reasonCodes: ac?.reasonCodes ?? ['NO_BOUND_TEST'],
    };
  });
  const cases: RedCaseObservation[] = [];
  for (const acId of request.acIds) {
    const ac = binding.acs[acId];
    if (ac === undefined || ac.status !== 'bound') {
      continue;
    }
    for (const test of ac.tests) {
      cases.push({
        acId,
        mode: ac.mode,
        file: test.file,
        caseName: test.fullTitle,
        testId: test.testId,
        projectName: test.projectName,
        ...(test.viewport !== undefined ? { viewport: test.viewport } : {}),
        ...(test.state !== undefined ? { state: test.state } : {}),
        status: test.status,
        failures: test.failures.map((failure) => ({
          message: failure.message,
          ...(failure.location !== undefined
            ? {
                location: {
                  file: failure.location.file,
                  line: failure.location.line,
                  ...(failure.location.column !== undefined ? { column: failure.location.column } : {}),
                },
              }
            : {}),
          ...(failure.expected !== undefined ? { expected: failure.expected } : {}),
          ...(failure.actual !== undefined ? { actual: failure.actual } : {}),
        })),
      });
    }
  }
  return { cases, bindings };
}
