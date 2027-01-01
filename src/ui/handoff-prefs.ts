import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import type { HandoffPrefs, ResolveHandoffPrefsOptions } from './handoff-types.js';
import { HANDOFF_PREFS_FILE_VERSION } from './handoff-types.js';

/** User-side prefs live under HOME only; never in repo files, commits or logs. */
export const HANDOFF_PREFS_RELATIVE_PATH = path.join('.copilot-deliver', 'ui-prefs.json');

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

function prefsError(message: string, reasonCode: 'POLICY_FORBIDDEN_FIELD' | 'INVALID_INPUT' | 'PARSE_ERROR'): never {
  throw new UiProtocolError(message, { reasonCode });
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

async function readPrefsFileIfRegular(filePath: string): Promise<string | null> {
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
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
  const filePath = path.join(home, HANDOFF_PREFS_RELATIVE_PATH);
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

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export async function saveHandoffPrefs(
  prefs: unknown,
  options: { env?: Record<string, string | undefined>; homeDir?: string; repoRoot?: string } = {},
): Promise<string> {
  const valid = validateHandoffPrefs(prefs);
  const home = options.homeDir ?? resolveHandoffPrefsHome(options.env ?? process.env);
  if (home === null) {
    throw new UiProtocolError('HOME is not available for user-side handoff prefs', { reasonCode: 'PRECONDITION_FAILED' });
  }
  const filePath = path.join(home, HANDOFF_PREFS_RELATIVE_PATH);
  if (options.repoRoot !== undefined && isInsideRoot(path.resolve(options.repoRoot), path.resolve(filePath))) {
    throw new UiProtocolError('Handoff prefs must never be written inside the repository', {
      reasonCode: 'POLICY_FORBIDDEN_FIELD',
    });
  }
  try {
    await realpath(home);
    if (options.repoRoot !== undefined) {
      const realRepo = await realpath(options.repoRoot).catch(() => null);
      const realFile = await realpath(filePath).catch(() => filePath);
      if (realRepo !== null && isInsideRoot(realRepo, realFile)) {
        throw new UiProtocolError('Handoff prefs must never be written inside the repository', {
          reasonCode: 'POLICY_FORBIDDEN_FIELD',
        });
      }
    }
  } catch (err) {
    if (err instanceof UiProtocolError) {
      throw err;
    }
    throw new UiProtocolError('HOME is not a real directory for handoff prefs', { reasonCode: 'PRECONDITION_FAILED' });
  }
  try {
    const existing = await lstat(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new UiProtocolError('Refusing to write handoff prefs through a symlink or non-regular file', {
        reasonCode: 'UNSAFE_PATH',
      });
    }
  } catch (err) {
    if (err instanceof UiProtocolError) {
      throw err;
      }
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new UiProtocolError('Unable to inspect handoff prefs file', { reasonCode: 'PRECONDITION_FAILED', cause: err });
    }
  }
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(valid, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  const handle = await open(temp, fsConstants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, filePath);
  return filePath;
}
