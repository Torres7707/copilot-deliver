import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { loadRollbackManifest } from '../../src/init/upgrade.js';

const tempDirs: string[] = [];
const originalLogEnv = process.env.COPILOT_DELIVER_LOG;

beforeEach(() => {
  process.env.COPILOT_DELIVER_LOG = '0';
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalLogEnv === undefined) {
    delete process.env.COPILOT_DELIVER_LOG;
  } else {
    process.env.COPILOT_DELIVER_LOG = originalLogEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeProject(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-cli-upgrade-')));
  tempDirs.push(dir);
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'cli-upgrade-app' }), 'utf8');
  return dir;
}

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

async function collectFiles(cwd: string, dir = cwd): Promise<string[]> {
  const collected: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectFiles(cwd, full)));
    } else if (entry.isFile()) {
      collected.push(path.relative(cwd, full).split(path.sep).join('/'));
    }
  }
  return collected.sort();
}

async function snapshotFiles(cwd: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for (const relPath of await collectFiles(cwd)) {
    snapshot[relPath] = await readFile(path.join(cwd, relPath), 'utf8');
  }
  return snapshot;
}

interface CliInitPayload {
  ok: boolean;
  dryRun: boolean;
  plan: {
    cwd: string;
    hasPackageJson: boolean;
    actions: Array<{ path: string; action: string; reason: string; content?: string }>;
    preservedCustomSkills: string[];
    warnings: string[];
  };
  writtenFiles: string[];
  skippedFiles: string[];
}

