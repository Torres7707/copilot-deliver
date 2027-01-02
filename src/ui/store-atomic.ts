import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { UiProtocolError, type UiReasonCode } from './protocol.js';
import {
  UI_MAX_FILENAME_BYTES,
  assertUiFileNameLength,
  uiFileNameBytes,
  uiIdDigest,
} from './scope-ids.js';
import { toUiIoError } from './store-io.js';
import { uiScopeDir } from './scope-paths.js';

// A concurrent writer can take the temp file name before it is opened, so the write is
// retried under a fresh name; every other failure fails closed.
const MAX_TEMP_NAME_ATTEMPTS = 3;

export function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export interface SafeDirReasons {
  outside?: UiReasonCode;
  symlink?: UiReasonCode;
  unsafe?: UiReasonCode;
}

export interface ResolveSafeDirOptions {
  create?: boolean;
  label?: string;
  reasons?: SafeDirReasons;
}

export interface ResolvedSafeDir {
  path: string;
  exists: boolean;
}

function unsafePathError(
  message: string,
  filePath: string,
  details?: Record<string, unknown>,
): UiProtocolError {
  return new UiProtocolError(message, {
    reasonCode: 'UNSAFE_PATH',
    exitCode: 2,
    details: { path: filePath, ...(details ?? {}) },
  });
}

export function isCaseAlias(requested: string, existing: string): boolean {
  return requested !== existing && requested.toLowerCase() === existing.toLowerCase();
}
function caseAliasError(
  label: string,
  requestedPath: string,
  existingPath: string,
): UiProtocolError {
  return new UiProtocolError(
    `${label} ${requestedPath} collides with ${existingPath} only by letter case`,
    {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: {
        label,
        path: requestedPath,
        existing: existingPath,
        alias: true,
      },
    },
  );
}

// Verify exact file name match on case-insensitive volumes to prevent alias collisions.
export async function assertExactEntryName(
  dirPath: string,
  entryName: string,
  label: string,
): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    throw toUiIoError(err, `list ${label} directory`, { path: dirPath });
  }
  if (entries.includes(entryName)) {
    return true;
  }
  const alias = entries.find((entry) => isCaseAlias(entryName, entry));
  if (alias !== undefined) {
    throw caseAliasError(label, path.join(dirPath, entryName), path.join(dirPath, alias));
  }
  return false;
}
function relativeInside(base: string, candidate: string): string | null {
  const relative = path.relative(base, candidate);
  if (relative.length === 0) {
    return '';
  }
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}
export async function resolveSafeDirPath(
  rootDir: string,
  dirPath: string,
  options?: ResolveSafeDirOptions,
): Promise<ResolvedSafeDir> {
  const originalRoot = path.resolve(rootDir);
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(originalRoot);
  } catch (err) {
    throw new UiProtocolError(`Unable to canonicalize root directory: ${originalRoot}`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { rootDir },
      cause: err,
    });
  }
  const resolvedDir = path.resolve(dirPath);
  const relOriginal = relativeInside(originalRoot, resolvedDir);
  const outsideReason = options?.reasons?.outside ?? 'STATE_DIR_OUTSIDE_WORKTREE';
  if (relOriginal === '') {
    return { path: canonicalRoot, exists: true };
  }
  const relative =
    relOriginal !== null ? relOriginal : relativeInside(canonicalRoot, resolvedDir);
  if (relative === null) {
    throw new UiProtocolError('UI directory must resolve strictly inside the worktree', {
      reasonCode: outsideReason,
      exitCode: 2,
      details: { rootDir: originalRoot, dirPath },
    });
  }
  if (relative.length === 0) {
    return { path: canonicalRoot, exists: true };
  }
  const symlinkReason = options?.reasons?.symlink ?? 'STATE_DIR_SYMLINK';
  const unsafeReason = options?.reasons?.unsafe ?? 'UNSAFE_PATH';
  const label = options?.label ?? 'ui directory';
  const segments = relative.split(path.sep).filter((segment) => segment.length > 0);
  let current = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) {
      continue;
    }
    const next = path.join(current, segment);
    let stats: Stats;
    let alreadyExisted = true;
    try {
      stats = await lstat(next);
    } catch (err) {
      if (!isEnoent(err)) {
        throw toUiIoError(err, 'stat ui directory', { path: next });
      }
      alreadyExisted = false;
      if (options?.create !== true) {
        return { path: path.join(canonicalRoot, relative), exists: false };
      }
      try {
        await mkdir(next, { mode: 0o700 });
      } catch (mkdirErr) {
        if ((mkdirErr as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw toUiIoError(mkdirErr, 'create ui directory', { path: next });
        }
      }
      try {
        stats = await lstat(next);
      } catch (lstatErr) {
        throw toUiIoError(lstatErr, 'stat ui directory', { path: next });
      }
    }
    // Only check for case aliases if the entry already existed, or we're at the final
    // segment (where we might be about to interact with it). Intermediate segments in a
    // creation path don't need case-alias validation.
    const isLeafSegment = index === segments.length - 1;
    if (alreadyExisted || isLeafSegment) {
      await assertExactEntryName(current, segment, label);
    }
    if (stats.isSymbolicLink()) {
      throw new UiProtocolError(`${label} must not contain symlinks or junctions`, {
        reasonCode: symlinkReason,
        exitCode: 2,
        details: { label, path: next },
      });
    }
    if (!stats.isDirectory()) {
      throw new UiProtocolError(`${label} path component is not a directory`, {
        reasonCode: unsafeReason,
        exitCode: 2,
        details: { label, path: next },
      });
    }
    current = next;
  }
  return { path: current, exists: true };
}

