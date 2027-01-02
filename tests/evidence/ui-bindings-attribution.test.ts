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
const RUN_ID = 'run-attribution-1';
const ROUND = 3;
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

describe('spec attribution isolation', () => {
  it('keeps a foreign-spec failure out of the target AC when its mode annotations conflict', () => {
    const result = bind([
      baseTest({
        testId: 'target-retry',
        status: 'failed',
        retry: 0,
        attempt: 1,
        failures: [
          {
            message: 'target first attempt failed',
            location: { file: 'tests/e2e/order-export.spec.ts', line: 10, column: 1 },
          },
        ],
      }),
      baseTest({ testId: 'target-retry', status: 'passed', retry: 1, attempt: 2 }),
      baseTest({
        testId: 'foreign-ambiguous',
        title: 'foreign failing entry',
        file: 'tests/e2e/other.spec.ts',
        specPath: CONSOLE_SPEC_PATH,
        specSha256: consoleSha,
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'mode', description: 'ui' },
          { type: 'mode', description: 'logic' },
        ],
        status: 'failed',
        retry: 0,
        attempt: 1,
        failures: [
          {
            message: 'foreign spec failure',
            location: { file: 'tests/e2e/other.spec.ts', line: 20, column: 3 },
          },
        ],
      }),
    ]);

    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('bound');
    expect(ac1?.allPassed).toBe(true);
    expect(ac1?.tests.map((test) => test.testId)).toEqual(['target-retry']);
    expect(ac1?.tests[0]?.attempt).toBe(2);
    expect(ac1?.failureAssertions).toEqual([]);
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'foreign-ambiguous',
          reasonCodes: expect.arrayContaining(['SPEC_MISMATCH']),
        }),
      ]),
    );
  });

  it('rejects a Format A entry whose flat spec fields conflict with its annotations', () => {
    const flatWins = bind([
      baseTest({
        testId: 'flat-target-annotations-foreign',
        specPath: EXPORT_SPEC_PATH,
        specSha256: exportSha,
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: CONSOLE_SPEC_PATH },
          { type: 'spec-sha256', description: consoleSha },
        ],
      }),
    ]);
    expect(flatWins.acs['AC-1']?.status).toBe('unverified');
    expect(flatWins.acs['AC-1']?.tests).toEqual([]);
    expect(flatWins.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');

    const flatForeign = bind([
      baseTest({
        testId: 'flat-foreign-annotations-target',
        specPath: CONSOLE_SPEC_PATH,
        specSha256: consoleSha,
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: EXPORT_SPEC_PATH },
          { type: 'spec-sha256', description: exportSha },
        ],
      }),
    ]);
    expect(flatForeign.acs['AC-1']?.status).toBe('unverified');
    expect(flatForeign.acs['AC-1']?.tests).toEqual([]);
    expect(flatForeign.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');

    const digestConflict = bind([
      baseTest({
        testId: 'flat-digest-conflict',
        specPath: EXPORT_SPEC_PATH,
        specSha256: consoleSha,
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: EXPORT_SPEC_PATH },
          { type: 'spec-sha256', description: exportSha },
        ],
      }),
    ]);
    expect(digestConflict.acs['AC-1']?.status).toBe('unverified');
    expect(digestConflict.acs['AC-1']?.tests).toEqual([]);
    expect(digestConflict.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');
  });

  it('keeps binding a Format A entry whose flat spec fields agree with its annotations', () => {
    const result = bind([
      baseTest({
        testId: 'flat-agree',
        specPath: EXPORT_SPEC_PATH,
        specSha256: exportSha,
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: EXPORT_SPEC_PATH },
          { type: 'spec-sha256', description: exportSha },
        ],
      }),
    ]);
    expect(result.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(result.acs['AC-1']?.tests.map((test) => test.testId)).toEqual(['flat-agree']);
  });
});

