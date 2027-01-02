import type { UiApprovalResolution } from './resolve-types.js';
import {
  UiEnvelopeSchema,
  UiProtocolError,
  type UiEnvelope,
  type UiExitCode,
  type UiPhase,
  type UiReasonCode,
  type UiResultKind,
  type UiStepAction,
} from './protocol.js';
import { runSpecPath } from './resolve.js';
import type { UiRunState } from './store.js';
import {
  beginUiOp,
  completeUiOp,
  computeUiOpInputHash,
  loadUiOpRecord,
  reconcileUiOp,
  saveUiRunState,
  type UiOpRecord,
} from './store.js';
import type { WorktreeScope } from './scope.js';
import { envelopeForTransition, recoveredEnvelope } from './transition-run.js';
import type { UiStageTransitionResult } from './stage0.js';

export type StepActionResult =
  | {
      kind: 'transition';
      transition: UiStageTransitionResult;
      choices?: Array<{ id: string; label: string }>;
    }
  | {
      kind: 'persisted';
      state: UiRunState;
      phase: UiPhase;
      nextAction: UiStepAction | null;
      reasonCode: UiReasonCode;
      resultKind: UiResultKind;
      facts: Record<string, unknown>;
      artifacts: Record<string, unknown>;
      userMessage: string;
      choices?: Array<{ id: string; label: string }>;
    };

export interface JournaledStepRequest {
  root: string;
  stateDir: string;
  scope: WorktreeScope;
  run: UiRunState;
  opId: string;
  action: UiStepAction;
  payload: unknown;
  rev?: number;
  now?: string;
  approval: UiApprovalResolution;
  execute: (run: UiRunState, approval: UiApprovalResolution) => Promise<StepActionResult>;
}

function prefixedError(
  message: string,
  reasonCode: 'OP_INPUT_MISMATCH' | 'STALE_REV' | 'INVALID_STATE' | 'OP_RECONCILIATION_REQUIRED',
  exitCode: UiExitCode,
  details: Record<string, unknown>,
): UiProtocolError {
  return new UiProtocolError(message, { reasonCode, exitCode, details });
}

function validatedReplayEnvelope(record: UiOpRecord, run: UiRunState, scopeId: string): UiEnvelope {
  const parsed = UiEnvelopeSchema.safeParse(record.result);
  if (!parsed.success) {
    throw prefixedError('Stored op result is not a valid ui envelope', 'INVALID_STATE', 1, {
      opId: record.opId,
      issues: parsed.error.issues,
    });
  }
  const stored = parsed.data;
  if (
    stored.runId !== run.runId ||
    stored.scope !== scopeId ||
    stored.opId !== record.opId ||
    stored.rev !== record.revBefore + 1
  ) {
    throw prefixedError('Stored op result identity does not match the op journal', 'INVALID_STATE', 1, {
      opId: record.opId,
      runId: run.runId,
      scopeId,
      expectedRev: record.revBefore + 1,
      actualRev: stored.rev,
    });
  }
  return { ...stored, reasonCode: 'IDEMPOTENT_REPLAY' };
}

