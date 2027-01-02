import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { NodeCommandRunner } from '../core/exec.js';
import {
  UiProtocolError,
  buildUiEnvelope,
  type UiChoice,
  type UiEnvelope,
  type UiReasonCode,
} from './protocol.js';
import {
  assertFreshUiRun,
  checkUiRunInvalidation,
  persistUiInvalidation,
  isActiveUiRun,
  resolveUiCandidates,
  runSpecPath,
  runSpecSha,
  uiNextActionForPhase,
} from './resolve.js';
import {
  resolveWorktreeScope,
  type WorktreeScope,
} from './scope.js';
import {
  acquireWorktreeLock,
  createUiRunState,
  isWorktreeLockActive,
  listUiRunStates,
  loadUiRunState,
  releaseWorktreeLock,
  type UiRunState,
} from './store.js';
import { assertScopeRepairBudget } from './repair.js';
import type {
  UiApprovalCandidate,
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

async function withWorktreeLock<T>(
  scope: WorktreeScope,
  stateDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const repoKey = {
    repoRoot: scope.identity.worktreeRoot,
    stateDir,
    worktreeKey: scope.worktreeKey,
  };
  if (await isWorktreeLockActive(repoKey)) {
    throw new UiProtocolError('Worktree is locked by another writer', {
      reasonCode: 'LOCK_CONFLICT',
      exitCode: 2,
      details: { scope: scope.scope },
    });
  }
  const lock = await acquireWorktreeLock({ ...repoKey, scope: scope.scope });
  try {
    return await fn();
  } finally {
    await releaseWorktreeLock({ ...repoKey, instance: lock.record.instance }).catch(
      () => undefined,
    );
  }
}

function slugFromSpecPath(specPath: string | undefined): string {
  const base = specPath ? specPath.split('/').pop() ?? '' : '';
  const slug = base.replace(/\.md$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'spec';
}

function newRunId(): string {
  return `run-${randomUUID().replaceAll('-', '')}`;
}

function factsForRun(run: UiRunState, approval: UiApprovalResolution): Record<string, unknown> {
  const specPath = runSpecPath(run);
  const specSha = runSpecSha(run);
  return {
    ...(specPath !== undefined ? { specPath } : {}),
    ...(specSha !== undefined ? { specSha256: specSha } : {}),
    ...(run.approvalRef !== undefined ? { approvalRef: run.approvalRef } : {}),
    origin: run.origin,
    autoSelectable: false,
    baseSha: run.baseSha ?? approval.baseSha,
    ...(run.startHead !== undefined ? { startHead: run.startHead } : {}),
    ...(run.policyDigest !== undefined ? { policyDigest: run.policyDigest } : {}),
  };
}

function envelopeForRun(
  run: UiRunState,
  scope: WorktreeScope,
  approval: UiApprovalResolution,
  reasonCode: UiReasonCode,
): UiEnvelope {
  const trust =
    run.origin === 'ui_trusted'
      ? {
          approvalSource: 'trusted_registry' as const,
          provenance: 'verified_registry' as const,
          writeMode: 'none' as const,
          independentPassEnabled: false as const,
        }
      : {
          approvalSource: 'none' as const,
          provenance: 'legacy_unverified' as const,
          writeMode: 'none' as const,
          independentPassEnabled: false as const,
        };
  const resultKind = run.origin === 'ui_trusted' ? 'in_progress' : 'legacy_unverified';
  return buildUiEnvelope({
    runId: run.runId,
    rev: run.rev,
    scope: scope.scope,
    phase: run.phase,
    nextAction: uiNextActionForPhase(run.phase),
    opId: null,
    reasonCode,
    facts: factsForRun(run, approval),
    trust,
    result: { kind: resultKind, success: false },
    userMessage:
      run.origin === 'ui_trusted'
        ? 'Verifying the contract and running Stage 0.'
        : 'Continuing legacy explicit delivery as unverified; no approval was granted.',
  });
}

async function createRunFromCandidate(
  scope: WorktreeScope,
  candidate: UiApprovalCandidate,
  approval: UiApprovalResolution,
  options: { stateDir: string; now?: string },
): Promise<UiRunState> {
  const root = scope.identity.worktreeRoot;
  const head = await new NodeCommandRunner().run('git', ['rev-parse', 'HEAD'], { cwd: root });
  const headSha = head.exitCode === 0 ? head.stdout.trim() : undefined;
  const specPath = candidate.specPath;
  const trusted = candidate.origin === 'ui_trusted';
  const maxRepairRounds = (approval.config?.runner?.maxRepairRounds as number | undefined) ?? 3;
  return createUiRunState({
    repoRoot: root,
    stateDir: options.stateDir,
    scope: scope.scope,
    seed: {
      runId: newRunId(),
      slug: slugFromSpecPath(specPath),
      input: specPath,
      specPath,
      origin: candidate.origin,
      specDigest: { path: specPath, sha256: candidate.specDigest },
      ...(trusted && candidate.approvalRef !== undefined
        ? { approvalRef: candidate.approvalRef }
        : {}),
      baseSha: approval.baseSha,
      ...(headSha ? { startHead: headSha } : {}),
      policyDigest: approval.policyDigest,
      autoSelectable: false,
      maxRepairRounds,
      generation: scope.generation,
      now: options.now,
    },
  });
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
    const allRuns = await listUiRunStates({
      repoRoot: resolved.scope.identity.worktreeRoot,
      stateDir,
      scope: resolved.scope.scope,
    });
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
    await assertScopeRepairBudget({
      repoRoot: resolved.scope.identity.worktreeRoot,
      stateDir,
      scope: resolved.scope.scope,
    });
    const run = await createRunFromCandidate(resolved.scope, resolved.candidate, approval, {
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

function registeredReason(run: UiRunState): UiReasonCode {
  return run.origin === 'ui_trusted' ? 'TRUSTED_SPEC_REGISTERED' : 'LEGACY_UNVERIFIED';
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
    cwd: root,
    stateDir,
    run,
    scope,
    commandRunner: options.commandRunner,
    resolveApproval: options.resolveApproval,
    now: options.now,
  });
  return envelopeForRun(run, scope, approval, registeredReason(run));
}

async function runExplicitRun(options: RunUiNextOptions, stateDir: string): Promise<UiEnvelope> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const scope = await resolveWorktreeScope({ cwd: options.cwd, commandRunner: runner });
  const root = scope.identity.worktreeRoot;
  if (await isWorktreeLockActive({ repoRoot: root, stateDir, worktreeKey: scope.worktreeKey })) {
    throw new UiProtocolError('Worktree is locked by another writer', {
      reasonCode: 'LOCK_CONFLICT',
      exitCode: 2,
    });
  }
  const existing = await loadUiRunState({
    repoRoot: root,
    stateDir,
    scope: scope.scope,
    runId: options.runId ?? '',
  });
  if (!existing) {
    throw new UiProtocolError(`Unknown ui run: ${options.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
    });
  }
  return withWorktreeLock(scope, stateDir, async () =>
    refreshExistingRun(scope, stateDir, options, existing.runId),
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
    // For blocker 4: compute next generation by scanning all scopes for this worktreeKey + branchRef
    // We need to list all runs across all scopes to find the maximum generation
    const stateRoot = path.join(resolved.scope.identity.worktreeRoot, stateDir, 'ui-v1');
    let allRunsForKey: UiRunState[] = [];
    try {
      const scopeDirs = await readdir(stateRoot);
      for (const scopeDir of scopeDirs) {
        try {
          const runs = await listUiRunStates({
            repoRoot: resolved.scope.identity.worktreeRoot,
            stateDir,
            scope: scopeDir,
          });
          // All runs in the same scope have the same branchRef, so include all from all scopes
          allRunsForKey.push(...runs);
        } catch {
          // Skip scopes we can't read
        }
      }
    } catch {
      // If we can't list scope dirs, just use the current scope
      allRunsForKey = await listUiRunStates({
        repoRoot: resolved.scope.identity.worktreeRoot,
        stateDir,
        scope: resolved.scope.scope,
      });
    }

    const runs = await listUiRunStates({
      repoRoot: resolved.scope.identity.worktreeRoot,
      stateDir,
      scope: resolved.scope.scope,
    });
    const existingStale = runs.find((run) => run.phase === 'stale');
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
    // Blocker 4: Compute next generation by finding max existing generation for this worktreeKey + branchRef
    const maxExistingGeneration = Math.max(
      0,
      ...allRunsForKey.map((r) => {
        if (typeof r.generation === 'number') {
          return r.generation;
        }
        return 0;
      }),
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
    // Create a new scope with incremented generation
    const newScope: WorktreeScope = {
      ...resolved.scope,
      generation: nextGeneration,
      scope: computeScopeKey(resolved.scope.worktreeKey, resolved.scope.branchRef, nextGeneration),
    };
    const freshRun = await createRunFromCandidate(
      newScope,
      resolved.candidate,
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

import { computeScopeKey } from './scope-ids.js';

export { checkUiRunInvalidation, persistUiInvalidation };
export type { UiChoice, UiPreflightRunner };