describe('attribution conflict handling', () => {
  it('keeps the determined foreign path when only the digests conflict', () => {
    const result = bind([
      baseTest({
        testId: 'target-last-retry',
        status: 'failed',
        retry: 0,
        attempt: 1,
        failures: [
          {
            message: 'target first attempt failed',
            location: { file: 'tests/e2e/order-export.spec.ts', line: 10, column: 1 },
          },
        ],
      }),
      baseTest({
        testId: 'target-last-retry',
        status: 'failed',
        retry: 1,
        attempt: 2,
        failures: [
          {
            message: 'target last retry failed',
            location: { file: 'tests/e2e/order-export.spec.ts', line: 12, column: 1 },
          },
        ],
      }),
      baseTest({
        testId: 'foreign-digest-conflict',
        title: 'foreign digest conflict',
        file: 'tests/e2e/other.spec.ts',
        specPath: CONSOLE_SPEC_PATH,
        specSha256: consoleSha,
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: CONSOLE_SPEC_PATH },
          { type: 'spec-sha256', description: 'f'.repeat(64) },
        ],
        status: 'failed',
        retry: 0,
        attempt: 1,
        failures: [
          {
            message: 'foreign digest conflict failure',
            location: { file: 'tests/e2e/other.spec.ts', line: 30, column: 2 },
          },
        ],
      }),
    ]);

    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('bound');
    expect(ac1?.allPassed).toBe(false);
    expect(ac1?.tests.map((test) => test.testId)).toEqual(['target-last-retry']);
    expect(ac1?.tests[0]?.attempt).toBe(2);
    const messages = (ac1?.failureAssertions ?? []).map((assertion) => assertion.message);
    expect(messages).toContain('target last retry failed');
    expect(messages).not.toContain('foreign digest conflict failure');
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'foreign-digest-conflict',
          reasonCodes: expect.arrayContaining(['SPEC_MISMATCH']),
        }),
      ]),
    );
  });

  it('rejects a flat evidence mode that conflicts with the mode annotation', () => {
    const result = bind([
      baseTest({
        testId: 'mode-conflict',
        mode: 'ui',
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'mode', description: 'logic' },
        ],
      }),
    ]);
    expect(result.acs['AC-1']?.status).toBe('unverified');
    expect(result.acs['AC-1']?.tests).toEqual([]);
    expect(result.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');
  });

  it('rejects flat explicit AC ids that conflict with the AC annotation', () => {
    const result = bind([
      baseTest({
        testId: 'ac-conflict',
        explicitAcIds: ['AC-1'],
        annotations: [{ type: 'ac', description: 'AC-2' }],
      }),
    ]);
    expect(result.acs['AC-1']?.status).toBe('unverified');
    expect(result.acs['AC-1']?.tests).toEqual([]);
    expect(result.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');
  });

  it('rejects every combination of conflicting attribution fields', () => {
    const cases: Array<{ name: string; overrides: RawTestLike }> = [
      {
        name: 'path',
        overrides: {
          specPath: CONSOLE_SPEC_PATH,
          annotations: [
            { type: 'ac', description: 'AC-1' },
            { type: 'spec', description: EXPORT_SPEC_PATH },
          ],
        },
      },
      {
        name: 'digest',
        overrides: {
          specSha256: consoleSha,
          annotations: [
            { type: 'ac', description: 'AC-1' },
            { type: 'spec-sha256', description: exportSha },
          ],
        },
      },
      {
        name: 'mode',
        overrides: {
          mode: 'ui',
          annotations: [
            { type: 'ac', description: 'AC-1' },
            { type: 'mode', description: 'logic' },
          ],
        },
      },
      {
        name: 'ac-ids',
        overrides: {
          explicitAcIds: ['AC-1'],
          annotations: [{ type: 'ac', description: 'AC-2' }],
        },
      },
      {
        name: 'path+digest',
        overrides: {
          specPath: CONSOLE_SPEC_PATH,
          specSha256: consoleSha,
          annotations: [
            { type: 'ac', description: 'AC-1' },
            { type: 'spec', description: EXPORT_SPEC_PATH },
            { type: 'spec-sha256', description: exportSha },
          ],
        },
      },
      {
        name: 'mode+ac-ids',
        overrides: {
          mode: 'ui',
          explicitAcIds: ['AC-1'],
          annotations: [
            { type: 'ac', description: 'AC-2' },
            { type: 'mode', description: 'logic' },
          ],
        },
      },
    ];

    for (const testCase of cases) {
      const result = bind([
        baseTest({ testId: `combo-${testCase.name}`, ...testCase.overrides }),
      ]);
      expect(result.acs['AC-1']?.status, testCase.name).toBe('unverified');
      expect(result.acs['AC-1']?.tests, testCase.name).toEqual([]);
      expect(result.acs['AC-1']?.reasonCodes, testCase.name).toContain('BINDING_CONFLICT');
    }
  });

  it('keeps binding when every attribution field agrees with its annotation', () => {
    const result = bind([
      baseTest({
        testId: 'all-agree',
        mode: 'ui',
        explicitAcIds: ['AC-1'],
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'mode', description: 'ui' },
          { type: 'spec', description: EXPORT_SPEC_PATH },
          { type: 'spec-sha256', description: exportSha },
        ],
      }),
    ]);
    expect(result.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(result.acs['AC-1']?.tests.map((test) => test.testId)).toEqual(['all-agree']);
  });
});
