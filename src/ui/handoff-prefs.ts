import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import type { HandoffPrefs, ResolveHandoffPrefsOptions } from './handoff-types.js';
import { HANDOFF_PREFS_FILE_VERSION } from './handoff-types.js';

/** User-side prefs live under HOME only; never in repo files, commits or logs. */
export const HANDOFF_PREFS_RELATIVE_PATH = path.join('.copilot-deliver', 'ui-prefs.json');

const PREFS_DIR_NAME = '.copilot-deliver';
const PREFS_FILE_NAME = 'ui-prefs.json';

const WORKTREE_KEY = /^w-[0-9a-f]{16}$/;
/** Preferences hold model-only fields; trust-anchor-like keys are refused outright. */
const FORBIDDEN_PREFS_KEYS = new Set(
  [
    'trustanchor',
    'reviewedcommit',
    'baseref',
    'approved',
    'approvedby',
    'approvedat',
    'policy',
    'registry',
    'sha256',
  ].map((key) => key.toLowerCase()),
);

type PrefsReasonCode = 'POLICY_FORBIDDEN_FIELD' | 'INVALID_INPUT' | 'PARSE_ERROR' | 'PRECONDITION_FAILED' | 'UNSAFE_PATH';

function prefsError(message: string, reasonCode: PrefsReasonCode, cause?: unknown): never {
  throw new UiProtocolError(message, cause === undefined ? { reasonCode } : { reasonCode, cause });
}

function walkPrefsKeys(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach((item) => walkPrefsKeys(item));
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PREFS_KEYS.has(key.toLowerCase())) {
      prefsError(`Handoff prefs hold model preferences only; field "${key}" is forbidden`, 'POLICY_FORBIDDEN_FIELD');
    }
    walkPrefsKeys(nested);
  }
}

function validateHandoffPrefs(value: unknown): HandoffPrefs {
  walkPrefsKeys(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    prefsError('Handoff prefs must be an object', 'INVALID_INPUT');
  }
  const record = value as Record<string, unknown>;
  if (record.version !== HANDOFF_PREFS_FILE_VERSION) {
    prefsError('Unsupported handoff prefs version', 'INVALID_INPUT');
  }
  const projectsRaw = record.projects;
  if (projectsRaw === null || typeof projectsRaw !== 'object' || Array.isArray(projectsRaw)) {
    prefsError('Handoff prefs.projects must be an object keyed by worktreeKey', 'INVALID_INPUT');
  }
  for (const key of Object.keys(projectsRaw as Record<string, unknown>)) {
    if (!WORKTREE_KEY.test(key)) {
      prefsError(`Invalid worktreeKey in handoff prefs: ${key}`, 'INVALID_INPUT');
    }
  }
  return value as HandoffPrefs;
}

/** Strict parser: trust-anchor fields throw POLICY_FORBIDDEN_FIELD; bad JSON throws PARSE_ERROR. */
export const HandoffPrefsSchema = {
  parse(input: unknown): HandoffPrefs {
    if (typeof input === 'string') {
      prefsError('Handoff prefs must be parsed JSON', 'PARSE_ERROR');
    }
    return validateHandoffPrefs(input);
  },
};

export function parseHandoffPrefs(input: unknown): HandoffPrefs {
  if (typeof input === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch (err) {
      throw new UiProtocolError('Handoff prefs are not valid JSON', { reasonCode: 'PARSE_ERROR', cause: err });
    }
    return validateHandoffPrefs(parsed);
  }
  return validateHandoffPrefs(input);
}

