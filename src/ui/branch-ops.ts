import path from 'node:path';
import { type CommandRunner } from '../core/exec.js';
import {
  UiProtocolError,
  buildUiEnvelope,
  type UiEnvelope,
  type UiTrust,
} from './protocol.js';
import { runSpecPath, uiTrustForOrigin } from './resolve.js';
import {
  assertBranchRef,
  resolveCurrentBranchRef,
  resolveWorktreeScope,
  type WorktreeScope,
} from './scope.js';
import {
  commitUiOpState,
  completeUiOp,
  loadUiOpRecord,
  loadUiRunState,
  reconcileUiOp,
} from './store.js';
import type { UiRunState } from './store.js';
import type { UiApprovalResolver, UiResolutionCommonOptions } from './resolve-types.js';
import { BASELINE_BRANCHES } from './branch-scope.js';
import { boundState, migrateRunToScope } from './branch-migrate.js';

export { BASELINE_BRANCHES } from './branch-scope.js';
const SHA40 = /^[0-9a-f]{40}$/;

export interface BindingInput {
  runner: CommandRunner;
  root: string;
  stateDir: string;
  scope: WorktreeScope;
  opScopeId: string;
  foundBranchRef: string;
  run: UiRunState;
  options: EnsureUiDeliveryBranchOptions;
  branchPrefix: string;
}

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface TargetBranch {
  branchRef: string;
  sourceRef: string;
  startHead: string;
  created: boolean;
}

export async function git(runner: CommandRunner, cwd: string, args: string[]): Promise<GitResult> {
  return runner.run('git', args, { cwd });
}

export async function revParse(
  runner: CommandRunner,
  cwd: string,
  ref: string,
): Promise<string | null> {
  const result = await git(runner, cwd, ['rev-parse', '--verify', '--quiet', ref]);
  if (result.exitCode !== 0) {
    return null;
  }
  const sha = result.stdout.trim();
  return SHA40.test(sha) ? sha : null;
}

export function branchConflict(message: string, details: Record<string, unknown>): UiProtocolError {
  return new UiProtocolError(message, {
    reasonCode: 'BRANCH_CONFLICT',
    exitCode: 2,
    details,
  });
}

export function deliveryBranchRef(slug: string, prefix: string): string {
  const safeSlug = slug.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (safeSlug.length === 0 || safeSlug.includes('..')) {
    throw new UiProtocolError(`Unsafe delivery slug: "${slug}"`, {
      reasonCode: 'INVALID_BRANCH_REF',
      exitCode: 2,
      details: { slug },
    });
  }
  return assertBranchRef(`refs/heads/${prefix}${safeSlug}`);
}

export interface EnsureUiDeliveryBranchOptions extends UiResolutionCommonOptions {
  runId: string;
  expectedRev: number;
  opId: string;
  inputHash: string;
  projectRoot?: string;
  resolveApproval: UiApprovalResolver;
}

export interface EnsureUiDeliveryBranchResult {
  state: UiRunState;
  scope: string;
  envelope: UiEnvelope;
  branchRef: string;
  sourceRef: string;
  startHead: string;
  created: boolean;
  replayed: boolean;
}

export function assertBindablePhase(run: UiRunState): void {
  if (run.phase === 'stage0' || run.phase === 'approved' || run.phase === 'awaiting_clarification') {
    throw new UiProtocolError('Delivery branch is created only after Stage 0 clear', {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { runId: run.runId, phase: run.phase },
    });
  }
  if (run.status === 'succeeded' || run.phase === 'succeeded' || run.phase === 'stale') {
    throw new UiProtocolError('Run cannot bind a delivery branch in its current phase', {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { runId: run.runId, phase: run.phase },
    });
  }
}

function bindingTrust(run: UiRunState): UiTrust {
  return uiTrustForOrigin(run.origin);
}

