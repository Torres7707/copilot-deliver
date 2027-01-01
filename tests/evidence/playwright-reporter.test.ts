import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CopilotDeliverPlaywrightReporter,
  parseUiExecutionContextJson,
  readUiExecutionContextEnv,
  serializeUiExecutionContext,
  UI_EXECUTION_ENV,
  type PlaywrightRawReport,
  type PlaywrightReporterTestEntry,
  type UiExecutionContext,
} from '../../src/evidence/playwright-reporter.js';
import {
  parsePlaywrightReportDocument,
  parsePlaywrightReportPayload,
} from '../../src/evidence/playwright-parser.js';
import { cleanupTempDirs, createTempDir } from './evidence-test-helpers.js';

afterEach(cleanupTempDirs);

const SPEC_PATH = 'docs/specs/order-export.md';
const SPEC_SHA = 'a'.repeat(64);
const COMMIT_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const TREE_SHA = 'd'.repeat(40);
const FIXTURE_REPORT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/ui-orders/reports/legacy-orders-console.json',
);
const CONFIG_SHA = 'e'.repeat(64);
const EXECUTION_CONTEXT: UiExecutionContext = {
  runId: 'run-env-1',
  round: 4,
  commitSha: COMMIT_SHA,
  baseSha: BASE_SHA,
  treeSha: TREE_SHA,
  specPath: SPEC_PATH,
  specSha256: SPEC_SHA,
  configSha256: CONFIG_SHA,
  mode: 'ui',
};

