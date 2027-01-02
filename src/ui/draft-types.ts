import type { SpecValidationIssue } from './spec-validate.js';

export const DRAFT_PROTOCOL_VERSION = 'ui-v1' as const;
export const DEFAULT_CHALLENGE_TTL_MS = 15 * 60 * 1000;
export const DRAFT_REASON_CODE = 'APPROVAL_SOURCE_UNVERIFIED' as const;
export const DRAFT_USER_MESSAGE =
  'Draft saved. Not written to docs/specs; drafts never become approvals; only a governance-registered existing file may be read-only adopted.';

export type DraftAction = 'create' | 'adopt';
export type DraftLoadInvalidReason =
  | 'DRAFT_INVALID_ID'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_UNSAFE_PATH'
  | 'DRAFT_CORRUPT'
  | 'DRAFT_UNSUPPORTED_VERSION'
  | 'DRAFT_EDITED'
  | 'DRAFT_EXPIRED';

export type DraftErrorCode =
  | 'POLICY_FORBIDDEN_ARGV_BODY'
  | 'POLICY_FORBIDDEN_FIELD'
  | 'POLICY_INVALID_ACTION'
  | 'POLICY_INVALID_TARGET'
  | 'POLICY_INVALID_SCOPE'
  | 'POLICY_INVALID_CONTEXT'
  | 'POLICY_UNSAFE_PATH'
  | 'DRAFT_TARGET_EXISTS'
  | 'DRAFT_TARGET_NOT_FOUND'
  | 'DRAFT_STDIN_REQUIRED'
  | 'DRAFT_IO_ERROR'
  | 'SPEC_VALIDATION_FAILED';

export interface DraftTrust {
  approvalSource: 'none';
  provenance: 'unverified_draft';
  writeMode: 'draft_only';
  independentPassEnabled: false;
}

export const DRAFT_TRUST: Readonly<DraftTrust> = Object.freeze({
  approvalSource: 'none',
  provenance: 'unverified_draft',
  writeMode: 'draft_only',
  independentPassEnabled: false,
});

export interface DraftFacts {
  action: DraftAction;
  targetPath: string;
  specSha256: string;
  draftId: string;
  challenge: string;
  challengeExpiresAt: string;
}

export interface DraftArtifacts {
  draftPath: string;
  fullText: string;
}

export interface DraftEnvelope {
  protocolVersion: 'ui-v1';
  runId: null;
  rev: 0;
  scope: string;
  phase: 'awaiting_approval';
  nextAction: null;
  opId: string;
  reasonCode: 'APPROVAL_SOURCE_UNVERIFIED';
  choices: Array<{ id: string; label: string }>;
  facts: DraftFacts;
  artifacts: DraftArtifacts;
  trust: DraftTrust;
  result: { kind: 'awaiting_approval'; success: false };
  userMessage: string;
}

export type DraftStdinSource = AsyncIterable<Uint8Array | string> | Uint8Array | string;

export interface DraftContext {
  /** Canonical worktree root supplied by the upper layer after verification. */
  worktreeRoot: string;
  /** Verified runner.stateDir (absolute or worktree-relative), inside the worktree. */
  stateDir: string;
  /** Verified scope identifier supplied by the upper layer; reported only in the envelope. */
  scope: string;
  now?: Date;
  challengeTtlMs?: number;
}

export interface DraftInvocation {
  action: DraftAction;
  target: string;
  /** CLI --input value. For create it must be exactly "-" (stdin); body text in argv is forbidden. */
  input?: string;
  stdin?: DraftStdinSource;
  json?: boolean;
}

export interface DraftRecord {
  version: 1;
  protocolVersion: 'ui-v1';
  draftId: string;
  opId: string;
  action: DraftAction;
  targetPath: string;
  specSha256: string;
  challenge: string;
  createdAt: string;
  challengeExpiresAt: string;
  phase: 'awaiting_approval';
  trust: DraftTrust;
  specSummary: { title: string; acCount: number };
}

export interface LoadedDraft {
  record: DraftRecord;
  fullText: string;
  bytes: Buffer;
  draftPath: string;
}

export type DraftLoadResult =
  | { valid: true; draft: LoadedDraft }
  | { valid: false; reason: DraftLoadInvalidReason; message: string; draftId: string };

export interface DraftLoadOptions {
  now?: Date;
  /** Defaults to true; false lets callers inspect an expired draft's frozen bytes. */
  checkExpiry?: boolean;
}

export interface DraftInputPreparation {
  protocolVersion: 'ui-v1';
  inputId: string;
  /** Repo-relative POSIX path under the ignored .copilot-deliver/ui-input/ directory. */
  path: string;
  artifacts: { inputPath: string };
  trust: DraftTrust;
  createdAt: string;
}

export interface DraftInputCleanupResult {
  path: string;
  removed: boolean;
}

export class DraftError extends Error {
  readonly code: DraftErrorCode;
  readonly exitCode: number;
  readonly issues?: SpecValidationIssue[];

  constructor(code: DraftErrorCode, message: string, exitCode: number, issues?: SpecValidationIssue[]) {
    super(message);
    this.name = 'DraftError';
    this.code = code;
    this.exitCode = exitCode;
    this.issues = issues;
  }
}
