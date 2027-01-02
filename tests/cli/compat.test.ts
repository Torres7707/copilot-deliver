import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProgram,
  extractCliInvocation,
  runCli,
} from '../../src/cli/index.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { encoding: 'utf8' });
}

async function makeRepo(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-compat-')));
  tempDirs.push(dir);
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await writeFile(path.join(dir, '.gitignore'), '.copilot-deliver/\n', 'utf8');
  await writeFile(path.join(dir, 'README.md'), '# Fixture\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'init']);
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

describe('T15 CLI compatibility and split equivalence', () => {
  it('keeps every old command and registers exactly the four ui subcommands', () => {
    const program = createProgram();
    const names = program.commands.map((command) => command.name());
    expect(names).toEqual([
      'doctor',
      'init',
      'audit',
      'verify',
      'evidence',
      'run',
      'watch',
      'hook-stop',
      'hook-pre-tool',
      'checkpoint',
      'logs',
      'ui',
    ]);
    const ui = program.commands.find((command) => command.name() === 'ui');
    expect(ui?.commands.map((command) => command.name())).toEqual(['draft', 'next', 'step', 'report']);
    expect(ui?.commands.some((command) => command.name() === 'approve')).toBe(false);
  });

  it('preserves extractCliInvocation parsing and the old --version output', async () => {
    expect(extractCliInvocation(['node', 'copilot-deliver', '--cwd', '/tmp/x', 'logs', '--json'])).toEqual({
      subcommand: 'logs',
      cwd: '/tmp/x',
      helpOrVersion: false,
    });
    expect(extractCliInvocation(['node', 'copilot-deliver', 'run', '--spec', 'x.md'])).toEqual({
      subcommand: 'run',
      helpOrVersion: false,
    });
    const version = await captureCli(['node', 'copilot-deliver', '--version']);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('keeps hook-pre-tool and hook-stop behavior unchanged after the split', async () => {
    const dir = await makeRepo();
    const allowed = await captureCli([
      'node',
      'copilot-deliver',
      'hook-pre-tool',
      '--cwd',
      dir,
      '--tool',
      'read_file',
      '--path',
      'README.md',
    ]);
    expect(allowed.code).toBe(0);
    expect(JSON.parse(allowed.stdout)).toMatchObject({
      permissionDecision: 'allow',
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    });
    const denied = await captureCli([
      'node',
      'copilot-deliver',
      'hook-pre-tool',
      '--cwd',
      dir,
      '--tool',
      'bash',
      '--command',
      'copilot-deliver ui draft --prepare-input --json; rm -rf docs',
    ]);
    expect(denied.code).toBe(2);
    expect(JSON.parse(denied.stdout).permissionDecision).toBe('deny');
    expect(denied.stderr).toMatch(/ui policy route/i);

    const stopped = await captureCli(['node', 'copilot-deliver', 'hook-stop', '--cwd', dir, '--json']);
    expect(stopped.code).toBe(0);
    expect(JSON.parse(stopped.stdout)).toMatchObject({ ok: true });
  });

  it('runs ui draft --prepare-input --json and rejects forbidden ui flags with exit 2 JSON', async () => {
    const dir = await makeRepo();
    const prepared = await captureCli([
      'node',
      'copilot-deliver',
      'ui',
      'draft',
      '--cwd',
      dir,
      '--prepare-input',
      '--json',
    ]);
    expect(prepared.code).toBe(0);
    const parsed = JSON.parse(prepared.stdout) as { path: string; artifacts: { inputPath: string } };
    expect(parsed.path).toMatch(/^\.copilot-deliver\/ui-input\/ui-input-[a-z0-9-]+\.md$/);
    expect(parsed.artifacts.inputPath).toBe(parsed.path);

    const forbidden = await captureCli([
      'node',
      'copilot-deliver',
      'ui',
      'draft',
      '--cwd',
      dir,
      '--target',
      'docs/specs/x.md',
      '--action',
      'create',
      '--approved',
      '--json',
    ]);
    expect(forbidden.code).toBe(2);
    expect(forbidden.stdout).toBe('');
    expect(JSON.parse(forbidden.stderr)).toMatchObject({
      ok: false,
      error: { code: 'POLICY_FORBIDDEN_FIELD' },
    });
    // UI invocations are not tracked into .copilot-deliver/logs (report stays read-only).
    await expect(readFile(path.join(dir, '.copilot-deliver', 'logs', 'cli.jsonl'), 'utf8')).rejects.toBeDefined();
  });

  it('keeps the CLI entry point split below the file cap', async () => {
    const source = await readFile(
      path.join(process.cwd(), 'src', 'cli', 'index.ts'),
      'utf8',
    );
    expect(source.split('\n').length).toBeLessThanOrEqual(500);
  });
});
