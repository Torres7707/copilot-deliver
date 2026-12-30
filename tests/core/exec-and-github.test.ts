import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram, runCli } from '../../src/cli/index.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { MockGitHubClient } from '../../src/core/github-client.js';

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
});

describe('CLI wiring', () => {
  it('registers all 7 commands on createProgram', () => {
    const program = createProgram();
    const names = program.commands.map((cmd) => cmd.name());
    expect(names).toEqual(['doctor', 'init', 'audit', 'verify', 'evidence', 'run', 'watch']);
  });

  it('returns exit code 1 with structured JSON error for stubbed commands', async () => {
    let stderr = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });

    const code = await runCli(['node', 'copilot-deliver', 'doctor', '--json']);
    expect(code).toBe(1);
    const parsed = JSON.parse(stderr) as { ok: boolean; error: { code: string; message: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe('NOT_IMPLEMENTED');
  });
});
