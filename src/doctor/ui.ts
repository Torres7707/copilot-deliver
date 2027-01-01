import path from 'node:path';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { MANUAL_FRESH_CHAT_ACTION, collectUiPreflightChecks } from './ui-checks.js';

export type UiPreflightProtocolVersion = 'ui-v1';
export type UiPreflightCheckStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'unknown';

export type UiPreflightCheckCategory =
  | 'dependencies'
  | 'static_assets'
  | 'live_signal'
  | 'policy_allowance'
  | 'report_adapter'
  | 'tests'
  | 'branch';

export interface UiPreflightCheck {
  id: string;
  category: UiPreflightCheckCategory;
  name: string;
  status: UiPreflightCheckStatus;
  blocking: boolean;
  summary: string;
  remediation?: string;
  downgrade?: string;
  details?: Record<string, unknown>;
}

export interface UiPreflightCheckSummary {
  pass: number;
  warn: number;
  fail: number;
  skip: number;
  unknown: number;
}

export type UiCapabilityStatus = 'available' | 'disabled' | 'unknown';

export interface UiCapabilityState {
  status: UiCapabilityStatus;
  verified: boolean;
  enabled: boolean;
  reasonCode: string;
  summary: string;
  downgrade: string;
  details?: Record<string, unknown>;
}

export interface UiPreflightCapabilities {
  nativeHandoffCard: UiCapabilityState;
  liveHostSignal: UiCapabilityState;
  readOnlyVerifierTools: UiCapabilityState;
  modelIdentity: UiCapabilityState;
  reviewReceipt: UiCapabilityState;
  independentPass: UiCapabilityState;
}

export interface UiPreflightAuthorization {
  status: 'unknown';
  humanApprovalVerified: false;
  approvalSource: 'unknown';
  provenance: 'unknown';
  writeMode: 'none';
  independentPassEnabled: false;
  existingProfileIsApproval: false;
  summary: string;
  downgrade: string;
}

export interface UiPreflightDowngrade {
  id: string;
  reasonCode: string;
  summary: string;
  action: string;
}

export interface UiPreflightStaticReadiness {
  ready: boolean;
  checks: UiPreflightCheck[];
  summary: UiPreflightCheckSummary;
  blockers: string[];
}

export interface UiPreflightReport {
  protocolVersion: UiPreflightProtocolVersion;
  cwd: string;
  ok: boolean;
  ready: boolean;
  staticReadiness: UiPreflightStaticReadiness;
  capabilities: UiPreflightCapabilities;
  authorization: UiPreflightAuthorization;
  nativeCardEnabled: boolean;
  downgrades: UiPreflightDowngrade[];
  userMessage: string;
}

export interface UiPreflightOptions {
  cwd?: string;
  git?: GitClient;
  nodeVersion?: string;
}

interface CapabilityInput {
  policy: string;
  policyAllowed: boolean;
  liveSignalCheck: UiPreflightCheck | undefined;
}

function buildCapabilities(input: CapabilityInput): UiPreflightCapabilities {
  const liveDetails = input.liveSignalCheck?.details ?? {};
  const stopSignal = typeof liveDetails.stopSignal === 'string' ? liveDetails.stopSignal : null;
  const legacyStopOnly = liveDetails.legacyStopOnly === true;
  const signalConfigured = input.liveSignalCheck?.status === 'pass';
  const nativeReasonCode =
    input.policy === 'disabled'
      ? 'POLICY_DISABLED'
      : input.policy === 'enabled'
        ? 'P1_UNVERIFIED'
        : 'POLICY_NOT_ENABLED';

  return {
    nativeHandoffCard: {
      status: 'disabled',
      verified: false,
      enabled: false,
      reasonCode: nativeReasonCode,
      summary:
        'Native handoff card is disabled by default: P1 (card behavior and read-only tool enforcement) is not proven on this machine.',
      downgrade: MANUAL_FRESH_CHAT_ACTION,
      details: {
        p1Status: 'untested',
        policy: input.policy,
        policyAllowed: input.policyAllowed,
        nativeCardDefault: 'disabled',
      },
    },
    liveHostSignal: {
      status: 'unknown',
      verified: false,
      enabled: false,
      reasonCode: 'P1_UNVERIFIED',
      summary: signalConfigured
        ? `Static hook config uses the ${stopSignal ?? 'stop'} signal, but live host signal delivery and receipt binding are not verified at runtime.`
        : 'No verified live host stop signal; static hook config is missing or uses an unknown runtime signal.',
      downgrade:
        'Do not treat hook config as a verified review receipt; a missing reliable Stop body persists "no verifiable receipt".',
      details: {
        staticSignalConfigured: signalConfigured,
        stopSignal,
        legacyStopOnly,
      },
    },
    readOnlyVerifierTools: {
      status: 'unknown',
      verified: false,
      enabled: false,
      reasonCode: 'P1_UNVERIFIED',
      summary:
        'Read-only verifier tool narrowing is not verified at runtime; declaring tools: [read, search] is configuration, not proof.',
      downgrade:
        'Keep review at reviewed_unverified until runtime tool activity and before/after snapshots verify read-only behavior.',
    },
    modelIdentity: {
      status: 'unknown',
      verified: false,
      enabled: false,
      reasonCode: 'P2_UNVERIFIED',
      summary:
        'Reviewer/implementer model identity is unknown; existing profiles, local files, and self-report are not identity proof.',
      downgrade:
        'Keep modelIdentity unknown and keep independent_pass closed; do not treat an unconfirmed identity as approval.',
    },
    reviewReceipt: {
      status: 'unknown',
      verified: false,
      enabled: false,
      reasonCode: 'P2_UNVERIFIED',
      summary:
        'No verifiable review receipt adapter is available; missing reliable Stop body persists "no verifiable receipt".',
      downgrade:
        'Stay pending_verifier or reviewed_unverified and recheck on the next UI call instead of claiming a receipt.',
    },
    independentPass: {
      status: 'disabled',
      verified: false,
      enabled: false,
      reasonCode: 'P2_UNVERIFIED',
      summary:
        'independent_pass is disabled by default until P1/P2 adapters are proven; the maximum result is reviewed_unverified.',
      downgrade:
        'Report reviewed_unverified; same-chat review is only a second opinion, never independent_pass.',
    },
  };
}

