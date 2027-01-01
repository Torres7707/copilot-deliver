import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';

export const DEFAULT_SNAPSHOT_MAX_FILE_BYTES = 1024 * 1024;
export const DEFAULT_SNAPSHOT_MAX_ENTRIES = 5000;

/** Repo-relative IPC paths excluded from content snapshots (listed in exclusions). */
export const DEFAULT_IPC_EXCLUSIONS = [
  '.copilot-deliver/ipc',
  '.copilot-deliver/pipe.sock',
  '.copilot-deliver/state/ui-v1/ipc',
  '.copilot-deliver/state/ui-v1/*/ipc',
  '.copilot-deliver/state/ui-v1/*/*/ipc',
  '.copilot-deliver/state/ui-v1/*/*/ops/pending',
  '.copilot-deliver/state/ui-v1/worktree.lock',
] as const;

export const PROTECTED_ASSETS = [
  '.copilot-deliver.json',
  '.github/copilot-deliver/trusted-specs.json',
  '.github/CODEOWNERS',
  'CODEOWNERS',
  '.gitignore',
] as const;

export const SNAPSHOT_EXCLUSION_REASONS = [
  'ipc',
  'sensitive',
  'link',
  'too_large',
  'entry_limit',
] as const;
export type SnapshotExclusionReason = (typeof SNAPSHOT_EXCLUSION_REASONS)[number];
export type SnapshotCategory = 'worktree' | 'ignored' | 'protected';

const SENSITIVE_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.vscode',
  '.idea',
  '.config',
  'sessions',
  'chat-sessions',
  'private',
  'keychain',
  'node_modules',
]);
const SENSITIVE_NAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  'credentials.json',
  'secrets.json',
  'ui-prefs.json',
  'trust.json',
]);
const SENSITIVE_SUFFIX = /\.(pem|key|p12|pfx|jks|keystore|sqlite|sqlite3|db)$/;

export interface SnapshotEntry {
  path: string;
  category: SnapshotCategory;
  kind: 'file' | 'too_large';
  size: number;
  sha256?: string;
}

export interface SnapshotExclusion {
  path: string;
  reason: SnapshotExclusionReason;
}

export interface ReviewSnapshot {
  capturedAt: string;
  head: string | null;
  indexDigest: string;
  worktreeDigest: string;
  ignoredDigest: string;
  protectedDigest: string;
  entries: SnapshotEntry[];
  worktree: SnapshotEntry[];
  ignored: SnapshotEntry[];
  protected: SnapshotEntry[];
  exclusions: SnapshotExclusion[];
  incomplete: boolean;
  limits: { maxFileBytes: number; maxEntries: number };
}

