import { UiProtocolError } from './protocol.js';

const SAFE_WHITELIST_PATH = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

/**
 * Normalizes an approved commit whitelist to repo-relative POSIX paths. Absolute paths,
 * parent escapes, and control characters are refused (exit 2).
 */
export function assertSafeWhitelistPath(candidate: string): string {
  const value = candidate.replaceAll('\\', '/').trim();
  // `.`, `./` and equivalent dot/slash-only forms name the whole tree, not a file:
  // `git add -- .` would stage foreign files before the whitelist check runs.
  const namesTreeRoot = value
    .split('/')
    .every((segment) => segment === '' || segment === '.');
  if (
    value.length === 0 ||
    namesTreeRoot ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value.includes('..') ||
    value.includes('\0') ||
    !SAFE_WHITELIST_PATH.test(value)
  ) {
    throw new UiProtocolError(`Unsafe commit whitelist path: "${candidate}"`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { path: candidate },
    });
  }
  return value;
}

export function normalizeWhitelistPaths(paths: readonly string[]): string[] {
  const normalized = paths.map((candidate) => assertSafeWhitelistPath(candidate));
  return [...new Set(normalized)].sort((a, b) => a.localeCompare(b));
}

/** Returns the paths that are staged but not part of the approved whitelist. */
export function findForeignPaths(
  actual: readonly string[],
  allowed: readonly string[],
): string[] {
  const allowSet = new Set(allowed);
  return actual
    .map((candidate) => candidate.replaceAll('\\', '/'))
    .filter((candidate) => !allowSet.has(candidate))
    .sort((a, b) => a.localeCompare(b));
}
