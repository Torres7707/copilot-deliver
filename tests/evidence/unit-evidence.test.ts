import { describe, expect, it } from 'vitest';
import type { AcceptanceCriterion } from '../../src/core/spec-parser.js';
import type {
  NormalizedCoverage,
  NormalizedFileCoverage,
  NormalizedTestCase,
} from '../../src/evidence/unit-adapters.js';
import { evaluateLogicAc, matchSourceFiles } from '../../src/evidence/unit-evidence.js';

const THRESHOLDS = { lines: 80, branches: 75 };

function ac(overrides: Partial<AcceptanceCriterion> = {}): AcceptanceCriterion {
  return {
    id: 'AC-2',
    description: 'Currency amounts are rounded half-up.',
    evidenceMode: 'logic',
    sourceFiles: ['src/calc.ts'],
    ...overrides,
  };
}

function testCase(overrides: Partial<NormalizedTestCase> = {}): NormalizedTestCase {
  return {
    fullName: 'money rounds half up AC-2',
    status: 'passed',
    file: 'tests/calc.test.ts',
    ...overrides,
  };
}

function fileCoverage(linesCovered: number, linesTotal: number, branchesCovered: number, branchesTotal: number): NormalizedFileCoverage {
  return {
    lines: {
      covered: linesCovered,
      total: linesTotal,
      pct: linesTotal > 0 ? (100 * linesCovered) / linesTotal : 0,
    },
    branches: {
      covered: branchesCovered,
      total: branchesTotal,
      pct: branchesTotal > 0 ? (100 * branchesCovered) / branchesTotal : 0,
    },
  };
}

function coverage(byFile: Record<string, NormalizedFileCoverage>): NormalizedCoverage {
  const files = Object.values(byFile);
  const linesCovered = files.reduce((sum, file) => sum + file.lines.covered, 0);
  const linesTotal = files.reduce((sum, file) => sum + file.lines.total, 0);
  const branchesCovered = files.reduce((sum, file) => sum + file.branches.covered, 0);
  const branchesTotal = files.reduce((sum, file) => sum + file.branches.total, 0);
  return {
    total: fileCoverage(linesCovered, linesTotal, branchesCovered, branchesTotal),
    byFile,
  };
}

const FULL_COVERAGE = coverage({
  'src/calc.ts': fileCoverage(6, 6, 2, 2),
});

describe('matchSourceFiles', () => {
  it('matches an exact file and a directory prefix', () => {
    const keys = ['src/calc.ts', 'src/money/ledger.ts', 'tests/calc.test.ts'];
    expect(matchSourceFiles(['src/calc.ts'], keys)).toEqual({
      matched: ['src/calc.ts'],
      missingPatterns: [],
    });
    expect(matchSourceFiles(['src/money'], keys)).toEqual({
      matched: ['src/money/ledger.ts'],
      missingPatterns: [],
    });
  });

  it('supports single-star, double-star and question-mark globs', () => {
    const keys = ['src/calc.ts', 'src/money/ledger.ts', 'src/calc.spec.ts'];
    expect(matchSourceFiles(['src/*.ts'], keys).matched).toEqual([
      'src/calc.ts',
      'src/calc.spec.ts',
    ]);
    expect(matchSourceFiles(['src/**/*.ts'], keys).matched).toEqual([
      'src/calc.ts',
      'src/money/ledger.ts',
      'src/calc.spec.ts',
    ]);
    expect(matchSourceFiles(['src/calc.?s'], keys).matched).toEqual(['src/calc.ts']);
  });

  it('reports patterns that match nothing', () => {
    const result = matchSourceFiles(['src/calc.ts', 'src/typo.ts'], ['src/calc.ts']);
    expect(result.matched).toEqual(['src/calc.ts']);
    expect(result.missingPatterns).toEqual(['src/typo.ts']);
  });
});

