import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DraftError } from './draft-types.js';

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runGit(root: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', root, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function assertSafeRelativePath(relativePath: string): string {
  if (
    typeof relativePath !== 'string' ||
    relativePath.length === 0 ||
    relativePath.includes('\\') ||
    path.posix.isAbsolute(relativePath) ||
    relativePath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new DraftError('POLICY_UNSAFE_PATH', `Unsafe repo-relative path: ${relativePath}`, 2);
  }
  return relativePath;
}

async function assertGitWorktreeRoot(root: string): Promise<void> {
  let inside: GitResult;
  try {
    inside = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Git is unavailable for draft ignore verification.', 2);
  }
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Draft storage requires a Git worktree.', 2);
  }
  const top = await runGit(root, ['rev-parse', '--show-toplevel']);
  if (top.exitCode !== 0 || top.stdout.trim().length === 0) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Could not resolve the Git worktree root.', 2);
  }
  let topReal: string;
  try {
    topReal = await realpath(top.stdout.trim());
  } catch {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Could not resolve the Git worktree root.', 2);
  }
  if (topReal !== root) {
    throw new DraftError('POLICY_UNSAFE_PATH', 'Draft root must be the Git worktree root.', 2);
  }
}

function parseCheckIgnorePattern(stdout: string): string | null {
  const line = stdout
    .split('\n')
    .find((entry) => entry.trim().length > 0);
  if (line === undefined) {
    return null;
  }
  const tab = line.indexOf('\t');
  const meta = tab >= 0 ? line.slice(0, tab) : line;
  const match = /^(.+):(\d+):(.*)$/.exec(meta);
  return match?.[3] ?? null;
}

async function checkPathIgnored(root: string, relativePath: string): Promise<void> {
  const result = await runGit(root, ['check-ignore', '-v', '--no-index', '--', relativePath]);
  if (result.exitCode === 1) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Draft path is not ignored by Git: ${relativePath}`,
      2,
    );
  }
  if (result.exitCode !== 0) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Git could not verify ignore status for ${relativePath}.`,
      2,
    );
  }
  const pattern = parseCheckIgnorePattern(result.stdout);
  if (pattern === null) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Git returned no ignore rule for ${relativePath}.`,
      2,
    );
  }
  if (pattern.startsWith('!')) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Negation ignore rule cannot apply to draft path: ${relativePath}`,
      2,
    );
  }
}

async function checkPathUntracked(root: string, relativePath: string): Promise<void> {
  const tracked = await runGit(root, ['ls-files', '--cached', '--', relativePath]);
  if (tracked.exitCode !== 0) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Git could not inspect tracked files for ${relativePath}.`,
      2,
    );
  }
  if (tracked.stdout.trim().length > 0) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Draft path is already tracked by Git: ${relativePath}`,
      2,
    );
  }
  const untracked = await runGit(root, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '--',
    relativePath,
  ]);
  if (untracked.exitCode !== 0) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Git could not inspect untracked files for ${relativePath}.`,
      2,
    );
  }
  if (untracked.stdout.trim().length > 0) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      `Draft path contains trackable untracked files: ${relativePath}`,
      2,
    );
  }
}

function globToRegExp(pattern: string): RegExp {
  let source = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] ?? '';
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1;
        if (pattern[index + 1] === '/') {
          index += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '[') {
      const end = pattern.indexOf(']', index + 1);
      if (end > index + 1) {
        const body = pattern.slice(index + 1, end);
        index = end;
        source += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
      } else {
        source += '\\[';
      }
    } else if ('\\^$+?.()|{}'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`${source}$`);
}

function negationCouldAffect(pattern: string, relativePaths: readonly string[]): boolean {
  let normalized = pattern.trim();
  if (normalized.length === 0) {
    return false;
  }
  if (normalized.includes('.copilot-deliver')) {
    return true;
  }
  if (normalized.startsWith('/')) {
    normalized = normalized.slice(1);
  }
  if (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length === 0) {
    return true;
  }
  const matcher = globToRegExp(normalized);
  if (!normalized.includes('/')) {
    return relativePaths.some((relativePath) =>
      relativePath.split('/').some((segment) => matcher.test(segment)),
    );
  }
  return relativePaths.some((relativePath) => {
    const segments = relativePath.split('/');
    for (let index = 1; index <= segments.length; index += 1) {
      if (matcher.test(segments.slice(0, index).join('/'))) {
        return true;
      }
    }
    return false;
  });
}

async function readIgnoreLines(filePath: string): Promise<string[]> {
  try {
    const content = await readFile(filePath, 'utf8');
    return content.split(/\r?\n/);
  } catch {
    return [];
  }
}

async function assertNoRelevantNegationRules(
  root: string,
  relativePaths: readonly string[],
): Promise<void> {
  const ignoreFiles = new Set<string>([path.join(root, '.gitignore')]);
  const exclude = await runGit(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (exclude.exitCode === 0) {
    const rawPath = exclude.stdout.trim();
    if (rawPath.length > 0) {
      ignoreFiles.add(path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath));
    }
  }
  const globalExclude = await runGit(root, ['config', '--path', '--get', 'core.excludesFile']);
  if (globalExclude.exitCode === 0) {
    const rawPath = globalExclude.stdout.trim();
    if (rawPath.length > 0) {
      ignoreFiles.add(path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath));
    }
  }
  for (const filePath of ignoreFiles) {
    for (const line of await readIgnoreLines(filePath)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('!')) {
        continue;
      }
      const pattern = trimmed.slice(1).trim();
      if (pattern.length === 0) {
        continue;
      }
      if (negationCouldAffect(pattern, relativePaths)) {
        throw new DraftError(
          'POLICY_UNSAFE_PATH',
          `Negation ignore rule is not permitted for draft paths: !${pattern}`,
          2,
        );
      }
    }
  }
}

export async function assertPathsIgnoredAndUntracked(
  root: string,
  relativePaths: readonly string[],
): Promise<void> {
  await assertGitWorktreeRoot(root);
  const normalized = relativePaths.map((relativePath) => assertSafeRelativePath(relativePath));
  await assertNoRelevantNegationRules(root, normalized);
  for (const relativePath of normalized) {
    await checkPathIgnored(root, relativePath);
    await checkPathUntracked(root, relativePath);
  }
}
