import { createHash } from 'node:crypto';
import { runUiPreflight } from '../doctor/ui.js';
import { NodeCommandRunner } from '../core/exec.js';
import { UiProtocolError, type UiStepAction } from './protocol.js';
import { resolveWorktreeScope } from './scope.js';
import { listRunsAcrossGenerations, scopeForGeneration } from './resolve-generations.js';
import {
  buildUiCandidateChoices,
  filterUiCandidateSet,
  isActiveUiRun,
  isUiRequireTrustedApproval,
  uiResultKindForCandidate,
  uiResultKindForOrigin,
  uiTrustForCandidate,
  uiTrustForOrigin,
  assertUiApprovalCandidate,
  type UiCandidateSelection,
} from './resolve-trust.js';
import type {
  UiApprovalCandidate,
  UiApprovalResolver,
  UiCandidateResolution,
  UiPreflightRunner,
  UiResolutionCommonOptions,
} from './resolve-types.js';
import type { UiRunState } from './store.js';

export type * from './resolve-types.js';
export * from './resolve-trust.js';
export * from './resolve-invalidation.js';
export * from './resolve-persist.js';
export * from './resolve-generations.js';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function uiNextActionForPhase(phase: string): UiStepAction | null {
  switch (phase) {
    case 'approved':
    case 'stage0':
      return 'stage0_verdict';
    case 'awaiting_clarification':
      return 'answer_clarification';
    case 'stage1':
      return 'prepare_tests';
    case 'stage2':
      return 'implement_slice';
    case 'repair':
      return 'request_repair';
    case 'pending_commit':
      return 'commit';
    case 'stage3':
      return 'finalize';
    case 'pending_verifier':
      return 'prepare_handoff';
    case 'draft':
    case 'awaiting_approval':
    case 'reviewing':
    case 'reviewed_unverified':
    case 'succeeded':
    case 'blocked':
    case 'stale':
      return null;
    default:
      return 'recheck';
  }
}

export function runSpecPath(run: UiRunState): string | undefined {
  if (typeof run.specDigest === 'object' && run.specDigest !== null) {
    const pathValue = run.specDigest.path;
    if (typeof pathValue === 'string' && pathValue.length > 0) {
      return pathValue;
    }
  }
  return run.specPath;
}

export function runSpecSha(run: UiRunState): string | undefined {
  if (typeof run.specDigest === 'object' && run.specDigest !== null) {
    return run.specDigest.sha256;
  }
  return typeof run.specDigest === 'string' ? run.specDigest : undefined;
}

function defaultPreflight(): UiPreflightRunner {
  return async (options) => runUiPreflight({ cwd: options.cwd });
}

export interface ResolveUiCandidatesOptions extends UiResolutionCommonOptions {
  specPath?: string;
  resolveApproval: UiApprovalResolver;
}

function assertCandidateAllowed(
  candidate: UiApprovalCandidate,
  approval: { config: unknown },
): void {
  assertUiApprovalCandidate(candidate);
  if (candidate.origin === 'legacy_explicit' && isUiRequireTrustedApproval(approval.config)) {
    throw new UiProtocolError(
      'ui.requireTrustedApproval forbids legacy_unverified explicit delivery',
      {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { specPath: candidate.specPath, requireTrustedApproval: true },
      },
    );
  }
}

export function selectUiApprovalCandidate(
  candidates: readonly UiApprovalCandidate[],
  specPath?: string,
): UiCandidateSelection {
  const filtered = filterUiCandidateSet(candidates, specPath);
  if (filtered.length === 0) {
    return { kind: 'no_candidate' };
  }
  if (filtered.length > 1) {
    return { kind: 'multiple_candidates', candidates: filtered };
  }
  const candidate = filtered[0];
  if (!candidate) {
    throw new Error('unreachable');
  }
  assertUiApprovalCandidate(candidate);
  return { kind: 'selected', candidate };
}

/** Read-only candidate resolution: preflight, active run lookup, then approval selection. */
export async function resolveUiCandidates(
  options: ResolveUiCandidatesOptions,
): Promise<UiCandidateResolution> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  // Blocker 2: When projectRoot is omitted, derive it from cwd when cwd is a subdirectory of worktreeRoot
  const scope = await resolveWorktreeScope({
    cwd: options.cwd,
    projectRoot: options.projectRoot,
    commandRunner: runner,
  });
  const root = scope.identity.worktreeRoot;
  const projectRoot = scope.identity.projectRoot;

  const preflight = options.preflight ?? defaultPreflight();
  const report = await preflight({ cwd: projectRoot });
  if (!report.ok || !report.ready || report.staticReadiness.blockers.length > 0) {
    throw new UiProtocolError(
      `UI preflight blocked by: ${report.staticReadiness.blockers.join(', ') || 'unknown blocker'}`,
      {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { blockers: report.staticReadiness.blockers },
      },
    );
  }

  const generations = await listRunsAcrossGenerations({
    repoRoot: root,
    stateDir,
    worktreeKey: scope.worktreeKey,
    branchRef: scope.branchRef,
  });
  const activeRuns = generations.flatMap((entry) =>
    entry.runs
      .filter((run) => isActiveUiRun(run))
      .map((run) => ({ run, generation: entry.generation })),
  );
  if (activeRuns.length > 0) {
    if (activeRuns.length > 1) {
      throw new UiProtocolError('Multiple active unfinished runs in this scope', {
        reasonCode: 'ACTIVE_RUN',
        exitCode: 2,
        details: { runIds: activeRuns.map((entry) => entry.run.runId) },
      });
    }
    const active = activeRuns[0];
    if (!active) {
      throw new Error('unreachable');
    }
    const run = active.run;
    const activeScope = scopeForGeneration(scope, active.generation);
    const activeSpecPath = runSpecPath(run);
    if (
      options.specPath !== undefined &&
      activeSpecPath !== undefined &&
      activeSpecPath !== options.specPath
    ) {
      throw new UiProtocolError('An active unfinished run already owns another spec in scope', {
        reasonCode: 'ACTIVE_RUN',
        exitCode: 2,
        details: { activeRunId: run.runId, activeSpecPath, requestedSpecPath: options.specPath },
      });
    }
    // The policy is deliberately not resolved here: the writer lock re-resolves it so a
    // §5.2 State B refusal persists `stale` before exiting 2 instead of leaving the run
    // resumable. See `refreshExistingRun` in ui/next.ts.
    return {
      kind: 'active_run',
      run,
      approval: null,
      scope: activeScope,
      trust: uiTrustForOrigin(run.origin),
      resultKind: uiResultKindForOrigin(run.origin),
    };
  }

  const approval = await options.resolveApproval({
    cwd: projectRoot,
    worktreeKey: scope.worktreeKey,
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
  });

  const filtered = filterUiCandidateSet(approval.candidates, options.specPath);
  if (filtered.length === 0) {
    return { kind: 'no_candidate', approval, scope };
  }
  if (filtered.length > 1) {
    return {
      kind: 'multiple_candidates',
      candidates: filtered,
      choices: buildUiCandidateChoices(filtered),
      approval,
      scope,
    };
  }
  const candidate = filtered[0];
  if (!candidate) {
    throw new Error('unreachable');
  }
  assertCandidateAllowed(candidate, approval);
  return {
    kind: 'selected',
    candidate,
    approval,
    scope,
    trust: uiTrustForCandidate(candidate),
    resultKind: uiResultKindForCandidate(candidate),
  };
}
