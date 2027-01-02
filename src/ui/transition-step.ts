import { NodeCommandRunner } from '../core/exec.js';
import {
  UiProtocolError,
  assertNoForbiddenUiFields,
  assertUiStepAction,
  type UiStepAction,
} from './protocol.js';
import { assertFreshUiRun } from './resolve-persist.js';
import {
  acquireWorktreeLock,
  computeUiOpInputHash,
  isWorktreeLockActive,
  releaseWorktreeLock,
} from './store.js';
import { ensureUiDeliveryBranch } from './branch.js';
import { executeStepAction } from './transition-actions.js';
import { assertPrepareTestsPreLockEligible } from './transition-guards.js';
import { runJournaledStep } from './transition-journal.js';
import { locateUiRun, resolveUiScopeForCwd } from './transition-run.js';
import { resolverOf } from './transition-resolve.js';
import type { RunUiCommandOptions, UiResolveApprovalInput } from './transition-types.js';
import type { UiEnvelope } from './protocol.js';

function parseStepPayload(raw: string | undefined): unknown {
  if (raw === undefined) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new UiProtocolError(
      `Invalid --input payload: ${error instanceof Error ? error.message : String(error)}`,
      { reasonCode: 'PARSE_ERROR', exitCode: 1 },
    );
  }
  return parsed;
}

function assertStepPayloadAllowed(payload: unknown): void {
  assertNoForbiddenUiFields(payload);
  // Verifier verdict fields are never accepted by `ui step` (receipt/opinion/overall/verdict).
  const hits: string[] = [];
  const forbidden = new Set(
    ['receipt', 'reviewOpinion', 'overall', 'independentPass', 'reviewedUnverified', 'reviewVerdict'].map(
      (key) => key.toLowerCase(),
    ),
  );
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (forbidden.has(key.toLowerCase())) hits.push(key);
      walk(nested);
    }
  };
  walk(payload);
  if (hits.length > 0) {
    throw new UiProtocolError(
      `Verifier verdict field(s) forbidden in ui step payload: ${hits.join(', ')}`,
      { reasonCode: 'POLICY_FORBIDDEN_FIELD', exitCode: 2, details: { fields: hits } },
    );
  }
}

function staleRevError(runId: string, expectedRev: number, actualRev: number): UiProtocolError {
  return new UiProtocolError(`Stale rev for ${runId}: expected ${expectedRev}, actual ${actualRev}`, {
    reasonCode: 'STALE_REV',
    exitCode: 2,
    details: { runId, expectedRev, actualRev },
  });
}

export async function runUiStepCommand(
  options: RunUiCommandOptions,
  providedResolver?: UiResolveApprovalInput,
): Promise<UiEnvelope> {
  const action = assertUiStepAction(options.action);
  if (typeof options.run !== 'string' || options.run.length === 0) {
    throw new UiProtocolError('ui step requires --run', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  if (typeof options.op !== 'string' || options.op.length === 0) {
    throw new UiProtocolError('ui step requires --op', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const payload = parseStepPayload(options.input);
  assertStepPayloadAllowed(payload);

  const runner = options.commandRunner ?? new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const resolveApproval = resolverOf(options, providedResolver);
  const scopeInput = {
    cwd: options.cwd,
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    commandRunner: runner,
  };
  const initialScope = await resolveUiScopeForCwd(scopeInput);
  const root = initialScope.identity.worktreeRoot;
  const initial = await locateUiRun(root, stateDir, options.run, initialScope, runner);
  let effectiveRev = options.rev;

  if (action === 'prepare_tests' && initial.run.branchBinding === undefined) {
    // Refuse out-of-order or malformed prepare_tests before branch binding touches git.
    assertPrepareTestsPreLockEligible(initial.run, payload);
    // T06 owns the branch-binding lock and journal; run it outside the T15 step lock to avoid
    // nested lock acquisition, then re-locate the migrated run under the step lock.
    if (options.rev !== undefined && options.rev !== initial.run.rev) {
      throw staleRevError(initial.run.runId, options.rev, initial.run.rev);
    }
    const branchOpId = `op-b-${computeUiOpInputHash({
      branchBinding: true,
      runId: initial.run.runId,
      opId: options.op,
    }).slice(0, 32)}`;
    const branchInputHash = computeUiOpInputHash({
      action: 'prepare_tests',
      branch: true,
      runId: initial.run.runId,
      payload,
    });
    const binding = await ensureUiDeliveryBranch({
      cwd: options.cwd,
      projectRoot: initialScope.identity.projectRoot,
      stateDir,
      runId: initial.run.runId,
      expectedRev: initial.run.rev,
      opId: branchOpId,
      inputHash: branchInputHash,
      resolveApproval,
      commandRunner: runner,
      ...(options.preflight !== undefined ? { preflight: options.preflight } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.git !== undefined ? { git: options.git } : {}),
    });
    // Branch binding has its own journaled revision step before prepare_tests itself. The
    // caller's rev addressed the pre-binding run; shift it only when this call performed the
    // binding so any concurrent writer still surfaces as STALE_REV below.
    if (
      options.rev !== undefined &&
      binding.state.rev === initial.run.rev + 1 &&
      binding.state.branchBinding?.opId === branchOpId
    ) {
      effectiveRev = options.rev + 1;
    }
  }

  const currentScope = await resolveUiScopeForCwd(scopeInput);
  const lockKey = { repoRoot: root, stateDir, worktreeKey: currentScope.worktreeKey };
  if (await isWorktreeLockActive(lockKey)) {
    throw new UiProtocolError('Worktree is locked by another writer', {
      reasonCode: 'LOCK_CONFLICT',
      exitCode: 2,
      details: { scope: currentScope.scope },
    });
  }
  const lock = await acquireWorktreeLock({ ...lockKey, scope: currentScope.scope });
  try {
    const lockedScope = await resolveUiScopeForCwd(scopeInput);
    const located = await locateUiRun(root, stateDir, options.run, lockedScope, runner);
    if (located.run.phase === 'stale') {
      throw new UiProtocolError(`Ui run ${located.run.runId} is stale and cannot advance`, {
        reasonCode: 'INVALID_TRANSITION',
        exitCode: 2,
        details: {
          runId: located.run.runId,
          phase: 'stale',
          invalidation: [...located.run.invalidation],
        },
      });
    }
    // §5.2 State B / §5.4 invalidation is re-verified under the writer lock BEFORE any stored
    // op is replayed, so a stale op result can never bypass a policy refusal.
    const approval = await assertFreshUiRun({
      cwd: located.scope.identity.projectRoot,
      stateDir,
      run: located.run,
      scope: located.scope,
      commandRunner: runner,
      resolveApproval,
      ...(options.preflight !== undefined ? { preflight: options.preflight } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.git !== undefined ? { git: options.git } : {}),
    });
    return await runJournaledStep({
      root,
      stateDir,
      scope: located.scope,
      run: located.run,
      opId: options.op,
      action: action as UiStepAction,
      payload,
      ...(effectiveRev !== undefined ? { rev: effectiveRev } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      approval,
      execute: (run, currentApproval) =>
        executeStepAction(action, payload, run, currentApproval, {
          root,
          stateDir,
          scope: located.scope,
          options,
          runner,
          ...(options.now !== undefined ? { now: options.now } : {}),
        }),
    });
  } finally {
    await releaseWorktreeLock({
      repoRoot: root,
      stateDir,
      worktreeKey: currentScope.worktreeKey,
      instance: lock.record.instance,
    }).catch(() => undefined);
  }
}
