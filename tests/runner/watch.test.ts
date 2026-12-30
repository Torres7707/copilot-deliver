import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuditReport } from '../../src/audit/index.js';
import { MockCopilotDriver } from '../../src/core/copilot-driver.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import { MockGitHubClient } from '../../src/core/github-client.js';
import { LocalWorktreeRuntime } from '../../src/core/runtime-adapter.js';
import type { EvidenceResult } from '../../src/evidence/index.js';
import { runDelivery, runWatch } from '../../src/runner/index.js';
import type { VerifyReport } from '../../src/verify/index.js';

const tempDirs: string[] = [];
const commandRunner = new NodeCommandRunner();
const git = new ExecGitClient(commandRunner);

async function runOrThrow(cwd: string, cmd: string, args: string[]): Promise<void> {
  const res = await commandRunner.run(cmd, args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
}

async function createTempRepo(): Promise<{ repoRoot: string; initialSha: string }> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-watch-'));
  const repoRoot = await realpath(raw);
  tempDirs.push(repoRoot);

  await runOrThrow(repoRoot, 'git', ['init', '-b', 'main']);
  await runOrThrow(repoRoot, 'git', ['config', 'user.name', 'Test User']);
  await runOrThrow(repoRoot, 'git', ['config', 'user.email', 'test@example.com']);
  await runOrThrow(repoRoot, 'git', ['config', 'commit.gpgsign', 'false']);

  await writeFile(path.join(repoRoot, '.gitignore'), '.copilot-deliver/\n', 'utf8');
  await mkdir(path.join(repoRoot, 'docs/specs'), { recursive: true });
  await writeFile(
    path.join(repoRoot, 'docs/specs/_template.md'),
    '# Template\n\n- AC-1: Ignore me\n',
    'utf8',
  );
  await writeFile(path.join(repoRoot, 'docs/specs/notes.txt'), 'not a spec\n', 'utf8');

  const initialSha = await git.addAllAndCommit(repoRoot, 'init');
  return { repoRoot, initialSha };
}

function passingVerify(cwd: string): VerifyReport {
  return {
    ok: true,
    cwd,
    testsRun: 2,
    stages: [{ name: 'test', command: 'pnpm test', passed: true, exitCode: 0, durationMs: 50 }],
  };
}

function passingAudit(): AuditReport {
  return {
    ok: true,
    mode: 'enforce',
    baseRef: 'main',
    headRef: 'HEAD',
    mergeBase: 'main',
    configSource: 'default',
    activeWaivers: [],
    expiredWaivers: [],
    findings: [],
  };
}