export function resolveHandoffPrefsHome(env: Record<string, string | undefined> = process.env): string | null {
  const home = env.HOME ?? (process.platform === 'win32' ? env.USERPROFILE : undefined);
  if (home === undefined || home.trim().length === 0 || !path.isAbsolute(home)) {
    return null;
  }
  return home;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Resolves `target` through its deepest existing ancestor, so symlinked parents are followed. */
async function resolveThroughExistingAncestor(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const real = await realpath(resolved).catch(() => null);
  if (real !== null) {
    return real;
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    return resolved;
  }
  return path.join(await resolveThroughExistingAncestor(parent), path.basename(resolved));
}

/** The repository root that owns `cwd`, or null when `cwd` is not inside a repository. */
async function detectProjectRoot(cwd: string): Promise<string | null> {
  let current = path.resolve(cwd);
  for (;;) {
    const marker = await lstat(path.join(current, '.git')).catch(() => null);
    if (marker !== null) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/** Every root that must never contain user-side preferences. */
async function resolveProjectRoots(options: ResolveHandoffPrefsOptions): Promise<string[]> {
  const roots: string[] = [];
  if (options.repoRoot !== undefined) {
    roots.push(path.resolve(options.repoRoot));
  }
  const detected = await detectProjectRoot(options.cwd ?? process.cwd());
  if (detected !== null) {
    roots.push(detected);
  }
  const resolved: string[] = [];
  for (const root of roots) {
    resolved.push(await realpath(root).catch(() => root));
  }
  return resolved;
}

/** True when any component below `home` is a symlink (the `.copilot-deliver` parent chain). */
async function hasSymlinkedParent(home: string, dirPath: string): Promise<boolean> {
  const relative = path.relative(path.resolve(home), path.resolve(dirPath));
  let current = path.resolve(home);
  for (const part of relative.split(path.sep).filter((entry) => entry.length > 0)) {
    current = path.join(current, part);
    const stat = await lstat(current).catch(() => null);
    if (stat === null) {
      return false;
    }
    if (stat.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

interface PrefsLocation {
  ok: boolean;
  reasonCode: PrefsReasonCode;
  message: string;
}

const PREFS_LOCATION_OK: PrefsLocation = { ok: true, reasonCode: 'PRECONDITION_FAILED', message: '' };

/** Checks that the prefs location is user-side state: outside every project and never symlinked. */
async function checkPrefsLocation(
  filePath: string,
  dirPath: string,
  home: string,
  options: ResolveHandoffPrefsOptions,
): Promise<PrefsLocation> {
  const roots = await resolveProjectRoots(options);
  const candidates = new Set<string>([path.resolve(filePath), await resolveThroughExistingAncestor(filePath)]);
  for (const root of roots) {
    for (const candidate of candidates) {
      if (isInsideRoot(root, candidate)) {
        return {
          ok: false,
          reasonCode: 'POLICY_FORBIDDEN_FIELD',
          message: 'Handoff prefs must never be written inside the repository',
        };
      }
    }
  }
  if (await hasSymlinkedParent(home, dirPath)) {
    return {
      ok: false,
      reasonCode: 'UNSAFE_PATH',
      message: 'Refusing to use a symlinked handoff prefs directory',
    };
  }
  return PREFS_LOCATION_OK;
}

/** Returns null when prefs are missing, unreadable, not a regular file, symlinked, hard-linked or unparsable. */
async function readPrefsFileIfRegular(filePath: string): Promise<string | null> {
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return null;
    }
    if (stat.nlink > 1) {
      // A hard-linked file shares its inode with another path: it is not user-side state.
      return null;
    }
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** Returns null when prefs are missing, unreadable, not a regular file, symlinked or unparsable. */
export async function readHandoffPrefs(options: ResolveHandoffPrefsOptions = {}): Promise<HandoffPrefs | null> {
  const home = options.homeDir ?? resolveHandoffPrefsHome(options.env ?? process.env);
  if (home === null) {
    return null;
  }
  const dirPath = path.join(home, PREFS_DIR_NAME);
  const filePath = path.join(dirPath, PREFS_FILE_NAME);
  // A prefs location inside a project, or behind a symlinked parent, is never user-side state.
  const location = await checkPrefsLocation(filePath, dirPath, home, options);
  if (!location.ok) {
    return null;
  }
  const text = await readPrefsFileIfRegular(filePath);
  if (text === null) {
    return null;
  }
  try {
    return parseHandoffPrefs(text);
  } catch {
    return null;
  }
}

/**
 * Creates `filePath` with O_CREAT|O_EXCL: an existing file, symlink or hard link is never
 * clobbered and never followed. The caller owns the cleanup of a failed write.
 */
export async function createExclusiveTempFile(filePath: string, contents: string): Promise<void> {
  const handle = await open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => undefined);
    await unlink(filePath).catch(() => undefined);
    throw err;
  }
  await handle.close();
}

export async function saveHandoffPrefs(prefs: unknown, options: ResolveHandoffPrefsOptions = {}): Promise<string> {
  const valid = validateHandoffPrefs(prefs);
  const home = options.homeDir ?? resolveHandoffPrefsHome(options.env ?? process.env);
  if (home === null) {
    throw new UiProtocolError('HOME is not available for user-side handoff prefs', { reasonCode: 'PRECONDITION_FAILED' });
  }
  const dirPath = path.join(home, PREFS_DIR_NAME);
  const filePath = path.join(dirPath, PREFS_FILE_NAME);

  const location = await checkPrefsLocation(filePath, dirPath, home, options);
  if (!location.ok) {
    prefsError(location.message, location.reasonCode);
  }

  let existing: Stats | null = null;
  try {
    existing = await lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      prefsError('Unable to inspect handoff prefs file', 'PRECONDITION_FAILED', err);
    }
  }
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      prefsError('Refusing to write handoff prefs through a symlink', 'UNSAFE_PATH');
    }
    if (existing.nlink > 1) {
      prefsError('Refusing to write handoff prefs over a hard-linked file', 'UNSAFE_PATH');
    }
    if (!existing.isFile() && !existing.isDirectory()) {
      prefsError('Refusing to write handoff prefs over a non-regular file', 'UNSAFE_PATH');
    }
  }

  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(dirPath).catch(() => null);
  if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    prefsError('Refusing to write handoff prefs into a non-directory or symlinked directory', 'UNSAFE_PATH');
  }

  const tempPath = path.join(dirPath, `.${PREFS_FILE_NAME}.${randomUUID()}.tmp`);
  try {
    await createExclusiveTempFile(tempPath, `${JSON.stringify(valid, null, 2)}\n`);
    await rename(tempPath, filePath);
  } catch (err) {
    // Exception cleanup: a failed atomic write never leaves a temp file behind.
    await unlink(tempPath).catch(() => undefined);
    if (err instanceof UiProtocolError) {
      throw err;
    }
    if (existing !== null && existing.isDirectory()) {
      prefsError('Refusing to replace a directory at the handoff prefs path', 'UNSAFE_PATH', err);
    }
    prefsError('Unable to write handoff prefs', 'PRECONDITION_FAILED', err);
  }
  return filePath;
}
