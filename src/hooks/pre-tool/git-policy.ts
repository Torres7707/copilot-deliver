import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  isE2eDirectoryPattern,
  isTestFile,
  matchesPathPattern,
  normalizeRepoPath,
} from '../../audit/protected-paths.js';
import { ExecGitClient } from '../../core/git.js';
import {
  GIT_BRANCH_MUTATING_LONG_FLAGS,
  GIT_COMMIT_VALUE_OPTIONS,
  GIT_MUTATING_SUBCOMMANDS,
  GIT_TAG_MUTATING_FLAGS,
  GLOB_OR_MAGIC_PATH_REGEX,
  SAFE_GIT_CONFIG_KEYS,
} from './constants.js';
import {
  decodeCandidatePath,
  resolveWithExistingParent,
  toRepoRelativeCandidates,
} from './paths.js';
import { extractCommandBasename } from './shell-wrappers.js';

export function isReadOnlyGitSubcommandForm(subcommand: string, args: readonly string[]): boolean {
  if (subcommand === 'tag') {
    if (args.some((arg) => GIT_TAG_MUTATING_FLAGS.has(arg) || /^-[dsfmFu]/.test(arg))) {
      return false;
    }
    return args.length === 0 || args.includes('-l') || args.includes('--list');
  }
  if (subcommand === 'worktree') {
    return args[0] === 'list' && args.slice(1).every((arg) => arg.startsWith('-'));
  }
  if (subcommand === 'prune') {
    const hasDryRun = args.includes('--dry-run') || args.includes('-n');
    const onlySafe = args.every(
      (arg) => arg.startsWith('-') || (!arg.includes('/') && !arg.includes('.')),
    );
    return hasDryRun && onlySafe;
  }
  if (subcommand === 'stash') {
    return (
      (args[0] === 'list' || args[0] === 'show') &&
      args.slice(1).every((arg) => arg.startsWith('-'))
    );
  }
  return false;
}

interface ParsedGitInvocation {
  subcommand: string | null;
  args: string[];
  cdArgs: string[];
  hasUnsafeGlobalConfig: boolean;
  unsafeConfigReason: string | null;
  hasRepoOverrideFlags: boolean;
}

export function parseGitInvocation(tokens: readonly string[]): ParsedGitInvocation {
  const cdArgs: string[] = [];
  let hasUnsafeGlobalConfig = false;
  let unsafeConfigReason: string | null = null;
  let hasRepoOverrideFlags = false;
  let idx = 1;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || !tok.startsWith('-')) {
      break;
    }
    if (tok === '--') {
      idx += 1;
      break;
    }
    if (tok === '-C') {
      const dir = tokens[idx + 1];
      if (dir !== undefined) {
        cdArgs.push(dir);
      } else {
        hasUnsafeGlobalConfig = true;
        unsafeConfigReason = 'missing argument for git -C';
      }
      idx += 2;
      continue;
    }
    if (tok === '-c') {
      const kv = tokens[idx + 1];
      if (kv === undefined) {
        hasUnsafeGlobalConfig = true;
        unsafeConfigReason = 'missing argument for git -c';
      } else {
        const eqIdx = kv.indexOf('=');
        const key = (eqIdx === -1 ? kv : kv.slice(0, eqIdx)).trim().toLowerCase();
        if (!SAFE_GIT_CONFIG_KEYS.has(key)) {
          hasUnsafeGlobalConfig = true;
          unsafeConfigReason = `unsafe git -c key "${key}"`;
        }
      }
      idx += 2;
      continue;
    }
    if (tok.startsWith('--config-env')) {
      hasUnsafeGlobalConfig = true;
      unsafeConfigReason = 'disallowed git --config-env';
      idx += tok.includes('=') ? 1 : 2;
      continue;
    }
    if (tok.startsWith('--exec-path')) {
      hasUnsafeGlobalConfig = true;
      unsafeConfigReason = 'disallowed git --exec-path';
      idx += tok.includes('=') ? 1 : 2;
      continue;
    }
    if (tok === '--git-dir' || tok === '--work-tree' || tok === '--namespace' || tok === '--super-prefix') {
      hasRepoOverrideFlags = true;
      idx += 2;
      continue;
    }
    if (
      tok.startsWith('--git-dir=') ||
      tok.startsWith('--work-tree=') ||
      tok.startsWith('--namespace=') ||
      tok.startsWith('--super-prefix=')
    ) {
      hasRepoOverrideFlags = true;
      idx += 1;
      continue;
    }
    if (
      tok === '--no-pager' ||
      tok === '-P' ||
      tok === '--literal-pathspecs' ||
      tok === '--glob-pathspecs' ||
      tok === '--noglob-pathspecs' ||
      tok === '--icase-pathspecs' ||
      tok === '--no-replace-objects' ||
      tok === '--bare'
    ) {
      if (tok === '--bare') {
        hasRepoOverrideFlags = true;
      }
      idx += 1;
      continue;
    }
    hasUnsafeGlobalConfig = true;
    unsafeConfigReason = `disallowed git global flag "${tok}"`;
    idx += 1;
  }

  const subcommand = tokens[idx]?.toLowerCase() ?? null;
  return {
    subcommand,
    args: tokens.slice(idx + 1),
    cdArgs,
    hasUnsafeGlobalConfig,
    unsafeConfigReason,
    hasRepoOverrideFlags,
  };
}

