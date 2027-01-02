import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseSpecMarkdown } from '../../src/core/spec-parser.js';
import { parsePlaywrightReportDocument } from '../../src/evidence/playwright-parser.js';
import {
  bindEvidenceReport,
  type EvidenceBindingExpectation,
  type EvidenceSpecAc,
} from '../../src/ui/bindings.js';

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/ui-orders',
);
const EXPORT_SPEC_PATH = 'docs/specs/order-export.md';
const CONSOLE_SPEC_PATH = 'docs/specs/orders-console.md';
const EXPORT_SPEC_FILE = path.join(FIXTURE_DIR, 'specs', 'order-export.md');
const CONSOLE_SPEC_FILE = path.join(FIXTURE_DIR, 'specs', 'orders-console.md');
const LEGACY_REPORT_FILE = path.join(FIXTURE_DIR, 'reports', 'legacy-orders-console.json');
const RUN_ID = 'run-attempts-1';
const ROUND = 2;
const COMMIT_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const TREE_SHA = 'd'.repeat(40);
const ROUND_STARTED_AT = '2027-01-01T10:00:00.000Z';

let exportSha = '';
let consoleSha = '';
let exportAcs: EvidenceSpecAc[] = [];

beforeAll(async () => {
  const exportBytes = await readFile(EXPORT_SPEC_FILE);
  const consoleBytes = await readFile(CONSOLE_SPEC_FILE);
  exportSha = createHash('sha256').update(exportBytes).digest('hex');
  consoleSha = createHash('sha256').update(consoleBytes).digest('hex');
  exportAcs = parseSpecMarkdown(exportBytes.toString('utf8'), EXPORT_SPEC_FILE).acceptanceCriteria.map(
    (ac) => ({ id: ac.id, mode: ac.evidenceMode }),
  );
});

type RawTestLike = Record<string, unknown>;

function baseTest(overrides: RawTestLike = {}): RawTestLike {
  const title = typeof overrides.title === 'string' ? overrides.title : 'AC-1 summary bar';
  return {
    title,
    fullTitle: `desktop > order-export.spec.ts > ${title}`,
    status: 'passed',
    durationMs: 10,
    acIds: ['AC-1'],
    explicitAcIds: ['AC-1'],
    testId: 'case-default',
    file: 'tests/e2e/order-export.spec.ts',
    location: { line: 10, column: 2 },
    projectName: 'desktop',
    mode: 'ui',
    specPath: EXPORT_SPEC_PATH,
    specSha256: exportSha,
    viewport: '1440x900',
    viewportSource: 'project_config',
    state: 'loaded',
    images: [],
    axe: [],
    annotations: [{ type: 'ac', description: 'AC-1' }],
    failures: [],
    ...overrides,
  };
}

function expectation(
  overrides: Partial<EvidenceBindingExpectation> = {},
): EvidenceBindingExpectation {
  return {
    specPath: EXPORT_SPEC_PATH,
    specSha256: exportSha,
    acs: exportAcs,
    runId: RUN_ID,
    round: ROUND,
    commitSha: COMMIT_SHA,
    baseSha: BASE_SHA,
    treeSha: TREE_SHA,
    roundStartedAt: ROUND_STARTED_AT,
    ...overrides,
  };
}

function bind(tests: RawTestLike[], overrides: Partial<EvidenceBindingExpectation> = {}) {
  const parsed = parsePlaywrightReportDocument(
    {
      version: 1,
      schemaVersion: 2,
      startedAt: '2027-01-01T10:00:00.000Z',
      generatedAt: '2027-01-01T10:05:00.000Z',
      runId: RUN_ID,
      round: ROUND,
      commitSha: COMMIT_SHA,
      baseSha: BASE_SHA,
      treeSha: TREE_SHA,
      specPath: EXPORT_SPEC_PATH,
      specSha256: exportSha,
      mode: 'ui',
      tests,
    },
    'playwright-raw.json',
  );
  return bindEvidenceReport({ report: parsed, expectation: expectation(overrides) });
}

