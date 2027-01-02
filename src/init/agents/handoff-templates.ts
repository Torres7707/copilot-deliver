/**
 * Handoff-specific agent/prompt assets for T16 (init/registration). This module only exports
 * assets; it is not registered anywhere by T14. No personal model is ever written into a template.
 */
export const HANDOFF_VERIFIER_AGENT_NAME = 'deliver-verifier' as const;
export const HANDOFF_VERIFIER_AGENT_TEMPLATE_PATH = '.github/agents/deliver-verifier.agent.md' as const;
export const HANDOFF_VERIFIER_PROMPT_PATH = '.github/prompts/deliver-verifier.prompt.md' as const;
/** Relative packet location written into the verifier asset (never a home path). */
export const HANDOFF_PACKET_ASSET_PREFIX = '.copilot-deliver/evidence/ui-v1/' as const;

export interface HandoffTemplateAsset {
  path: string;
  content: string;
}

const VERIFIER_AGENT_LINES: readonly string[] = [
  '---',
  `name: ${HANDOFF_VERIFIER_AGENT_NAME}`,
  'description: Independent read-only verifier for a sealed copilot-deliver review packet. Reports per-AC risk, rollback and unverified items; never edits or approves.',
  'tools: [read, search]',
  'strict-tools-list: true',
  'model-policy: required',
  'handoffs: []',
  '---',
  '',
  '# Read-Only Review Verifier',
  '',
  'You are the read-only verifier for a sealed copilot-deliver review packet.',
  '',
  '## Identity: unverified until proven',
  '- This prompt proves nothing about which model you run on, whether this chat is fresh, or',
  '  whether the runtime enforces read-only permissions. Model id, chat freshness and enforced',
  '  permissions are UNVERIFIED until the evidence you can read proves them.',
  '- A saved user preference, a handoff request, an agent name or this prompt is not proof of a',
  '  distinct model: never conclude from a preference alone that you differ from the implementer',
  '  model. Report the model identity as unverified instead.',
  '- If the model, the chat or the enforced permissions cannot be confirmed from what you can',
  '  read, say so explicitly in the report and do not present the review as independent.',
  '',
  '## Packet intake: the packet is ignored state, not a committed file',
  '- The sealed packet lives under `.copilot-deliver/evidence/ui-v1/`; it may be absent, ignored',
  '  by git, unreadable or truncated.',
  '- Read the packet and compute the SHA-256 over its sealed bytes before reviewing anything.',
  '- If the packet cannot be read, or its digest cannot be computed or does not match the external',
  '  SHA-256 you were given, stop the review: report every acceptance criterion as',
  '  `Unverified: packet unreadable` or `Unverified: packet digest mismatch`, report no pass, and',
  '  do not continue with the remaining criteria.',
  '- Never rebuild the packet from the diff, from memory or from a chat opinion.',
  '',
  '## Read-only contract',
  '- Your intended capability set is read and search only: do not edit, execute, commit,',
  '  delegate to subagents or write checkpoints.',
  '- Whether that restriction is actually enforced is unverified as well: a denied write does',
  '  not prove the model or the chat are distinct.',
  '- Never accept the same model or a same-chat run as independent review.',
  '',
  '## Inputs (no paths need to be assembled by the user)',
  '- The sealed review packet (`packet.json`) under `.copilot-deliver/evidence/ui-v1/` for the cited run, round and final commit H.',
  '- The packet external SHA-256 (computed over the final sealed bytes; written outside `packet.json`).',
  '- The spec, the diff for H, test sources and the per-AC evidence attachment list.',
  '',
  '## Do not',
  '- Do not edit files, run shell commands, commit, open PRs or delegate (no subagents).',
  '- Do not accept a chat opinion, an omitted model or a same-model/same-chat run as review evidence.',
  '- Do not infer a distinct model from a preference, a handoff request or this prompt; report it',
  '  as unverified instead.',
  '- Do not claim `independent_pass`; the run stays `pending_verifier` until a verifiable receipt exists.',
  '',
  '## Report format',
  'For every acceptance criterion (AC) in the packet:',
  '- `AC-N` and its mode (ui/logic);',
  '- whether the cited evidence is present, current for H and sufficiently asserted;',
  '- `Risk:` what could still break;',
  '- `Rollback:` how to revert safely (revert the commit; re-run frozen gates);',
  '- `Unverified:` anything missing or unproven;',
  '- the model identity, the chat freshness and the enforced permission set, each reported as',
  '  unverified unless you can prove it from what you read;',
  '- fixes as `file:line` locations.',
  '',
  'Close with overall findings. Your reply is a chat opinion and review input only: it never',
  'updates persisted state. A verifier verdict is only consumed through a verified receipt adapter,',
  'which is unavailable while identity is unproven; chat opinions may only trigger `request_repair`.',
  '',
];

