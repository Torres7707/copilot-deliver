import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/core/errors.js';
import {
  getUnitCoverageAdapter,
  getUnitTestReportAdapter,
  normalizeCoverageFilePath,
} from '../../src/evidence/unit-adapters.js';

describe('unit-adapters: jest-json', () => {
  const report = JSON.stringify({
    numTotalTestSuites: 2,
    testResults: [
      {
        name: 'tests/core/money.test.ts',
        status: 'failed',
        assertionResults: [
          {
            ancestorTitles: ['money'],
            title: 'rounds half up AC-2',
            fullName: 'money rounds half up AC-2',
            status: 'passed',
            duration: 12,
          },
          {
            ancestorTitles: ['money'],
            title: 'rejects negatives AC-2',
            status: 'failed',
            duration: 3,
          },
          {
            ancestorTitles: ['money'],
            title: 'is pending',
            status: 'pending',
            duration: null,
          },
          {
            ancestorTitles: ['money'],
            title: 'is skipped',
            status: 'skipped',
          },
          {
            ancestorTitles: ['money'],
            title: 'is todo',
            status: 'todo',
          },
          {
            ancestorTitles: ['money'],
            title: 'is disabled',
            status: 'disabled',
          },
        ],
      },
      {
        name: 'tests/core/ledger.test.ts',
        assertionResults: [
          {
            ancestorTitles: ['ledger', 'sum'],
            title: 'matches total AC-3',
            status: 'passed',
            duration: 5,
          },
        ],
      },
    ],
  });

  it('parses jest/vitest json test results into normalized test cases', () => {
    const adapter = getUnitTestReportAdapter('jest-json');
    const cases = adapter.parseTests(report, 'unit-results.json');

    expect(cases).toHaveLength(7);
    expect(cases[0]).toEqual({
      fullName: 'money rounds half up AC-2',
      status: 'passed',
      file: 'tests/core/money.test.ts',
      durationMs: 12,
    });
    expect(cases.map((testCase) => testCase.status)).toEqual([
      'passed',
      'failed',
      'skipped',
      'skipped',
      'todo',
      'skipped',
      'passed',
    ]);
  });

  it('falls back to ancestorTitles plus title when fullName is absent', () => {
    const adapter = getUnitTestReportAdapter('jest-json');
    const cases = adapter.parseTests(report, 'unit-results.json');
    const ledger = cases.find((testCase) => testCase.fullName.includes('AC-3'));

    expect(ledger?.fullName).toBe('ledger sum matches total AC-3');
    expect(ledger?.file).toBe('tests/core/ledger.test.ts');
    expect(ledger?.durationMs).toBe(5);
  });

  it('normalizes absolute report paths to repo-relative posix paths', () => {
    const adapter = getUnitTestReportAdapter('jest-json');
    const absolute = path.join(process.cwd(), 'tests/core/money.test.ts');
    const cases = adapter.parseTests(
      JSON.stringify({
        testResults: [
          {
            name: absolute,
            assertionResults: [
              { ancestorTitles: ['money'], title: 'works', status: 'passed', duration: 1 },
            ],
          },
        ],
      }),
      'unit-results.json',
    );

    expect(cases[0]?.file).toBe('tests/core/money.test.ts');
  });

  it('raises a ConfigError when the report is not valid json', () => {
    const adapter = getUnitTestReportAdapter('jest-json');

    expect(() => adapter.parseTests('not json', 'unit-results.json')).toThrow(ConfigError);
  });
});

