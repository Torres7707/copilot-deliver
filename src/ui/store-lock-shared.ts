import { lstat } from 'node:fs/promises';
import os from 'node:os';
import { UiProtocolError } from './protocol.js';
import { isEnoent } from './store-atomic.js';

export const STALE_CLAIM_AGE_MS = 60_000;

export type Liveness = 'alive' | 'dead' | 'unknown';

export function isSameHost(host: string): boolean {
  return host.toLowerCase() === os.hostname().toLowerCase();
}

export function probePidLiveness(host: string, pid: number): Liveness {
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
      typeof parsed.pid === 'number' &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0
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
    return isEnoent(err);
  }
}
