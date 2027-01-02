import path from 'node:path';
import { atomicWriteJson, readFileIfExists, removeFileIfExists, resolveSafeDirPath } from './store-atomic.js';
import { uiOpFilePath, uiScopeDir, type WorktreeScope } from './scope.js';
import { loadUiRunState, saveUiRunState } from './store.js';
import type { UiRunState } from './store.js';
import type { BindingInput, TargetBranch } from './branch-ops.js';

export function boundState(run: UiRunState, target: TargetBranch, opId: string): UiRunState {
  const now = new Date().toISOString();
  return {
    ...run,
    branch: target.branchRef.replace(/^refs\/heads\//, ''),
    branchBinding: {
      branchRef: target.branchRef,
      sourceRef: target.sourceRef,
      targetRef: target.branchRef,
      startHead: target.startHead,
      opId,
      boundAt: now,
      consumed: true,
      consumedAt: now,
      ...(run.approvalRef !== undefined ? { approvalRef: run.approvalRef } : {}),
    },
  };
}

export async function migrateRunToScope(
  input: BindingInput,
  newScope: WorktreeScope,
  target: TargetBranch,
  run: UiRunState = input.run,
): Promise<void> {
  const { root, stateDir } = input;
  const oldScopeId = input.opScopeId;
  const newScopeId = newScope.scope;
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
  // Seal the old scope run so it can never be resumed after migration.
  const oldState = await loadUiRunState({
    repoRoot: root,
    stateDir,
    scope: oldScopeId,
    runId: run.runId,
  });
  if (oldState && oldState.phase !== 'stale') {
    await saveUiRunState({
      repoRoot: root,
      stateDir,
      scope: oldScopeId,
      runId: run.runId,
      expectedRev: oldState.rev,
      now,
      state: {
        ...oldState,
        phase: 'stale',
        status: 'failed',
        invalidation: [
          ...oldState.invalidation,
          `branch migration sealed old scope ${oldScopeId} for ${target.branchRef}`,
        ],
        receiptRefs: [],
        autoSelectable: false,
        updatedAt: now,
      },
    });
  }
  // Rewrite the op journal identity into the child scope before moving it. The pending op was
  // begun in the old scope; the migrated result must be in the branch scope with matching rev.
  const oldOpPath = uiOpFilePath(root, stateDir, oldScopeId, run.runId, input.options.opId);
  const newOpPath = uiOpFilePath(root, stateDir, newScopeId, run.runId, input.options.opId);
  const opRaw = await readFileIfExists(oldOpPath, { rootDir: root, label: 'ui op record' });
  if (opRaw !== null) {
    const updatedOp = { ...JSON.parse(opRaw), scope: newScopeId };
    await atomicWriteJson(newOpPath, updatedOp, { rootDir: root, label: 'ui op record' });
    await removeFileIfExists(oldOpPath, { rootDir: root, label: 'ui op record' });
  }
}