function extendedConfig() {
  return {
    rootDir: '/repo/tests/e2e',
    projects: [
      { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
      { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },
    ],
  };
}

describe('CopilotDeliverPlaywrightReporter v2 provenance', () => {
  it('keeps legacy onBegin() output byte-compatible without v2 fields', async () => {
    const dir = await createTempDir();
    const outputFile = path.join(dir, 'legacy.json');
    const reporter = new CopilotDeliverPlaywrightReporter({ outputFile });
    reporter.onBegin();
    reporter.onTestEnd(
      {
        title: 'legacy test AC-1',
        titlePath: () => ['desktop', 'legacy.spec.ts', 'legacy test AC-1'],
        annotations: [{ type: 'ac', description: 'AC-1' }],
      },
      { status: 'passed', duration: 5, attachments: [] },
    );
    await reporter.onEnd();

    const raw = JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
    expect(raw.version).toBe(1);
    expect(raw.schemaVersion).toBeUndefined();
    expect(raw.tests[0]).toEqual({
      title: 'legacy test AC-1',
      fullTitle: 'desktop > legacy.spec.ts > legacy test AC-1',
      status: 'passed',
      durationMs: 5,
      acIds: ['AC-1'],
      images: [],
      axe: [],
    });
    expect(Object.keys(raw.tests[0] ?? {})).not.toContain('specPath');
    expect(Object.keys(raw.tests[0] ?? {})).not.toContain('explicitAcIds');
  });

  it('emits report identity, file, testId, project viewport source, state, mode, spec and AC metadata', async () => {
    const dir = await createTempDir();
    const outputFile = path.join(dir, 'bound.json');
    const reporter = new CopilotDeliverPlaywrightReporter({
      outputFile,
      rootDir: '/repo',
      runId: 'run-orders-1',
      round: 2,
      commitSha: COMMIT_SHA,
      baseSha: BASE_SHA,
      treeSha: TREE_SHA,
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
      configSha256: 'e'.repeat(64),
    });

    reporter.onBegin(extendedConfig());
    reporter.onTestEnd(
      {
        id: 'case-export-summary',
        title: 'AC-1 summary bar shows visible row count',
        titlePath: () => ['desktop', 'order-export.spec.ts', 'Order Export', 'AC-1 summary bar shows visible row count'],
        location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 12, column: 5 },
        parent: { project: () => ({ name: 'desktop' }) },
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: SPEC_PATH },
          { type: 'spec-sha256', description: SPEC_SHA },
          { type: 'state', description: 'loaded' },
          { type: 'viewport', description: '390x844' },
        ],
      },
      {
        status: 'passed',
        duration: 123.6,
        startedAt: '2027-01-01T10:00:00.000Z',
        retry: 0,
        attachments: [],
        errors: [],
      },
    );
    reporter.onTestEnd(
      {
        title: 'AC-2 export downloads rows.csv',
        titlePath: () => ['mobile', 'order-export.spec.ts', 'Order Export', 'AC-2 export downloads rows.csv'],
        location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 24, column: 3 },
        parent: { project: () => ({ name: 'mobile' }) },
        annotations: [
          { type: 'ac', description: 'AC-2' },
          { type: 'spec', description: SPEC_PATH },
          { type: 'spec-sha256', description: SPEC_SHA },
          { type: 'state', description: 'loaded' },
        ],
      },
      {
        status: 'failed',
        duration: 40,
        retry: 1,
        attachments: [],
        errors: [
          {
            message: 'expect(locator).toBeVisible() failed\nExpected: visible\nReceived: hidden',
            location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 24, column: 44 },
            expected: 'visible',
            actual: 'hidden',
          },
        ],
      },
    );

    await reporter.onEnd({ status: 'failed' });

    const raw = JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
    expect(raw.version).toBe(1);
    expect(raw.schemaVersion).toBe(2);
    expect(raw.generatedAt).toBe(raw.finishedAt);
    expect(raw).toMatchObject({
      runId: 'run-orders-1',
      round: 2,
      commitSha: COMMIT_SHA,
      baseSha: BASE_SHA,
      treeSha: TREE_SHA,
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
      configSha256: 'e'.repeat(64),
    });
    expect(typeof raw.startedAt).toBe('string');
    expect(typeof raw.finishedAt).toBe('string');
    expect(raw.tests).toHaveLength(2);

    expect(raw.tests[0]).toMatchObject({
      title: 'AC-1 summary bar shows visible row count',
      status: 'passed',
      durationMs: 124,
      acIds: ['AC-1'],
      explicitAcIds: ['AC-1'],
      testId: 'case-export-summary',
      file: 'tests/e2e/order-export.spec.ts',
      location: { line: 12, column: 5 },
      projectName: 'desktop',
      mode: 'ui',
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
      viewport: '1440x900',
      viewportSource: 'project_config',
      state: 'loaded',
      retry: 0,
      failures: [],
    });
    expect(raw.tests[0]?.annotations).toContainEqual({ type: 'ac', description: 'AC-1' });

    const failed = raw.tests[1];
    expect(failed).toMatchObject({
      title: 'AC-2 export downloads rows.csv',
      status: 'failed',
      testId: 'tests/e2e/order-export.spec.ts#L24:3',
      file: 'tests/e2e/order-export.spec.ts',
      location: { line: 24, column: 3 },
      projectName: 'mobile',
      viewport: '390x844',
      viewportSource: 'project_config',
      state: 'loaded',
      retry: 1,
      attempt: 2,
    });
    expect(failed?.failures).toEqual([
      {
        message: 'expect(locator).toBeVisible() failed\nExpected: visible\nReceived: hidden',
        location: { file: 'tests/e2e/order-export.spec.ts', line: 24, column: 44 },
        expected: 'visible',
        actual: 'hidden',
      },
    ]);
  });

  it('marks annotation-only viewport provenance and parses assertion location from stack', async () => {
    const dir = await createTempDir();
    const outputFile = path.join(dir, 'annotation-only.json');
    const reporter = new CopilotDeliverPlaywrightReporter({
      outputFile,
      rootDir: '/repo',
      runId: 'run-1',
      round: 1,
      commitSha: COMMIT_SHA,
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
    });
    reporter.onBegin({ rootDir: '/repo', projects: [{ name: 'desktop' }] });
    reporter.onTestEnd(
      {
        id: 'case-1',
        title: 'title mentions AC-2 but annotation declares AC-1',
        titlePath: () => ['desktop', 'order-export.spec.ts', 'title mentions AC-2 but annotation declares AC-1'],
        location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 30 },
        parent: { project: () => ({ name: 'desktop' }) },
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: SPEC_PATH },
          { type: 'spec-sha256', description: SPEC_SHA },
          { type: 'viewport', description: '1440x900' },
          { type: 'state', description: 'empty' },
        ],
      },
      {
        status: 'failed',
        duration: 12,
        attachments: [],
        errors: [
          {
            message: 'expect(received).toBe(expected)',
            stack:
              'Error: expect(received).toBe(expected)\n    at /repo/tests/e2e/order-export.spec.ts:31:17',
          },
        ],
      },
    );
    await reporter.onEnd();

    const raw = JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
    const entry = raw.tests[0];
    expect(entry).toMatchObject({
      acIds: ['AC-1', 'AC-2'],
      explicitAcIds: ['AC-1'],
      viewport: '1440x900',
      viewportSource: 'annotation',
      state: 'empty',
      file: 'tests/e2e/order-export.spec.ts',
      location: { line: 30 },
    });
    expect(entry?.failures?.[0]?.location).toEqual({
      file: 'tests/e2e/order-export.spec.ts',
      line: 31,
      column: 17,
    });
  });
});

