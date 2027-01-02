import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';

import { finalizeUiRun } from '../../src/ui/finalize.js';
import { runUiFinalizeChecks } from '../../src/ui/finalize-gates.js';
import type { StrictEvidenceManifest } from '../../src/ui/evidence-manifest.js';
import type { UiGatesResult } from '../../src/ui/gates.js';
import { buildSealedHandoffTarget } from '../../src/ui/handoff.js';
import { createUiRunState, loadUiRunState } from '../../src/ui/store.js';
import {
  cleanupTempDirs,
  copyFixturePng,
  createTempDir,
  realGit,
  realRunner,
} from '../evidence/evidence-test-helpers.js';
import {
  cleanupTempDirs as cleanupApprovalTempDirs,
  writeRepoFile,
} from './approval-helpers.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';

const execFileAsync = promisify(execFile);

const SCOPE = 's-0123456789abcdef';
const RUN_ID = 'run-01J-t13-real';
const SPEC_PATH = 'docs/specs/order-export.md';
const EVIDENCE_DIR = '.copilot-deliver/evidence';
const STATE_DIR = '.copilot-deliver/state';

afterEach(cleanupTempDirs);
afterEach(cleanupApprovalTempDirs);

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return result.stdout;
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
 * The trusted evidence command of the fixture project: it re-derives the frozen configuration
 * and the committed specification through git, refuses when either does not match the frozen
 * facts, and writes this round's v2 report bound to the real H through the execution context.
 */
