import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DraftError, type DraftContext } from './draft-types.js';

const CREATE_TARGET_PATTERN = /^docs\/specs\/[a-z0-9][a-z0-9_-]*\.md$/;
const BLOCKED_ADOPT_ROOTS = new Set(['.git', '.copilot-deliver', 'node_modules']);
const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}

export function lstatOrNull(
  filePath: string,
): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  return lstat(filePath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  });
}

export function containedRelative(parent: string, child: string): string | null {
  const rel = path.relative(parent, child);
  if (rel === '') {
    return '';
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

export function relativePosixPath(root: string, target: string): string {
  const rel = containedRelative(root, target);
  if (rel === null || rel === '') {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Path resolves outside the worktree.', 2);
  }
  return rel.split(path.sep).join('/');
}

export async function resolveCanonicalRoot(worktreeRoot: string): Promise<string> {
  if (
    typeof worktreeRoot !== 'string' ||
    worktreeRoot.trim().length === 0 ||
    worktreeRoot.includes('\0')
  ) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'worktreeRoot must be a non-empty path.', 2);
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(path.resolve(worktreeRoot));
  } catch {
    throw new DraftError('POLICY_UNSAFE_PATH', 'worktreeRoot does not exist.', 2);
  }
  const info = await lstatOrNull(canonicalRoot);
  if (info === null || info.isSymbolicLink() || !info.isDirectory()) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'worktreeRoot must be a directory.', 2);
  }
  return canonicalRoot;
}

export function validateCreateTarget(target: unknown): string {
  if (typeof target !== 'string' || !CREATE_TARGET_PATTERN.test(target)) {
    throw new DraftError(
      'POLICY_INVALID_TARGET',
      'create target must be a single-level lowercase ASCII slug.md under docs/specs/.',
      2,
    );
  }
  return target;
}

export function validateDraftScope(scope: unknown): asserts scope is string {
  if (typeof scope !== 'string' || !SCOPE_PATTERN.test(scope)) {
    throw new DraftError(
      'POLICY_INVALID_SCOPE',
      'scope must be a safe identifier supplied by the verified scope layer.',
      2,
    );
  }
}

export function validateAdoptTarget(target: unknown): string {
  if (
    typeof target !== 'string' ||
    target.length === 0 ||
    target.length > 1024 ||
    hasControlCharacter(target) ||
    target.includes('\\')
  ) {
    throw new DraftError('POLICY_INVALID_TARGET', 'adopt target must be a safe repo-relative path.', 2);
  }
  if (
    path.posix.isAbsolute(target) ||
    /^[A-Za-z]:/.test(target) ||
    target.startsWith('~') ||
    path.posix.normalize(target) !== target ||
    !target.endsWith('.md')
  ) {
    throw new DraftError('POLICY_INVALID_TARGET', 'adopt target must be an existing relative .md path.', 2);
  }
  const segments = target.split('/');
  if (
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..') ||
    BLOCKED_ADOPT_ROOTS.has(segments[0] ?? '')
  ) {
    throw new DraftError('POLICY_INVALID_TARGET', 'adopt target cannot contain traversal or blocked roots.', 2);
  }
  return target;
}

function resolveStateSegments(stateDir: string, root: string, rawRoot: string): string[] {
  if (
    typeof stateDir !== 'string' ||
    stateDir.trim().length === 0 ||
    hasControlCharacter(stateDir)
  ) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'stateDir must be a safe non-empty path.', 2);
  }
  if (stateDir.split(/[\\/]+/).includes('..')) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'stateDir must not contain parent traversal.', 2);
  }
  const candidate = path.resolve(rawRoot, stateDir);
  const fromRaw = containedRelative(rawRoot, candidate);
  const fromCanonical = containedRelative(root, candidate);
  const rel = fromRaw !== null && fromRaw !== '' ? fromRaw : fromCanonical;
  if (rel === null || rel === '') {
    throw new DraftError('POLICY_UNSAFE_PATH', 'stateDir must resolve inside the worktree.', 2);
  }
  const segments = rel.split(path.sep);
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'stateDir resolved to an unsafe path.', 2);
  }
  if (segments[0] === '.git' || (segments[0] === 'docs' && segments[1] === 'specs')) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'stateDir cannot target git metadata or docs/specs.', 2);
  }
  return segments;
}

