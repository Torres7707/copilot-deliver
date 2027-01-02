import { UI_PROTOCOL_VERSION, UiProtocolError, type UiChoice, type UiTrust } from './protocol.js';
import { NATIVE_HANDOFF_CARD_ENABLED, P1_HANDOFF_DECISION } from './review-policy.js';
import { normalizeModelIdentity } from './review-receipt.js';
import { assertSafeUiToken, assertScopeId } from './scope-ids.js';
import {
  HANDOFF_AGENT,
  type HandoffAskUser,
  type HandoffEnvelope,
  type HandoffEnvelopeReason,
  type HandoffOptions,
  type HandoffPrefs,
  type HandoffResolveInput,
  type HandoffResult,
  type HandoffResultReason,
  type ManualHandoffStep,
  type NativeCardButtonParams,
  type NativeCardStatus,
  type ResolvedHandoffTarget,
  type SealedHandoffTarget,
} from './handoff-types.js';
import { readHandoffPrefs } from './handoff-prefs.js';

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const WORKTREE_KEY = /^w-[0-9a-f]{16}$/;
const DYNAMIC_MODEL_TOKENS = new Set(['auto', 'fusion', 'dynamic', 'router', 'routing', 'route', 'any']);
const COMPOUND_MODEL_PATTERN = /[,;|&+\r\n\t]|->|=>|(?:^|\s)(?:or|and)(?=\s|$)/i;
const PACKET_RELATIVE =
  /^\.copilot-deliver\/evidence\/ui-v1\/(s-[0-9a-f]{16})\/([A-Za-z0-9][A-Za-z0-9._-]*)\/round-([1-9]\d*)\/packet\.json$/;

// ---------------------------------------------------------------------------
// Sealed target validation (consume T13 values only; never mutate them)
// ---------------------------------------------------------------------------

function assertSafePacketPath(packetPath: string): void {
  if (
    packetPath.includes('\0') ||
    packetPath.startsWith('/') ||
    packetPath.includes('\\') ||
    packetPath.split('/').includes('..')
  ) {
    throw new UiProtocolError(`Unsafe packet path in handoff target: ${packetPath}`, { reasonCode: 'UNSAFE_PATH' });
  }
}

export function buildSealedHandoffTarget(
  input: HandoffResolveInput,
  preferredModel?: string,
): SealedHandoffTarget {
  if (typeof input.packet?.path === 'string' && input.packet.path.length > 0) {
    assertSafePacketPath(input.packet.path);
  }
  assertSafeUiToken(input.runId, 'runId');
  assertScopeId(input.scope);
  if (!Number.isSafeInteger(input.round) || input.round < 1) {
    throw new UiProtocolError(`Invalid handoff round: ${String(input.round)}`, { reasonCode: 'INVALID_INPUT' });
  }
  if (!HEX40.test(input.commitSha)) {
    throw new UiProtocolError('Handoff target requires the full sealed commit H', { reasonCode: 'INVALID_INPUT' });
  }
  if (!WORKTREE_KEY.test(input.worktreeKey)) {
    throw new UiProtocolError(`Invalid worktreeKey: ${input.worktreeKey}`, { reasonCode: 'INVALID_INPUT' });
  }
  if (input.implementerModels.length === 0) {
    throw new UiProtocolError('Handoff target requires the implementer model set', { reasonCode: 'INVALID_INPUT' });
  }
  return {
    runId: input.runId,
    scope: input.scope,
    round: input.round,
    commitSha: input.commitSha,
    packet: { path: input.packet.path, sha256: input.packet.sha256 },
    worktreeKey: input.worktreeKey,
    implementerModels: [...input.implementerModels],
    ...(preferredModel !== undefined ? { preferredModel } : {}),
  };
}

function packetRefBoundToTarget(target: SealedHandoffTarget): boolean {
  const match = PACKET_RELATIVE.exec(target.packet.path);
  return (
    match !== null &&
    match[1] === target.scope &&
    match[2] === target.runId &&
    Number(match[3]) === target.round
  );
}

function packetRefValid(target: SealedHandoffTarget): boolean {
  return packetRefBoundToTarget(target) && HEX64.test(target.packet.sha256);
}