function buildAuthorization(): UiPreflightAuthorization {
  return {
    status: 'unknown',
    humanApprovalVerified: false,
    approvalSource: 'unknown',
    provenance: 'unknown',
    writeMode: 'none',
    independentPassEnabled: false,
    existingProfileIsApproval: false,
    summary:
      'Authorization is unknown: no trusted human approval source is proven on this machine; existing profiles, model self-report, and local files are not human approval.',
    downgrade:
      'Use only the governance-reviewed trusted spec registry for auto-consume; spec creation stays draft-only until P0 is proven.',
  };
}

function buildDowngrades(checks: readonly UiPreflightCheck[]): UiPreflightDowngrade[] {
  const downgrades: UiPreflightDowngrade[] = [
    {
      id: 'manual-fresh-chat',
      reasonCode: 'NATIVE_CARD_DISABLED',
      summary: 'Native handoff card is disabled by default because P1 is untested.',
      action: MANUAL_FRESH_CHAT_ACTION,
    },
    {
      id: 'independent-pass-disabled',
      reasonCode: 'P2_UNVERIFIED',
      summary: 'independent_pass is disabled by default.',
      action: 'Report pending_verifier or reviewed_unverified; never claim independent_pass.',
    },
  ];

  const liveSignal = checks.find((check) => check.id === 'ui-live-signal');
  if (liveSignal?.details?.legacyStopOnly === true) {
    downgrades.push({
      id: 'legacy-stop-compat',
      reasonCode: 'LEGACY_STOP',
      summary: 'Legacy stop hook is accepted for old Runner compatibility.',
      action:
        'Keep legacy stop for old Runner; UI ignores Runner stop signals and treats the review receipt as unknown until agentStop or a trusted host event is proven.',
    });
  }

  for (const check of checks) {
    if (check.status === 'pass' || check.downgrade === undefined) {
      continue;
    }
    const reasonCode =
      typeof check.details?.reasonCode === 'string' ? check.details.reasonCode : check.id;
    downgrades.push({
      id: `check-${check.id}`,
      reasonCode,
      summary: check.summary,
      action: check.downgrade,
    });
  }

  return downgrades;
}

function buildUserMessage(
  ready: boolean,
  blockers: readonly string[],
  capabilities: UiPreflightCapabilities,
  authorization: UiPreflightAuthorization,
): string {
  if (ready) {
    return `UI preflight static checks passed. Native handoff card is ${capabilities.nativeHandoffCard.enabled ? 'enabled' : 'disabled'}; manual fresh-chat review is the fallback. Authorization is ${authorization.status} and independent_pass is disabled.`;
  }
  return `UI preflight blocked by: ${blockers.join(', ')}. Fix the blocking checks or apply their documented downgrade; delivery cannot start while blocked.`;
}

export async function runUiPreflight(options: UiPreflightOptions = {}): Promise<UiPreflightReport> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const git = options.git ?? new ExecGitClient();
  const nodeVersion = options.nodeVersion ?? process.version;

  const checks = await collectUiPreflightChecks({ cwd, git, nodeVersion });
  const summary: UiPreflightCheckSummary = { pass: 0, warn: 0, fail: 0, skip: 0, unknown: 0 };
  for (const check of checks) {
    summary[check.status] += 1;
  }
  const blockers = checks
    .filter((check) => check.blocking && check.status !== 'pass' && check.status !== 'skip')
    .map((check) => check.id);
  const ready = blockers.length === 0;

  const policyCheck = checks.find((check) => check.id === 'ui-policy');
  const policyDetails = policyCheck?.details ?? {};
  const policy = typeof policyDetails.policy === 'string' ? policyDetails.policy : 'unknown';
  const policyAllowed = policyDetails.policyAllowed === true;
  const liveSignalCheck = checks.find((check) => check.id === 'ui-live-signal');

  const capabilities = buildCapabilities({ policy, policyAllowed, liveSignalCheck });
  const authorization = buildAuthorization();
  const downgrades = buildDowngrades(checks);
  const userMessage = buildUserMessage(ready, blockers, capabilities, authorization);

  return {
    protocolVersion: 'ui-v1',
    cwd,
    ok: ready,
    ready,
    staticReadiness: { ready, checks, summary, blockers },
    capabilities,
    authorization,
    nativeCardEnabled: capabilities.nativeHandoffCard.enabled,
    downgrades,
    userMessage,
  };
}
