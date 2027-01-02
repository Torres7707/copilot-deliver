import { spawn } from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lstat } from 'node:fs/promises';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  resolveCanonicalGitDir,
  resolveWorktreeScope,
  uiLockPath,
} from '../../src/ui/scope.js';
import {
  acquireWorktreeLock,
  isWorktreeLockActive,
  readWorktreeLock,
  releaseWorktreeLock,
} from '../../src/ui/store.js';

const STATE_DIR = '.copilot-deliver/state';
const WORKTREE_KEY = 'w-0123456789abcdef';
const commandRunner = new NodeCommandRunner();

function inject(injection: { op: string; pathIncludes: string; code: string; times: number }): void {
  mockState.inject = { ...injection, used: 0 };
}

const mockState = vi.hoisted(() => ({
  inject: null as null | {
    op: string;
    pathIncludes: string;
    code: string;
    times: number;
    used: number;
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const maybeFail = (op: string, target: unknown): void => {
    const inject = mockState.inject;
    if (!inject || inject.op !== op || inject.used >= inject.times) {
      return;
    }
    const filePath = String(target);
    if (!filePath.includes(inject.pathIncludes)) {
      return;
    }
    inject.used += 1;
    const err = new Error(`${inject.code}: simulated ${op} failure`) as NodeJS.ErrnoException;
    err.code = inject.code;
    err.syscall = op;
    err.path = filePath;
    throw err;
  };
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) => {
      maybeFail('open', args[0]);
      return actual.open(...args);
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      maybeFail('rename', args[1]);
      return actual.rename(...args);
    },
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      maybeFail('readdir', args[0]);
      return actual.readdir(...(args as Parameters<typeof actual.readdir>));
    }) as typeof actual.readdir,
    rm: (...args: Parameters<typeof actual.rm>) => {
      maybeFail('rm', args[0]);
      return actual.rm(...args);
    },
    rmdir: (...args: Parameters<typeof actual.rmdir>) => {
      maybeFail('rmdir', args[0]);
      return actual.rmdir(...args);
    },
  };
});

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function runGit(cwd: string, args: string[]): Promise<string> {
  const result = await commandRunner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

async function makeTempRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-lock-scope-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  await runGit(dir, ['init', '-q', '-b', 'main']);
  return dir;
}

async function makeOutsideDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-lock-scope-outside-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
  exitCode: number,
): Promise<void> {
  try {
    await promise;
    throw new Error('expected UiProtocolError');
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const uiErr = err as UiProtocolError;
    expect(uiErr.reasonCode).toBe(reasonCode);
    expect(uiErr.exitCode).toBe(exitCode);
  }
}