describe('playwright parser provenance document', () => {
  it('round-trips v2 reporter output and marks legacy fixture as degraded', async () => {
    const dir = await createTempDir();
    const outputFile = path.join(dir, 'bound.json');
    const reporter = new CopilotDeliverPlaywrightReporter({
      outputFile,
      rootDir: '/repo',
      runId: 'run-1',
      round: 3,
      commitSha: COMMIT_SHA,
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
    });
    reporter.onBegin(extendedConfig());
    reporter.onTestEnd(
      {
        id: 'case-1',
        title: 'exports visible rows',
        location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 10, column: 2 },
        parent: { project: () => ({ name: 'desktop' }) },
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: SPEC_PATH },
          { type: 'spec-sha256', description: SPEC_SHA },
          { type: 'state', description: 'loaded' },
        ],
      },
      { status: 'passed', duration: 5, attachments: [] },
    );
    await reporter.onEnd();

    const payload = JSON.parse(await readFile(outputFile, 'utf8')) as unknown;
    const parsed = parsePlaywrightReportDocument(payload, outputFile);
    expect(parsed.format).toBe('copilot-reporter');
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.legacy).toBe(false);
    expect(parsed.metadata).toMatchObject({
      runId: 'run-1',
      round: 3,
      commitSha: COMMIT_SHA,
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
    });
    expect(parsed.tests[0]).toMatchObject({
      testId: 'case-1',
      file: 'tests/e2e/order-export.spec.ts',
      location: { line: 10, column: 2 },
      projectName: 'desktop',
      mode: 'ui',
      viewport: '1440x900',
      viewportSource: 'project_config',
      state: 'loaded',
      explicitAcIds: ['AC-1'],
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
    });
    expect(parsePlaywrightReportPayload(payload, outputFile)).toHaveLength(1);

    const legacyPayload = JSON.parse(await readFile(FIXTURE_REPORT_PATH, 'utf8')) as unknown;
    const legacy = parsePlaywrightReportDocument(legacyPayload, FIXTURE_REPORT_PATH);
    expect(legacy.legacy).toBe(true);
    expect(legacy.schemaVersion).toBeUndefined();
    expect(legacy.metadata.runId).toBeUndefined();
    expect(legacy.tests).toHaveLength(4);
    expect(legacy.tests[3]?.acIds).toEqual(['AC-1', 'AC-2']);
    expect(legacy.tests[3]?.explicitAcIds).toBeUndefined();
  });

  it('extracts provenance fields from built-in Playwright JSON suites without changing legacy entries', () => {
    const builtIn = {
      suites: [
        {
          title: 'tests/e2e',
          file: 'tests/e2e/order-export.spec.ts',
          specs: [
            {
              id: 'spec-export-1',
              title: 'AC-1 summary bar',
              file: 'tests/e2e/order-export.spec.ts',
              line: 14,
              column: 4,
              annotations: [
                { type: 'ac', description: 'AC-1' },
                { type: 'spec', description: SPEC_PATH },
                { type: 'spec-sha256', description: SPEC_SHA },
                { type: 'state', description: 'loaded' },
              ],
              tests: [
                {
                  projectName: 'desktop',
                  annotations: [{ type: 'viewport', description: '1440x900' }],
                  results: [
                    {
                      status: 'failed',
                      duration: 10,
                      attachments: [],
                      errors: [
                        {
                          message: 'toBeVisible failed',
                          location: {
                            file: 'tests/e2e/order-export.spec.ts',
                            line: 14,
                            column: 20,
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const parsed = parsePlaywrightReportDocument(builtIn, 'pw.json');
    expect(parsed.format).toBe('builtin-playwright');
    expect(parsed.legacy).toBe(true);
    const entry = parsed.tests[0] as PlaywrightReporterTestEntry;
    expect(entry).toMatchObject({
      title: 'AC-1 summary bar',
      acIds: ['AC-1'],
      explicitAcIds: ['AC-1'],
      testId: 'spec-export-1',
      file: 'tests/e2e/order-export.spec.ts',
      location: { line: 14, column: 4 },
      projectName: 'desktop',
      mode: 'ui',
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
      viewport: '1440x900',
      viewportSource: 'annotation',
      state: 'loaded',
    });
    expect(entry.failures).toEqual([
      {
        message: 'toBeVisible failed',
        location: { file: 'tests/e2e/order-export.spec.ts', line: 14, column: 20 },
      },
    ]);
  });
});

async function withExecutionEnv<T>(
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = process.env[UI_EXECUTION_ENV];
  if (value === undefined) {
    Reflect.deleteProperty(process.env, UI_EXECUTION_ENV);
  } else {
    process.env[UI_EXECUTION_ENV] = value;
  }
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, UI_EXECUTION_ENV);
    } else {
      process.env[UI_EXECUTION_ENV] = previous;
    }
  }
}

describe('execution context JSON and v2 opt-in safety', () => {
  it('strictly parses and serializes the limited UiExecutionContext JSON', () => {
    const json = serializeUiExecutionContext(EXECUTION_CONTEXT);
    expect(parseUiExecutionContextJson(json)).toEqual(EXECUTION_CONTEXT);
    expect(readUiExecutionContextEnv({})).toBeUndefined();
    expect(
      readUiExecutionContextEnv({ [UI_EXECUTION_ENV]: json }),
    ).toEqual(EXECUTION_CONTEXT);

    const invalidValues: unknown[] = [
      { ...EXECUTION_CONTEXT, outputFile: '/tmp/evil.json' },
      { ...EXECUTION_CONTEXT, projectViewports: { desktop: '390x844' } },
      { ...EXECUTION_CONTEXT, viewport: '390x844' },
      { ...EXECUTION_CONTEXT, tools: ['bash'] },
      { ...EXECUTION_CONTEXT, rootDir: '/tmp' },
      { ...EXECUTION_CONTEXT, runId: '   ' },
      { ...EXECUTION_CONTEXT, runId: 'run with space' },
      { ...EXECUTION_CONTEXT, round: 1.5 },
      { ...EXECUTION_CONTEXT, round: -1 },
      { ...EXECUTION_CONTEXT, commitSha: 'abc123' },
      { ...EXECUTION_CONTEXT, specSha256: 'A'.repeat(64) },
      { ...EXECUTION_CONTEXT, configSha256: 'not-a-sha' },
      { ...EXECUTION_CONTEXT, specPath: '/abs/spec.md' },
      { ...EXECUTION_CONTEXT, specPath: '../escape.md' },
      { ...EXECUTION_CONTEXT, mode: 'other' },
    ];
    for (const invalid of invalidValues) {
      expect(() => parseUiExecutionContextJson(JSON.stringify(invalid))).toThrow();
      expect(() =>
        serializeUiExecutionContext(invalid as unknown as UiExecutionContext),
      ).toThrow();
    }
    expect(() => parseUiExecutionContextJson('not-json')).toThrow();
    expect(() => parseUiExecutionContextJson('[]')).toThrow();
    expect(() => readUiExecutionContextEnv({ [UI_EXECUTION_ENV]: '{}' })).toThrow();
  });

  it('keeps legacy output for a real onBegin(config) without v2 options or env', async () => {
    await withExecutionEnv(undefined, async () => {
      const dir = await createTempDir();
      const outputFile = path.join(dir, 'legacy-config.json');
      const reporter = new CopilotDeliverPlaywrightReporter({ outputFile });
      reporter.onBegin({
        configFile: '/repo/playwright.config.ts',
        rootDir: '/repo/tests/e2e',
        version: '1.66.1',
        projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }],
      });
      reporter.onTestEnd(
        {
          id: 'case-legacy',
          title: 'legacy AC-1',
          titlePath: () => ['desktop', 'order-export.spec.ts', 'legacy AC-1'],
          location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 12, column: 3 },
          parent: { project: () => ({ name: 'desktop' }) },
          annotations: [
            { type: 'ac', description: 'AC-1' },
            { type: 'state', description: 'loaded' },
            { type: 'viewport', description: '390x844' },
            { type: 'debug-secret', description: 'token=supersecret' },
          ],
        },
        {
          status: 'failed',
          duration: 10,
          attachments: [],
          errors: [
            {
              message: 'boom token=supersecret',
              location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 12, column: 9 },
            },
          ],
        },
      );
      await reporter.onEnd();

      const rawText = await readFile(outputFile, 'utf8');
      const raw = JSON.parse(rawText) as PlaywrightRawReport;
      expect(raw.schemaVersion).toBeUndefined();
      expect(raw.runId).toBeUndefined();
      expect(raw.tests[0]).toEqual({
        title: 'legacy AC-1',
        fullTitle: 'desktop > order-export.spec.ts > legacy AC-1',
        status: 'failed',
        durationMs: 10,
        acIds: ['AC-1'],
        state: 'loaded',
        viewport: '390x844',
        images: [],
        axe: [],
      });
      expect(rawText).not.toContain('supersecret');
      expect(rawText).not.toContain('annotations');
      expect(rawText).not.toContain('failures');
    });
  });

  it('enables v2 via per-execution env and keeps repo-relative file prefixes from execution cwd', async () => {
    const cwdDir = await createTempDir('copilot-deliver-reporter-cwd-');
    await mkdir(path.join(cwdDir, 'tests', 'e2e'), { recursive: true });
    const outputFile = path.join(cwdDir, 'env-v2.json');
    const previousCwd = process.cwd();
    await withExecutionEnv(serializeUiExecutionContext(EXECUTION_CONTEXT), async () => {
      process.chdir(cwdDir);
      try {
        const reporter = new CopilotDeliverPlaywrightReporter({ outputFile });
        reporter.onBegin({
          rootDir: path.join(cwdDir, 'tests', 'e2e'),
          projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }],
        });
        reporter.onTestEnd(
          {
            id: 'case-env',
            title: 'AC-1 summary bar',
            location: {
              file: path.join(cwdDir, 'tests', 'e2e', 'order-export.spec.ts'),
              line: 12,
              column: 2,
            },
            parent: { project: () => ({ name: 'desktop' }) },
            annotations: [
              { type: 'ac', description: 'AC-1' },
              { type: 'spec', description: SPEC_PATH },
              { type: 'spec-sha256', description: SPEC_SHA },
              { type: 'state', description: 'loaded' },
            ],
          },
          { status: 'passed', duration: 5, attachments: [] },
        );
        await reporter.onEnd();

        const raw = JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
        expect(raw.schemaVersion).toBe(2);
        expect(raw).toMatchObject(EXECUTION_CONTEXT);
        expect(raw.tests[0]).toMatchObject({
          testId: 'case-env',
          file: 'tests/e2e/order-export.spec.ts',
          viewport: '1440x900',
          viewportSource: 'project_config',
          state: 'loaded',
          mode: 'ui',
          explicitAcIds: ['AC-1'],
          specPath: SPEC_PATH,
          specSha256: SPEC_SHA,
        });
      } finally {
        process.chdir(previousCwd);
      }
    });
  });

  it('keeps legacy ac-id annotations out of old Runner AC ids while parsing mixed Playwright JSON', async () => {
    await withExecutionEnv(undefined, async () => {
      const dir = await createTempDir();
      const outputFile = path.join(dir, 'legacy-ac-id.json');
      const reporter = new CopilotDeliverPlaywrightReporter({ outputFile });
      reporter.onBegin({ rootDir: '/repo/tests/e2e' });
      reporter.onTestEnd(
        {
          title: 'ignores ac-id annotation',
          annotations: [{ type: 'ac-id', description: 'AC-9' }, { type: 'ac', description: 'AC-1' }],
        },
        { status: 'passed', duration: 1, attachments: [] },
      );
      await reporter.onEnd();
      const raw = JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
      expect(raw.tests[0]?.acIds).toEqual(['AC-1']);

      const builtIn = {
        suites: [{
          title: 'tests/e2e',
          file: 'tests/e2e/order-export.spec.ts',
          specs: [{
            id: 'legacy-mixed',
            title: 'mixed old and Playwright annotations',
            line: 10,
            column: 2,
            annotations: [
              { type: 'ac', description: 'AC-1' },
              { type: 'ac-id', description: 'AC-9' },
            ],
            tests: [{
              projectName: 'desktop',
              annotations: [{ type: 'ac-id', description: 'AC-8' }],
              results: [{ status: 'passed', duration: 5, attachments: [] }],
            }],
          }],
        }],
      };
      const parsed = parsePlaywrightReportDocument(builtIn, 'pw.json');
      expect(parsed.legacy).toBe(true);
      expect(parsed.tests[0]?.acIds).toEqual(['AC-1']);
    });
  });

  it('marks conflicting spec annotations ambiguous and omits spec binding', async () => {
    const dir = await createTempDir();
    const outputFile = path.join(dir, 'ambiguous.json');
    const reporter = new CopilotDeliverPlaywrightReporter({
      outputFile, rootDir: '/repo', runId: 'run-ambiguous', round: 1,
      commitSha: COMMIT_SHA, specPath: SPEC_PATH, specSha256: SPEC_SHA,
    });
    reporter.onBegin(extendedConfig());
    reporter.onTestEnd(
      {
        id: 'case-ambiguous',
        title: 'AC-1 ambiguous spec',
        location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 10, column: 2 },
        parent: { project: () => ({ name: 'desktop' }) },
        annotations: [
          { type: 'ac', description: 'AC-1' }, { type: 'spec', description: SPEC_PATH },
          { type: 'spec-sha256', description: SPEC_SHA }, { type: 'ac', description: 'AC-2' },
          { type: 'spec', description: 'docs/specs/orders-console.md' },
          { type: 'spec-sha256', description: 'b'.repeat(64) },
          { type: 'state', description: 'loaded' },
        ],
      },
      { status: 'passed', duration: 5, attachments: [] },
    );
    await reporter.onEnd();
    const raw = JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
    const entry = raw.tests[0];
    expect(entry?.bindingAmbiguous).toBe(true);
    expect(entry?.specPath).toBeUndefined();
    expect(entry?.specSha256).toBeUndefined();
    expect(entry?.explicitAcIds).toEqual(['AC-1', 'AC-2']);
    const parsed = parsePlaywrightReportDocument(raw, outputFile);
    expect(parsed.tests[0]?.bindingAmbiguous).toBe(true);
    expect(parsed.tests[0]?.specPath).toBeUndefined();
  });

  it('prefers actual project viewport and marks option fallback as unproven', async () => {
    const dir = await createTempDir();
    const run = async (
      name: string,
      config: Record<string, unknown>,
    ): Promise<PlaywrightRawReport> => {
      const outputFile = path.join(dir, `${name}.json`);
      const reporter = new CopilotDeliverPlaywrightReporter({
        outputFile, rootDir: '/repo', runId: `run-${name}`, round: 1,
        commitSha: COMMIT_SHA, specPath: SPEC_PATH, specSha256: SPEC_SHA,
        projectViewports: { desktop: '390x844' },
      });
      reporter.onBegin(config);
      reporter.onTestEnd(
        {
          id: `case-${name}`, title: 'AC-1 viewport',
          location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 10, column: 2 },
          parent: { project: () => ({ name: 'desktop' }) },
          annotations: [
            { type: 'ac', description: 'AC-1' }, { type: 'spec', description: SPEC_PATH },
            { type: 'spec-sha256', description: SPEC_SHA }, { type: 'state', description: 'loaded' },
          ],
        },
        { status: 'passed', duration: 1, attachments: [] },
      );
      await reporter.onEnd();
      return JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
    };
    const configWins = await run('config-wins', extendedConfig());
    expect(configWins.tests[0]).toMatchObject({ viewport: '1440x900', viewportSource: 'project_config' });
    const optionFallback = await run('option-fallback', {
      rootDir: '/repo/tests/e2e',
      projects: [{ name: 'desktop' }],
    });
    expect(optionFallback.tests[0]).toMatchObject({ viewport: '390x844', viewportSource: 'option_fallback' });
  });

  it('redacts and length-limits v2 annotations and failure fields', async () => {
    const dir = await createTempDir();
    const outputFile = path.join(dir, 'sanitized.json');
    const reporter = new CopilotDeliverPlaywrightReporter({
      outputFile,
      rootDir: '/repo',
      runId: 'run-sanitize',
      round: 1,
      commitSha: COMMIT_SHA,
      specPath: SPEC_PATH,
      specSha256: SPEC_SHA,
    });
    reporter.onBegin(extendedConfig());
    const secret = 'topsecret123';
    const longSecret = `Authorization: Bearer ${'s'.repeat(1500)} password=hunter2 api_key=k123456`;
    const ansiMessage = `\u001b[2mExpected\u001b[22m: \u001b[31mvisible\u001b[39m ${longSecret}`;
    reporter.onTestEnd(
      {
        id: 'case-sanitize',
        title: 'AC-1 sanitized',
        location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 10, column: 2 },
        parent: { project: () => ({ name: 'desktop' }) },
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'spec', description: SPEC_PATH },
          { type: 'spec-sha256', description: SPEC_SHA },
          { type: 'state', description: 'loaded' },
          { type: 'debug-secret', description: `token=${secret}` },
          { type: 'custom-payload', description: 'x'.repeat(5000) },
          { type: 'route', description: `\u001b[31m/orders?token=${secret}\u001b[39m` },
        ],
      },
      {
        status: 'failed',
        duration: 10,
        attachments: [],
        errors: [
          {
            message: ansiMessage,
            location: { file: '/repo/tests/e2e/order-export.spec.ts', line: 10, column: 9 },
            expected: `Expected token=${secret} ${longSecret} ${'z'.repeat(500)}`,
            actual: `Actual password=hunter2 ${longSecret} ${'z'.repeat(500)}`,
          },
        ],
      },
    );
    await reporter.onEnd();

    const rawText = await readFile(outputFile, 'utf8');
    const raw = JSON.parse(rawText) as PlaywrightRawReport;
    const entry = raw.tests[0];
    expect(rawText).not.toContain(secret);
    expect(rawText).not.toContain('hunter2');
    expect(rawText).not.toContain('k123456');
    expect(rawText).not.toContain('x'.repeat(100));
    expect(entry?.annotations).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'ac', description: 'AC-1' })]),
    );
    expect(entry?.annotations?.map((annotation) => annotation.type)).not.toContain('debug-secret');
    expect(entry?.annotations?.map((annotation) => annotation.type)).not.toContain('custom-payload');
    expect(JSON.stringify(entry?.annotations ?? [])).not.toContain(secret);
    expect(entry?.route).not.toContain(secret);
    expect(entry?.failures).toHaveLength(1);
    const failure = entry?.failures?.[0];
    expect(rawText).not.toContain('\u001b');
    expect(rawText).not.toContain('[2m');
    expect(rawText).not.toContain('[31m');
    expect(failure?.message.length).toBeLessThanOrEqual(1000);
    expect(failure?.message).toContain('[REDACTED]');
    expect(failure?.message).toContain('Expected: visible');
    expect(failure?.expected?.length).toBeLessThanOrEqual(300);
    expect(failure?.actual?.length).toBeLessThanOrEqual(300);
    expect(failure?.expected).toBeDefined();
    expect(failure?.actual).toBeDefined();
    expect(
      Object.keys(failure ?? {}).every((key) =>
        ['message', 'location', 'expected', 'actual'].includes(key),
      ),
    ).toBe(true);
  });
});
