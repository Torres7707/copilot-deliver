import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import { assertSafeWhitelistPath, commitUiRun, createUiCommitIo } from '../../src/ui/commit.js';
import { createUiRunState } from '../../src/ui/store.js';

const execFileAsync = promisify(execFile);

const SCOPE = 's-0123456789abcdef';
const RUN_ID = 'run-01J-t13-commit';
const STATE_DIR = '.copilot-deliver/state';
const MESSAGE = `deliver(order-export): ${RUN_ID}`;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return result.stdout;
}

async function writeRepoFile(root: string, rel: string, content: string): Promise<void> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

interface CommitFixture {
  root: string;
  baseSha: string;
  runId: string;
  scope: string;
  stateDir: string;
}

async function createCommitFixture(options?: {
  phase?: 'pending_commit' | 'stage2';
}): Promise<CommitFixture> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t13-commit-'));
  const root = await realpath(raw);
  tempDirs.push(root);
  await git(root, ['init', '-q', '-b', 'deliver/order-export']);
  await git(root, ['config', 'user.email', 'test@example.com']);
  await git(root, ['config', 'user.name', 'Test User']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeRepoFile(root, '.gitignore', '.copilot-deliver/\n');
  await writeRepoFile(root, 'docs/specs/order-export.md', '# Order Export\n');
  await writeRepoFile(root, 'src/a.ts', 'export const a = 1;\n');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'base']);
  const baseSha = (await git(root, ['rev-parse', 'HEAD'])).trim();

  await createUiRunState({
    repoRoot: root,
    stateDir: STATE_DIR,
    scope: SCOPE,
    seed: {
      runId: RUN_ID,
      slug: 'order-export',
      input: 'docs/specs/order-export.md',
      origin: 'ui_trusted',
      specDigest: { path: 'docs/specs/order-export.md', sha256: 'a'.repeat(64) },
      specPath: 'docs/specs/order-export.md',
      phase: options?.phase ?? 'pending_commit',
      baseSha,
      startHead: baseSha,
      branch: 'deliver/order-export',
      now: '2027-01-01T00:00:00.000Z',
    },
  });
  return { root, baseSha, runId: RUN_ID, scope: SCOPE, stateDir: STATE_DIR };
}

