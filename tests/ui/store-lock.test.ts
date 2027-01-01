import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { uiLockPath } from '../../src/ui/scope.js';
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

describe('whole-worktree lock and lease', () => {
  it('acquires an exclusive lock keyed by worktreeKey across scopes', async () => {
    const repo = await makeTempDir();
    const acquired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      scope: SCOPE,
      ttlMs: 5000,
      now: 1_000_000,
    });
    expect(acquired.path).toBe(uiLockPath(repo, STATE_DIR, WORKTREE_KEY));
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

  it('renews and releases only for the owning instance and takes over expired leases', async () => {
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

    const second = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 1000,
      now: 1_003_000,
    });
    expect(second.record.instance).not.toBe(first.record.instance);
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
    expect(
      await isWorktreeLockActive({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_003_001,
      }),
    ).toBe(false);
  });

  it('fails closed on corrupt lock files', async () => {
    const repo = await makeTempDir();
    const lockPath = uiLockPath(repo, STATE_DIR, WORKTREE_KEY);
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
});