export interface TakeSnapshotOptions {
  repoRoot: string;
  ipcExclusions?: readonly string[];
  maxFileBytes?: number;
  maxEntries?: number;
  now?: string;
  commandRunner?: CommandRunner;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Rejects traversal, absolute paths, drive prefixes, NUL and backslashes. */
export function normalizeSnapshotRelativePath(input: string): string | null {
  if (input.length === 0 || input.includes('\0') || input.includes('\\')) {
    return null;
  }
  if (path.isAbsolute(input) || /^[a-zA-Z]:/.test(input)) {
    return null;
  }
  const segments: string[] = [];
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      return null;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : null;
}

export function isSensitiveSnapshotPath(relPosix: string): boolean {
  const parts = relPosix.split('/');
  if (parts.some((part) => SENSITIVE_SEGMENTS.has(part.toLowerCase()))) {
    return true;
  }
  const base = parts[parts.length - 1]?.toLowerCase() ?? '';
  return (
    SENSITIVE_NAMES.has(base) ||
    base.startsWith('id_rsa') ||
    base.startsWith('id_ed25519') ||
    base.startsWith('.env.') ||
    SENSITIVE_SUFFIX.test(base)
  );
}

export function isProtectedSnapshotAsset(relPosix: string): boolean {
  return (PROTECTED_ASSETS as readonly string[]).includes(relPosix);
}

function escapeGlob(part: string): string {
  return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchesIpcPattern(relPosix: string, pattern: string): boolean {
  const parts = relPosix.split('/').filter((part) => part.length > 0);
  const patternParts = pattern.split('/').filter((part) => part.length > 0);
  let pi = 0;
  let si = 0;
  while (pi < patternParts.length) {
    const token = patternParts[pi];
    if (token === undefined) {
      return false;
    }
    if (token === '**') {
      if (pi === patternParts.length - 1) {
        return true;
      }
      for (let skip = si; skip <= parts.length; skip += 1) {
        if (matchesIpcPattern(parts.slice(skip).join('/'), patternParts.slice(pi + 1).join('/'))) {
          return true;
        }
      }
      return false;
    }
    const segment = parts[si];
    if (segment === undefined) {
      return false;
    }
    const regex = new RegExp(`^${token === '*' ? '[^/]+' : escapeGlob(token)}$`);
    if (!regex.test(segment)) {
      return false;
    }
    pi += 1;
    si += 1;
  }
  // A matched directory pattern also excludes every descendant path.
  return true;
}

export function matchesIpcExclusion(
  relPosix: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => matchesIpcPattern(relPosix, pattern));
}

function digestEntries(entries: SnapshotEntry[]): string {
  const canonical = entries
    .map((entry) => [entry.path, entry.category, entry.kind, entry.size, entry.sha256 ?? ''])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return sha256(JSON.stringify(canonical));
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

async function readRegularDigest(abs: string, expectedSize: number): Promise<string | null> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(abs, flags);
  try {
    const stats: Stats = await handle.stat();
    if (!stats.isFile() || stats.nlink > 1 || stats.size !== expectedSize) {
      return null;
    }
    return sha256(await handle.readFile());
  } finally {
    await handle.close();
  }
}

async function gitStdout(
  runner: CommandRunner,
  root: string,
  args: string[],
): Promise<string | null> {
  const result = await runner.run('git', ['-C', root, ...args], { cwd: root });
  if (result.exitCode !== 0) {
    return null;
  }
  return result.stdout;
}

/** Read-only before/after observation of HEAD, index, worktree, ignored and protected assets. */
export async function takeReviewSnapshot(options: TakeSnapshotOptions): Promise<ReviewSnapshot> {
  const rawRoot = path.resolve(options.repoRoot);
  let root: string;
  try {
    root = await realpath(rawRoot);
    const stats = await lstat(root);
    if (!stats.isDirectory()) {
      throw new Error('not a directory');
    }
  } catch (err) {
    throw new UiProtocolError(`Cannot canonicalize snapshot root: ${rawRoot}`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      cause: err,
    });
  }

  const maxFileBytes = options.maxFileBytes ?? DEFAULT_SNAPSHOT_MAX_FILE_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_SNAPSHOT_MAX_ENTRIES;
  const extraIpc = options.ipcExclusions ?? [];
  const ipcPatterns: string[] = [...DEFAULT_IPC_EXCLUSIONS];
  for (const pattern of extraIpc) {
    const normalized = normalizeSnapshotRelativePath(pattern);
    if (normalized === null) {
      throw new UiProtocolError(`Unsafe IPC exclusion pattern: ${pattern}`, {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
        details: { pattern },
      });
    }
    ipcPatterns.push(normalized);
  }

