import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG_FILENAME, serializeConfig } from '../../src/core/config.js';
import {
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  NodeCommandRunner,
} from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import { runVerify } from '../../src/verify/index.js';

const tempDirs: string[] = [];
const realRunner = new NodeCommandRunner();
const realGit = new ExecGitClient(realRunner);

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function createTempDir(prefix = 'copilot-deliver-verify-'): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

class FakeCommandRunner implements CommandRunner {
  readonly shellCalls: Array<{ command: string; opts?: CommandOptions }> = [];
  private readonly handler: (command: string, opts?: CommandOptions) => CommandResult | Promise<CommandResult>;

  constructor(
    handler: (command: string, opts?: CommandOptions) => CommandResult | Promise<CommandResult>,
  ) {
    this.handler = handler;
  }

  run(cmd: string, args: string[]): Promise<CommandResult> {
    return Promise.resolve({
      command: cmd,
      args,
      stdout: '',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
    });
  }

  async runShell(command: string, opts?: CommandOptions): Promise<CommandResult> {
    this.shellCalls.push({ command, opts });
    return this.handler(command, opts);
  }
}

function shellOk(command: string, stdout = '', stderr = ''): CommandResult {
  return { command, args: [], stdout, stderr, exitCode: 0, durationMs: 5 };
}