describe('attempt-first evidence grouping', () => {
  it('keeps a latest attempt that failed before recording AC or state and blocks fallback', () => {
    const result = bind([
      baseTest({
        testId: 'early-exit-case',
        title: 'shows order summary without ac marker',
        status: 'passed',
        retry: 0,
        attempt: 1,
      }),
      {
        ...baseTest({
          testId: 'early-exit-case',
          title: 'shows order summary without ac marker',
          explicitAcIds: [],
          acIds: [],
          annotations: [],
          status: 'failed',
          retry: 1,
          attempt: 2,
          failures: [
            {
              message: 'failed before AC annotation',
              location: { file: 'tests/e2e/order-export.spec.ts', line: 30, column: 5 },
            },
          ],
        }),
        state: undefined,
      },
    ]);
    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('unverified');
    expect(ac1?.allPassed).toBe(false);
    expect(ac1?.tests).toEqual([]);
    expect(ac1?.reasonCodes).toEqual(
      expect.arrayContaining(['NO_EXPLICIT_AC', 'LATEST_ATTEMPT_INVALID']),
    );
    expect(ac1?.failureAssertions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'early-exit-case',
          message: 'failed before AC annotation',
        }),
      ]),
    );
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'early-exit-case',
          status: 'failed',
          reasonCodes: expect.arrayContaining(['LATEST_ATTEMPT_INVALID']),
        }),
      ]),
    );
  });

  it('isolates early-exit attempts from another file and spec', () => {
    const result = bind([
      baseTest({ testId: 'isolated-current' }),
      baseTest({
        testId: 'other-file-case',
        title: 'other file early exit',
        file: 'tests/e2e/other.spec.ts',
        specPath: CONSOLE_SPEC_PATH,
        specSha256: consoleSha,
        retry: 0,
        attempt: 1,
      }),
      baseTest({
        testId: 'other-file-case',
        title: 'other file early exit',
        file: 'tests/e2e/other.spec.ts',
        specPath: CONSOLE_SPEC_PATH,
        specSha256: consoleSha,
        explicitAcIds: [],
        acIds: [],
        annotations: [],
        status: 'failed',
        retry: 1,
        attempt: 2,
        failures: [{ message: 'other spec failure' }],
      }),
    ]);
    expect(result.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(result.acs['AC-1']?.tests.map((test) => test.testId)).toEqual(['isolated-current']);
  });

  it('keeps a valid latest attempt bound with its failure assertion', () => {
    const result = bind([
      baseTest({ testId: 'late-case', status: 'passed', retry: 0, attempt: 1 }),
      baseTest({
        testId: 'late-case',
        status: 'failed',
        retry: 1,
        attempt: 2,
        failures: [
          {
            message: 'latest assertion failed',
            location: { file: 'tests/e2e/order-export.spec.ts', line: 12, column: 3 },
          },
        ],
      }),
    ]);
    expect(result.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: false });
    expect(result.acs['AC-1']?.tests[0]).toMatchObject({ status: 'failed', attempt: 2 });
    expect(result.acs['AC-1']?.failureAssertions[0]?.message).toBe('latest assertion failed');
  });

  it('diagnoses title-only legacy entries without binding them', async () => {
    const legacy = JSON.parse(await readFile(LEGACY_REPORT_FILE, 'utf8')) as Record<string, unknown>;
    const tests = legacy.tests as RawTestLike[];
    const relabeled = {
      ...legacy,
      schemaVersion: 2,
      runId: RUN_ID,
      round: ROUND,
      commitSha: COMMIT_SHA,
      baseSha: BASE_SHA,
      treeSha: TREE_SHA,
      specPath: EXPORT_SPEC_PATH,
      specSha256: exportSha,
      startedAt: '2027-01-01T10:00:00.000Z',
      generatedAt: '2027-01-01T10:05:00.000Z',
      tests: tests.map((test) => ({
        ...test,
        file: 'tests/e2e/orders-console.spec.ts',
        testId: `legacy-${String(test.title)}`,
        projectName: 'desktop',
        mode: 'ui',
      })),
    };
    const parsed = parsePlaywrightReportDocument(relabeled, LEGACY_REPORT_FILE);
    const result = bindEvidenceReport({ report: parsed, expectation: expectation() });
    expect(result.owned).toBe(true);
    expect(result.acs['AC-1']?.reasonCodes).toEqual(
      expect.arrayContaining(['TITLE_ONLY_AC', 'NO_BOUND_TEST']),
    );
    expect(result.acs['AC-2']?.reasonCodes).toEqual(
      expect.arrayContaining(['TITLE_ONLY_AC', 'NO_BOUND_TEST']),
    );
    expect(result.acs['AC-1']?.tests).toEqual([]);
    expect(result.acs['AC-2']?.tests).toEqual([]);
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'legacy-AC-2 legacy list filters by status',
          reasonCodes: expect.arrayContaining(['TITLE_ONLY_AC']),
        }),
      ]),
    );

    const noAcIds = bind([
      {
        ...baseTest({
          testId: 'no-ac-ids',
          title: 'AC-1 summary bar',
          acIds: [],
          annotations: [],
        }),
        explicitAcIds: undefined,
      },
    ]);
    expect(noAcIds.acs['AC-1']?.status).toBe('unverified');
    expect(noAcIds.acs['AC-1']?.tests).toEqual([]);
    expect(noAcIds.acs['AC-1']?.reasonCodes).toEqual(
      expect.arrayContaining(['TITLE_ONLY_AC', 'NO_BOUND_TEST']),
    );
    expect(noAcIds.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'no-ac-ids',
          reasonCodes: expect.arrayContaining(['TITLE_ONLY_AC']),
        }),
      ]),
    );
  });

  it('does not let conflicting latest spec annotations fall back to the first success', () => {
    const result = bind([
      baseTest({
        testId: 'conflict-latest',
        title: 'slice keeps binding',
        status: 'passed',
        retry: 0,
        attempt: 1,
      }),
      {
        ...baseTest({
          testId: 'conflict-latest',
          title: 'slice keeps binding',
          explicitAcIds: [],
          acIds: [],
          annotations: [
            { type: 'spec', description: EXPORT_SPEC_PATH },
            { type: 'spec-sha256', description: exportSha },
            { type: 'spec', description: CONSOLE_SPEC_PATH },
            { type: 'spec-sha256', description: consoleSha },
          ],
          specPath: undefined,
          specSha256: undefined,
          status: 'failed',
          retry: 1,
          attempt: 2,
          failures: [
            {
              message: 'conflicting spec annotations',
              location: { file: 'tests/e2e/order-export.spec.ts', line: 42, column: 4 },
            },
          ],
        }),
        state: undefined,
      },
    ]);
    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('unverified');
    expect(ac1?.allPassed).toBe(false);
    expect(ac1?.tests).toEqual([]);
    expect(ac1?.reasonCodes).toEqual(
      expect.arrayContaining(['BINDING_CONFLICT', 'LATEST_ATTEMPT_INVALID']),
    );
    expect(ac1?.failureAssertions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'conflict-latest',
          message: 'conflicting spec annotations',
        }),
      ]),
    );
  });

  it('keeps a foreign-spec latest failure out of the target AC assertions', () => {
    const result = bind([
      baseTest({ testId: 'target-ok', file: 'tests/e2e/order-export.spec.ts', title: 'target pass' }),
      baseTest({
        testId: 'foreign-only',
        title: 'foreign pass',
        file: 'tests/e2e/orders-console.spec.ts',
        specPath: CONSOLE_SPEC_PATH,
        specSha256: consoleSha,
        retry: 0,
        attempt: 1,
      }),
      {
        ...baseTest({
          testId: 'foreign-only',
          title: 'foreign fail',
          file: 'tests/e2e/orders-console.spec.ts',
          specPath: CONSOLE_SPEC_PATH,
          specSha256: consoleSha,
          explicitAcIds: [],
          acIds: [],
          annotations: [],
          status: 'failed',
          retry: 1,
          attempt: 2,
          failures: [
            {
              message: 'foreign spec latest failure',
              location: { file: 'tests/e2e/orders-console.spec.ts', line: 80, column: 3 },
            },
          ],
        }),
        state: undefined,
      },
    ]);
    expect(result.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(result.acs['AC-1']?.failureAssertions).toEqual([]);
    expect(result.acs['AC-1']?.reasonCodes).not.toContain('LATEST_ATTEMPT_INVALID');
  });

  it('keeps foreign failure assertions out of target AC and invalidates proven target retries', () => {
    const unrelated = bind([
      baseTest({ testId: 'target-ok', title: 'target pass' }),
      {
        ...baseTest({
          testId: 'foreign-fail',
          title: 'foreign failing entry',
          file: 'tests/e2e/orders-console.spec.ts',
          specPath: CONSOLE_SPEC_PATH,
          specSha256: consoleSha,
          retry: 0,
          attempt: 1,
        }),
        explicitAcIds: [],
        acIds: [],
        annotations: [],
        state: undefined,
        status: 'failed',
        retry: 1,
        attempt: 2,
        failures: [
          {
            message: 'foreign spec failure',
            location: { file: 'tests/e2e/orders-console.spec.ts', line: 50, column: 1 },
          },
        ],
      },
    ]);
    expect(unrelated.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(unrelated.acs['AC-1']?.failureAssertions).toEqual([]);

    const provenRetry = bind([
      baseTest({
        testId: 'proven-retry',
        title: 'proven retry',
        status: 'passed',
        retry: 0,
        attempt: 1,
      }),
      {
        ...baseTest({
          testId: 'proven-retry',
          title: 'proven retry',
          explicitAcIds: [],
          acIds: [],
          annotations: [],
          specPath: undefined,
          specSha256: undefined,
          status: 'failed',
          retry: 1,
          attempt: 2,
          failures: [
            {
              message: 'latest missing fields',
              location: { file: 'tests/e2e/order-export.spec.ts', line: 60, column: 2 },
            },
          ],
        }),
        state: undefined,
      },
    ]);
    const ac1 = provenRetry.acs['AC-1'];
    expect(ac1?.status).toBe('unverified');
    expect(ac1?.allPassed).toBe(false);
    expect(ac1?.reasonCodes).toEqual(
      expect.arrayContaining(['NO_EXPLICIT_AC', 'LATEST_ATTEMPT_INVALID']),
    );
    expect(ac1?.failureAssertions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ testId: 'proven-retry', message: 'latest missing fields' }),
      ]),
    );
  });

  it('does not attribute a state-less attempt to target through fallback mapping or unknown spec', () => {
    const mapped = bind(
      [
        baseTest({
          testId: 'mapped-target',
          title: 'mapped target',
          explicitAcIds: [],
          acIds: [],
          annotations: [],
          retry: 0,
          attempt: 1,
        }),
        {
          ...baseTest({
            testId: 'mapped-target',
            title: 'mapped target',
            explicitAcIds: [],
            acIds: [],
            annotations: [],
            status: 'failed',
            retry: 1,
            attempt: 2,
            specPath: undefined,
            specSha256: undefined,
            failures: [{ message: 'mapped latest failure' }],
          }),
          state: undefined,
        },
      ],
      {
        bindings: [
          {
            file: 'tests/e2e/order-export.spec.ts',
            testId: 'mapped-target',
            projectName: 'desktop',
            specPath: EXPORT_SPEC_PATH,
            specSha256: exportSha,
            acIds: ['AC-1'],
          },
        ],
      },
    );
    expect(mapped.acs['AC-1']?.status).toBe('unverified');
    expect(mapped.acs['AC-1']?.allPassed).toBe(false);
    expect(mapped.acs['AC-1']?.tests).toEqual([]);
    expect(mapped.acs['AC-1']?.failureAssertions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ testId: 'mapped-target', message: 'mapped latest failure' }),
      ]),
    );

    const unknown = bind([
      baseTest({ testId: 'target-pass' }),
      {
        ...baseTest({
          testId: 'unknown-attempt',
          title: 'unknown attribution',
          file: 'tests/e2e/unknown.spec.ts',
          specPath: undefined,
          specSha256: undefined,
          explicitAcIds: [],
          acIds: [],
          annotations: [],
          status: 'failed',
          retry: 0,
          attempt: 1,
          failures: [{ message: 'unknown spec failure' }],
        }),
        state: undefined,
      },
    ]);
    expect(unknown.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(unknown.acs['AC-1']?.failureAssertions).toEqual([]);
  });
});