function assertCanonicalPacketRef(target: SealedHandoffTarget): void {
  if (!packetRefBoundToTarget(target)) {
    throw new UiProtocolError('Packet reference does not bind the sealed run/scope/round', {
      reasonCode: 'PRECONDITION_FAILED',
    });
  }
  if (!HEX64.test(target.packet.sha256)) {
    throw new UiProtocolError('Packet reference requires the external final-byte SHA-256', {
      reasonCode: 'PRECONDITION_FAILED',
    });
  }
}

// ---------------------------------------------------------------------------
// Model preference resolution
// ---------------------------------------------------------------------------

function isConcreteModelName(model: string): boolean {
  const normalized = normalizeModelIdentity(model);
  if (normalized.length < 3 || /[?*[\]{}]/.test(normalized)) {
    return false;
  }
  const tokens = normalized.split(/[\s/:@-]+/).filter((part) => part.length > 0);
  return tokens.length > 0 && !tokens.some((token) => DYNAMIC_MODEL_TOKENS.has(token));
}

function isCompoundModelName(model: string): boolean {
  const normalized = normalizeModelIdentity(model);
  if (COMPOUND_MODEL_PATTERN.test(normalized)) {
    return true;
  }
  const tokens = normalized.split(/\s+/).filter((part) => part.length > 0);
  return tokens.length > 1;
}

function isQualifiedModel(normalized: string): boolean {
  const segments = normalized.split('/');
  return segments.length >= 2 && segments.every((segment) => segment.length > 0);
}

type PreferenceVerdict =
  | { kind: 'target'; model: string }
  | { kind: 'reason'; reasonCode: HandoffResultReason; status: NativeCardStatus };

function evaluatePreference(
  target: SealedHandoffTarget,
  prefs: HandoffPrefs | null,
  options: Pick<HandoffOptions, 'availableModels'> = {},
): PreferenceVerdict {
  const entry = prefs?.projects[target.worktreeKey]?.handoff;
  if (prefs === null || entry === undefined || entry === null || typeof entry !== 'object') {
    return { kind: 'reason', reasonCode: 'HANDOFF_PREFS_MISSING', status: 'missing_preference' };
  }
  const raw = entry as unknown as Record<string, unknown>;
  if (Array.isArray(raw.candidates) && raw.candidates.length > 0) {
    const unique = new Set(raw.candidates.map((item) => String(item)));
    if (unique.size > 1 || raw.candidates.length > 1) {
      return { kind: 'reason', reasonCode: 'MODEL_AMBIGUOUS', status: 'ambiguous_model' };
    }
  }
  if (raw.agent !== undefined && raw.agent !== HANDOFF_AGENT) {
    return { kind: 'reason', reasonCode: 'HANDOFF_PREFS_INVALID', status: 'unexpected_target' };
  }
  const model = raw.model;
  if (raw.agent === undefined && (model === undefined || model === '')) {
    return { kind: 'reason', reasonCode: 'MODEL_OMITTED', status: 'omitted_model' };
  }
  if (raw.agent === undefined) {
    return { kind: 'reason', reasonCode: 'HANDOFF_PREFS_INVALID', status: 'unexpected_target' };
  }
  if (typeof model !== 'string' || model.trim().length === 0 || !isConcreteModelName(model)) {
    return { kind: 'reason', reasonCode: 'MODEL_OMITTED', status: 'omitted_model' };
  }
  if (isCompoundModelName(model)) {
    return { kind: 'reason', reasonCode: 'MODEL_AMBIGUOUS', status: 'ambiguous_model' };
  }
  const normalized = normalizeModelIdentity(model);
  const implementerNorms = target.implementerModels.map(normalizeModelIdentity);
  const implementers = new Set(implementerNorms);
  const implementerTails = new Set(implementerNorms.map((item) => item.split('/').at(-1) ?? ''));
  const bare = !normalized.includes('/');
  if (implementers.has(normalized) || (bare && implementerTails.has(normalized))) {
    return { kind: 'reason', reasonCode: 'SAME_MODEL', status: 'same_model' };
  }
  const catalog = new Map<string, string>();
  for (const entry of options.availableModels ?? []) {
    if (typeof entry !== 'string') {
      continue;
    }
    const canonical = entry.trim();
    if (
      canonical.length === 0 ||
      !isConcreteModelName(canonical) ||
      isCompoundModelName(canonical)
    ) {
      continue;
    }
    const entryNorm = normalizeModelIdentity(canonical);
    if (!catalog.has(entryNorm)) {
      catalog.set(entryNorm, canonical);
    }
  }
  if (options.availableModels !== undefined) {
    const matches = [...catalog.entries()].filter(
      ([entryNorm]) =>
        entryNorm === normalized || (entryNorm.split('/').at(-1) ?? '') === normalized,
    );
    if (matches.length === 0) {
      return { kind: 'reason', reasonCode: 'MODEL_OMITTED', status: 'omitted_model' };
    }
    if (matches.length > 1) {
      return { kind: 'reason', reasonCode: 'MODEL_AMBIGUOUS', status: 'ambiguous_model' };
    }
    const [entryNorm, canonical] = matches[0] as [string, string];
    if (implementers.has(entryNorm)) {
      return { kind: 'reason', reasonCode: 'SAME_MODEL', status: 'same_model' };
    }
    return { kind: 'target', model: canonical };
  }
  if (!isQualifiedModel(normalized)) {
    return { kind: 'reason', reasonCode: 'MODEL_AMBIGUOUS', status: 'ambiguous_model' };
  }
  return { kind: 'target', model: model.trim() };
}

