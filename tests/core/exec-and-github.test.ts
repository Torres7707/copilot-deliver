import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram, runCli } from '../../src/cli/index.js';
import { type CommandResult, type CommandRunner, NodeCommandRunner } from '../../src/core/exec.js';
import { GhCliGitHubClient, MockGitHubClient } from '../../src/core/github-client.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('NodeCommandRunner', () => {
  it('captures stdout, stderr, stdin, exit code, and missing binary errors', async () => {
    const runner = new NodeCommandRunner();

    const echo = await runner.run(process.execPath, [
      '-e',
      'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{process.stdout.write(d.toUpperCase());process.stderr.write("warn");});',
    ], { input: 'hello' });

    expect(echo.exitCode).toBe(0);
    expect(echo.stdout).toBe('HELLO');
    expect(echo.stderr).toBe('warn');
    expect(echo.durationMs).toBeGreaterThanOrEqual(0);

    const missing = await runner.run('nonexistent-copilot-deliver-binary-xyz', []);
    expect(missing.exitCode).toBe(127);

    const timedOut = await runner.run(
      process.execPath,
      ['-e', 'setTimeout(()=>{}, 5000)'],
      { timeoutMs: 100 },
    );
    expect(timedOut.exitCode).toBe(124);
    expect(timedOut.stderr).toContain('timed out');
  });
});

describe('MockGitHubClient', () => {
  it('tracks seeded issues, comments, PRs, and branch protection in memory', async () => {
    const client = new MockGitHubClient({
      issues: [
        {
          number: 42,
          title: 'Add export button',
          body: 'AC-1: Export CSV',
          url: 'https://github.com/example/repo/issues/42',
          labels: ['ready-for-ai'],
          state: 'open',
        },
        {
          number: 43,
          title: 'Closed issue',
          body: '',
          url: 'https://github.com/example/repo/issues/43',
          labels: ['ready-for-ai'],
          state: 'closed',
        },
      ],
    });

    expect(await client.isAuthenticated()).toBe(true);
    const labeled = await client.listIssuesByLabel('/repo', 'ready-for-ai');
    expect(labeled).toHaveLength(1);
    expect(labeled[0]?.number).toBe(42);

    const comment = await client.postIssueComment('/repo', 42, 'Need clarification');
    expect(comment.body).toBe('Need clarification');
    expect(await client.listIssueComments('/repo', 42)).toHaveLength(1);

    const pr = await client.createPullRequest({
      cwd: '/repo',
      title: 'feat: export button',
      body: 'Evidence attached',
      draft: true,
    });
    expect(pr.number).toBe(1);
    expect(pr.draft).toBe(true);
    expect((await client.getBranchProtection('/repo')).protected).toBe(false);
  });

  it('parses real numeric comment ID from gh issue comment URL in GhCliGitHubClient', async () => {
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (args[0] === 'issue' && args[1] === 'comment') {
          return {
            command: cmd,
            args,
            stdout: 'https://github.com/example/repo/issues/42#issuecomment-987654321\n',
            stderr: '',
            exitCode: 0,
            durationMs: 1,
          };
        }
        return { command: cmd, args, stdout: '{}', stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };
    const gh = new GhCliGitHubClient(fakeRunner);
    const comment = await gh.postIssueComment('/repo', 42, 'Need clarification');
    expect(comment.id).toBe('987654321');
  });
});

describe('CLI wiring', () => {
  it('registers all 12 commands on createProgram and matches package.json version and packaging contract', async () => {
    const program = createProgram();
    const names = program.commands.map((cmd) => cmd.name());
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

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string;
      scripts: Record<string, string>;
      exports: Record<string, { types: string; default: string }>;
      dependencies: Record<string, string>;
    };
    expect(program.version()).toBe(pkg.version);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.scripts.prepare).toBe('tsc -p tsconfig.build.json');
    expect(pkg.exports['.']).toEqual({
      types: './dist/index.d.ts',
      default: './dist/index.js',
    });
    expect(pkg.exports['./playwright-reporter']).toEqual({
      types: './dist/evidence/playwright-reporter.d.ts',
      default: './dist/evidence/playwright-reporter.js',
    });
    expect(pkg.dependencies['@types/node']).toBeDefined();

    const binSource = await readFile(
      path.join(repoRoot, 'src/bin/copilot-deliver.ts'),
      'utf8',
    );
    expect(binSource.startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it('returns structured JSON report for doctor --json and structured CONFIG_ERROR for invalid options', async () => {
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });

    const doctorCode = await runCli(['node', 'copilot-deliver', 'doctor', '--json']);
    expect(doctorCode).toBe(0);
    const doctorReport = JSON.parse(stdout) as { ok: boolean; modes: Array<{ id: string }> };
    expect(doctorReport.ok).toBe(true);
    expect(doctorReport.modes.map((m) => m.id)).toEqual([
      'vscode-ui',
      'vscode-agent',
      'copilot-cli',
    ]);

    let stderr = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });

    const badCode = await runCli([
      'node',
      'copilot-deliver',
      'run',
      'docs/specs/x.md',
      '--driver',
      'unknown',
      '--json',
    ]);
    expect(badCode).toBe(1);
    const parsed = JSON.parse(stderr) as { ok: boolean; error: { code: string; message: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('CONFIG_ERROR');
    // `doctor` probes the local environment (git, gh, code, copilot): give the CLI run room on a
    // loaded CI runner instead of failing at the default 5s timeout.
  }, 30_000);
});
