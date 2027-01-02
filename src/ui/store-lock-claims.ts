import { randomUUID } from 'node:crypto';
import { readdir, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteJson,
  removeFileIfExists,
  resolveSafeDirPath,
  type ResolvedSafeDir,
} from './store-atomic.js';
import {
  readLockFileIfExists,
  removeLockFileIfExists,
} from './store-file-io.js';
import { isClaimStale, lockConflict } from './store-lock-shared.js';
import { isUiFsRaceError, toUiLockConflictError } from './store-io.js';

export interface OwnershipClaim {
  claimPath: string;
  claimsDir: string;
  name: string;
  instance: string;
}

export interface OwnershipClaimHooks {
  beforePublish?: (claimName: string) => Promise<void>;
  retryDelayMs?: number;
  maxAttempts?: number;
}

const DEFAULT_CLAIM_ATTEMPTS = 24;

function claimDirPath(lockPath: string): string {
  return `${lockPath}.claims`;
}

// A contender can remove a stale claim or its claims directory from underneath us while the
// removal pass runs. Only those pure races may be retried; every other failure fails closed.
async function removeClaimFile(claimPath: string, gitDir: string): Promise<boolean> {
  try {
    await removeLockFileIfExists(claimPath, {
      rootDir: gitDir,
      label: 'ownership claim',
    });
    return true;
  } catch (err) {
    if (isUiFsRaceError(err)) {
      return false;
    }
    throw toUiLockConflictError(err, 'remove stale ui ownership claim', {
      path: claimPath,
    });
  }
}

async function safelyRmdirClaimsDir(claimsDir: string): Promise<boolean> {
  try {
    await rmdir(claimsDir);
    return true;
  } catch (err) {
    if (isUiFsRaceError(err)) {
      return false;
    }
    throw err;
  }
}