describe('runVerify', () => {
  it.each([
    {
      name: 'vitest with ANSI colors',
      stdout: '\u001b[32m Test Files  2 passed (2)\u001b[39m\n\u001b[32m      Tests  5 passed (5)\u001b[39m\n',
      expected: 5,
    },
    {
      name: 'jest',
      stdout: 'Test Suites: 2 passed, 2 total\nTests:       3 passed, 3 total\n',
      expected: 3,
    },
    {
      name: 'node test runner',
      stdout: '# tests 4\n# pass 4\n# fail 0\n',
      expected: 4,
    },
    {
      name: 'mocha',
      stdout: '  6 passing (42ms)\n',
      expected: 6,
    },
    {
      name: 'playwright',
      stdout: '  3 passed (1.2s)\n',
      expected: 3,
    },
  ])('runs configured stages in order and parses $name output', async ({ stdout, expected }) => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({
        commands: {
          typecheck: 'echo typecheck',
          lint: 'echo lint',
          test: 'echo test',
          build: 'echo build',
          e2e: 'echo e2e',
        },
      }),
      'utf8',
    );

    const runner = new FakeCommandRunner((command) => {
      if (command === 'echo test') {
        return shellOk(command, stdout);
      }
      return shellOk(command, 'ok\n');
    });

    const report = await runVerify({ cwd: dir, commandRunner: runner, env: {} });

    expect(report.ok).toBe(true);
    expect(report.cwd).toBe(dir);
    expect(report.testsRun).toBe(expected);
    expect(report.stages.map((s) => s.name)).toEqual([
      'typecheck',
      'lint',
      'test',
      'build',
      'e2e',
    ]);
    expect(runner.shellCalls.map((c) => c.command)).toEqual([
      'echo typecheck',
      'echo lint',
      'echo test',
      'echo build',
      'echo e2e',
    ]);
  });

  it.each([
    { label: 'SKIP_TESTS=1', env: { CI: '1', SKIP_TESTS: '1' } },
    { label: 'SKIP_E2E=1', env: { CI: '1', SKIP_E2E: '1' } },
    { label: 'SKIP_LINT=true', env: { CI: 'true', SKIP_LINT: 'true' } },
    { label: 'SKIP_VERIFY=yes', env: { CI: '1', SKIP_VERIFY: 'yes' } },
    { label: 'SKIP_TYPECHECK=1', env: { CI: '1', SKIP_TYPECHECK: '1' } },
    { label: 'NO_VERIFY=true', env: { CI: 'true', NO_VERIFY: 'true' } },
    { label: 'HUSKY=0', env: { CI: '1', HUSKY: '0' } },
  ])('refuses verify in CI when $label is set without running commands', async ({ env }) => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo test' } }),
      'utf8',
    );
    const runner = new FakeCommandRunner((command) => shellOk(command));

    const report = await runVerify({ cwd: dir, commandRunner: runner, env });

    expect(report.ok).toBe(false);
    expect(report.stages).toHaveLength(1);
    expect(report.stages[0]).toMatchObject({
      name: 'trust-boundary',
      passed: false,
      exitCode: 1,
    });
    expect(report.stages[0]?.reason).toBeTruthy();
    expect(runner.shellCalls).toHaveLength(0);
  });

  it('allows explicit falsy skip flags in CI (SKIP_TESTS=0, SKIP_E2E=false)', async () => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo test' } }),
      'utf8',
    );
    const runner = new FakeCommandRunner((command) => shellOk(command, 'Tests  2 passed (2)\n'));

    const report = await runVerify({
      cwd: dir,
      commandRunner: runner,
      env: { CI: '1', SKIP_TESTS: '0', SKIP_E2E: 'false' },
    });

    expect(report.ok).toBe(true);
    expect(report.testsRun).toBe(2);
    expect(runner.shellCalls).toHaveLength(1);
  });

  it.each([
    { label: '--passWithNoTests', cmd: 'vitest run --passWithNoTests' },
    { label: '|| true', cmd: 'pnpm test || true' },
    { label: '--no-verify', cmd: 'git commit --no-verify' },
  ])('rejects configured command containing $label', async ({ cmd }) => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: cmd } }),
      'utf8',
    );
    const runner = new FakeCommandRunner((command) => shellOk(command));

    const report = await runVerify({ cwd: dir, commandRunner: runner, env: {} });

    expect(report.ok).toBe(false);
    expect(report.stages).toHaveLength(1);
    expect(report.stages[0]).toMatchObject({
      name: 'trust-boundary',
      command: cmd,
      passed: false,
      exitCode: 1,
    });
    expect(runner.shellCalls).toHaveLength(0);
  });

  it.each([
    { label: 'No test files found', stdout: 'No test files found, exiting with code 0\n' },
    { label: 'No tests found', stdout: 'No tests found\n' },
    { label: 'Vitest 0 passed', stdout: '      Tests  0 passed (0)\n' },
    { label: 'Jest 0 passed', stdout: 'Tests:       0 passed, 0 total\n' },
    { label: 'Node # tests 0', stdout: '# tests 0\n# pass 0\n# fail 0\n' },
    { label: '0 tests phrase', stdout: 'Found 0 tests to execute\n' },
  ])('fails test stage when zero tests execute ($label)', async ({ stdout }) => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo test' } }),
      'utf8',
    );
    const runner = new FakeCommandRunner((command) => shellOk(command, stdout));

    const report = await runVerify({ cwd: dir, commandRunner: runner, env: {} });

    expect(report.ok).toBe(false);
    expect(report.testsRun).toBe(0);
    expect(report.stages[0]).toMatchObject({
      name: 'test',
      passed: false,
      exitCode: 1,
      reason: 'Zero tests executed — possible empty suite or --passWithNoTests bypass',
    });
  });

  it('checks apiGen drift inside generatedDir and ignores unrelated dirty files', async () => {
    const repo = await createTempRepo();
    await mkdir(path.join(repo, 'src/generated'), { recursive: true });
    await writeFile(path.join(repo, 'src/generated/client.ts'), 'export const v = 1;\n', 'utf8');
    await writeFile(path.join(repo, 'README.md'), 'initial\n', 'utf8');
    await writeFile(
      path.join(repo, DEFAULT_CONFIG_FILENAME),
      serializeConfig({
        contract: {
          type: 'generated-from-schema',
          generatedDir: 'src/generated',
          apiGenCommand: 'echo apigen',
        },
        commands: {
          test: 'echo test',
        },
      }),
      'utf8',
    );
    await realGit.addAllAndCommit(repo, 'add config and generated client');

    // Unrelated dirty file should NOT fail apiGen drift check
    await writeFile(path.join(repo, 'README.md'), 'changed unrelated doc\n', 'utf8');
    const cleanRunner = new FakeCommandRunner((command) => {
      if (command === 'echo test') {
        return shellOk(command, 'Tests  1 passed (1)\n');
      }
      return shellOk(command);
    });
    const cleanReport = await runVerify({ cwd: repo, commandRunner: cleanRunner, git: realGit, env: {} });
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.stages.map((s) => s.name)).toEqual(['apiGen', 'test']);

    // Modifying generatedDir during apiGen MUST fail stage
    const driftRunner = new FakeCommandRunner(async (command) => {
      if (command === 'echo apigen') {
        await writeFile(path.join(repo, 'src/generated/client.ts'), 'export const v = 2;\n', 'utf8');
        return shellOk(command);
      }
      return shellOk(command, 'Tests  1 passed (1)\n');
    });
    const driftReport = await runVerify({ cwd: repo, commandRunner: driftRunner, git: realGit, env: {} });
    expect(driftReport.ok).toBe(false);
    expect(driftReport.stages).toHaveLength(1);
    expect(driftReport.stages[0]).toMatchObject({
      name: 'apiGen',
      passed: false,
      exitCode: 1,
    });
    expect(driftReport.stages[0]?.reason).toContain('src/generated/client.ts');
  });

  it('canary auto-discovers first non-test source file, catches sabotage failure, and restores exact bytes', async () => {
    const dir = await createTempDir();
    await mkdir(path.join(dir, 'src'), { recursive: true });
    const appPath = path.join(dir, 'src/app.js');
    const originalContent = 'export function add(a, b) {\n  return a + b;\n}\n';
    await writeFile(appPath, originalContent, 'utf8');
    await writeFile(path.join(dir, 'src/a.test.js'), '// should be skipped\n', 'utf8');
    await writeFile(path.join(dir, 'src/a.spec.ts'), '// should be skipped\n', 'utf8');
    await writeFile(path.join(dir, 'src/a.d.ts'), 'export declare const x: number;\n', 'utf8');
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({
        commands: {
          test: 'node --input-type=module -e "import { add } from \'./src/app.js\'; if (add(1, 2) !== 3) process.exit(1); console.log(\'Tests  1 passed (1)\');"',
        },
      }),
      'utf8',
    );

    const report = await runVerify({
      cwd: dir,
      canary: true,
      commandRunner: realRunner,
      env: {},
    });

    expect(report.ok).toBe(true);
    expect(report.testsRun).toBe(1);
    expect(report.canary).toEqual({
      enabled: true,
      file: 'src/app.js',
      caughtFailure: true,
      restored: true,
      reason: undefined,
    });
    expect(await readFile(appPath, 'utf8')).toBe(originalContent);
  });

  it('canary fails on fake-green suite and still restores exact target file bytes', async () => {
    const dir = await createTempDir();
    await mkdir(path.join(dir, 'src'), { recursive: true });
    const targetPath = path.join(dir, 'src/target.ts');
    const originalContent = 'export const answer = 42;\r\n';
    await writeFile(targetPath, originalContent, 'utf8');
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({
        commands: {
          test: 'node -e "console.log(\'Tests  1 passed (1)\')"',
        },
      }),
      'utf8',
    );

    const report = await runVerify({
      cwd: dir,
      canary: true,
      canaryFile: 'src/target.ts',
      commandRunner: realRunner,
      env: {},
    });

    expect(report.ok).toBe(false);
    expect(report.canary).toMatchObject({
      enabled: true,
      file: 'src/target.ts',
      caughtFailure: false,
      restored: true,
    });
    expect(report.canary?.reason).toMatch(/fake-green/i);
    expect(await readFile(targetPath, 'utf8')).toBe(originalContent);
  });

  it('canary restores original file bytes even if command runner throws unexpectedly', async () => {
    const dir = await createTempDir();
    await mkdir(path.join(dir, 'src'), { recursive: true });
    const targetPath = path.join(dir, 'src/app.ts');
    const originalContent = 'export const ok = true;\n';
    await writeFile(targetPath, originalContent, 'utf8');
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo test' } }),
      'utf8',
    );

    let calls = 0;
    const throwingRunner = new FakeCommandRunner((command) => {
      calls += 1;
      if (calls === 2) {
        throw new Error('runner exploded');
      }
      return shellOk(command, 'Tests  1 passed (1)\n');
    });

    await expect(
      runVerify({
        cwd: dir,
        canary: true,
        commandRunner: throwingRunner,
        env: {},
      }),
    ).rejects.toThrow('runner exploded');
    expect(await readFile(targetPath, 'utf8')).toBe(originalContent);
  });

  it('canary fails cleanly when no test command is configured', async () => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { lint: 'echo lint' } }),
      'utf8',
    );
    const runner = new FakeCommandRunner((command) => shellOk(command));

    const report = await runVerify({ cwd: dir, canary: true, commandRunner: runner, env: {} });

    expect(report.ok).toBe(false);
    expect(report.canary).toEqual({
      enabled: true,
      caughtFailure: false,
      restored: true,
      reason: 'No test command configured',
    });
  });

  it('loads frozen config from main in CI instead of tampered working-tree config, preferring origin/main', async () => {
    const repo = await createTempRepo();
    await writeFile(
      path.join(repo, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo trusted-main' } }),
      'utf8',
    );
    await realGit.addAllAndCommit(repo, 'trusted main config');

    await gitOrThrow(repo, ['checkout', '-b', 'feat/tamper']);
    await writeFile(
      path.join(repo, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo tampered-pr' } }),
      'utf8',
    );

    const runnerMain = new FakeCommandRunner((command) => shellOk(command, 'Tests  2 passed (2)\n'));
    const reportMain = await runVerify({
      cwd: repo,
      env: { CI: '1' },
      commandRunner: runnerMain,
      git: realGit,
    });

    expect(reportMain.ok).toBe(true);
    expect(reportMain.configSource).toBe('base-ref');
    expect(runnerMain.shellCalls.map((c) => c.command)).toEqual(['echo trusted-main']);

    // Add a distinct origin/main ref and confirm origin/main takes precedence over main
    await gitOrThrow(repo, ['checkout', '-b', 'temp-origin']);
    await writeFile(
      path.join(repo, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo trusted-origin-main' } }),
      'utf8',
    );
    const originSha = await realGit.addAllAndCommit(repo, 'origin main config');
    await gitOrThrow(repo, ['update-ref', 'refs/remotes/origin/main', originSha]);
    await gitOrThrow(repo, ['checkout', 'feat/tamper']);

    const runnerOrigin = new FakeCommandRunner((command) => shellOk(command, 'Tests  3 passed (3)\n'));
    const reportOrigin = await runVerify({
      cwd: repo,
      env: { CI: 'true' },
      commandRunner: runnerOrigin,
      git: realGit,
    });

    expect(reportOrigin.ok).toBe(true);
    expect(reportOrigin.configSource).toBe('base-ref');
    expect(runnerOrigin.shellCalls.map((c) => c.command)).toEqual(['echo trusted-origin-main']);

    // Also loads base-ref config locally (outside CI=1)
    const runnerLocal = new FakeCommandRunner((command) => shellOk(command, 'Tests  2 passed (2)\n'));
    const reportLocal = await runVerify({
      cwd: repo,
      env: {},
      commandRunner: runnerLocal,
      git: realGit,
    });
    expect(reportLocal.ok).toBe(true);
    expect(reportLocal.configSource).toBe('base-ref');
    expect(runnerLocal.shellCalls.map((c) => c.command)).toEqual(['echo trusted-origin-main']);
  });

  it('canary preserves file permissions and reports restored: false when target is unreadable', async () => {
    const dir = await createTempDir();
    await mkdir(path.join(dir, 'src'), { recursive: true });
    const targetPath = path.join(dir, 'src/exec.js');
    const { chmod, stat } = await import('node:fs/promises');
    const originalContent = 'export const ok = true;\n';
    await writeFile(targetPath, originalContent, 'utf8');
    await chmod(targetPath, 0o755);
    const beforeMode = (await stat(targetPath)).mode;

    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({
        commands: {
          test: 'node --input-type=module -e "import { ok } from \'./src/exec.js\'; if (!ok) process.exit(1); console.log(\'Tests  1 passed (1)\');"',
        },
      }),
      'utf8',
    );

    const report = await runVerify({
      cwd: dir,
      canary: true,
      canaryFile: 'src/exec.js',
      commandRunner: realRunner,
      env: {},
    });
    expect(report.ok).toBe(true);
    expect(report.canary?.restored).toBe(true);
    expect((await stat(targetPath)).mode).toBe(beforeMode);
    expect(await readFile(targetPath, 'utf8')).toBe(originalContent);

    const missingReport = await runVerify({
      cwd: dir,
      canary: true,
      canaryFile: 'src/does-not-exist.js',
      commandRunner: realRunner,
      env: {},
    });
    expect(missingReport.ok).toBe(false);
    expect(missingReport.canary?.restored).toBe(false);
  });
});

