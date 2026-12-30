import path from 'node:path';
import type { DiffEntry } from '../core/git.js';
import type { AuditFinding } from './index.js';

const REGEX_META_CHARS = /[.*+?^${}()|[\]\\]/;

export function normalizeRepoPath(filePath: string): string {
  const slashed = filePath.replaceAll('\\', '/').replace(/\/{2,}/g, '/').trim();
  if (slashed.length === 0) {
    return '';
  }
  let normalized = path.posix.normalize(slashed);
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith('/')) {
    normalized = normalized.slice(1);
  }
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === '.' ? '' : normalized;
}

function escapeRegExpChar(ch: string): string {
  return REGEX_META_CHARS.test(ch) ? `\\${ch}` : ch;
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeRepoPath(pattern);
  let source = '^';
  let index = 0;

  while (index < normalized.length) {
    if (normalized.startsWith('**/', index)) {
      source += '(?:[^/]+/)*';
      index += 3;
      continue;
    }
    if (index + 3 === normalized.length && normalized.startsWith('/**', index)) {
      source += '/.+';
      index += 3;
      continue;
    }
    if (normalized.startsWith('**', index)) {
      source += '.*';
      index += 2;
      continue;
    }
    const ch = normalized.charAt(index);
    if (ch === '*') {
      source += '[^/]*';
      index += 1;
      continue;
    }
    if (ch === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }
    source += escapeRegExpChar(ch);
    index += 1;
  }

  source += '$';
  return new RegExp(source);
}

function hasGlobChars(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?');
}

export function matchesPathPattern(filePath: string, pattern: string): boolean {
  const normalizedFile = normalizeRepoPath(filePath);
  const rawPattern = pattern.trim().replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  let trimmedPattern = rawPattern;
  while (trimmedPattern.startsWith('./')) {
    trimmedPattern = trimmedPattern.slice(2);
  }
  while (trimmedPattern.startsWith('/')) {
    trimmedPattern = trimmedPattern.slice(1);
  }

  if (trimmedPattern.length === 0 || normalizedFile.length === 0) {
    return false;
  }

  if (trimmedPattern.endsWith('/')) {
    const dirPrefix = normalizeRepoPath(trimmedPattern);
    if (dirPrefix.length === 0) {
      return false;
    }
    if (hasGlobChars(dirPrefix)) {
      return globToRegExp(`${dirPrefix}/**`).test(normalizedFile);
    }
    return normalizedFile === dirPrefix || normalizedFile.startsWith(`${dirPrefix}/`);
  }

  const normalizedPattern = normalizeRepoPath(trimmedPattern);
  if (hasGlobChars(normalizedPattern)) {
    return globToRegExp(normalizedPattern).test(normalizedFile);
  }

  return normalizedFile === normalizedPattern || normalizedFile.startsWith(`${normalizedPattern}/`);
}

export function findMatchingPattern(
  filePath: string,
  patterns: readonly string[],
): string | undefined {
  for (const pattern of patterns) {
    if (matchesPathPattern(filePath, pattern)) {
      return pattern;
    }
  }
  return undefined;
}

export function checkProtectedPaths(
  diffEntries: readonly DiffEntry[],
  protectedPaths: readonly string[],
): AuditFinding[] {
  if (protectedPaths.length === 0) {
    return [];
  }

  const findings: AuditFinding[] = [];

  for (const entry of diffEntries) {
    const pathMatch = findMatchingPattern(entry.path, protectedPaths);
    const oldPathMatch =
      !pathMatch && entry.oldPath !== undefined && entry.status !== 'C'
        ? findMatchingPattern(entry.oldPath, protectedPaths)
        : undefined;

    const matchedPattern = pathMatch ?? oldPathMatch;
    if (!matchedPattern) {
      continue;
    }

    const matchedOn = pathMatch ? 'path' : 'oldPath';
    const matchedFile = matchedOn === 'path' ? entry.path : (entry.oldPath ?? entry.path);
    const finding: AuditFinding = {
      rule: 'protected-path-modified',
      severity: 'error',
      message: `Protected path "${matchedFile}" was modified (status ${entry.status}, matched "${matchedPattern}").`,
      path: entry.path,
      details: {
        status: entry.status,
        matchedPattern,
        matchedOn,
      },
    };
    if (entry.oldPath !== undefined) {
      finding.oldPath = entry.oldPath;
    }
    findings.push(finding);
  }

  return findings;
}