export function parseGitCommitFlags(args: readonly string[]): {
  hasNoVerify: boolean;
  hasPathspecFromFile: boolean;
  hasAll: boolean;
  pathspecs: string[];
} {
  let hasNoVerify = false;
  let hasPathspecFromFile = false;
  let hasAll = false;
  const pathspecs: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      pathspecs.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--no-verify') {
      hasNoVerify = true;
      continue;
    }
    if (arg === '--all') {
      hasAll = true;
      continue;
    }
    if (arg === '--pathspec-from-file' || arg.startsWith('--pathspec-from-file=')) {
      hasPathspecFromFile = true;
      if (arg === '--pathspec-from-file') {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx === -1 && GIT_COMMIT_VALUE_OPTIONS.has(arg)) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      for (let j = 0; j < cluster.length; j += 1) {
        const flag = `-${cluster.charAt(j)}`;
        if (flag === '-n') {
          hasNoVerify = true;
        } else if (flag === '-a') {
          hasAll = true;
        } else if (GIT_COMMIT_VALUE_OPTIONS.has(flag)) {
          if (j === cluster.length - 1) {
            i += 1;
          }
          break;
        }
      }
      continue;
    }
    pathspecs.push(arg);
  }

  return { hasNoVerify, hasPathspecFromFile, hasAll, pathspecs };
}

export function parseGitAddArgs(args: readonly string[]): {
  blockedFlag: string | null;
  dryRun: boolean;
  pathspecs: string[];
} {
  let afterDoubleDash = false;
  let dryRun = false;
  const pathspecs: string[] = [];

  for (const arg of args) {
    if (afterDoubleDash) {
      pathspecs.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (
      arg === '-A' ||
      arg === '--all' ||
      arg === '-u' ||
      arg === '--update' ||
      arg === '-p' ||
      arg === '--patch' ||
      arg === '-i' ||
      arg === '--interactive' ||
      arg === '-e' ||
      arg === '--edit' ||
      arg === '--pathspec-from-file' ||
      arg.startsWith('--pathspec-from-file=')
    ) {
      return { blockedFlag: arg, dryRun, pathspecs };
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && /[Aupie]/.test(arg.slice(1))) {
      return { blockedFlag: arg, dryRun, pathspecs };
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--no-dry-run') {
      dryRun = false;
      continue;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('n')) {
      dryRun = true;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    pathspecs.push(arg);
  }

  return { blockedFlag: null, dryRun, pathspecs };
}

export function isReadOnlyGitConfig(args: readonly string[]): boolean {
  const readFlags = new Set([
    '--get',
    '--get-all',
    '--get-regexp',
    '--get-urlmatch',
    '-l',
    '--list',
  ]);
  const writeFlags = new Set([
    '--add',
    '--replace-all',
    '--unset',
    '--unset-all',
    '--rename-section',
    '--remove-section',
    '-e',
    '--edit',
    '--fixed-value',
  ]);
  let sawList = false;
  let sawGet = false;
  let positionalCount = 0;
  let afterDoubleDash = false;

  for (const arg of args) {
    if (afterDoubleDash) {
      positionalCount += 1;
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (writeFlags.has(arg)) {
      return false;
    }
    if (arg === '-l' || arg === '--list') {
      sawList = true;
      continue;
    }
    if (readFlags.has(arg)) {
      sawGet = true;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    positionalCount += 1;
  }

  if (sawList) {
    return !sawGet && positionalCount === 0;
  }
  if (sawGet) {
    return positionalCount >= 1 && positionalCount <= 2;
  }
  return false;
}

export function hasGitCleanDryRun(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') {
      break;
    }
    if (arg === '--dry-run') {
      return true;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      if (arg.slice(1).includes('n')) {
        return true;
      }
    }
  }
  return false;
}

export function hasGitBranchMutatingFlags(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg || arg === '--') {
      break;
    }
    if (arg.startsWith('--')) {
      const baseFlag = arg.split('=')[0] ?? arg;
      if (GIT_BRANCH_MUTATING_LONG_FLAGS.has(baseFlag)) {
        return true;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const flags = arg.slice(1);
      if (/[fDdmMcCu]/.test(flags)) {
        return true;
      }
    }
  }
  return false;
}

const NEW_BRANCH_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function isValidNewBranchName(branchName: string): boolean {
  if (!NEW_BRANCH_NAME_REGEX.test(branchName)) {
    return false;
  }
  if (
    branchName.includes('..') ||
    branchName.includes('//') ||
    branchName.includes('/.')
  ) {
    return false;
  }
  if (branchName.endsWith('/') || branchName.endsWith('.')) {
    return false;
  }
  if (branchName.split('/').some((segment) => segment.toLowerCase().endsWith('.lock'))) {
    return false;
  }
  const lower = branchName.toLowerCase();
  return lower !== 'main' && lower !== 'master' && lower !== 'head';
}

export function isSafeNewBranchFromHead(subcommand: string, args: readonly string[]): boolean {
  if (subcommand !== 'checkout' && subcommand !== 'switch') {
    return false;
  }
  let branchName: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      return false;
    }
    if (arg === '-q' || arg === '--quiet') {
      continue;
    }
    if (arg === '--') {
      return false;
    }
    if (subcommand === 'checkout' && arg === '-b') {
      if (branchName !== null) {
        return false;
      }
      const next = args[i + 1];
      if (next === undefined) {
        return false;
      }
      branchName = next;
      i += 1;
      continue;
    }
    if (subcommand === 'switch') {
      if (arg === '-c' || arg === '--create') {
        if (branchName !== null) {
          return false;
        }
        const next = args[i + 1];
        if (next === undefined) {
          return false;
        }
        branchName = next;
        i += 1;
        continue;
      }
      if (arg.startsWith('--create=')) {
        if (branchName !== null) {
          return false;
        }
        branchName = arg.slice('--create='.length);
        continue;
      }
    }
    return false;
  }
  return branchName !== null && isValidNewBranchName(branchName);
}

