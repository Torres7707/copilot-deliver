import { NodeCommandRunner } from '../core/exec.js';
import {
  UiProtocolError,
  type UiChoice,
  type UiEnvelope,
} from './protocol.js';
import {
  assertFreshUiRun,
  checkUiRunInvalidation,
  persistUiInvalidation,
  isActiveUiRun,
  resolveUiCandidates,
  runSpecPath,
} from './resolve.js';
import {
  findRunAcrossGenerations,
  listRunsAcrossGenerations,
  scopeForGeneration,
} from './resolve-generations.js';
import {
  resolveWorktreeScope,
  type WorktreeScope,
} from './scope.js';
import {
  isWorktreeLockActive,
  loadUiRunState,
} from './store.js';
import { assertScopeRepairBudget } from './repair.js';
import {
  createRunFromCandidate,
  envelopeForRun,
  withWorktreeLock,
} from './next-helpers.js';
import type {
  UiApprovalResolution,
  UiApprovalResolver,
  UiPreflightRunner,
  UiResolutionCommonOptions,
} from './resolve-types.js';

export interface RunUiNextOptions extends UiResolutionCommonOptions {
  specPath?: string;
  runId?: string;
  resolveApproval: UiApprovalResolver;
}

export interface ReanchorUiRunOptions extends UiResolutionCommonOptions {
  specPath?: string;
  redeliver?: boolean;
  resolveApproval: UiApprovalResolver;
}

export async function runUiNext(options: RunUiNextOptions): Promise<UiEnvelope> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';

  if (options.runId !== undefined) {
    return runExplicitRun(options, stateDir);
  }

  // Pre-lock resolution: get scope, preflight check, and check for active runs.
  // Policy/candidate validation happens inside the lock to ensure consistent state.
  const resolved = await resolveUiCandidates({
    cwd: options.cwd,
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    stateDir,
    commandRunner: runner,
    ...(options.preflight ? { preflight: options.preflight } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    resolveApproval: options.resolveApproval,
    now: options.now,
  });

  if (resolved.kind === 'no_candidate') {
    throw new UiProtocolError(
      'No delivery candidate: provide --spec for an explicit unverified legacy run',
      { reasonCode: 'NO_CANDIDATE', exitCode: 2 },
    );
  }
  if (resolved.kind === 'multiple_candidates') {
    throw new UiProtocolError('Multiple approval candidates require an explicit choice', {
      reasonCode: 'MULTIPLE_CANDIDATES',
      exitCode: 0,
      details: { choices: resolved.choices },
    });
  }

  return withWorktreeLock(resolved.scope, stateDir, async () => {
    if (resolved.kind === 'active_run') {
      // The policy is resolved under the writer lock by the freshness check, so a
      // §5.2 State B refusal persists `stale` before exiting 2. An active run binding
      // is never silently replaced; the lock ensures consistent candidate re-validation.
      return refreshExistingRun(resolved.scope, stateDir, options, resolved.run.runId);
    }
    if (resolved.kind !== 'selected') {
      throw new UiProtocolError('Unexpected resolution state', {
        reasonCode: 'INVALID_STATE',
        exitCode: 1,
      });
    }
    // Blocker 1: Inside lock for new run creation, re-list runs to detect concurrent ACTIVE_RUN creation
    // that may have been created by another caller while we were waiting for the lock.
    const repoRoot = resolved.scope.identity.worktreeRoot;
    const generationEntries = await listRunsAcrossGenerations({
      repoRoot,
      stateDir,
      worktreeKey: resolved.scope.worktreeKey,
      branchRef: resolved.scope.branchRef,
    });
    const allRuns = generationEntries.flatMap((entry) => entry.runs);
    const activeRuns = allRuns.filter((r) => isActiveUiRun(r));
    if (activeRuns.length > 0) {
      throw new UiProtocolError('Concurrent active unfinished run detected inside lock', {
        reasonCode: 'ACTIVE_RUN',
        exitCode: 2,
        details: { runIds: activeRuns.map((r) => r.runId) },
      });
    }

    // Inside lock: re-validate approval and check candidates are still valid.
    // State A→C (empty) or A→different A blocks creation. Only lock-validated candidates create.
    const approval = await options.resolveApproval({
      cwd: resolved.scope.identity.projectRoot,
      worktreeKey: resolved.scope.worktreeKey,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    });
    // Re-check that candidate still exists in updated approval with exact match
    // on specPath, specDigest, and origin (Blocker 1: exact match validation)
    const stillAvailable = approval.candidates.find(
      (c) =>
        c.specPath === resolved.candidate.specPath &&
        c.specDigest === resolved.candidate.specDigest &&
        c.origin === resolved.candidate.origin,
    );
    if (!stillAvailable) {
      throw new UiProtocolError(
        `Candidate no longer available after policy re-validation: ${resolved.candidate.specPath}`,
        {
          reasonCode: 'NO_CANDIDATE',
          exitCode: 2,
          details: { specPath: resolved.candidate.specPath, availableCount: approval.candidates.length },
        },
      );
    }
    // §5.4: a persisted stale run is never silently replaced. Restoring a reference does not
    // un-stale it, so only an explicit redeliver creates a new generation for that spec.
    const staleRun = allRuns.find(
      (entry) => entry.phase === 'stale' && runSpecPath(entry) === resolved.candidate.specPath,
    );
    if (staleRun) {
      throw new UiProtocolError(
        `Run ${staleRun.runId} is stale; explicit redeliver creates a new generation`,
        {
          reasonCode: 'ACTIVE_RUN',
          exitCode: 2,
          details: { staleRunId: staleRun.runId, specPath: resolved.candidate.specPath },
        },
      );
    }
    // Blocker 3: Assert scope repair budget inside lock before creating new run
    for (const entry of generationEntries) {
      await assertScopeRepairBudget({ repoRoot, stateDir, scope: entry.scope });
    }
    const run = await createRunFromCandidate(resolved.scope, stillAvailable, approval, {
      stateDir,
      now: options.now,
    });
    return envelopeForRun(
      run,
      resolved.scope,
      approval,
      run.origin === 'ui_trusted' ? 'TRUSTED_SPEC_REGISTERED' : 'LEGACY_UNVERIFIED',
    );
  });
}

