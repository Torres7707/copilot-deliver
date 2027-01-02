import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseSpecMarkdown } from '../../src/core/spec-parser.js';
import { parsePlaywrightReportDocument } from '../../src/evidence/playwright-parser.js';
import {
  CopilotDeliverPlaywrightReporter,
  MAX_ANNOTATION_DESCRIPTION_LENGTH,
  type PlaywrightRawReport,
} from '../../src/evidence/playwright-reporter.js';
import { sanitizeAnnotations } from '../../src/evidence/playwright-reporter-sanitize.js';
import {
  bindEvidenceReport,
  type EvidenceBindingExpectation,
  type EvidenceSpecAc,
} from '../../src/ui/bindings.js';
import { cleanupTempDirs, createTempDir } from './evidence-test-helpers.js';

afterEach(cleanupTempDirs);

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/ui-orders',
);
const EXPORT_SPEC_PATH = 'docs/specs/order-export.md';
const CONSOLE_SPEC_PATH = 'docs/specs/orders-console.md';
const LONG_SPEC_PATH = `docs/specs/${'a'.repeat(120)}/${'b'.repeat(120)}/orders.md`;
const EXPORT_SPEC_FILE = path.join(FIXTURE_DIR, 'specs', 'order-export.md');
const CONSOLE_SPEC_FILE = path.join(FIXTURE_DIR, 'specs', 'orders-console.md');
const RUN_ID = 'run-pr29-review';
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

type RawRecord = Record<string, unknown>;
type RawAnnotation = { type: string; description: string };

function expectation(overrides: Partial<EvidenceBindingExpectation> = {}): EvidenceBindingExpectation {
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

function baseTest(overrides: RawRecord = {}): RawRecord {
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

function formatAPayload(tests: RawRecord[]): RawRecord {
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
  };
}

function bindTests(tests: RawRecord[], overrides: Partial<EvidenceBindingExpectation> = {}) {
  const parsed = parsePlaywrightReportDocument(formatAPayload(tests), 'playwright-raw.json');
  return bindEvidenceReport({ report: parsed, expectation: expectation(overrides) });
}

function allowedAnnotations(primary: RawAnnotation[]): RawAnnotation[] {
  const fillers: RawAnnotation[] = [];
  for (let index = primary.length; index < 24; index += 1) {
    fillers.push({ type: 'state', description: `loaded-${index}` });
  }
  return [...primary, ...fillers];
}
function liveAllowedAnnotations(): RawAnnotation[] {
  return allowedAnnotations([
    { type: 'ac', description: 'AC-1' },
    { type: 'spec', description: EXPORT_SPEC_PATH },
    { type: 'spec-sha256', description: exportSha },
    { type: 'mode', description: 'ui' },
  ]);
}

const BASE_ALLOWED_ANNOTATIONS: RawAnnotation[] = [
  { type: 'ac', description: 'AC-1' },
  { type: 'spec', description: EXPORT_SPEC_PATH },
  { type: 'spec-sha256', description: exportSha },
  { type: 'mode', description: 'ui' },
];

function builtInSpec(options: {
  id: string;
  title: string;
  file: string;
  status: string;
  annotations: RawAnnotation[];
  errorMessage?: string;
}): RawRecord {
  const results = [
    {
      status: options.status,
      duration: 5,
      attachments: [],
      ...(options.errorMessage !== undefined
        ? {
            errors: [
              {
                message: options.errorMessage,
                location: { file: `/repo/${options.file}`, line: 22, column: 1 },
              },
            ],
          }
        : {}),
    },
  ];
  return {
    id: options.id,
    title: options.title,
    file: `/repo/${options.file}`,
    line: 10,
    column: 2,
    annotations: options.annotations,
    tests: [{ projectName: 'desktop', results }],
  };
}

function builtInPayload(schemaVersion: number | undefined): RawRecord {
  return {
    version: 1,
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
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
    config: {
      rootDir: '/repo',
      projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }],
    },
    suites: [
      {
        title: 'tests/e2e',
        file: 'tests/e2e/order-export.spec.ts',
        specs: [
          builtInSpec({
            id: 'case-target',
            title: 'AC-1 summary bar',
            file: 'tests/e2e/order-export.spec.ts',
            status: 'passed',
            annotations: [
              { type: 'ac', description: 'AC-1' },
              { type: 'spec', description: EXPORT_SPEC_PATH },
              { type: 'spec-sha256', description: exportSha },
              { type: 'state', description: 'loaded' },
            ],
          }),
          builtInSpec({
            id: 'case-foreign-digest-conflict',
            title: 'foreign digest conflict failure',
            file: 'tests/e2e/orders-console.spec.ts',
            status: 'failed',
            annotations: [
              { type: 'ac', description: 'AC-1' },
              { type: 'spec', description: CONSOLE_SPEC_PATH },
              { type: 'spec-sha256', description: consoleSha },
              { type: 'spec-sha256', description: 'f'.repeat(64) },
              { type: 'state', description: 'loaded' },
            ],
            errorMessage: 'foreign digest conflict assertion',
          }),
        ],
      },
    ],
  };
}