export function formatBlockedCheckoutOrSwitchReason(subcommand: 'checkout' | 'switch'): string {
  return `Blocked mutating "git ${subcommand}" inside agent tool execution (switching branches, passing a start-point, or restoring files is disallowed; only creating a new branch from HEAD with "git checkout -b <new-branch>" or "git switch -c <new-branch>" is allowed).`;
}

export function checkDangerousGitCommand(tokens: readonly string[]): string | null {
  let gitIndex = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token && extractCommandBasename(token) === 'git') {
      gitIndex = i;
      break;
    }
  }
  if (gitIndex === -1) {
    return null;
  }

  const parsed = parseGitInvocation(tokens.slice(gitIndex));
  if (parsed.hasUnsafeGlobalConfig) {
    return `Blocked git command with ${parsed.unsafeConfigReason ?? 'unsafe global options'}.`;
  }

  const { subcommand, args } = parsed;
  if (!subcommand) {
    return null;
  }
  if (subcommand.includes('$') || subcommand.includes('`')) {
    return 'Blocked "git" with dynamic variable or substitution subcommand inside agent tool execution.';
  }
  if (subcommand === 'checkout' || subcommand === 'switch') {
    if (
      parsed.cdArgs.length === 0 &&
      !parsed.hasRepoOverrideFlags &&
      isSafeNewBranchFromHead(subcommand, args)
    ) {
      return null;
    }
    return formatBlockedCheckoutOrSwitchReason(subcommand);
  }
  if (
    GIT_MUTATING_SUBCOMMANDS.has(subcommand) &&
    !isReadOnlyGitSubcommandForm(subcommand, args)
  ) {
    return `Blocked mutating "git ${subcommand}" inside agent tool execution.`;
  }

  if (subcommand === 'push') {
    return 'Blocked "git push" inside agent tool execution.';
  }
  if (subcommand === 'reset' && args.includes('--hard')) {
    return 'Blocked destructive "git reset --hard" inside agent tool execution.';
  }
  if (subcommand === 'branch' && hasGitBranchMutatingFlags(args)) {
    return 'Blocked destructive or mutating "git branch" flag inside agent tool execution.';
  }
  if (subcommand === 'apply') {
    return 'Blocked "git apply" inside agent tool execution.';
  }
  if (
    subcommand === 'stash' &&
    args.length > 0 &&
    (args[0] === 'pop' || args[0] === 'drop' || args[0] === 'clear')
  ) {
    return `Blocked destructive "git stash ${args[0]}" inside agent tool execution.`;
  }
  if (subcommand === 'commit') {
    const commitFlags = parseGitCommitFlags(args);
    if (commitFlags.hasNoVerify) {
      return 'Blocked "git commit --no-verify/-n" inside agent tool execution.';
    }
    if (commitFlags.hasAll) {
      return 'Blocked "git commit -a/--all" inside agent tool execution; stage explicit paths first.';
    }
    if (commitFlags.hasPathspecFromFile) {
      return 'Blocked "git commit --pathspec-from-file" inside agent tool execution.';
    }
  }
  if (subcommand === 'config' && !isReadOnlyGitConfig(args)) {
    return 'Blocked mutating "git config" inside agent tool execution.';
  }
  if (subcommand === 'clean' && !hasGitCleanDryRun(args)) {
    return 'Blocked destructive "git clean" without --dry-run/-n inside agent tool execution.';
  }

  return null;
}

