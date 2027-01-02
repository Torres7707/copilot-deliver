import { NodeCommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';
import { resolveWorktreeScope } from './scope.js';
import { loadUiRunState, saveUiRunState, type UiRunState } from './store.js';
import type { UiApprovalResolution } from './resolve-types.js';
import type { CheckUiRunInvalidationOptions, UiRunMutationOptions } from './resolve-invalidation.js';
import { checkUiRunInvalidation } from './resolve-invalidation.js';

export interface PersistUiInvalidationOptions extends UiRunMutationOptions {
  runId: string;
  reasons: string[];
}

/** Persists phase=stale and revokes downstream evidence/review; call only while holding the lock. */
export async function persistUiInvalidation(
  options: PersistUiInvalidationOptions,
): Promise<UiRunState> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const scope =
    options.scope ?? (await resolveWorktreeScope({ cwd: options.cwd, commandRunner: runner }));
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const existing = await loadUiRunState({
    repoRoot: scope.identity.worktreeRoot,
    stateDir,
    scope: scope.scope,
    runId: options.runId,
  });
  if (!existing) {
    throw new UiProtocolError(`Unknown ui run: ${options.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
    });
  }
  if (existing.phase === 'stale') {
    return existing;
  }
  const now = options.now ?? new Date().toISOString();
  const withoutEvidence = { ...existing };
  delete withoutEvidence.review;
  delete withoutEvidence.expectedHead;
  delete withoutEvidence.tree;
  return saveUiRunState({
    repoRoot: scope.identity.worktreeRoot,
    stateDir,
    scope: scope.scope,
    runId: options.runId,
    expectedRev: existing.rev,
    now,
    state: {
      ...withoutEvidence,
      phase: 'stale',
      status: 'failed',
      invalidation: [...existing.invalidation, ...options.reasons],
      receiptRefs: [],
      autoSelectable: false,
      updatedAt: now,
    },
  });
}

export function invalidationError(
  runId: string,
  reasons: readonly string[],
  rev: number,
): UiProtocolError {
  return new UiProtocolError(`Ui run ${runId} invalidated: ${reasons.join('; ')}`, {
    reasonCode: 'POLICY_REFUSED',
    exitCode: 2,
    details: {
      runId,
      phase: 'stale',
      persisted: true,
      rev,
      invalidation: [...reasons],
    },
  });
}

export type AssertFreshUiRunOptions = CheckUiRunInvalidationOptions;

/** Persists stale on invalidation, then refuses with exit 2; call only while holding the lock. */
export async function assertFreshUiRun(
  options: AssertFreshUiRunOptions,
): Promise<UiApprovalResolution> {
  const check = await checkUiRunInvalidation(options);
  if (check.fresh) {
    return check.approval;
  }
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const scope =
    options.scope ?? (await resolveWorktreeScope({ cwd: options.cwd, commandRunner: runner }));
  const persisted = await persistUiInvalidation({
    cwd: options.cwd,
    stateDir: options.stateDir,
    scope,
    commandRunner: runner,
    runId: options.run.runId,
    reasons: check.reasons,
    now: options.now,
  });
  throw invalidationError(options.run.runId, check.reasons, persisted.rev);
}
