import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import { verifyStrictEvidenceRound } from '../../src/ui/evidence.js';
import { finalizeUiRun } from '../../src/ui/finalize.js';
import { assertNoHandoffParamsInPacket, buildSealedHandoffTarget } from '../../src/ui/handoff.js';
import { readSealedUiPacket, verifyUiPacketAttachments } from '../../src/ui/packet.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import { createUiRunState, loadUiRunState } from '../../src/ui/store.js';
import {
  cleanupTempDirs,
  copyFixturePng,
  createTempDir,
  realGit,
  realRunner,
} from '../evidence/evidence-test-helpers.js';

const execFileAsync = promisify(execFile);

const SCOPE = 's-0123456789abcdef';
const RUN_ID = 'run-01J-t13-round';
const SPEC_PATH = 'docs/specs/order-export.md';
const EVIDENCE_DIR = '.copilot-deliver/evidence';
const STATE_DIR = '.copilot-deliver/state';

afterEach(async () => {
  await cleanupTempDirs();
});

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function writeFileAt(root: string, rel: string, content: string): Promise<void> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

const SPEC_CONTENT = [
  '# Order Export',
  '',
  '## Contract',
  '',
  'Deterministic visible-row export.',
  '',
  '## Acceptance Criteria',
  '',
  '- **AC-1** [logic] [sources: src/export.ts]: Summary bar shows visible row count and total amount.',
  '- **AC-2**: Export control downloads rows.csv in visible row order.',
  '',
  '## Out of Scope',
  '',
  '- Server-side export scheduling.',
  '',
].join('\n');

const UNIT_REPORT = JSON.stringify({
  testResults: [
    {
      name: 'tests/export.test.ts',
      assertionResults: [{ fullName: 'summary renders count AC-1', status: 'passed' }],
    },
  ],
});

const COVERAGE_REPORT = JSON.stringify({
  total: {
    lines: { total: 10, covered: 10, pct: 100 },
    branches: { total: 4, covered: 4, pct: 100 },
  },
  'src/export.ts': {
    lines: { total: 10, covered: 10, pct: 100 },
    branches: { total: 4, covered: 4, pct: 100 },
  },
});

/**
 * The trusted evidence command of the fixture project: it writes this round's v2 report and
 * binds it to the round through the execution context environment variable.
 */
const REPORT_PRODUCER = [
  "import { mkdirSync, writeFileSync } from 'node:fs';",
  'const ctx = JSON.parse(process.env.COPILOT_DELIVER_UI_EXECUTION_JSON ?? \'{}\');',
  'const now = new Date().toISOString();',
  'const entry = (projectName, viewport, shot, axeFile, line) => ({',
  "  title: 'AC-2 summary bar ' + projectName,",
  "  fullTitle: 'Order Export > AC-2 summary bar ' + projectName,",
  "  status: 'passed',",
  '  durationMs: 20,',
  "  acIds: ['AC-2'],",
  "  images: [{ path: shot, name: projectName + '-shot', contentType: 'image/png' }],",
  "  axe: [{ path: axeFile, name: projectName + '-axe', contentType: 'application/json' }],",
  "  state: 'loaded',",
  "  testId: 'case-ac2-' + projectName,",
  "  file: 'tests/e2e/order-export.spec.ts',",
  '  location: { line, column: 3 },',
  '  projectName,',
  "  mode: 'ui',",
  '  viewport,',
  "  viewportSource: 'project_config',",
  '  annotations: [',
  "    { type: 'ac', description: 'AC-2' },",
  "    { type: 'spec', description: ctx.specPath },",
  "    { type: 'spec-sha256', description: ctx.specSha256 },",
  "    { type: 'state', description: 'loaded' },",
  '  ],',
  '  failures: [],',
  '  startedAt: now,',
  '});',
  'const report = {',
  '  version: 1,',
  '  schemaVersion: 2,',
  '  generatedAt: now,',
  '  startedAt: now,',
  '  finishedAt: now,',
  '  runId: ctx.runId,',
  '  round: ctx.round,',
  '  commitSha: ctx.commitSha,',
  '  baseSha: ctx.baseSha,',
  '  treeSha: ctx.treeSha,',
  '  specPath: ctx.specPath,',
  '  specSha256: ctx.specSha256,',
  '  configSha256: ctx.configSha256,',
  '  tests: [',
  "    entry('desktop', '1440x900', 'shots/ac2-desktop.png', 'axe/case-ac2-desktop.json', 12),",
  "    entry('mobile', '390x844', 'shots/ac2-mobile.png', 'axe/case-ac2-mobile.json', 24),",
  '  ],',
  '};',
  "mkdirSync('reports', { recursive: true });",
  "writeFileSync('reports/playwright-report.json', JSON.stringify(report, null, 2) + '\\n');",
].join('\n');