describe('evaluateLogicAc', () => {
  it('verifies a passing bound test with coverage above both thresholds', () => {
    const [evaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase(), testCase({ fullName: 'money formats AC-2' })],
      coverage: FULL_COVERAGE,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });

    expect(evaluation?.status).toBe('verified');
    expect(evaluation?.passed).toBe(2);
    expect(evaluation?.failed).toBe(0);
    expect(evaluation?.boundTests).toEqual(['money rounds half up AC-2', 'money formats AC-2']);
    expect(evaluation?.onlyViolation).toBe(false);
    expect(evaluation?.coverage).toEqual({
      sourceFiles: ['src/calc.ts'],
      matchedFiles: ['src/calc.ts'],
      missingPatterns: [],
      linesPct: 100,
      branchesPct: 100,
      thresholds: THRESHOLDS,
    });
  });

  it('never verifies a skipped or todo bound test', () => {
    for (const status of ['skipped', 'todo'] as const) {
      const [evaluation] = evaluateLogicAc({
        acs: [ac()],
        testCases: [testCase({ status })],
        coverage: FULL_COVERAGE,
        coverageThresholds: THRESHOLDS,
        defaultSourceFiles: [],
      });
      expect(evaluation?.status).toBe('unverified');
      expect(evaluation?.[status]).toBe(1);
      expect(evaluation?.notes.join(' ')).toContain('never count as a pass');
    }
  });

  it('fails on a failed bound test and stays unverified without any bound test', () => {
    const [failedEvaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase({ status: 'failed' })],
      coverage: FULL_COVERAGE,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });
    expect(failedEvaluation?.status).toBe('failed');
    expect(failedEvaluation?.failed).toBe(1);

    const [unboundEvaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase({ fullName: 'money rounds half up AC-9' })],
      coverage: FULL_COVERAGE,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });
    expect(unboundEvaluation?.status).toBe('unverified');
    expect(unboundEvaluation?.boundTests).toEqual([]);
    expect(unboundEvaluation?.notes.join(' ')).toContain('No bound unit test found for AC-2');
  });

  it('stays unverified when a bound test file uses .only()', () => {
    const [evaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase()],
      coverage: FULL_COVERAGE,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
      onlyFiles: ['tests/calc.test.ts'],
    });
    expect(evaluation?.status).toBe('unverified');
    expect(evaluation?.onlyViolation).toBe(true);
    expect(evaluation?.notes.join(' ')).toContain('.only()');
  });

  it('fails when aggregate coverage is below a threshold', () => {
    const lowLines = coverage({ 'src/calc.ts': fileCoverage(3, 6, 2, 2) });
    const [linesEvaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase()],
      coverage: lowLines,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });
    expect(linesEvaluation?.status).toBe('failed');
    expect(linesEvaluation?.coverage?.linesPct).toBe(50);
    expect(linesEvaluation?.notes.join(' ')).toContain('below the configured threshold');

    const lowBranches = coverage({ 'src/calc.ts': fileCoverage(6, 6, 1, 2) });
    const [branchesEvaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase()],
      coverage: lowBranches,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });
    expect(branchesEvaluation?.status).toBe('failed');
    expect(branchesEvaluation?.coverage?.branchesPct).toBe(50);
  });

  it('aggregates coverage over the union of matched files', () => {
    const multi = coverage({
      'src/calc.ts': fileCoverage(6, 6, 2, 2),
      'src/money/ledger.ts': fileCoverage(2, 4, 1, 2),
    });
    const [evaluation] = evaluateLogicAc({
      acs: [ac({ sourceFiles: ['src'] })],
      testCases: [testCase()],
      coverage: multi,
      coverageThresholds: { lines: 80, branches: 75 },
      defaultSourceFiles: [],
    });
    expect(evaluation?.coverage?.matchedFiles).toEqual(['src/calc.ts', 'src/money/ledger.ts']);
    expect(evaluation?.coverage?.linesPct).toBe(80);
    expect(evaluation?.coverage?.branchesPct).toBe(75);
    expect(evaluation?.status).toBe('verified');
  });

  it('is unverified without a coverage scope and falls back to defaultSourceFiles', () => {
    const [noScope] = evaluateLogicAc({
      acs: [ac({ sourceFiles: [] })],
      testCases: [testCase()],
      coverage: FULL_COVERAGE,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });
    expect(noScope?.status).toBe('unverified');
    expect(noScope?.coverage).toBeUndefined();
    expect(noScope?.notes.join(' ')).toContain('No source files declared for this logic AC');

    const [defaultScope] = evaluateLogicAc({
      acs: [ac({ sourceFiles: [] })],
      testCases: [testCase()],
      coverage: FULL_COVERAGE,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: ['src/calc.ts'],
    });
    expect(defaultScope?.status).toBe('verified');
    expect(defaultScope?.coverage?.sourceFiles).toEqual(['src/calc.ts']);
  });

  it('is unverified when no coverage report is available', () => {
    const [evaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase()],
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });
    expect(evaluation?.status).toBe('unverified');
    expect(evaluation?.notes.join(' ')).toContain('No coverage report is available');
  });

  it('treats a metric with nothing to cover as fully covered', () => {
    const noBranches: NormalizedCoverage = {
      total: fileCoverage(10, 10, 0, 0),
      byFile: { 'src/calc.ts': fileCoverage(10, 10, 0, 0) },
    };

    const [evaluation] = evaluateLogicAc({
      acs: [ac()],
      testCases: [testCase()],
      coverage: noBranches,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });

    expect(evaluation?.status).toBe('verified');
    expect(evaluation?.coverage?.branchesPct).toBe(100);
  });

  it('fails when a declared source pattern matches no coverage file', () => {
    const [evaluation] = evaluateLogicAc({
      acs: [ac({ sourceFiles: ['src/calc.ts', 'src/typo.ts'] })],
      testCases: [testCase()],
      coverage: FULL_COVERAGE,
      coverageThresholds: THRESHOLDS,
      defaultSourceFiles: [],
    });
    expect(evaluation?.status).toBe('failed');
    expect(evaluation?.coverage?.missingPatterns).toEqual(['src/typo.ts']);
    expect(evaluation?.notes.join(' ')).toContain('matched no file in the coverage report');
  });
});