async function runReporter(
  options: {
    specPath: string;
    annotations: RawAnnotation[];
    retry?: number;
    status?: string;
    errorMessage?: string;
  },
) {
  const dir = await createTempDir();
  const outputFile = path.join(dir, 'report.json');
  const reporter = new CopilotDeliverPlaywrightReporter({
    outputFile,
    rootDir: '/repo',
    runId: RUN_ID,
    round: ROUND,
    commitSha: COMMIT_SHA,
    baseSha: BASE_SHA,
    treeSha: TREE_SHA,
    specPath: options.specPath,
    specSha256: exportSha,
    mode: 'ui',
  });
  reporter.onBegin({
    rootDir: '/repo',
    projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }],
  });
  reporter.onTestEnd(
    {
      id: 'case-roundtrip',
      title: 'AC-1 summary bar',
      location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 10, column: 2 },
      parent: { project: () => ({ name: 'desktop' }) },
      annotations: options.annotations,
    },
    {
      status: options.status ?? 'passed',
      duration: 5,
      ...(options.retry !== undefined ? { retry: options.retry } : {}),
      attachments: [],
      ...(options.errorMessage !== undefined
        ? {
            errors: [
              {
                message: options.errorMessage,
                location: {
                  file: '/repo/tests/e2e/order-export.spec.ts',
                  line: 12,
                  column: 1,
                },
              },
            ],
          }
        : {}),
    },
  );
  await reporter.onEnd();
  const rawText = await readFile(outputFile, 'utf8');
  const raw = JSON.parse(rawText) as PlaywrightRawReport;
  const parsed = parsePlaywrightReportDocument(raw, outputFile);
  return { raw, rawText, parsed };
}

