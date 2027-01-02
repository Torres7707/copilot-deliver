import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { createUiRunState } from '../../src/ui/store.js';
import {
  copyFixturePng,
  createTempDir,
  realGit,
  realRunner,
} from '../evidence/evidence-test-helpers.js';

const execFileAsync = promisify(execFile);

export const SCOPE = 's-0123456789abcdef';
export const RUN_ID = 'run-01J-t13-round';
export const SPEC_PATH = 'docs/specs/order-export.md';
export const EVIDENCE_DIR = '.copilot-deliver/evidence';
export const STATE_DIR = '.copilot-deliver/state';

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return result.stdout;
}

export async function writeFileAt(root: string, rel: string, content: string): Promise<void> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

export const SPEC_CONTENT = [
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

export const UNIT_REPORT = JSON.stringify({
  testResults: [
    {
      name: 'tests/export.test.ts',
      assertionResults: [{ fullName: 'summary renders count AC-1', status: 'passed' }],
    },
  ],
});

export const COVERAGE_REPORT = JSON.stringify({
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
export const REPORT_PRODUCER = [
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
  "writeFileSync('reports/unit-results.json', JSON.stringify({ testResults: [{ name: 'tests/export.test.ts', assertionResults: [{ fullName: 'summary renders count AC-1', status: 'passed' }] }] }));",
  "writeFileSync('reports/coverage-summary.json', JSON.stringify({ total: { lines: { total: 10, covered: 10, pct: 100 }, branches: { total: 4, covered: 4, pct: 100 } }, 'src/export.ts': { lines: { total: 10, covered: 10, pct: 100 }, branches: { total: 4, covered: 4, pct: 100 } } }));",
].join('\n');

export interface RoundFixture {
  dir: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  specSha256: string;
  configSha256: string;
}

export function frozenConfig(reportCommand: string): string {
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

export async function createProject(options?: { reportCommand?: string }): Promise<RoundFixture> {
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

export async function createRun(fixture: RoundFixture): Promise<void> {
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

export function roundDir(dir: string, round: number): string {
  return path.join(dir, EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, 'round-' + round);
}

export function staleReport(runId: string, specSha256: string): string {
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

export function staleManifest(commitSha: string, specSha256: string): string {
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
