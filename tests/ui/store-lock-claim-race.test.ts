import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { resolveCanonicalGitDir, uiLockPath } from '../../src/ui/scope.js';
import {
  acquireOwnershipClaim,
  releaseOwnershipClaim,
  type OwnershipClaim,
} from '../../src/ui/store-lock-claims.js';

const tempDirs: string[] = [];
const runner = new NodeCommandRunner();

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-claim-race-'));
  const repo = await realpath(raw);
  tempDirs.push(repo);
  const result = await runner.run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
  return repo;
}

async function expectLockConflict(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    throw new Error('expected LOCK_CONFLICT');
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    expect((err as UiProtocolError).reasonCode).toBe('LOCK_CONFLICT');
  }
}

describe('ownership claim exclusivity without ordering dependence', () => {
  it('never lets a late lower-order claim enter while an active claim exists', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    let earlierClaimName: string | undefined;
    let activeClaim: OwnershipClaim | undefined;

    // A allocates its claim name, pauses before publishing, then B publishes and scans alone.
    // When A finally publishes, A must refuse to enter while B's active claim exists.
    const late = acquireOwnershipClaim(gitDir, lockPath, {
      retryDelayMs: 2,
      maxAttempts: 6,
      beforePublish: async (claimName) => {
        if (earlierClaimName !== undefined) {
          return;
        }
        earlierClaimName = claimName;
        await new Promise((resolve) => setTimeout(resolve, 5));
        activeClaim = await acquireOwnershipClaim(gitDir, lockPath);
      },
    });

    await expectLockConflict(late);
    expect(activeClaim).toBeDefined();
    if (!activeClaim) {
      throw new Error('missing active claim');
    }
    if (!earlierClaimName || earlierClaimName === activeClaim.name) {
      throw new Error('expected distinct claim names');
    }
    await releaseOwnershipClaim(gitDir, activeClaim);
    await expect(readdir(`${lockPath}.claims`).catch(() => [])).resolves.toEqual([]);
  });

  it('retries until an earlier claim is released', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    const first = await acquireOwnershipClaim(gitDir, lockPath);
    const late = acquireOwnershipClaim(gitDir, lockPath, {
      retryDelayMs: 2,
      maxAttempts: 20,
    });
    await new Promise((resolve) => setTimeout(resolve, 8));
    await releaseOwnershipClaim(gitDir, first);
    const second = await late;
    expect(second.name).not.toBe(first.name);
    await releaseOwnershipClaim(gitDir, second);
    await expect(readdir(`${lockPath}.claims`).catch(() => [])).resolves.toEqual([]);
  });
});