const VERIFIER_PROMPT_LINES: readonly string[] = [
  'Read-only review of the sealed copilot-deliver packet.',
  '- run: {{runId}}',
  '- round: {{round}}',
  '- final commit H: {{commitSha}}',
  '- packet: {{packetPath}}',
  '- packet external SHA-256: {{packetSha256}}',
  '',
  'Open the packet under `.copilot-deliver/evidence/ui-v1/` and report, per AC, risk, rollback,',
  'unverified items and file:line fixes. Be read-only: use read and search only. Do not use',
  'subagents. The run remains `pending_verifier`; this reply is a chat opinion, not a recorded',
  'review or pass.',
  'If the packet cannot be read, or its SHA-256 does not match the digest above, stop the review:',
  'report every acceptance criterion as unverified and report no pass.',
  'This prompt does not prove which model or chat you are running in: report the model identity as',
  'unverified, and a preference is not proof of a distinct model.',
  '',
];

export const HANDOFF_AGENT_ASSET: HandoffTemplateAsset = {
  path: HANDOFF_VERIFIER_AGENT_TEMPLATE_PATH,
  content: VERIFIER_AGENT_LINES.join('\n'),
};

export const HANDOFF_PROMPT_ASSET: HandoffTemplateAsset = {
  path: HANDOFF_VERIFIER_PROMPT_PATH,
  content: VERIFIER_PROMPT_LINES.join('\n'),
};

export const HANDOFF_TEMPLATE_ASSETS: readonly HandoffTemplateAsset[] = [
  HANDOFF_AGENT_ASSET,
  HANDOFF_PROMPT_ASSET,
];

/** Placeholder names the T15/T16 prompt renderer substitutes from the sealed target. */
export const HANDOFF_PROMPT_PLACEHOLDERS = ['runId', 'round', 'commitSha', 'packetPath', 'packetSha256'] as const;

export function buildHandoffAgentTemplate(): string {
  return HANDOFF_AGENT_ASSET.content;
}

export function buildHandoffPromptTemplate(): string {
  return HANDOFF_PROMPT_ASSET.content;
}

export function buildHandoffTemplateAssets(): HandoffTemplateAsset[] {
  return HANDOFF_TEMPLATE_ASSETS.map((asset) => ({ ...asset }));
}

// ---------------------------------------------------------------------------
// Templates must stay portable: no personal model, no legacy handoff fields, no secrets/paths
// ---------------------------------------------------------------------------

const FRONTMATTER_MODEL_LINE = /^\s*model\s*:/;
const LEGACY_SEND_LINE = /^\s*(\s*-\s*)?send\s*:\s*(false|true)\s*$/;
const LEGACY_HANDOFFS_LIST = /^handoffs\s*:\s*\n\s*-\s/m;
const SECRET_PATTERN = /\{\{\s*[A-Za-z0-9_]*(KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*\s*\}\}|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}/i;
const HOME_PATH_PATTERN = /\/Users\/|\/home\/|[A-Za-z]:\\\\|~\/\.copilot-deliver/;
const PREFS_FILE_PATTERN = /ui-prefs\.json|trust\.json|trusted-specs\.json/;
const PERSONAL_MODEL_PATTERNS = [
  /gpt-5/i,
  /gpt-4/i,
  /claude-(sonnet|opus|haiku)/i,
  /gemini-\d/i,
  /\bo[134]-mini\b/i,
];

