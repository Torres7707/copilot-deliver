import { describe, expect, it } from 'vitest';
import {
  HANDOFF_AGENT_ASSET,
  HANDOFF_PROMPT_ASSET,
  HANDOFF_TEMPLATE_ASSETS,
  HANDOFF_VERIFIER_AGENT_NAME,
  HANDOFF_VERIFIER_AGENT_TEMPLATE_PATH,
  HANDOFF_VERIFIER_PROMPT_PATH,
  assertHandoffTemplateIdentityHonest,
  assertHandoffTemplatePortable,
  buildHandoffAgentTemplate,
  buildHandoffPromptTemplate,
  buildHandoffTemplateAssets,
  findHandoffTemplateIdentityPresuppositions,
  findPinnedModelFields,
  hasLegacyHandoffFields,
} from '../../src/init/agents/handoff-templates.js';
import { NATIVE_CARD_BUTTON_PARAMS_FIELDS } from '../../src/ui/handoff.js';

// Every plausible concrete personal model id that must never appear in a shipped template.
const PERSONAL_MODELS = [
  /gpt-5/i,
  /gpt-4/i,
  /claude-(sonnet|opus|haiku)/i,
  /gemini-\d/i,
  /o[134]-mini/i,
  /copilot\/gpt/i,
  /anthropic\.claude/i,
];
const ALL_TEMPLATE_TEXT = [HANDOFF_AGENT_ASSET.content, HANDOFF_PROMPT_ASSET.content].join('\n');

