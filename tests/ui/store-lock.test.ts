import { spawn } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { resolveCanonicalGitDir, uiLockPath } from '../../src/ui/scope.js';
import {
  WorktreeLockSchema,
  acquireWorktreeLock,
  isWorktreeLockActive,
  releaseWorktreeLock,
  renewWorktreeLock,
} from '../../src/ui/store.js';

const SCOPE = 's-0123456789abcdef';
const STATE_DIR = '.copilot-deliver/state';
const OTHER_SCOPE = 's-ffffffffffffffff';
const WORKTREE_KEY = 'w-0123456789abcdef';

const tempDirs: string[] = [];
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

async function runGit(cwd: string, args: string[]): Promise<string> {
  const result = await commandRunner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-store-lock-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  await runGit(dir, ['init', '-q', '-b', 'main']);
  return dir;
}

async function lockPathForRepo(repoRoot: string): Promise<string> {
  return uiLockPath(await resolveCanonicalGitDir(repoRoot));
}

async function makeOutsideDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-lock-outside-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

async function getDeadPid(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const pid = child.pid;
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => resolve());
    });
    if (pid === undefined) {
      continue;
    }
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        return pid;
      }
    }
  }
  throw new Error('Unable to obtain a dead PID');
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

describe('whole-worktree lock and lease', () => {
  it('acquires an exclusive lock at the fixed gitDir path across scopes', async () => {
    const repo = await makeTempDir();
    const acquired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      scope: SCOPE,
      ttlMs: 5000,
      now: 1_000_000,
    });
    expect(acquired.path).toBe(await lockPathForRepo(repo));
    const raw = JSON.parse(await readFile(acquired.path, 'utf8')) as unknown;
    expect(WorktreeLockSchema.safeParse(raw).success).toBe(true);
    expect(acquired.record.host).toBe(os.hostname());
    expect(acquired.record.pid).toBe(process.pid);
    expect(acquired.record.instance.length).toBeGreaterThan(0);
    expect(acquired.record.lease.expiresAt).toBe(new Date(1_005_000).toISOString());

    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        scope: OTHER_SCOPE,
        now: 1_000_001,
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_002,
      }),
    ).toBe(true);
  });

  it('renews and releases only for the owning instance', async () => {
    const repo = await makeTempDir();
    const first = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 1000,
      now: 1_000_000,
    });
    await expectUiError(
      renewWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: 'other-instance',
        now: 1_000_100,
      }),
      'LOCK_CONFLICT',
      2,
    );
    const renewed = await renewWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      instance: first.record.instance,
      ttlMs: 2000,
      now: 1_000_100,
    });
    expect(renewed.lease.expiresAt).toBe(new Date(1_002_100).toISOString());
    await expectUiError(
      releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: 'other-instance',
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_101,
      }),
    ).toBe(true);
    expect(
      await releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: first.record.instance,
      }),
    ).toBe(true);
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_101,
      }),
    ).toBe(false);
  });

  it('does not take over a live same-host PID after lease expiry (long-running command)', async () => {
    const repo = await makeTempDir();
    const active = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 1000,
      now: 1_000_000,
    });
    // A fake clock past expiresAt alone must not allow stealing from a live same-host process.
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        ttlMs: 5000,
        now: 1_010_000,
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_010_000,
      }),
    ).toBe(true);
    const renewed = await renewWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      instance: active.record.instance,
      ttlMs: 5000,
      now: 1_010_000,
    });
    expect(renewed.lease.expiresAt).toBe(new Date(1_015_000).toISOString());
    expect(
      await releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: active.record.instance,
      }),
    ).toBe(true);
  });

  it('takes over an expired dead same-host lock and blocks old owner overwrite or delete', async () => {
    // The previous test assumed a fake clock past expiresAt was enough to take over while using
    // process.pid as the holder. Same-host live PIDs now fail closed, so expiry takeover uses a
    // dead PID and live-PID behaviour is asserted separately above.
    const repo = await makeTempDir();
    const deadPid = await getDeadPid();
    const first = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid,
      host: os.hostname(),
      ttlMs: 1000,
      now: 1_000_000,
    });
    const second = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 1000,
      now: 1_003_000,
    });
    expect(second.record.instance).not.toBe(first.record.instance);
    const lockPath = await lockPathForRepo(repo);
    const afterTakeover = await readFile(lockPath, 'utf8');

    await expectUiError(
      renewWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: first.record.instance,
        ttlMs: 9000,
        now: 1_003_100,
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(await readFile(lockPath, 'utf8')).toBe(afterTakeover);
    await expectUiError(
      releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: first.record.instance,
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(await readFile(lockPath, 'utf8')).toBe(afterTakeover);
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_003_001,
      }),
    ).toBe(true);
    expect(
      await releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: second.record.instance,
      }),
    ).toBe(true);
  });

  it('fails closed for remote or unknown liveness even after lease expiry', async () => {
    const repo = await makeTempDir();
    const remote = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      host: 'remote-host.invalid',
      pid: 424242,
      ttlMs: 1000,
      now: 1_000_000,
    });
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        ttlMs: 5000,
        now: 1_010_000,
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_010_000,
      }),
    ).toBe(true);
    expect(
      await releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: remote.record.instance,
      }),
    ).toBe(true);
  });

  it('recovers stale ownership claims and leaves no claim directory behind', async () => {
    const repo = await makeTempDir();
    const deadPid = await getDeadPid();
    await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid,
      host: os.hostname(),
      ttlMs: 1000,
      now: 1_000_000,
    });
    const lockPath = await lockPathForRepo(repo);
    const claimsDir = `${lockPath}.claims`;
    await mkdir(claimsDir, { recursive: true });
    const staleClaim = path.join(claimsDir, `000000000000000-${deadPid}-stale.claim`);
    await writeFile(staleClaim, '{corrupt', 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    await utimes(staleClaim, oldTime, oldTime);
    const recovered = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 5000,
      now: Date.now(),
    });
    expect(recovered.record.pid).toBe(process.pid);
    await expect(readdir(claimsDir)).rejects.toMatchObject({ code: 'ENOENT' });

    const repo2 = await makeTempDir();
    const deadPid2 = await getDeadPid();
    await acquireWorktreeLock({
      repoRoot: repo2,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid2,
      host: os.hostname(),
      ttlMs: 1000,
      now: 1_000_000,
    });
    const lockPath2 = await lockPathForRepo(repo2);
    const claimsDir2 = `${lockPath2}.claims`;
    await mkdir(claimsDir2, { recursive: true });
    const staleClaim2 = path.join(claimsDir2, `000000000000000-${deadPid2}-stale.claim`);
    await writeFile(
      staleClaim2,
      JSON.stringify({
        version: 1,
        host: os.hostname(),
        pid: deadPid2,
        instance: 'crashed-claim',
        name: `000000000000000-${deadPid2}-stale.claim`,
        acquiredAt: new Date(1_000_000).toISOString(),
      }),
      'utf8',
    );
    const recovered2 = await acquireWorktreeLock({
      repoRoot: repo2,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 5000,
      now: 1_010_000,
    });
    expect(recovered2.record.pid).toBe(process.pid);
    await expect(readdir(claimsDir2)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('serializes concurrent acquisitions and expired takeovers', async () => {
    const repo = await makeTempDir();
    const fresh = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        acquireWorktreeLock({
          repoRoot: repo,
          stateDir: STATE_DIR,
          worktreeKey: WORKTREE_KEY,
          ttlMs: 5000,
          now: 1_000_000,
        }),
      ),
    );
    const freshWon = fresh.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireWorktreeLock>>> =>
        result.status === 'fulfilled',
    );
    expect(freshWon.length).toBe(1);
    const freshLost = fresh.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(freshLost.length).toBe(5);
    for (const result of freshLost) {
      expect(result.reason).toBeInstanceOf(UiProtocolError);
      expect((result.reason as UiProtocolError).reasonCode).toBe('LOCK_CONFLICT');
    }
    const winner = freshWon[0]?.value;
    expect(winner).toBeDefined();
    if (!winner) {
      throw new Error('missing fresh lock winner');
    }
    const lockPath = await lockPathForRepo(repo);
    const lockDir = path.dirname(lockPath);
    expect((await readdir(lockDir)).filter((name) => name.includes('.takeover'))).toEqual([]);
    expect(
      await releaseWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        instance: winner.record.instance,
      }),
    ).toBe(true);

    const deadPid = await getDeadPid();
    const expired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid,
      host: os.hostname(),
      ttlMs: 1000,
      now: 2_000_000,
    });
    const contenders = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        acquireWorktreeLock({
          repoRoot: repo,
          stateDir: STATE_DIR,
          worktreeKey: WORKTREE_KEY,
          ttlMs: 5000,
          now: 2_010_000,
        }),
      ),
    );
    const takeoverWon = contenders.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireWorktreeLock>>> =>
        result.status === 'fulfilled',
    );
    expect(takeoverWon.length).toBe(1);
    const takeoverWinner = takeoverWon[0]?.value;
    expect(takeoverWinner).toBeDefined();
    if (!takeoverWinner) {
      throw new Error('missing takeover winner');
    }
    expect(takeoverWinner.record.instance).not.toBe(expired.record.instance);
    const finalRecord = WorktreeLockSchema.parse(
      JSON.parse(await readFile(lockPath, 'utf8')) as unknown,
    );
    expect(finalRecord.instance).toBe(takeoverWinner.record.instance);
    expect((await readdir(lockDir)).filter((name) => name.includes('.takeover'))).toEqual([]);
  });

  it('fails closed with a lock conflict when publishing the lock meets an unexpected io failure', async () => {
    const repo = await makeTempDir();
    const deadPid = await getDeadPid();
    await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid,
      host: os.hostname(),
      ttlMs: 1000,
      now: 2_000_000,
    });
    const lockPath = await lockPathForRepo(repo);
    inject({ op: 'rename', pathIncludes: path.basename(lockPath), code: 'EBUSY', times: 50 });

    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        ttlMs: 5000,
        now: 2_010_000,
      }),
      'LOCK_CONFLICT',
      2,
    );
    mockState.inject = null;
    // Fail closed: the published lock record is untouched by the failed takeover.
    expect((await readFile(lockPath, 'utf8'))).toContain(deadPid.toString());
    expect((await readdir(path.dirname(lockPath))).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('fails closed on corrupt lock files', async () => {
    const repo = await makeTempDir();
    const lockPath = await lockPathForRepo(repo);
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, '{corrupt', 'utf8');
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_000,
      }),
      'LOCK_CONFLICT',
      2,
    );
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_000,
      }),
    ).toBe(true);
  });

  it('rejects symlinked lock directories and lock files without writing outside', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    const lockPath = await lockPathForRepo(repo);
    const lockDir = path.dirname(lockPath);
    await mkdir(path.dirname(lockDir), { recursive: true });
    await symlink(outside, lockDir);
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_000,
      }),
      'STATE_DIR_SYMLINK',
      2,
    );
    expect(await readdir(outside)).toEqual([]);

    const repo2 = await makeTempDir();
    const outside2 = await makeOutsideDir();
    const lockPath2 = await lockPathForRepo(repo2);
    await mkdir(path.dirname(lockPath2), { recursive: true });
    await symlink(path.join(outside2, 'lock-target.json'), lockPath2);
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo2,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_000,
      }),
      'UNSAFE_PATH',
      2,
    );
    expect(await readdir(outside2)).toEqual([]);

    const repo3 = await makeTempDir();
    const outside3 = await makeOutsideDir();
    const gitDir3 = await resolveCanonicalGitDir(repo3);
    await symlink(outside3, path.join(gitDir3, 'copilot-deliver'));
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo3,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_000,
      }),
      'STATE_DIR_SYMLINK',
      2,
    );
    expect(await readdir(outside3)).toEqual([]);
  });

  it('rejects hardlinked lock files and creates owner-only lock files', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    const lockPath = await lockPathForRepo(repo);
    await mkdir(path.dirname(lockPath), { recursive: true });
    const outsideLock = path.join(outside, 'lock.json');
    await writeFile(
      outsideLock,
      JSON.stringify({
        version: 1,
        worktreeKey: WORKTREE_KEY,
        host: os.hostname(),
        pid: process.pid,
        instance: 'existing',
        lease: {
          acquiredAt: new Date(1_000_000).toISOString(),
          renewedAt: new Date(1_000_000).toISOString(),
          expiresAt: new Date(1_005_000).toISOString(),
          ttlMs: 5000,
        },
        scope: SCOPE,
      }),
      'utf8',
    );
    await link(outsideLock, lockPath);
    await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_001,
      }),
      'UNSAFE_PATH',
      2,
    );

    const repo2 = await makeTempDir();
    const acquired = await acquireWorktreeLock({
      repoRoot: repo2,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      now: 1_000_000,
    });
    if (process.platform !== 'win32') {
      const info = await stat(acquired.path);
      expect(info.mode & 0o777).toBe(0o600);
    }
    const lockDirEntries = await readdir(path.dirname(acquired.path));
    expect(lockDirEntries.filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(lockDirEntries.filter((name) => name.includes('.takeover'))).toEqual([]);
  });
});
