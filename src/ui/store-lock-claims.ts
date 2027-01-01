import { randomUUID } from 'node:crypto';
import { readdir, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteJson,
  readFileIfExists,
  removeFileIfExists,
  resolveSafeDirPath,
} from './store-atomic.js';
import { isClaimStale, lockConflict } from './store-lock-shared.js';

export interface OwnershipClaim {
  claimPath: string;
  claimsDir: string;
  name: string;
  instance: string;
}

function claimDirPath(lockPath: string): string {
  return `${lockPath}.claims`;
}

async function rmdirIfEmpty(dirPath: string): Promise<void> {
  try {
    await rmdir(dirPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      throw err;
    }
  }
}

export async function acquireOwnershipClaim(
  gitDir: string,
  lockPath: string,
): Promise<OwnershipClaim> {
  const claimsDir = claimDirPath(lockPath);
  const prepared = await resolveSafeDirPath(gitDir, claimsDir, {
    create: true,
    label: 'worktree lock claims directory',
  });
  const instance = randomUUID();
  const name = `${Date.now().toString().padStart(15, '0')}-${process.pid}-${instance}.claim`;
  const claimPath = path.join(prepared.path, name);
  await atomicWriteJson(
    claimPath,
    {
      version: 1,
      host: os.hostname(),
      pid: process.pid,
      instance,
      name,
      acquiredAt: new Date().toISOString(),
    },
    { rootDir: gitDir, label: 'ownership claim' },
  );

  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dir = await resolveSafeDirPath(gitDir, claimsDir, {
        create: false,
        label: 'worktree lock claims directory',
      });
      if (!dir.exists) {
        throw lockConflict('Ownership claim directory disappeared', {
          path: lockPath,
          lost: true,
        });
      }
      const entries = (await readdir(dir.path))
        .filter((entry) => entry.endsWith('.claim'))
        .sort();
      const active: string[] = [];
      for (const entry of entries) {
        const candidatePath = path.join(dir.path, entry);
        const raw = await readFileIfExists(candidatePath, {
          rootDir: gitDir,
          label: 'ownership claim',
        });
        if (raw === null) {
          continue;
        }
        if (await isClaimStale(candidatePath, raw)) {
          // Each claim has a unique filename, so removing a stale claim cannot affect a
          // contender's live claim.
          await removeFileIfExists(candidatePath, {
            rootDir: gitDir,
            label: 'ownership claim',
          });
          continue;
        }
        active.push(entry);
      }
      const winner = active[0];
      if (winner === undefined) {
        continue;
      }
      if (winner === name) {
        return { claimPath, claimsDir: dir.path, name, instance };
      }
      throw lockConflict('Another writer is changing worktree lock ownership', {
        path: lockPath,
        takeover: true,
        winner,
      });
    }
    throw lockConflict('Unable to serialize worktree lock ownership change', {
      path: lockPath,
      takeover: true,
    });
  } catch (err) {
    await removeFileIfExists(claimPath, { rootDir: gitDir, label: 'ownership claim' }).catch(
      () => undefined,
    );
    await rmdirIfEmpty(claimsDir).catch(() => undefined);
    throw err;
  }
}

export async function releaseOwnershipClaim(
  gitDir: string,
  claim: OwnershipClaim,
): Promise<void> {
  await removeFileIfExists(claim.claimPath, {
    rootDir: gitDir,
    label: 'ownership claim',
  }).catch(() => undefined);
  await rmdirIfEmpty(claim.claimsDir).catch(() => undefined);
}