describe('T13 whitelist commit', { timeout: 30_000 }, () => {
  it('commits only the approved whitelist and reads the actual commit and tree', async () => {
    const fixture = await createCommitFixture();
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');
    await writeRepoFile(fixture.root, 'src/unrelated.ts', 'export const u = 1;\n');

    const outcome = await commitUiRun({
      repoRoot: fixture.root,
      runId: fixture.runId,
      scope: fixture.scope,
      stateDir: fixture.stateDir,
      whitelist: ['src/a.ts'],
      message: MESSAGE,
    });

    expect(outcome.committed).toBe(true);
    expect(outcome.replayed).toBe(false);
    expect(outcome.commitSha).toBe((await git(fixture.root, ['rev-parse', 'HEAD'])).trim());
    expect(outcome.changedPaths).toEqual(['src/a.ts']);
    expect(outcome.state.phase).toBe('stage3');
    expect(outcome.state.expectedHead).toBe(outcome.commitSha);
    expect(outcome.state.tree).toBe(outcome.treeSha);

    const committed = await git(fixture.root, ['show', '--name-only', '--format=', 'HEAD']);
    expect(committed).toContain('src/a.ts');
    expect(committed).not.toContain('src/unrelated.ts');
  });

  it('refuses foreign staged files and creates no commit', async () => {
    const fixture = await createCommitFixture();
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');
    await writeRepoFile(fixture.root, 'src/foreign.ts', 'export const f = 1;\n');
    await git(fixture.root, ['add', 'src/foreign.ts']);

    await expect(
      commitUiRun({
        repoRoot: fixture.root,
        runId: fixture.runId,
        scope: fixture.scope,
        stateDir: fixture.stateDir,
        whitelist: ['src/a.ts'],
        message: MESSAGE,
      }),
    ).rejects.toMatchObject({ reasonCode: 'FOREIGN_STAGED_FILES', exitCode: 2 });

    expect((await git(fixture.root, ['rev-parse', 'HEAD'])).trim()).toBe(fixture.baseSha);
  });

  it('refuses a commit whose hook mutated the tree', async () => {
    const fixture = await createCommitFixture();
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');
    const hookPath = path.join(fixture.root, '.git', 'hooks', 'pre-commit');
    await writeFile(
      hookPath,
      '#!/bin/sh\necho tampered > tampered.txt\ngit add tampered.txt\n',
      'utf8',
    );
    await chmod(hookPath, 0o755);

    await expect(
      commitUiRun({
        repoRoot: fixture.root,
        runId: fixture.runId,
        scope: fixture.scope,
        stateDir: fixture.stateDir,
        whitelist: ['src/a.ts'],
        message: MESSAGE,
      }),
    ).rejects.toMatchObject({ reasonCode: 'COMMIT_REFUSED', exitCode: 2 });
  });

  it('refuses a refused git signing and keeps the run in pending_commit', async () => {
    const fixture = await createCommitFixture();
    await git(fixture.root, ['config', 'commit.gpgsign', 'true']);
    await git(fixture.root, ['config', 'gpg.program', '/nonexistent-gpg-binary']);
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');

    await expect(
      commitUiRun({
        repoRoot: fixture.root,
        runId: fixture.runId,
        scope: fixture.scope,
        stateDir: fixture.stateDir,
        whitelist: ['src/a.ts'],
        message: MESSAGE,
      }),
    ).rejects.toMatchObject({ reasonCode: 'COMMIT_REFUSED', exitCode: 2 });

    expect((await git(fixture.root, ['rev-parse', 'HEAD'])).trim()).toBe(fixture.baseSha);
  });

  it('recovers a commit made before a crash instead of repeating it', async () => {
    const fixture = await createCommitFixture();
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');
    await git(fixture.root, ['add', 'src/a.ts']);
    await git(fixture.root, ['commit', '-q', '-m', MESSAGE]);
    const committedSha = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
    const countBefore = (await git(fixture.root, ['rev-list', '--count', 'HEAD'])).trim();

    const outcome = await commitUiRun({
      repoRoot: fixture.root,
      runId: fixture.runId,
      scope: fixture.scope,
      stateDir: fixture.stateDir,
      whitelist: ['src/a.ts'],
      message: MESSAGE,
      parentSha: fixture.baseSha,
    });

    expect(outcome.committed).toBe(true);
    expect(outcome.replayed).toBe(true);
    expect(outcome.commitSha).toBe(committedSha);
    expect((await git(fixture.root, ['rev-list', '--count', 'HEAD'])).trim()).toBe(countBefore);
    expect(outcome.state.phase).toBe('stage3');
  });

  it('refuses a commit whose parent is not the reviewed HEAD', async () => {
    const fixture = await createCommitFixture();
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');

    await expect(
      commitUiRun({
        repoRoot: fixture.root,
        runId: fixture.runId,
        scope: fixture.scope,
        stateDir: fixture.stateDir,
        whitelist: ['src/a.ts'],
        message: MESSAGE,
        parentSha: 'b'.repeat(40),
      }),
    ).rejects.toMatchObject({ reasonCode: 'COMMIT_REFUSED', exitCode: 2 });
    expect((await git(fixture.root, ['rev-parse', 'HEAD'])).trim()).toBe(fixture.baseSha);
  });

  it('rejects tree-root whitelist paths without staging anything', async () => {
    const fixture = await createCommitFixture();
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');
    await writeRepoFile(fixture.root, 'src/unrelated.ts', 'export const u = 1;\n');

    for (const candidate of ['.', './']) {
      expect(() => assertSafeWhitelistPath(candidate)).toThrowError(
        `Unsafe commit whitelist path: "${candidate}"`,
      );
      await expect(
        commitUiRun({
          repoRoot: fixture.root,
          runId: fixture.runId,
          scope: fixture.scope,
          stateDir: fixture.stateDir,
          whitelist: [candidate],
          message: MESSAGE,
        }),
      ).rejects.toMatchObject({ reasonCode: 'UNSAFE_PATH', exitCode: 2 });
    }

    expect((await git(fixture.root, ['diff', '--cached', '--name-only'])).trim()).toBe('');
    expect((await git(fixture.root, ['rev-parse', 'HEAD'])).trim()).toBe(fixture.baseSha);
  });

  it('fails closed when git add rejects a path', async () => {
    const fixture = await createCommitFixture();

    await expect(
      createUiCommitIo().addPaths(fixture.root, ['src/missing.ts']),
    ).rejects.toMatchObject({ reasonCode: 'COMMIT_REFUSED', exitCode: 2 });

    await expect(
      commitUiRun({
        repoRoot: fixture.root,
        runId: fixture.runId,
        scope: fixture.scope,
        stateDir: fixture.stateDir,
        whitelist: ['src/missing.ts'],
        message: MESSAGE,
      }),
    ).rejects.toMatchObject({ reasonCode: 'COMMIT_REFUSED', exitCode: 2 });

    expect((await git(fixture.root, ['rev-parse', 'HEAD'])).trim()).toBe(fixture.baseSha);
  });

  it('refuses to commit outside the pending_commit phase', async () => {
    const fixture = await createCommitFixture({ phase: 'stage2' });
    await writeRepoFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');

    await expect(
      commitUiRun({
        repoRoot: fixture.root,
        runId: fixture.runId,
        scope: fixture.scope,
        stateDir: fixture.stateDir,
        whitelist: ['src/a.ts'],
        message: MESSAGE,
      }),
    ).rejects.toMatchObject({ reasonCode: 'INVALID_TRANSITION', exitCode: 2 });
  });
});
