import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DeliverConfig } from '../core/config.js';
import type { DiffEntry, GitClient } from '../core/git.js';
import { globToRegExp, normalizeRepoPath } from './protected-paths.js';

export interface MonorepoScope {
  isMonorepo: boolean;
  workspacePatterns: string[];
  packages: string[];
  touchedPackages: string[];
}

const IGNORED_DIRS = new Set<string>(['node_modules', '.git']);

function stripYamlScalarQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  const commentIndex = trimmed.indexOf(' #');
  return (commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex)).trim();
}

export function parsePnpmWorkspacePackages(yamlContent: string): string[] {
  const lines = yamlContent.split(/\r?\n/);
  const packages: string[] = [];
  let inPackages = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const leadingSpaces = rawLine.length - rawLine.trimStart().length;
    if (leadingSpaces === 0) {
      if (/^packages\s*:/.test(trimmed)) {
        inPackages = true;
        const inlineValue = trimmed.replace(/^packages\s*:/, '').trim();
        if (inlineValue.startsWith('[') && inlineValue.endsWith(']')) {
          const inner = inlineValue.slice(1, -1);
          for (const item of inner.split(',')) {
            const parsed = stripYamlScalarQuotes(item);
            if (parsed.length > 0) {
              packages.push(parsed);
            }
          }
          inPackages = false;
        }
      } else {
        inPackages = false;
      }
      continue;
    }

    if (inPackages && trimmed.startsWith('-')) {
      const value = stripYamlScalarQuotes(trimmed.slice(1));
      if (value.length > 0) {
        packages.push(value);
      }
    }
  }

  return packages;
}

export function parsePackageJsonWorkspaces(jsonContent: string): string[] {
  try {
    const parsed: unknown = JSON.parse(jsonContent);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [];
    }
    const workspaces = (parsed as Record<string, unknown>).workspaces;
    if (Array.isArray(workspaces)) {
      return workspaces.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    }
    if (workspaces !== null && typeof workspaces === 'object') {
      const nested = (workspaces as Record<string, unknown>).packages;
      if (Array.isArray(nested)) {
        return nested.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      }
    }
    return [];
  } catch {
    return [];
  }
}

