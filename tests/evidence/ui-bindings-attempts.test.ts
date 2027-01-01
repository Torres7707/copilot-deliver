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
});
