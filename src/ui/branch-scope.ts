import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { resolveWorktreeScope, computeScopeKey, type WorktreeScope } from './scope.js';
import { loadUiRunState } from './store.js';
import type { UiRunState } from './store.js';
import type { EnsureUiDeliveryBranchOptions } from './branch-ops.js';

export const BASELINE_BRANCHES = new Set(['main', 'master']);

export interface BranchContext {
  runner: CommandRunner;
  root: string;
  stateDir: string;
  scope: WorktreeScope;
  approvalCwd: string;
}

/**
 * Resolves the branch scope with the actual project root: an explicit `projectRoot`, else the
 * canonical `cwd` when it is a strict subdirectory of the worktree root, else the worktree root.
 * Approval resolution receives that project root as its cwd.
 */
export async function resolveBranchContext(
  options: EnsureUiDeliveryBranchOptions,
): Promise<BranchContext> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const base = await resolveWorktreeScope({ cwd: options.cwd, commandRunner: runner });
  const root = base.identity.worktreeRoot;
  let projectRootArg = options.projectRoot;
  if (projectRootArg === undefined) {
    let canonicalCwd: string;
    try {
      canonicalCwd = await realpath(options.cwd);
    } catch {
      canonicalCwd = path.resolve(options.cwd);
    }
    const relative = path.relative(root, canonicalCwd);
    if (
      relative.length > 0 &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      projectRootArg = relative;
    }
  }
  const scope =
    projectRootArg === undefined
      ? base
      : await resolveWorktreeScope({
          cwd: options.cwd,
          projectRoot: projectRootArg,
          commandRunner: runner,
        });
  return { runner, root, stateDir, scope, approvalCwd: scope.identity.projectRoot };
}

export interface OwnedRun {
  run: UiRunState;
  scopeId: string;
  branchRef: string;
}

async function listLocalBranchRefs(runner: CommandRunner, root: string): Promise<string[]> {
  const result = await runner.run(
    'git',
    ['for-each-ref', '--format=%(refname)', 'refs/heads'],
    { cwd: root },
  );
  if (result.exitCode !== 0) {
    return [];
  }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('refs/heads/'));
}

function isOwnedByCurrentProject(
  currentBranchRef: string,
  foundBranchRef: string,
  run: UiRunState,
): boolean {
  if (foundBranchRef === currentBranchRef) {
    return true;
  }
  if (run.branchBinding !== undefined) {
    // Same worktreeKey/projectRoot family; validation checks the recorded branch identity.
    return true;
  }
  if (BASELINE_BRANCHES.has(currentBranchRef.replace(/^refs\/heads\//, ''))) {
    return false;
  }
  // Only a run started on a baseline branch can own a delivery branch checkout crash.
  return BASELINE_BRANCHES.has(foundBranchRef.replace(/^refs\/heads\//, ''));
}

/**
 * Finds a run only in scopes derived from the current worktreeKey (which includes projectRoot)
 * and known branch refs. Never scans all scopes by runId alone.
 */
export async function findOwnedRun(options: {
  runner: CommandRunner;
  root: string;
  stateDir: string;
  scope: WorktreeScope;
  runId: string;
}): Promise<OwnedRun | null> {
  const { runner, root, stateDir, scope, runId } = options;
  const current = await loadUiRunState({
    repoRoot: root,
    stateDir,
    scope: scope.scope,
    runId,
  }).catch(() => null);
  if (current) {
    return { run: current, scopeId: scope.scope, branchRef: scope.branchRef };
  }
  const candidates = new Set<string>(['refs/heads/main', 'refs/heads/master']);
  for (const ref of await listLocalBranchRefs(runner, root)) {
    candidates.add(ref);
  }
  candidates.delete(scope.branchRef);
  const owned: OwnedRun[] = [];
  for (const branchRef of candidates) {
    if (!/^refs\/heads\/[^\s]+$/.test(branchRef)) {
      continue;
    }
    const scopeId = computeScopeKey(scope.worktreeKey, branchRef, scope.generation);
    const run = await loadUiRunState({
      repoRoot: root,
      stateDir,
      scope: scopeId,
      runId,
    }).catch(() => null);
    if (!run || !isOwnedByCurrentProject(scope.branchRef, branchRef, run)) {
      continue;
    }
    owned.push({ run, scopeId, branchRef });
  }
  if (owned.length === 0) {
    return null;
  }
  // Prefer the live binding for this branch, then any live binding, then live runs, then stale.
  const score = (entry: OwnedRun): number => {
    const bindingMatch = entry.run.branchBinding?.branchRef === scope.branchRef ? 4 : 0;
    const live = entry.run.phase === 'stale' ? 0 : 2;
    const hasBinding = entry.run.branchBinding ? 1 : 0;
    return bindingMatch + live + hasBinding;
  };
  owned.sort((left, right) => score(right) - score(left));
  return owned[0] ?? null;
}