async function ensureHitClaimsDir(gitDir: string, claimsDir: string, lockPath: string): Promise<string> {
  try {
    const prepared = await resolveSafeDirPath(gitDir, claimsDir, {
      create: true,
      label: 'worktree lock claims directory',
    });
    return prepared.path;
  } catch (err) {
    if (isUiFsRaceError(err)) {
      throw lockConflict('Ownership claim directory disappeared', {
        path: lockPath,
        lost: true,
      });
    }
    throw toUiLockConflictError(err, 'prepare ui ownership claims directory', {
      path: claimsDir,
    });
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function scanClaims(
  gitDir: string,
  claimsDir: string,
  lockPath: string,
  selfName: string,
): Promise<{ dirPath: string; selfActive: boolean; otherActive: string[] }> {
  let dir: ResolvedSafeDir;
  try {
    dir = await resolveSafeDirPath(gitDir, claimsDir, {
      create: false,
      label: 'worktree lock claims directory',
    });
  } catch (err) {
    if (isUiFsRaceError(err)) {
      throw lockConflict('Ownership claim directory disappeared', {
        path: lockPath,
        lost: true,
      });
    }
    throw toUiLockConflictError(err, 'resolve ui ownership claims directory', {
      path: claimsDir,
    });
  }
  if (!dir.exists) {
    throw lockConflict('Ownership claim directory disappeared', {
      path: lockPath,
      lost: true,
    });
  }
  let entries: string[];
  try {
    entries = (await readdir(dir.path)).filter((entry) => entry.endsWith('.claim'));
  } catch (err) {
    if (isUiFsRaceError(err)) {
      // The claims directory can vanish between the existence check and the read; our own
      // claim vanished with it, so we do not own anything and never grant ourselves
      // takeover from an empty view.
      throw lockConflict('Ownership claim directory disappeared', {
        path: lockPath,
        lost: true,
      });
    }
    throw toUiLockConflictError(err, 'read ui ownership claims', { path: dir.path });
  }
  for (;;) {
    let selfActive = false;
    const otherActive: string[] = [];
    const stale: string[] = [];
    let raced = false;
    for (const entry of entries) {
      const candidatePath = path.join(dir.path, entry);
      const raw = await readLockFileIfExists(candidatePath, {
        rootDir: gitDir,
        label: 'ownership claim',
      }).catch((err: unknown) => {
        throw toUiLockConflictError(err, 'read ui ownership claim', { path: candidatePath });
      });
      if (raw === null) {
        continue;
      }
      if (await isClaimStale(candidatePath, raw)) {
        // Each claim has a unique filename, so removing a stale claim cannot affect a
        // contender's live claim.
        raced = !(await removeClaimFile(candidatePath, gitDir)) || raced;
        stale.push(entry);
        continue;
      }
      if (entry === selfName) {
        selfActive = true;
      } else {
        otherActive.push(entry);
      }
    }
    if (stale.length > 0) {
      // A contender can remove a stale claim concurrently, so the claim may already be
      // gone when the directory is re-read; treat that as a race rather than an error.
      try {
        const stillPresent = new Set(
          (await readdir(dir.path)).filter((entry) => stale.includes(entry)),
        );
        raced ||= stale.some((entry) => !stillPresent.has(entry));
      } catch (err) {
        if (isUiFsRaceError(err)) {
          raced = true;
        } else {
          throw toUiLockConflictError(err, 'read ui ownership claims', { path: dir.path });
        }
      }
    }
    if (!raced) {
      return { dirPath: dir.path, selfActive, otherActive };
    }
    // Re-read the directory and repeat the removal pass; entries that are already gone
    // simply drop out, so the scan converges instead of failing closed on a race.
    try {
      entries = (await readdir(dir.path)).filter((entry) => entry.endsWith('.claim'));
    } catch (err) {
      if (isUiFsRaceError(err)) {
        // The claims directory vanished during the removal pass; our claim vanished with
        // it, so ownership is genuinely lost instead of being reconstructed from an
        // empty view.
        throw lockConflict('Ownership claim lost during acquisition', {
          path: lockPath,
          lost: true,
        });
      }
      throw toUiLockConflictError(err, 'read ui ownership claims', { path: dir.path });
    }
  }
}

export async function acquireOwnershipClaim(
  gitDir: string,
  lockPath: string,
  hooks?: OwnershipClaimHooks,
): Promise<OwnershipClaim> {
  const claimsDir = claimDirPath(lockPath);
  const maxAttempts = hooks?.maxAttempts ?? DEFAULT_CLAIM_ATTEMPTS;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const preparedPath = await ensureHitClaimsDir(gitDir, claimsDir, lockPath);
    const instance = randomUUID();
    // Deliberately no timestamp or ordering token: exclusivity is decided only by the absence
    // of any other active claim, never by name comparison.
    const name = `${instance}.claim`;
    const claimPath = path.join(preparedPath, name);
    if (attempt === 0 && hooks?.beforePublish) {
      await hooks.beforePublish(name);
    }
    try {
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
    } catch (err) {
      await removeFileIfExists(claimPath, {
        rootDir: gitDir,
        label: 'ownership claim',
      }).catch(() => undefined);
      await safelyRmdirClaimsDir(claimsDir).catch(() => undefined);
      if (isUiFsRaceError(err)) {
        // A concurrent contender removed the claims directory or the temp file we were
        // about to publish, so the claim can be published again under a fresh name.
        await delay(1);
        continue;
      }
      // Any other failure leaves the lock ownership unknown, so the attempt fails closed.
      throw toUiLockConflictError(err, 'write ui ownership claim', { path: claimPath });
    }
    let entered = false;
    try {
      const scan = await scanClaims(gitDir, claimsDir, lockPath, name);
      if (!scan.selfActive) {
        throw lockConflict('Ownership claim lost during acquisition', {
          path: lockPath,
          lost: true,
        });
      }
      if (scan.otherActive.length === 0) {
        entered = true;
        return { claimPath, claimsDir: scan.dirPath, name, instance };
      }
    } finally {
      if (!entered) {
        await removeFileIfExists(claimPath, {
          rootDir: gitDir,
          label: 'ownership claim',
        }).catch(() => undefined);
      }
    }
    const waitMs = hooks?.retryDelayMs ?? 2 + Math.floor(Math.random() * 6);
    await delay(waitMs);
  }
  await safelyRmdirClaimsDir(claimsDir).catch(() => undefined);
  throw lockConflict('Another writer is changing worktree lock ownership', {
    path: lockPath,
    takeover: true,
  });
}

export async function releaseOwnershipClaim(
  gitDir: string,
  claim: OwnershipClaim,
): Promise<void> {
  await removeFileIfExists(claim.claimPath, {
    rootDir: gitDir,
    label: 'ownership claim',
  }).catch(() => undefined);
  await safelyRmdirClaimsDir(claim.claimsDir).catch(() => undefined);
}