/** Short code for labels only: `Vendor-B/Model-2` → `B` (the vendor/publisher initial). */
function displayShortModel(model: string): string {
  const trimmed = model.trim();
  const vendor = trimmed.includes('/') ? trimmed.split('/')[0] ?? '' : trimmed;
  const cleaned = vendor.replace(/[^A-Za-z0-9]/g, '');
  const last = cleaned.slice(-1).toUpperCase();
  return /^[A-Z0-9]$/.test(last) ? last : 'M';
}

/** P1 is BLOCKED: the native card stays disabled; flags/options cannot open it. */
export function isNativeHandoffCardAvailable(
  _options: { nativeCardEnabled?: boolean; p1Decision?: string } = {},
): boolean {
  const gate = NATIVE_HANDOFF_CARD_ENABLED as boolean;
  const decision = P1_HANDOFF_DECISION as string;
  return gate === true && decision === 'PASS';
}

export function buildHandoffPrompt(target: SealedHandoffTarget, model: string): string {
  return [
    `Read-only review request (${HANDOFF_AGENT}, model ${model}).`,
    `Run: ${target.runId}`,
    `Scope: ${target.scope}`,
    `Round: ${target.round}`,
    `Final commit H: ${target.commitSha}`,
    `Review packet (repo-relative): ${target.packet.path}`,
    `Sealed packet external SHA-256: ${target.packet.sha256}`,
    'Open the packet and report per-AC risk, rollback, unverified items and file:line fixes. Use only read and search tools; do not edit, execute, commit or delegate.',
    'Your report is a second opinion only: it is not a recorded review or receipt. The run stays pending_verifier.',
  ].join('\n');
}

const USER_MESSAGE = [
  'Handoff is pending_verifier only: the native card stays disabled while P1 is BLOCKED, and no',
  'verifiable review receipt exists while P2 is BLOCKED. Chat opinions are repair input only, never',
  'a recorded review or pass.',
].join(' ');

function manualAction(model: string): string {
  return (
    `Open a New Chat, choose the ${HANDOFF_AGENT} agent and the distinct model "${model}", ` +
    'then paste the review brief below. Do not use a subagent, do not switch models inside the implementer chat, and do not use Autopilot.'
  );
}

export function buildManualFreshChatFallback(
  target: SealedHandoffTarget,
  info: { status: NativeCardStatus; platformReason?: string },
): ManualHandoffStep {
  const model = target.preferredModel ?? '';
  const reason = info.platformReason !== undefined ? ` Reason: ${info.platformReason}.` : '';
  return {
    mode: 'manual_fresh_chat',
    status: info.status,
    action: manualAction(model),
    handover: buildHandoffPrompt(target, model),
    userMessage:
      `Native handoff card is not shown (${info.status}); use a manual fresh chat with the ` +
      `${HANDOFF_AGENT} agent and model "${model}".${reason}`,
    ...(info.platformReason !== undefined ? { platformReason: info.platformReason } : {}),
  };
}

function sameChatFallback(target: SealedHandoffTarget, model: string, prompt: string): ManualHandoffStep {
  return {
    mode: 'same_chat_second_opinion',
    status: 'same_chat',
    action:
      `A reply in this chat is only a second opinion, never a review or receipt. Open a New Chat with the ` +
      `${HANDOFF_AGENT} agent and model "${model}" and paste the review brief below.`,
    handover: prompt,
    userMessage:
      'Same-chat reply is a second opinion only: it is never recorded as a review, reviewed_unverified or independent_pass. ' +
      `The run stays pending_verifier (${target.runId}).`,
  };
}

