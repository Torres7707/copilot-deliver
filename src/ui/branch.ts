import path from 'node:path';
import { atomicWriteJson, readFileIfExists, removeFileIfExists, resolveSafeDirPath } from './store-atomic.js';
import { UiProtocolError } from './protocol.js';
import { resolveCurrentBranchRef, resolveWorktreeScope, uiOpFilePath, uiScopeDir, type WorktreeScope } from './scope.js';
import { assertBranchAuthorization } from './branch-guard.js';
import { findOwnedRun, resolveBranchContext } from './branch-scope.js';
import {
  acquireWorktreeLock,
  beginUiOp,
  commitUiOpState,
  isWorktreeLockActive,
  loadUiOpRecord,
  loadUiRunState,
  releaseWorktreeLock,
  saveUiRunState,
} from './store.js';
import {
  assertBindablePhase,
  bindingEnvelope,
  boundState,
  branchConflict,
  expectedDeliveryBranchRef,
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
  const { root, stateDir, scope, opScopeId, run, options, runner } = input;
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
    const target = {
      branchRef: existingBinding.branchRef,
      sourceRef: existingBinding.sourceRef ?? existingBinding.branchRef,
      startHead: existingBinding.startHead ?? '',
      created: false,
    };
    return {
      state: run,
      scope: scope.scope,
      envelope: bindingEnvelope(run, scope, run.rev, target, existingBinding.opId ?? options.opId),
      branchRef: target.branchRef,
      sourceRef: target.sourceRef,
      startHead: target.startHead,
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
    scope: opScopeId,
    runId: run.runId,
    opId: options.opId,
    action: 'prepare_tests',
    inputHash: options.inputHash,
    expectedRev: options.expectedRev,
  });
  if (op.kind !== 'started') {
    if (op.kind === 'replay') {
      return replayResult(input, 'replay', options.opId, op.record.revBefore + 1);
    }
    throw new UiProtocolError(`Pending op ${options.opId} requires reconciliation`, {
      reasonCode: 'OP_RECONCILIATION_REQUIRED',
      exitCode: 1,
    });
  }

  let effectiveOpScope = opScopeId;
  if (target.created) {
    const name = target.branchRef.replace(/^refs\/heads\//, '');
    const switched = await git(runner, root, ['checkout', '-q', '-b', name, target.startHead]);
    if (switched.exitCode !== 0) {
      throw branchConflict(`Unable to create delivery branch ${target.branchRef}`, {
        branchRef: target.branchRef,
        stderr: switched.stderr.trim(),
      });
    }
    const newScope = await resolveWorktreeScope({
      cwd: root,
      projectRoot: input.scope.identity.projectRoot,
      commandRunner: runner,
    });
    effectiveOpScope = newScope.scope;
    if (newScope.scope !== opScopeId) {
      await migrateRunToScope(input, newScope.scope, newScope, target);
    }
  }
  const commitScope = effectiveOpScope === opScopeId ? opScopeId : effectiveOpScope;
  const committed = await commitUiOpState({
    repoRoot: root,
    stateDir,
    scope: commitScope,
    runId: run.runId,
    opId: options.opId,
    inputHash: options.inputHash,
    expectedRev: options.expectedRev,
    result: bindingEnvelope(
      run,
      { ...scope, scope: commitScope },
      options.expectedRev + 1,
      target,
      options.opId,
    ),
    nextState: boundState(run, target, options.opId),
  });
  return {
    state: committed.state,
    scope: commitScope,
    envelope: bindingEnvelope(committed.state, scope, committed.state.rev, target, options.opId),
    branchRef: target.branchRef,
    sourceRef: target.sourceRef,
    startHead: target.startHead,
    created: target.created,
    replayed: false,
  };
}

