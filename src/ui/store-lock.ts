import { randomUUID } from 'node:crypto';
import { lstat, open, rm } from 'node:fs/promises';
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
  resolveSafeDirPath,
} from './store-atomic.js';

export const DEFAULT_LOCK_TTL_MS = 30_000;
export const STALE_GUARD_AGE_MS = 60_000;
const GUARD_TTL_MS = 30_000;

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

interface OwnershipGuard {
  guardPath: string;
  instance: string;
}

type Liveness = 'alive' | 'dead' | 'unknown';

function nowToMillis(now?: Date | number): number {
  if (now instanceof Date) {
    return now.getTime();
  }
  return typeof now === 'number' ? now : Date.now();
}

function isExpired(record: WorktreeLockRecord, nowMs: number): boolean {
  return Date.parse(record.lease.expiresAt) <= nowMs;
}

function isSameHost(host: string): boolean {
  return host.toLowerCase() === os.hostname().toLowerCase();
}

function probePidLiveness(host: string, pid: number): Liveness {
  if (!isSameHost(host)) {
    return 'unknown';
  }
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return 'dead';
    }
    // EPERM means the process exists but belongs to another user; anything else is unknown.
    return code === 'EPERM' ? 'alive' : 'unknown';
  }
}

function lockConflict(message: string, details: Record<string, unknown>): UiProtocolError {
  return new UiProtocolError(message, {
    reasonCode: 'LOCK_CONFLICT',
    exitCode: 2,
    details,
  });
}

async function readLockFile(
  lockPath: string,
  worktreeKey: string,
  repoRoot: string,
): Promise<WorktreeLockRecord | null> {
  const raw = await readFileIfExists(lockPath, { rootDir: repoRoot, label: 'worktree lock' });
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

function parseGuardMeta(raw: string): { host: string; pid: number } | null {
  try {
    const parsed = JSON.parse(raw) as { host?: unknown; pid?: unknown };
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.host === 'string' &&
      parsed.host.length > 0 &&
      typeof parsed.pid === 'number' &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return { host: parsed.host, pid: parsed.pid };
    }
  } catch {
    // Fall through to mtime-based staleness for corrupt guard files.
  }
  return null;
}

async function isGuardStale(guardPath: string, raw: string): Promise<boolean> {
  const meta = parseGuardMeta(raw);
  if (meta) {
    if (!isSameHost(meta.host)) {
      // Remote liveness is unknown; fail closed.
      return false;
    }
    return probePidLiveness(meta.host, meta.pid) === 'dead';
  }
  try {
    const stats = await lstat(guardPath);
    return Date.now() - stats.mtimeMs > STALE_GUARD_AGE_MS;
  } catch (err) {
    return isEnoent(err);
  }
}