export async function resolveRunScopeIdentity(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
  options?: { create?: boolean; label?: string },
): Promise<ResolvedSafeDir> {
  const resolved = await resolveSafeDirPath(repoRoot, uiScopeDir(repoRoot, stateDir, scope), {
    create: options?.create === true,
    label: options?.label ?? 'ui run directory',
  });
  if (resolved.exists) {
    await assertExactEntryName(resolved.path, `${runId}.json`, 'ui run record');
    await assertExactEntryName(resolved.path, runId, 'ui run directory');
  }
  return resolved;
}

export async function assertSafeRegularFile(
  filePath: string,
  options?: { label?: string },
): Promise<{ exists: boolean; stats?: Stats }> {
  const label = options?.label ?? 'ui record';
  let stats: Stats;
  try {
    stats = await lstat(filePath);
  } catch (err) {
    if (isEnoent(err)) {
      return { exists: false };
    }
    throw toUiIoError(err, 'stat ui record', { path: filePath });
  }
  if (stats.isSymbolicLink()) {
    throw unsafePathError(`${label} must not be a symlink`, filePath);
  }
  if (!stats.isFile()) {
    throw unsafePathError(`${label} must be a regular file`, filePath);
  }
  if (stats.nlink > 1) {
    throw unsafePathError(`${label} must not be a multi-hardlink file`, filePath, {
      nlink: stats.nlink,
    });
  }
  return { exists: true, stats };
}

interface ResolvedSafeFile {
  filePath: string;
  dirPath: string;
  dirExists: boolean;
}

async function resolveSafeFilePath(
  filePath: string,
  options?: { rootDir?: string; createParents?: boolean; label?: string },
): Promise<ResolvedSafeFile> {
  const resolved = path.resolve(filePath);
  if (!options?.rootDir) {
    return { filePath: resolved, dirPath: path.dirname(resolved), dirExists: true };
  }
  const dirResult = await resolveSafeDirPath(options.rootDir, path.dirname(resolved), {
    create: options.createParents === true,
    label: options.label,
  });
  return {
    filePath: path.join(dirResult.path, path.basename(resolved)),
    dirPath: dirResult.path,
    dirExists: dirResult.exists,
  };
}

export interface FileAccessOptions {
  rootDir?: string;
  label?: string;
  checkCaseAlias?: boolean;
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    throw toUiIoError(err, 'stat ui path', { path: filePath });
  }
}

