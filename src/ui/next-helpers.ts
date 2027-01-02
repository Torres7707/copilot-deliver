import { randomUUID } from 'node:crypto';
import { NodeCommandRunner } from '../core/exec.js';
import {
  UiProtocolError,
  buildUiEnvelope,
  type UiEnvelope,
  type UiReasonCode,
} from './protocol.js';
import { runSpecPath, runSpecSha, uiNextActionForPhase } from './resolve.js';
import type { WorktreeScope } from './scope.js';
import {
  acquireWorktreeLock,
  createUiRunState,
  isWorktreeLockActive,
  releaseWorktreeLock,
  type UiRunState,
} from './store.js';
import type { UiApprovalCandidate, UiApprovalResolution } from './resolve-types.js';

export async function withWorktreeLock<T>(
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

export function envelopeForRun(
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

export async function createRunFromCandidate(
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