describe('CLI init --upgrade/--rollback wiring', () => {
  it('init --upgrade --dry-run --json shows the planned diff and writes nothing', async () => {
    const cwd = await makeProject();
    const result = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--dry-run',
      '--json',
    ]);

    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout) as CliInitPayload;
    expect(payload.ok).toBe(true);
    expect(payload.dryRun).toBe(true);
    expect(payload.writtenFiles).toEqual([]);
    expect(payload.plan.actions.length).toBeGreaterThan(0);

    const planned = payload.plan.actions.filter((action) => action.action !== 'skip');
    expect(planned.length).toBeGreaterThan(0);
    const grillSpec = payload.plan.actions.find(
      (action) => action.path === '.github/skills/grill-spec/SKILL.md',
    );
    expect(grillSpec?.action).toBe('create');
    expect(grillSpec?.content).toContain('name: grill-spec');

    expect((await readdir(cwd)).sort()).toEqual(['package.json']);
    expect(await loadRollbackManifest(cwd)).toBeNull();
  });

  it('init --upgrade --yes --json applies the upgrade, records rollback and replans zero diff', async () => {
    const cwd = await makeProject();
    const applied = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--yes',
      '--json',
    ]);

    expect(applied.code).toBe(0);
    const payload = JSON.parse(applied.stdout) as CliInitPayload;
    expect(payload.ok).toBe(true);
    expect(payload.dryRun).toBe(false);
    expect(payload.writtenFiles.length).toBeGreaterThan(0);
    expect(payload.writtenFiles).toContain('.github/skills/grill-spec/SKILL.md');

    const manifest = await loadRollbackManifest(cwd);
    expect(manifest).not.toBeNull();
    expect((manifest ?? []).map((entry) => entry.path).sort()).toEqual(
      [...payload.writtenFiles].sort(),
    );
    expect(
      await readFile(path.join(cwd, '.github', 'skills', 'grill-spec', 'SKILL.md'), 'utf8'),
    ).toContain('name: grill-spec');

    const second = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--dry-run',
      '--json',
    ]);
    expect(second.code).toBe(0);
    const replanned = JSON.parse(second.stdout) as CliInitPayload;
    expect(replanned.ok).toBe(true);
    expect(replanned.dryRun).toBe(true);
    expect(replanned.writtenFiles).toEqual([]);
    expect(replanned.plan.actions.filter((action) => action.action !== 'skip')).toEqual([]);
  });

  it('init --rollback --yes --json restores the prior state and reports changed files', async () => {
    const cwd = await makeProject();
    await writeFile(path.join(cwd, '.gitignore'), 'node_modules/\n', 'utf8');
    const before = await snapshotFiles(cwd);

    const applied = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--yes',
      '--json',
    ]);
    expect(applied.code).toBe(0);
    const upgraded = JSON.parse(applied.stdout) as CliInitPayload;
    expect(upgraded.writtenFiles).toContain('.gitignore');
    expect(await readFile(path.join(cwd, '.gitignore'), 'utf8')).toContain('.copilot-deliver/');

    const rolled = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--rollback',
      '--yes',
      '--json',
    ]);
    expect(rolled.code).toBe(0);
    const payload = JSON.parse(rolled.stdout) as CliInitPayload;
    expect(payload.ok).toBe(true);
    expect(payload.dryRun).toBe(false);
    expect([...payload.writtenFiles].sort()).toEqual([...upgraded.writtenFiles].sort());
    expect(payload.writtenFiles).toContain('.github/skills/grill-spec/SKILL.md');
    expect(payload.writtenFiles).toContain('.gitignore');

    expect(await snapshotFiles(cwd)).toEqual(before);
    expect(await loadRollbackManifest(cwd)).toBeNull();
  });

  it('refuses init --upgrade --rollback with exit 1', async () => {
    const cwd = await makeProject();
    const text = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--rollback',
    ]);
    expect(text.code).toBe(1);
    expect(text.stdout).toBe('');
    expect(text.stderr).toContain('--upgrade and --rollback cannot be combined.');

    const json = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--rollback',
      '--json',
    ]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stderr)).toEqual({
      ok: false,
      error: {
        code: 'CONFIG_ERROR',
        message: '--upgrade and --rollback cannot be combined.',
      },
    });
    expect((await readdir(cwd)).sort()).toEqual(['package.json']);
  });

  it('formats human-readable upgrade and rollback summaries', async () => {
    const cwd = await makeProject();
    const preview = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--dry-run',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain('copilot-deliver upgrade preview');
    expect(preview.stdout).toMatch(/\+ CREATE\s+\.github\/skills\/grill-spec\/SKILL\.md/);
    expect(preview.stdout).toContain('Apply with: copilot-deliver init --upgrade --yes');

    const applied = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--yes',
    ]);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain('Applied 20 upgrade action(s) (0 skipped).');
    expect(applied.stdout).toContain('Rollback manifest recorded');

    const rolled = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--rollback',
      '--yes',
    ]);
    expect(rolled.code).toBe(0);
    expect(rolled.stdout).toContain('Rolled back 20 file(s).');
    expect(rolled.stdout).toContain('.github/skills/grill-spec/SKILL.md');
  });

  it('refuses init --upgrade --yes with exit 1 on blocking hazards and writes nothing', async () => {
    const cwd = await makeProject();
    await mkdir(path.join(cwd, '.vscode'), { recursive: true });
    await writeFile(
      path.join(cwd, '.vscode', 'settings.json'),
      JSON.stringify({ 'chat.tools.terminal.autoApprove': { 'rm -rf': true } }),
      'utf8',
    );
    const before = await snapshotFiles(cwd);

    const json = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--yes',
      '--json',
    ]);
    expect(json.code).toBe(1);
    const payload = JSON.parse(json.stdout) as CliInitPayload;
    expect(payload.ok).toBe(false);
    expect(payload.writtenFiles).toEqual([]);
    expect(payload.plan.warnings.join('\n')).toMatch(/overbroad-allow/u);
    expect(await snapshotFiles(cwd)).toEqual(before);

    const text = await captureCli([
      'node',
      'copilot-deliver',
      'init',
      '--cwd',
      cwd,
      '--upgrade',
      '--yes',
    ]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('Aborted upgrade');
    expect(text.stdout).toContain('overbroad-allow');
    expect(await snapshotFiles(cwd)).toEqual(before);
  });
});
