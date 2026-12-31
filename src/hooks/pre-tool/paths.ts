import { access, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesPathPattern, normalizeRepoPath } from '../../audit/protected-paths.js';
import { DEFAULT_CONFIG_FILENAME, DEFAULT_PROTECTED_PATHS, loadConfig } from '../../core/config.js';
import { ExecGitClient } from '../../core/git.js';
import {
  ALWAYS_PROTECTED_ANCESTORS,
  ALWAYS_PROTECTED_PATHS,
  ENV_BASENAME_REGEX,
  ENV_REF_REGEX,
} from './constants.js';

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export async function resolveWithExistingParent(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    const parent = path.dirname(targetPath);
    if (parent === targetPath) {
      return targetPath;
    }
    const resolvedParent = await resolveWithExistingParent(parent);
    return path.join(resolvedParent, path.basename(targetPath));
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function entryExistsOnDisk(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveRepoRoot(realCwd: string): Promise<string> {
  const git = new ExecGitClient();
  try {
    if (await git.isGitRepo(realCwd)) {
      const top = await git.getRepoRoot(realCwd);
      return await realpath(top).catch(() => path.resolve(top));
    }
  } catch {
    // Fallback to ancestor marker search below.
  }

  let current = realCwd;
  while (true) {
    if (
      (await pathExists(path.join(current, '.git'))) ||
      (await pathExists(path.join(current, DEFAULT_CONFIG_FILENAME)))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return realCwd;
    }
    current = parent;
  }
}

export async function loadProtectedPaths(repoRoot: string, cwd: string): Promise<string[]> {
  const merged = new Set<string>(ALWAYS_PROTECTED_PATHS);
  let loadedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS;

  for (const base of [repoRoot, cwd]) {
    const configPath = path.join(base, DEFAULT_CONFIG_FILENAME);
    try {
      await access(configPath);
      const config = await loadConfig(base);
      loadedPaths = config.protectedPaths;
      break;
    } catch (err) {
      if (!isEnoent(err)) {
        loadedPaths = DEFAULT_PROTECTED_PATHS;
        break;
      }
    }
  }

  for (const entry of loadedPaths) {
    merged.add(entry);
  }
  return [...merged];
}

export function buildProtectedAncestors(protectedPaths: readonly string[]): Set<string> {
  const ancestors = new Set<string>(ALWAYS_PROTECTED_ANCESTORS);
  for (const rawPattern of protectedPaths) {
    const normalized = normalizeRepoPath(rawPattern);
    if (normalized.length === 0) {
      continue;
    }
    const segments = normalized.split('/').filter((segment) => segment.length > 0);
    for (let i = 1; i < segments.length; i += 1) {
      const prefix = segments.slice(0, i).join('/');
      if (prefix.length > 0 && !prefix.includes('*') && !prefix.includes('?')) {
        ancestors.add(prefix);
      }
    }
    if (rawPattern.trim().endsWith('/') && !normalized.includes('*') && !normalized.includes('?')) {
      ancestors.add(normalized);
    }
  }
  return ancestors;
}

export function decodeCandidatePath(raw: string): string {
  let value = raw.trim().replace(/^['"]|['"]$/g, '');
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(new URL(value));
    } catch {
      const stripped = value.replace(/^file:\/\//i, '');
      try {
        value = decodeURIComponent(stripped);
      } catch {
        value = stripped;
      }
    }
  }
  return value.trim();
}

export async function toRepoRelativeCandidates(
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
): Promise<string[]> {
  const decoded = decodeCandidatePath(rawPath);
  if (decoded.length === 0) {
    return [];
  }

  const normalizedRaw = normalizeRepoPath(decoded);
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(realCwd, decoded);
  const resolved = await resolveWithExistingParent(abs);
  const rel = path.relative(realRepoRoot, resolved).replaceAll('\\', '/');
  const normalizedRel = normalizeRepoPath(rel);

  const candidates = new Set<string>();
  if (normalizedRel.length > 0) {
    candidates.add(normalizedRel);
  }
  if (normalizedRel.startsWith('../')) {
    const stripped = normalizedRel.replace(/^(?:\.\.\/)+/, '');
    if (stripped.length > 0) {
      candidates.add(stripped);
    }
  }
  if (normalizedRaw.length > 0 && !path.isAbsolute(decoded)) {
    candidates.add(normalizedRaw);
    if (normalizedRaw.startsWith('../')) {
      const stripped = normalizedRaw.replace(/^(?:\.\.\/)+/, '');
      if (stripped.length > 0) {
        candidates.add(stripped);
      }
    }
  }
  return [...candidates];
}

export function isForbiddenEnvPath(rawPath: string): boolean {
  const decoded = decodeCandidatePath(rawPath).replaceAll('\\', '/');
  if (decoded.length === 0) {
    return false;
  }
  const segments = decoded.split('/').filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (ENV_BASENAME_REGEX.test(segment) && segment.toLowerCase() !== '.env.example') {
      return true;
    }
  }
  return false;
}

export function findForbiddenEnvRef(text: string): string | null {
  ENV_REF_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENV_REF_REGEX.exec(text)) !== null) {
    const token = match[1];
    if (token && token.toLowerCase() !== '.env.example') {
      return token;
    }
  }
  return null;
}

