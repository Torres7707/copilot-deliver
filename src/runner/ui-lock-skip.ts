import { readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';

/**
 * Narrow UI lock-skip adapter for the old Runner.
 *
 * This module is deliberately self-contained: the old Runner must not import `src/ui/*`. The UI
 * exclusive writer lock lives at the fixed place `<realGitDir>/copilot-deliver/ui-v1/worktree.lock`
 * (canonical real path of `git rev-parse --absolute-git-dir`). When that lock is active, watch
 * skips the worktree entirely and never dispatches a Runner delivery (and therefore never writes
 * a Runner stop signal) for it. Corrupt or unreadable locks fail closed as active.
 */
interface UiWorktreeLockLease {
  expiresAt?: unknown;
  ttlMs?: unknown;
}

interface UiWorktreeLockRecord {
  host?: unknown;
  pid?: unknown;
  lease?: UiWorktreeLockLease;
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function isUiLockLeaseActive(record: UiWorktreeLockRecord, nowMs: number): boolean {
  const lease = record.lease;
  if (typeof lease !== 'object' || lease === null) {
    return true;
  }
  const expiresRaw = lease.expiresAt;
  const expires = typeof expiresRaw === 'string' ? Date.parse(expiresRaw) : Number.NaN;
  if (Number.isFinite(expires)) {
    if (expires > nowMs) {
      return true;
    }
    const host = typeof record.host === 'string' ? record.host : '';
    const pid = typeof record.pid === 'number' && Number.isSafeInteger(record.pid) ? record.pid : -1;
    if (host.toLowerCase() === os.hostname().toLowerCase() && pid > 0) {
      return isProcessAlive(pid);
    }
    // Remote-host liveness is unknown: fail closed while the lease is expired.
    if (host.toLowerCase() !== os.hostname().toLowerCase()) {
      return true;
    }
    return false;
  }
  return true;
}

async function resolveRealGitDir(
  repoRoot: string,
  commandRunner: CommandRunner,
): Promise<string | null> {
  const result = await commandRunner.run('git', ['rev-parse', '--absolute-git-dir'], {
    cwd: repoRoot,
  });
  if (result.exitCode !== 0) {
    return null;
  }
  const rawGitDir = result.stdout.trim();
  if (rawGitDir.length === 0) {
    return null;
  }
  try {
    return await realpath(rawGitDir);
  } catch {
    return path.resolve(rawGitDir);
  }
}

/**
 * Reports whether the UI exclusive writer lock currently holds this Git worktree.
 *
 * The check is read-only. A missing lock means the worktree is free; a corrupt, unreadable, or
 * unparsable lock fails closed and keeps the worktree locked.
 */
export async function isUiLockActiveForWorktree(
  repoRoot: string,
  commandRunner: CommandRunner = new NodeCommandRunner(),
  nowMs = Date.now(),
): Promise<boolean> {
  const realGitDir = await resolveRealGitDir(repoRoot, commandRunner);
  if (realGitDir === null) {
    return false;
  }
  const lockPath = path.join(realGitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock');
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    // Fail closed: unreadable lock keeps the worktree locked.
    return true;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return true;
  }
  return isUiLockLeaseActive(parsed as UiWorktreeLockRecord, nowMs);
}
