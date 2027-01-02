import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseSpecMarkdown } from '../../src/core/spec-parser.js';
import { parsePlaywrightReportDocument } from '../../src/evidence/playwright-parser.js';
import { EvidenceManifestSchema } from '../../src/evidence/schema.js';
import {
  bindEvidenceReport,
  type EvidenceBindingExpectation,
  type EvidenceBindingResult,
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
const RUN_ID = 'run-orders-1';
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

function reportPayload(
  tests: RawTestLike[],
  metadataOverrides: RawTestLike = {},
): Record<string, unknown> {
  return {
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
    ...metadataOverrides,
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

function bind(
  tests: RawTestLike[],
  options: { metadata?: RawTestLike; expectation?: Partial<EvidenceBindingExpectation> } = {},
): EvidenceBindingResult {
  const parsed = parsePlaywrightReportDocument(
    reportPayload(tests, options.metadata ?? {}),
    'playwright-raw.json',
  );
  return bindEvidenceReport({ report: parsed, expectation: expectation(options.expectation) });
}

describe('bindEvidenceReport strict spec + AC binding', () => {
  it('binds exact spec, AC, file, case, viewport, state and mode for current round', () => {
    const result = bind([
      baseTest({ testId: 'case-export-1', title: 'AC-1 summary bar desktop' }),
      baseTest({
        testId: 'case-export-2',
        title: 'AC-1 summary bar mobile',
        projectName: 'mobile',
        viewport: '390x844',
        state: 'loaded',
      }),
    ]);

    expect(result.owned).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.reasonCodes).toEqual([]);
    expect(result.report.specPath).toBe(EXPORT_SPEC_PATH);
    expect(result.report.specSha256).toBe(exportSha);

    const ac1 = result.acs['AC-1'];
    expect(ac1).toMatchObject({ status: 'bound', mode: 'ui', allPassed: true, reasonCodes: [] });
    expect(ac1?.tests).toHaveLength(2);
    expect(ac1?.tests[0]).toMatchObject({
      acId: 'AC-1',
      specPath: EXPORT_SPEC_PATH,
      specSha256: exportSha,
      testId: 'case-export-1',
      file: 'tests/e2e/order-export.spec.ts',
      location: { line: 10, column: 2 },
      projectName: 'desktop',
      viewport: '1440x900',
      viewportSource: 'project_config',
      state: 'loaded',
      mode: 'ui',
      status: 'passed',
      owned: true,
    });
    expect(result.acs['AC-2']).toMatchObject({ status: 'unverified', tests: [] });
    expect(result.acs['AC-2']?.reasonCodes).toContain('NO_BOUND_TEST');
  });

  it('rejects shared AC ids from another spec, missing spec metadata and legacy old reports', async () => {
    const result = bind([
      baseTest({
        testId: 'console-same-id',
        title: 'AC-1 legacy list shows every column',
        file: 'tests/e2e/orders-console.spec.ts',
        specPath: CONSOLE_SPEC_PATH,
        specSha256: consoleSha,
      }),
      baseTest({
        testId: 'export-no-spec',
        title: 'AC-1 missing spec metadata',
        specPath: undefined,
        specSha256: undefined,
      }),
    ]);

    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('unverified');
    expect(ac1?.tests).toEqual([]);
    expect(ac1?.reasonCodes).toEqual(
      expect.arrayContaining(['SPEC_MISMATCH', 'MISSING_SPEC_BINDING', 'NO_BOUND_TEST']),
    );
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'console-same-id',
          reasonCodes: expect.arrayContaining(['SPEC_MISMATCH']),
        }),
        expect.objectContaining({
          testId: 'export-no-spec',
          reasonCodes: expect.arrayContaining(['MISSING_SPEC_BINDING']),
        }),
      ]),
    );

    const legacyPayload = JSON.parse(await readFile(LEGACY_REPORT_FILE, 'utf8')) as unknown;
    const legacyDoc = parsePlaywrightReportDocument(legacyPayload, LEGACY_REPORT_FILE);
    const legacy = bindEvidenceReport({ report: legacyDoc, expectation: expectation() });
    expect(legacy.owned).toBe(false);
    expect(legacy.degraded).toBe(true);
    expect(legacy.reasonCodes).toContain('LEGACY_REPORT_SCHEMA');
    expect(legacy.reasonCodes).toContain('MISSING_EXECUTION_IDENTITY');
    const legacyAc1 = legacy.acs['AC-1'];
    expect(legacyAc1?.status).toBe('unverified');
    expect(legacyAc1?.tests).toEqual([]);
    expect(legacyAc1?.reasonCodes).toEqual(expect.arrayContaining(['LEGACY_REPORT_SCHEMA']));
  });

  it('filters title impersonation and same-title tests; keeps distinct duplicate titles by file/case', () => {
    const result = bind([
      baseTest({ testId: 'export-case-1', title: 'shows summary AC-1', location: { line: 20 } }),
      baseTest({
        testId: 'export-case-2',
        title: 'shows summary AC-1',
        location: { line: 40 },
        explicitAcIds: ['AC-1'],
        annotations: [{ type: 'ac', description: 'AC-1' }],
      }),
      baseTest({
        testId: 'console-title-only',
        title: 'shows summary AC-1',
        file: 'tests/e2e/orders-console.spec.ts',
        explicitAcIds: [],
        acIds: ['AC-1'],
        annotations: [],
      }),
      baseTest({
        testId: 'impersonator',
        title: 'shows unrelated details for AC-1 and AC-2',
        explicitAcIds: [],
        acIds: ['AC-1', 'AC-2'],
        annotations: [],
      }),
      baseTest({
        testId: 'title-extra-ac',
        title: 'AC-2 title only claim',
        explicitAcIds: ['AC-1'],
        annotations: [{ type: 'ac', description: 'AC-1' }],
      }),
    ]);

    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('bound');
    expect(ac1?.tests.map((t) => t.testId)).toEqual([
      'export-case-1',
      'export-case-2',
      'title-extra-ac',
    ]);
    expect(ac1?.tests.filter((t) => t.testId === 'export-case-1')).toHaveLength(1);
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'console-title-only',
          reasonCodes: expect.arrayContaining(['TITLE_ONLY_AC']),
        }),
        expect.objectContaining({
          testId: 'impersonator',
          reasonCodes: expect.arrayContaining(['TITLE_ONLY_AC']),
        }),
      ]),
    );
    expect(result.acs['AC-2']?.status).toBe('unverified');
    expect(result.acs['AC-2']?.tests).toEqual([]);
  });

  it('rejects annotation-only viewports, unlisted viewports, missing state and mode mismatch', () => {
    const result = bind(
      [
        baseTest({ testId: 'annotation-vp', viewportSource: 'annotation' }),
        baseTest({
          testId: 'wrong-vp',
          viewport: '1366x768',
          viewportSource: 'project_config',
        }),
        baseTest({ testId: 'missing-state', state: undefined }),
        baseTest({ testId: 'missing-viewport', viewport: undefined, viewportSource: undefined }),
        baseTest({ testId: 'wrong-mode', mode: 'logic' }),
      ],
      {
        expectation: {
          requiredViewports: ['1440x900', '390x844'],
          acs: [{ id: 'AC-1', mode: 'ui' }],
        },
      },
    );
    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('unverified');
    expect(ac1?.tests).toEqual([]);
    expect(ac1?.reasonCodes).toEqual(
      expect.arrayContaining([
        'VIEWPORT_SOURCE_ANNOTATION',
        'VIEWPORT_NOT_ALLOWED',
        'MISSING_STATE',
        'MISSING_VIEWPORT',
        'MODE_MISMATCH',
        'NO_BOUND_TEST',
      ]),
    );
  });

  it('binds logic ACs by mode without viewport/state and rejects mixed modes', () => {
    const result = bind(
      [
        baseTest({
          testId: 'logic-ok',
          mode: 'logic',
          explicitAcIds: ['AC-4'],
          viewport: undefined,
          viewportSource: undefined,
          state: undefined,
          annotations: [{ type: 'ac', description: 'AC-4' }],
        }),
        baseTest({
          testId: 'ui-for-logic',
          mode: 'ui',
          explicitAcIds: ['AC-4'],
          annotations: [{ type: 'ac', description: 'AC-4' }],
        }),
        baseTest({ testId: 'logic-for-ui', mode: 'logic' }),
      ],
      {
        expectation: {
          acs: [
            { id: 'AC-1', mode: 'ui' },
            { id: 'AC-4', mode: 'logic' },
          ],
        },
      },
    );
    expect(result.acs['AC-4']).toMatchObject({ status: 'bound', mode: 'logic' });
    expect(result.acs['AC-4']?.tests.map((t) => t.testId)).toEqual(['logic-ok']);
    expect(result.acs['AC-1']?.status).toBe('unverified');
    expect(result.acs['AC-1']?.reasonCodes).toContain('MODE_MISMATCH');
    expect(result.acs['AC-4']?.reasonCodes).toContain('MODE_MISMATCH');
  });

  it('degrades stale reports with wrong run/round/commit/tree/spec/time identity', () => {
    const staleCommit = bind([baseTest()], {
      metadata: { commitSha: 'f'.repeat(40) },
    });
    expect(staleCommit.owned).toBe(false);
    expect(staleCommit.degraded).toBe(true);
    expect(staleCommit.reasonCodes).toContain('STALE_COMMIT');
    expect(staleCommit.acs['AC-1']?.status).toBe('unverified');
    expect(staleCommit.acs['AC-1']?.tests).toEqual([]);
    expect(staleCommit.acs['AC-1']?.reasonCodes).toContain('STALE_COMMIT');

    const staleRun = bind([baseTest()], { metadata: { runId: 'run-old' } });
    expect(staleRun.reasonCodes).toContain('STALE_RUN');
    const staleRound = bind([baseTest()], { metadata: { round: 1 } });
    expect(staleRound.reasonCodes).toContain('STALE_ROUND');
    const staleTree = bind([baseTest()], { metadata: { treeSha: 'e'.repeat(40) } });
    expect(staleTree.reasonCodes).toContain('STALE_TREE');
    const staleTime = bind([baseTest()], {
      metadata: { generatedAt: '2027-01-01T09:59:59.000Z' },
    });
    expect(staleTime.reasonCodes).toContain('STALE_REPORT_TIME');
    const wrongSpec = bind([baseTest()], {
      metadata: { specSha256: '0'.repeat(64) },
    });
    expect(wrongSpec.reasonCodes).toContain('SPEC_MISMATCH');
    const missingSpec = bind([baseTest()], { metadata: { specSha256: undefined } });
    expect(missingSpec.reasonCodes).toContain('SPEC_DIGEST_MISSING');
    const missingIdentity = bind([baseTest()], {
      metadata: { runId: undefined, round: undefined, commitSha: undefined },
    });
    expect(missingIdentity.reasonCodes).toEqual(
      expect.arrayContaining(['MISSING_EXECUTION_IDENTITY', 'MISSING_ROUND']),
    );
  });

  it('rejects missing or invalid generatedAt when roundStartedAt is expected and checks configSha256', () => {
    const missingTime = bind([baseTest()], { metadata: { generatedAt: undefined } });
    expect(missingTime.owned).toBe(false);
    expect(missingTime.reasonCodes).toContain('MISSING_REPORT_TIME');
    expect(missingTime.acs['AC-1']?.status).toBe('unverified');
    const invalidTime = bind([baseTest()], { metadata: { generatedAt: 'not-a-date' } });
    expect(invalidTime.owned).toBe(false);
    expect(invalidTime.reasonCodes).toContain('INVALID_REPORT_TIME');

    const configSha256 = 'e'.repeat(64);
    const goodConfig = bind([baseTest()], {
      metadata: { configSha256 },
      expectation: { configSha256 },
    });
    expect(goodConfig.owned).toBe(true);
    expect(goodConfig.reasonCodes).toEqual([]);
    const badConfig = bind([baseTest()], {
      metadata: { configSha256: 'f'.repeat(64) },
      expectation: { configSha256 },
    });
    expect(badConfig.owned).toBe(false);
    expect(badConfig.reasonCodes).toContain('CONFIG_MISMATCH');
    const missingConfig = bind([baseTest()], {
      metadata: { configSha256: undefined },
      expectation: { configSha256 },
    });
    expect(missingConfig.owned).toBe(false);
    expect(missingConfig.reasonCodes).toContain('CONFIG_DIGEST_MISSING');
  });

  it('requires valid startedAt and generatedAt ordering when roundStartedAt is expected', () => {
    const started = ROUND_STARTED_AT;
    expect(bind([baseTest()], { metadata: { startedAt: started } }).owned).toBe(true);
    const missingStarted = bind([baseTest()], { metadata: { startedAt: undefined } });
    expect(missingStarted.owned).toBe(false);
    expect(missingStarted.reasonCodes).toContain('MISSING_REPORT_STARTED_AT');
    const invalidStarted = bind([baseTest()], { metadata: { startedAt: 'not-a-date' } });
    expect(invalidStarted.reasonCodes).toContain('INVALID_REPORT_STARTED_AT');
    const staleStarted = bind([baseTest()], {
      metadata: { startedAt: '2027-01-01T09:59:59.000Z' },
    });
    expect(staleStarted.reasonCodes).toContain('STALE_REPORT_STARTED_AT');
    const generatedBeforeStarted = bind([baseTest()], {
      metadata: { startedAt: '2027-01-01T10:03:00.000Z', generatedAt: '2027-01-01T10:01:00.000Z' },
    });
    expect(generatedBeforeStarted.reasonCodes).toContain('REPORT_TIME_ORDER_INVALID');
    expect(generatedBeforeStarted.owned).toBe(false);
  });

  it('does not treat execution context metadata as per-test attribution', () => {
    const result = bind([
      baseTest({
        testId: 'env-title-only',
        title: 'AC-1 summary bar',
        explicitAcIds: [],
        acIds: ['AC-1'],
        annotations: [],
      }),
      baseTest({
        testId: 'env-missing-spec',
        title: 'AC-1 missing spec annotation',
        specPath: undefined,
        specSha256: undefined,
      }),
    ]);
    expect(result.owned).toBe(true);
    expect(result.acs['AC-1']?.status).toBe('unverified');
    expect(result.acs['AC-1']?.tests).toEqual([]);
    expect(result.acs['AC-1']?.reasonCodes).toEqual(
      expect.arrayContaining(['TITLE_ONLY_AC', 'MISSING_SPEC_BINDING', 'NO_BOUND_TEST']),
    );
  });

  it('binds via explicit metadata mapping and refuses mapping/inline conflicts', () => {
    const mapping = [
      {
        file: 'tests/e2e/order-export.spec.ts',
        testId: 'mapped-case',
        projectName: 'desktop',
        specPath: EXPORT_SPEC_PATH,
        specSha256: exportSha,
        acIds: ['AC-1'],
      },
    ];
    const mapped = bind(
      [
        baseTest({
          testId: 'mapped-case',
          explicitAcIds: [],
          specPath: undefined,
          specSha256: undefined,
          annotations: [{ type: 'state', description: 'loaded' }],
        }),
      ],
      { expectation: { bindings: mapping } },
    );
    expect(mapped.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(mapped.acs['AC-1']?.tests[0]?.testId).toBe('mapped-case');

    const conflict = bind(
      [
        baseTest({
          testId: 'mapped-case',
          explicitAcIds: ['AC-2'],
          annotations: [{ type: 'ac', description: 'AC-2' }],
        }),
      ],
      { expectation: { bindings: mapping } },
    );
    expect(conflict.acs['AC-1']?.status).toBe('unverified');
    expect(conflict.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');
  });

  it('rejects conflicting mappings for the same identity in both orders', () => {
    const first = {
      file: 'tests/e2e/order-export.spec.ts',
      testId: 'shared-case',
      projectName: 'desktop',
      specPath: EXPORT_SPEC_PATH,
      specSha256: exportSha,
      acIds: ['AC-1'],
    };
    const second = { ...first, specPath: CONSOLE_SPEC_PATH, specSha256: consoleSha };
    for (const bindings of [[first, second], [second, first]]) {
      const result = bind(
        [
          baseTest({
            testId: 'shared-case',
            explicitAcIds: [],
            specPath: undefined,
            specSha256: undefined,
            annotations: [{ type: 'state', description: 'loaded' }],
          }),
        ],
        { expectation: { bindings } },
      );
      expect(result.acs['AC-1']?.status).toBe('unverified');
      expect(result.acs['AC-1']?.tests).toEqual([]);
      expect(result.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');
      expect(result.unboundTests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            testId: 'shared-case',
            reasonCodes: expect.arrayContaining(['BINDING_CONFLICT']),
          }),
        ]),
      );
    }
  });

  it('fails closed on ambiguous spec annotations without mapping rescue', () => {
    const mapping = [
      {
        file: 'tests/e2e/order-export.spec.ts',
        testId: 'ambiguous-case',
        projectName: 'desktop',
        specPath: EXPORT_SPEC_PATH,
        specSha256: exportSha,
        acIds: ['AC-1'],
      },
    ];
    const result = bind(
      [
        baseTest({
          testId: 'ambiguous-case',
          title: 'AC-1 ambiguous',
          explicitAcIds: ['AC-1'],
          specPath: undefined,
          specSha256: undefined,
          annotations: [
            { type: 'ac', description: 'AC-1' },
            { type: 'spec', description: EXPORT_SPEC_PATH },
            { type: 'spec-sha256', description: exportSha },
            { type: 'spec', description: CONSOLE_SPEC_PATH },
            { type: 'spec-sha256', description: consoleSha },
            { type: 'state', description: 'loaded' },
          ],
        }),
      ],
      { expectation: { bindings: mapping } },
    );
    expect(result.acs['AC-1']?.status).toBe('unverified');
    expect(result.acs['AC-1']?.tests).toEqual([]);
    expect(result.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');
  });

  it('rejects option fallback viewport provenance as unproven', () => {
    const result = bind([
      baseTest({ testId: 'option-vp', viewport: '390x844', viewportSource: 'option_fallback' }),
    ]);
    expect(result.acs['AC-1']?.status).toBe('unverified');
    expect(result.acs['AC-1']?.reasonCodes).toContain('VIEWPORT_SOURCE_UNVERIFIED');
  });

  it('preserves failure assertion locations and marks non-passing bound tests', () => {
    const result = bind([
      baseTest({
        testId: 'failed-export',
        title: 'AC-2 export downloads rows.csv',
        status: 'failed',
        explicitAcIds: ['AC-2'],
        acIds: ['AC-2'],
        annotations: [{ type: 'ac', description: 'AC-2' }],
        failures: [
          {
            message: 'expect(locator).toBeVisible() failed',
            location: { file: 'tests/e2e/order-export.spec.ts', line: 24, column: 44 },
            expected: 'visible',
            actual: 'hidden',
          },
        ],
      }),
      baseTest({
        testId: 'failed-no-location',
        title: 'AC-3 failed without location',
        status: 'failed',
        explicitAcIds: ['AC-3'],
        acIds: ['AC-3'],
        annotations: [{ type: 'ac', description: 'AC-3' }],
        failures: [{ message: 'boom' }],
      }),
    ]);

    const ac2 = result.acs['AC-2'];
    expect(ac2).toMatchObject({ status: 'bound', allPassed: false });
    expect(ac2?.tests[0]).toMatchObject({ status: 'failed', testId: 'failed-export' });
    expect(ac2?.failureAssertions).toEqual([
      {
        testId: 'failed-export',
        file: 'tests/e2e/order-export.spec.ts',
        title: 'AC-2 export downloads rows.csv',
        message: 'expect(locator).toBeVisible() failed',
        location: { file: 'tests/e2e/order-export.spec.ts', line: 24, column: 44 },
        expected: 'visible',
        actual: 'hidden',
      },
    ]);
    expect(result.acs['AC-3']?.tests[0]?.reasonCodes).toContain('FAILURE_LOCATION_MISSING');
  });

  it('selects the latest retry attempt and flags duplicate case identities', () => {
    const retried = bind([
      baseTest({
        testId: 'retry-case',
        status: 'failed',
        retry: 0,
        attempt: 1,
        failures: [{ message: 'first attempt failed' }],
      }),
      baseTest({
        testId: 'retry-case',
        status: 'passed',
        retry: 1,
        attempt: 2,
      }),
    ]);
    expect(retried.acs['AC-1']?.status).toBe('bound');
    expect(retried.acs['AC-1']?.tests).toHaveLength(1);
    expect(retried.acs['AC-1']?.tests[0]).toMatchObject({
      testId: 'retry-case',
      status: 'passed',
      attempt: 2,
    });
    expect(retried.acs['AC-1']?.allPassed).toBe(true);

    const duplicate = bind([
      baseTest({ testId: 'dup-case', title: 'duplicate A' }),
      baseTest({ testId: 'dup-case', title: 'duplicate B' }),
    ]);
    expect(duplicate.acs['AC-1']?.status).toBe('unverified');
    expect(duplicate.acs['AC-1']?.reasonCodes).toContain('DUPLICATE_CASE');
    expect(duplicate.acs['AC-1']?.tests).toEqual([]);
  });

  it('keeps the latest failed attempt with valid metadata as failed evidence', () => {
    const result = bind([
      baseTest({ testId: 'retry-valid', status: 'passed', retry: 0, attempt: 1 }),
      baseTest({
        testId: 'retry-valid',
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
    expect(result.acs['AC-1']?.tests).toHaveLength(1);
    expect(result.acs['AC-1']?.tests[0]).toMatchObject({ status: 'failed', attempt: 2 });
    expect(result.acs['AC-1']?.failureAssertions[0]?.message).toBe('latest assertion failed');
  });

  it('keeps latest failure without state and isolates retry attempts to their identity', () => {
    const result = bind([
      baseTest({ testId: 'retry-case', status: 'passed', retry: 0, attempt: 1 }),
      baseTest({
        testId: 'retry-case',
        status: 'failed',
        retry: 1,
        attempt: 2,
        state: undefined,
        failures: [
          {
            message: 'latest exception without state',
            location: { file: 'tests/e2e/order-export.spec.ts', line: 24, column: 44 },
          },
        ],
      }),
      baseTest({
        testId: 'other-file-case',
        title: 'AC-1 other file',
        file: 'tests/e2e/other.spec.ts',
        explicitAcIds: ['AC-1'],
        annotations: [{ type: 'ac', description: 'AC-1' }],
      }),
    ]);
    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('unverified');
    expect(ac1?.allPassed).toBe(false);
    expect(ac1?.tests.map((test) => test.testId)).not.toContain('retry-case');
    expect(ac1?.tests.map((test) => test.testId)).toContain('other-file-case');
    expect(ac1?.reasonCodes).toEqual(
      expect.arrayContaining(['MISSING_STATE', 'LATEST_ATTEMPT_INVALID']),
    );
    expect(ac1?.failureAssertions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ testId: 'retry-case', message: 'latest exception without state' }),
      ]),
    );
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'retry-case',
          status: 'failed',
          reasonCodes: expect.arrayContaining(['MISSING_STATE', 'LATEST_ATTEMPT_INVALID']),
        }),
      ]),
    );
  });

  it('accepts bound test records in the additive manifest schema', () => {
    const result = bind([baseTest({ testId: 'schema-case' })]);
    const bound = result.acs['AC-1']?.tests[0];
    expect(bound).toBeDefined();
    const manifest = EvidenceManifestSchema.parse({
      version: 1,
      specPath: EXPORT_SPEC_PATH,
      specSlug: 'order-export',
      specSha256: exportSha,
      commitSha: COMMIT_SHA,
      generatedAt: '2027-01-01T10:05:00.000Z',
      entries: [
        {
          id: 'AC-1',
          description: 'summary',
          status: 'verified',
          tests: ['AC-1 summary bar'],
          screenshots: [],
          bindingStatus: 'bound',
          bindingReasons: [],
          testBindings: [bound],
        },
      ],
      summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
      binding: {
        schemaVersion: 2,
        runId: RUN_ID,
        round: ROUND,
        specSha256: exportSha,
        commitSha: COMMIT_SHA,
        owned: true,
        degraded: false,
        reasonCodes: [],
      },
    });
    expect(manifest.entries[0]?.testBindings?.[0]?.testId).toBe('schema-case');
    expect(manifest.binding?.owned).toBe(true);
  });
});