export async function checkAllowedNewE2eGitAddPath(params: {
  gitCwd: string;
  realRepoRoot: string;
  target: string;
  protectedPaths: readonly string[];
  dryRun?: boolean;
}): Promise<{ allowed: boolean; reason?: 'not-on-disk' | 'exists-at-base' | 'other' }> {
  const { gitCwd, realRepoRoot, target, protectedPaths, dryRun } = params;
  const decoded = decodeCandidatePath(target);
  if (decoded.length === 0 || decoded.startsWith(':') || GLOB_OR_MAGIC_PATH_REGEX.test(decoded)) {
    return { allowed: false, reason: 'other' };
  }

  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(gitCwd, decoded);
  let existsOnDisk = false;
  try {
    const stat = await lstat(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { allowed: false, reason: 'other' };
    }
    existsOnDisk = true;
  } catch (err) {
    if (
      typeof err !== 'object' ||
      err === null ||
      !('code' in err) ||
      err.code !== 'ENOENT'
    ) {
      return { allowed: false, reason: 'other' };
    }
    existsOnDisk = false;
  }

  const resolvedAbs = await resolveWithExistingParent(abs);
  const relRaw = path.relative(realRepoRoot, resolvedAbs).replaceAll('\\', '/');
  if (
    relRaw.length === 0 ||
    relRaw === '..' ||
    relRaw.startsWith('../') ||
    path.isAbsolute(relRaw)
  ) {
    return { allowed: false, reason: 'other' };
  }
  const relPath = normalizeRepoPath(relRaw);
  if (relPath.length === 0) {
    return { allowed: false, reason: 'other' };
  }

  if (!matchesPathPattern(relPath, 'tests/e2e/') || !isTestFile(relPath)) {
    return { allowed: false, reason: 'other' };
  }

  const matchedPatterns = protectedPaths.filter((pattern) =>
    matchesPathPattern(relPath, pattern),
  );
  if (matchedPatterns.length === 0 || !matchedPatterns.every((p) => isE2eDirectoryPattern(p))) {
    return { allowed: false, reason: 'other' };
  }
  const rawCandidates = await toRepoRelativeCandidates(gitCwd, realRepoRoot, target);
  for (const candidate of rawCandidates) {
    for (const pattern of protectedPaths) {
      if (matchesPathPattern(candidate, pattern) && !isE2eDirectoryPattern(pattern)) {
        return { allowed: false, reason: 'other' };
      }
    }
  }

  const git = new ExecGitClient();
  if (await git.isGitRepo(realRepoRoot)) {
    // "New" is judged against the delivery's base ref (merge-base with origin/main or main), the
    // same reference the official audit gate diffs against. A spec this delivery added therefore
    // stays stageable across Stage 1 and Stage 3, while any protected test that already existed on
    // the base ref can never be modified or deleted through this allowance.
    const baseRef = await resolveDeliveryBaseRef(git, realRepoRoot);
    const comparisonRef = baseRef ?? 'HEAD';
    const existingAtBase = await git.getFileAtRef(realRepoRoot, comparisonRef, relPath);
    if (existingAtBase !== null) {
      return { allowed: false, reason: 'exists-at-base' };
    }
  }

  if (!existsOnDisk) {
    if (dryRun === true) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'not-on-disk' };
  }

  return { allowed: true };
}

export async function isAllowedNewE2eGitAddPath(params: {
  gitCwd: string;
  realRepoRoot: string;
  target: string;
  protectedPaths: readonly string[];
  dryRun?: boolean;
}): Promise<boolean> {
  return (await checkAllowedNewE2eGitAddPath(params)).allowed;
}

/**
 * Resolves the commit a delivery branch forked from, mirroring the audit gate's base ref resolution
 * (origin/main first, then main). Returns null when neither ref is available so callers can fall
 * back to the stricter HEAD comparison.
 */
export async function resolveDeliveryBaseRef(
  git: ExecGitClient,
  repoRoot: string,
): Promise<string | null> {
  for (const candidate of ['origin/main', 'main']) {
    if ((await git.resolveRef(repoRoot, candidate)) === null) {
      continue;
    }
    try {
      const mergeBase = await git.getMergeBase(repoRoot, candidate, 'HEAD');
      if (mergeBase.length > 0) {
        return mergeBase;
      }
    } catch {
      // Unrelated histories or a missing ref: try the next candidate.
    }
  }
  return null;
}
