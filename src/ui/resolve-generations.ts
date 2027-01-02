import { lstat } from 'node:fs/promises';
import { computeScopeKey, uiScopeDir, type WorktreeScope } from './scope.js';
import { isEnoent } from './store-atomic.js';
import { listUiRunStates, loadUiRunState, type UiRunState } from './store.js';
import { isActiveUiRun } from './resolve-trust.js';

export interface ScopeGeneration {
  generation: number;
  scope: string;
}

export interface GenerationRuns extends ScopeGeneration {
  runs: UiRunState[];
}

export interface GenerationRunMatch extends ScopeGeneration {
  run: UiRunState;
}

async function scopeDirExists(repoRoot: string, stateDir: string, scope: string): Promise<boolean> {
  try {
    await lstat(uiScopeDir(repoRoot, stateDir, scope));
    return true;
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    throw err;
  }
}

/** Exact scope-key probing for one (worktreeKey, branchRef) generation sequence only. */
export async function listScopeGenerations(options: {
  repoRoot: string;
  stateDir: string;
  worktreeKey: string;
  branchRef: string;
}): Promise<ScopeGeneration[]> {
  const generations: ScopeGeneration[] = [];
  for (let generation = 1; ; generation += 1) {
    const scope = computeScopeKey(options.worktreeKey, options.branchRef, generation);
    if (!(await scopeDirExists(options.repoRoot, options.stateDir, scope))) {
      break;
    }
    generations.push({ generation, scope });
  }
  return generations;
}

export async function listRunsAcrossGenerations(options: {
  repoRoot: string;
  stateDir: string;
  worktreeKey: string;
  branchRef: string;
}): Promise<GenerationRuns[]> {
  const generations = await listScopeGenerations(options);
  const result: GenerationRuns[] = [];
  for (const entry of generations) {
    const runs = await listUiRunStates({
      repoRoot: options.repoRoot,
      stateDir: options.stateDir,
      scope: entry.scope,
    });
    result.push({ ...entry, runs });
  }
  return result;
}

export async function findRunAcrossGenerations(options: {
  repoRoot: string;
  stateDir: string;
  worktreeKey: string;
  branchRef: string;
  runId: string;
}): Promise<GenerationRunMatch | null> {
  const generations = await listScopeGenerations(options);
  const matches: GenerationRunMatch[] = [];
  for (const entry of generations) {
    const run = await loadUiRunState({
      repoRoot: options.repoRoot,
      stateDir: options.stateDir,
      scope: entry.scope,
      runId: options.runId,
    }).catch(() => null);
    if (run) {
      matches.push({ ...entry, run });
    }
  }
  if (matches.length === 0) {
    return null;
  }
  matches.sort((left, right) => {
    const active = Number(isActiveUiRun(right.run)) - Number(isActiveUiRun(left.run));
    return active !== 0 ? active : right.generation - left.generation;
  });
  return matches[0] ?? null;
}

export function scopeForGeneration(base: WorktreeScope, generation: number): WorktreeScope {
  return {
    ...base,
    generation,
    scope: computeScopeKey(base.worktreeKey, base.branchRef, generation),
  };
}
