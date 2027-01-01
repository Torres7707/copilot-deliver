import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { UiProtocolError } from './protocol.js';
import {
  UI_SCOPE_PATTERN,
  UI_WORKTREE_KEY_PATTERN,
  assertWorktreeKey,
  uiLockPath,
} from './scope.js';
import {
  atomicWriteJson,
  isEnoent,
  readFileIfExists,
} from './store-atomic.js';

export const DEFAULT_LOCK_TTL_MS = 30_000;

const IsoDateStringSchema = z
  .string()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Expected ISO date string');

export const WorktreeLockSchema = z
  .object({
    version: z.literal(1),
    worktreeKey: z.string().regex(UI_WORKTREE_KEY_PATTERN),
    host: z.string().min(1),
    pid: z.number().int().positive(),
    instance: z.string().min(1),
    lease: z
      .object({
        acquiredAt: IsoDateStringSchema,
        renewedAt: IsoDateStringSchema,
        expiresAt: IsoDateStringSchema,
        ttlMs: z.number().int().positive(),
      })
      .strict(),
    scope: z.string().regex(UI_SCOPE_PATTERN).optional(),
  })
  .strict();
export type WorktreeLockRecord = z.infer<typeof WorktreeLockSchema>;

export interface WorktreeLockContext {
  repoRoot: string;
  stateDir: string;
  worktreeKey: string;
}

export interface AcquireWorktreeLockOptions extends WorktreeLockContext {
  ttlMs?: number;
  scope?: string;
  instance?: string;
  host?: string;
  pid?: number;
  now?: Date | number;
}

export interface RenewWorktreeLockOptions extends WorktreeLockContext {
  instance: string;
  ttlMs?: number;
  now?: Date | number;
}

export interface ReleaseWorktreeLockOptions extends WorktreeLockContext {
  instance: string;
}

export interface WorktreeLockActiveOptions extends WorktreeLockContext {
  now?: Date | number;
}

function nowToMillis(now?: Date | number): number {
  if (now instanceof Date) {
    return now.getTime();
  }
  return typeof now === 'number' ? now : Date.now();
}

function isExpired(record: WorktreeLockRecord, nowMs: number): boolean {
  return Date.parse(record.lease.expiresAt) <= nowMs;
}

function lockConflict(
  message: string,
  details: Record<string, unknown>,
): UiProtocolError {
  return new UiProtocolError(message, {
    reasonCode: 'LOCK_CONFLICT',
    exitCode: 2,
    details,
  });
}

async function readLockFile(
  lockPath: string,
  worktreeKey: string,
): Promise<WorktreeLockRecord | null> {
  const raw = await readFileIfExists(lockPath);
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw lockConflict(`Corrupt worktree lock at ${lockPath}`, {
      path: lockPath,
      corrupt: true,
    });
  }
  const result = WorktreeLockSchema.safeParse(parsed);
  if (!result.success) {
    throw lockConflict(`Invalid worktree lock at ${lockPath}`, {
      path: lockPath,
      corrupt: true,
      issues: result.error.issues,
    });
  }
  if (result.data.worktreeKey !== worktreeKey) {
    throw lockConflict(`Lock worktreeKey mismatch at ${lockPath}`, {
      path: lockPath,
      expected: worktreeKey,
      actual: result.data.worktreeKey,
    });
  }
  return result.data;
}

