import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient, parseNameStatusZ } from '../../src/core/git.js';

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
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-git-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);

  await runOrThrow(dir, 'git', ['init', '-b', 'main']);
  await runOrThrow(dir, 'git', ['config', 'user.name', 'Test User']);
  await runOrThrow(dir, 'git', ['config', 'user.email', 'test@example.com']);
  await runOrThrow(dir, 'git', ['config', 'commit.gpgsign', 'false']);

  await writeFile(
    path.join(dir, 'sample.txt'),
    Array.from({ length: 12 }, (_, idx) => `line ${idx + 1}: shared fixture content`).join('\n') +
      '\n',
    'utf8',
  );
  await git.addAllAndCommit(dir, 'initial commit');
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

describe('ExecGitClient', () => {
  it('parses NUL-delimited name-status entries including renames and copies', () => {
    const raw = [
      'A',
      'src/new file.ts',
      'R100',
      'tests/old name.test.ts',
      'tests/new name.test.ts',
      'M',
      'README.md',
      'C085',
      'a.ts',
      'b.ts',
      '',
    ].join('\0');

    expect(parseNameStatusZ(raw)).toEqual([
      { status: 'A', path: 'src/new file.ts' },
      {
        status: 'R',
        oldPath: 'tests/old name.test.ts',
        path: 'tests/new name.test.ts',
        similarity: 100,
      },
      { status: 'M', path: 'README.md' },
      { status: 'C', oldPath: 'a.ts', path: 'b.ts', similarity: 85 },
    ]);
  });

  it('supports repo queries, merge-base, rename-aware diffs, file reads at ref, and worktrees', async () => {
    const repo = await createTempRepo();
    const nonRepo = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-nogit-')));
    tempDirs.push(nonRepo);

    expect(await git.isGitRepo(repo)).toBe(true);
    expect(await git.isGitRepo(nonRepo)).toBe(false);
    expect(await git.getRepoRoot(repo)).toBe(repo);
    expect(await git.getCurrentBranch(repo)).toBe('main');

    const baseSha = await git.getHeadSha(repo);
    expect(baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(await git.resolveRef(repo, 'main')).toBe(baseSha);
    expect(await git.resolveRef(repo, 'refs/heads/does-not-exist')).toBeNull();

    // Create a feature branch and rename sample.txt -> renamed.txt
    await runOrThrow(repo, 'git', ['checkout', '-b', 'feat/rename']);
    await rename(path.join(repo, 'sample.txt'), path.join(repo, 'renamed.txt'));
    await writeFile(path.join(repo, 'added.txt'), 'hello\n', 'utf8');
    const headSha = await git.addAllAndCommit(repo, 'rename and add');

    expect(await git.getMergeBase(repo, 'main', 'HEAD')).toBe(baseSha);
    const diff = await git.getDiffNameStatus(repo, 'main', 'HEAD');
    expect(diff).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'R',
          oldPath: 'sample.txt',
          path: 'renamed.txt',
          similarity: 100,
        }),
        expect.objectContaining({ status: 'A', path: 'added.txt' }),
      ]),
    );

    const patch = await git.getDiffPatch(repo, 'main', 'HEAD', ['added.txt']);
    expect(patch).toContain('+hello');

    const atBase = await git.getFileAtRef(repo, 'main', 'sample.txt');
    expect(atBase).toContain('line 1: shared fixture content');
    expect(await git.getFileAtRef(repo, 'main', 'missing.txt')).toBeNull();

    // Check dirty status preserves leading space
    await writeFile(path.join(repo, 'added.txt'), 'modified\n', 'utf8');
    expect(await git.getStatusPorcelain(repo)).toEqual([' M added.txt']);
    await runOrThrow(repo, 'git', ['checkout', '--', 'added.txt']);
    expect(await git.getStatusPorcelain(repo)).toEqual([]);

    // Worktree lifecycle
    const wtRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-wt-')));
    tempDirs.push(wtRoot);
    const wtPath = path.join(wtRoot, 'child');
    await git.worktreeAdd(repo, wtPath, 'deliver/child', headSha);

    const list = await git.worktreeList(repo);
    expect(list.some((entry) => entry.branch === 'deliver/child')).toBe(true);

    await git.worktreeRemove(repo, wtPath);
    const listAfter = await git.worktreeList(repo);
    expect(listAfter.some((entry) => entry.branch === 'deliver/child')).toBe(false);
    expect(await git.getRemoteUrl(repo)).toBeNull();
  });
});
