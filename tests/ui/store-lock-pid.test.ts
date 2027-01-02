import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { resolveCanonicalGitDir, uiLockPath } from '../../src/ui/scope.js';
import {
  WorktreeLockSchema,
  acquireWorktreeLock,
  readWorktreeLock,
} from '../../src/ui/store.js';
import {
  parseClaimMeta,
  probePidLiveness,
} from '../../src/ui/store-lock-shared.js';

const WORKTREE_KEY = 'w-0123456789abcdef';
const INT32_MAX = 2147483647;

const tempDirs: string[] = [];
const commandRunner = new NodeCommandRunner();

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-lock-pid-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  await commandRunner.run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

describe('lock pid stays inside the int32 range', () => {
  it('rejects a pid above the int32 range when acquiring a lock', async () => {
    const repo = await makeTempDir();
    await expect(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: '.copilot-deliver/state',
        worktreeKey: WORKTREE_KEY,
        pid: INT32_MAX + 1,
      }),
    ).rejects.toMatchObject({ reasonCode: 'INVALID_INPUT', exitCode: 1 });
    await expect(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: '.copilot-deliver/state',
        worktreeKey: WORKTREE_KEY,
        pid: 0,
      }),
    ).rejects.toMatchObject({ reasonCode: 'INVALID_INPUT', exitCode: 1 });
  });

  it('accepts the largest int32 pid', async () => {
    const repo = await makeTempDir();
    const lock = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: '.copilot-deliver/state',
      worktreeKey: WORKTREE_KEY,
      pid: INT32_MAX,
    });
    expect(lock.record.pid).toBe(INT32_MAX);
  });

  it('rejects a persisted lock whose pid exceeds the int32 range', async () => {
    const repo = await makeTempDir();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        worktreeKey: WORKTREE_KEY,
        host: 'some-host',
        pid: INT32_MAX + 1,
        instance: 'inst-1',
        lease: {
          acquiredAt: '2027-01-01T00:00:00.000Z',
          renewedAt: '2027-01-01T00:00:00.000Z',
          expiresAt: '2027-01-01T00:05:00.000Z',
          ttlMs: 300000,
        },
      }),
      'utf8',
    );
    await expect(
      readWorktreeLock({
        repoRoot: repo,
        stateDir: '.copilot-deliver/state',
        worktreeKey: WORKTREE_KEY,
      }),
    ).rejects.toMatchObject({ reasonCode: 'LOCK_CONFLICT' });
  });

  it('rejects out-of-range pids in the lock schema and in claim metadata', () => {
    const base = {
      version: 1 as const,
      worktreeKey: WORKTREE_KEY,
      host: 'some-host',
      instance: 'inst-1',
      lease: {
        acquiredAt: '2027-01-01T00:00:00.000Z',
        renewedAt: '2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:05:00.000Z',
        ttlMs: 300000,
      },
    };
    expect(WorktreeLockSchema.safeParse({ ...base, pid: INT32_MAX }).success).toBe(true);
    expect(WorktreeLockSchema.safeParse({ ...base, pid: INT32_MAX + 1 }).success).toBe(false);
    expect(WorktreeLockSchema.safeParse({ ...base, pid: 2 ** 40 }).success).toBe(false);
    expect(WorktreeLockSchema.safeParse({ ...base, pid: 1.5 }).success).toBe(false);

    expect(parseClaimMeta(JSON.stringify({ host: 'some-host', pid: INT32_MAX }))).toEqual({
      host: 'some-host',
      pid: INT32_MAX,
    });
    expect(parseClaimMeta(JSON.stringify({ host: 'some-host', pid: INT32_MAX + 1 }))).toBeNull();
    expect(parseClaimMeta(JSON.stringify({ host: 'some-host', pid: 2 ** 53 }))).toBeNull();
    expect(parseClaimMeta(JSON.stringify({ host: 'some-host', pid: 0 }))).toBeNull();
  });

  it('treats an out-of-range pid as unknown liveness instead of probing it', () => {
    expect(probePidLiveness(os.hostname(), INT32_MAX + 1)).toBe('unknown');
    expect(probePidLiveness(os.hostname(), 0)).toBe('unknown');
    expect(probePidLiveness(os.hostname(), process.pid)).toBe('alive');
  });

  it('keeps the lock error type for out-of-range pids', async () => {
    const repo = await makeTempDir();
    try {
      await acquireWorktreeLock({
        repoRoot: repo,
        stateDir: '.copilot-deliver/state',
        worktreeKey: WORKTREE_KEY,
        pid: 2 ** 40,
      });
      throw new Error('expected UiProtocolError');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('INVALID_INPUT');
    }
  });
});