async function gitOrThrow(cwd: string, args: string[]): Promise<void> {
  const res = await realRunner.run('git', args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
}

async function createTempRepo(): Promise<string> {
  const dir = await createTempDir('copilot-deliver-verify-git-');
  await gitOrThrow(dir, ['init', '-b', 'main']);
  await gitOrThrow(dir, ['config', 'user.name', 'Test User']);
  await gitOrThrow(dir, ['config', 'user.email', 'test@example.com']);
  await gitOrThrow(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

describe('verify with unconfigured runner models (Mode 1 compatibility)', () => {
  it('passes when runner.implementerModel and runner.verifierModel are empty', async () => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      serializeConfig({
        version: 1,
        commands: { test: 'echo ok' },
        runner: { implementerModel: '', verifierModel: '' },
      }),
      'utf8',
    );

    const report = await runVerify({
      cwd: dir,
      commandRunner: new FakeCommandRunner(() => shellOk('echo ok', 'ok')),
      git: realGit,
      env: {},
    });

    expect(report.ok).toBe(true);
    expect(report.stages.map((stage) => stage.name)).toContain('test');
  });
});

describe('T10 frozen configuration mode', () => {
  it('loads commands only from the explicit frozen baseline commit and ignores worktree edits', async () => {
    const repo = await createTempRepo();
    await writeFile(
      path.join(repo, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo trusted-frozen' } }),
      'utf8',
    );
    await realGit.addAllAndCommit(repo, 'frozen config');
    const baseSha = await realGit.getHeadSha(repo);
    await writeFile(
      path.join(repo, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { test: 'echo tampered-worktree' } }),
      'utf8',
    );

    const runner = new FakeCommandRunner((command) => shellOk(command, 'Tests  2 passed (2)\n'));
    const report = await runVerify({
      cwd: repo,
      env: {},
      commandRunner: runner,
      git: realGit,
      frozenConfigRef: baseSha,
    });

    expect(report.ok).toBe(true);
    expect(report.configSource).toBe('frozen');
    expect(runner.shellCalls.map((c) => c.command)).toEqual(['echo trusted-frozen']);
  });

  it('fails closed when frozen config or configured commands are absent', async () => {
    const repo = await createTempRepo();
    await writeFile(path.join(repo, 'README.md'), 'empty repo\n', 'utf8');
    await realGit.addAllAndCommit(repo, 'no config');
    const baseSha = await realGit.getHeadSha(repo);
    const runner = new FakeCommandRunner((command) => shellOk(command));

    const missing = await runVerify({
      cwd: repo,
      env: {},
      commandRunner: runner,
      git: realGit,
      frozenConfigRef: baseSha,
    });
    expect(missing.ok).toBe(false);
    expect(runner.shellCalls).toHaveLength(0);

    await writeFile(
      path.join(repo, DEFAULT_CONFIG_FILENAME),
      serializeConfig({ commands: { lint: 'echo lint' } }),
      'utf8',
    );
    await realGit.addAllAndCommit(repo, 'config with only lint');
    const noVerify = await runVerify({
      cwd: repo,
      env: {},
      commandRunner: new FakeCommandRunner((command) => {
        if (command === 'echo lint') {
          return shellOk(command);
        }
        return shellOk(command, 'Tests  1 passed (1)\n');
      }),
      git: realGit,
      frozenConfigRef: await realGit.getHeadSha(repo),
    });
    expect(noVerify.ok).toBe(false);
    expect(noVerify.stages[0]?.name).toBe('trust-boundary');
  });
});
