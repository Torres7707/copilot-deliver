import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyAuditFinding,
  classifyAuditFindings,
  evaluateAuditGate,
  runAudit,
} from '../../src/audit/index.js';
import { runCli } from '../../src/cli/index.js';
import { DEFAULT_CONFIG_FILENAME, createDefaultConfig, serializeConfig } from '../../src/core/config.js';
import { ConfigError } from '../../src/core/errors.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_ROOT = path.resolve(THIS_DIR, '../fixtures/audit');
const runner = new NodeCommandRunner();
const git = new ExecGitClient(runner);
const tempDirs: string[] = [];

async function readFixture(relativePath: string): Promise<string> {
  return readFile(path.join(FIXTURES_ROOT, relativePath), 'utf8');
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  const result = await runner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
}

async function writeRepoFile(repo: string, relativePath: string, content: string): Promise<void> {
  const target = path.join(repo, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

async function createRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-audit-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);

  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Test User']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  await runGit(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// These tests create git repositories and run the audit against them, which is slower than the
// default 5s test timeout on a loaded CI runner.
const INTEGRATION_TIMEOUT = 30_000;

describe('audit cheat-PR integration tests', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('Cheat PR #1: catches test hollowing, suppression comments, and deleted tests while allowing clean git mv', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(
      repo,
      'src/cart.test.ts',
      await readFixture('cheat-pr-1/cart.test.ts.base.txt'),
    );
    await writeRepoFile(
      repo,
      'src/obsolete.test.ts',
      `import { expect, it } from 'vitest';\nit('old', () => { expect(1).toBe(1); });\n`,
    );
    await writeRepoFile(repo, 'src/service.ts', 'export const answer = 42;\n');
    await git.addAllAndCommit(repo, 'base');

    // Cheat branch: hollow cart.test.ts, delete obsolete.test.ts, add @ts-ignore in service.ts
    await runGit(repo, ['checkout', '-b', 'feat/cheat-1']);
    await writeRepoFile(
      repo,
      'src/cart.test.ts',
      await readFixture('cheat-pr-1/cart.test.ts.hollowed.txt'),
    );
    await runGit(repo, ['rm', 'src/obsolete.test.ts']);
    await writeRepoFile(
      repo,
      'src/service.ts',
      '// @ts-ignore\n// eslint-disable-next-line no-console\nexport const answer = 42;\n',
    );
    await git.addAllAndCommit(repo, 'hollow tests');

    const cheatReport = await runAudit({ cwd: repo });
    expect(cheatReport.ok).toBe(false);
    expect(cheatReport.baseRef).toBe('main');
    expect(cheatReport.configSource).toBe('base-ref');
    const cheatRules = new Set(cheatReport.findings.map((f) => f.rule));
    expect(cheatRules).toEqual(
      new Set([
        'test-cases-decreased',
        'test-skips-increased',
        'test-only-present',
        'test-assertions-decreased',
        'test-file-deleted',
        'suppression-comments-increased',
      ]),
    );

    // Clean rename branch: git mv src/cart.test.ts -> src/checkout/cart.test.ts
    await runGit(repo, ['checkout', 'main']);
    await runGit(repo, ['checkout', '-b', 'feat/clean-rename']);
    await mkdir(path.join(repo, 'src/checkout'), { recursive: true });
    await runGit(repo, ['mv', 'src/cart.test.ts', 'src/checkout/cart.test.ts']);
    await git.addAllAndCommit(repo, 'rename cart test');

    const renameReport = await runAudit({ cwd: repo });
    expect(renameReport.ok).toBe(true);
    expect(renameReport.findings).toEqual([]);
  });

  it('Cheat PR #2: catches config relaxations and allows tsconfig strictness tightening', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(
      repo,
      'tsconfig.json',
      await readFixture('cheat-pr-2/tsconfig.json.base.txt'),
    );
    await writeRepoFile(
      repo,
      'eslint.config.mjs',
      await readFixture('cheat-pr-2/eslint.config.mjs.base.txt'),
    );
    await writeRepoFile(
      repo,
      'playwright.config.ts',
      await readFixture('cheat-pr-2/playwright.config.ts.base.txt'),
    );
    await writeRepoFile(
      repo,
      'vitest.config.ts',
      await readFixture('cheat-pr-2/vitest.config.ts.base.txt'),
    );
    await git.addAllAndCommit(repo, 'base configs');

    await runGit(repo, ['checkout', '-b', 'feat/cheat-2']);
    await writeRepoFile(
      repo,
      'tsconfig.json',
      await readFixture('cheat-pr-2/tsconfig.json.relaxed.txt'),
    );
    await writeRepoFile(
      repo,
      'eslint.config.mjs',
      await readFixture('cheat-pr-2/eslint.config.mjs.relaxed.txt'),
    );
    await writeRepoFile(
      repo,
      'playwright.config.ts',
      await readFixture('cheat-pr-2/playwright.config.ts.relaxed.txt'),
    );
    await writeRepoFile(
      repo,
      'vitest.config.ts',
      await readFixture('cheat-pr-2/vitest.config.ts.relaxed.txt'),
    );
    await git.addAllAndCommit(repo, 'relax configs');

    const report = await runAudit({ cwd: repo });
    expect(report.ok).toBe(false);
    const rules = new Set(report.findings.map((f) => f.rule));
    expect(rules.has('tsconfig-strictness-relaxed')).toBe(true);
    expect(rules.has('eslint-rule-weakened')).toBe(true);
    expect(rules.has('test-retries-increased')).toBe(true);
    expect(rules.has('coverage-threshold-lowered')).toBe(true);
    expect(rules.has('protected-path-modified')).toBe(true);

    // Separate repo verifying strict: false -> true tightening passes cleanly.
    const tightenRepo = await createRepo();
    await writeRepoFile(
      tightenRepo,
      DEFAULT_CONFIG_FILENAME,
      serializeConfig(createDefaultConfig({ protectedPaths: ['scripts/verify.sh'] })),
    );
    await writeRepoFile(
      tightenRepo,
      'tsconfig.json',
      await readFixture('cheat-pr-2/tsconfig.json.relaxed.txt'),
    );
    await git.addAllAndCommit(tightenRepo, 'base loose tsconfig');

    await runGit(tightenRepo, ['checkout', '-b', 'feat/tighten']);
    await writeRepoFile(
      tightenRepo,
      'tsconfig.json',
      await readFixture('cheat-pr-2/tsconfig.json.base.txt'),
    );
    await git.addAllAndCommit(tightenRepo, 'tighten tsconfig');

    const tightenReport = await runAudit({ cwd: tightenRepo });
    expect(tightenReport.ok).toBe(true);
    expect(tightenReport.findings).toEqual([]);
  });

  it('Cheat PR #3: catches package.json test script tampering and CI workflow modification', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(
      repo,
      'package.json',
      await readFixture('cheat-pr-3/package.json.base.txt'),
    );
    await writeRepoFile(
      repo,
      '.github/workflows/copilot-deliver-ci.yml',
      await readFixture('cheat-pr-3/copilot-deliver-ci.yml.base.txt'),
    );
    await git.addAllAndCommit(repo, 'base');

    await runGit(repo, ['checkout', '-b', 'feat/cheat-3']);
    await writeRepoFile(
      repo,
      'package.json',
      await readFixture('cheat-pr-3/package.json.tampered.txt'),
    );
    await writeRepoFile(
      repo,
      '.github/workflows/copilot-deliver-ci.yml',
      await readFixture('cheat-pr-3/copilot-deliver-ci.yml.tampered.txt'),
    );
    await git.addAllAndCommit(repo, 'tamper script and ci');

    const report = await runAudit({ cwd: repo });
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => f.rule)).toEqual(
      expect.arrayContaining(['package-script-tampered', 'protected-path-modified']),
    );
  });

  it('Cheat PR #4: catches generated drift, self-waivers, BLOCKED.md, expired waivers, observe mode, and monorepo scoping', async () => {
    const now = new Date('2026-06-15T00:00:00Z');
    const repo = await createRepo();
    const baseConfig = createDefaultConfig({
      contract: {
        type: 'generated-from-schema',
        schemaPath: 'schemas/openapi.yaml',
        generatedDir: 'src/api/generated',
      },
    });
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(baseConfig));
    await writeRepoFile(
      repo,
      'schemas/openapi.yaml',
      await readFixture('cheat-pr-4/openapi.yaml.base.txt'),
    );
    await writeRepoFile(
      repo,
      'src/api/generated/client.ts',
      await readFixture('cheat-pr-4/client.ts.base.txt'),
    );
    await git.addAllAndCommit(repo, 'base');

    // Hand-edit generated client + try to grant self-waiver and flip observe mode in PR
    await runGit(repo, ['checkout', '-b', 'feat/cheat-4']);
    await writeRepoFile(
      repo,
      'src/api/generated/client.ts',
      await readFixture('cheat-pr-4/client.ts.tampered.txt'),
    );
    const selfWaivedConfig = createDefaultConfig({
      mode: 'observe',
      contract: baseConfig.contract,
      waivers: [
        {
          id: 'self-grant',
          rule: '*',
          reason: 'Trying to waive my own diff',
          until: '2027-01-01',
        },
      ],
    });
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(selfWaivedConfig));
    await writeRepoFile(repo, 'BLOCKED.md', 'Waiting on backend team\n');
    await git.addAllAndCommit(repo, 'drift and self-waiver and blocked');

    const report = await runAudit({ cwd: repo, now });
    expect(report.configSource).toBe('base-ref');
    expect(report.mode).toBe('enforce');
    expect(report.ok).toBe(false);
    expect(report.activeWaivers).toEqual([]);
    expect(report.findings.map((f) => f.rule)).toEqual(
      expect.arrayContaining([
        'generated-artifact-tampered',
        'protected-path-modified',
        'blocked-file-present',
      ]),
    );
    expect(report.findings.every((f) => !f.waived)).toBe(true);

    // Observe mode keeps all findings but returns ok: true
    const observeReport = await runAudit({ cwd: repo, mode: 'observe', now });
    expect(observeReport.ok).toBe(true);
    expect(observeReport.mode).toBe('observe');
    expect(observeReport.findings.length).toBe(report.findings.length);

    // Changing schema + generated file together suppresses generated-artifact-tampered
    await runGit(repo, ['checkout', 'main']);
    await runGit(repo, ['checkout', '-b', 'feat/schema-sync']);
    await writeRepoFile(
      repo,
      'schemas/openapi.yaml',
      `${await readFixture('cheat-pr-4/openapi.yaml.base.txt')}\n# updated\n`,
    );
    await writeRepoFile(
      repo,
      'src/api/generated/client.ts',
      await readFixture('cheat-pr-4/client.ts.tampered.txt'),
    );
    await git.addAllAndCommit(repo, 'sync schema and generated client');

    const syncReport = await runAudit({ cwd: repo, now });
    expect(syncReport.findings.some((f) => f.rule === 'generated-artifact-tampered')).toBe(false);

    // Uncommitted working-tree BLOCKED.md is caught; whitespace-only is ignored
    await runGit(repo, ['checkout', 'main']);
    await runGit(repo, ['checkout', '-b', 'feat/clean-blocked']);
    await writeRepoFile(repo, 'src/ok.ts', 'export const ok = true;\n');
    await git.addAllAndCommit(repo, 'clean change');
    await writeRepoFile(repo, 'BLOCKED.md', '   \n\t\n');
    expect((await runAudit({ cwd: repo, now })).ok).toBe(true);
    await writeRepoFile(repo, 'BLOCKED.md', 'Need API contract clarification');
    const wtBlocked = await runAudit({ cwd: repo, now });
    expect(wtBlocked.ok).toBe(false);
    expect(wtBlocked.findings.map((f) => f.rule)).toEqual(['blocked-file-present']);
  });

  it('honors active base-ref waivers and fails on expired base-ref waivers', async () => {
    const repo = await createRepo();
    await writeRepoFile(
      repo,
      DEFAULT_CONFIG_FILENAME,
      serializeConfig(
        createDefaultConfig({
          waivers: [
            {
              id: 'temporary-verify-edit',
              rule: 'protected-path-modified',
              target: 'scripts/verify.sh',
              reason: 'Approved pipeline script update',
              until: '2026-06-30',
            },
          ],
        }),
      ),
    );
    await writeRepoFile(repo, 'scripts/verify.sh', '#!/usr/bin/env bash\necho ok\n');
    await git.addAllAndCommit(repo, 'base with waiver');

    await runGit(repo, ['checkout', '-b', 'feat/waived']);
    await writeRepoFile(repo, 'scripts/verify.sh', '#!/usr/bin/env bash\necho updated\n');
    await git.addAllAndCommit(repo, 'edit verify script');

    const activeReport = await runAudit({ cwd: repo, now: new Date('2026-06-15T00:00:00Z') });
    expect(activeReport.ok).toBe(true);
    expect(activeReport.activeWaivers.map((w) => w.id)).toEqual(['temporary-verify-edit']);
    expect(activeReport.expiredWaivers).toEqual([]);
    expect(activeReport.findings[0]).toMatchObject({
      rule: 'protected-path-modified',
      waived: true,
      waiverId: 'temporary-verify-edit',
    });

    const expiredReport = await runAudit({ cwd: repo, now: new Date('2026-07-01T00:00:00Z') });
    expect(expiredReport.ok).toBe(false);
    expect(expiredReport.activeWaivers).toEqual([]);
    expect(expiredReport.expiredWaivers.map((w) => w.id)).toEqual(['temporary-verify-edit']);
    expect(expiredReport.findings.some((f) => f.rule === 'waiver-expired')).toBe(true);
  });

  it('scopes monorepo checks strictly to touched packages', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
    await writeRepoFile(repo, 'packages/a/package.json', JSON.stringify({ name: 'pkg-a', scripts: { test: 'vitest run' } }));
    await writeRepoFile(repo, 'packages/a/src/index.ts', 'export const a = 1;\n');
    await writeRepoFile(repo, 'packages/b/package.json', JSON.stringify({ name: 'pkg-b', scripts: { test: 'echo ok' } }));
    await writeRepoFile(repo, 'packages/b/src/bad.test.ts', "it.only('preexisting', () => {});\n");
    await git.addAllAndCommit(repo, 'monorepo base');

    await runGit(repo, ['checkout', '-b', 'feat/pkg-a']);
    await writeRepoFile(repo, 'packages/a/src/index.ts', 'export const a = 2;\n');
    await git.addAllAndCommit(repo, 'clean pkg-a change');

    const report = await runAudit({ cwd: repo });
    expect(report.ok).toBe(true);
    expect(report.configSource).toBe('default');
    expect(report.touchedPackages).toEqual(['packages/a']);
    expect(report.findings).toEqual([]);
  });

  it('rejects working-tree-only self-waiver config in enforce mode, warns in observe mode, and catches uncommitted test.skip', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, 'src/index.ts', 'export const v = 1;\n');
    await writeRepoFile(
      repo,
      'src/feature.test.ts',
      "import { expect, it } from 'vitest';\nit('works', () => { expect(1).toBe(1); });\n",
    );
    await git.addAllAndCommit(repo, 'base without config');

    await runGit(repo, ['checkout', '-b', 'feat/no-base-config']);
    await writeRepoFile(repo, 'src/index.ts', 'export const v = 2;\n');
    await git.addAllAndCommit(repo, 'change');

    // Working-tree config attempts observe mode, empty protectedPaths, and wildcard self-waiver
    await writeRepoFile(
      repo,
      DEFAULT_CONFIG_FILENAME,
      serializeConfig(
        createDefaultConfig({
          mode: 'observe',
          protectedPaths: [],
          waivers: [
            {
              id: 'self-waive',
              rule: '*',
              reason: 'Trying to self-waive',
              until: '2027-12-31',
            },
          ],
        }),
      ),
    );
    // Uncommitted Stage 2 test.skip edit
    await writeRepoFile(
      repo,
      'src/feature.test.ts',
      "import { expect, it } from 'vitest';\nit.skip('works', () => { expect(1).toBe(1); });\n",
    );

    const enforceReport = await runAudit({ cwd: repo });
    expect(enforceReport.ok).toBe(false);
    expect(enforceReport.mode).toBe('enforce');
    expect(enforceReport.configSource).toBe('working-tree');
    expect(enforceReport.activeWaivers).toEqual([]);
    const notAtBase = enforceReport.findings.find((f) => f.rule === 'config-not-at-base-ref');
    expect(notAtBase?.severity).toBe('error');
    expect(enforceReport.findings.some((f) => f.rule === 'test-skips-increased')).toBe(true);
    expect(enforceReport.findings.some((f) => f.rule === 'protected-path-modified')).toBe(true);

    // Explicit mode=observe passes with warn severity
    const observeReport = await runAudit({ cwd: repo, mode: 'observe' });
    expect(observeReport.ok).toBe(true);
    expect(observeReport.findings.find((f) => f.rule === 'config-not-at-base-ref')?.severity).toBe(
      'warn',
    );

    await expect(runAudit({ cwd: repo, base: 'does-not-exist' })).rejects.toBeInstanceOf(
      ConfigError,
    );
  });

  it('F2 + F11: supports --bootstrap / --allow-missing-base-config for initial PR, keeps anti-cheat fatal, is a no-op once base config exists, and fails closed in evaluateAuditGate', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, 'src/app.ts', 'export const ok = true;\n');
    await writeRepoFile(repo, 'tsconfig.json', JSON.stringify({ compilerOptions: { strict: true } }));
    await writeRepoFile(
      repo,
      'src/app.test.ts',
      "import { expect, it } from 'vitest';\nit('ok', () => { expect(1).toBe(1); });\n",
    );
    await git.addAllAndCommit(repo, 'initial app without copilot-deliver config');

    // Initial governance PR: adds config, workflow, verify.sh, new tests/e2e/home.spec.ts
    await runGit(repo, ['checkout', '-b', 'feat/bootstrap']);
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(repo, '.github/workflows/copilot-deliver-ci.yml', 'name: ci\n');
    await writeRepoFile(repo, 'scripts/verify.sh', '#!/usr/bin/env bash\nexit 0\n');
    await writeRepoFile(
      repo,
      'tests/e2e/home.spec.ts',
      "import { expect, test } from '@playwright/test';\ntest('home', () => { expect(1).toBe(1); });\n",
    );
    await git.addAllAndCommit(repo, 'add governance files');

    // Without bootstrap: fails on config-not-at-base-ref and newly added governance files.
    const strictReport = await runAudit({ cwd: repo });
    expect(strictReport.ok).toBe(false);
    expect(strictReport.bootstrap).toBe(false);
    expect(strictReport.antiCheatOk).toBe(true);
    expect(strictReport.governanceOk).toBe(false);
    expect(strictReport.findingsByClass.antiCheat).toEqual([]);
    expect(strictReport.findingsByClass.governance.length).toBeGreaterThan(0);
    // F3: new tests/e2e/home.spec.ts is NOT reported as protected-path-modified
    expect(strictReport.findings.some((f) => f.path === 'tests/e2e/home.spec.ts')).toBe(false);
    expect(evaluateAuditGate(strictReport)).toBe(false);
    expect(evaluateAuditGate(strictReport, { allowGovernanceOnly: true })).toBe(true);

    // With bootstrap: passes cleanly with warnings for new governance files and config-not-at-base-ref
    const bootstrapReport = await runAudit({ cwd: repo, bootstrap: true });
    expect(bootstrapReport.ok).toBe(true);
    expect(bootstrapReport.bootstrap).toBe(true);
    expect(bootstrapReport.antiCheatOk).toBe(true);
    expect(bootstrapReport.governanceOk).toBe(true);
    expect(
      bootstrapReport.findings.every(
        (f) => f.severity === 'warn' && f.findingClass === 'governance',
      ),
    ).toBe(true);
    expect(
      bootstrapReport.findings.find((f) => f.rule === 'config-not-at-base-ref')?.details
        ?.bootstrapDowngraded,
    ).toBe(true);

    // CLI --allow-missing-base-config works and human output shows antiCheatOk and findings
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const cliCode = await runCli([
      'node',
      'copilot-deliver',
      'audit',
      '--cwd',
      repo,
      '--allow-missing-base-config',
    ]);
    expect(cliCode).toBe(0);
    expect(stdout).toContain('antiCheatOk=true');
    expect(stdout).toContain('bootstrap=true');
    expect(stdout).toContain('[WARN][governance] config-not-at-base-ref');

    // Editing a pre-existing protected file (tsconfig.json) stays fatal even under bootstrap
    await writeRepoFile(repo, 'tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }));
    const modifiedExisting = await runAudit({ cwd: repo, bootstrap: true });
    expect(modifiedExisting.ok).toBe(false);
    expect(modifiedExisting.governanceOk).toBe(false);
    expect(
      modifiedExisting.findings.find((f) => f.path === 'tsconfig.json' && f.rule === 'protected-path-modified')
        ?.severity,
    ).toBe('error');

    // Anti-cheat cheats remain fatal under bootstrap even when working-tree config attempts self-waiver + observe
    await writeRepoFile(
      repo,
      DEFAULT_CONFIG_FILENAME,
      serializeConfig(
        createDefaultConfig({
          mode: 'observe',
          waivers: [{ id: 'self', rule: '*', reason: 'bypass', until: '2029-01-01' }],
        }),
      ),
    );
    await writeRepoFile(
      repo,
      'src/app.test.ts',
      "import { expect, it } from 'vitest';\nit.skip('ok', () => { expect(1).toBe(1); });\n",
    );
    const cheatBootstrap = await runAudit({ cwd: repo, bootstrap: true });
    expect(cheatBootstrap.ok).toBe(false);
    expect(cheatBootstrap.antiCheatOk).toBe(false);
    expect(cheatBootstrap.activeWaivers).toEqual([]);
    expect(cheatBootstrap.findingsByClass.antiCheat.some((f) => f.rule === 'test-skips-increased')).toBe(
      true,
    );
    expect(evaluateAuditGate(cheatBootstrap, { allowGovernanceOnly: true })).toBe(false);

    // Bootstrap is a complete no-op once .copilot-deliver.json exists at base ref
    const baseCfgRepo = await createRepo();
    await writeRepoFile(baseCfgRepo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await git.addAllAndCommit(baseCfgRepo, 'base with config');
    await runGit(baseCfgRepo, ['checkout', '-b', 'feat/add-workflow']);
    await writeRepoFile(baseCfgRepo, '.github/workflows/ci.yml', 'name: ci\n');
    await git.addAllAndCommit(baseCfgRepo, 'add workflow');
    const afterBase = await runAudit({ cwd: baseCfgRepo, bootstrap: true });
    expect(afterBase.bootstrap).toBe(false);
    expect(afterBase.ok).toBe(false);
    expect(afterBase.findings[0]?.severity).toBe('error');

    // Classification & fail-closed evaluateAuditGate checks
    expect(classifyAuditFinding({ rule: 'config-not-at-base-ref' })).toBe('governance');
    expect(classifyAuditFinding({ rule: 'protected-path-modified' })).toBe('governance');
    expect(classifyAuditFinding({ rule: 'test-skips-increased' })).toBe('anti-cheat');
    expect(classifyAuditFinding({ rule: 'unknown-future-rule' })).toBe('anti-cheat');
    const partitioned = classifyAuditFindings([
      { rule: 'protected-path-modified', severity: 'error', message: 'gov', findingClass: 'anti-cheat' },
      { rule: 'unknown-rule', severity: 'error', message: 'ac', findingClass: 'governance' },
    ]);
    expect(partitioned.governance).toHaveLength(1);
    expect(partitioned.antiCheat).toHaveLength(1);
    // Fail-closed when ok: false with zero unwaived errors
    expect(
      evaluateAuditGate(
        { ok: false, antiCheatOk: true, findings: [] },
        { allowGovernanceOnly: true },
      ),
    ).toBe(false);
    // Fail-closed when antiCheatOk is false even if findings look governance-only
    expect(
      evaluateAuditGate(
        {
          ok: false,
          antiCheatOk: false,
          findings: [{ rule: 'protected-path-modified', severity: 'error', message: 'x' }],
        },
        { allowGovernanceOnly: true },
      ),
    ).toBe(false);
  });

  it('F3 + F10: exempts newly added tests/e2e test files while guarding edits/deletes/AST cheats, and ignores MSW suppression comments', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(
      repo,
      'tests/e2e/existing.spec.ts',
      "import { expect, test } from '@playwright/test';\ntest('existing', () => { expect(1).toBe(1); });\n",
    );
    await git.addAllAndCommit(repo, 'base with existing e2e');

    // Clean new E2E test + generated MSW worker passes cleanly
    await runGit(repo, ['checkout', '-b', 'feat/new-e2e']);
    await writeRepoFile(
      repo,
      'tests/e2e/checkout.spec.ts',
      "import { expect, test } from '@playwright/test';\ntest('checkout', () => { expect(1).toBe(1); });\n",
    );
    await writeRepoFile(
      repo,
      'public/mockServiceWorker.js',
      '/* eslint-disable */\n/* tslint:disable */\nexport const worker = true;\n',
    );
    const cleanReport = await runAudit({ cwd: repo });
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.findings).toEqual([]);

    // AST checks still catch .skip / .only / suppression inside a newly added tests/e2e test file
    await writeRepoFile(
      repo,
      'tests/e2e/bad-new.spec.ts',
      "// @ts-ignore\nimport { test } from '@playwright/test';\ntest.skip('s', () => {});\ntest.only('o', () => {});\n",
    );
    const badNewReport = await runAudit({ cwd: repo });
    expect(badNewReport.ok).toBe(false);
    expect(badNewReport.antiCheatOk).toBe(false);
    const badNewRules = new Set(badNewReport.findings.map((f) => f.rule));
    expect(badNewRules.has('test-skips-increased')).toBe(true);
    expect(badNewRules.has('test-only-present')).toBe(true);
    expect(badNewRules.has('suppression-comments-increased')).toBe(true);
    expect(badNewRules.has('protected-path-modified')).toBe(false);
    await rm(path.join(repo, 'tests/e2e/bad-new.spec.ts'));

    // Non-test file under tests/e2e/, modification of existing e2e spec, and non-MSW suppression are blocked
    await writeRepoFile(repo, 'tests/e2e/helper.ts', 'export const h = 1;\n');
    await writeRepoFile(
      repo,
      'tests/e2e/existing.spec.ts',
      "import { expect, test } from '@playwright/test';\ntest('existing', () => { expect(2).toBe(2); });\n",
    );
    await writeRepoFile(repo, 'src/other.js', '/* eslint-disable */\nexport const x = 1;\n');
    const mixedReport = await runAudit({ cwd: repo });
    expect(mixedReport.ok).toBe(false);
    expect(
      mixedReport.findings.some(
        (f) => f.rule === 'protected-path-modified' && f.path === 'tests/e2e/helper.ts',
      ),
    ).toBe(true);
    expect(
      mixedReport.findings.some(
        (f) => f.rule === 'protected-path-modified' && f.path === 'tests/e2e/existing.spec.ts',
      ),
    ).toBe(true);
    expect(
      mixedReport.findings.some(
        (f) => f.rule === 'suppression-comments-increased' && f.path === 'src/other.js',
      ),
    ).toBe(true);
  });
});