function passingEvidence(specPath: string, commitSha: string): EvidenceResult {
  return {
    ok: true,
    manifestPath: '/tmp/evidence.json',
    markdownTable: '| AC | Status |\n| --- | --- |\n| AC-1 | VERIFIED |',
    manifest: {
      version: 1,
      specPath,
      specSlug: 'watch-spec',
      commitSha,
      generatedAt: '2026-12-30T00:00:00.000Z',
      entries: [],
      summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('runWatch', () => {
  it('discovers labeled GitHub issue and local spec (skipping _template.md) and deduplicates subsequent polls', async () => {
    const { repoRoot, initialSha } = await createTempRepo();
    await writeFile(
      path.join(repoRoot, 'docs/specs/export-csv.md'),
      '# Export CSV\n\n- AC-1: Export visible rows as CSV\n',
      'utf8',
    );
    await git.addAllAndCommit(repoRoot, 'add export spec');

    const github = new MockGitHubClient({
      issues: [
        {
          number: 7,
          title: 'Keyboard shortcuts',
          body: '# Keyboard shortcuts\n\n- AC-1: Escape closes dialog\n',
          url: 'https://github.com/example/repo/issues/7',
          labels: ['ready-for-ai'],
          state: 'open',
        },
        {
          number: 8,
          title: 'Unlabeled issue',
          body: '# Ignored\n\n- AC-1: Not labeled\n',
          url: 'https://github.com/example/repo/issues/8',
          labels: ['triage'],
          state: 'open',
        },
      ],
    });

    const driver = new MockCopilotDriver({
      handler: (opts) => {
        if (opts.agent === 'deliver-verifier') {
          return { stdout: 'Verifier approved' };
        }
        if (opts.prompt.includes('deliver-spec-seams')) {
          return { stdout: JSON.stringify({ status: 'clear', summary: 'Clear' }) };
        }
        return { stdout: 'Done' };
      },
    });
    const runtime = new LocalWorktreeRuntime(git);

    const first = await runWatch({
      cwd: repoRoot,
      once: true,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(first.ok).toBe(true);
    expect(first.iterations).toBe(1);
    expect(first.processed).toHaveLength(2);
    expect(first.processed.map((item) => item.state.slug).sort()).toEqual([
      'export-csv',
      'issue-7-keyboard-shortcuts',
    ]);
    expect(github.pullRequests).toHaveLength(2);

    const second = await runWatch({
      cwd: repoRoot,
      once: true,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(second.ok).toBe(true);
    expect(second.iterations).toBe(1);
    expect(second.processed).toHaveLength(0);
    expect(github.pullRequests).toHaveLength(2);
  });

  it('auto-resumes a paused awaiting_clarification issue once a human reply comment arrives', async () => {
    const { repoRoot, initialSha } = await createTempRepo();
    const github = new MockGitHubClient({
      issues: [
        {
          number: 15,
          title: 'Dark mode toggle',
          body: '# Dark mode toggle\n\n- AC-1: Persist selected theme\n',
          url: 'https://github.com/example/repo/issues/15',
          labels: ['ready-for-ai'],
          state: 'open',
        },
      ],
    });
    const runtime = new LocalWorktreeRuntime(git);

    const driver = new MockCopilotDriver({
      responses: [
        {
          sessionId: 'sess-watch-15',
          stdout: JSON.stringify({
            status: 'needs_clarification',
            summary: 'Confirm storage mechanism',
            questions: [
              {
                id: 'q1',
                question: 'Where should the preference persist?',
                options: [
                  { label: 'localStorage', value: 'localStorage', recommended: true },
                  { label: 'Cookie', value: 'cookie' },
                ],
              },
            ],
          }),
        },
        { stdout: JSON.stringify({ status: 'clear', summary: 'Using localStorage' }) },
        { stdout: 'Stage 1 tests' },
        { stdout: 'Stage 2 implementation' },
        { stdout: 'Verifier approved' },
      ],
    });

    const paused = await runDelivery({
      cwd: repoRoot,
      input: '#15',
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(paused.status).toBe('awaiting_clarification');

    // No human reply yet -> watch skips it cleanly.
    const idlePoll = await runWatch({
      cwd: repoRoot,
      once: true,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });
    expect(idlePoll.ok).toBe(true);
    expect(idlePoll.processed).toHaveLength(0);
    expect(github.pullRequests).toHaveLength(0);

    // Human replies after the bot's question comment.
    const existingComments = github.comments.get(15) ?? [];
    existingComments.push({
      id: 'human-reply-1',
      author: 'octocat',
      body: 'Use localStorage please.',
      createdAt: new Date().toISOString(),
    });
    github.comments.set(15, existingComments);

    const resumedPoll = await runWatch({
      cwd: repoRoot,
      once: true,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(resumedPoll.ok).toBe(true);
    expect(resumedPoll.processed).toHaveLength(1);
    expect(resumedPoll.processed[0]?.status).toBe('succeeded');
    expect(resumedPoll.processed[0]?.state.runId).toBe(paused.state.runId);
    expect(driver.calls[1]?.resumeSessionId).toBe('sess-watch-15');
    expect(driver.calls[1]?.prompt).toContain('Use localStorage please.');
    expect(github.pullRequests).toHaveLength(1);
    expect(github.pullRequests[0]?.draft).toBe(false);
  });
});