export async function readFileIfExists(
  filePath: string,
  options?: FileAccessOptions,
): Promise<string | null> {
  const resolved = await resolveSafeFilePath(filePath, {
    rootDir: options?.rootDir,
    createParents: false,
    label: options?.label,
  });
  if (options?.rootDir && !resolved.dirExists) {
    return null;
  }
  if (!options?.rootDir) {
    let parentStats: Stats;
    try {
      parentStats = await lstat(resolved.dirPath);
    } catch (err) {
      if (isEnoent(err)) {
        return null;
      }
      throw toUiIoError(err, 'stat ui parent directory', { path: resolved.dirPath });
    }
    if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
      throw unsafePathError('Parent directory must not be a symlink', resolved.dirPath);
    }
  }
  // Check for case-alias file names before attempting to read (only if explicitly enabled).
  if (options?.checkCaseAlias === true) {
    await assertExactEntryName(resolved.dirPath, path.basename(resolved.filePath), options?.label ?? 'ui record');
  }
  const label = options?.label ?? 'ui record';
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(resolved.filePath, constants.O_RDONLY | noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return null;
    }
    if (code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR') {
      throw unsafePathError(`${label} must not be a symlink or directory`, resolved.filePath);
    }
    // Any other open failure is an unexpected filesystem error and fails closed.
    throw toUiIoError(err, `open ${label}`, { path: resolved.filePath });
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw unsafePathError(`${label} must be a regular file`, resolved.filePath);
    }
    if (stats.nlink > 1) {
      throw unsafePathError(`${label} must not be a multi-hardlink file`, resolved.filePath, {
        nlink: stats.nlink,
      });
    }
    return await handle.readFile({ encoding: 'utf8' });
  } catch (err) {
    if (err instanceof UiProtocolError) {
      throw err;
    }
    throw toUiIoError(err, `read ${label}`, { path: resolved.filePath });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function removeFileIfExists(
  filePath: string,
  options?: FileAccessOptions,
): Promise<boolean> {
  const resolved = await resolveSafeFilePath(filePath, {
    rootDir: options?.rootDir,
    createParents: false,
    label: options?.label,
  });
  if (options?.rootDir && !resolved.dirExists) {
    return false;
  }
  // Check for case-alias file names before attempting to remove (only if explicitly enabled).
  if (options?.checkCaseAlias === true) {
    const entryExists = await assertExactEntryName(resolved.dirPath, path.basename(resolved.filePath), options?.label ?? 'ui record');
    if (!entryExists) {
      return false;
    }
  }
  const check = await assertSafeRegularFile(resolved.filePath, {
    label: options?.label ?? 'ui record',
  });
  if (!check.exists) {
    return false;
  }
  try {
    await rm(resolved.filePath, { force: false });
    return true;
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    throw toUiIoError(err, 'remove ui record', { path: resolved.filePath });
  }
}

// The temp file lives next to its target, so its name must also respect the 255-byte
// file name limit even when the target name is already close to it.
export function buildAtomicTempFileName(filePath: string): string {
  const base = path.basename(filePath);
  const candidate = `.tmp-${base}-${process.pid}-${randomUUID()}`;
  if (uiFileNameBytes(candidate) <= UI_MAX_FILENAME_BYTES) {
    return candidate;
  }
  return assertUiFileNameLength(
    `.tmp-${uiIdDigest(base)}-${process.pid}-${randomUUID()}`,
    'ui temporary file name',
  );
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
  options?: FileAccessOptions,
): Promise<void> {
  const label = options?.label ?? 'ui record';
  const resolved = await resolveSafeFilePath(filePath, {
    rootDir: options?.rootDir,
    createParents: true,
    label,
  });
  if (!options?.rootDir) {
    try {
      const parentStats = await lstat(resolved.dirPath);
      if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
        throw unsafePathError('Parent directory must not be a symlink', resolved.dirPath);
      }
    } catch (err) {
      if (!isEnoent(err)) {
        if (err instanceof UiProtocolError) {
          throw err;
        }
        throw toUiIoError(err, 'stat parent directory', { path: resolved.dirPath });
      }
      await mkdir(resolved.dirPath, { recursive: true }).catch((mkdirErr: unknown) => {
        throw toUiIoError(mkdirErr, 'create parent directory', { path: resolved.dirPath });
      });
    }
  }
  await assertSafeRegularFile(resolved.filePath, { label });
  // A concurrent writer can take the temp file name before it is opened; only that
  // race is retried, every other failure fails closed.
  for (let attempt = 0; attempt < MAX_TEMP_NAME_ATTEMPTS; attempt += 1) {
    const tmpPath = path.join(
      resolved.dirPath,
      buildAtomicTempFileName(resolved.filePath),
    );
    let handle;
    let created = false;
    try {
      handle = await open(tmpPath, 'wx', 0o600);
      created = true;
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(tmpPath, resolved.filePath);
      break;
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      // Only remove a temp file that this attempt actually created; a name collision
      // belongs to another writer and must stay untouched.
      if (created) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        // The target may be a symlink that appeared since it was checked.
        throw unsafePathError(`${label} must not be a symlink`, resolved.filePath);
      }
      if (!created && code === 'EEXIST' && attempt < MAX_TEMP_NAME_ATTEMPTS - 1) {
        continue;
      }
      // Everything else fails closed as an explicit io error instead of a raw node error.
      throw toUiIoError(err, `atomic write ${label}`, { path: resolved.filePath });
    }
  }
  try {
    const dirHandle = await open(resolved.dirPath, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Directory fsync is not available on every platform; the rename is still atomic.
  }
}

export async function atomicWriteJson(
  filePath: string,
  value: unknown,
  options?: FileAccessOptions,
): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}