async function refreshExistingRun(
  scope: WorktreeScope,
  stateDir: string,
  options: UiResolutionCommonOptions & { resolveApproval: UiApprovalResolver },
  runId: string,
): Promise<UiEnvelope> {
  const root = scope.identity.worktreeRoot;
  const run = await loadUiRunState({ repoRoot: root, stateDir, scope: scope.scope, runId });
  if (!run) {
    throw new UiProtocolError(`Unknown ui run: ${runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
    });
  }
  if (run.phase === 'stale') {
    // §5.4: restoring a reference never un-stales or reuses a persisted stale run.
    throw new UiProtocolError(
      `Ui run ${run.runId} is stale and cannot be resumed; explicit redeliver creates a new generation`,
      {
        reasonCode: 'INVALID_TRANSITION',
        exitCode: 2,
        details: { runId: run.runId, phase: 'stale', invalidation: [...run.invalidation] },
      },
    );
  }
  // The policy is re-resolved here, under the writer lock: a §5.2 State B refusal persists
  // `stale`, revokes eligibility/evidence/review, records invalidation[], then exits 2.
  const approval = await assertFreshUiRun({
    cwd: scope.identity.projectRoot,
    stateDir,
    run,
    scope,
    commandRunner: options.commandRunner,
    resolveApproval: options.resolveApproval,
    now: options.now,
  });
  return envelopeForRun(
    run,
    scope,
    approval,
    run.origin === 'ui_trusted' ? 'TRUSTED_SPEC_REGISTERED' : 'LEGACY_UNVERIFIED',
  );
}

async function runExplicitRun(options: RunUiNextOptions, stateDir: string): Promise<UiEnvelope> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const scope = await resolveWorktreeScope({
    cwd: options.cwd,
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    commandRunner: runner,
  });
  const root = scope.identity.worktreeRoot;
  if (await isWorktreeLockActive({ repoRoot: root, stateDir, worktreeKey: scope.worktreeKey })) {
    throw new UiProtocolError('Worktree is locked by another writer', {
      reasonCode: 'LOCK_CONFLICT',
      exitCode: 2,
    });
  }
  const found = await findRunAcrossGenerations({
    repoRoot: root,
    stateDir,
    worktreeKey: scope.worktreeKey,
    branchRef: scope.branchRef,
    runId: options.runId ?? '',
  });
  if (!found) {
    throw new UiProtocolError(`Unknown ui run: ${options.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
    });
  }
  const runScope = scopeForGeneration(scope, found.generation);
  return withWorktreeLock(runScope, stateDir, async () =>
    refreshExistingRun(runScope, stateDir, options, found.run.runId),
  );
}

