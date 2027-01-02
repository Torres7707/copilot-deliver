/**
 * Safe adoption rules for existing repo-relative spec paths, shared by the
 * evidence, hook and UI draft layers.
 *
 * The whitelist accepts unicode letters, digits, combining marks, unicode
 * spaces (including U+00A0), emoji and safe path punctuation (including fullwidth
 * parentheses), so legitimate existing spec files such as
 * 'docs/specs/订单 导出.md', 'docs/specs/订单（导出）.md' and emoji names stay
 * usable. Absolute paths, drive letters, traversal segments, control characters,
 * quotes, backslashes, shell metacharacters, non-.md targets and blocked roots
 * stay rejected.
 *
 * Path *creation* keeps its own stricter slug sanitization; this helper only
 * decides whether an existing path may be adopted, and never widens creation.
 */
export const MAX_REPO_RELATIVE_PATH_LENGTH = 1024;

const SAFE_PATH_CHARACTERS =
  /^(?:[\p{L}\p{N}\p{M}\p{Zs}（）._/@+-]|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200D|\uFE0F)+$/u;
const BLOCKED_ADOPT_ROOTS = new Set(['.git', '.copilot-deliver', 'node_modules']);

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || (code >= 127 && code <= 159)) {
      return true;
    }
  }
  return false;
}

export type RepoRelativePathProblem =
  | 'invalid-type'
  | 'empty'
  | 'too-long'
  | 'unsupported-characters'
  | 'not-relative'
  | 'not-normalized'
  | 'not-markdown'
  | 'blocked-root';

/**
 * Reports why a path may not be adopted as an existing repo-relative spec path.
 * 'undefined' means the path is safe to use.
 */
export function findAdoptSpecPathProblem(
  raw: unknown,
  maxLength: number = MAX_REPO_RELATIVE_PATH_LENGTH,
): RepoRelativePathProblem | undefined {
  if (typeof raw !== 'string') {
    return 'invalid-type';
  }
  if (raw.trim().length === 0) {
    return 'empty';
  }
  if (raw.length > maxLength) {
    return 'too-long';
  }
  if (hasControlCharacter(raw) || !SAFE_PATH_CHARACTERS.test(raw)) {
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
  if (!raw.endsWith('.md')) {
    return 'not-markdown';
  }
  if (BLOCKED_ADOPT_ROOTS.has(segments[0] ?? '')) {
    return 'blocked-root';
  }
  return undefined;
}

/**
 * Reports why a path may not be adopted as a repo-relative path. Kept as the
 * existing entry point; it applies the same adoption rules as the UI layer.
 */
export function findRepoRelativePathProblem(
  raw: unknown,
  maxLength: number = MAX_REPO_RELATIVE_PATH_LENGTH,
): RepoRelativePathProblem | undefined {
  return findAdoptSpecPathProblem(raw, maxLength);
}

/** True when the path may be adopted as a repo-relative spec path. */
export function isSafeAdoptSpecPath(
  raw: unknown,
  maxLength: number = MAX_REPO_RELATIVE_PATH_LENGTH,
): boolean {
  return findAdoptSpecPathProblem(raw, maxLength) === undefined;
}

/** True when the path may be adopted as a repo-relative path. */
export function isSafeRepoRelativePath(
  raw: unknown,
  maxLength: number = MAX_REPO_RELATIVE_PATH_LENGTH,
): boolean {
  return isSafeAdoptSpecPath(raw, maxLength);
}
