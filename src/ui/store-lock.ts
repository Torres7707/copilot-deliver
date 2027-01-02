import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { UiProtocolError } from './protocol.js';
import {
  UI_SCOPE_PATTERN,
  UI_WORKTREE_KEY_PATTERN,
  assertScopeId,
  assertWorktreeKey,
  resolveCanonicalGitDir,
  uiLockPath,
} from './scope.js';
import { toUiLockConflictError } from './store-io.js';
import {
  atomicWriteJson,
  resolveSafeDirPath,
} from './store-atomic.js';
import { readLockFileIfExists } from './store-file-io.js';
import {
  acquireOwnershipClaim,
  releaseOwnershipClaim,
} from './store-lock-claims.js';
import {
  UI_MAX_PID,
  isSameHost,
  isValidUiPid,
  lockConflict,
  probePidLiveness,
} from './store-lock-shared.js';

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
    pid: z.number().int().min(1).max(UI_MAX_PID),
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

async function resolveLockContext(
  options: WorktreeLockContext,
): Promise<{ gitDir: string; lockPath: string }> {
  const gitDir = await resolveCanonicalGitDir(options.repoRoot);
  return { gitDir, lockPath: uiLockPath(gitDir) };
}

async function readLockFile(
  lockPath: string,
  gitDir: string,
): Promise<WorktreeLockRecord | null> {
  const raw = await readLockFileIfExists(lockPath, {
    rootDir: gitDir,
    label: 'worktree lock',
  }).catch((err: unknown) => {
    throw toUiLockConflictError(err, 'read ui worktree lock', { path: lockPath });
  });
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
  return result.data;
}

export async function acquireWorktreeLock(
  options: AcquireWorktreeLockOptions,
): Promise<{ path: string; record: WorktreeLockRecord }> {
  const worktreeKey = assertWorktreeKey(options.worktreeKey);
  const nowMs = nowToMillis(options.now);
  const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new UiProtocolError(`Invalid lock ttlMs: ${String(ttlMs)}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const timestamp = new Date(nowMs).toISOString();
  const instance = options.instance ?? randomUUID();
  if (typeof instance !== 'string' || instance.trim().length === 0) {
    throw new UiProtocolError('Invalid lock instance: expected non-empty string', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
      details: { instance },
    });
  }
  const host = options.host ?? os.hostname();
  if (typeof host !== 'string' || host.trim().length === 0) {
    throw new UiProtocolError('Invalid lock host: expected non-empty string', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
      details: { host },
    });
  }
  const pid = options.pid ?? process.pid;
  if (!isValidUiPid(pid)) {
    throw new UiProtocolError(`Invalid lock pid: ${String(pid)}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
      details: { pid },
    });
  }
  let scope: string | undefined;
  if (options.scope !== undefined) {
    try {
      scope = assertScopeId(options.scope);
    } catch (err) {
      throw new UiProtocolError(`Invalid lock scope: ${String(options.scope)}`, {
        reasonCode: 'INVALID_INPUT',
        exitCode: 1,
        details: { scope: options.scope },
        cause: err,
      });
    }
  }
  const record: WorktreeLockRecord = {
    version: 1,
    worktreeKey,
    host,
    pid,
    instance,
    lease: {
      acquiredAt: timestamp,
      renewedAt: timestamp,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      ttlMs,
    },
    ...(scope !== undefined ? { scope } : {}),
  };
  const parsedRecord = WorktreeLockSchema.safeParse(record);
  if (!parsedRecord.success) {
    throw new UiProtocolError('Invalid lock record', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
      details: { issues: parsedRecord.error.issues },
    });
  }

  const { gitDir, lockPath } = await resolveLockContext(options);
  await resolveSafeDirPath(gitDir, path.dirname(lockPath), {
    create: true,
    label: 'worktree lock directory',
  }).catch((err: unknown) => {
    throw toUiLockConflictError(err, 'create ui worktree lock directory', {
      path: path.dirname(lockPath),
    });
  });

  // All ownership changes serialize through unique, non-replaceable claim files so a crashed
  // writer's claim can be recovered without ever deleting or renaming another writer's claim.
  const claim = await acquireOwnershipClaim(gitDir, lockPath);
  try {
    const existing = await readLockFile(lockPath, gitDir);
    if (existing) {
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
    }
    await atomicWriteJson(lockPath, parsedRecord.data, {
      rootDir: gitDir,
      label: 'worktree lock',
    }).catch((err: unknown) => {
      throw toUiLockConflictError(err, 'write ui worktree lock', { path: lockPath });
    });
    return { path: lockPath, record: parsedRecord.data };
  } finally {
    await releaseOwnershipClaim(gitDir, claim);
  }
}

export async function readWorktreeLock(
  options: WorktreeLockContext,
): Promise<WorktreeLockRecord | null> {
  assertWorktreeKey(options.worktreeKey);
  const { gitDir, lockPath } = await resolveLockContext(options);
  return readLockFile(lockPath, gitDir);
}

export async function renewWorktreeLock(
  options: RenewWorktreeLockOptions,
): Promise<WorktreeLockRecord> {
  assertWorktreeKey(options.worktreeKey);
  const { gitDir, lockPath } = await resolveLockContext(options);
  const existing = await readLockFile(lockPath, gitDir);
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
  const claim = await acquireOwnershipClaim(gitDir, lockPath);
  try {
    const current = await readLockFile(lockPath, gitDir);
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
      rootDir: gitDir,
      label: 'worktree lock',
    }).catch((err: unknown) => {
      throw toUiLockConflictError(err, 'renew ui worktree lock', { path: lockPath });
    });
    return renewed;
  } finally {
    await releaseOwnershipClaim(gitDir, claim);
  }
}

export async function releaseWorktreeLock(
  options: ReleaseWorktreeLockOptions,
): Promise<boolean> {
  assertWorktreeKey(options.worktreeKey);
  const { gitDir, lockPath } = await resolveLockContext(options);
  const existing = await readLockFile(lockPath, gitDir);
  if (!existing) {
    return false;
  }
  if (existing.instance !== options.instance) {
    throw lockConflict('Cannot release a worktree lock owned by another instance', {
      path: lockPath,
      holder: existing,
    });
  }
  const claim = await acquireOwnershipClaim(gitDir, lockPath);
  try {
    const current = await readLockFile(lockPath, gitDir);
    if (!current) {
      return false;
    }
    if (current.instance !== options.instance) {
      throw lockConflict('Cannot release a worktree lock owned by another instance', {
        path: lockPath,
        holder: current,
      });
    }
    await rm(lockPath, { force: true }).catch((err: unknown) => {
      throw toUiLockConflictError(err, 'release ui worktree lock', { path: lockPath });
    });
    return true;
  } finally {
    await releaseOwnershipClaim(gitDir, claim);
  }
}

export async function isWorktreeLockActive(
  options: WorktreeLockActiveOptions,
): Promise<boolean> {
  assertWorktreeKey(options.worktreeKey);
  const { gitDir, lockPath } = await resolveLockContext(options);
  let record: WorktreeLockRecord | null;
  try {
    record = await readLockFile(lockPath, gitDir);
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
  return !isSameHost(record.host) || probePidLiveness(record.host, record.pid) !== 'dead';
}
