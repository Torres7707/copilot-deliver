import type { UI_PROTOCOL_VERSION, UiChoice, UiPhase, UiStepAction, UiTrust } from './protocol.js';
import type { ReviewDimensions } from './review-policy.js';

export interface ReviewReportPacketRef {
  path: string;
  sha256: string;
}

export interface ReviewReportAcInput {
  id: string;
  mode: 'ui' | 'logic';
  status: 'verified' | 'unverified' | 'unknown';
  red: 'recorded' | 'missing' | 'unknown';
  green: 'pass' | 'fail' | 'unknown';
  evidenceRefs: readonly string[];
  risks: readonly string[];
  rollback: string;
  unverified: readonly string[];
}

export interface ReviewReportGateInput {
  id: string;
  status: 'pass' | 'fail' | 'not_run';
}

export interface ReviewReportInput {
  worktreeKey: string;
  runId: string;
  scope: string;
  phase: UiPhase;
  deterministic: 'pass' | 'fail' | 'unknown';
  round: number;
  commitSha: string;
  baseSha: string;
  spec: { path: string; sha256: string; action: 'create' | 'adopt' };
  packet: ReviewReportPacketRef;
  reportPath: string;
  acs: readonly ReviewReportAcInput[];
  gates: readonly ReviewReportGateInput[];
  invalidation: readonly (string | { reason: string; detail?: string })[];
  implementerModels: readonly string[];
  rev?: number;
  trust?: UiTrust;
}

export interface ReviewReportAck {
  id: string;
  mode: 'ui' | 'logic';
  status: 'verified' | 'unverified';
  risk: string;
  rollback: string;
  unverified: readonly string[];
  evidenceRefs: readonly string[];
}

export interface ReviewReport {
  worktreeKey: string;
  runId: string;
  scope: string;
  phase: UiPhase;
  round: number;
  commitSha: string;
  baseSha: string;
  spec: ReviewReportInput['spec'];
  packetDigest: { path: string; sha256: string; external: true };
  reportPath: string;
  acks: readonly ReviewReportAck[];
  gates: readonly ReviewReportGateInput[];
  invalidation: readonly { reason: string; detail?: string }[];
  review: ReviewDimensions;
  incompleteEvidence: boolean;
  unverifiedItems: readonly { acId: string; item: string }[];
  markdown: string;
}

export interface RepairIssueInput {
  acId?: string;
  location?: string;
  summary: string;
}

export interface RepairInputRequest {
  worktreeKey: string;
  runId: string;
  scope: string;
  round: number;
  previous: { round: number; commitSha: string; packet: ReviewReportPacketRef };
  opinion: string;
  issues: readonly RepairIssueInput[];
}

export interface RepairIssue {
  acId: string | null;
  location: string | null;
  summary: string;
}

export interface RepairInput {
  kind: 'repair_input';
  repairInputOnly: true;
  opinionKind: 'changes_requested' | 'plain_opinion';
  worktreeKey: string;
  runId: string;
  scope: string;
  round: number;
  previous: { round: number; commitSha: string; packet: ReviewReportPacketRef };
  opinion: string;
  issues: readonly RepairIssue[];
  recommendedStepAction: 'request_repair';
  review: ReviewDimensions;
}

export interface RepairReverifyInput {
  worktreeKey: string;
  runId: string;
  scope: string;
  round: number;
  old: { round: number; commitSha: string; packet: ReviewReportPacketRef };
  fixed: { round: number; commitSha: string; packet: ReviewReportPacketRef };
  repair: RepairInput;
  reruns: readonly { gate: string; status: 'pass' | 'fail' | 'not_run'; commitSha: string }[];
  changedAssertions: readonly { acId: string; change: string }[];
  changedEvidence: readonly { acId: string; evidenceRef: string; digest: string }[];
  /** Required: the per-AC facts after the fix (same shape as the report). */
  acs: readonly ReviewReportAcInput[];
  deterministic: 'pass' | 'fail' | 'unknown';
  residualRisk: readonly string[];
  rev?: number;
  reportPath?: string;
  packet?: ReviewReportPacketRef;
  trust?: UiTrust;
}

export interface RepairReverifyReport {
  round: number;
  oldCommitSha: string;
  fixedCommitSha: string;
  issues: readonly (RepairIssue & { handling: 'fixed' | 'open' })[];
  reruns: readonly RepairReverifyInput['reruns'][number][];
  changedAssertions: readonly RepairReverifyInput['changedAssertions'][number][];
  changedEvidence: readonly RepairReverifyInput['changedEvidence'][number][];
  acs: readonly ReviewReportAck[];
  residualRisk: readonly string[];
  review: ReviewDimensions;
  incompleteEvidence: boolean;
  unverifiedItems: readonly { acId: string; item: string }[];
  markdown: string;
}

export interface ReportEnvelope {
  protocolVersion: typeof UI_PROTOCOL_VERSION;
  runId: string;
  rev: number;
  scope: string;
  phase: UiPhase;
  nextAction: UiStepAction | null;
  opId: null;
  reasonCode: string;
  choices: UiChoice[];
  facts: Record<string, unknown>;
  artifacts: Record<string, unknown>;
  trust: UiTrust;
  result: { kind: string; success: false };
  userMessage: string;
}