interface RoundFixture {
  dir: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  specSha256: string;
  configSha256: string;
}

function frozenConfig(reportCommand: string): string {
  return JSON.stringify({
    version: 1,
    mode: 'enforce',
    commands: {
      test: "node -e \"console.log('Tests  1 passed (1)')\"",
      e2e: reportCommand,
    },
    evidence: {
      outputDir: EVIDENCE_DIR,
      viewports: ['1440x900', '390x844'],
      requireAxe: true,
      playwrightReportPath: 'reports/playwright-report.json',
      unit: {
        runner: 'vitest',
        reportFormat: 'jest-json',
        coverageFormat: 'istanbul-json-summary',
        reportPath: 'reports/unit-results.json',
        coverageReportPath: 'reports/coverage-summary.json',
        coverageThresholds: { lines: 80, branches: 75 },
      },
    },
  }, null, 2);
}

async function createProject(options?: { reportCommand?: string }): Promise<RoundFixture> {
  const dir = await createTempDir('copilot-deliver-t13-round-');
  await realRunner.run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\n');
  await writeFileAt(
    dir,
    '.copilot-deliver.json',
    frozenConfig(options?.reportCommand ?? 'node scripts/produce-report.mjs'),
  );
  await writeFileAt(dir, SPEC_PATH, SPEC_CONTENT);
  await writeFileAt(dir, 'src/export.ts', 'export const ok = true;\n');
  await writeFileAt(dir, 'reports/unit-results.json', UNIT_REPORT);
  await writeFileAt(dir, 'reports/coverage-summary.json', COVERAGE_REPORT);
  await writeFileAt(dir, 'scripts/produce-report.mjs', REPORT_PRODUCER);
  await realGit.addAllAndCommit(dir, 'strict evidence baseline');
  const baseSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();

  await realRunner.run('git', ['checkout', '-q', '-b', 'deliver/order-export'], { cwd: dir });
  await writeFileAt(dir, 'src/feature.ts', 'export const feature = 1;\n');
  await realGit.addAllAndCommit(dir, 'delivery commit');
  const commitSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
  const treeSha = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();

  await copyFixturePng(path.join(dir, 'shots', 'ac2-desktop.png'));
  await copyFixturePng(path.join(dir, 'shots', 'ac2-mobile.png'));
  await writeFileAt(dir, 'axe/case-ac2-desktop.json', '{"violations":[]}');
  await writeFileAt(dir, 'axe/case-ac2-mobile.json', '{"violations":[]}');

  return {
    dir,
    baseSha,
    commitSha,
    treeSha,
    specSha256: sha256(SPEC_CONTENT),
    configSha256: sha256(frozenConfig(options?.reportCommand ?? 'node scripts/produce-report.mjs')),
  };
}

async function createRun(fixture: RoundFixture): Promise<void> {
  await createUiRunState({
    repoRoot: fixture.dir,
    stateDir: STATE_DIR,
    scope: SCOPE,
    seed: {
      runId: RUN_ID,
      slug: 'order-export',
      input: SPEC_PATH,
      origin: 'legacy_explicit',
      specDigest: { path: SPEC_PATH, sha256: fixture.specSha256, action: 'adopt' },
      specPath: SPEC_PATH,
      phase: 'stage3',
      baseSha: fixture.baseSha,
      startHead: fixture.commitSha,
      expectedHead: fixture.commitSha,
      tree: fixture.treeSha,
      branch: 'deliver/order-export',
      now: '2027-01-01T00:00:00.000Z',
    },
  });
}

function roundDir(dir: string, round: number): string {
  return path.join(dir, EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, 'round-' + round);
}

function staleReport(runId: string, specSha256: string): string {
  return JSON.stringify({
    version: 1,
    schemaVersion: 2,
    startedAt: '2020-01-01T00:00:00.000Z',
    generatedAt: '2020-01-01T00:00:00.000Z',
    runId,
    round: 0,
    commitSha: 'b'.repeat(40),
    specPath: SPEC_PATH,
    specSha256,
    tests: [],
  });
}