describe('PR #29 attribution regressions', () => {
  it('keeps a unique foreign Format B path when only digests conflict and excludes its failure', () => {
    const parsed = parsePlaywrightReportDocument(builtInPayload(2), 'pw.json');
    const foreign = parsed.tests.find((test) => test.testId === 'case-foreign-digest-conflict');
    expect(foreign?.bindingAmbiguous).toBe(true);
    expect(foreign?.specPath).toBe(CONSOLE_SPEC_PATH);
    expect(foreign?.specSha256).toBeUndefined();

    const result = bindEvidenceReport({ report: parsed, expectation: expectation() });
    const ac1 = result.acs['AC-1'];
    expect(ac1?.status).toBe('bound');
    expect(ac1?.allPassed).toBe(true);
    expect(ac1?.tests.map((test) => test.testId)).toEqual(['case-target']);
    expect(ac1?.failureAssertions).toEqual([]);
    expect(result.unboundTests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testId: 'case-foreign-digest-conflict',
          reasonCodes: expect.arrayContaining(['BINDING_CONFLICT', 'SPEC_MISMATCH']),
        }),
      ]),
    );
  });

  it('preserves the unique foreign path for legacy Format B attribution too', () => {
    const parsed = parsePlaywrightReportDocument(builtInPayload(undefined), 'pw.json');
    expect(parsed.legacy).toBe(true);
    const foreign = parsed.tests.find((test) => test.testId === 'case-foreign-digest-conflict');
    expect(foreign?.specPath).toBe(CONSOLE_SPEC_PATH);
    expect(foreign?.specSha256).toBeUndefined();
  });

  it.each([
    ['mode', { type: 'mode', description: 'logic' } as RawAnnotation],
    ['explicit AC', { type: 'ac', description: 'AC-2' } as RawAnnotation],
  ])(
    'rejects a crafted Format A v2 pass when the 25th annotation adds a conflicting %s',
    (_label, conflicting) => {
      const annotations = [...allowedAnnotations(BASE_ALLOWED_ANNOTATIONS), conflicting];
      const result = bindTests([
        baseTest({
          testId: `truncated-${String(conflicting.type)}`,
          annotations,
        }),
      ]);
      const ac1 = result.acs['AC-1'];
      expect(ac1?.status).toBe('unverified');
      expect(ac1?.allPassed).toBe(false);
      expect(ac1?.tests).toEqual([]);
      expect(ac1?.reasonCodes).toContain('BINDING_CONFLICT');
    },
  );

  it.each([
    ['mode', { type: 'mode', description: 'logic' } as RawAnnotation],
    ['explicit AC', { type: 'ac', description: 'AC-2' } as RawAnnotation],
  ])(
    'rejects reporter output when the 25th annotation adds a conflicting %s',
    async (_label, conflicting) => {
      const annotations = [...allowedAnnotations(BASE_ALLOWED_ANNOTATIONS), conflicting];
      const { raw, parsed } = await runReporter({
        specPath: EXPORT_SPEC_PATH,
        annotations,
      });
      expect(raw.tests[0]?.annotations?.length).toBeLessThanOrEqual(24);
      const result = bindEvidenceReport({ report: parsed, expectation: expectation() });
      expect(result.acs['AC-1']?.status).toBe('unverified');
      expect(result.acs['AC-1']?.tests).toEqual([]);
      expect(result.acs['AC-1']?.reasonCodes).toContain('BINDING_CONFLICT');
    },
  );

  it('does not mark annotations truncated when disallowed tags precede 24 allowed annotations', async () => {
    const annotations = [
      { type: 'slow', description: '' },
      { type: 'skip', description: '' },
      { type: 'custom-tag', description: 'owner:qa' },
      ...liveAllowedAnnotations(),
    ];
    const [sanitized, wasTruncated] = sanitizeAnnotations(annotations);
    expect(sanitized).toHaveLength(24);
    expect(wasTruncated).toBe(false);

    const { raw, parsed } = await runReporter({
      specPath: EXPORT_SPEC_PATH,
      annotations,
    });
    expect(raw.tests[0]?.annotations).toHaveLength(24);
    expect(raw.tests[0]?.bindingAmbiguous).not.toBe(true);
    const result = bindEvidenceReport({ report: parsed, expectation: expectation() });
    expect(result.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(result.acs['AC-1']?.reasonCodes).not.toContain('BINDING_CONFLICT');
  });

  it('marks annotations truncated when disallowed tags precede 25 allowed annotations', async () => {
    const annotations = [
      { type: 'slow', description: '' },
      { type: 'skip', description: '' },
      ...liveAllowedAnnotations(),
      { type: 'state', description: 'loaded-extra' },
    ];
    const [sanitized, wasTruncated] = sanitizeAnnotations(annotations);
    expect(sanitized).toHaveLength(24);
    expect(wasTruncated).toBe(true);

    const { raw } = await runReporter({
      specPath: EXPORT_SPEC_PATH,
      annotations,
    });
    expect(raw.tests[0]?.annotations).toHaveLength(24);
    expect(raw.tests[0]?.bindingAmbiguous).toBe(true);
  });

  it('treats a 25th allowed annotation with a whitespace-only description as truncation', () => {
    const annotations = [
      ...allowedAnnotations(BASE_ALLOWED_ANNOTATIONS),
      { type: 'state', description: '   ' },
    ];
    const [sanitized, wasTruncated] = sanitizeAnnotations(annotations);
    expect(sanitized).toHaveLength(24);
    expect(wasTruncated).toBe(true);
  });

  it('round-trips a long flat spec path through reporter, parser and binding with retry metadata', async () => {
    const { raw, parsed } = await runReporter({
      specPath: LONG_SPEC_PATH,
      annotations: [
        { type: 'ac', description: 'AC-1' },
        { type: 'spec', description: LONG_SPEC_PATH },
        { type: 'spec-sha256', description: exportSha },
        { type: 'state', description: 'loaded' },
      ],
      retry: 1,
    });
    expect(LONG_SPEC_PATH.length).toBeGreaterThan(MAX_ANNOTATION_DESCRIPTION_LENGTH);
    expect(raw.tests[0]?.specPath).toBe(LONG_SPEC_PATH);
    const displayAnnotation = raw.tests[0]?.annotations?.find((item) => item.type === 'spec');
    expect(displayAnnotation?.description?.length).toBeLessThanOrEqual(
      MAX_ANNOTATION_DESCRIPTION_LENGTH,
    );
    expect(displayAnnotation?.description).not.toBe(LONG_SPEC_PATH);
    expect(parsed.tests[0]?.specPath).toBe(LONG_SPEC_PATH);
    expect(parsed.tests[0]?.retry).toBe(1);
    expect(parsed.tests[0]?.attempt).toBe(2);

    const result = bindEvidenceReport({
      report: parsed,
      expectation: expectation({ specPath: LONG_SPEC_PATH }),
    });
    expect(result.acs['AC-1']).toMatchObject({ status: 'bound', allPassed: true });
    expect(result.acs['AC-1']?.tests.map((test) => test.testId)).toEqual(['case-roundtrip']);
    expect(result.acs['AC-1']?.tests[0]?.attempt).toBe(2);
  });

  it('preserves the unique foreign path in reporter output when digests conflict', async () => {
    const { raw, parsed } = await runReporter({
      specPath: EXPORT_SPEC_PATH,
      annotations: [
        { type: 'ac', description: 'AC-1' },
        { type: 'spec', description: CONSOLE_SPEC_PATH },
        { type: 'spec-sha256', description: consoleSha },
        { type: 'spec-sha256', description: 'f'.repeat(64) },
        { type: 'state', description: 'loaded' },
      ],
    });
    expect(raw.tests[0]?.bindingAmbiguous).toBe(true);
    expect(raw.tests[0]?.specPath).toBe(CONSOLE_SPEC_PATH);
    expect(raw.tests[0]?.specSha256).toBeUndefined();
    expect(parsed.tests[0]?.specPath).toBe(CONSOLE_SPEC_PATH);
    expect(parsed.tests[0]?.specSha256).toBeUndefined();
  });
});