async function walkSafeDirs(
  base: string,
  segments: string[],
  create: boolean,
): Promise<string | null> {
  let current = base;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info = await lstatOrNull(current);
    if (info === null) {
      if (!create) {
        return null;
      }
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
      info = await lstatOrNull(current);
      if (info === null) {
        return null;
      }
    }
    if (info.isSymbolicLink()) {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Path component is a symbolic link.', 2);
    }
    if (!info.isDirectory()) {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Path component is not a directory.', 2);
    }
  }
  return current;
}

export async function resolveDraftsDir(
  ctx: DraftContext,
  root: string,
  options: { create: boolean },
): Promise<string | null> {
  const paths = await resolveDraftStorePaths(ctx, root);
  return walkSafeDirs(
    root,
    [...paths.stateDirRel.split('/'), 'ui-v1', 'drafts'],
    options.create,
  );
}

export interface DraftStorePaths {
  stateDir: string;
  draftsDir: string;
  stateDirRel: string;
  draftsDirRel: string;
}

export async function resolveDraftStorePaths(
  ctx: DraftContext,
  root: string,
): Promise<DraftStorePaths> {
  const rawRoot = path.resolve(ctx.worktreeRoot);
  const segments = resolveStateSegments(ctx.stateDir, root, rawRoot);
  const stateDir = path.join(root, ...segments);
  const draftsDir = path.join(stateDir, 'ui-v1', 'drafts');
  return {
    stateDir,
    draftsDir,
    stateDirRel: relativePosixPath(root, stateDir),
    draftsDirRel: relativePosixPath(root, draftsDir),
  };
}

export async function ensureSafeDirectories(
  root: string,
  segments: string[],
): Promise<string> {
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === '.' ||
        segment === '..' ||
        segment.includes('/') ||
        segment.includes('\\'),
    )
  ) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Directory segments are not safe.', 2);
  }
  const result = await walkSafeDirs(root, segments, true);
  if (result === null) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Directory could not be prepared safely.', 2);
  }
  return result;
}

export async function assertCreateTargetAvailable(root: string, target: string): Promise<void> {
  const segments = target.split('/');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] ?? '');
    const info = await lstatOrNull(current);
    if (info === null) {
      return;
    }
    if (info.isSymbolicLink()) {
      throw new DraftError('POLICY_UNSAFE_PATH', `Target path contains a symlink: ${target}`, 2);
    }
    if (index === segments.length - 1) {
      throw new DraftError(
        'DRAFT_TARGET_EXISTS',
        `Target already exists; use adopt instead: ${target}`,
        2,
      );
    }
    if (!info.isDirectory()) {
      throw new DraftError('POLICY_UNSAFE_PATH', `Target parent is not a directory: ${target}`, 2);
    }
  }
}

export async function resolveAdoptTarget(root: string, target: string): Promise<string> {
  const segments = target.split('/');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] ?? '');
    const info = await lstatOrNull(current);
    if (info === null) {
      throw new DraftError('DRAFT_TARGET_NOT_FOUND', `Adopt target does not exist: ${target}`, 1);
    }
    if (info.isSymbolicLink()) {
      throw new DraftError('POLICY_UNSAFE_PATH', `Adopt target contains a symlink: ${target}`, 2);
    }
    const isLast = index === segments.length - 1;
    if (isLast && !info.isFile()) {
      throw new DraftError('DRAFT_TARGET_NOT_FOUND', `Adopt target is not a regular file: ${target}`, 1);
    }
    if (!isLast && !info.isDirectory()) {
      throw new DraftError('DRAFT_TARGET_NOT_FOUND', `Adopt parent is not a directory: ${target}`, 1);
    }
  }
  const resolved = await realpath(current);
  const rel = containedRelative(root, resolved);
  if (rel === null || rel === '') {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Adopt target resolves outside the worktree.', 2);
  }
  return current;
}

export async function readRegularFileNoFollow(filePath: string): Promise<Buffer> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Refusing to follow a symbolic link.', 2);
    }
    if (code === 'ENOENT') {
      throw new DraftError('DRAFT_TARGET_NOT_FOUND', 'File does not exist.', 1);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new DraftError('DRAFT_TARGET_NOT_FOUND', 'Path is not a regular file.', 1);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function toRepoRelativePath(root: string, target: string): Promise<string> {
  const resolved = await realpath(target);
  const rel = containedRelative(root, resolved);
  if (rel === null || rel === '') {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Draft path resolved outside the worktree.', 2);
  }
  return rel.split(path.sep).join('/');
}