describe('unit-adapters: junit', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="money" tests="6">
    <testcase classname="money" name="rounds half up AC-2" time="0.012"/>
    <testcase classname="money" name="rejects negatives AC-2">
      <failure message="expected 1 to be 2">stack trace</failure>
    </testcase>
    <testcase classname="money" name="is skipped AC-4">
      <skipped/>
    </testcase>
    <testcase classname="money" name="explodes">
      <error message="boom">stack trace</error>
    </testcase>
    <testcase name="without classname"/>
    <testcase classname="money" name="has output"><system-out>hello</system-out></testcase>
  </testsuite>
</testsuites>`;

  it('parses junit testcases into normalized test cases', () => {
    const adapter = getUnitTestReportAdapter('junit');
    const cases = adapter.parseTests(xml, 'unit-results.xml');

    expect(cases.map((testCase) => testCase.fullName)).toEqual([
      'money rounds half up AC-2',
      'money rejects negatives AC-2',
      'money is skipped AC-4',
      'money explodes',
      'without classname',
      'money has output',
    ]);
    expect(cases.map((testCase) => testCase.status)).toEqual([
      'passed',
      'failed',
      'skipped',
      'failed',
      'passed',
      'passed',
    ]);
    expect(cases[0]?.durationMs).toBe(12);
  });

  it('attributes every test case to the file of its enclosing testsuite', () => {
    const adapter = getUnitTestReportAdapter('junit');
    const cases = adapter.parseTests(
      `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests">
  <testsuite name="tests/calc.test.ts">
    <testcase classname="tests/calc.test.ts" name="money &gt; rounds half up AC-2" time="0.001" />
  </testsuite>
  <testsuite name="jest tests">
    <testcase classname="money" name="formats AC-2" />
  </testsuite>
</testsuites>`,
      'unit-results.xml',
    );

    expect(cases[0]?.file).toBe('tests/calc.test.ts');
    // A human-readable suite name is not a path and must not become a file.
    expect(cases[1]?.file).toBeUndefined();
  });
});

describe('unit-adapters: tap', () => {
  const tap = `TAP version 13
# Subtest: money
    ok 1 - rounds half up AC-2
    ok 2 - rejects negatives AC-2
    1..2
ok 1 - money
ok 2 - standalone
not ok 3 - failing test AC-3
ok 4 - skipped test
# SKIP not implemented yet
ok 5 - todo test
# TODO needs work
ok 6 - inline skip # SKIP missing feature`;

  it('parses ok and not ok lines, skip and todo directives', () => {
    const adapter = getUnitTestReportAdapter('tap');
    const cases = adapter.parseTests(tap, 'unit-results.tap');
    const byName = new Map(cases.map((testCase) => [testCase.fullName, testCase]));

    expect(byName.get('standalone')?.status).toBe('passed');
    expect(byName.get('failing test AC-3')?.status).toBe('failed');
    expect(byName.get('skipped test')?.status).toBe('skipped');
    expect(byName.get('todo test')?.status).toBe('todo');
    expect(byName.get('inline skip')?.status).toBe('skipped');
  });

  it('prefixes nested test names with the subtest name and drops container subtests', () => {
    const adapter = getUnitTestReportAdapter('tap');
    const cases = adapter.parseTests(tap, 'unit-results.tap');
    const names = cases.map((testCase) => testCase.fullName);

    expect(names).toContain('money rounds half up AC-2');
    expect(names).toContain('money rejects negatives AC-2');
    // A subtest that only groups nested results is a container: counting it would inflate the
    // bound test numbers of an acceptance criterion.
    expect(names).not.toContain('money');
    expect(cases).toHaveLength(7);
  });

  it('parses real node --test --test-reporter=tap output without counting containers', () => {
    const nodeTap = `TAP version 13
# Subtest: /repo/tests/calc.test.mjs
    # Subtest: money
        # Subtest: rounds half up AC-2
        ok 1 - rounds half up AC-2
          ---
          duration_ms: 0.29
          type: 'test'
          ...
        # Subtest: formats AC-2
        ok 2 - formats AC-2
          ---
          type: 'test'
          ...
        1..2
    ok 1 - money
      ---
      type: 'suite'
      ...
    # Subtest: AC-9 wallet
        # Subtest: rejects negatives
        ok 1 - rejects negatives
          ---
          type: 'test'
          ...
        1..1
    ok 2 - AC-9 wallet
      ---
      type: 'suite'
      ...
    1..2
ok 1 - /repo/tests/calc.test.mjs
  ---
  type: 'suite'
  ...
1..1`;

    const adapter = getUnitTestReportAdapter('tap');
    const cases = adapter.parseTests(nodeTap, 'unit-results.tap');
    const names = cases.map((testCase) => testCase.fullName);

    // Only the three leaf tests remain; the file, the suites and their summary lines are containers.
    expect(cases).toHaveLength(3);
    expect(names).toEqual([
      'money rounds half up AC-2',
      'money formats AC-2',
      'AC-9 wallet rejects negatives',
    ]);
    expect(cases.every((testCase) => testCase.status === 'passed')).toBe(true);
    // A path-like subtest name identifies the file of every nested case.
    expect(cases.every((testCase) => testCase.file === '/repo/tests/calc.test.mjs')).toBe(true);
  });

  it('keeps a subtest that has no nested results as a test of its own', () => {
    const adapter = getUnitTestReportAdapter('tap');
    const cases = adapter.parseTests(
      `TAP version 13\n# Subtest: solo AC-5\nok 1 - solo AC-5`,
      'unit-results.tap',
    );

    expect(cases).toHaveLength(1);
    expect(cases[0]?.fullName).toBe('solo AC-5');
    expect(cases[0]?.status).toBe('passed');
  });
});

describe('unit-adapters: custom formats', () => {
  it('raises a ConfigError for the custom report format', () => {
    const adapter = getUnitTestReportAdapter('custom');

    expect(() => adapter.parseTests('anything', 'unit-results.bin')).toThrow(ConfigError);
    expect(() => adapter.parseTests('anything', 'unit-results.bin')).toThrow(
      /not machine-parseable/i,
    );
  });

  it('raises a ConfigError for the custom coverage format', () => {
    const adapter = getUnitCoverageAdapter('custom');

    expect(() => adapter.parseCoverage('anything', 'coverage.bin')).toThrow(ConfigError);
    expect(() => adapter.parseCoverage('anything', 'coverage.bin')).toThrow(
      /not machine-parseable/i,
    );
  });

  it('returns null coverage for the none format', () => {
    const adapter = getUnitCoverageAdapter('none');

    expect(adapter.parseCoverage('anything', 'coverage.txt')).toBeNull();
  });
});