describe('T14 handoff templates: portable asset module (not registered here)', () => {
  it('exports agent and prompt assets under .github/agents with the verifier agent name', () => {
    expect(HANDOFF_AGENT_ASSET.path).toBe(HANDOFF_VERIFIER_AGENT_TEMPLATE_PATH);
    expect(HANDOFF_PROMPT_ASSET.path).toBe(HANDOFF_VERIFIER_PROMPT_PATH);
    expect(HANDOFF_VERIFIER_AGENT_TEMPLATE_PATH).toBe('.github/agents/deliver-verifier.agent.md');
    expect(HANDOFF_VERIFIER_PROMPT_PATH).toBe('.github/prompts/deliver-verifier.prompt.md');
    expect(HANDOFF_VERIFIER_AGENT_NAME).toBe('deliver-verifier');
    expect(HANDOFF_TEMPLATE_ASSETS.map((asset) => asset.path)).toEqual([
      HANDOFF_VERIFIER_AGENT_TEMPLATE_PATH,
      HANDOFF_VERIFIER_PROMPT_PATH,
    ]);
    expect(buildHandoffAgentTemplate()).toBe(HANDOFF_AGENT_ASSET.content);
    expect(buildHandoffPromptTemplate()).toBe(HANDOFF_PROMPT_ASSET.content);
    expect(buildHandoffTemplateAssets().map((asset) => asset.path)).toEqual(
      HANDOFF_TEMPLATE_ASSETS.map((asset) => asset.path),
    );
  });

  it('agent frontmatter is a read-only verifier with no personal or pinned model', () => {
    const content = HANDOFF_AGENT_ASSET.content;
    const frontmatter = content.split('---')[1] ?? '';
    expect(content.startsWith('---\n')).toBe(true);
    expect(frontmatter).toContain('name: deliver-verifier');
    expect(frontmatter).toMatch(/^model-policy: required$/m);
    expect(frontmatter).toMatch(/^tools: \[read, search\]$/m);
    expect(frontmatter).toMatch(/^strict-tools-list: true$/m);
    expect(frontmatter).toMatch(/^handoffs: \[\]$/m);
    expect(findPinnedModelFields(content)).toEqual([]);
    expect(hasLegacyHandoffFields(content)).toBe(false);
    for (const pattern of PERSONAL_MODELS) {
      expect(ALL_TEMPLATE_TEXT).not.toMatch(pattern);
    }
  });

  it('keeps the native handoff button closed: no handoffs list, no send:false translation', () => {
    const content = HANDOFF_AGENT_ASSET.content;
    expect(hasLegacyHandoffFields('---\nhandoffs:\n  - label: x\n    agent: deliver-verifier\n    send: false\n---\n')).toBe(true);
    expect(hasLegacyHandoffFields('---\nhandoffs:\n  - label: x\n    send: false\n---\n')).toBe(true);
    expect(content).not.toMatch(/^\s*-?\s*send:\s*(false|true)\s*$/m);
    expect(content).not.toMatch(/^handoffs:\s*\n\s+-/m);
    expect(findPinnedModelFields('---\nmodel: vendor-b/model-2\n---\n')).toEqual(['model']);
    expect(findPinnedModelFields('---\nmodel-policy: required\n---\n')).toEqual([]);
    expect(findPinnedModelFields('---\n  model : "x"\n---\n')).toEqual(['model']);
    expect(findPinnedModelFields('Explain which model reviewed it.')).toEqual([]);
  });

  it('verifier contract: read-only, cannot edit/execute/commit/delegate, no self-report APPROVE on same model', () => {
    const content = HANDOFF_AGENT_ASSET.content;
    expect(content).toMatch(/read-only/i);
    expect(content).toMatch(/cannot edit|do not edit|never edit/i);
    expect(content).toMatch(/commit/i);
    expect(content).toMatch(/subagent|delegate/i);
    expect(content).toMatch(/same model|different model|distinct model/i);
  });

  it('reports per AC: risk, rollback, missing evidence and file:line fixes', () => {
    const content = HANDOFF_AGENT_ASSET.content;
    for (const term of ['AC', 'Risk', 'Rollback', 'Unverified', 'file:line']) {
      expect(content).toMatch(new RegExp(term, 'i'));
    }
    expect(content).toContain('.copilot-deliver/evidence/ui-v1/');
    expect(content).toMatch(/pending_verifier/);
    expect(content).toMatch(/chat opinion/i);
  });

  it('prompt template cites run/round/H/packet ref and external digest without pinned model', () => {
    const prompt = HANDOFF_PROMPT_ASSET.content;
    expect(prompt).toContain('{{runId}}');
    expect(prompt).toContain('{{round}}');
    expect(prompt).toContain('{{commitSha}}');
    expect(prompt).toContain('{{packetPath}}');
    expect(prompt).toContain('{{packetSha256}}');
    expect(prompt).not.toMatch(/\$\{/);
    expect(prompt).toContain('.copilot-deliver/evidence/ui-v1/');
    expect(findPinnedModelFields(prompt)).toEqual([]);
    expect(hasLegacyHandoffFields(prompt)).toBe(false);
  });

  it('template is portable: no home paths, secrets, absolute paths, or handoff params', () => {
    const violations = assertHandoffTemplatePortable(HANDOFF_TEMPLATE_ASSETS);
    expect(violations).toEqual([]);
    expect(ALL_TEMPLATE_TEXT).not.toMatch(/\/Users\/|\/home\/|C:\\\\|~\/\.copilot-deliver/);
    expect(ALL_TEMPLATE_TEXT).not.toMatch(/ui-prefs\.json|trust\.json|trusted-specs\.json/);
    expect(assertHandoffTemplatePortable([{ path: 'x.md', content: 'see /Users/someone/model\n' }])).toEqual([
      expect.stringContaining('absolute home path'),
    ]);
    expect(assertHandoffTemplatePortable([{ path: 'x.md', content: 'model: gpt-5\n' }])).toEqual([
      expect.stringContaining('model'),
    ]);
    expect(assertHandoffTemplatePortable([{ path: 'x.md', content: 'send: false\n' }])).toEqual([
      expect.stringContaining('send'),
    ]);
    expect(assertHandoffTemplatePortable([{ path: 'x.md', content: 'prompt with sk-abcdefghijklmnopqrstuvwx\n' }])).toEqual([
      expect.stringContaining('secret'),
    ]);
  });

  it('button params stay limited to label/agent/model/prompt', () => {
    expect([...NATIVE_CARD_BUTTON_PARAMS_FIELDS]).toEqual(['label', 'agent', 'model', 'prompt']);
  });
});

describe('T14 handoff templates: identity honesty and packet-digest gating', () => {
  it('never presupposes a proven model, a fresh chat or enforced permissions', () => {
    expect(ALL_TEMPLATE_TEXT).not.toMatch(/you are opened in a fresh chat/i);
    expect(ALL_TEMPLATE_TEXT).not.toMatch(/you are running on a distinct model/i);
    expect(findHandoffTemplateIdentityPresuppositions(ALL_TEMPLATE_TEXT)).toEqual([]);
    expect(assertHandoffTemplateIdentityHonest(HANDOFF_TEMPLATE_ASSETS)).toEqual([]);

    const content = HANDOFF_AGENT_ASSET.content;
    expect(content).toMatch(/unverified/i);
    expect(content).toMatch(/not proof of a/i);
    expect(content).toMatch(/never conclude/i);
    expect(content).toMatch(/permission/i);
  });

  it('declares the model identity unverified and never treats a preference as a distinct model', () => {
    const content = HANDOFF_AGENT_ASSET.content;
    expect(content).toMatch(/model id, chat freshness and enforced/i);
    expect(content).toMatch(/prefer/i);
    expect(content).toMatch(/infer a distinct model from a preference/i);
    expect(HANDOFF_PROMPT_ASSET.content).toMatch(/not proof of a distinct model/i);
  });

  it('gates the review on reading the ignored packet and validating its digest', () => {
    const content = HANDOFF_AGENT_ASSET.content;
    expect(content).toMatch(/ignored/i);
    expect(content).toMatch(/packet cannot be read/i);
    expect(content).toMatch(/digest/i);
    expect(content).toMatch(/unverified: packet unreadable/i);
    expect(content).toMatch(/unverified: packet digest mismatch/i);
    expect(content).toMatch(/stop the review/i);
    expect(content).toMatch(/report no pass/i);
    expect(HANDOFF_PROMPT_ASSET.content).toMatch(/does not match the digest above/i);
    expect(HANDOFF_PROMPT_ASSET.content).toMatch(/report every acceptance criterion as unverified/i);
  });

  it('flags a template that asserts a distinct model, a fresh chat or a verified identity', () => {
    expect(findHandoffTemplateIdentityPresuppositions('You are opened in a fresh chat on a distinct model.')).not.toEqual([]);
    expect(findHandoffTemplateIdentityPresuppositions('You are running on a different model than the implementer.')).not.toEqual([]);
    expect(findHandoffTemplateIdentityPresuppositions('This is a fresh chat on another model.')).not.toEqual([]);
    expect(findHandoffTemplateIdentityPresuppositions('Model identity is unverified until proven.')).toEqual([]);

    const violations = assertHandoffTemplateIdentityHonest([
      { path: 'x.md', content: 'You are opened in a fresh chat on a distinct model.' },
    ]);
    expect(violations).not.toEqual([]);
    expect(violations[0]).toContain('x.md');

    // A template that never states the unverified state is refused as well.
    const silent = assertHandoffTemplateIdentityHonest([{ path: 'y.md', content: 'read-only reviewer' }]);
    expect(silent).not.toEqual([]);
    expect(silent[0]).toContain('unverified');
  });
});
