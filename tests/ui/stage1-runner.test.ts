import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDefaultConfig, type DeliverConfig } from '../../src/core/config.js';
import { ExecGitClient } from '../../src/core/git.js';
import { parsePlaywrightReportDocument } from '../../src/evidence/playwright-parser.js';
import { loadVerifyConfig } from '../../src/verify/frozen-config.js';
import { applyStage0Verdict } from '../../src/ui/stage0.js';
import {
  applyImplementSlice,
  applyPrepareTests,
  applyRecordRed,
} from '../../src/ui/stage1.js';
import {
  loadControlledRunnerFixture,
  runUiSuite,
  type Stage1RunnerRequest,
} from '../../src/ui/stage1-runner.js';
import {
  mapBoundUiCases,
  type Stage1AcBindingSummary,
} from '../../src/ui/stage1-binding.js';
import { createUiRunState, loadUiRunState, saveUiRunState } from '../../src/ui/store.js';

const PLAYWRIGHT_GATE = process.env.COPILOT_DELIVER_E2E === '1';
const PLAYWRIGHT_TIMEOUT = PLAYWRIGHT_GATE ? 240_000 : undefined;

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPORTER = path.join(REPO_ROOT, 'src', 'evidence', 'playwright-reporter.ts');
const SPEC_PATH = 'docs/specs/order-export.md';
const UI_TEST = 'tests/e2e/ac1.spec.ts';

const SPEC_CONTENT = [
  '# Order Export',
  '',
  '## Contract',
  '',
  'The summary bar shows the visible row count.',
  '',
  '## Acceptance Criteria',
  '',
  '- AC-1: Summary bar shows the visible row count. [ui]',
  '',
  '## Out of Scope',
  '',
  '- Server-side aggregation.',
  '',
].join('\n');

const CONFIG_CONTENT = JSON.stringify({
  mode: 'enforce',
  commands: { e2e: 'node node_modules/playwright/cli.js test' },
  evidence: { unit: { runner: 'node', reportFormat: 'tap' } },
});

const PLAYWRIGHT_CONFIG = [
  "import { defineConfig } from '@playwright/test';",
  '',
  'export default defineConfig({',
  '  reporter: [[' + JSON.stringify(REPORTER) + ']],',
  "  projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }],",
  '});',
  '',
].join('\n');

const BROKEN_SUMMARY = [
  'export function renderSummary(count: number): string {',
  "  return '<p id=\"count\">0</p>';",
  '}',
  '',
].join('\n');

const FIXED_SUMMARY = [
  'export function renderSummary(count: number): string {',
  "  return '<p id=\"count\">' + String(count) + '</p>';",
  '}',
  '',
].join('\n');

const UI_TEST_CONTENT = [
  "import { expect, test } from '@playwright/test';",
  "import { renderSummary } from '../../src/summary.ts';",
  '',
  "test('AC-1 summary bar', async ({ page }, testInfo) => {",
  "  testInfo.annotations.push({ type: 'ac', description: 'AC-1' });",
  "  testInfo.annotations.push({ type: 'spec', description: 'docs/specs/order-export.md' });",
  "  testInfo.annotations.push({ type: 'spec-sha256', description: '${SPEC_SHA_PLACEHOLDER}' });",
  "  testInfo.annotations.push({ type: 'state', description: 'loaded' });",
  '  await page.setContent(renderSummary(3));',
  "  await expect(page.locator('#count')).toHaveText('3');",
  '});',
  '',
].join('\n');

interface PlaywrightFixture {
  root: string;
  baseSha: string;
  specSha: string;
  runId: string;
  scope: string;
  stateDir: string;
  config: DeliverConfig;
  frozenConfig: DeliverConfig;
  reportPath: string;
}

async function writeFileAt(root: string, rel: string, content: string): Promise<void> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return result.stdout;
}

