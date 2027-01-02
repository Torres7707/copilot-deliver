import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { UiProtocolError } from './protocol.js';

export type RedAssertion = { file: string; line: number; column?: number };

export type RedFailure = {
  message: string;
  location?: RedAssertion;
  expected?: string;
  actual?: string;
};

export interface RedLogicCoverage {
  linesPct: number;
  branchesPct?: number;
}

export interface RedCaseObservation {
  acId: string;
  mode: 'ui' | 'logic';
  file: string;
  caseName: string;
  testId?: string;
  projectName?: string;
  viewport?: string;
  state?: string;
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'todo' | 'interrupted';
  failures: RedFailure[];
  sources?: string[];
  coverage?: RedLogicCoverage | null;
}

export type RedCaseKind =
  | 'real_red'
  | 'environment_error'
  | 'no_assertion'
  | 'passed'
  | 'skipped'
  | 'logic_sources_present'
  | 'missing_viewport_state'
  | 'invalid_case';

export interface RedCaseResult {
  kind: RedCaseKind;
  reasons: string[];
  assertion?: RedAssertion;
}

export type RedObservationReason =
  | 'OK'
  | 'NO_CASES'
  | 'TEST_COMMAND_PASSED'
  | 'FAKE_RED'
  | 'ENVIRONMENT_ERROR';

export interface RedObservation {
  cases: RedCaseObservation[];
  commandExitCode: number;
}

export interface RedObservationResult {
  ok: boolean;
  reasonCode: RedObservationReason;
  results: RedCaseResult[];
}

export const RedCasePayloadSchema = z
  .object({
    acId: z.string().regex(/^AC-\d+$/),
    testFile: z.string().min(1),
    caseName: z.string().min(1),
    expectedFailure: z.string().min(1),
  })
  .strict();
export type RedCaseHint = z.infer<typeof RedCasePayloadSchema>;

export const RecordRedPayloadSchema = z
  .object({
    cases: z.array(RedCasePayloadSchema).min(1),
  })
  .strict();
export type RecordRedPayload = z.infer<typeof RecordRedPayloadSchema>;

export const PrepareTestsPayloadSchema = z
  .object({
    acIds: z.array(z.string().regex(/^AC-\d+$/)).min(1),
  })
  .strict();
export type PrepareTestsPayload = z.infer<typeof PrepareTestsPayloadSchema>;

const DEFAULT_LOGIC_LINES_THRESHOLD = 80;
const DEFAULT_LOGIC_BRANCHES_THRESHOLD = 75;