describe('worktree lock path scope independence', () => {
  it('shares one fixed lock across projects with different worktreeKey, stateDir, and branch', async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, 'packages/app'), { recursive: true });
    const rootScope = await resolveWorktreeScope({ cwd: repo });
    const subScope = await resolveWorktreeScope({ cwd: repo, projectRoot: 'packages/app' });
    expect(rootScope.worktreeKey).not.toBe(subScope.worktreeKey);
    await runGit(repo, ['checkout', '-q', '-b', 'feature/lock']);
    const gitDir = await resolveCanonicalGitDir(repo);
    expect(uiLockPath(gitDir)).toBe(
      path.join(gitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock'),
    );

    const first = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: rootScope.worktreeKey,
      ttlMs: 5000,
      now: 1_000_000,
    });
    expect(first.path).toBe(uiLockPath(gitDir));

    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: '.custom-state',
        worktreeKey: subScope.worktreeKey,
        ttlMs: 5000,
        now: 1_000_001,
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(
      await readWorktreeLock({
        repoRoot: repo,
        stateDir: '.custom-state',
        worktreeKey: subScope.worktreeKey,
      }),
    ).toEqual(first.record);
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: '.custom-state',
        worktreeKey: subScope.worktreeKey,
        now: 1_000_002,
      }),
    ).toBe(true);

    expect(
      await releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: rootScope.worktreeKey,
        instance: first.record.instance,
      }),
    ).toBe(true);
    const second = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: '.custom-state',
      worktreeKey: subScope.worktreeKey,
      ttlMs: 5000,
      now: 1_000_003,
    });
    expect(second.path).toBe(uiLockPath(gitDir));
    expect(second.record.worktreeKey).toBe(subScope.worktreeKey);
  });

  it('uses independent fixed locks for linked worktrees sharing gitCommonDir', async () => {
    const repo = await makeTempRepo();
    await runGit(repo, ['config', 'user.name', 'Test User']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);
    await runGit(repo, ['config', 'commit.gpgsign', 'false']);
    await writeFile(path.join(repo, 'README.md'), 'init\n', 'utf8');
    await runGit(repo, ['add', 'README.md']);
    await runGit(repo, ['commit', '-q', '-m', 'init']);
    const tmpRoot = await realpath(os.tmpdir());
    const worktreePath = path.join(
      tmpRoot,
      `copilot-deliver-lock-wt-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    tempDirs.push(worktreePath);
    await runGit(repo, ['worktree', 'add', '-q', '-b', 'feature/wt', worktreePath]);

    const mainScope = await resolveWorktreeScope({ cwd: repo });
    const linkedScope = await resolveWorktreeScope({ cwd: worktreePath });
    expect(linkedScope.identity.gitCommonDir).toBe(mainScope.identity.gitCommonDir);
    expect(linkedScope.identity.gitDir).not.toBe(mainScope.identity.gitDir);
    const mainGitDir = await resolveCanonicalGitDir(repo);
    const linkedGitDir = await resolveCanonicalGitDir(worktreePath);
    expect(linkedGitDir).not.toBe(mainGitDir);
    expect(uiLockPath(mainGitDir)).toBe(
      path.join(mainGitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock'),
    );
    expect(uiLockPath(linkedGitDir)).toBe(
      path.join(linkedGitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock'),
    );

    const main = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: mainScope.worktreeKey,
      ttlMs: 5000,
      now: 1_000_000,
    });
    const linked = await acquireWorktreeLock({
      repoRoot: worktreePath,
      stateDir: STATE_DIR,
      worktreeKey: linkedScope.worktreeKey,
      ttlMs: 5000,
      now: 1_000_000,
    });
    expect(main.path).toBe(uiLockPath(mainGitDir));
    expect(linked.path).toBe(uiLockPath(linkedGitDir));
    expect(linked.path).not.toBe(main.path);
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: mainScope.worktreeKey,
        now: 1_000_001,
      }),
    ).toBe(true);
    expect(
      await isWorktreeLockActive({
        repoRoot: worktreePath,
        stateDir: STATE_DIR,
        worktreeKey: linkedScope.worktreeKey,
        now: 1_000_001,
      }),
    ).toBe(true);
    expect(
      await releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: mainScope.worktreeKey,
        instance: main.record.instance,
      }),
    ).toBe(true);
    expect(
      await releaseWorktreeLock({
        repoRoot: worktreePath,
        stateDir: STATE_DIR,
        worktreeKey: linkedScope.worktreeKey,
        instance: linked.record.instance,
      }),
    ).toBe(true);
  });

  it('recovers stale ownership claims atomically under concurrent contenders', async () => {
    const repo = await makeTempRepo();
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = child.pid;
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => resolve());
    });
    expect(deadPid).toBeDefined();
    if (!deadPid) {
      throw new Error('missing dead pid');
    }
    const expired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid,
      host: os.hostname(),
      ttlMs: 1000,
      now: 1_000_000,
    });
    const gitDir = await resolveCanonicalGitDir(repo);
    const claimsDir = `${uiLockPath(gitDir)}.claims`;
    await mkdir(claimsDir, { recursive: true });
    await writeFile(
      path.join(claimsDir, `000000000000000-${deadPid}-stale.claim`),
      JSON.stringify({
        version: 1,
        host: os.hostname(),
        pid: deadPid,
        instance: 'crashed-claim',
        name: `000000000000000-${deadPid}-stale.claim`,
        acquiredAt: new Date(1_000_000).toISOString(),
      }),
      'utf8',
    );
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () =>
        acquireWorktreeLock({
          repoRoot: repo,
          stateDir: STATE_DIR,
          worktreeKey: WORKTREE_KEY,
          ttlMs: 5000,
          now: 1_010_000,
        }),
      ),
    );
    const winners = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireWorktreeLock>>> =>
        result.status === 'fulfilled',
    );
    expect(winners.length).toBe(1);
    const winner = winners[0]?.value;
    expect(winner).toBeDefined();
    if (!winner) {
      throw new Error('missing takeover winner');
    }
    expect(winner.record.instance).not.toBe(expired.record.instance);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(UiProtocolError);
        expect((result.reason as UiProtocolError).reasonCode).toBe('LOCK_CONFLICT');
      }
    }
    expect(await readdir(claimsDir).catch(() => [])).toEqual([]);
    expect((await readdir(path.dirname(winner.path))).filter((name) => name.includes('.takeover'))).toEqual([]);
  });

  it('fails closed instead of taking over when a contender hits an invalid-argument io failure', async () => {
    const repo = await makeTempRepo();
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = child.pid;
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => resolve());
    });
    expect(deadPid).toBeDefined();
    if (!deadPid) {
      throw new Error('missing dead pid');
    }
    const expired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid,
      host: os.hostname(),
      ttlMs: 1000,
      now: 1_000_000,
    });
    // Inject an unexpected EINVAL into one contender's claim temp file open: only that
    // contender must fail closed, and the takeover still grants exactly one winner.
    inject({ op: 'open', pathIncludes: '.tmp-', code: 'EINVAL', times: 1 });
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () =>
        acquireWorktreeLock({
          repoRoot: repo,
          stateDir: STATE_DIR,
          worktreeKey: WORKTREE_KEY,
          ttlMs: 5000,
          now: 1_010_000,
        }),
      ),
    );
    mockState.inject = null;
    const winners = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireWorktreeLock>>> =>
        result.status === 'fulfilled',
    );
    expect(winners.length).toBe(1);
    const winner = winners[0]?.value;
    expect(winner).toBeDefined();
    if (!winner) {
      throw new Error('missing takeover winner');
    }
    expect(winner.record.instance).not.toBe(expired.record.instance);
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected.length).toBe(2);
    for (const result of rejected) {
      expect(result.reason).toBeInstanceOf(UiProtocolError);
      expect((result.reason as UiProtocolError).reasonCode).toBe('LOCK_CONFLICT');
    }
    // Nothing is left behind: every contender releases its own claim exactly once.
    const claimsDir = `${uiLockPath(await resolveCanonicalGitDir(repo))}.claims`;
    expect(await readdir(claimsDir).catch(() => [])).toEqual([]);
    expect((await readdir(path.dirname(winner.path))).filter((name) => name.includes('.takeover'))).toEqual([]);
  });

  it('rejects invalid lock fields before writing anything', async () => {
    const repo = await makeTempRepo();
    const invalidOptions = [
      { instance: '' },
      { instance: '   ' },
      { scope: 'main' },
      { host: '' },
      { pid: 0 },
    ];
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockDir = path.dirname(uiLockPath(gitDir));
    for (const overrides of invalidOptions) {
      await expectUiError(
        acquireWorktreeLock({
          repoRoot: repo,
          stateDir: STATE_DIR,
          worktreeKey: WORKTREE_KEY,
          now: 1_000_000,
          ...overrides,
        }),
        'INVALID_INPUT',
        1,
      );
      const exists = await lstat(lockDir).then(
        () => true,
        () => false,
      );
      expect(exists ? await readdir(lockDir) : []).toEqual([]);
    }
    const acquired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      now: 1_000_000,
    });
    expect(acquired.record.instance.length).toBeGreaterThan(0);
  });

  it('fails closed outside a git repository', async () => {
    const plainDir = await makeOutsideDir();
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: plainDir,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_000,
      }),
      'NOT_A_GIT_REPOSITORY',
      1,
    );
    expect(await readdir(plainDir)).toEqual([]);
  });
});
