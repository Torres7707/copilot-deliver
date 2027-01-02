import { describe, expect, it } from 'vitest';
import {
  classifyRedCase,
  evaluateRedObservation,
} from '../../src/ui/red.js';
import type { RedCaseObservation } from '../../src/ui/red.js';
import { parseTapReport } from '../../src/ui/red-tap.js';

function caseObservation(overrides: Partial<RedCaseObservation> = {}): RedCaseObservation {
  return {
    acId: 'AC-1',
    mode: 'ui',
    file: 'tests/e2e/order-export.spec.ts',
    caseName: 'AC-1 summary bar',
    testId: 'case-1',
    projectName: 'desktop',
    viewport: '1440x900',
    state: 'loaded',
    status: 'failed',
    failures: [
      {
        message: 'Expected values to be strictly equal: 0 !== 3',
        location: { file: 'tests/e2e/order-export.spec.ts', line: 12, column: 5 },
        expected: '3',
        actual: '0',
      },
    ],
    ...overrides,
  };
}

describe('T09 red-test evaluation (real observation cases)', () => {
  it('classifies a genuine business assertion failure with location as real red', () => {
    const result = classifyRedCase(caseObservation());
    expect(result.kind).toBe('real_red');
    expect(result.reasons).toEqual([]);
    expect(result.assertion).toMatchObject({ file: 'tests/e2e/order-export.spec.ts', line: 12, column: 5 });
  });

  it('rejects environment errors (compile/setup/browser absence)', () => {
    expect(classifyRedCase(caseObservation({ failures: [{ message: 'SyntaxError: Unexpected token in src/csv.ts', location: { file: 'src/csv.ts', line: 3 } }] })).kind).toBe('environment_error');
    expect(classifyRedCase(caseObservation({ failures: [{ message: "browserType.launch: Executable doesn't exist at /tmp/chromium", location: { file: 'tests/e2e/order-export.spec.ts', line: 1 } }] })).kind).toBe('environment_error');
  });

  it('rejects cases with no assertion, skipped, or leaked logic coverage', () => {
    expect(classifyRedCase(caseObservation({ failures: [] })).kind).toBe('no_assertion');
    expect(classifyRedCase(caseObservation({ status: 'passed' })).kind).toBe('passed');
    expect(classifyRedCase(caseObservation({ status: 'skipped' })).kind).toBe('skipped');
    expect(classifyRedCase(caseObservation({ mode: 'logic', viewport: undefined, state: undefined, sources: ['src/csv.ts'], coverage: { linesPct: 90, branchesPct: 80 } })).kind).toBe('logic_sources_present');
  });

  it('accepts a real logic failure without satisfied sources/coverage', () => {
    const logic = classifyRedCase(caseObservation({ mode: 'logic', viewport: undefined, state: undefined, file: 'tests/csv.test.ts', projectName: 'unit', sources: ['src/csv.ts'], coverage: null, failures: [{ message: 'Expected values to be strictly equal: 0 !== 2', location: { file: 'tests/csv.test.ts', line: 12, column: 3 }, expected: '2', actual: '0' }] }));
    expect(logic.kind).toBe('real_red');
    expect(logic.assertion).toMatchObject({ file: 'tests/csv.test.ts', line: 12 });
  });

  it('rejects a UI case without viewport and state binding', () => {
    const result = classifyRedCase(caseObservation({ viewport: undefined, state: undefined }));
    expect(result.kind).toBe('missing_viewport_state');
    expect(result.reasons).toEqual(['VIEWPORT_STATE_MISSING']);
    expect(classifyRedCase(caseObservation({ state: undefined })).kind).toBe('missing_viewport_state');
  });

  it('rejects a failure that carries no business assertion', () => {
    const result = classifyRedCase(
      caseObservation({
        failures: [{ message: 'plain failure', location: { file: 'tests/e2e/ac1.spec.ts', line: 9 } }],
      }),
    );
    expect(result.kind).toBe('no_assertion');
    expect(result.reasons).toEqual(['NO_BUSINESS_ASSERTION']);
  });

  it('treats an assertion failure that mentions a timeout as a business failure', () => {
    const result = classifyRedCase(
      caseObservation({
        failures: [
          {
            message: "expect(locator).toHaveText(expected) failed\n\nTimeout:  5000ms",
            location: { file: 'tests/e2e/ac1.spec.ts', line: 9 },
            expected: '3',
            actual: '0',
          },
        ],
      }),
    );
    expect(result.kind).toBe('real_red');
  });

  it('parses node:test TAP blocks without stack locations confusing the assertion file', () => {
    const raw = "TAP version 13\n# Subtest: AC-1 summary bar\nnot ok 1 - AC-1 summary bar\n  ---\n  location: '/repo/tests/e2e/order-export.spec.ts:4:1'\n  error: |-\n    Expected values to be strictly equal:\n    \n    0 !== 3\n  name: 'AssertionError'\n  expected: 3\n  actual: 0\n  stack: |-\n    TestContext.<anonymous> (file:///repo/tests/e2e/order-export.spec.ts:4:39)\n  ...\n1..1\n";
    const cases = parseTapReport(raw);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({
      name: 'AC-1 summary bar',
      status: 'failed',
      location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 4 },
      error: expect.stringContaining('0 !== 3'),
      expected: '3',
      actual: '0',
    });
  });

  it('evaluates whole observations and rejects fake red / no cases / green runs', () => {
    const real = evaluateRedObservation({ cases: [caseObservation()], commandExitCode: 1 });
    expect(real.ok).toBe(true);
    expect(real.results[0]?.kind).toBe('real_red');
    const fake = evaluateRedObservation({ cases: [caseObservation(), caseObservation({ acId: 'AC-2', caseName: 'AC-2 passed', status: 'passed' })], commandExitCode: 1 });
    expect(fake.ok).toBe(false);
    expect(fake.reasonCode).toBe('FAKE_RED');
    expect(evaluateRedObservation({ cases: [], commandExitCode: 1 }).reasonCode).toBe('NO_CASES');
    const green = evaluateRedObservation({ cases: [caseObservation()], commandExitCode: 0 });
    expect(green.ok).toBe(false);
    expect(green.reasonCode).toBe('TEST_COMMAND_PASSED');
  });
});