async function readWorkspaceFile(
  git: GitClient,
  cwd: string,
  headRef: string,
  mergeBase: string,
  filePath: string,
): Promise<string | null> {
  const atHead = await git.getFileAtRef(cwd, headRef, filePath);
  if (atHead !== null) {
    return atHead;
  }
  const atBase = await git.getFileAtRef(cwd, mergeBase, filePath);
  if (atBase !== null) {
    return atBase;
  }
  if (headRef === 'HEAD') {
    try {
      return await readFile(path.resolve(cwd, filePath), 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

function splitPatterns(rawPatterns: readonly string[]): {
  positive: string[];
  negative: string[];
} {
  const positive: string[] = [];
  const negative: string[] = [];
  for (const raw of rawPatterns) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith('!')) {
      const cleaned = normalizeRepoPath(trimmed.slice(1));
      if (cleaned.length > 0) {
        negative.push(cleaned);
      }
    } else {
      const cleaned = normalizeRepoPath(trimmed);
      if (cleaned.length > 0) {
        positive.push(cleaned);
      }
    }
  }
  return { positive, negative };
}

function patternMaxDepth(pattern: string): number {
  if (pattern.includes('**')) {
    return 6;
  }
  return normalizeRepoPath(pattern).split('/').filter((segment) => segment.length > 0).length;
}

async function collectCandidateDirsFromFs(
  cwd: string,
  relativeDir: string,
  remainingDepth: number,
  collected: Set<string>,
): Promise<void> {
  if (remainingDepth <= 0) {
    return;
  }
  const fullDir = relativeDir.length > 0 ? path.join(cwd, relativeDir) : cwd;
  let entries;
  try {
    entries = await readdir(fullDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const rel = relativeDir.length > 0 ? `${relativeDir}/${entry.name}` : entry.name;
    collected.add(rel);
    await collectCandidateDirsFromFs(cwd, rel, remainingDepth - 1, collected);
  }
}

function collectCandidateDirsFromDiff(
  diffEntries: readonly DiffEntry[],
  collected: Set<string>,
): void {
  const addAncestors = (filePath: string): void => {
    const normalized = normalizeRepoPath(filePath);
    const parts = normalized.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      collected.add(parts.slice(0, index).join('/'));
    }
  };

  for (const entry of diffEntries) {
    addAncestors(entry.path);
    if (entry.oldPath !== undefined) {
      addAncestors(entry.oldPath);
    }
  }
}

function findOwningPackage(filePath: string, packagesDesc: readonly string[]): string | undefined {
  const normalized = normalizeRepoPath(filePath);
  for (const pkg of packagesDesc) {
    if (normalized === pkg || normalized.startsWith(`${pkg}/`)) {
      return pkg;
    }
  }
  return undefined;
}

export interface DiscoverMonorepoScopeParams {
  cwd: string;
  git: GitClient;
  headRef: string;
  mergeBase: string;
  config: DeliverConfig;
  diffEntries: readonly DiffEntry[];
}

export async function discoverMonorepoScope(
  params: DiscoverMonorepoScopeParams,
): Promise<MonorepoScope> {
  const { cwd, git, headRef, mergeBase, config, diffEntries } = params;
  let rawPatterns: string[] = [];

  if (config.workspace?.packages && config.workspace.packages.length > 0) {
    rawPatterns = [...config.workspace.packages];
  } else {
    const pnpmYaml = await readWorkspaceFile(git, cwd, headRef, mergeBase, 'pnpm-workspace.yaml');
    if (pnpmYaml !== null) {
      rawPatterns = parsePnpmWorkspacePackages(pnpmYaml);
    }
    if (rawPatterns.length === 0) {
      const rootPkgJson = await readWorkspaceFile(git, cwd, headRef, mergeBase, 'package.json');
      if (rootPkgJson !== null) {
        rawPatterns = parsePackageJsonWorkspaces(rootPkgJson);
      }
    }
  }

  const { positive, negative } = splitPatterns(rawPatterns);
  if (positive.length === 0) {
    return {
      isMonorepo: false,
      workspacePatterns: [],
      packages: [],
      touchedPackages: [],
    };
  }

  const maxDepth = positive.reduce((max, pattern) => Math.max(max, patternMaxDepth(pattern)), 1);
  const candidateDirs = new Set<string>();
  await collectCandidateDirsFromFs(cwd, '', maxDepth, candidateDirs);
  collectCandidateDirsFromDiff(diffEntries, candidateDirs);

  const positiveRegexes = positive.map((pattern) => globToRegExp(pattern));
  const negativeRegexes = negative.map((pattern) => globToRegExp(pattern));

  const packages = [...candidateDirs]
    .filter(
      (dir) =>
        positiveRegexes.some((regex) => regex.test(dir)) &&
        !negativeRegexes.some((regex) => regex.test(dir)),
    )
    .sort();

  const packagesDesc = [...packages].sort((a, b) => b.length - a.length);
  const touchedSet = new Set<string>();

  for (const entry of diffEntries) {
    const owner = findOwningPackage(entry.path, packagesDesc);
    if (owner !== undefined) {
      touchedSet.add(owner);
    }
    if (entry.oldPath !== undefined) {
      const oldOwner = findOwningPackage(entry.oldPath, packagesDesc);
      if (oldOwner !== undefined) {
        touchedSet.add(oldOwner);
      }
    }
  }

  return {
    isMonorepo: true,
    workspacePatterns: rawPatterns,
    packages,
    touchedPackages: [...touchedSet].sort(),
  };
}

export function isPathInMonorepoScope(filePath: string, scope: MonorepoScope): boolean {
  if (!scope.isMonorepo || scope.packages.length === 0) {
    return true;
  }
  const packagesDesc = [...scope.packages].sort((a, b) => b.length - a.length);
  const owner = findOwningPackage(filePath, packagesDesc);
  if (owner === undefined) {
    return true;
  }
  return scope.touchedPackages.includes(owner);
}
