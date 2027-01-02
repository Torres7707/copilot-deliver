import { randomUUID } from 'node:crypto';
import { readdir, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import {
  atomicWriteJson,
  isEnoent,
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

export interface OwnershipClaimHooks {
  beforePublish?: (claimName: string) => Promise<void>;
  retryDelayMs?: number;
  maxAttempts?: number;
}

const DEFAULT_CLAIM_ATTEMPTS = 24;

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

async function ensureHitClaimsDir(gitDir: string, claimsDir: string, lockPath: string): Promise<string> {
  try {
    const prepared = await resolveSafeDirPath(gitDir, claimsDir, {
      create: true,
      label: 'worktree lock claims directory',
    });
    return prepared.path;
  } catch (err) {
    if (isEnoent(err)) {
      throw lockConflict('Ownership claim directory disappeared', {
        path: lockPath,
        lost: true,
      });
    }
    throw err;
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
  const entries = (await readdir(dir.path)).filter((entry) => entry.endsWith('.claim'));
  let selfActive = false;
  const otherActive: string[] = [];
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
    if (entry === selfName) {
      selfActive = true;
    } else {
      otherActive.push(entry);
    }
  }
  return { dirPath: dir.path, selfActive, otherActive };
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
      await rmdirIfEmpty(claimsDir).catch(() => undefined);
      if (err instanceof UiProtocolError) {
        throw err;
      }
      if (isEnoent(err)) {
        await delay(1);
        continue;
      }
      throw err;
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
  await rmdirIfEmpty(claimsDir).catch(() => undefined);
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
  await rmdirIfEmpty(claim.claimsDir).catch(() => undefined);
}