function frontmatterOf(content: string): string {
  if (!content.startsWith('---\n')) {
    return '';
  }
  const end = content.indexOf('\n---', 4);
  return end === -1 ? '' : content.slice(4, end);
}

/** Finds pinned `model:` frontmatter fields. `model-policy` and prose are not pinned models. */
export function findPinnedModelFields(content: string): string[] {
  const hits: string[] = [];
  for (const line of frontmatterOf(content).split('\n')) {
    if (FRONTMATTER_MODEL_LINE.test(line) && !/^\s*model-policy\s*:/.test(line)) {
      hits.push('model');
    }
  }
  return hits;
}

/** Detects legacy `handoffs` list / `send: false` translation fields that must not be carried over. */
export function hasLegacyHandoffFields(content: string): boolean {
  if (LEGACY_HANDOFFS_LIST.test(content)) {
    return true;
  }
  return content.split('\n').some((line) => LEGACY_SEND_LINE.test(line));
}

/** Returns human-readable violations; an empty list means the templates are portable. */
export function assertHandoffTemplatePortable(assets: readonly HandoffTemplateAsset[]): string[] {
  const violations: string[] = [];
  for (const asset of assets) {
    if (findPinnedModelFields(asset.content).length > 0) {
      violations.push(`${asset.path}: pinned model field`);
    }
    if (hasLegacyHandoffFields(asset.content)) {
      violations.push(`${asset.path}: legacy handoff send/handoffs field`);
    }
    if (HOME_PATH_PATTERN.test(asset.content)) {
      violations.push(`${asset.path}: absolute home path`);
    }
    if (PREFS_FILE_PATTERN.test(asset.content)) {
      violations.push(`${asset.path}: references a prefs/trust file`);
    }
    if (SECRET_PATTERN.test(asset.content)) {
      violations.push(`${asset.path}: possible secret placeholder`);
    }
    for (const pattern of PERSONAL_MODEL_PATTERNS) {
      if (pattern.test(asset.content)) {
        violations.push(`${asset.path}: personal model id (${pattern.source})`);
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Identity honesty: a template may never assert a model, chat or permission state
// that the run has not proven. Everything it cannot show stays explicitly unverified.
// ---------------------------------------------------------------------------

/** Phrasings that state as fact what only the runtime can prove. */
const IDENTITY_PRESUPPOSITION_PATTERNS: readonly RegExp[] = [
  /you are opened in a fresh chat/i,
  /you have been opened in a fresh chat/i,
  /you are running on a distinct model/i,
  /you are running on a different model/i,
  /you are on a distinct model/i,
  /you are on a different model/i,
  /you are a distinct model/i,
  /you are a different model/i,
  /your model is (?:distinct|different)/i,
  /this is a fresh chat/i,
];

/** Returns the presupposition patterns found in `content`; an empty list means there are none. */
export function findHandoffTemplateIdentityPresuppositions(content: string): string[] {
  return IDENTITY_PRESUPPOSITION_PATTERNS.filter((pattern) => pattern.test(content)).map((pattern) => pattern.source);
}

/**
 * Returns human-readable violations; an empty list means the template declares its identity as
 * unverified instead of asserting a proven model, chat or permission state.
 */
export function assertHandoffTemplateIdentityHonest(assets: readonly HandoffTemplateAsset[]): string[] {
  const violations: string[] = [];
  for (const asset of assets) {
    for (const source of findHandoffTemplateIdentityPresuppositions(asset.content)) {
      violations.push(`${asset.path}: presupposes unproven model/chat identity (${source})`);
    }
    if (!/unverified/i.test(asset.content)) {
      violations.push(`${asset.path}: does not declare the unverified identity state`);
    }
  }
  return violations;
}