const ENVIRONMENT_PATTERNS: readonly RegExp[] = [
  /\bSyntaxError\b/,
  /\bTypeError:\s*Cannot read (?:property|properties)\b/,
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bMODULE_NOT_FOUND\b/,
  /\bENOENT\b/,
  /\bEACCES\b/,
  /\bEPERM\b/,
  /browserType\.launch/i,
  /Executable doesn['’]t exist/i,
  /cannot find module/i,
  /failed to compile|compile(?:r)? error|typescript error/i,
  /test setup failed|beforeAll failed|beforeEach failed|global setup failed/i,
  /\btimed out\b|timeout exceeded|TimeoutError/i,
];

const ASSERTION_PATTERN =
  /\b(?:expect|assert|AssertionError|toBe|toEqual|toMatch|toContain|toHave|strictEqual|deepEqual|ok\()/i;

function normalizeRepoPath(value: string): string | undefined {
  const trimmed = value.trim().replaceAll('\\', '/');
  if (trimmed.length === 0 || path.posix.isAbsolute(trimmed) || /^[A-Za-z]:\//.test(trimmed)) {
    return undefined;
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return undefined;
  }
  return normalized;
}

function failureMessage(failure: RedFailure): string {
  return [failure.message, failure.expected, failure.actual]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ');
}

function isEnvironmentFailure(failure: RedFailure): boolean {
  if (failure.expected !== undefined || failure.actual !== undefined) {
    // A failure carrying the expected and actual values is a business assertion, not a
    // broken environment (a Playwright expect() message also mentions a timeout).
    return false;
  }
  const text = failureMessage(failure);
  return ENVIRONMENT_PATTERNS.some((pattern) => pattern.test(text));
}

function looksLikeAssertionFailure(failure: RedFailure): boolean {
  return (
    failure.expected !== undefined ||
    failure.actual !== undefined ||
    ASSERTION_PATTERN.test(failure.message)
  );
}

export function classifyRedCase(observation: RedCaseObservation): RedCaseResult {
  if (
    typeof observation.acId !== 'string' ||
    observation.acId.trim().length === 0 ||
    normalizeRepoPath(observation.file ?? '') === undefined ||
    typeof observation.caseName !== 'string' ||
    observation.caseName.trim().length === 0
  ) {
    return { kind: 'invalid_case', reasons: ['INVALID_CASE_IDENTITY'] };
  }
  if (observation.status === 'passed') {
    return { kind: 'passed', reasons: ['TEST_PASSED'] };
  }
  if (observation.status === 'skipped' || observation.status === 'todo') {
    return { kind: 'skipped', reasons: ['TEST_SKIPPED'] };
  }
  if (observation.status === 'interrupted' || observation.status === 'timedOut') {
    return { kind: 'environment_error', reasons: ['EXECUTION_INTERRUPTED'] };
  }
  if (observation.mode === 'logic') {
    const sources = observation.sources ?? [];
    const coverage = observation.coverage ?? null;
    if (coverage !== null) {
      const linesOk = coverage.linesPct >= DEFAULT_LOGIC_LINES_THRESHOLD;
      const branchesOk =
        coverage.branchesPct === undefined ||
        coverage.branchesPct >= DEFAULT_LOGIC_BRANCHES_THRESHOLD;
      if (linesOk && branchesOk) {
        return {
          kind: 'logic_sources_present',
          reasons: sources.length > 0 ? ['LOGIC_COVERAGE_ALREADY_SATISFIED'] : ['LOGIC_COVERAGE_PRESENT'],
        };
      }
    }
  }
  if (!Array.isArray(observation.failures) || observation.failures.length === 0) {
    return { kind: 'no_assertion', reasons: ['NO_FAILURE_ASSERTION'] };
  }
  if (observation.failures.every(isEnvironmentFailure)) {
    return { kind: 'environment_error', reasons: ['ENVIRONMENT_ERROR'] };
  }
  const assertionFailure = observation.failures.find(
    (failure) => !isEnvironmentFailure(failure) && looksLikeAssertionFailure(failure),
  );
  if (assertionFailure === undefined) {
    return { kind: 'no_assertion', reasons: ['NO_BUSINESS_ASSERTION'] };
  }
  const location = assertionFailure.location;
  const repoLocation = location?.file !== undefined ? normalizeRepoPath(location.file) : undefined;
  if (location === undefined || repoLocation === undefined || location.line < 1) {
    return { kind: 'no_assertion', reasons: ['ASSERTION_LOCATION_MISSING'] };
  }
  if (observation.mode === 'ui') {
    const viewport = observation.viewport?.trim() ?? '';
    const state = observation.state?.trim() ?? '';
    if (viewport.length === 0 || state.length === 0) {
      return { kind: 'missing_viewport_state', reasons: ['VIEWPORT_STATE_MISSING'] };
    }
  }
  return {
    kind: 'real_red',
    reasons: [],
    assertion: {
      file: repoLocation,
      line: location.line,
      ...(location.column !== undefined ? { column: location.column } : {}),
    },
  };
}

export function evaluateRedObservation(observation: RedObservation): RedObservationResult {
  if (!Number.isFinite(observation.commandExitCode)) {
    throw new UiProtocolError('Red observation requires a finite command exit code', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  if (!Array.isArray(observation.cases) || observation.cases.length === 0) {
    return { ok: false, reasonCode: 'NO_CASES', results: [] };
  }
  const results = observation.cases.map(classifyRedCase);
  if (observation.commandExitCode === 0) {
    return { ok: false, reasonCode: 'TEST_COMMAND_PASSED', results };
  }
  if (results.some((result) => result.kind === 'environment_error')) {
    return { ok: false, reasonCode: 'ENVIRONMENT_ERROR', results };
  }
  if (results.some((result) => result.kind === 'logic_sources_present')) {
    return { ok: false, reasonCode: 'FAKE_RED', results };
  }
  if (!results.every((result) => result.kind === 'real_red')) {
    return { ok: false, reasonCode: 'FAKE_RED', results };
  }
  return { ok: true, reasonCode: 'OK', results };
}

export function parsePrepareTestsPayload(input: unknown): PrepareTestsPayload {
  const parsed = PrepareTestsPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw new UiProtocolError(
      `Invalid prepare_tests payload: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      { reasonCode: 'INVALID_INPUT', exitCode: 1 },
    );
  }
  const unique = [...new Set(parsed.data.acIds)];
  if (unique.length !== parsed.data.acIds.length) {
    throw new UiProtocolError('prepare_tests acIds must be unique', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  return { acIds: unique };
}

export function parseRecordRedPayload(input: unknown): RecordRedPayload {
  const parsed = RecordRedPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw new UiProtocolError(
      `Invalid record_red payload: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      { reasonCode: 'INVALID_INPUT', exitCode: 1 },
    );
  }
  const acIds = parsed.data.cases.map((item) => item.acId);
  if (new Set(acIds).size !== acIds.length) {
    throw new UiProtocolError('record_red accepts one case hint per AC', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  return parsed.data;
}

export function computeTestContentHash(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}
