import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NotImplementedError } from '../../src/core/errors.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import {
  GitHubActionsRuntimeAdapter,
  LocalWorktreeRuntime,
} from '../../src/core/runtime-adapter.js';

const tempDirs: string[] = [];
const runner = new NodeCommandRunner();
const git = new ExecGitClient(runner);

async function runOrThrow(cwd: string, cmd: string, args: string[]): Promise<void> {
  const res = await runner.run(cmd, args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
}

async function createTempRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-runtime-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);

  await runOrThrow(dir, 'git', ['init', '-b', 'main']);
  await runOrThrow(dir, 'git', ['config', 'user.name', 'Test User']);
  await runOrThrow(dir, 'git', ['config', 'user.email', 'test@example.com']);
  await runOrThrow(dir, 'git', ['config', 'commit.gpgsign', 'false']);
  await writeFile(path.join(dir, '.gitignore'), '.copilot-deliver/\n', 'utf8');
  await writeFile(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  await git.addAllAndCommit(dir, 'init');
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('runtime-adapter', () => {
  it('creates, isolates, reuses, and cleans up a local worktree', async () => {
    const repo = await createTempRepo();
    const runtime = new LocalWorktreeRuntime(git);

    const first = await runtime.prepareWorkspace({
      repoRoot: repo,
      slug: 'profile-form',
      worktreeDir: '.copilot-deliver/worktrees',
      branchPrefix: 'deliver/',
    });

    expect(first.reused).toBe(false);
    expect(first.branch).toBe('deliver/profile-form');
    expect(first.baseRef).toBe('main');

    // Mutate inside worktree; main checkout stays clean.
    await writeFile(path.join(first.path, 'feature.ts'), 'export const ok = true;\n', 'utf8');
    expect(await git.getStatusPorcelain(repo)).toEqual([]);
    expect(await git.getStatusPorcelain(first.path)).toEqual(['?? feature.ts']);

    // Reusing returns the existing handle with reused: true.
    const second = await runtime.prepareWorkspace({
      repoRoot: repo,
      slug: 'profile-form',
      worktreeDir: '.copilot-deliver/worktrees',
      branchPrefix: 'deliver/',
    });
    expect(second.reused).toBe(true);
    expect(await realpath(second.path)).toBe(await realpath(first.path));

    await runtime.cleanupWorkspace(repo, first, true);
    const remaining = await git.worktreeList(repo);
    expect(remaining.some((entry) => entry.branch === 'deliver/profile-form')).toBe(false);
  });

  it('rejects unsafe workspace slugs', async () => {
    const runtime = new LocalWorktreeRuntime(git);
    await expect(
      runtime.prepareWorkspace({
        repoRoot: '/tmp',
        slug: '../escape',
        worktreeDir: '.copilot-deliver/worktrees',
        branchPrefix: 'deliver/',
      }),
    ).rejects.toThrow(/Invalid workspace slug/);
  });

  it('throws NotImplementedError from GitHubActionsRuntimeAdapter', async () => {
    const adapter = new GitHubActionsRuntimeAdapter();
    expect(adapter.kind).toBe('github-actions');

    await expect(
      adapter.prepareWorkspace({
        repoRoot: '/tmp',
        slug: 'demo',
        worktreeDir: '.copilot-deliver/worktrees',
        branchPrefix: 'deliver/',
      }),
    ).rejects.toBeInstanceOf(NotImplementedError);

    await expect(
      adapter.cleanupWorkspace('/tmp', {
        slug: 'demo',
        branch: 'deliver/demo',
        path: '/tmp/demo',
        baseRef: 'main',
        reused: false,
      }),
    ).rejects.toBeInstanceOf(NotImplementedError);
  });
});