async function tryCreateLockFile(
  lockPath: string,
  record: WorktreeLockRecord,
): Promise<boolean> {
  let handle;
  try {
    handle = await open(lockPath, 'wx');
  } catch (err) {
    if (isEnoent(err)) {
      await mkdir(path.dirname(lockPath), { recursive: true });
      try {
        handle = await open(lockPath, 'wx');
      } catch (retryErr) {
        if ((retryErr as NodeJS.ErrnoException).code === 'EEXIST') {
          return false;
        }
        throw retryErr;
      }
    } else if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    } else {
      throw err;
    }
  }
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    return true;
  } catch (err) {
    await handle.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function acquireWorktreeLock(
  options: AcquireWorktreeLockOptions,
): Promise<{ path: string; record: WorktreeLockRecord }> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  await mkdir(path.dirname(lockPath), { recursive: true });
  const nowMs = nowToMillis(options.now);
  const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new UiProtocolError(`Invalid lock ttlMs: ${String(ttlMs)}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const timestamp = new Date(nowMs).toISOString();
  const record: WorktreeLockRecord = {
    version: 1,
    worktreeKey,
    host: options.host ?? os.hostname(),
    pid: options.pid ?? process.pid,
    instance: options.instance ?? randomUUID(),
    lease: {
      acquiredAt: timestamp,
      renewedAt: timestamp,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      ttlMs,
    },
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await tryCreateLockFile(lockPath, record)) {
      return { path: lockPath, record };
    }
    const existing = await readLockFile(lockPath, worktreeKey);
    if (!existing) {
      continue;
    }
    if (!isExpired(existing, nowMs)) {
      throw lockConflict(`Worktree is locked by ${existing.host}:${existing.pid}`, {
        path: lockPath,
        holder: existing,
      });
    }

    const takeoverPath = `${lockPath}.takeover`;
    let takeoverHandle;
    try {
      takeoverHandle = await open(takeoverPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw lockConflict('Another writer is taking over the expired worktree lock', {
          path: lockPath,
          holder: existing,
          takeover: true,
        });
      }
      throw err;
    }
    try {
      await takeoverHandle.close();
      const recheck = await readLockFile(lockPath, worktreeKey);
      if (recheck && !isExpired(recheck, nowMs)) {
        throw lockConflict('Worktree lock was renewed during takeover', {
          path: lockPath,
          holder: recheck,
        });
      }
      if (recheck) {
        const stalePath = `${lockPath}.stale-${randomUUID()}`;
        try {
          await rename(lockPath, stalePath);
          await rm(stalePath, { force: true });
        } catch (err) {
          if (!isEnoent(err)) {
            throw err;
          }
        }
      }
      if (await tryCreateLockFile(lockPath, record)) {
        return { path: lockPath, record };
      }
      const winner = await readLockFile(lockPath, worktreeKey);
      throw lockConflict('Lost worktree lock takeover race', {
        path: lockPath,
        holder: winner ?? existing,
      });
    } finally {
      await rm(takeoverPath, { force: true }).catch(() => undefined);
    }
  }
  throw lockConflict('Unable to acquire worktree lock', { path: lockPath });
}

export async function readWorktreeLock(
  options: WorktreeLockContext,
): Promise<WorktreeLockRecord | null> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  return readLockFile(lockPath, worktreeKey);
}

export async function renewWorktreeLock(
  options: RenewWorktreeLockOptions,
): Promise<WorktreeLockRecord> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  const existing = await readLockFile(lockPath, worktreeKey);
  if (!existing) {
    throw lockConflict('Worktree lock is missing', { path: lockPath, lost: true });
  }
  if (existing.instance !== options.instance) {
    throw lockConflict('Worktree lock is owned by another instance', {
      path: lockPath,
      holder: existing,
    });
  }
  const nowMs = nowToMillis(options.now);
  const ttlMs = options.ttlMs ?? existing.lease.ttlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new UiProtocolError(`Invalid lock ttlMs: ${String(ttlMs)}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const renewed: WorktreeLockRecord = {
    ...existing,
    lease: {
      ...existing.lease,
      renewedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      ttlMs,
    },
  };
  await atomicWriteJson(lockPath, renewed);
  return renewed;
}

export async function releaseWorktreeLock(
  options: ReleaseWorktreeLockOptions,
): Promise<boolean> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  const existing = await readLockFile(lockPath, worktreeKey);
  if (!existing) {
    return false;
  }
  if (existing.instance !== options.instance) {
    throw lockConflict('Cannot release a worktree lock owned by another instance', {
      path: lockPath,
      holder: existing,
    });
  }
  await rm(lockPath, { force: true });
  return true;
}

export async function isWorktreeLockActive(
  options: WorktreeLockActiveOptions,
): Promise<boolean> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  let record: WorktreeLockRecord | null;
  try {
    record = await readLockFile(lockPath, worktreeKey);
  } catch {
    // Fail closed: a corrupt lock must keep the worktree locked.
    return true;
  }
  if (!record) {
    return false;
  }
  return !isExpired(record, nowToMillis(options.now));
}
