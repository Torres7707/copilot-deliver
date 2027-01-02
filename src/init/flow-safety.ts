/** Safe path, atomic-write and hashing helpers for init/upgrade/rollback (T16). */
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

export type SafeTargetResult =
  | { ok: true; absolutePath: string; exists: boolean }
  | { ok: false; reason: string };

function isEnoentError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

/** Returns the normalized repo-relative POSIX path, or null when it could escape the worktree. */
export function normalizeManagedRelPath(relPath: string): string | null {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    return null;
  }
  if (relPath.includes('\0') || relPath.includes('\\')) {
    return null;
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
    return null;
  }
  if (path.posix.normalize(relPath) !== relPath) {
    return null;
  }
  const segments = relPath.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return null;
  }
  return relPath;
}

/**
 * Resolves a managed relative path under cwd without following symlinks in any component.
 * Missing trailing components are allowed (they will be created by a safe write).
 */
export async function resolveSafeTarget(cwd: string, relPath: string): Promise<SafeTargetResult> {
  const normalized = normalizeManagedRelPath(relPath);
  if (normalized === null) {
    return { ok: false, reason: `unsafe relative path "${String(relPath)}"` };
  }
  const base = path.resolve(cwd);
  const segments = normalized.split('/');
  let current = base;
  let exists = true;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] ?? '');
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if (isEnoentError(err)) {
        exists = false;
        current = path.join(base, ...segments);
        break;
      }
      return { ok: false, reason: `cannot inspect ${normalized}` };
    }
    if (info.isSymbolicLink()) {
      return { ok: false, reason: `refusing symlink path ${normalized}` };
    }
    if (index < segments.length - 1) {
      if (!info.isDirectory()) {
        return { ok: false, reason: `path component is not a directory: ${normalized}` };
      }
    } else if (!info.isFile()) {
      return { ok: false, reason: `target is not a regular file: ${normalized}` };
    }
  }
  return { ok: true, absolutePath: current, exists };
}

/** Reads a regular file without following a symlink; ENOENT returns null. */
export async function readSafeText(filePath: string): Promise<string | null> {
  let info;
  try {
    info = await lstat(filePath);
  } catch (err) {
    if (isEnoentError(err)) {
      return null;
    }
    throw err;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing to read symlink: ${filePath}`);
  }
  if (!info.isFile()) {
    throw new Error(`Refusing to read non-regular file: ${filePath}`);
  }
  return readFile(filePath, 'utf8');
}

/** Reads a repo-relative regular file safely; missing returns null. */
export async function readSafeManagedText(cwd: string, relPath: string): Promise<string | null> {
  const target = await resolveSafeTarget(cwd, relPath);
  if (!target.ok) {
    throw new Error(`Refusing unsafe read of ${relPath}: ${target.reason}`);
  }
  if (!target.exists) {
    return null;
  }
  return readFile(target.absolutePath, 'utf8');
}

export interface WriteSafeFileOptions {
  mode?: number;
}

/** Atomically writes a repo-relative regular file, rejecting symlink components/targets. */
export async function writeSafeFile(
  cwd: string,
  relPath: string,
  content: string,
  options: WriteSafeFileOptions = {},
): Promise<void> {
  const target = await resolveSafeTarget(cwd, relPath);
  if (!target.ok) {
    throw new Error(`Refusing to write ${relPath}: ${target.reason}`);
  }
  const directory = path.dirname(target.absolutePath);
  await mkdir(directory, { recursive: true });
  // Re-check after mkdir so a concurrently created symlink component is not trusted.
  const checked = await resolveSafeTarget(cwd, relPath);
  if (!checked.ok) {
    throw new Error(`Refusing to write ${relPath}: ${checked.reason}`);
  }
  const tempPath = path.join(
    directory,
    `.${path.basename(relPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    const handle = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      options.mode ?? 0o644,
    );
    try {
      await handle.writeFile(content, 'utf8');
    } finally {
      await handle.close();
    }
    if (options.mode !== undefined) {
      await chmod(tempPath, options.mode);
    }
    await rename(tempPath, target.absolutePath);
  } catch (err) {
    await rm(tempPath, { force: true });
    throw err;
  }
}

/** Removes an existing regular repo-relative file; rejects symlink/non-regular targets. */
export async function removeSafeFile(
  cwd: string,
  relPath: string,
): Promise<{ removed: boolean; reason?: string }> {
  const target = await resolveSafeTarget(cwd, relPath);
  if (!target.ok) {
    return { removed: false, reason: target.reason };
  }
  if (!target.exists) {
    return { removed: false };
  }
  await rm(target.absolutePath, { force: true });
  return { removed: true };
}

export function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