// Pure resolution for T15/T16: sealed values + model-only prefs → transient target or a reason.
export function resolveHandoffTarget(
  input: HandoffResolveInput,
  prefs: HandoffPrefs | null,
  options: Pick<HandoffOptions, 'availableModels'> = {},
): ResolvedHandoffTarget {
  const sealed = buildSealedHandoffTarget(input);
  const verdict = evaluatePreference(sealed, prefs, options);
  if (verdict.kind === 'reason') {
    return { target: null, reasonCode: verdict.reasonCode, status: verdict.status };
  }
  if (!packetRefBoundToTarget(sealed)) {
    assertCanonicalPacketRef(sealed);
  }
  if (!packetRefValid(sealed)) {
    return { target: null, reasonCode: 'PRECONDITION_FAILED', status: 'packet_missing' };
  }
  const model = verdict.model;
  return {
    target: {
      label: `只读复核 · ${displayShortModel(model)}`,
      agent: HANDOFF_AGENT,
      model,
      prompt: buildHandoffPrompt(sealed, model),
    },
    reasonCode: 'WAITING_VERIFIER',
    status: 'shown',
  };
}

function resultOf(envelope: HandoffEnvelope, parts: {
  reasonCode: HandoffResultReason;
  cardParams: NativeCardButtonParams | null;
  status: NativeCardStatus;
  fallback: ManualHandoffStep | null;
  askUser: HandoffAskUser | null;
}): HandoffResult {
  const cardShown = parts.cardParams !== null && parts.status === 'shown' && isNativeHandoffCardAvailable();
  return {
    reasonCode: parts.reasonCode,
    phase: 'pending_verifier',
    nextAction: 'prepare_handoff',
    // Transient params are returned for T15/T16 even when P1 blocks showing the card;
    // `cardShown`/`sent` stay false so nothing is rendered or sent.
    cardParams: parts.cardParams,
    nativeCard: { cardShown, sent: false, status: parts.status, reasonCode: parts.reasonCode },
    delivery: { sent: false, autoSend: false },
    fallback: parts.fallback,
    askUser: parts.askUser,
    review: {
      deterministic: 'pass',
      reviewOpinion: 'missing',
      modelIdentity: 'unknown',
      context: 'unknown',
      readOnly: 'unknown',
      receipt: 'missing',
      overall: 'pending',
    },
    trust: envelope.trust,
    result: { kind: 'pending_verifier', success: false },
    persisted: {},
    artifacts: {},
    envelope,
  };
}

const ASK_ONCE: HandoffAskUser = {
  kind: 'ask_once',
  prompt: 'handoff.missingPref',
  options: ['local_model_picker'],
};

function revOf(input: HandoffResolveInput): number {
  const rev = (input as { rev?: unknown }).rev;
  return typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 0 ? rev : 0;
}

function trustOf(): UiTrust {
  return { approvalSource: 'none', provenance: 'unverified_draft', writeMode: 'none', independentPassEnabled: false };
}

/**
 * Resolve handoff parameters transiently after packet sealing. It never writes files, never
 * mutates the sealed packet, never sends anything and never records review. `prefs === null`
 * means "load from HOME" (missing when HOME is unavailable or unreadable).
 */