describe('unit-adapters: istanbul-json-summary coverage', () => {
  const summary = JSON.stringify({
    total: {
      lines: { total: 100, covered: 80, pct: 80 },
      branches: { total: 40, covered: 30, pct: 75 },
    },
    'src/money.ts': {
      lines: { total: 50, covered: 45, pct: 90 },
      branches: { total: 20, covered: 15, pct: 75 },
    },
    'src/ledger.ts': {
      lines: { total: 50, covered: 35, pct: 70 },
      branches: { total: 20, covered: 15, pct: 75 },
    },
  });

  it('parses the total and the per-file entries', () => {
    const adapter = getUnitCoverageAdapter('istanbul-json-summary');
    const coverage = adapter.parseCoverage(summary, 'coverage-summary.json');

    expect(coverage?.total).toEqual({
      lines: { covered: 80, total: 100, pct: 80 },
      branches: { covered: 30, total: 40, pct: 75 },
    });
    expect(Object.keys(coverage?.byFile ?? {})).toEqual(['src/money.ts', 'src/ledger.ts']);
    expect(coverage?.byFile['src/money.ts']).toEqual({
      lines: { covered: 45, total: 50, pct: 90 },
      branches: { covered: 15, total: 20, pct: 75 },
    });
  });

  it('normalizes coverage file keys to repo-relative posix paths', () => {
    const adapter = getUnitCoverageAdapter('istanbul-json-summary');
    const coverage = adapter.parseCoverage(
      JSON.stringify({
        total: {
          lines: { total: 10, covered: 10, pct: 100 },
          branches: { total: 4, covered: 4, pct: 100 },
        },
        './src/money.ts': {
          lines: { total: 10, covered: 10, pct: 100 },
          branches: { total: 4, covered: 4, pct: 100 },
        },
      }),
      'coverage-summary.json',
    );

    expect(Object.keys(coverage?.byFile ?? {})).toEqual(['src/money.ts']);
  });

  it('computes the percentage when the report does not provide a usable pct', () => {
    const adapter = getUnitCoverageAdapter('istanbul-json-summary');
    const coverage = adapter.parseCoverage(
      JSON.stringify({
        total: {
          lines: { total: 4, covered: 1, pct: 'Unknown' },
          branches: { total: 0, covered: 0, pct: 'Unknown' },
        },
      }),
      'coverage-summary.json',
    );

    expect(coverage?.total.lines.pct).toBe(25);
    expect(coverage?.total.branches.pct).toBe(0);
  });
});

describe('unit-adapters: lcov coverage', () => {
  const lcov = `TN:
SF:src/money.ts
DA:1,1
LF:10
LH:8
BRF:4
BRH:3
end_of_record
SF:src/ledger.ts
LF:20
LH:10
BRF:6
BRH:2
end_of_record`;

  it('parses SF/LF/LH/BRF/BRH blocks into per-file and total coverage', () => {
    const adapter = getUnitCoverageAdapter('lcov');
    const coverage = adapter.parseCoverage(lcov, 'coverage.lcov');

    expect(coverage?.byFile['src/money.ts']).toEqual({
      lines: { covered: 8, total: 10, pct: 80 },
      branches: { covered: 3, total: 4, pct: 75 },
    });
    expect(coverage?.byFile['src/ledger.ts']).toEqual({
      lines: { covered: 10, total: 20, pct: 50 },
      branches: { covered: 2, total: 6, pct: 33.33 },
    });
    expect(coverage?.total).toEqual({
      lines: { covered: 18, total: 30, pct: 60 },
      branches: { covered: 5, total: 10, pct: 50 },
    });
  });
});

describe('unit-adapters: path normalization', () => {
  it('normalizes separators, leading ./ and the cwd prefix', () => {
    expect(normalizeCoverageFilePath('./src/foo.ts')).toBe('src/foo.ts');
    expect(normalizeCoverageFilePath('src\\foo.ts')).toBe('src/foo.ts');
    expect(normalizeCoverageFilePath('src/nested/../foo.ts')).toBe('src/foo.ts');
    expect(normalizeCoverageFilePath(path.join(process.cwd(), 'src/foo.ts'))).toBe('src/foo.ts');
  });

  it('keeps absolute paths that are outside the repository', () => {
    expect(normalizeCoverageFilePath('/elsewhere/src/foo.ts')).toBe('/elsewhere/src/foo.ts');
  });
});