async function migrateRunToScope(
  input: BindingInput,
  newScopeId: string,
  newScope: { scope: string; worktreeKey: string; branchRef: string; generation: number; identity: WorktreeScope['identity'] },
  target: { branchRef: string; sourceRef: string; startHead: string; created: boolean },
): Promise<void> {
  const { root, stateDir, scope, run } = input;
  const newScopeDir = uiScopeDir(root, stateDir, newScopeId);
  await resolveSafeDirPath(root, newScopeDir, { create: true, label: 'ui scope directory' });
  const newRunPath = path.join(newScopeDir, `${run.runId}.json`);
  const now = new Date().toISOString();
  const migratedState = {
    ...boundState(run, target, input.options.opId),
    protocolVersion: 'ui-v1',
    rev: run.rev,
    updatedAt: now,
  };
  await atomicWriteJson(newRunPath, migratedState, { rootDir: root, label: 'ui run record' });
  // seal the old scope run
  const oldState = await loadUiRunState({
    repoRoot: root,
    stateDir,
    scope: scope.scope,
    runId: run.runId,
  });
  if (oldState && oldState.phase !== 'stale') {
    await saveUiRunState({
      repoRoot: root,
      stateDir,
      scope: scope.scope,
      runId: run.runId,
      expectedRev: oldState.rev,
      now,
      state: {
        ...oldState,
        phase: 'stale',
        status: 'failed',
        invalidation: [
          ...oldState.invalidation,
          `branch migration sealed old scope ${scope.scope} for ${target.branchRef}`,
        ],
        receiptRefs: [],
        autoSelectable: false,
        updatedAt: now,
      },
    });
  }
  // Rewrite the op journal identity into the child scope before moving it. The pending op was
  // begun in the old scope; the migrated result must be in the branch scope with matching rev.
  const oldOpPath = uiOpFilePath(root, stateDir, scope.scope, run.runId, input.options.opId);
  const newOpPath = uiOpFilePath(root, stateDir, newScopeId, run.runId, input.options.opId);
  const opRaw = await readFileIfExists(oldOpPath, { rootDir: root, label: 'ui op record' });
  if (opRaw !== null) {
    const updatedOp = { ...JSON.parse(opRaw), scope: newScopeId };
    await atomicWriteJson(newOpPath, updatedOp, { rootDir: root, label: 'ui op record' });
    await removeFileIfExists(oldOpPath, { rootDir: root, label: 'ui op record' });
  }
}

/** One-time delivery branch creation/binding under the worktree lock, with op replay/reconciliation. */
export async function ensureUiDeliveryBranch(
  options: EnsureUiDeliveryBranchOptions,
): Promise<EnsureUiDeliveryBranchResult> {
  const { runner, root, stateDir, scope, approvalCwd } = await resolveBranchContext(options);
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
    const found = await findOwnedRun({ runner, root, stateDir, scope, runId: options.runId });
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
    if (existingOp && existingOp.inputHash !== options.inputHash) {
      throw new UiProtocolError(`Op ${options.opId} was already used with different input`, {
        reasonCode: 'OP_INPUT_MISMATCH',
        exitCode: 2,
        details: { opId: options.opId, existingInputHash: existingOp.inputHash },
      });
    }
    const run = existing;
    // The run may live in another scope after a branch-scope migration; stale is persisted
    // where the run record actually lives.
    const runScope =
      found.scopeId === scope.scope
        ? scope
        : { ...scope, scope: found.scopeId, branchRef: found.branchRef };
    if (run.phase === 'stale') {
      throw new UiProtocolError('Stale run cannot bind a delivery branch', {
        reasonCode: 'INVALID_TRANSITION',
        exitCode: 2,
        details: { runId: run.runId, phase: run.phase },
      });
    }
    // Locked validation runs before every replay, reconcile, resume, and fresh binding path.
    const authorization = await assertBranchAuthorization({
      runner,
      root,
      stateDir,
      scope,
      approvalCwd,
      runScope,
      run,
      resolveApproval: options.resolveApproval,
      now: options.now,
    });
    const branchPrefix = authorization.approval.config.runner.branchPrefix;
    if (!run.branchBinding && found.branchRef !== scope.branchRef) {
      const expectedTarget = expectedDeliveryBranchRef(run, branchPrefix);
      if (expectedTarget === null || expectedTarget !== scope.branchRef) {
        throw new UiProtocolError('Run is not owned by the current branch scope', {
          reasonCode: 'SCOPE_MISMATCH',
          exitCode: 2,
          details: {
            runId: run.runId,
            currentScope: scope.scope,
            currentBranchRef: scope.branchRef,
            foundScope: found.scopeId,
            foundBranchRef: found.branchRef,
          },
        });
      }
    }
    const replayInput: BindingInput = {
      runner,
      root,
      stateDir,
      scope,
      opScopeId: found.scopeId,
      foundBranchRef: found.branchRef,
      run,
      options,
      branchPrefix,
    };
    if (existingOp) {
      if (
        existingOp.status === 'completed' &&
        existingOp.revBefore !== options.expectedRev - 1
      ) {
        throw new UiProtocolError(
          `Op ${options.opId} revBefore ${existingOp.revBefore} does not match expectedRev ${options.expectedRev}`,
          {
            reasonCode: 'STALE_REV',
            exitCode: 2,
            details: {
              opId: options.opId,
              revBefore: existingOp.revBefore,
              expectedRev: options.expectedRev,
            },
          },
        );
      }
      if (existingOp.status === 'completed') {
        return replayResult(replayInput, 'replay', options.opId, existingOp.revBefore + 1);
      }
      const reconciled = await reconcilePending(replayInput);
      if (reconciled) {
        return reconciled;
      }
      // Pre-checkout pending op was rolled back; fall through to create the branch afresh.
    }
    assertBindablePhase(run);
    return await runLocked(replayInput);
  } finally {
    await releaseWorktreeLock({ ...repoKey, instance: lock.record.instance }).catch(
      () => undefined,
    );
  }
}
