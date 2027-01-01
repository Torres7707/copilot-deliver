import { NodeCommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';
import { assertFreshUiRun } from './resolve.js';
import { resolveCurrentBranchRef, resolveWorktreeScope } from './scope.js';
import {
  acquireWorktreeLock,
  beginUiOp,
  commitUiOpState,
  isWorktreeLockActive,
  loadUiOpRecord,
  loadUiRunState,
  releaseWorktreeLock,
} from './store.js';
import {
  assertBindablePhase,
  bindingEnvelope,
  boundState,
  branchConflict,
  findRunAcrossScopes,
  git,
  isForeignChange,
  reconcilePending,
  replayResult,
  resolveTargetBranch,
  type BindingInput,
  type EnsureUiDeliveryBranchOptions,
  type EnsureUiDeliveryBranchResult,
} from './branch-ops.js';

export type {
  EnsureUiDeliveryBranchOptions,
  EnsureUiDeliveryBranchResult,
} from './branch-ops.js';

async function runLocked(input: BindingInput): Promise<EnsureUiDeliveryBranchResult> {
  const { root, stateDir, scope, run, options, runner } = input;
  const currentRef = await resolveCurrentBranchRef(root, runner);
  const existingBinding = run.branchBinding;
  if (existingBinding) {
    if (existingBinding.branchRef !== currentRef) {
      throw new UiProtocolError('Current branch does not match recorded branch binding', {
        reasonCode: 'BRANCH_MISMATCH',
        exitCode: 2,
        details: { recorded: existingBinding.branchRef, current: currentRef },
      });
    }
    return {
      state: run,
      branchRef: existingBinding.branchRef,
      sourceRef: existingBinding.sourceRef ?? existingBinding.branchRef,
      startHead: existingBinding.startHead ?? '',
      created: false,
      replayed: false,
    };
  }

  const target = await resolveTargetBranch(runner, root, run, scope, input.branchPrefix);
  const status = await git(runner, root, ['status', '--porcelain']);
  if (status.exitCode !== 0) {
    throw branchConflict('Unable to inspect working tree status', {
      stderr: status.stderr.trim(),
    });
  }
  const foreignChanges = status.stdout
    .split('\n')
    .filter((line) => line.trim().length > 0 && isForeignChange(line, run, target));
  if (foreignChanges.length > 0) {
    throw branchConflict('Working tree has foreign changes; refusing to create delivery branch', {
      scope: scope.scope,
      changes: foreignChanges.slice(0, 5),
    });
  }

  const op = await beginUiOp({
    repoRoot: root,
    stateDir,
    scope: scope.scope,
    runId: run.runId,
    opId: options.opId,
    action: 'prepare_tests',
    inputHash: options.inputHash,
    expectedRev: options.expectedRev,
  });
  if (op.kind !== 'started') {
    return op.kind === 'replay' ? replayResult(input, 'replay') : reconcilePending(input);
  }

  if (target.created) {
    const name = target.branchRef.replace(/^refs\/heads\//, '');
    const switched = await git(runner, root, ['checkout', '-q', '-b', name, target.startHead]);
    if (switched.exitCode !== 0) {
      throw branchConflict(`Unable to create delivery branch ${target.branchRef}`, {
        branchRef: target.branchRef,
        stderr: switched.stderr.trim(),
      });
    }
  }
  const committed = await commitUiOpState({
    repoRoot: root,
    stateDir,
    scope: scope.scope,
    runId: run.runId,
    opId: options.opId,
    inputHash: options.inputHash,
    expectedRev: options.expectedRev,
    result: bindingEnvelope(run, scope, target, options.opId),
    nextState: boundState(run, target, options.opId),
  });
  return {
    state: committed.state,
    branchRef: target.branchRef,
    sourceRef: target.sourceRef,
    startHead: target.startHead,
    created: target.created,
    replayed: false,
  };
}

/** One-time delivery branch creation/binding under the worktree lock, with op replay/reconciliation. */
export async function ensureUiDeliveryBranch(
  options: EnsureUiDeliveryBranchOptions,
): Promise<EnsureUiDeliveryBranchResult> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const scope = await resolveWorktreeScope({ cwd: options.cwd, commandRunner: runner });
  const root = scope.identity.worktreeRoot;
  const repoKey = { repoRoot: root, stateDir, worktreeKey: scope.worktreeKey };

  if (await isWorktreeLockActive(repoKey)) {
    throw new UiProtocolError('Worktree is locked by another writer', {
      reasonCode: 'LOCK_CONFLICT',
      exitCode: 2,
      details: { scope: scope.scope },
    });
  }
  const lock = await acquireWorktreeLock({ ...repoKey, scope: scope.scope });
  try {
    const foundDefault =
      (await loadUiRunState({
        repoRoot: root,
        stateDir,
        scope: scope.scope,
        runId: options.runId,
      }).catch(() => null)) ?? null;
    const found = foundDefault
      ? { run: foundDefault, scopeId: scope.scope }
      : await findRunAcrossScopes(root, stateDir, options.runId);
    if (!found) {
      throw new UiProtocolError(`Unknown ui run: ${options.runId}`, {
        reasonCode: 'UNKNOWN_RUN',
        exitCode: 1,
      });
    }
    const existing = found.run;
    const existingOp =
      options.opId.length > 0
        ? await loadUiOpRecord({
            repoRoot: root,
            stateDir,
            scope: found.scopeId,
            runId: options.runId,
            opId: options.opId,
          }).catch(() => null)
        : null;
    if (existingOp) {
      if (existingOp.inputHash !== options.inputHash) {
        throw new UiProtocolError(`Op ${options.opId} was already used with different input`, {
          reasonCode: 'OP_INPUT_MISMATCH',
          exitCode: 2,
          details: { opId: options.opId, existingInputHash: existingOp.inputHash },
        });
      }
      const replayInput: BindingInput = {
        runner,
        root,
        stateDir,
        scope,
        run: existing,
        options,
        branchPrefix: 'deliver/',
      };
      return existingOp.status === 'completed'
        ? replayResult(replayInput, 'replay')
        : reconcilePending(replayInput);
    }
    const run = existing;
    const approval = await assertFreshUiRun({
      cwd: root,
      stateDir,
      run,
      scope,
      commandRunner: runner,
      resolveApproval: options.resolveApproval,
      now: options.now,
    });
    if (run.phase === 'stale') {
      throw new UiProtocolError('Stale run cannot bind a delivery branch', {
        reasonCode: 'INVALID_TRANSITION',
        exitCode: 2,
        details: { runId: run.runId, phase: run.phase },
      });
    }
    assertBindablePhase(run);
    return await runLocked({
      runner,
      root,
      stateDir,
      scope,
      run,
      options,
      branchPrefix: approval.config.runner.branchPrefix,
    });
  } finally {
    await releaseWorktreeLock({ ...repoKey, instance: lock.record.instance }).catch(
      () => undefined,
    );
  }
}
