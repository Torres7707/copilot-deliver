import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import { verifyStrictEvidenceRound } from '../../src/ui/evidence.js';
import { finalizeUiRun } from '../../src/ui/finalize.js';
import { readSealedUiPacket, verifyUiPacketAttachments } from '../../src/ui/packet.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import {
  cleanupTempDirs,
  createTempDir,
  realGit,
  realRunner,
} from '../evidence/evidence-test-helpers.js';
import {
  createRun,
  EVIDENCE_DIR,
  git,
  roundDir,
  RUN_ID,
  SCOPE,
  sha256,
  SPEC_PATH,
  staleManifest,
  staleReport,
  STATE_DIR,
  writeFileAt,
  type RoundFixture,
} from './finalize-round-helpers.js';

const execFileAsync = promisify(execFile);

afterEach(async () => {
  await cleanupTempDirs();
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