async function createPlaywrightFixture(): Promise<PlaywrightFixture | undefined> {
  if (!PLAYWRIGHT_GATE) return undefined;
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t09-pw-'));
  const root = await realpath(raw);
  await git(root, ['init', '-q', '-b', 'deliver/order-export']);
  await git(root, ['config', 'user.email', 'test@example.com']);
  await git(root, ['config', 'user.name', 'Test User']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFileAt(root, '.gitignore', '.copilot-deliver/\nnode_modules/\n');
  await writeFileAt(
    root,
    'package.json',
    JSON.stringify({
      name: 't09-playwright-fixture',
      private: true,
      type: 'module',
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
  );
  await writeFileAt(root, 'playwright.config.ts', PLAYWRIGHT_CONFIG);
  await writeFileAt(root, '.copilot-deliver.json', CONFIG_CONTENT);
  await writeFileAt(root, SPEC_PATH, SPEC_CONTENT);
  await writeFileAt(root, 'src/summary.ts', BROKEN_SUMMARY);
  await execFileAsync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'base']);
  const baseSha = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const specSha = createHash('sha256')
    .update(await readFile(path.join(root, SPEC_PATH)))
    .digest('hex');
  await writeFileAt(root, UI_TEST, UI_TEST_CONTENT.replace('${SPEC_SHA_PLACEHOLDER}', specSha));
  const runId = 'run-01J-t09pw';
  const scope = 's-0123456789abcdef';
  const stateDir = '.copilot-deliver/state';
  await createUiRunState({
    repoRoot: root,
    stateDir,
    scope,
    seed: {
      runId,
      slug: 'order-export',
      input: SPEC_PATH,
      origin: 'ui_trusted',
      specDigest: { path: SPEC_PATH, sha256: specSha },
      specPath: SPEC_PATH,
      phase: 'stage0',
      approvalRef: 'trusted:' + SPEC_PATH + '@' + specSha,
      baseSha,
      startHead: baseSha,
      branch: 'deliver/order-export',
      now: '2027-01-01T00:00:00.000Z',
    },
  });
  const created = await loadUiRunState({ repoRoot: root, stateDir, scope, runId });
  if (!created) throw new Error('missing run');
  const cleared = await applyStage0Verdict(
    created,
    { status: 'clear', summary: 'Stage 0 clear' },
    { repoRoot: root },
  );
  await saveUiRunState({
    repoRoot: root,
    stateDir,
    scope,
    runId,
    state: cleared.state,
    expectedRev: 1,
  });
  const config = createDefaultConfig({});
  const loaded = await loadVerifyConfig(root, process.env, new ExecGitClient(), undefined, {
    frozenRef: baseSha,
  });
  return {
    root,
    baseSha,
    specSha,
    runId,
    scope,
    stateDir,
    config,
    frozenConfig: loaded.config,
    reportPath: path.join(root, '.copilot-deliver', 'evidence', 'playwright-raw.json'),
  };
}

function runnerRequest(f: PlaywrightFixture, overrides: Partial<Stage1RunnerRequest> = {}): Stage1RunnerRequest {
  return {
    repoRoot: f.root,
    runId: f.runId,
    round: 1,
    acIds: ['AC-1'],
    acModes: { 'AC-1': 'ui' },
    specPath: SPEC_PATH,
    specSha: f.specSha,
    commitSha: f.baseSha,
    baseSha: f.baseSha,
    config: f.config,
    frozenConfig: f.frozenConfig,
    ...overrides,
  };
}

async function loadRun(f: PlaywrightFixture) {
  const state = await loadUiRunState({
    repoRoot: f.root,
    stateDir: f.stateDir,
    scope: f.scope,
    runId: f.runId,
  });
  if (!state) throw new Error('missing run');
  return state;
}

describe('T09 default UI runner (real isolated Playwright project)', () => {
  let fixture: PlaywrightFixture | undefined;

  beforeAll(async () => {
    if (PLAYWRIGHT_GATE) {
      fixture = await createPlaywrightFixture();
    } else {
      fixture = undefined;
    }
  }, PLAYWRIGHT_TIMEOUT);

  afterAll(async () => {
    if (fixture) {
      await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it.skipIf(PLAYWRIGHT_GATE)(
    'refuses title-only binding, cross-spec titles, and AC-1/AC-10 confusion',
    async () => {
      const specSha = 'a'.repeat(64);
      const commitSha = 'b'.repeat(40);
      const request = (
        tests: unknown[],
        overrides: Partial<Stage1RunnerRequest> = {},
      ): Stage1RunnerRequest => ({
        repoRoot: '/repo',
        runId: 'run-01J-t09',
        round: 1,
        acIds: ['AC-1', 'AC-2'],
        acModes: { 'AC-1': 'ui', 'AC-2': 'logic' },
        specPath: SPEC_PATH,
        specSha,
        commitSha,
        config: createDefaultConfig({}),
        ...overrides,
      });
      const bound = (tests: unknown[]): Stage1AcBindingSummary[] =>
        mapBoundUiCases(
          parsePlaywrightReportDocument(
            {
              schemaVersion: 2,
              runId: 'run-01J-t09',
              round: 1,
              commitSha,
              specPath: SPEC_PATH,
              specSha256: specSha,
              mode: 'ui',
              startedAt: new Date().toISOString(),
              generatedAt: new Date().toISOString(),
              tests,
            },
            SPEC_PATH,
          ),
          request(tests),
          Date.parse(new Date().toISOString()) - 10_000,
        ).bindings;

      expect(
        bound([
          {
            title: 'AC-1 summary shows count',
            fullTitle: 'AC-1 summary shows count',
            status: 'failed',
            durationMs: 5,
            acIds: ['AC-1'],
            images: [],
            axe: [],
          },
        ]),
      ).toEqual([
        { acId: 'AC-1', status: 'unverified', reasonCodes: ['TITLE_ONLY_AC', 'NO_BOUND_TEST'] },
        { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
      ]);

      expect(
        bound([
          {
            title: 'AC-1 summary shows count',
            fullTitle: 'AC-1 summary shows count',
            status: 'passed',
            durationMs: 5,
            acIds: [],
            images: [],
            axe: [],
            testId: 'e2e-1',
            file: 'tests/e2e/ac1.spec.ts',
            location: { line: 3 },
            projectName: 'desktop',
            explicitAcIds: ['AC-10'],
            specPath: SPEC_PATH,
            specSha256: specSha,
            mode: 'ui',
            viewport: '1440x900',
            viewportSource: 'project_config',
            state: 'loaded',
          },
        ]),
      ).toEqual([
        { acId: 'AC-1', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
        { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
      ]);

      expect(
        bound([
          {
            title: 'AC-1 summary shows count',
            fullTitle: 'AC-1 summary shows count',
            status: 'passed',
            durationMs: 5,
            acIds: [],
            images: [],
            axe: [],
            testId: 'e2e-1',
            file: 'tests/e2e/ac1.spec.ts',
            location: { line: 3 },
            projectName: 'desktop',
            explicitAcIds: ['AC-1'],
            specPath: 'docs/specs/other.md',
            specSha256: specSha,
            mode: 'ui',
            viewport: '1440x900',
            viewportSource: 'project_config',
            state: 'loaded',
          },
        ]),
      ).toEqual([
        { acId: 'AC-1', status: 'unverified', reasonCodes: ['SPEC_MISMATCH', 'NO_BOUND_TEST'] },
        { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
      ]);

      expect(
        bound([
          {
            title: 'AC-1 summary shows count',
            fullTitle: 'AC-1 summary shows count',
            status: 'passed',
            durationMs: 5,
            acIds: [],
            images: [],
            axe: [],
            testId: 'e2e-2',
            file: 'tests/e2e/ac1.spec.ts',
            location: { line: 3 },
            projectName: 'desktop',
            explicitAcIds: ['AC-1'],
            specPath: SPEC_PATH,
            specSha256: specSha,
            mode: 'ui',
            viewport: '1440x900',
            viewportSource: 'project_config',
            state: 'loaded',
            failures: [{ message: 'AssertionError' }],
          },
          {
            title: 'AC-1 summary shows count',
            fullTitle: 'AC-1 summary shows count',
            status: 'passed',
            durationMs: 5,
            acIds: [],
            images: [],
            axe: [],
            testId: 'e2e-2',
            file: 'tests/e2e/ac1.spec.ts',
            location: { line: 3 },
            projectName: 'desktop',
            explicitAcIds: ['AC-1'],
            specPath: SPEC_PATH,
            specSha256: specSha,
            mode: 'ui',
            viewport: '1440x900',
            viewportSource: 'project_config',
            state: 'loaded',
            failures: [{ message: 'Different failure' }],
          },
        ]),
      ).toEqual([
        { acId: 'AC-1', status: 'unverified', reasonCodes: ['DUPLICATE_CASE'] },
        { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
      ]);
    },
    PLAYWRIGHT_TIMEOUT,
  );

  it.skipIf(PLAYWRIGHT_GATE)(
    'runs a controlled offline UI fixture without a browser or a network install',
    async () => {
      const fixture = loadControlledRunnerFixture();
      const request: Stage1RunnerRequest = {
        repoRoot: fixture.root,
        runId: 'run-01J-t09',
        round: 1,
        acIds: ['AC-1'],
        acModes: { 'AC-1': 'ui' },
        specPath: 'docs/specs/order-export.md',
        specSha: fixture.specSha,
        commitSha: 'b'.repeat(40),
        config: fixture.config,
        frozenConfig: fixture.config,
        reportPath: fixture.reportPath,
        commandRunner: {
          async run() {
            return { command: '', args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 0 };
          },
          async runShell() {
            return { command: '', args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 0 };
          },
        },
      };
      const result = await runUiSuite(request);
      expect(result.reportPath).toBe(fixture.reportPath);
      expect(result.cases).toEqual([]);
      expect(result.commands).toEqual(['node -e "process.exit(0)"']);
    },
    PLAYWRIGHT_TIMEOUT,
  );

  it.runIf(PLAYWRIGHT_GATE)(
    'runs a real Playwright red, binds viewport/state/assertion, and turns green after the implementation',
    async () => {
      const f = fixture;
      if (f === undefined) throw new Error('real Playwright fixture was not created');
      const ctx = {
        repoRoot: f.root,
        config: f.config,
        frozenConfig: f.frozenConfig,
        baseSha: f.baseSha,
      };
      const prepared = await applyPrepareTests(await loadRun(f), { acIds: ['AC-1'] }, ctx);
      expect(prepared.phase).toBe('stage1');
      await writeFileAt(f.root, UI_TEST, UI_TEST_CONTENT.replace('${SPEC_SHA_PLACEHOLDER}', f.specSha));

      const recorded = await applyRecordRed(
        prepared.state,
        {
          cases: [
            {
              acId: 'AC-1',
              testFile: UI_TEST,
              caseName: 'AC-1 summary bar',
              expectedFailure: 'the summary bar must show the visible row count',
            },
          ],
        },
        ctx,
      );
      expect(recorded.phase, JSON.stringify(recorded.facts)).toBe('stage2');
      const redReport = JSON.parse(await readFile(f.reportPath, 'utf8')) as {
        schemaVersion?: number;
        runId?: string;
        round?: number;
        commitSha?: string;
        specPath?: string;
        specSha256?: string;
        mode?: string;
        tests?: Array<Record<string, unknown>>;
      };
      expect(redReport).toMatchObject({
        schemaVersion: 2,
        runId: f.runId,
        round: 1,
        commitSha: f.baseSha,
        specPath: SPEC_PATH,
        specSha256: f.specSha,
        mode: 'ui',
      });
      const redTest = redReport.tests?.[0];
      expect(redTest).toMatchObject({
        status: 'failed',
        file: UI_TEST,
        projectName: 'desktop',
        viewport: '1440x900',
        viewportSource: 'project_config',
        state: 'loaded',
        explicitAcIds: ['AC-1'],
        specPath: SPEC_PATH,
        specSha256: f.specSha,
        mode: 'ui',
      });
      const redFailures = redTest?.failures as Array<{ message?: string; location?: { file?: string } }>;
      expect(redFailures[0]?.location?.file).toBe(UI_TEST);
      expect(redFailures[0]?.message).toContain('Expected: "3"');
      expect(redFailures[0]?.message).toContain('Received: "0"');
      expect(redFailures[0]?.message).toContain('locator resolved to <p id="count">0</p>');
      const record = recorded.state.receiptRefs
        .map((ref) => ref as Record<string, unknown>)
        .find((ref) => ref.kind === 'stage1_slice');
      const binding = ((record?.bindings as Array<Record<string, unknown>>) ?? [])[0];
      expect(binding).toMatchObject({
        acId: 'AC-1',
        mode: 'ui',
        testFile: UI_TEST,
        projectName: 'desktop',
        viewport: '1440x900',
        state: 'loaded',
        commandExitCode: 1,
        green: false,
        testContentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        productionTreeDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(binding?.assertion).toMatchObject({ file: UI_TEST });
      expect((binding?.assertion as { line: number }).line).toBeGreaterThan(0);

      await writeFileAt(f.root, 'src/summary.ts', FIXED_SUMMARY);
      const implemented = await applyImplementSlice(recorded.state, {}, ctx);
      expect(implemented.phase, JSON.stringify(implemented.facts)).toBe('stage2');
      expect(implemented.nextAction).toBe('run_gates');
      expect(implemented.facts.status).toBe('slice_implemented');
      const greenRecord = implemented.state.receiptRefs
        .map((ref) => ref as Record<string, unknown>)
        .find((ref) => ref.kind === 'stage1_slice');
      const greenBinding = ((greenRecord?.bindings as Array<Record<string, unknown>>) ?? [])[0];
      expect(greenBinding).toMatchObject({ green: true, greenCommandExitCode: 0 });
    },
    PLAYWRIGHT_TIMEOUT,
  );

  it.runIf(PLAYWRIGHT_GATE)(
    'rejects a stale report artifact, a report bound to another spec, and a legacy report',
    async () => {
      const f = fixture;
      if (f === undefined) throw new Error('real Playwright fixture was not created');
      const noOpConfig: DeliverConfig = {
        ...f.frozenConfig,
        commands: { ...f.frozenConfig.commands, e2e: 'node -e "process.exit(0)"' },
      };
      const first = await runUiSuite(runnerRequest(f));
      expect(first.reportPath).toBe(f.reportPath);
      expect(first.cases[0]?.acId).toBe('AC-1');
      expect(first.cases[0]?.viewport).toBe('1440x900');
      expect(first.cases[0]?.state).toBe('loaded');

      const original = JSON.parse(await readFile(f.reportPath, 'utf8')) as Record<string, unknown>;

      const stale = { ...original, finishedAt: '2020-01-01T00:00:00.000Z', generatedAt: '2020-01-01T00:00:00.000Z' };
      await writeFile(f.reportPath, JSON.stringify(stale), 'utf8');
      await expect(runUiSuite(runnerRequest(f, { frozenConfig: noOpConfig }))).rejects.toMatchObject({
        reasonCode: 'PRECONDITION_FAILED',
        details: { status: 'REPORT_STALE' },
      });

      const wrongSpec = { ...original, specSha256: 'c'.repeat(64) };
      await writeFile(f.reportPath, JSON.stringify(wrongSpec), 'utf8');
      await expect(runUiSuite(runnerRequest(f, { frozenConfig: noOpConfig }))).rejects.toMatchObject({
        reasonCode: 'PRECONDITION_FAILED',
        details: { status: 'REPORT_SPEC_MISMATCH' },
      });

      const legacy = { ...original };
      delete legacy.schemaVersion;
      await writeFile(f.reportPath, JSON.stringify(legacy), 'utf8');
      await expect(runUiSuite(runnerRequest(f, { frozenConfig: noOpConfig }))).rejects.toMatchObject({
        reasonCode: 'PRECONDITION_FAILED',
        details: { status: 'REPORT_NOT_V2' },
      });

      const otherRound = { ...original, round: 99 };
      await writeFile(f.reportPath, JSON.stringify(otherRound), 'utf8');
      await expect(runUiSuite(runnerRequest(f, { frozenConfig: noOpConfig }))).rejects.toMatchObject({
        reasonCode: 'PRECONDITION_FAILED',
        details: { status: 'REPORT_ROUND_MISMATCH' },
      });
    },
    PLAYWRIGHT_TIMEOUT,
  );

  it.skipIf(PLAYWRIGHT_GATE)(
    'validates AC-1 binding from a controlled offline v2 report',
    async () => {
      const specSha = 'a'.repeat(64);
      const commitSha = 'b'.repeat(40);
      const request: Stage1RunnerRequest = {
        repoRoot: '/repo',
        runId: 'run-01J-t09',
        round: 1,
        acIds: ['AC-1'],
        acModes: { 'AC-1': 'ui' },
        specPath: 'docs/specs/order-export.md',
        specSha,
        commitSha,
        baseSha: commitSha,
        config: createDefaultConfig({}),
      };
      const testPayload = {
        title: 'AC-1 binding offline test',
        fullTitle: 'AC-1 binding offline test',
        acIds: [],
        status: 'passed',
        durationMs: 150,
        state: 'loaded',
        route: '/',
        viewport: '1440x900',
        explicitAcIds: ['AC-1'],
        specPath: 'docs/specs/order-export.md',
        specSha256: specSha,
        mode: 'ui',
        testId: 'ac1-offline-test',
        file: 'tests/e2e/ac1.spec.ts',
        location: { line: 1 },
        projectName: 'desktop',
        viewportSource: 'project_config',
      };
      const report = parsePlaywrightReportDocument(
        {
          schemaVersion: 2,
          runId: 'run-01J-t09',
          round: 1,
          commitSha,
          baseSha: commitSha,
          specPath: 'docs/specs/order-export.md',
          specSha256: specSha,
          mode: 'ui',
          startedAt: new Date().toISOString(),
          generatedAt: new Date().toISOString(),
          tests: [testPayload],
        },
        'docs/specs/order-export.md',
      );
      const result = mapBoundUiCases(report, request, Date.parse(new Date().toISOString()) - 10_000);
      expect(result.bindings).toContainEqual(
        expect.objectContaining({ acId: 'AC-1', status: 'bound' }),
      );
      expect(result.cases).toHaveLength(1);
      const [case0] = result.cases;
      if (!case0) throw new Error('missing bound case');
      expect(case0.acId).toBe('AC-1');
      expect(case0.mode).toBe('ui');
      expect(case0.testId).toBe('ac1-offline-test');
      expect(case0.status).toBe('passed');
    },
    PLAYWRIGHT_TIMEOUT,
  );
});
