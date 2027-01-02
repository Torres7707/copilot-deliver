import type { UI_PROTOCOL_VERSION } from './protocol.js';

export const HANDOFF_AGENT = 'deliver-verifier' as const;
export const HANDOFF_PREFS_FILE_VERSION = 1 as const;
export const NATIVE_CARD_BUTTON_PARAMS_FIELDS = ['label', 'agent', 'model', 'prompt'] as const;

export type HandoffResultReason =
  | 'WAITING_VERIFIER'
  | 'HANDOFF_PREFS_MISSING'
  | 'HANDOFF_PREFS_INVALID'
  | 'MODEL_OMITTED'
  | 'MODEL_AMBIGUOUS'
  | 'SAME_MODEL'
  | 'SAME_CHAT'
  | 'PRECONDITION_FAILED'
  | 'NATIVE_CARD_DISABLED';

export type HandoffEnvelopeReason = Exclude<HandoffResultReason, 'HANDOFF_PREFS_INVALID'> | 'POLICY_REFUSED';

export interface HandoffPacketRef {
  path: string;
  sha256: string;
}

/** The sealed values produced by T13 (`{runId,scope,round,commitSha,packet:{path,sha256}}`). */
export interface HandoffTargetInput {
  runId: string;
  scope: string;
  round: number;
  commitSha: string;
  packet: HandoffPacketRef;
}

/** Internal view used by the resolver: sealed target + worktree key and implementer model set. */
export interface HandoffResolveInput extends HandoffTargetInput {
  worktreeKey: string;
  implementerModels: readonly string[];
  /** Optional recorded implementation/repair models (normalized before comparison). */
  implementerChatId?: string;
}

export interface SealedHandoffTarget extends HandoffTargetInput {
  worktreeKey: string;
  implementerModels: string[];
  /** Transient, resolved at runtime: the preferred distinct model (never stored in the packet). */
  preferredModel?: string;
}

export interface HandoffPreference {
  agent: string;
  model?: string;
}

export interface HandoffPrefs {
  version: typeof HANDOFF_PREFS_FILE_VERSION;
  projects: Record<string, { handoff: HandoffPreference }>;
}

export type NativeCardStatus =
  | 'shown'
  | 'disabled_p1_blocked'
  | 'missing_preference'
  | 'omitted_model'
  | 'ambiguous_model'
  | 'same_model'
  | 'unexpected_target'
  | 'same_chat'
  | 'p1_blocked'
  | 'packet_missing'
  | 'no_button'
  | 'policy_denied'
  | 'tool_denied'
  | 'model_removed';

export type PlatformDenial = 'no_button' | 'policy_denied' | 'tool_denied' | 'model_removed';

export interface NativeCardButtonParams {
  label: string;
  agent: typeof HANDOFF_AGENT;
  model: string;
  prompt: string;
}

export interface HandoffNativeCard {
  cardShown: boolean;
  sent: false;
  status: NativeCardStatus;
  reasonCode: HandoffResult['reasonCode'];
}

export interface ManualHandoffStep {
  mode: 'manual_fresh_chat' | 'same_chat_second_opinion';
  status: NativeCardStatus;
  action: string;
  /** Self-contained handover prompt: the user never assembles paths or materials. */
  handover: string;
  userMessage: string;
  platformReason?: string;
}

export interface HandoffAskUser {
  kind: 'ask_once';
  prompt: 'handoff.missingPref';
  options: ['local_model_picker'];
}

export type HandoffReasonCode = HandoffResultReason;

export interface HandoffEnvelope {
  protocolVersion: typeof UI_PROTOCOL_VERSION;
  runId: string;
  rev: number;
  scope: string;
  phase: 'pending_verifier';
  nextAction: 'prepare_handoff';
  opId: null;
  reasonCode: HandoffEnvelopeReason;
  choices: Array<{ id: string; label: string }>;
  facts: Record<string, unknown>;
  artifacts: Record<string, never>;
  trust: {
    approvalSource: 'none' | 'trusted_registry' | 'trusted_event';
    provenance: 'unverified_draft' | 'verified_registry' | 'verified_event' | 'legacy_unverified';
    writeMode: 'none' | 'draft_only' | 'write';
    independentPassEnabled: false;
  };
  result: { kind: 'pending_verifier'; success: false };
  userMessage: string;
}

export interface HandoffResult {
  reasonCode: HandoffReasonCode;
  phase: 'pending_verifier';
  nextAction: 'prepare_handoff';
  /** Concrete distinct target; null whenever a card must not be shown. */
  cardParams: NativeCardButtonParams | null;
  nativeCard: HandoffNativeCard;
  delivery: { sent: false; autoSend: false };
  fallback: ManualHandoffStep | null;
  askUser: HandoffAskUser | null;
  review: { deterministic: string; reviewOpinion: string; modelIdentity: string; context: string; readOnly: string; receipt: string; overall: string };
  trust: HandoffEnvelope['trust'];
  result: { kind: 'pending_verifier'; success: false };
  persisted: Record<string, never>;
  artifacts: Record<string, never>;
  envelope: HandoffEnvelope;
}

export interface HandoffOptions {
  nativeCardEnabled?: boolean;
  enableNativeCard?: boolean;
  p1Decision?: string;
  platformDenial?: PlatformDenial;
  sameChat?: boolean;
  env?: Record<string, string | undefined>;
  /** Optional local model catalog; when supplied, aliases must resolve to one concrete entry. */
  availableModels?: readonly string[];
}

export interface ResolveHandoffPrefsOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  repoRoot?: string;
  /** Base directory the project root is detected from (defaults to the current working directory). */
  cwd?: string;
}


export interface ResolvedHandoffTarget {
  target: NativeCardButtonParams | null;
  reasonCode: HandoffReasonCode;
  status: NativeCardStatus;
}