async function acquireOwnershipGuard(
  repoRoot: string,
  lockPath: string,
): Promise<OwnershipGuard> {
  const guardPath = `${lockPath}.takeover`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let handle;
    try {
      handle = await open(guardPath, 'wx', 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw lockConflict('Worktree lock directory is missing', { path: lockPath, lost: true });
      }
      if (code !== 'EEXIST') {
        throw err;
      }
      const raw = await readFileIfExists(guardPath, {
        rootDir: repoRoot,
        label: 'ownership guard',
      });
      if (raw === null) {
        continue;
      }
      if (!(await isGuardStale(guardPath, raw))) {
        throw lockConflict('Another writer is changing worktree lock ownership', {
          path: lockPath,
          takeover: true,
        });
      }
      await rm(guardPath, { force: true }).catch(() => undefined);
      continue;
    }
    const instance = randomUUID();
    const now = Date.now();
    const meta = {
      version: 1,
      host: os.hostname(),
      pid: process.pid,
      instance,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + GUARD_TTL_MS).toISOString(),
    };
    try {
      await handle.writeFile(`${JSON.stringify(meta, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      return { guardPath, instance };
    } catch (err) {
      await handle.close().catch(() => undefined);
      await rm(guardPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }
  throw lockConflict('Unable to serialize worktree lock ownership change', {
    path: lockPath,
    takeover: true,
  });
}

async function releaseOwnershipGuard(guard: OwnershipGuard): Promise<void> {
  await rm(guard.guardPath, { force: true }).catch(() => undefined);
}

async function tryCreateLockFile(
  lockPath: string,
  record: WorktreeLockRecord,
): Promise<boolean> {
  let handle;
  try {
    handle = await open(lockPath, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw err;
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
  await resolveSafeDirPath(options.repoRoot, path.dirname(lockPath), {
    create: true,
    label: 'worktree lock directory',
  });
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
    const existing = await readLockFile(lockPath, worktreeKey, options.repoRoot);
    if (!existing) {
      continue;
    }
    if (!isExpired(existing, nowMs)) {
      throw lockConflict(`Worktree is locked by ${existing.host}:${existing.pid}`, {
        path: lockPath,
        holder: existing,
      });
    }
    const liveness = probePidLiveness(existing.host, existing.pid);
    if (liveness !== 'dead') {
      throw lockConflict(
        liveness === 'alive'
          ? `Worktree lock holder ${existing.host}:${existing.pid} is still running`
          : `Worktree lock holder ${existing.host}:${existing.pid} liveness is unknown`,
        { path: lockPath, holder: existing, liveness },
      );
    }
    const guard = await acquireOwnershipGuard(options.repoRoot, lockPath);
    try {
      const recheck = await readLockFile(lockPath, worktreeKey, options.repoRoot);
      if (!recheck) {
        if (await tryCreateLockFile(lockPath, record)) {
          return { path: lockPath, record };
        }
        continue;
      }
      if (!isExpired(recheck, nowMs) || probePidLiveness(recheck.host, recheck.pid) !== 'dead') {
        throw lockConflict('Worktree lock changed before takeover', {
          path: lockPath,
          holder: recheck,
        });
      }
      await atomicWriteJson(lockPath, record, {
        rootDir: options.repoRoot,
        label: 'worktree lock',
      });
      return { path: lockPath, record };
    } finally {
      await releaseOwnershipGuard(guard);
    }
  }
  throw lockConflict('Unable to acquire worktree lock', { path: lockPath });
}

export async function readWorktreeLock(
  options: WorktreeLockContext,
): Promise<WorktreeLockRecord | null> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  return readLockFile(lockPath, worktreeKey, options.repoRoot);
}

export async function renewWorktreeLock(
  options: RenewWorktreeLockOptions,
): Promise<WorktreeLockRecord> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  const existing = await readLockFile(lockPath, worktreeKey, options.repoRoot);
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
  const guard = await acquireOwnershipGuard(options.repoRoot, lockPath);
  try {
    const current = await readLockFile(lockPath, worktreeKey, options.repoRoot);
    if (!current) {
      throw lockConflict('Worktree lock is missing', { path: lockPath, lost: true });
    }
    if (current.instance !== options.instance) {
      throw lockConflict('Worktree lock is owned by another instance', {
        path: lockPath,
        holder: current,
      });
    }
    const renewed: WorktreeLockRecord = {
      ...current,
      lease: {
        ...current.lease,
        renewedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
        ttlMs,
      },
    };
    await atomicWriteJson(lockPath, renewed, {
      rootDir: options.repoRoot,
      label: 'worktree lock',
    });
    return renewed;
  } finally {
    await releaseOwnershipGuard(guard);
  }
}

export async function releaseWorktreeLock(
  options: ReleaseWorktreeLockOptions,
): Promise<boolean> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  const existing = await readLockFile(lockPath, worktreeKey, options.repoRoot);
  if (!existing) {
    return false;
  }
  if (existing.instance !== options.instance) {
    throw lockConflict('Cannot release a worktree lock owned by another instance', {
      path: lockPath,
      holder: existing,
    });
  }
  const guard = await acquireOwnershipGuard(options.repoRoot, lockPath);
  try {
    const current = await readLockFile(lockPath, worktreeKey, options.repoRoot);
    if (!current) {
      return false;
    }
    if (current.instance !== options.instance) {
      throw lockConflict('Cannot release a worktree lock owned by another instance', {
        path: lockPath,
        holder: current,
      });
    }
    await rm(lockPath, { force: true });
    return true;
  } finally {
    await releaseOwnershipGuard(guard);
  }
}

export async function isWorktreeLockActive(
  options: WorktreeLockActiveOptions,
): Promise<boolean> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const lockPath = uiLockPath(options.repoRoot, options.stateDir, worktreeKey);
  let record: WorktreeLockRecord | null;
  try {
    record = await readLockFile(lockPath, worktreeKey, options.repoRoot);
  } catch {
    // Fail closed: a corrupt or unsafe lock must keep the worktree locked.
    return true;
  }
  if (!record) {
    return false;
  }
  if (!isExpired(record, nowToMillis(options.now))) {
    return true;
  }
  return probePidLiveness(record.host, record.pid) !== 'dead';
}