async function discardPendingOp(input: {
  root: string;
  stateDir: string;
  scopeId: string;
  runId: string;
  opId: string;
  inputHash: string;
  now?: string;
}): Promise<void> {
  try {
    await reconcileUiOp({
      repoRoot: input.root,
      stateDir: input.stateDir,
      scope: input.scopeId,
      runId: input.runId,
      opId: input.opId,
      inputHash: input.inputHash,
      reconcile: async () => ({ outcome: 'not_applied' }),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  } catch {
    // Best-effort cleanup; the original failure must surface unchanged.
  }
}

async function applyAndComplete(
  input: JournaledStepRequest,
  inputHash: string,
): Promise<UiEnvelope> {
  const { root, stateDir, scope, run, opId, now } = input;
  let executed: StepActionResult;
  try {
    executed = await input.execute(run, input.approval);
  } catch (error) {
    await discardPendingOp({
      root,
      stateDir,
      scopeId: scope.scope,
      runId: run.runId,
      opId,
      inputHash,
      ...(now !== undefined ? { now } : {}),
    });
    throw error;
  }

  let saved: UiRunState;
  let envelope: UiEnvelope;
  try {
    if (executed.kind === 'transition') {
      const transition = executed.transition;
      saved = await saveUiRunState({
        repoRoot: root,
        stateDir,
        scope: scope.scope,
        runId: run.runId,
        state: transition.state,
        expectedRev: run.rev,
        ...(now !== undefined ? { now } : {}),
      });
      envelope = envelopeForTransition({
        run: saved,
        savedRev: saved.rev,
        scopeId: scope.scope,
        opId,
        phase: transition.phase,
        nextAction: transition.nextAction,
        reasonCode: transition.reasonCode,
        resultKind: transition.resultKind,
        facts: transition.facts,
        artifacts: transition.artifacts,
        userMessage: transition.userMessage,
        ...(executed.choices !== undefined ? { choices: executed.choices } : {}),
      });
    } else {
      saved = executed.state;
      if (saved.rev === run.rev) {
        saved = await saveUiRunState({
          repoRoot: root,
          stateDir,
          scope: scope.scope,
          runId: run.runId,
          state: saved,
          expectedRev: run.rev,
          ...(now !== undefined ? { now } : {}),
        });
      }
      if (saved.rev !== run.rev + 1) {
        throw prefixedError('Step persisted an unexpected run revision', 'INVALID_STATE', 1, {
          opId,
          expectedRev: run.rev + 1,
          actualRev: saved.rev,
        });
      }
      envelope = envelopeForTransition({
        run: saved,
        savedRev: saved.rev,
        scopeId: scope.scope,
        opId,
        phase: executed.phase,
        nextAction: executed.nextAction,
        reasonCode: executed.reasonCode,
        resultKind: executed.resultKind,
        facts: executed.facts,
        artifacts: executed.artifacts,
        userMessage: executed.userMessage,
        ...(executed.choices !== undefined ? { choices: executed.choices } : {}),
      });
    }
    await completeUiOp({
      repoRoot: root,
      stateDir,
      scope: scope.scope,
      runId: run.runId,
      opId,
      inputHash,
      result: envelope,
      revAfter: saved.rev,
      ...(now !== undefined ? { now } : {}),
    });
    return envelope;
  } catch (error) {
    await discardPendingOp({
      root,
      stateDir,
      scopeId: scope.scope,
      runId: run.runId,
      opId,
      inputHash,
      ...(now !== undefined ? { now } : {}),
    });
    throw error;
  }
}

/**
 * Journaled `ui step` execution. Caller already holds the worktree lock and has verified policy
 * freshness. A stored op is replayed only after that fresh check; a pending op is reconciled
 * without repeating its side effect when the run revision already advanced.
 */
export async function runJournaledStep(input: JournaledStepRequest): Promise<UiEnvelope> {
  const inputHash = computeUiOpInputHash({ action: input.action, payload: input.payload });
  const opOptions = {
    repoRoot: input.root,
    stateDir: input.stateDir,
    scope: input.scope.scope,
    runId: input.run.runId,
    opId: input.opId,
  };
  const existing = await loadUiOpRecord(opOptions);
  if (existing) {
    if (existing.action !== input.action || existing.inputHash !== inputHash) {
      throw prefixedError(`Op ${input.opId} was already used with different input`, 'OP_INPUT_MISMATCH', 2, {
        opId: input.opId,
        existingAction: existing.action,
        existingInputHash: existing.inputHash,
      });
    }
    if (existing.status === 'completed') {
      return validatedReplayEnvelope(existing, input.run, input.scope.scope);
    }
    return reconcilePendingStep(input, existing, inputHash);
  }

  if (input.rev !== undefined && input.rev !== input.run.rev) {
    throw prefixedError(
      `Stale rev for ${input.run.runId}: expected ${input.rev}, actual ${input.run.rev}`,
      'STALE_REV',
      2,
      { runId: input.run.runId, expectedRev: input.rev, actualRev: input.run.rev },
    );
  }

  const begun = await beginUiOp({
    ...opOptions,
    action: input.action,
    inputHash,
    expectedRev: input.run.rev,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  if (begun.kind === 'replay') {
    return validatedReplayEnvelope(begun.record, input.run, input.scope.scope);
  }
  if (begun.kind === 'pending') {
    return reconcilePendingStep(input, begun.record, inputHash);
  }
  return applyAndComplete(input, inputHash);
}

async function reconcilePendingStep(
  input: JournaledStepRequest,
  record: UiOpRecord,
  inputHash: string,
): Promise<UiEnvelope> {
  if (input.run.rev === record.revBefore) {
    const envelope = await applyAndComplete(input, inputHash);
    return { ...envelope, reasonCode: 'IDEMPOTENT_REPLAY' };
  }
  if (input.run.rev === record.revBefore + 1) {
    // Crash after state save, before the op journal was marked completed: finish the journal
    // with a synthesized envelope; do not repeat the side effect.
    const envelope = recoveredEnvelope({
      run: input.run,
      scopeId: input.scope.scope,
      opId: record.opId,
    });
    await completeUiOp({
      repoRoot: input.root,
      stateDir: input.stateDir,
      scope: input.scope.scope,
      runId: input.run.runId,
      opId: record.opId,
      inputHash,
      result: envelope,
      revAfter: input.run.rev,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    return envelope;
  }
  throw prefixedError(
    `Pending op ${record.opId} cannot be reconciled with run rev ${input.run.rev}`,
    'OP_RECONCILIATION_REQUIRED',
    2,
    { opId: record.opId, revBefore: record.revBefore, actualRev: input.run.rev, specPath: runSpecPath(input.run) },
  );
}