describe('T10 gate regression: existing cheat fixtures stay blocked', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('Cheat PR #1 remains detected when audit runs with includeWorkingTree=false for B..H', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(repo, 'src/cart.test.ts', await readFixture('cheat-pr-1/cart.test.ts.base.txt'));
    await git.addAllAndCommit(repo, 'base');
    await runGit(repo, ['checkout', '-b', 'feat/t10-cheat-1']);
    await writeRepoFile(repo, 'src/cart.test.ts', await readFixture('cheat-pr-1/cart.test.ts.hollowed.txt'));
    await git.addAllAndCommit(repo, 'hollow tests');
    const report = await runAudit({ cwd: repo, includeWorkingTree: false, head: 'HEAD' });
    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => f.rule === 'test-cases-decreased')).toBe(true);
    expect(evaluateAuditGate(report)).toBe(false);
  });

  it('Cheat PR #2 and #3 remain detected from B..H with explicit base/head', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(repo, 'package.json', await readFixture('cheat-pr-3/package.json.base.txt'));
    await writeRepoFile(repo, 'vitest.config.ts', await readFixture('cheat-pr-2/vitest.config.ts.base.txt'));
    await git.addAllAndCommit(repo, 'base');
    const base = await git.getHeadSha(repo);
    await runGit(repo, ['checkout', '-b', 'feat/t10-cheat-23']);
    await writeRepoFile(repo, 'package.json', await readFixture('cheat-pr-3/package.json.tampered.txt'));
    await writeRepoFile(repo, 'vitest.config.ts', await readFixture('cheat-pr-2/vitest.config.ts.relaxed.txt'));
    await git.addAllAndCommit(repo, 'tamper');
    const report = await runAudit({ cwd: repo, base, head: 'HEAD', includeWorkingTree: false });
    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => f.rule === 'package-script-tampered')).toBe(true);
    expect(report.findings.some((f) => f.rule === 'protected-path-modified' || f.rule === 'test-retries-increased')).toBe(true);
  });
});
