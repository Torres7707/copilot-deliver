import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { resolveCanonicalGitDir, uiLockPath } from '../../src/ui/scope.js';
import {
  acquireOwnershipClaim,
  releaseOwnershipClaim,
} from '../../src/ui/store-lock-claims.js';

const mockState = vi.hoisted(() => ({
  rmdirEnoentOnce: false,
  writeEnoentOnce: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rmdir: async (...args: Parameters<typeof actual.rmdir>) => {
      if (mockState.rmdirEnoentOnce) {
        mockState.rmdirEnoentOnce = false;
        const err = new Error('Directory not found') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return actual.rmdir(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (mockState.writeEnoentOnce) {
        mockState.writeEnoentOnce = false;
        const err = new Error('Parent directory vanished') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return actual.open(...args);
    },
  };
});

const tempDirs: string[] = [];
const runner = new NodeCommandRunner();

afterEach(async () => {
  mockState.rmdirEnoentOnce = false;
  mockState.writeEnoentOnce = false;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-claims-'));
  const repo = await realpath(raw);
  tempDirs.push(repo);
  const result = await runner.run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
  return repo;
}

describe('ownership claim cleanup races', () => {
  it('ignores ENOENT during final claims directory cleanup and stays retryable', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    const claim = await acquireOwnershipClaim(gitDir, lockPath);
    mockState.rmdirEnoentOnce = true;
    await expect(releaseOwnershipClaim(gitDir, claim)).resolves.toBeUndefined();
    const retry = await acquireOwnershipClaim(gitDir, lockPath);
    expect(retry.instance).not.toBe(claim.instance);
    await releaseOwnershipClaim(gitDir, retry);
  });

  it('retries when a concurrent cleanup makes the claims directory disappear', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    mockState.writeEnoentOnce = true;
    const claim = await acquireOwnershipClaim(gitDir, lockPath, {
      retryDelayMs: 1,
      maxAttempts: 4,
    });
    expect(claim.instance.length).toBeGreaterThan(0);
    await releaseOwnershipClaim(gitDir, claim);
    const retry = await acquireOwnershipClaim(gitDir, lockPath);
    expect(retry.instance).not.toBe(claim.instance);
    await releaseOwnershipClaim(gitDir, retry);
  });

  it('exhaustion after vanishing claims directory reports LOCK_CONFLICT', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    mockState.writeEnoentOnce = true;
    let attempts = 0;
    try {
      await acquireOwnershipClaim(gitDir, lockPath, {
        retryDelayMs: 1,
        maxAttempts: 0,
      });
    } catch (err) {
      attempts += 1;
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('LOCK_CONFLICT');
    }
    expect(attempts).toBe(1);
    const claim = await acquireOwnershipClaim(gitDir, lockPath);
    expect(claim.instance.length).toBeGreaterThan(0);
    await releaseOwnershipClaim(gitDir, claim);
  });
});
