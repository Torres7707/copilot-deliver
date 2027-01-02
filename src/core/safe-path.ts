/**
 * General safe repo-relative path rules shared by the evidence and hook layers.
 *
 * The whitelist accepts unicode letters, digits, combining marks and unicode
 * spaces (including U+00A0) plus the safe path punctuation, so a legitimate
 * spec file such as 'docs/specs/订单 导出.md' stays usable. Absolute paths,
 * drive letters, traversal segments, control characters, quotes, backslashes
 * and shell metacharacters stay rejected.
 *
 * Path *creation* keeps its own stricter slug sanitization; this helper only
 * decides whether an existing path may be adopted, and never widens creation.
 */
export const MAX_REPO_RELATIVE_PATH_LENGTH = 512;

const SAFE_PATH_CHARACTERS = /^[\p{L}\p{N}\p{M}\p{Zs}._/@+-]+$/u;

export type RepoRelativePathProblem =
  | 'empty'
  | 'too-long'
  | 'unsupported-characters'
  | 'not-relative'
  | 'not-normalized';

/**
 * Reports why a path may not be adopted as a repo-relative path.
 * 'undefined' means the path is safe to use.
 */
export function findRepoRelativePathProblem(
  raw: string,
  maxLength: number = MAX_REPO_RELATIVE_PATH_LENGTH,
): RepoRelativePathProblem | undefined {
  if (raw.trim().length === 0) {
    return 'empty';
  }
  if (raw.length > maxLength) {
    return 'too-long';
  }
  if (!SAFE_PATH_CHARACTERS.test(raw)) {
    return 'unsupported-characters';
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return 'not-relative';
  }
  const segments = raw.split('/');
  if (
    raw.endsWith('/') ||
    segments.some((segment) => {
      const trimmed = segment.trim();
      return trimmed.length === 0 || trimmed === '.' || trimmed === '..';
    })
  ) {
    return 'not-normalized';
  }
  return undefined;
}

/** True when the path may be adopted as a repo-relative path. */
export function isSafeRepoRelativePath(
  raw: string,
  maxLength: number = MAX_REPO_RELATIVE_PATH_LENGTH,
): boolean {
  return findRepoRelativePathProblem(raw, maxLength) === undefined;
}