  const runner = options.commandRunner ?? new NodeCommandRunner();
  const headRaw = await gitStdout(runner, root, ['rev-parse', 'HEAD']);
  const head = headRaw?.trim().match(/^[0-9a-f]{40}$/)?.[0] ?? null;
  const indexRaw = await gitStdout(runner, root, ['ls-files', '--stage', '-z']);
  const ignoredRaw = await gitStdout(runner, root, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
  ]);
  const indexDigest = sha256(indexRaw ?? '');
  const ignoredSet = new Set<string>();
  for (const candidate of (ignoredRaw ?? '').split('\0')) {
    if (candidate.length === 0) {
      continue;
    }
    const normalized = normalizeSnapshotRelativePath(candidate);
    if (normalized !== null) {
      ignoredSet.add(normalized);
    }
  }

  const entries: SnapshotEntry[] = [];
  const exclusions: SnapshotExclusion[] = [];
  let incomplete = false;

  /** Enumerates IPC paths by name only; never reads file content or follows links. */
  async function collectIpcExclusions(abs: string, relPosix: string): Promise<void> {
    let stats: Stats;
    try {
      stats = await lstat(abs);
    } catch (err) {
      if (isEnoent(err)) {
        return;
      }
      throw err;
    }
    exclusions.push({ path: relPosix, reason: 'ipc' });
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return;
    }
    const dirents = await readdir(abs, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      await collectIpcExclusions(path.join(abs, dirent.name), `${relPosix}/${dirent.name}`);
    }
  }

  async function walk(dirAbs: string, relPrefix: string): Promise<void> {
    const dirents = await readdir(dirAbs, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      const relPosix = relPrefix.length > 0 ? `${relPrefix}/${dirent.name}` : dirent.name;
      const abs = path.join(dirAbs, dirent.name);
      if (relPosix === '.git') {
        // Git metadata is captured through HEAD/index digests, never read as files.
        exclusions.push({ path: '.git', reason: 'sensitive' });
        continue;
      }
      if (normalizeSnapshotRelativePath(relPosix) === null) {
        exclusions.push({ path: relPosix, reason: 'sensitive' });
        incomplete = true;
        continue;
      }
      if (matchesIpcExclusion(relPosix, ipcPatterns)) {
        await collectIpcExclusions(abs, relPosix);
        continue;
      }
      let stats: Stats;
      try {
        stats = await lstat(abs);
      } catch (err) {
        if (isEnoent(err)) {
          continue;
        }
        throw err;
      }
      if (stats.isSymbolicLink()) {
        exclusions.push({ path: relPosix, reason: 'link' });
        incomplete = true;
        continue;
      }
      if (isSensitiveSnapshotPath(relPosix)) {
        exclusions.push({ path: relPosix, reason: 'sensitive' });
        incomplete = true;
        continue;
      }
      if (stats.isDirectory()) {
        await walk(abs, relPosix);
        continue;
      }
      if (!stats.isFile()) {
        exclusions.push({ path: relPosix, reason: 'ipc' });
        continue;
      }
      if (stats.nlink > 1) {
        exclusions.push({ path: relPosix, reason: 'link' });
        incomplete = true;
        continue;
      }
      if (entries.length >= maxEntries) {
        exclusions.push({ path: relPosix, reason: 'entry_limit' });
        incomplete = true;
        continue;
      }
      const category: SnapshotCategory = isProtectedSnapshotAsset(relPosix)
        ? 'protected'
        : ignoredSet.has(relPosix)
          ? 'ignored'
          : 'worktree';
      if (stats.size > maxFileBytes) {
        entries.push({ path: relPosix, category, kind: 'too_large', size: stats.size });
        exclusions.push({ path: relPosix, reason: 'too_large' });
        incomplete = true;
        continue;
      }
      const digest = await readRegularDigest(abs, stats.size);
      if (digest === null) {
        exclusions.push({ path: relPosix, reason: 'link' });
        incomplete = true;
        continue;
      }
      entries.push({ path: relPosix, category, kind: 'file', size: stats.size, sha256: digest });
    }
  }

  await walk(root, '');
  entries.sort((a, b) => a.path.localeCompare(b.path));
  exclusions.sort((a, b) => a.path.localeCompare(b.path));
  const worktree = entries.filter((entry) => entry.category === 'worktree');
  const ignored = entries.filter((entry) => entry.category === 'ignored');
  const protectedEntries = entries.filter((entry) => entry.category === 'protected');

  return {
    capturedAt: options.now ?? new Date().toISOString(),
    head,
    indexDigest,
    worktreeDigest: digestEntries(entries),
    ignoredDigest: digestEntries(ignored),
    protectedDigest: digestEntries(protectedEntries),
    entries,
    worktree,
    ignored,
    protected: protectedEntries,
    exclusions,
    incomplete,
    limits: { maxFileBytes, maxEntries },
  };
}