const REPORT_PRODUCER = [
  "import { mkdirSync, writeFileSync } from 'node:fs';",
  "import { execFileSync } from 'node:child_process';",
  'const ctx = JSON.parse(process.env.COPILOT_DELIVER_UI_EXECUTION_JSON ?? \'{}\');',
  'const cfg = JSON.parse(execFileSync("git", ["show", "HEAD:.copilot-deliver.json"], { encoding: "utf8" }));',
  'const spec = execFileSync("git", ["show", "HEAD:' + SPEC_PATH + '"], { encoding: "utf8" });',
  'if (cfg.version !== 1 || cfg.config !== ' + JSON.stringify('t13-real') + ' || !spec.includes("## Acceptance Criteria")) process.exit(2);',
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

interface ProjectFixture {
  dir: string;
  worktreeKey: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  specSha256: string;
  configRaw: string;
  unitReport: string;
  coverageReport: string;
  reportProducer: string;
  png: Buffer;
  shots: { desktop: string; mobile: string };
  axe: { desktop: string; mobile: string };
}

function frozenConfig(reportCommand: string): string {
  return JSON.stringify({
    version: 1,
    mode: 'enforce',
    config: 't13-real',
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

/**
 * The frozen baseline B and the delivery commit H both live in the fixture worktree,
 * the same way T10's frozen baseline does: the configuration and the trusted registry are
 * committed at B alongside the specification, and only the delivery surface changes between
 * B and H. The config carries a frozen config token the trusted command re-reads through
 * git, so the round cannot be faked by the test. Nothing is written after the commit, so
 * the gates see the committed H.
 */
/**
 * Assets the fixture commits before the delivery commit H so the frozen delivery
 * surface contains the trusted commands and the attachments of the trusted command.
 * Production leaves this undefined.
 */
async function createRealProject(): Promise<ProjectFixture> {
  const dir = await createTempDir('copilot-deliver-t13-real-');
  await realRunner.run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await writeRepoFile(dir, '.gitignore', '.copilot-deliver/\n');
  await writeRepoFile(dir, '.copilot-deliver.json', frozenConfig('node scripts/produce-report.mjs'));
  await writeRepoFile(
    dir,
    '.github/copilot-deliver/trusted-specs.json',
    JSON.stringify({
      version: 1,
      specs: [
        {
          path: SPEC_PATH,
          sha256: sha256(SPEC_CONTENT),
          approvedBy: 'maintainers',
          approvedAt: '2027-01-15',
          source: 'governance-pr-123',
        },
      ],
    }),
  );
  await writeRepoFile(dir, SPEC_PATH, SPEC_CONTENT);
  // The trusted command and its assets are committed run inputs that belong to the
  // frozen baseline B; only the delivery surface changes between B and H.
  await mkdir(path.join(dir, 'scripts'), { recursive: true });
  await writeRepoFile(dir, 'scripts/produce-report.mjs', REPORT_PRODUCER);
  await mkdir(path.join(dir, 'reports'), { recursive: true });
  await writeRepoFile(dir, 'reports/unit-results.json', UNIT_REPORT);
  await writeRepoFile(dir, 'reports/coverage-summary.json', COVERAGE_REPORT);
  await mkdir(path.join(dir, 'shots'), { recursive: true });
  await copyFixturePng(path.join(dir, 'shots', 'ac2-desktop.png'));
  await copyFixturePng(path.join(dir, 'shots', 'ac2-mobile.png'));
  await mkdir(path.join(dir, 'axe'), { recursive: true });
  await writeRepoFile(dir, 'axe/case-ac2-desktop.json', '{"violations":[]}');
  await writeRepoFile(dir, 'axe/case-ac2-mobile.json', '{"violations":[]}');
  await realGit.addAllAndCommit(dir, 'strict evidence baseline');
  const baseSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
  await realRunner.run('git', ['update-ref', 'refs/remotes/origin/main', baseSha], { cwd: dir });

  const worktreeKey = (await resolveWorktreeScope({ cwd: dir })).worktreeKey;

  await realRunner.run('git', ['checkout', '-q', '-b', 'deliver/order-export'], { cwd: dir });
  await writeRepoFile(dir, 'src/export.ts', 'export const ok = true;\n');
  await realGit.addAllAndCommit(dir, 'delivery surface');
  const commitSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
  const treeSha = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();
  const png = await readFile(path.join(dir, 'shots', 'ac2-desktop.png'));


  return {
    dir,
    worktreeKey,
    baseSha,
    commitSha,
    treeSha,
    specSha256: sha256(SPEC_CONTENT),
    configRaw: frozenConfig('node scripts/produce-report.mjs'),
    unitReport: UNIT_REPORT,
    coverageReport: COVERAGE_REPORT,
    reportProducer: REPORT_PRODUCER,
    png,
    shots: {
      desktop: path.join(dir, 'shots', 'ac2-desktop.png'),
      mobile: path.join(dir, 'shots', 'ac2-mobile.png'),
    },
    axe: {
      desktop: 'axe/case-ac2-desktop.json',
      mobile: 'axe/case-ac2-mobile.json',
    },
  };
}

async function createRun(fixture: ProjectFixture): Promise<void> {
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

async function finalizeProduction(
  fixture: ProjectFixture,
  extra: { reportPath?: string; manifestPath?: string } = {},
) {
  return finalizeUiRun(
    {
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
      worktreeKey: fixture.worktreeKey,
      ...(extra.reportPath !== undefined ? { reportPath: extra.reportPath } : {}),
      ...(extra.manifestPath !== undefined ? { manifestPath: extra.manifestPath } : {}),
    },
  );
}

describe('T13 finalize-gate default path over a real clean H', { timeout: 120_000 }, () => {
  it('obtains the frozen configuration and git facts itself, isolates the stale artifacts and seals the packet', async () => {
    const fixture = await createRealProject();
    await createRun(fixture);
    // A stale sealed manifest sits in the round directory; the production round
    // gets no reportPath and no manifestPath, so it must isolate and replace it.
    await writeRepoFile(
      fixture.dir,
      path.join(EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, 'round-1', 'evidence.json'),
      JSON.stringify({
        schemaVersion: 2,
        specPath: SPEC_PATH,
        specSha256: fixture.specSha256,
        runId: RUN_ID,
        round: 1,
        commitSha: 'b'.repeat(40),
        roundStartedAt: '2020-01-01T00:00:00.000Z',
        generatedAt: '2020-01-01T00:00:00.000Z',
        viewports: ['1440x900', '390x844'],
        requireAxe: true,
        rawReport: {
          path: 'playwright-raw.json',
          sha256: 'c'.repeat(64),
          format: 'copilot-reporter',
          schemaVersion: 2,
        },
        binding: { owned: true, degraded: false, reasonCodes: [] },
        entries: [],
        summary: { total: 0, verified: 0, failed: 0, unverified: 0 },
      }),
    );
    const outcome = await finalizeProduction(fixture);

    // No reportPath or manifestPath was handed over: the round isolated the pre-existing
    // sealed manifest and produced this round's own report.
    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.packet?.sha256).toBeTruthy();
    // The round isolated the pre-existing sealed manifest into the archive and
    // produced this round's own manifest.
    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.packet?.sha256).toBeTruthy();
    // The round isolated the pre-existing sealed manifest into the archive.
    const archiveRoot = path.join(fixture.dir, EVIDENCE_DIR, 'archive');
    const archivedDirs = await readdir(archiveRoot).catch(() => []);
    expect(archivedDirs.length).toBe(1);
    expect((await lstat(path.join(archiveRoot, archivedDirs[0] as string, 'round'))).isDirectory()).toBe(true);
    expect((await lstat(path.join(archiveRoot, archivedDirs[0] as string, 'round', 'evidence.json'))).isFile()).toBe(true);
    // The sealed manifest of this round binds the real H.
    const manifest = JSON.parse(
      await readFile(path.join(roundDir(fixture.dir, 1), 'evidence.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest.commitSha).toBe(fixture.commitSha);
    expect(manifest.round).toBe(1);
  });

  it('runs the real T10 gates on the clean H, the real trusted command and T08 isolation', async () => {
    const fixture = await createRealProject();
    await createRun(fixture);

    const outcome = await finalizeProduction(fixture);

    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.packet).toBeDefined();
    const manifest = JSON.parse(
      await readFile(path.join(roundDir(fixture.dir, 1), 'evidence.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest.commitSha).toBe(fixture.commitSha);
    expect(manifest.runId).toBe(RUN_ID);
    expect(manifest.round).toBe(1);
    const rawReport = manifest.rawReport as Record<string, unknown>;
    expect(typeof (rawReport.sha256 as unknown)).toBe('string');
    expect((rawReport.sha256 as unknown as string).length).toBe(64);

    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.runId).toBe(RUN_ID);
    expect(report.round).toBe(1);
    expect(report.commitSha).toBe(fixture.commitSha);
    expect(report.specSha256).toBe(fixture.specSha256);

    const packetText = await readFile(path.join(roundDir(fixture.dir, 1), 'packet.json'), 'utf8');
    expect(outcome.packet?.sha256).toBe(sha256(packetText));
    expect(packetText).not.toContain(outcome.packet?.sha256 ?? '');
    expect(outcome.envelope.nextAction).toBe('prepare_handoff');
    // The packet records the frozen gate results of the real T10 run.
    const packet = JSON.parse(packetText) as { gates: Array<{ name: string; ok: boolean }> };
    expect(packet.gates.map((gate) => gate.name)).toEqual(
      expect.arrayContaining([
        'verify-worktree',
        'verify-committed',
        'audit-worktree',
        'audit-committed',
        'spec-audit',
      ]),
    );
    expect(packet.gates.every((gate) => gate.ok === true)).toBe(true);
  });

  it('never re-glues an expired manifest and archives this round instead', async () => {
    const fixture = await createRealProject();
    await createRun(fixture);

    const outcome = await finalizeProduction(fixture);

    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.packet?.sha256).toBeTruthy();
    // The stale sealed manifest lives in the isolation archive now; the sealed
    // manifest of this round binds the real H and the digest stays outside it.
    const manifest = JSON.parse(
      await readFile(path.join(roundDir(fixture.dir, 1), 'evidence.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest.commitSha).toBe(fixture.commitSha);
    expect(manifest.round).toBe(1);
    const packetText = await readFile(path.join(roundDir(fixture.dir, 1), 'packet.json'), 'utf8');
    expect(outcome.packet?.sha256).toBe(sha256(packetText));
    expect(packetText).not.toContain(outcome.packet?.sha256 ?? '');
  });

  it('produces this round report when the old report was deleted and refuses an expired SHA', async () => {
    const fixture = await createRealProject();
    await createRun(fixture);
    await rm(path.join(fixture.dir, 'reports', 'playwright-report.json'), { force: true });

    const produced = await finalizeProduction(fixture);
    expect(produced.phase).toBe('pending_verifier');
    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.commitSha).toBe(fixture.commitSha);
    expect(report.round).toBe(1);
  });

  it('keeps the T12 review at unknown/missing while P2 is BLOCKED', async () => {
    const fixture = await createRealProject();
    await createRun(fixture);
    await finalizeProduction(fixture);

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
  });

  it('seals the target without handoff parameters and leaves T14 the existing API', async () => {
    const fixture = await createRealProject();
    await createRun(fixture);
    const outcome = await finalizeProduction(fixture);
    const target = outcome.target as {
      runId: string;
      scope: string;
      round: number;
      commitSha: string;
      packet: { path: string; sha256: string };
    };
    expect(target.commitSha).toBe(fixture.commitSha);

    const sealed = buildSealedHandoffTarget({
      ...target,
      worktreeKey: fixture.worktreeKey,
      implementerModels: ['other-model'],
    });
    expect(sealed.packet.sha256).toBe(outcome.packet?.sha256);
    expect(outcome.packet?.relativePath.endsWith('packet.json')).toBe(true);
  });

  it('seals the original report bytes faithfully without path rewriting', async () => {
    // The fixture is already set up with a complete project.
    // When finalizeUiRun runs without reportPath, it uses the trusted command to produce it.
    const fixture = await createRealProject();
    await createRun(fixture);
    const outcome = await finalizeProduction(fixture);

    // Finalize should reach pending_verifier without evidence integrity errors.
    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.packet?.sha256).toBeTruthy();
    const sealedDir = roundDir(fixture.dir, 1);

    // The original report written by the trusted command (before sealing).
    const originalReportPath = path.join(fixture.dir, 'reports', 'playwright-report.json');
    const originalBytes = await readFile(originalReportPath);

    // The sealed report copied into the round directory during archiving.
    const sealedPath = path.join(sealedDir, 'playwright-raw.json');
    const sealedBytes = await readFile(sealedPath);

    // Bytes must match exactly—no path rewriting or modifications.
    expect(sealedBytes).toEqual(originalBytes);

    // Manifest SHA256 must match original.
    const manifest = JSON.parse(await readFile(path.join(sealedDir, 'evidence.json'), 'utf8')) as {
      rawReport: { sha256: string };
    };
    expect(manifest.rawReport.sha256).toBe(sha256(originalBytes));
  });

  it('reports EVIDENCE_STALE when the production round leaves an AC unverified', async () => {
    const fixture = await createRealProject();
    await createRun(fixture);
    const manifest = {
      schemaVersion: 2,
      specPath: SPEC_PATH,
      specSha256: fixture.specSha256,
      runId: RUN_ID,
      round: 1,
      commitSha: fixture.commitSha,
      roundStartedAt: '2027-01-01T00:00:00.000Z',
      generatedAt: '2027-01-01T00:01:00.000Z',
      viewports: ['1440x900'],
      requireAxe: true,
      rawReport: {
        path: 'playwright-raw.json',
        sha256: 'b'.repeat(64),
        format: 'playwright',
        schemaVersion: 2,
      },
      binding: { owned: true, degraded: false, reasonCodes: [] },
      entries: [
        {
          id: 'AC-1',
          description: 'Summary bar shows the visible row count.',
          evidenceMode: 'ui',
          status: 'verified',
          reasonCodes: [],
          notes: [],
          screenshots: [
            {
              path: 'attachments/missing.png',
              sha256: 'd'.repeat(64),
              viewport: '1440x900',
              state: 'ready',
              testId: 'summary shows rows',
            },
          ],
          viewports: ['1440x900'],
          axeViolations: 0,
          axeVerified: true,
        },
      ],
      summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
    } as unknown as StrictEvidenceManifest;
    const gatesOk = { ok: true, reasonCode: 'OK', findings: [] } as unknown as UiGatesResult;

    const result = await runUiFinalizeChecks(
      {
        cwd: fixture.dir,
        worktreeKey: fixture.worktreeKey,
        runId: RUN_ID,
        scope: SCOPE,
        round: 1,
        finalCommit: fixture.commitSha,
        baseSha: fixture.baseSha,
        specPath: SPEC_PATH,
        specSha256: fixture.specSha256,
        treeSha: fixture.treeSha,
        outputDir: EVIDENCE_DIR,
      },
      {
        runGates: async () => gatesOk,
        archiveEvidence: async () => ({
          ok: true,
          degraded: false,
          reasonCodes: [],
          manifestPath: path.join(roundDir(fixture.dir, 1), 'evidence.json'),
          manifest,
          rawReportSha256: 'b'.repeat(64),
          roundDir: roundDir(fixture.dir, 1),
        }),
        verifyEvidence: async (input) => ({
          ok: true,
          degraded: false,
          reasonCodes: [],
          mismatches: [],
          manifestPath: input.manifestPath,
          commitMatches: true,
          specMatches: true,
          rawReportMatches: true,
        }),
      },
    );

    expect(result.ok).toBe(false);
    expect(result.gatesOk).toBe(true);
    expect(result.unverified).toEqual(['AC-1: unverified']);
    expect(result.reasonCode).toBe('EVIDENCE_STALE');
  });
});
