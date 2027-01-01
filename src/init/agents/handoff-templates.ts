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
  'You are opened in a fresh chat on a distinct model that differs from the implementer model.',
  'Never accept the same model or a same-chat run as independent review.',
  'You can only read and search: you cannot edit, execute, commit, delegate or write checkpoints.',
  'The model selection is made by the user in a new chat; this template pins no model and does not',
  'declare a model id.',
  '',
  '## Inputs (no paths need to be assembled by the user)',
  '- The sealed review packet (`packet.json`) under `.copilot-deliver/evidence/ui-v1/` for the cited run, round and final commit H.',
  '- The packet external SHA-256 (computed over the final sealed bytes; written outside `packet.json`).',
  '- The spec, the diff for H, test sources and the per-AC evidence attachment list.',
  '',
  '## Do not',
  '- Do not edit files, run shell commands, commit, open PRs or delegate (no subagents).',
  '- Do not accept a chat opinion, an omitted model or a same-model/same-chat run as review evidence.',
  '- Do not claim `independent_pass`; the run stays `pending_verifier` until a verifiable receipt exists.',
  '',
  '## Report format',
  'For every acceptance criterion (AC) in the packet:',
  '- `AC-N` and its mode (ui/logic);',
  '- whether the cited evidence is present, current for H and sufficiently asserted;',
  '- `Risk:` what could still break;',
  '- `Rollback:` how to revert safely (revert the commit; re-run frozen gates);',
  '- `Unverified:` anything missing or unproven;',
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
  'unverified items and file:line fixes. You are read-only. Do not use subagents. The run remains',
  '`pending_verifier`; this reply is a chat opinion, not a recorded review or pass.',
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
