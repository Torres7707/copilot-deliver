import { lstat } from 'node:fs/promises';
import os from 'node:os';
import { UiProtocolError } from './protocol.js';
import { isUiFsRaceError } from './store-io.js';

export const STALE_CLAIM_AGE_MS = 60_000;

// Process ids are 32-bit on every supported platform; anything wider is not a pid.
export const UI_MAX_PID = 2147483647;

export function isValidUiPid(pid: unknown): pid is number {
  return (
    typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 0 &&
    pid <= UI_MAX_PID
  );
}

export type Liveness = 'alive' | 'dead' | 'unknown';

export function isSameHost(host: string): boolean {
  return host.toLowerCase() === os.hostname().toLowerCase();
}

export function probePidLiveness(host: string, pid: number): Liveness {
  if (!isSameHost(host)) {
    return 'unknown';
  }
  if (!isValidUiPid(pid)) {
    // An out-of-range pid cannot be probed safely, so liveness stays unknown and callers
    // keep failing closed.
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

export function lockConflict(message: string, details: Record<string, unknown>): UiProtocolError {
  return new UiProtocolError(message, {
    reasonCode: 'LOCK_CONFLICT',
    exitCode: 2,
    details,
  });
}

export function parseClaimMeta(raw: string): { host: string; pid: number } | null {
  try {
    const parsed = JSON.parse(raw) as { host?: unknown; pid?: unknown };
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.host === 'string' &&
      parsed.host.length > 0 &&
      isValidUiPid(parsed.pid)
    ) {
      return { host: parsed.host, pid: parsed.pid };
    }
  } catch {
    // Fall through to mtime-based staleness for corrupt claim files.
  }
  return null;
}

export async function isClaimStale(claimPath: string, raw: string): Promise<boolean> {
  const meta = parseClaimMeta(raw);
  if (meta) {
    if (!isSameHost(meta.host)) {
      // Remote liveness is unknown; fail closed.
      return false;
    }
    return probePidLiveness(meta.host, meta.pid) === 'dead';
  }
  try {
    const stats = await lstat(claimPath);
    return Date.now() - stats.mtimeMs > STALE_CLAIM_AGE_MS;
  } catch (err) {
    // A file that vanished belongs to no one; any other stat failure keeps the claim
    // owner unknown and fails closed.
    if (isUiFsRaceError(err)) {
      return true;
    }
    return false;
  }
}