export async function resolveTargetBranch(
  runner: CommandRunner,
  root: string,
  run: UiRunState,
  scope: WorktreeScope,
  branchPrefix: string,
): Promise<TargetBranch> {
  const head = await revParse(runner, root, 'HEAD');
  if (!head) {
    throw new UiProtocolError('Unable to resolve HEAD', {
      reasonCode: 'DETACHED_HEAD',
      exitCode: 2,
    });
  }
  const currentRef = await resolveCurrentBranchRef(root, runner);
  const currentName = currentRef.replace(/^refs\/heads\//, '');
  if (!BASELINE_BRANCHES.has(currentName) || run.origin === 'legacy_explicit') {
    return { branchRef: currentRef, sourceRef: currentRef, startHead: head, created: false };
  }
  const slug =
    run.slug ||
    path
      .basename(runSpecPath(run) ?? run.runId)
      .replace(/\.md$/i, '');
  const branchRef = deliveryBranchRef(slug, branchPrefix);
  const existing = await revParse(runner, root, branchRef);
  if (existing !== null) {
    throw branchConflict(`Delivery branch already exists: ${branchRef}`, {
      branchRef,
      existing,
      scope: scope.scope,
    });
  }
  return { branchRef, sourceRef: currentRef, startHead: head, created: true };
}

export function bindingEnvelope(
  run: UiRunState,
  scope: WorktreeScope,
  rev: number,
  target: TargetBranch,
  opId: string,
): UiEnvelope {
  return buildUiEnvelope({
    runId: run.runId,
    rev,
    scope: scope.scope,
    phase: run.phase,
    nextAction: null,
    opId,
    reasonCode: 'OK',
    facts: {
      branchRef: target.branchRef,
      sourceRef: target.sourceRef,
      startHead: target.startHead,
      created: target.created,
    },
    trust: bindingTrust(run),
    result: { kind: 'in_progress', success: false },
    userMessage: target.created
      ? 'Created delivery branch and bound it once to this run.'
      : 'Continuing on the current branch and bound it once to this run.',
  });
}

export function expectedDeliveryBranchRef(
  run: UiRunState,
  branchPrefix: string,
): string | null {
  if (run.origin === 'legacy_explicit') {
    return null;
  }
  const slug =
    run.slug ||
    path
      .basename(runSpecPath(run) ?? run.runId)
      .replace(/\.md$/i, '');
  try {
    return deliveryBranchRef(slug, branchPrefix);
  } catch {
    return null;
  }
}

async function loadOpRecord(
  input: BindingInput,
  opId: string,
) {
  return loadUiOpRecord({
    repoRoot: input.root,
    stateDir: input.stateDir,
    scope: input.opScopeId,
    runId: input.run.runId,
    opId,
  }).catch(() => null);
}

export async function replayResult(
  input: BindingInput,
  kind: 'replay' | 'recovered',
  opId: string,
  rev: number,
): Promise<EnsureUiDeliveryBranchResult> {
  const observedState =
    (await loadUiRunState({
      repoRoot: input.root,
      stateDir: input.stateDir,
      scope: input.opScopeId,
      runId: input.run.runId,
    }).catch(() => null)) ??
    (await loadUiRunState({
      repoRoot: input.root,
      stateDir: input.stateDir,
      scope: input.scope.scope,
      runId: input.run.runId,
    }).catch(() => null));
  const binding = observedState?.branchBinding;
  if (!observedState || !binding) {
    throw new UiProtocolError('Replayed branch op has no recorded binding', {
      reasonCode: 'INVALID_STATE',
      exitCode: 1,
    });
  }
  const target: TargetBranch = {
    branchRef: binding.branchRef,
    sourceRef: binding.sourceRef ?? binding.branchRef,
    startHead: binding.startHead ?? '',
    created: kind === 'recovered',
  };
  const envelope = bindingEnvelope(
    observedState,
    { ...input.scope, scope: input.opScopeId },
    rev,
    target,
    opId,
  );
  return {
    state: observedState,
    scope: input.opScopeId,
    envelope,
    branchRef: binding.branchRef,
    sourceRef: target.sourceRef,
    startHead: target.startHead,
    created: kind === 'recovered',
    replayed: true,
  };
}

export async function reconcilePending(
  input: BindingInput,
): Promise<EnsureUiDeliveryBranchResult | null> {
  const { root, stateDir, options } = input;
  const currentRef = await resolveCurrentBranchRef(root, input.runner);
  const currentHead = await revParse(input.runner, root, 'HEAD');
  const existing =
    (await loadUiRunState({
      repoRoot: root,
      stateDir,
      scope: input.opScopeId,
      runId: input.run.runId,
    }).catch(() => null)) ??
    (await loadUiRunState({
      repoRoot: root,
      stateDir,
      scope: input.scope.scope,
      runId: input.run.runId,
    }).catch(() => null));
  if (!existing) {
    throw new UiProtocolError(`Unknown ui run: ${input.run.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
    });
  }
  const opRecord = await loadOpRecord(input, options.opId);
  if (!opRecord) {
    throw new UiProtocolError(`Unknown ui op: ${options.opId}`, {
      reasonCode: 'UNKNOWN_OP',
      exitCode: 1,
    });
  }
  const expectedRev = opRecord.revBefore + 1;
  const currentName = currentRef.replace(/^refs\/heads\//, '');
  const expectedTargetRef = expectedDeliveryBranchRef(existing, input.branchPrefix);
  const binding = existing.branchBinding;

  // Distinguish pre-checkout (pending op removed, approval untouched) from post-checkout
  // (complete the pending op and bind once) using observable Git and scope state.
  let applied: 'not_applied' | 'post_checkout' | 'in_place' | 'unknown' = 'unknown';
  if (binding) {
    applied = binding.branchRef === currentRef && currentHead !== null ? 'in_place' : 'unknown';
  } else if (currentHead !== null && expectedTargetRef !== null && currentRef === expectedTargetRef) {
    applied = 'post_checkout';
  } else if (currentRef === input.foundBranchRef) {
    if (existing.origin === 'legacy_explicit' || !BASELINE_BRANCHES.has(currentName)) {
      applied = 'in_place';
    } else if (
      expectedTargetRef === null ||
      (await revParse(input.runner, root, expectedTargetRef)) === null
    ) {
      applied = 'not_applied';
    }
  }
  if (applied === 'not_applied') {
    await reconcileUiOp({
      repoRoot: root,
      stateDir,
      scope: input.opScopeId,
      runId: input.run.runId,
      opId: options.opId,
      inputHash: options.inputHash,
      reconcile: async () => ({ outcome: 'not_applied' }),
    });
    return null;
  }
  if (applied === 'unknown') {
    throw new UiProtocolError(`Pending op ${options.opId} requires manual reconciliation`, {
      reasonCode: 'OP_RECONCILIATION_REQUIRED',
      exitCode: 1,
      details: {
        opId: options.opId,
        runId: input.run.runId,
        currentBranchRef: currentRef,
        currentHead,
      },
    });
  }
  const target: TargetBranch = binding
    ? {
        branchRef: binding.branchRef,
        sourceRef: binding.sourceRef ?? binding.branchRef,
        startHead: binding.startHead ?? currentHead ?? '',
        created: false,
      }
    : {
        branchRef: currentRef,
        sourceRef: applied === 'post_checkout' ? input.foundBranchRef : currentRef,
        startHead: currentHead ?? '',
        created: applied === 'post_checkout',
      };
  const appliedScope = { ...input.scope, scope: input.opScopeId };
  if (existing.rev === expectedRev && binding) {
    const envelope = bindingEnvelope(existing, appliedScope, expectedRev, target, options.opId);
    await completeUiOp({
      repoRoot: root,
      stateDir,
      scope: input.opScopeId,
      runId: existing.runId,
      opId: options.opId,
      inputHash: options.inputHash,
      result: envelope,
      revAfter: existing.rev,
    });
    return replayResult(input, 'recovered', options.opId, expectedRev);
  }
  if (existing.rev !== opRecord.revBefore) {
    throw new UiProtocolError(
      `Op ${options.opId} revBefore ${opRecord.revBefore} does not match run rev ${existing.rev}`,
      {
        reasonCode: 'STALE_REV',
        exitCode: 2,
        details: {
          opId: options.opId,
          revBefore: opRecord.revBefore,
          actualRev: existing.rev,
        },
      },
    );
  }
  if (applied === 'post_checkout') {
    const newScope = await resolveWorktreeScope({
      cwd: root,
      projectRoot: input.scope.identity.projectRoot,
      commandRunner: input.runner,
    });
    await migrateRunToScope(input, newScope, target, existing);
    const committed = await commitUiOpState({
      repoRoot: root,
      stateDir,
      scope: newScope.scope,
      runId: existing.runId,
      opId: options.opId,
      inputHash: options.inputHash,
      expectedRev: opRecord.revBefore,
      result: bindingEnvelope(existing, newScope, expectedRev, target, options.opId),
      nextState: boundState(existing, target, options.opId),
    });
    return replayResult(
      { ...input, opScopeId: newScope.scope },
      'recovered',
      options.opId,
      committed.state.rev,
    );
  }
  const nextState = binding ? existing : boundState(existing, target, options.opId);
  await commitUiOpState({
    repoRoot: root,
    stateDir,
    scope: input.opScopeId,
    runId: existing.runId,
    opId: options.opId,
    inputHash: options.inputHash,
    expectedRev: opRecord.revBefore,
    result: bindingEnvelope(existing, appliedScope, expectedRev, target, options.opId),
    nextState,
  });
  return replayResult(input, 'recovered', options.opId, expectedRev);
}

export function isForeignChange(line: string, run: UiRunState, target: TargetBranch): boolean {
  const rawPath = line.slice(3).trim();
  const relatives = rawPath.split(' -> ');
  const ownedPaths = new Set<string>();
  const specPath = runSpecPath(run);
  if (specPath) {
    ownedPaths.add(specPath);
    const docsDir = path.posix.dirname(specPath);
    if (docsDir !== '.' && docsDir !== '') {
      ownedPaths.add(`${docsDir}/`);
      ownedPaths.add(docsDir);
    }
  }
  void target;
  return relatives.some((entry) => {
    const cleaned = entry.replace(/^"|"$/g, '');
    if (ownedPaths.has(cleaned)) {
      return false;
    }
    return ![...ownedPaths].some((owned) =>
      owned.endsWith('/') ? cleaned.startsWith(owned) : cleaned === owned,
    );
  });
}
