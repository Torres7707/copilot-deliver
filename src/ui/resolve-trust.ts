import type { DeliverConfig } from '../core/config.js';
import {
  UiProtocolError,
  type UiChoice,
  type UiResultKind,
  type UiTrust,
} from './protocol.js';
import type { UiRunState } from './store.js';
import type { UiApprovalCandidate } from './resolve-types.js';

export const UI_ACTIVE_PHASES = [
  'approved',
  'stage0',
  'awaiting_clarification',
  'stage1',
  'stage2',
  'repair',
  'pending_commit',
  'stage3',
  'pending_verifier',
] as const;

export function isActiveUiRun(run: UiRunState | null | undefined): boolean {
  if (!run) {
    return false;
  }
  if (!(UI_ACTIVE_PHASES as readonly string[]).includes(run.phase)) {
    return false;
  }
  return (
    run.status === 'pending' ||
    run.status === 'running' ||
    run.status === 'awaiting_clarification'
  );
}

export function shortSpecDigest(digest: string): string {
  const cleaned = digest.replace(/^[^0-9a-fA-F]*/, '');
  return (cleaned.length > 0 ? cleaned : digest).slice(0, 8);
}

export function isUiRequireTrustedApproval(config: DeliverConfig | unknown): boolean {
  if (config === null || typeof config !== 'object') {
    return false;
  }
  const ui = (config as { ui?: unknown }).ui;
  if (ui === null || typeof ui !== 'object') {
    return false;
  }
  return (ui as { requireTrustedApproval?: unknown }).requireTrustedApproval === true;
}

export function uiTrustForOrigin(origin: 'ui_trusted' | 'legacy_explicit'): UiTrust {
  if (origin === 'ui_trusted') {
    return {
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    };
  }
  return {
    approvalSource: 'none',
    provenance: 'legacy_unverified',
    writeMode: 'none',
    independentPassEnabled: false,
  };
}

export function uiTrustForCandidate(candidate: UiApprovalCandidate): UiTrust {
  return uiTrustForOrigin(candidate.origin);
}

export function uiResultKindForOrigin(
  origin: 'ui_trusted' | 'legacy_explicit',
): UiResultKind {
  return origin === 'ui_trusted' ? 'in_progress' : 'legacy_unverified';
}

export function uiResultKindForCandidate(candidate: UiApprovalCandidate): UiResultKind {
  return uiResultKindForOrigin(candidate.origin);
}

export function buildUiCandidateChoices(
  candidates: readonly UiApprovalCandidate[],
): UiChoice[] {
  return candidates.map((candidate, index) => ({
    id: `c${index + 1}`,
    label: `${candidate.specPath} (${candidate.origin}, digest ${shortSpecDigest(candidate.specDigest)})`,
  }));
}

export function assertUiApprovalCandidate(candidate: UiApprovalCandidate): void {
  if (candidate.origin === 'legacy_explicit') {
    if (candidate.approvalRef?.startsWith('trusted:') === true) {
      throw new UiProtocolError('Legacy explicit candidate cannot carry a trusted approval ref', {
        reasonCode: 'UNTRUSTED_APPROVAL',
        exitCode: 2,
        details: { specPath: candidate.specPath },
      });
    }
    return;
  }
  if (!candidate.approvalRef) {
    throw new UiProtocolError('Trusted candidate requires an approvalRef', {
      reasonCode: 'TRUST_ANCHOR_MISMATCH',
      exitCode: 2,
      details: { specPath: candidate.specPath },
    });
  }
}

export type UiCandidateSelection =
  | { kind: 'selected'; candidate: UiApprovalCandidate }
  | { kind: 'multiple_candidates'; candidates: UiApprovalCandidate[] }
  | { kind: 'no_candidate' };

export function filterUiCandidateSet(
  candidates: readonly UiApprovalCandidate[],
  specPath?: string,
): UiApprovalCandidate[] {
  if (specPath !== undefined) {
    const matches = candidates.filter((candidate) => candidate.specPath === specPath);
    if (matches.length === 0) {
      throw new UiProtocolError(`Spec is not an available approval candidate: ${specPath}`, {
        reasonCode: 'SPEC_NOT_REGISTERED',
        exitCode: 2,
        details: { specPath, candidates: candidates.map((entry) => entry.specPath) },
      });
    }
    return [...matches];
  }
  // Legacy explicit mode never auto-selects: it requires an explicit --spec target.
  return candidates.filter((candidate) => candidate.origin !== 'legacy_explicit');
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
    throw new UiProtocolError('Multiple approval candidates require an explicit choice', {
      reasonCode: 'MULTIPLE_CANDIDATES',
      exitCode: 0,
      details: { candidates: filtered.map((entry) => entry.specPath) },
    });
  }
  const candidate = filtered[0];
  if (!candidate) {
    throw new Error('unreachable');
  }
  assertUiApprovalCandidate(candidate);
  return { kind: 'selected', candidate };
}