/**
 * Explicit redeliver: creates a fresh generation run after a persisted `stale` run, never reusing
 * its approval evidence, receipts, review, round, or branch binding. The generation is incremented.
 */
export async function reanchorUiRun(options: ReanchorUiRunOptions): Promise<UiEnvelope> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const resolved = await resolveUiCandidates({
    cwd: options.cwd,
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    stateDir,
    commandRunner: runner,
    ...(options.preflight ? { preflight: options.preflight } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    resolveApproval: options.resolveApproval,
    now: options.now,
  });
  if (resolved.kind === 'active_run') {
    throw new UiProtocolError('An active run already exists in this scope', {
      reasonCode: 'ACTIVE_RUN',
      exitCode: 2,
      details: { activeRunId: resolved.run.runId },
    });
  }
  if (resolved.kind === 'no_candidate') {
    throw new UiProtocolError('No reanchorable candidate', {
      reasonCode: 'NO_CANDIDATE',
      exitCode: 2,
    });
  }
  if (resolved.kind === 'multiple_candidates') {
    throw new UiProtocolError('Multiple approval candidates require an explicit choice', {
      reasonCode: 'MULTIPLE_CANDIDATES',
      exitCode: 0,
      details: { choices: resolved.choices },
    });
  }
  return withWorktreeLock(resolved.scope, stateDir, async () => {
    const repoRoot = resolved.scope.identity.worktreeRoot;
    const generationEntries = await listRunsAcrossGenerations({
      repoRoot,
      stateDir,
      worktreeKey: resolved.scope.worktreeKey,
      branchRef: resolved.scope.branchRef,
    });
    const allRunsForKey = generationEntries.flatMap((entry) => entry.runs);
    const activeRuns = allRunsForKey.filter((r) => isActiveUiRun(r));
    if (activeRuns.length > 0) {
      throw new UiProtocolError('Concurrent active unfinished run detected inside lock', {
        reasonCode: 'ACTIVE_RUN',
        exitCode: 2,
        details: { runIds: activeRuns.map((r) => r.runId) },
      });
    }
    const existingStale = allRunsForKey.find((run) => run.phase === 'stale');
    if (existingStale && !options.redeliver) {
      throw new UiProtocolError(
        `Run ${existingStale.runId} is stale; explicit redeliver creates a new generation`,
        {
          reasonCode: 'ACTIVE_RUN',
          exitCode: 2,
          details: { staleRunId: existingStale.runId },
        },
      );
    }
    for (const entry of generationEntries) {
      await assertScopeRepairBudget({ repoRoot, stateDir, scope: entry.scope });
    }
    // Blocker 4: Compute next generation from exact existing scope keys for worktreeKey + branchRef
    const maxExistingGeneration = Math.max(
      0,
      ...generationEntries.map((entry) => entry.generation),
    );
    const nextGeneration = maxExistingGeneration + 1;

    // Re-validate policy under the lock; State B persists stale on existing runs,
    // but new redeliver generation is unaffected by prior stale state.
    let approval: UiApprovalResolution;
    try {
      approval = await options.resolveApproval({
        cwd: resolved.scope.identity.projectRoot,
        worktreeKey: resolved.scope.worktreeKey,
        ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      });
    } catch (err) {
      if (!(err instanceof UiProtocolError)) {
        throw err;
      }
      // Policy failure prevents new run creation.
      throw err;
    }
    const stillAvailable = approval.candidates.find(
      (c) =>
        c.specPath === resolved.candidate.specPath &&
        c.specDigest === resolved.candidate.specDigest &&
        c.origin === resolved.candidate.origin,
    );
    if (!stillAvailable) {
      throw new UiProtocolError(
        `Candidate no longer available after policy re-validation: ${resolved.candidate.specPath}`,
        {
          reasonCode: 'NO_CANDIDATE',
          exitCode: 2,
          details: { specPath: resolved.candidate.specPath, availableCount: approval.candidates.length },
        },
      );
    }
    // Create a new scope with incremented generation
    const newScope = scopeForGeneration(resolved.scope, nextGeneration);
    const freshRun = await createRunFromCandidate(
      newScope,
      stillAvailable,
      approval,
      { stateDir, now: options.now },
    );
    return envelopeForRun(
      freshRun,
      newScope,
      approval,
      freshRun.origin === 'ui_trusted' ? 'TRUSTED_SPEC_REGISTERED' : 'LEGACY_UNVERIFIED',
    );
  });
}

export { checkUiRunInvalidation, persistUiInvalidation };
export type { UiChoice, UiPreflightRunner };