export async function resolveHandoff(
  input: HandoffResolveInput,
  prefs: HandoffPrefs | null,
  options: HandoffOptions = {},
): Promise<HandoffResult> {
  const target = buildSealedHandoffTarget(input);
  const rev = revOf(input);
  const trust = trustOf();
  const makeEnvelope = (reasonCode: HandoffEnvelopeReason, userMessage: string): HandoffEnvelope => ({
    protocolVersion: UI_PROTOCOL_VERSION,
    runId: target.runId,
    rev,
    scope: target.scope,
    phase: 'pending_verifier',
    nextAction: 'prepare_handoff',
    opId: null,
    reasonCode,
    choices: [],
    facts: {},
    artifacts: {},
    trust,
    result: { kind: 'pending_verifier', success: false },
    userMessage,
  });
  const choicesFor = (label: string): UiChoice[] => [{ id: 'c1', label }];
  const loadedPrefs = prefs === null ? await readHandoffPrefs(options.env !== undefined ? { env: options.env } : {}) : prefs;
  const verdict = evaluatePreference(target, loadedPrefs, options);
  if (verdict.kind === 'reason') {
    const askUser = verdict.reasonCode === 'HANDOFF_PREFS_MISSING' ? ASK_ONCE : null;
    const envelopeReason: HandoffEnvelopeReason =
      verdict.reasonCode === 'HANDOFF_PREFS_INVALID' ? 'POLICY_REFUSED' : verdict.reasonCode;
    const userMessage =
      askUser !== null
        ? 'No handoff model preference is stored for this worktree. Choose one concrete local model once from the local model picker; the packet is already emitted.'
        : USER_MESSAGE;
    return resultOf(makeEnvelope(envelopeReason, userMessage), {
      reasonCode: verdict.reasonCode,
      cardParams: null,
      status: verdict.status,
      fallback: null,
      askUser,
    });
  }
  const model = verdict.model;
  if (!packetRefBoundToTarget(target)) {
    // The sealed packet reference belongs to another run/round: refuse before building anything.
    assertCanonicalPacketRef(target);
  }
  if (!packetRefValid(target)) {
    // Incomplete sealed packet (missing digest): no card; manual fallback keeps the run waiting.
    const fallback = buildManualFreshChatFallback(
      { ...target, preferredModel: model },
      { status: 'packet_missing', platformReason: 'the sealed packet reference is incomplete' },
    );
    return resultOf(makeEnvelope('PRECONDITION_FAILED', USER_MESSAGE), {
      reasonCode: 'PRECONDITION_FAILED',
      cardParams: null,
      status: 'packet_missing',
      fallback,
      askUser: null,
    });
  }
  const prompt = buildHandoffPrompt(target, model);
  const label = `只读复核 · ${displayShortModel(model)}`;
  const cardParams: NativeCardButtonParams = { label, agent: HANDOFF_AGENT, model, prompt };
  if (options.sameChat === true) {
    // Same chat can only ever be a second opinion: no card, no review, no pass.
    return resultOf({ ...makeEnvelope('SAME_CHAT', 'Same-chat reply is only a second opinion; it is not a recorded review.'), choices: choicesFor(label) }, {
      reasonCode: 'SAME_CHAT',
      cardParams: null,
      status: 'same_chat',
      fallback: sameChatFallback(target, model, prompt),
      askUser: null,
    });
  }
  if (options.platformDenial !== undefined) {
    const denial = options.platformDenial;
    const fallback = buildManualFreshChatFallback(
      { ...target, preferredModel: model },
      { status: denial, platformReason: `platform reported ${denial}` },
    );
    return resultOf({ ...makeEnvelope('POLICY_REFUSED', USER_MESSAGE), choices: choicesFor(label) }, {
      reasonCode: 'NATIVE_CARD_DISABLED',
      cardParams: null,
      status: denial,
      fallback,
      askUser: null,
    });
  }
  // Options can only close the card, never open it while P1 is BLOCKED.
  const cardAvailable = isNativeHandoffCardAvailable({
    ...(options.nativeCardEnabled !== undefined ? { nativeCardEnabled: options.nativeCardEnabled } : {}),
    ...(options.enableNativeCard !== undefined ? { nativeCardEnabled: options.enableNativeCard } : {}),
    ...(options.p1Decision !== undefined ? { p1Decision: options.p1Decision } : {}),
  });
  if (!cardAvailable) {
    const fallback = buildManualFreshChatFallback(
      { ...target, preferredModel: model },
      { status: 'p1_blocked', platformReason: 'P1 feasibility is BLOCKED and the native card is disabled' },
    );
    return resultOf({ ...makeEnvelope('POLICY_REFUSED', USER_MESSAGE), choices: choicesFor(label) }, {
      reasonCode: 'NATIVE_CARD_DISABLED',
      cardParams,
      status: 'disabled_p1_blocked',
      fallback,
      askUser: null,
    });
  }
  return resultOf({ ...makeEnvelope('WAITING_VERIFIER', USER_MESSAGE), choices: choicesFor(label) }, {
    reasonCode: 'WAITING_VERIFIER',
    cardParams,
    status: 'shown',
    fallback: null,
    askUser: null,
  });
}