function staleManifest(commitSha: string, specSha256: string): string {
  return JSON.stringify({
    schemaVersion: 2,
    specPath: SPEC_PATH,
    specSha256,
    runId: RUN_ID,
    round: 1,
    commitSha,
    roundStartedAt: '2020-01-01T00:00:00.000Z',
    generatedAt: '2020-01-01T00:00:00.000Z',
    viewports: ['1440x900', '390x844'],
    requireAxe: true,
    rawReport: { path: 'playwright-raw.json', sha256: 'c'.repeat(64), format: 'copilot-reporter', schemaVersion: 2 },
    binding: { owned: true, degraded: false, reasonCodes: [] },
    entries: [],
    summary: { total: 0, verified: 0, failed: 0, unverified: 0 },
  });
}

describe('T13 production evidence round', { timeout: 120_000 }, () => {
  it('runs the trusted command on the clean H, archives this round and seals the packet', async () => {
    const fixture = await createProject();
    await createRun(fixture);

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.resultKind).toBe('pending_verifier');
    expect(outcome.envelope.result.success).toBe(false);
    expect(outcome.envelope.nextAction).toBe('prepare_handoff');

    // The report was produced by the trusted command and is bound to this round.
    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.runId).toBe(RUN_ID);
    expect(report.round).toBe(1);
    expect(report.commitSha).toBe(fixture.commitSha);
    expect(report.specSha256).toBe(fixture.specSha256);

    // The strict manifest of this round seals the real H.
    const manifest = JSON.parse(
      await readFile(path.join(roundDir(fixture.dir, 1), 'evidence.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest.commitSha).toBe(fixture.commitSha);
    expect(manifest.round).toBe(1);

    // The packet is sealed with an external digest and carries no handoff parameters.
    const packetPath = path.join(roundDir(fixture.dir, 1), 'packet.json');
    const packetText = await readFile(packetPath, 'utf8');
    expect(outcome.packet?.sha256).toBe(sha256(packetText));
    expect(packetText).not.toContain(outcome.packet?.sha256 ?? '');
    expect(() => assertNoHandoffParamsInPacket(packetText)).not.toThrow();
    const reportText = await readFile(path.join(roundDir(fixture.dir, 1), 'report.md'), 'utf8');
    expect(reportText).toContain(outcome.packet?.sha256 ?? '');

    // T12 keeps the persisted review at unknown/missing while P2 is BLOCKED.
    const state = await loadUiRunState({
      repoRoot: fixture.dir,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('pending_verifier');
    expect(state?.review).toEqual({
      deterministic: 'pass',
      reviewOpinion: 'missing',
      modelIdentity: 'unknown',
      context: 'unknown',
      readOnly: 'unknown',
      receipt: 'missing',
      overall: 'pending',
    });

    // T14 accepts the sealed target without any handoff parameter inside the packet.
    const target = outcome.target;
    expect(target).toBeDefined();
    const sealed = buildSealedHandoffTarget({
      ...(target as { runId: string; scope: string; round: number; commitSha: string; packet: { path: string; sha256: string } }),
      worktreeKey: 'w-0123456789abcdef',
      implementerModels: ['other-model'],
    });
    expect(sealed.packet.sha256).toBe(outcome.packet?.sha256);
  });

  it('never reuses an expired manifest or an old report', async () => {
    const fixture = await createProject();
    await createRun(fixture);
    await writeFileAt(
      fixture.dir,
      'reports/playwright-report.json',
      staleReport(RUN_ID, fixture.specSha256),
    );
    await writeFileAt(
      fixture.dir,
      path.join(EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, 'round-1', 'evidence.json'),
      staleManifest('b'.repeat(40), fixture.specSha256),
    );

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('pending_verifier');

    // The expired manifest was archived by the isolation and replaced by this round's one.
    const manifest = JSON.parse(
      await readFile(path.join(roundDir(fixture.dir, 1), 'evidence.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest.commitSha).toBe(fixture.commitSha);
    const archiveRoot = path.join(fixture.dir, EVIDENCE_DIR, 'archive');
    const archived = await readdir(archiveRoot);
    expect(archived.length).toBeGreaterThan(0);
    const archivedManifest = JSON.parse(
      await readFile(
        path.join(archiveRoot, archived[0] as string, 'round', 'evidence.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(archivedManifest.commitSha).toBe('b'.repeat(40));

    // The old report was replaced by the report of this round.
    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.commitSha).toBe(fixture.commitSha);
    expect(report.round).toBe(1);
  });

  it('refuses a report that the trusted command did not refresh', async () => {
    const fixture = await createProject({ reportCommand: 'node -e "process.exit(0)"' });
    await createRun(fixture);
    await writeFileAt(
      fixture.dir,
      'reports/playwright-report.json',
      staleReport(RUN_ID, fixture.specSha256),
    );

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('repair');
    expect(outcome.packet).toBeUndefined();
    expect(
      outcome.findings.some((finding) => finding.rule === 'evidence-report-stale'),
    ).toBe(true);
    await expect(
      readFile(path.join(roundDir(fixture.dir, 1), 'packet.json'), 'utf8'),
    ).rejects.toThrow();
  });

  it('produces its own report when the old one was deleted', async () => {
    const fixture = await createProject();
    await createRun(fixture);
    await rm(path.join(fixture.dir, 'reports', 'playwright-report.json'), { force: true });

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('pending_verifier');
    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.commitSha).toBe(fixture.commitSha);
  });

  it('refuses a report that carries an expired commit SHA', async () => {
    const fixture = await createProject({
      reportCommand:
        "node -e \"require('fs').copyFileSync('reports/expired-report.json','reports/playwright-report.json')\"",
    });
    await createRun(fixture);
    // A fresh file that still carries the SHA of an expired commit.
    await writeFileAt(
      fixture.dir,
      'reports/expired-report.json',
      JSON.stringify({
        version: 1,
        schemaVersion: 2,
        startedAt: new Date().toISOString(),
        generatedAt: new Date().toISOString(),
        runId: RUN_ID,
        round: 1,
        commitSha: 'b'.repeat(40),
        specPath: SPEC_PATH,
        specSha256: fixture.specSha256,
        tests: [],
      }),
    );

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('repair');
    expect(outcome.packet).toBeUndefined();
    expect(
      outcome.findings.some(
        (finding) =>
          finding.rule === 'evidence-archive-failed' ||
          finding.rule === 'evidence-integrity' ||
          finding.rule === 'ac-unverified',
      ),
    ).toBe(true);
    await expect(
      readFile(path.join(roundDir(fixture.dir, 1), 'packet.json'), 'utf8'),
    ).rejects.toThrow();
  });
});

const PLAYWRIGHT_GATE = process.env.COPILOT_DELIVER_E2E === '1';
const PLAYWRIGHT_TIMEOUT = PLAYWRIGHT_GATE ? 240_000 : undefined;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PW_REPORTER = path.join(REPO_ROOT, 'src', 'evidence', 'playwright-reporter.ts');

const PW_SPEC_CONTENT =
  '# Order Export\n\n## Contract\n\nThe summary bar shows the visible row count.\n\n## Acceptance Criteria\n\n- AC-1: Summary bar shows the visible row count. [ui]\n\n## Out of Scope\n\n- Server-side aggregation.\n';

const PW_SUMMARY_BROKEN =
  "export function renderSummary(count: number): string {\n  return '<p id=\"count\">0</p>';\n}\n";

const PW_SUMMARY_FIXED =
  "export function renderSummary(count: number): string {\n  return '<p id=\"count\">' + String(count) + '</p>';\n}\n";

const PW_PLAYWRIGHT_CONFIG =
  `import { defineConfig } from '@playwright/test';\n\nexport default defineConfig({\n  reporter: [[${JSON.stringify(PW_REPORTER)}]],\n  projects: [\n    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },\n    { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },\n  ],\n});\n`;

const PW_TEST_CONTENT = [
  "import { expect, test } from '@playwright/test';",
  "import { mkdir, writeFile } from 'node:fs/promises';",
  "import path from 'node:path';",
  "import { createRequire } from 'node:module';",
  "import { renderSummary } from '../../src/summary.ts';",
  '',
  'const require = createRequire(import.meta.url);',
  "const AXE_SOURCE = require.resolve('axe-core/axe.min.js');",
  '',
  "test('AC-1 summary bar', {",
  '  annotation: [',
  "    { type: 'ac', description: 'AC-1' },",
  "    { type: 'spec', description: 'docs/specs/order-export.md' },",
  "    { type: 'spec-sha256', description: '__SPEC_SHA__' },",
  "    { type: 'state', description: 'loaded' },",
  '  ],',
  '}, async ({ page }, testInfo) => {',
  '  const project = testInfo.project.name;',
  "  const html = '<html lang=\"en\"><head><title>Order Export</title></head><body><main><h1>Order Export</h1>' + renderSummary(3) + '</main></body></html>';",
  '  await page.setContent(html);',
  "  await expect(page.locator('#count')).toHaveText('3');",
  "  const dir = path.join(process.cwd(), 'artifacts');",
  '  await mkdir(dir, { recursive: true });',
  '  const shotPath = path.join(dir, `ac1-${project}.png`);',
  '  await page.screenshot({ path: shotPath, fullPage: true });',
  "  await testInfo.attach(`screenshot-${project}`, { path: shotPath, contentType: 'image/png' });",
  '  await page.addScriptTag({ path: AXE_SOURCE });',
  '  const axeResults = await page.evaluate(async () => {',
  "    const axe = (globalThis as { axe?: { run: () => Promise<unknown> } }).axe;",
  "    if (axe === undefined) throw new Error('axe-core is not loaded');",
  '    return axe.run();',
  '  });',
  '  const axePath = path.join(dir, `axe-${project}.json`);',
  "  await writeFile(axePath, JSON.stringify(axeResults, null, 2), 'utf8');",
  "  await testInfo.attach(`axe-${project}`, { path: axePath, contentType: 'application/json' });",
  '});',
  '',
].join('\n');

function pwFrozenConfig(): string {
  return JSON.stringify({
    version: 1,
    mode: 'enforce',
    commands: {
      test: "node -e \"console.log('Tests  1 passed (1)')\"",
      e2e: 'node node_modules/playwright/cli.js test',
    },
    evidence: {
      outputDir: EVIDENCE_DIR,
      viewports: ['1440x900', '390x844'],
      requireAxe: true,
    },
  }, null, 2);
}

interface PlaywrightFixture extends RoundFixture {
  worktreeKey: string;
}

async function createPlaywrightProject(): Promise<PlaywrightFixture> {
  const dir = await createTempDir('copilot-deliver-t13-pw-');
  await realRunner.run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\nartifacts/\ntest-results/\nplaywright-report/\n');
  await writeFileAt(
    dir,
    'package.json',
    JSON.stringify({ name: 't13-playwright-fixture', private: true, type: 'module',
      devDependencies: { '@playwright/test': '1.66.1', 'axe-core': '4.14.0' } }),
  );
  await writeFileAt(dir, 'playwright.config.ts', PW_PLAYWRIGHT_CONFIG);
  await writeFileAt(dir, '.copilot-deliver.json', pwFrozenConfig());
  await writeFileAt(dir, SPEC_PATH, PW_SPEC_CONTENT);
  const specSha256 = sha256(PW_SPEC_CONTENT);
  await writeFileAt(
    dir,
    'tests/e2e/order-export.spec.ts',
    PW_TEST_CONTENT.replaceAll('__SPEC_SHA__', specSha256),
  );
  await writeFileAt(dir, 'src/summary.ts', PW_SUMMARY_BROKEN);
  const registry = {
    path: SPEC_PATH,
    sha256: specSha256,
    approvedBy: 'maintainers',
    approvedAt: '2027-01-15',
    source: 'governance-pr-123',
  };
  await writeFileAt(
    dir,
    '.github/copilot-deliver/trusted-specs.json',
    JSON.stringify({ version: 1, specs: [registry] }),
  );
  await realGit.addAllAndCommit(dir, 'strict evidence baseline');
  const baseSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
  await realRunner.run('git', ['update-ref', 'refs/remotes/origin/main', baseSha], { cwd: dir });
  const worktreeKey = (await resolveWorktreeScope({ cwd: dir })).worktreeKey;

  await realRunner.run('git', ['checkout', '-q', '-b', 'deliver/order-export'], { cwd: dir });
  await writeFileAt(dir, 'src/summary.ts', PW_SUMMARY_FIXED);
  await realGit.addAllAndCommit(dir, 'delivery surface');
  const commitSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
  const treeSha = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();
  await execFileAsync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-package-lock'],
    { cwd: dir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return { dir, worktreeKey, baseSha, commitSha, treeSha, specSha256,
    configSha256: sha256(pwFrozenConfig()) };
}

describe('T13 default finalize with a real Playwright v2 report', () => {
  it.skipIf(!PLAYWRIGHT_GATE)(
    'preserves original report bytes (currently fails; awaiting T08 native test-results support)',
    async () => {
      const fixture = await createPlaywrightProject();
      await createRun(fixture);
      await writeFileAt(
        fixture.dir,
        path.join(EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, 'round-1', 'evidence.json'),
        staleManifest('b'.repeat(40), fixture.specSha256),
      );
      await writeFileAt(
        fixture.dir,
        path.join(EVIDENCE_DIR, 'playwright-raw.json'),
        staleReport(RUN_ID, fixture.specSha256),
      );

      const outcome = await finalizeUiRun({
        repoRoot: fixture.dir,
        runId: RUN_ID,
        scope: SCOPE,
        stateDir: STATE_DIR,
        commitSha: fixture.commitSha,
        round: 1,
        worktreeKey: fixture.worktreeKey,
      });

      expect(outcome.phase, JSON.stringify(outcome.findings)).toBe('pending_verifier');
      const sealedDir = roundDir(fixture.dir, 1);
      const manifestPath = path.join(sealedDir, 'evidence.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        rawReport: { sha256: string };
      };

      // Original report buffer should be byte-for-byte identical to sealed report.
      // The trusted command's report buffer is the canonical source of truth.
      const reportPath = path.join(fixture.dir, EVIDENCE_DIR, 'playwright-raw.json');
      const originalBytes = await readFile(reportPath);
      const sealedPath = path.join(sealedDir, 'playwright-raw.json');
      const sealedBytes = await readFile(sealedPath);
      expect(sealedBytes).toEqual(originalBytes);
      expect(manifest.rawReport.sha256).toBe(sha256(originalBytes));
    },
    PLAYWRIGHT_TIMEOUT,
  );

  it.skipIf(!PLAYWRIGHT_GATE)(
    'runs the real v2 reporter on final H, archives stale artifacts and seals packet',
    async () => {
      const fixture = await createPlaywrightProject();
      await createRun(fixture);
      await writeFileAt(
        fixture.dir,
        path.join(EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, 'round-1', 'evidence.json'),
        staleManifest('b'.repeat(40), fixture.specSha256),
      );
      await writeFileAt(
        fixture.dir,
        path.join(EVIDENCE_DIR, 'playwright-raw.json'),
        staleReport(RUN_ID, fixture.specSha256),
      );

      const outcome = await finalizeUiRun({
        repoRoot: fixture.dir,
        runId: RUN_ID,
        scope: SCOPE,
        stateDir: STATE_DIR,
        commitSha: fixture.commitSha,
        round: 1,
        worktreeKey: fixture.worktreeKey,
      });

      expect(outcome.phase, JSON.stringify(outcome.findings)).toBe('pending_verifier');
      expect(outcome.packet?.sha256).toBeTruthy();
      const sealedDir = roundDir(fixture.dir, 1);
      const manifestPath = path.join(sealedDir, 'evidence.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        commitSha: string;
        runId: string;
        round: number;
        summary: { verified: number; unverified: number; failed: number };
        entries: Array<{
          id: string;
          status: string;
          viewports: string[];
          axeVerified: boolean;
          screenshots: Array<{ state: string }>;
        }>;
      };
      expect(manifest.commitSha).toBe(fixture.commitSha);
      expect(manifest.runId).toBe(RUN_ID);
      expect(manifest.round).toBe(1);
      expect(manifest.summary).toEqual({ total: 1, verified: 1, failed: 0, unverified: 0 });
      expect(manifest.entries[0]).toMatchObject({
        id: 'AC-1',
        status: 'verified',
        axeVerified: true,
      });
      expect([...(manifest.entries[0]?.viewports ?? [])].sort()).toEqual(['1440x900', '390x844']);
      expect(manifest.entries[0]?.screenshots).toHaveLength(2);
      expect(manifest.entries[0]?.screenshots.every((shot) => shot.state === 'loaded')).toBe(true);

      // The v2 report was produced by the trusted command bound to H and spec digest.
      const reportPath = path.join(fixture.dir, EVIDENCE_DIR, 'playwright-raw.json');
      const report = JSON.parse(await readFile(reportPath, 'utf8')) as Record<string, unknown>;
      expect(report.schemaVersion).toBe(2);
      expect(report.runId).toBe(RUN_ID);
      expect(report.round).toBe(1);
      expect(report.commitSha).toBe(fixture.commitSha);
      expect(report.specSha256).toBe(fixture.specSha256);
      const tests = report.tests as Array<{
        explicitAcIds?: string[];
        state?: string;
        specPath?: string;
        specSha256?: string;
        images?: unknown[];
        axe?: unknown[];
      }>;
      expect(tests).toHaveLength(2);
      for (const entry of tests) {
        expect(entry.explicitAcIds).toEqual(['AC-1']);
        expect(entry.state).toBe('loaded');
        expect(entry.specPath).toBe(SPEC_PATH);
        expect(entry.specSha256).toBe(fixture.specSha256);
        expect(entry.images).toHaveLength(1);
        expect(entry.axe).toHaveLength(1);
      }

      // Stale manifest was archived by isolation, never re-glued.
      const archiveRoot = path.join(fixture.dir, EVIDENCE_DIR, 'archive');
      const archivedDirs = await readdir(archiveRoot);
      expect(archivedDirs.length).toBeGreaterThan(0);
      const archivedDir = archiveRoot + '/' + (archivedDirs[0] as string);
      const archivedManifest = JSON.parse(
        await readFile(path.join(archivedDir, 'round', 'evidence.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(archivedManifest.commitSha).toBe('b'.repeat(40));
      expect(await readdir(archivedDir)).toContain('playwright-raw.json');

      // Packet is sealed with external digest and real attachments.
      const packetPath = path.join(sealedDir, 'packet.json');
      const packetText = await readFile(packetPath, 'utf8');
      expect(outcome.packet?.sha256).toBe(sha256(packetText));
      expect(packetText).not.toContain(outcome.packet?.sha256 ?? '');
      const sealed = await readSealedUiPacket({
        repoRoot: fixture.dir,
        evidenceOutputDir: EVIDENCE_DIR,
        scope: SCOPE,
        runId: RUN_ID,
        round: 1,
        expectedSha256: outcome.packet?.sha256,
      });
      expect(sealed?.document.commitSha).toBe(fixture.commitSha);
      expect(sealed?.document.acs[0]).toMatchObject({
        id: 'AC-1',
        status: 'verified',
        testFile: 'tests/e2e/order-export.spec.ts',
        state: 'loaded',
      });
      const attachments = sealed?.document.attachments ?? [];
      expect(attachments.filter((item) => item.kind === 'screenshot')).toHaveLength(2);
      expect(attachments.filter((item) => item.kind === 'axe')).toHaveLength(2);
      await expect(
        verifyUiPacketAttachments({
          repoRoot: fixture.dir,
          evidenceOutputDir: EVIDENCE_DIR,
          scope: SCOPE,
          runId: RUN_ID,
          round: 1,
          attachments,
        }),
      ).resolves.toEqual({ ok: true, missing: [], mismatched: [] });

      // Independent re-verification confirms sealed evidence matches manifest.
      const verifySealed = () =>
        verifyStrictEvidenceRound({
          cwd: fixture.dir,
          manifestPath,
          expectedCommitSha: fixture.commitSha,
          expectedRunId: RUN_ID,
          expectedRound: 1,
          expectedSpecSha256: fixture.specSha256,
        });
      const verified = await verifySealed();
      expect(verified).toMatchObject({
        ok: true,
        commitMatches: true,
        specMatches: true,
        rawReportMatches: true,
      });

      // Old raw report in sealed round is rejected by re-verification.
      const sealedRawPath = path.join(sealedDir, 'playwright-raw.json');
      await writeFileAt(
        fixture.dir,
        path.relative(fixture.dir, sealedRawPath),
        staleReport(RUN_ID, fixture.specSha256),
      );
      const oldReport = await verifySealed();
      expect(oldReport.rawReportMatches).toBe(false);
      expect(oldReport.reasonCodes).toContain('RAW_REPORT_HASH_MISMATCH');
    },
    PLAYWRIGHT_TIMEOUT,
  );
});
