import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { UiProtocolError, type UiReasonCode } from './protocol.js';
import { toUiIoError } from './store-io.js';
import {
  assertBranchRef,
  assertGeneration,
  computeScopeKey,
  computeWorktreeKey,
  type WorktreeIdentity,
} from './scope-ids.js';

export * from './scope-ids.js';
export * from './scope-paths.js';

export interface WorktreeScope {
  worktreeKey: string;
  scope: string;
  branchRef: string;
  generation: number;
  identity: WorktreeIdentity;
}

export interface ResolveScopeOptions {
  cwd: string;
  projectRoot?: string;
  generation?: number;
  branchRef?: string;
  commandRunner?: CommandRunner;
}

export interface RecordedScope {
  worktreeKey: string;
  scope?: string;
  branchRef: string;
  generation: number;
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

async function canonicalRealPath(target: string, label: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (err) {
    throw new UiProtocolError(`Unable to canonicalize ${label}: ${target}`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { label, target },
      cause: err,
    });
  }
}

async function runGit(
  runner: CommandRunner,
  cwd: string,
  args: string[],
  failureReason: UiReasonCode,
): Promise<string> {
  const result = await runner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new UiProtocolError(`git ${args.join(' ')} failed in ${cwd}`, {
      reasonCode: failureReason,
      exitCode: failureReason === 'NOT_A_GIT_REPOSITORY' ? 1 : 2,
      details: { args, cwd, stderr: result.stderr.trim(), exitCode: result.exitCode },
    });
  }
  return result.stdout.trim();
}

export async function resolveCanonicalGitDir(
  cwd: string,
  commandRunner?: CommandRunner,
): Promise<string> {
  const runner = commandRunner ?? new NodeCommandRunner();
  const rawGitDir = await runGit(
    runner,
    path.resolve(cwd),
    ['rev-parse', '--absolute-git-dir'],
    'NOT_A_GIT_REPOSITORY',
  );
  return canonicalRealPath(rawGitDir, 'gitDir');
}

export async function resolveWorktreeIdentity(options: {
  cwd: string;
  projectRoot?: string;
  commandRunner?: CommandRunner;
}): Promise<WorktreeIdentity> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const cwd = path.resolve(options.cwd);
  const rawRoot = await runGit(
    runner,
    cwd,
    ['rev-parse', '--show-toplevel'],
    'NOT_A_GIT_REPOSITORY',
  );
  const rawCommon = await runGit(
    runner,
    cwd,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    'NOT_A_GIT_REPOSITORY',
  );
  const rawGitDir = await runGit(
    runner,
    cwd,
    ['rev-parse', '--path-format=absolute', '--git-dir'],
    'NOT_A_GIT_REPOSITORY',
  );
  const worktreeRoot = await canonicalRealPath(rawRoot, 'worktreeRoot');
  const gitCommonDir = await canonicalRealPath(rawCommon, 'gitCommonDir');
  const gitDir = await canonicalRealPath(rawGitDir, 'gitDir');
  // Blocker 2: When projectRoot is omitted, derive from cwd when cwd is a subdirectory inside worktreeRoot
  let projectRootCandidate: string;
  if (options.projectRoot !== undefined) {
    projectRootCandidate = path.resolve(worktreeRoot, options.projectRoot);
  } else {
    // Canonicalize cwd before comparing against the already-realpath'd worktreeRoot so a
    // symlinked prefix (e.g. /var vs /private/var) still matches as a subdirectory.
    const resolvedCwd = await canonicalRealPath(cwd, 'cwd');
    const isSubdirectory = resolvedCwd.startsWith(worktreeRoot + path.sep) ||
                           resolvedCwd === worktreeRoot;
    projectRootCandidate = isSubdirectory && resolvedCwd !== worktreeRoot
      ? resolvedCwd
      : worktreeRoot;
  }
  const projectRoot = await canonicalRealPath(projectRootCandidate, 'projectRoot');
  return { gitCommonDir, gitDir, worktreeRoot, projectRoot };
}

export async function resolveCurrentBranchRef(
  cwd: string,
  commandRunner?: CommandRunner,
): Promise<string> {
  const runner = commandRunner ?? new NodeCommandRunner();
  const result = await runner.run('git', ['symbolic-ref', '-q', 'HEAD'], { cwd });
  if (result.exitCode !== 0) {
    throw new UiProtocolError('Detached HEAD: pause until a branch is checked out', {
      reasonCode: 'DETACHED_HEAD',
      exitCode: 2,
      details: { cwd },
    });
  }
  return assertBranchRef(result.stdout.trim());
}

