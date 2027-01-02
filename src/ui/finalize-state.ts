import type { SealedUiPacket } from './packet.js';
import {
  buildUiEnvelope,
  makeUiResult,
  type UiEnvelope,
  type UiExitCode,
  type UiPhase,
  type UiReasonCode,
  type UiResultKind,
  type UiStepAction,
  type UiTrust,
} from './protocol.js';
import {
  assertPersistedReviewAllowed,
  pendingVerifierReviewFields,
  staleReviewFields,
  type ReviewDimensions,
} from './review-policy.js';
import { saveUiRunState, type UiRunState } from './store.js';

export interface UiFinalizeStoreOptions {
  repoRoot: string;
  stateDir: string;
  scope: string;
  runId: string;
  now?: string;
}

export interface UiPacketRef {
  path: string;
  sha256: string;
}

/**
 * Permanently records drift as `stale`: eligibility, evidence and review are revoked and
 * the invalidation reasons are kept. Only a locked writer may call this.
 */
export async function persistFinalizeStale(
  options: UiFinalizeStoreOptions,
  run: UiRunState,
  reasons: readonly string[],
): Promise<UiRunState> {
  const now = options.now ?? new Date().toISOString();
  const { phase, review, receiptRefs } = staleReviewFields();
  const next: UiRunState = {
    ...run,
    phase,
    status: 'failed',
    review,
    receiptRefs,
    invalidation: [
      ...run.invalidation,
      ...reasons.map((reason) => ({ reason, createdAt: now })),
    ],
    autoSelectable: false,
    updatedAt: now,
  };
  assertPersistedReviewAllowed({ phase, review });
  return saveUiRunState({
    repoRoot: options.repoRoot,
    stateDir: options.stateDir,
    scope: options.scope,
    runId: options.runId,
    state: next,
    expectedRev: run.rev,
    now,
  });
}

/**
 * Permanently records the waiting-for-verifier state. The review dimensions stay
 * `unknown`/`missing` because P2 identity/receipt is BLOCKED.
 */
export async function persistFinalizePendingVerifier(
  options: UiFinalizeStoreOptions,
  run: UiRunState,
  input: {
    commitSha: string;
    treeSha?: string;
    packet: UiPacketRef;
    round: number;
  },
): Promise<UiRunState> {
  const now = options.now ?? new Date().toISOString();
  const { phase, review } = pendingVerifierReviewFields();
  const next: UiRunState = {
    ...run,
    phase,
    status: 'running',
    review,
    receiptRefs: [
      ...run.receiptRefs,
      {
        kind: 'ui_packet',
        path: input.packet.path,
        sha256: input.packet.sha256,
        round: input.round,
        createdAt: now,
      },
    ],
    expectedHead: input.commitSha,
    ...(input.treeSha !== undefined ? { tree: input.treeSha } : {}),
    round: input.round,
    updatedAt: now,
  };
  assertPersistedReviewAllowed({ phase, review });
  return saveUiRunState({
    repoRoot: options.repoRoot,
    stateDir: options.stateDir,
    scope: options.scope,
    runId: options.runId,
    state: next,
    expectedRev: run.rev,
    now,
  });
}

export function uiTrustForRun(run: UiRunState): UiTrust {
  if (run.origin === 'ui_trusted') {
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

export interface UiFinalizeEnvelopeInput {
  run: UiRunState;
  scope: string;
  phase: UiPhase;
  nextAction: UiStepAction | null;
  reasonCode: UiReasonCode;
  resultKind: UiResultKind;
  facts?: Record<string, unknown>;
  artifacts?: Record<string, unknown>;
  userMessage: string;
}

/** Builds the ui-v1 envelope; the result is never a success on the default path. */
export function buildFinalizeEnvelope(input: UiFinalizeEnvelopeInput): UiEnvelope {
  return buildUiEnvelope({
    runId: input.run.runId,
    rev: input.run.rev,
    scope: input.scope,
    phase: input.phase,
    nextAction: input.nextAction,
    reasonCode: input.reasonCode,
    opId: null,
    choices: [],
    facts: input.facts ?? {},
    artifacts: input.artifacts ?? {},
    trust: uiTrustForRun(input.run),
    result: makeUiResult(input.resultKind),
    userMessage: input.userMessage,
  });
}

export function reviewFacts(review: ReviewDimensions): Record<string, unknown> {
  return { ...review };
}

/**
 * The sealed handoff target. T14 consumes exactly these fields after sealing; the values are
 * never written into the packet itself.
 */
export interface UiHandoffTarget {
  runId: string;
  scope: string;
  round: number;
  commitSha: string;
  packet: { path: string; sha256: string };
}

export interface UiFinalizeOutcome {
  phase: UiPhase;
  reasonCode: UiReasonCode;
  resultKind: UiResultKind;
  exitCode: UiExitCode;
  commitSha?: string;
  packet?: SealedUiPacket;
  review: ReviewDimensions;
  invalidation: string[];
  findings: Array<{ rule: string; message: string; path?: string }>;
  state: UiRunState;
  envelope: UiEnvelope;
  /** The sealed handoff target for T14; only set once the packet is sealed. */
  target?: UiHandoffTarget;
  /** True when the sealed packet already existed and was not sealed again. */
  replayed: boolean;
}

export interface UiFinalizeReplayInput {
  run: UiRunState;
  scope: string;
  commitSha: string;
  sealed: SealedUiPacket;
  round: number;
}

/** Replays an already sealed round without sealing the packet again. */
export function buildFinalizeReplayOutcome(input: UiFinalizeReplayInput): UiFinalizeOutcome {
  const invalidation = input.run.invalidation.map((entry) =>
    typeof entry === 'string' ? entry : entry.reason,
  );
  return {
    phase: 'pending_verifier',
    reasonCode: 'IDEMPOTENT_REPLAY',
    resultKind: 'pending_verifier',
    exitCode: 0,
    commitSha: input.commitSha,
    packet: input.sealed,
    review: (input.run.review ?? {}) as ReviewDimensions,
    invalidation,
    findings: [],
    state: input.run,
    target: {
      runId: input.run.runId,
      scope: input.scope,
      round: input.round,
      commitSha: input.commitSha,
      packet: { path: input.sealed.relativePath, sha256: input.sealed.sha256 },
    },
    envelope: buildFinalizeEnvelope({
      run: input.run,
      scope: input.scope,
      phase: 'pending_verifier',
      nextAction: 'prepare_handoff',
      reasonCode: 'IDEMPOTENT_REPLAY',
      resultKind: 'pending_verifier',
      facts: {
        round: input.round,
        commitSha: input.commitSha,
        packet: { path: input.sealed.relativePath, sha256: input.sealed.sha256 },
      },
      userMessage: 'Sealed packet already exists for this round; nothing was repeated.',
    }),
    replayed: true,
  };
}
