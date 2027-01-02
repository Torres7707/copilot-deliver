import type { DeliverConfig } from '../core/config.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { UiChoice, UiProtocolError, UiResultKind, UiTrust } from './protocol.js';
import type { WorktreeScope } from './scope.js';
import type { UiRunState } from './store.js';

/** Fixed T05 `src/ui/approval.ts` approval-ref shape, consumed by T06 through DI. */
export interface UiApprovalCandidate {
  specPath: string;
  specDigest: string;
  approvalRef?: string;
  origin: 'ui_trusted' | 'legacy_explicit';
}

export interface UiApprovalResolution {
  baseSha: string;
  policyDigest: string;
  config: DeliverConfig;
  candidates: UiApprovalCandidate[];
}

export interface ResolveUiApprovalOptions {
  cwd: string;
  worktreeKey: string;
  specPath?: string;
}

export type UiApprovalResolver = (
  options: ResolveUiApprovalOptions,
) => Promise<UiApprovalResolution>;

/** Structural subset of T03 `runUiPreflight` report, injectable for tests. */
export interface UiPreflightSummary {
  ok: boolean;
  ready: boolean;
  staticReadiness: { blockers: string[] };
  userMessage?: string;
}

export type UiPreflightRunner = (options: { cwd: string }) => Promise<UiPreflightSummary>;

export interface UiResolutionCommonOptions {
  cwd: string;
  projectRoot?: string;
  stateDir?: string;
  commandRunner?: CommandRunner;
  git?: GitClient;
  preflight?: UiPreflightRunner;
  now?: string;
}

export interface UiCheckedContext {
  repoRoot: string;
  stateDir: string;
  scope: WorktreeScope;
  trust: UiTrust;
  resultKind: UiResultKind;
}

export type UiCandidateResolution =
  | {
      kind: 'active_run';
      run: UiRunState;
      approval: UiApprovalResolution | null;
      scope: WorktreeScope;
      trust: UiTrust;
      resultKind: UiResultKind;
    }
  | {
      kind: 'selected';
      candidate: UiApprovalCandidate;
      approval: UiApprovalResolution;
      scope: WorktreeScope;
      trust: UiTrust;
      resultKind: UiResultKind;
    }
  | {
      kind: 'multiple_candidates';
      candidates: UiApprovalCandidate[];
      choices: UiChoice[];
      approval: UiApprovalResolution;
      scope: WorktreeScope;
    }
  | {
      kind: 'no_candidate';
      approval: UiApprovalResolution;
      scope: WorktreeScope;
    };

export type UiInvalidationCheck =
  | { fresh: true; approval: UiApprovalResolution }
  | {
      fresh: false;
      reasons: string[];
      approval?: UiApprovalResolution;
      /** Original policy refusal that made the run unfreshable, kept for refusal details. */
      cause?: UiProtocolError;
    };
