import path from 'node:path';
import type { CommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';
import { createUiCommitIo, type UiCommitIo } from './commit-git.js';
import { findForeignPaths, normalizeWhitelistPaths } from './commit-whitelist.js';
import { loadUiRunState, saveUiRunState, type UiRunState } from './store.js';

export * from './commit-git.js';
export * from './commit-whitelist.js';

export const COMMIT_ALLOWED_PHASES = ['pending_commit', 'repair'] as const;

export interface UiCommitRequest {
  repoRoot: string;
  cwd?: string;
  runId: string;
  scope: string;
  stateDir: string;
  /** Repo-relative POSIX paths approved for this commit; nothing else may be staged. */
  whitelist: readonly string[];
  message: string;
  /** Expected parent of the new commit; strengthens crash recovery. */
  parentSha?: string;
  now?: string;
}

export interface UiCommitOutcome {
  committed: boolean;
  /** True when the commit already existed (crash recovery) and was not repeated. */
  replayed: boolean;
  commitSha: string;
  treeSha: string;
  parentSha: string | null;
  changedPaths: string[];
  state: UiRunState;
}

export interface UiCommitDependencies {
  commandRunner?: CommandRunner;
  io?: UiCommitIo;
}

function refuse(message: string, reasonCode: 'FOREIGN_STAGED_FILES' | 'COMMIT_REFUSED', details: Record<string, unknown>): never {
  throw new UiProtocolError(message, { reasonCode, exitCode: 2, details });
}

interface RecoveryCandidate {
  commitSha: string;
  treeSha: string;
  parentSha: string | null;
  changedPaths: string[];
}

/**
 * Detects an already-created commit from a previous crashed attempt: the same message and
 * only whitelisted files. The commit is never repeated.
 */
async function findRecoveredCommit(
  io: UiCommitIo,
  cwd: string,
  message: string,
  whitelist: readonly string[],
  parentSha: string | undefined,
): Promise<RecoveryCandidate | null> {
  const subject = await io.headSubject(cwd);
  if (subject !== message) {
    return null;
  }
  const changedPaths = await io.changedPathsOfHead(cwd);
  if (findForeignPaths(changedPaths, whitelist).length > 0) {
    return null;
  }
  const parent = await io.headParentSha(cwd);
  if (parentSha !== undefined && parent !== parentSha) {
    return null;
  }
  return {
    commitSha: await io.headSha(cwd),
    treeSha: await io.headTreeSha(cwd),
    parentSha: parent,
    changedPaths: changedPaths.map((entry) => entry.replaceAll('\\', '/')),
  };
}

/**
 * Commits only the approved whitelist, exactly once. Foreign staged files, auto-add and
 * hook bypass are refused; the actual commit and tree are read back from git.
 */
export async function commitUiRun(
  request: UiCommitRequest,
  deps: UiCommitDependencies = {},
): Promise<UiCommitOutcome> {
  const cwd = path.resolve(request.cwd ?? request.repoRoot);
  const io = deps.io ?? createUiCommitIo(deps.commandRunner);
  const whitelist = normalizeWhitelistPaths(request.whitelist);
  if (whitelist.length === 0) {
    throw new UiProtocolError('Commit requires a non-empty approved whitelist', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
      details: { runId: request.runId },
    });
  }
  if (typeof request.message !== 'string' || request.message.trim().length === 0) {
    throw new UiProtocolError('Commit requires a non-empty message', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }

  const run = await loadUiRunState({
    repoRoot: request.repoRoot,
    stateDir: request.stateDir,
    scope: request.scope,
    runId: request.runId,
  });
  if (!run) {
    throw new UiProtocolError(`Unknown ui run: ${request.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
      details: { runId: request.runId, scope: request.scope },
    });
  }
  if (!(COMMIT_ALLOWED_PHASES as readonly string[]).includes(run.phase)) {
    throw new UiProtocolError(`commit is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'commit', phase: run.phase },
    });
  }

  const headBefore = await io.headSha(cwd);
  // The parent the new commit must have. Without an explicit parent the current HEAD is used.
  const expectedParent = request.parentSha ?? headBefore;
  // Recovery looks for a commit whose parent is the recorded delivery base, so a crashed
  // attempt is detected instead of repeated.
  const recoveryBase = request.parentSha ?? run.startHead ?? headBefore;
  const recovered = await findRecoveredCommit(
    io,
    cwd,
    request.message,
    whitelist,
    recoveryBase,
  );
  if (recovered !== null) {
    return persistCommittedState(request, run, recovered, true);
  }

  if (request.parentSha !== undefined && headBefore !== request.parentSha) {
    refuse('Refusing to commit: HEAD is not the expected parent', 'COMMIT_REFUSED', {
      runId: request.runId,
      expectedParent: request.parentSha,
      actualHead: headBefore,
    });
  }

  const stagedBefore = await io.stagedPaths(cwd);
  const foreignBefore = findForeignPaths(stagedBefore, whitelist);
  if (foreignBefore.length > 0) {
    refuse('Refusing to commit: foreign files are staged', 'FOREIGN_STAGED_FILES', {
      runId: request.runId,
      foreign: foreignBefore,
      whitelist: [...whitelist],
    });
  }

  await io.addPaths(cwd, whitelist);
  const staged = await io.stagedPaths(cwd);
  const foreign = findForeignPaths(staged, whitelist);
  if (foreign.length > 0) {
    refuse('Refusing to commit: foreign files are staged', 'FOREIGN_STAGED_FILES', {
      runId: request.runId,
      foreign,
      whitelist: [...whitelist],
    });
  }

  const prospectiveTree = await io.writeTree(cwd);
  const commitResult = await io.commit(cwd, request.message);
  if (!commitResult.ok) {
    refuse(`Refusing to commit: git commit failed (${commitResult.stderr.trim() || 'unknown error'})`, 'COMMIT_REFUSED', {
      runId: request.runId,
      stderr: commitResult.stderr.trim(),
    });
  }

  const commitSha = await io.headSha(cwd);
  const treeSha = await io.headTreeSha(cwd);
  if (treeSha !== prospectiveTree) {
    refuse('Refusing to commit: the commit tree differs from the reviewed index', 'COMMIT_REFUSED', {
      runId: request.runId,
      expectedTree: prospectiveTree,
      actualTree: treeSha,
    });
  }
  const changedPaths = await io.changedPathsOfHead(cwd);
  const foreignChanged = findForeignPaths(changedPaths, whitelist);
  if (foreignChanged.length > 0) {
    refuse('Refusing to commit: the commit contains files outside the whitelist', 'COMMIT_REFUSED', {
      runId: request.runId,
      foreign: foreignChanged,
      whitelist: [...whitelist],
    });
  }
  const parentSha = await io.headParentSha(cwd);
  if (parentSha !== null && parentSha !== expectedParent) {
    refuse('Refusing to commit: the commit parent is not the reviewed HEAD', 'COMMIT_REFUSED', {
      runId: request.runId,
      expectedParent,
      actualParent: parentSha,
    });
  }

  return persistCommittedState(
    request,
    run,
    {
      commitSha,
      treeSha,
      parentSha,
      changedPaths: changedPaths.map((entry) => entry.replaceAll('\\', '/')),
    },
    false,
  );
}

async function persistCommittedState(
  request: UiCommitRequest,
  run: UiRunState,
  commit: RecoveryCandidate,
  replayed: boolean,
): Promise<UiCommitOutcome> {
  const now = request.now ?? new Date().toISOString();
  const nextState: UiRunState = {
    ...run,
    phase: 'stage3',
    status: 'running',
    stage: 'stage-3-verify',
    expectedHead: commit.commitSha,
    tree: commit.treeSha,
    updatedAt: now,
  };
  const state = await saveUiRunState({
    repoRoot: request.repoRoot,
    stateDir: request.stateDir,
    scope: request.scope,
    runId: request.runId,
    state: nextState,
    expectedRev: run.rev,
    now,
  });
  return {
    committed: true,
    replayed,
    commitSha: commit.commitSha,
    treeSha: commit.treeSha,
    parentSha: commit.parentSha,
    changedPaths: commit.changedPaths,
    state,
  };
}