export async function matchesAnyProtectedPath(
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
  protectedPaths: readonly string[],
): Promise<string | null> {
  const candidates = await toRepoRelativeCandidates(realCwd, realRepoRoot, rawPath);
  for (const candidate of candidates) {
    for (const pattern of protectedPaths) {
      if (matchesPathPattern(candidate, pattern)) {
        return pattern;
      }
    }
  }
  return null;
}

export async function matchesProtectedOrAncestor(
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<string | null> {
  const direct = await matchesAnyProtectedPath(realCwd, realRepoRoot, rawPath, protectedPaths);
  if (direct) {
    return direct;
  }
  const decoded = decodeCandidatePath(rawPath);
  if (
    path.isAbsolute(decoded) &&
    !(await isPathInsideRepo(realCwd, realRepoRoot, decoded))
  ) {
    return null;
  }
  const candidates = await toRepoRelativeCandidates(realCwd, realRepoRoot, rawPath);
  for (const candidate of candidates) {
    const clean = candidate.replace(/\/+$/, '');
    if (protectedAncestors.has(clean)) {
      return `${clean}/`;
    }
  }
  return null;
}

export function isStrictRepoScript(
  effectiveCwd: string,
  realRepoRoot: string,
  rawPath: string,
  allowedRepoRelPaths: ReadonlySet<string>,
): boolean {
  const decoded = decodeCandidatePath(rawPath);
  if (decoded.length === 0) {
    return false;
  }
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(effectiveCwd, decoded);
  const rel = path.relative(realRepoRoot, abs).replaceAll('\\', '/');
  if (rel.length === 0 || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return false;
  }
  return allowedRepoRelPaths.has(normalizeRepoPath(rel));
}

export async function isPathInsideRepo(
  effectiveCwd: string,
  realRepoRoot: string,
  rawPath: string,
): Promise<boolean> {
  const decoded = decodeCandidatePath(rawPath);
  if (decoded.length === 0) {
    return false;
  }
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(effectiveCwd, decoded);
  const resolved = await resolveWithExistingParent(abs);
  const rel = path.relative(realRepoRoot, resolved).replaceAll('\\', '/');
  if (rel.length === 0) {
    return true;
  }
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
}

export async function targetsRepositoryPath(
  cwd: string,
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
): Promise<boolean> {
  return (
    (await isPathInsideRepo(cwd, realRepoRoot, rawPath)) ||
    (await isPathInsideRepo(realCwd, realRepoRoot, rawPath))
  );
}