export async function resolveWorktreeScope(
  options: ResolveScopeOptions,
): Promise<WorktreeScope> {
  const identity = await resolveWorktreeIdentity({
    cwd: options.cwd,
    projectRoot: options.projectRoot,
    commandRunner: options.commandRunner,
  });
  const branchRef =
    options.branchRef !== undefined
      ? assertBranchRef(options.branchRef)
      : await resolveCurrentBranchRef(identity.worktreeRoot, options.commandRunner);
  const generation = assertGeneration(options.generation ?? 1);
  const worktreeKey = computeWorktreeKey(identity);
  const scope = computeScopeKey(worktreeKey, branchRef, generation);
  return { worktreeKey, scope, branchRef, generation, identity };
}

export function assertScopeMatches(recorded: RecordedScope, current: WorktreeScope): void {
  if (recorded.worktreeKey !== current.worktreeKey) {
    throw new UiProtocolError('Recorded worktreeKey does not match current worktree', {
      reasonCode: 'WORKTREE_MISMATCH',
      exitCode: 2,
      details: { recorded: recorded.worktreeKey, current: current.worktreeKey },
    });
  }
  if (recorded.branchRef !== current.branchRef) {
    throw new UiProtocolError('Recorded branchRef does not match current branch', {
      reasonCode: 'BRANCH_MISMATCH',
      exitCode: 2,
      details: { recorded: recorded.branchRef, current: current.branchRef },
    });
  }
  if (recorded.generation !== current.generation) {
    throw new UiProtocolError('Recorded generation does not match current generation', {
      reasonCode: 'GENERATION_MISMATCH',
      exitCode: 2,
      details: { recorded: recorded.generation, current: current.generation },
    });
  }
  if (recorded.scope !== undefined && recorded.scope !== current.scope) {
    throw new UiProtocolError('Recorded scope does not match current scope', {
      reasonCode: 'SCOPE_MISMATCH',
      exitCode: 2,
      details: { recorded: recorded.scope, current: current.scope },
    });
  }
}

export interface SafeDirReasons {
  outside?: UiReasonCode;
  symlink?: UiReasonCode;
  notIgnored?: UiReasonCode;
}

export interface SafeWorktreeDirOptions {
  repoRoot: string;
  dir: string;
  label?: string;
  requireIgnored?: boolean;
  commandRunner?: CommandRunner;
  reasons?: SafeDirReasons;
}

export async function assertSafeWorktreeDir(options: SafeWorktreeDirOptions): Promise<string> {
  const repoRoot = await canonicalRealPath(path.resolve(options.repoRoot), 'repoRoot');
  const target = path.resolve(repoRoot, options.dir);
  const relative = path.relative(repoRoot, target);
  const outsideReason = options.reasons?.outside ?? 'UNSAFE_PATH';
  const symlinkReason = options.reasons?.symlink ?? 'UNSAFE_PATH';
  const notIgnoredReason = options.reasons?.notIgnored ?? 'STATE_DIR_NOT_IGNORED';
  const label = options.label ?? 'stateDir';

  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new UiProtocolError(`${label} must resolve strictly inside the worktree`, {
      reasonCode: outsideReason,
      exitCode: 2,
      details: { label, dir: options.dir, repoRoot },
    });
  }

  let current = repoRoot;
  for (const segment of relative.split(path.sep).filter((part) => part.length > 0)) {
    current = path.join(current, segment);
    let stats;
    try {
      stats = await lstat(current);
    } catch (err) {
      if (isEnoent(err)) {
        break;
      }
      throw toUiIoError(err, 'stat ui worktree directory', { path: current });
    }
    if (stats.isSymbolicLink()) {
      throw new UiProtocolError(`${label} must not traverse symlinks or junctions`, {
        reasonCode: symlinkReason,
        exitCode: 2,
        details: { label, path: current },
      });
    }
  }

  if (options.requireIgnored !== false) {
    const runner = options.commandRunner ?? new NodeCommandRunner();
    const relPosix = relative.split(path.sep).join('/');
    const result = await runner.run(
      'git',
      ['-C', repoRoot, 'check-ignore', '-q', '--', relPosix],
      {},
    );
    if (result.exitCode !== 0) {
      throw new UiProtocolError(`${label} must be ignored by git`, {
        reasonCode: notIgnoredReason,
        exitCode: 2,
        details: { label, dir: target, relative: relPosix, exitCode: result.exitCode },
      });
    }
  }

  return target;
}

export async function assertSafeStateDir(
  repoRoot: string,
  stateDir: string,
  options?: { commandRunner?: CommandRunner },
): Promise<string> {
  return assertSafeWorktreeDir({
    repoRoot,
    dir: stateDir,
    label: 'runner.stateDir',
    requireIgnored: true,
    commandRunner: options?.commandRunner,
    reasons: {
      outside: 'STATE_DIR_OUTSIDE_WORKTREE',
      symlink: 'STATE_DIR_SYMLINK',
      notIgnored: 'STATE_DIR_NOT_IGNORED',
    },
  });
}
