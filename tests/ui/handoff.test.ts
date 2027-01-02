import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UiEnvelopeSchema, UiProtocolError, uiExitCodeForEnvelope } from '../../src/ui/protocol.js';
import { P1_HANDOFF_DECISION, P2_IDENTITY_DECISION } from '../../src/ui/review-policy.js';
import {
  HANDOFF_AGENT,
  HANDOFF_HOME_ENV,
  HANDOFF_PREFS_FILE_VERSION,
  HANDOFF_PREFS_RELATIVE_PATH,
  HandoffPrefsSchema,
  HandoffResultSchema,
  NATIVE_CARD_BUTTON_PARAMS_FIELDS,
  assertNoHandoffParamsInPacket,
  buildHandoffApi,
  buildManualFreshChatFallback,
  buildSealedHandoffTarget,
  findHandoffArtifactsInPacket,
  isNativeHandoffCardAvailable,
  parseHandoffPrefs,
  readHandoffPrefs,
  resolveHandoff,
  resolveHandoffPrefsHome,
  resolveHandoffTarget,
  saveHandoffPrefs,
  type HandoffPrefs,
  type HandoffResolveInput,
} from '../../src/ui/handoff.js';

const SCOPE = 's-3f2a9c1d8e7b6a50';
const RUN_ID = 'run-01JABCDEFGH';
const WORKTREE_KEY = 'w-cf5df045f23884b9';
const COMMIT = 'a1'.repeat(20);
const PACKET_SHA = 'c'.repeat(64);
const PACKET_REL = `.copilot-deliver/evidence/ui-v1/${SCOPE}/${RUN_ID}/round-2/packet.json`;

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  // Only temp dirs are removed; the real user HOME is never read or written by these tests.
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function sealedInput(overrides?: Partial<HandoffResolveInput>): HandoffResolveInput {
  return {
    worktreeKey: WORKTREE_KEY,
    runId: RUN_ID,
    scope: SCOPE,
    round: 2,
    commitSha: COMMIT,
    packet: { path: PACKET_REL, sha256: PACKET_SHA },
    implementerModels: ['Vendor-A/Model-1'],
    ...(overrides ?? {}),
  };
}

function prefsWith(model: string, agent = HANDOFF_AGENT): HandoffPrefs {
  return {
    version: HANDOFF_PREFS_FILE_VERSION,
    projects: { [WORKTREE_KEY]: { handoff: { agent, model } } },
  };
}

async function expectHandoffError(fn: () => unknown, reasonCode: string, exitCode?: number): Promise<UiProtocolError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const protocolError = err as UiProtocolError;
    expect(protocolError.reasonCode).toBe(reasonCode);
    if (exitCode !== undefined) {
      expect(protocolError.exitCode).toBe(exitCode);
    }
    return protocolError;
  }
  throw new Error(`Expected UiProtocolError(${reasonCode}) but no error was thrown`);
}

describe('T14 handoff: concrete distinct model preference resolves a transient target', async () => {
  it('builds card params transiently from a distinct concrete local model preference', async () => {
    const result = await resolveHandoff(sealedInput(), prefsWith('Vendor-B/Model-2'));
    const card = result.cardParams;
    expect(card).not.toBeNull();
    expect(card?.agent).toBe('deliver-verifier');
    expect(card?.model).toBe('Vendor-B/Model-2');
    expect(card?.label).toContain('B');
    expect(card?.label).toMatch(/只读复核/);
    expect(card?.prompt).toContain(RUN_ID);
    expect(card?.prompt).toMatch(/Round: 2/);
    expect(card?.prompt).toContain(COMMIT);
    expect(card?.prompt).toContain(PACKET_REL);
    expect(card?.prompt).toContain(PACKET_SHA);
    expect(card?.prompt).toMatch(/read-only/i);
    // Native card params: no old `send:false` translation and no omitted model.
    expect(card).not.toHaveProperty('send');
    expect((card?.model ?? '').length).toBeGreaterThan(0);
    // P1 BLOCKED: the card itself is never shown or sent; the reason says so honestly.
    expect(result.nativeCard.cardShown).toBe(false);
    expect(result.nativeCard.sent).toBe(false);
    expect(result.reasonCode).toBe('NATIVE_CARD_DISABLED');
    expect(result.phase).toBe('pending_verifier');
    expect(result.nextAction).toBe('prepare_handoff');
    expect(result.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(result.review.overall).toBe('pending');
    expect(result.review.modelIdentity).toBe('unknown');
    expect(result.review.receipt).toBe('missing');
    expect(result.trust.independentPassEnabled).toBe(false);
    HandoffResultSchema.parse(result);
  });

  it('keeps the native card disabled while P1 is BLOCKED and no flag can bypass it', async () => {
    expect(P1_HANDOFF_DECISION).toBe('BLOCKED');
    expect(P2_IDENTITY_DECISION).toBe('BLOCKED');
    expect(isNativeHandoffCardAvailable({})).toBe(false);
    expect(isNativeHandoffCardAvailable({ p1Decision: 'PASS' })).toBe(false);
    expect(isNativeHandoffCardAvailable({ nativeCardEnabled: true })).toBe(false);

    const input = sealedInput();
    const prefs = prefsWith('Vendor-B/Model-2');
    const base = await resolveHandoff(input, prefs);
    for (const flag of [
      { nativeCardEnabled: true },
      { enableNativeCard: true },
      { p1Decision: 'PASS' as const },
      { nativeCardEnabled: true, p1Decision: 'PASS' as const },
    ]) {
      const bypassed = await resolveHandoff(input, prefs, flag);
      expect(bypassed.nativeCard.cardShown).toBe(false);
      expect(bypassed.nativeCard.status).toBe('disabled_p1_blocked');
      expect(bypassed.reasonCode).toBe('NATIVE_CARD_DISABLED');
      expect(bypassed.reasonCode).toBe(base.reasonCode);
      // The transient parameters are identical; only the card is not shown.
      expect(bypassed.cardParams).toEqual(base.cardParams);
      expect(bypassed.delivery).toEqual(base.delivery);
    }
  });

  it('returns the same transient target for T15/T16 and exposes the API metadata', async () => {
    const target = await resolveHandoffTarget(sealedInput(), prefsWith('Vendor-B/Model-2'));
    expect(target.target?.model).toBe('Vendor-B/Model-2');
    expect(target.target?.agent).toBe('deliver-verifier');
    expect(target.target?.prompt).toContain(PACKET_SHA);
    const api = buildHandoffApi();
    expect(api.nativeCardEnabled).toBe(false);
    expect(api.manualFreshChat).toBe(true);
    expect(api.p1Decision).toBe('BLOCKED');

    expect(buildHandoffApi().resolveHandoff).toBe(resolveHandoff);
  });

  it('locks the transient card params to label/agent/model/prompt only', async () => {
    expect([...NATIVE_CARD_BUTTON_PARAMS_FIELDS]).toEqual(['label', 'agent', 'model', 'prompt']);
    const result = await resolveHandoff(sealedInput(), prefsWith('Vendor-B/Model-2'));
    expect(Object.keys(result.cardParams ?? {}).sort()).toEqual(['agent', 'label', 'model', 'prompt']);
  });
});

describe('T14 handoff: omitted, ambiguous, dynamic and same model never produce card params', () => {
  it('missing preference entry asks once and produces no card params', async () => {
    const result = await resolveHandoff(sealedInput(), { version: 1, projects: {} });
    expect(result.cardParams).toBeNull();
    expect(result.nativeCard.cardShown).toBe(false);
    expect(result.nativeCard.status).toBe('missing_preference');
    expect(result.reasonCode).toBe('HANDOFF_PREFS_MISSING');
    expect(result.fallback).toBeNull();
    expect(result.askUser).toEqual({
      kind: 'ask_once',
      prompt: 'handoff.missingPref',
      options: ['local_model_picker'],
    });
  });

  it('omitted model (product-forbidden: platform inherits current model) produces no card', async () => {
    const prefs = {
      version: 1,
      projects: { [WORKTREE_KEY]: { handoff: { agent: HANDOFF_AGENT } } },
    };
    const result = await resolveHandoff(sealedInput(), prefs as unknown as HandoffPrefs);
    expect(result.cardParams).toBeNull();
    expect(result.nativeCard.cardShown).toBe(false);
    expect(result.nativeCard.status).toBe('omitted_model');
    expect(result.reasonCode).toBe('MODEL_OMITTED');
    expect(result.fallback).toBeNull();
    expect(result.delivery.sent).toBe(false);
  });

  it.each([
    ['Auto', 'Auto'],
    ['auto', 'auto'],
    ['Fusion', 'Fusion'],
    ['dynamic routing', 'dynamic routing'],
    ['empty', '   '],
    ['wildcard', 'vendor/*'],
  ])('non-concrete model (%s) produces no card params', async (_name, model) => {
    const result = await resolveHandoff(sealedInput(), prefsWith(model));
    expect(result.cardParams).toBeNull();
    expect(result.nativeCard.status).toBe('omitted_model');
    expect(result.reasonCode).toBe('MODEL_OMITTED');
  });

  it.each([
    ['vendor-a/model-1', ['Vendor-A/Model-1']],
    ['VENDOR-A / Model-1', ['vendor-a/model-1', 'vendor-c/model-3']],
  ])('same model %s (normalized) produces no card params and exits 0', async (model, implementers) => {
    const result = await resolveHandoff(sealedInput({ implementerModels: implementers }), prefsWith(model));
    expect(result.cardParams).toBeNull();
    expect(result.nativeCard.status).toBe('same_model');
    expect(result.reasonCode).toBe('SAME_MODEL');
    expect(result.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(uiExitCodeForEnvelope(result.envelope as unknown as Parameters<typeof uiExitCodeForEnvelope>[0])).toBe(0);
    expect(result.envelope.reasonCode).toBe('SAME_MODEL');
  });

  it.each([
    'Vendor-B/Model-2, Vendor-C/Model-3',
    'Vendor-B/Model-2 | Vendor-C/Model-3',
    'Vendor-B/Model-2; Vendor-C/Model-3',
  ])('rejects compound multi-model preference %s as MODEL_AMBIGUOUS', async (model) => {
    const result = await resolveHandoff(sealedInput(), prefsWith(model));
    expect(result.cardParams).toBeNull();
    expect(result.fallback).toBeNull();
    expect(result.nativeCard.status).toBe('ambiguous_model');
    expect(result.reasonCode).toBe('MODEL_AMBIGUOUS');
  });

  it('rejects a bare alias matching the implementer tail as SAME_MODEL', async () => {
    const result = await resolveHandoff(
      sealedInput({ implementerModels: ['Vendor-A/Model-1'] }),
      prefsWith('model-1'),
    );
    expect(result.reasonCode).toBe('SAME_MODEL');
    expect(result.nativeCard.status).toBe('same_model');
    expect(result.cardParams).toBeNull();
  });

  it('rejects an unresolved bare alias without availableModels as MODEL_AMBIGUOUS', async () => {
    const result = await resolveHandoff(
      sealedInput({ implementerModels: ['Vendor-A/Model-1'] }),
      prefsWith('model-2'),
    );
    expect(result.reasonCode).toBe('MODEL_AMBIGUOUS');
    expect(result.nativeCard.status).toBe('ambiguous_model');
    expect(result.cardParams).toBeNull();
    expect(result.fallback).toBeNull();
  });

  it('resolves a bare alias uniquely through availableModels to the canonical entry', async () => {
    const result = await resolveHandoff(
      sealedInput({ implementerModels: ['Vendor-A/Model-1'] }),
      prefsWith('model-2'),
      { availableModels: ['Vendor-B/Model-2', 'Vendor-C/Model-3'] },
    );
    expect(result.cardParams?.model).toBe('Vendor-B/Model-2');
    expect(result.reasonCode).toBe('NATIVE_CARD_DISABLED');
    expect(result.nativeCard.status).toBe('disabled_p1_blocked');
  });

  it('rejects an alias matching two catalog vendors as MODEL_AMBIGUOUS', async () => {
    const result = await resolveHandoff(
      sealedInput({ implementerModels: ['Vendor-A/Model-1'] }),
      prefsWith('model-2'),
      { availableModels: ['Vendor-B/Model-2', 'Vendor-C/Model-2'] },
    );
    expect(result.reasonCode).toBe('MODEL_AMBIGUOUS');
    expect(result.nativeCard.status).toBe('ambiguous_model');
    expect(result.cardParams).toBeNull();
    expect(result.fallback).toBeNull();
  });

  it('fails closed for an explicitly empty availableModels catalog', async () => {
    const result = await resolveHandoff(
      sealedInput(),
      prefsWith('Vendor-B/Model-2'),
      { availableModels: [] },
    );
    expect(result.cardParams).toBeNull();
    expect(result.fallback).toBeNull();
    expect(result.reasonCode).toBe('MODEL_OMITTED');
    expect(result.nativeCard.status).toBe('omitted_model');
  });

  it('fails closed when every availableModels entry is blank or non-concrete', async () => {
    const result = await resolveHandoff(
      sealedInput(),
      prefsWith('Vendor-B/Model-2'),
      { availableModels: ['   ', 'Auto'] },
    );
    expect(result.cardParams).toBeNull();
    expect(result.fallback).toBeNull();
    expect(result.reasonCode).toBe('MODEL_OMITTED');
    expect(result.nativeCard.status).toBe('omitted_model');
  });

  it('rejects ambiguous alias preferences instead of guessing', async () => {
    const prefs = {
      version: 1,
      projects: {
        [WORKTREE_KEY]: {
          handoff: { agent: HANDOFF_AGENT, model: 'model-2', candidates: ['model-2', 'vendor-a/model-2'] },
        },
      },
    };
    const result = await resolveHandoff(sealedInput(), prefs as unknown as HandoffPrefs);
    expect(result.cardParams).toBeNull();
    expect(result.reasonCode).toBe('MODEL_AMBIGUOUS');
    expect(result.nativeCard.status).toBe('ambiguous_model');
  });

  it('rejects an unexpected target agent and never silently rewrites it', async () => {
    const prefs = {
      version: 1,
      projects: {
        [WORKTREE_KEY]: {
          handoff: { agent: 'deliver', model: 'Vendor-B/Model-2' },
        },
      },
    };
    const result = await resolveHandoff(sealedInput(), prefs as unknown as HandoffPrefs);
    expect(result.cardParams).toBeNull();
    expect(result.nativeCard.status).toBe('unexpected_target');
    expect(result.reasonCode).toBe('HANDOFF_PREFS_INVALID');
    expect(result.envelope.reasonCode).toBe('POLICY_REFUSED');
    expect(result.fallback).toBeNull();
  });

  it('same chat is only a second opinion and never yields card params or a pass', async () => {
    const prefs = prefsWith('Vendor-B/Model-2');
    const input = sealedInput();
    const normal = await resolveHandoff(input, prefs);
    const same = await resolveHandoff(input, prefs, { sameChat: true });
    expect(same.cardParams).toBeNull();
    expect(same.nativeCard.status).toBe('same_chat');
    expect(same.reasonCode).toBe('SAME_CHAT');
    expect(same.review).toEqual(normal.review);
    expect(same.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(same.fallback?.mode).toBe('same_chat_second_opinion');
    expect(same.fallback?.action).toMatch(/second opinion/i);
    expect(same.fallback?.action).toMatch(/new chat/i);
    expect(same.envelope.result.kind).toBe('pending_verifier');
    expect(normal.cardParams?.model).toBe('Vendor-B/Model-2');
  });
});

describe('T14 handoff: P1 BLOCKED, policy denial and missing button fall back to manual fresh chat', () => {
  it('default P1 BLOCKED: no card shown, honest manual fresh-chat fallback with the distinct model', async () => {
    const result = await resolveHandoff(sealedInput(), prefsWith('Vendor-B/Model-2'));
    expect(result.nativeCard).toEqual({
      cardShown: false,
      sent: false,
      status: 'disabled_p1_blocked',
      reasonCode: 'NATIVE_CARD_DISABLED',
    });
    const fallback = result.fallback;
    expect(fallback).not.toBeNull();
    expect(fallback?.mode).toBe('manual_fresh_chat');
    expect(fallback?.status).toBe('p1_blocked');
    expect(fallback?.action).toContain('New Chat');
    expect(fallback?.action).toContain('deliver-verifier');
    expect(fallback?.action).toContain('Vendor-B/Model-2');
    expect(fallback?.userMessage).toMatch(/P1/);
    expect(fallback?.userMessage).toMatch(/BLOCKED/);
    // No user path/materials assembly: the handover text already cites everything.
    expect(fallback?.handover).toContain(RUN_ID);
    expect(fallback?.handover).toMatch(/Round: 2/);
    expect(fallback?.handover).toContain(COMMIT);
    expect(fallback?.handover).toContain(PACKET_REL);
    expect(fallback?.handover).toContain(PACKET_SHA);
    expect(result.reasonCode).toBe('NATIVE_CARD_DISABLED');
    // Envelope uses enumerated protocol reason codes: the card is closed by policy.
    expect(result.envelope.reasonCode).toBe('POLICY_REFUSED');
    const c1 = result.envelope.choices.find((choice) => choice.id === 'c1');
    expect(c1?.label).toMatch(/只读复核/);
    expect(c1?.label).toContain('B');
    expect(result.askUser).toBeNull();
  });

  it.each([
    ['no button', 'no_button', 'no_button'],
    ['policy denied', 'policy_denied', 'policy_denied'],
    ['tool denied', 'tool_denied', 'tool_denied'],
    ['model removed', 'model_removed', 'model_removed'],
  ] as const)('%s honestly degrades without sending anything', async (_name, denial, status) => {
    const input = sealedInput();
    const prefs = prefsWith('Vendor-B/Model-2');
    const base = await resolveHandoff(input, prefs);
    const degraded = await resolveHandoff(input, prefs, { platformDenial: denial, nativeCardEnabled: true });
    expect(degraded.delivery).toEqual(base.delivery);
    expect(degraded.delivery.sent).toBe(false);
    expect(degraded.cardParams).toBeNull();
    expect(degraded.nativeCard.status).toBe(status);
    expect(degraded.nativeCard.cardShown).toBe(false);
    expect(degraded.nativeCard.sent).toBe(false);
    expect(degraded.fallback?.mode).toBe('manual_fresh_chat');
    expect(degraded.fallback?.status).toBe(status);
    expect(degraded.reasonCode).toBe('NATIVE_CARD_DISABLED');
  });

  it('never sends automatically', async () => {
    const result = await resolveHandoff(sealedInput(), prefsWith('Vendor-B/Model-2'));
    expect(result.delivery).toEqual({ sent: false, autoSend: false });
    expect(result.nativeCard.sent).toBe(false);
  });

  it('builds a manual fallback from the sealed target with the same no-path handover', async () => {
    const target = buildSealedHandoffTarget(sealedInput(), 'Vendor-B/Model-2');
    const fallback = buildManualFreshChatFallback(target, {
      status: 'no_button',
      platformReason: 'request_agent_handoff is unavailable on this host',
    });
    expect(fallback.mode).toBe('manual_fresh_chat');
    expect(fallback.status).toBe('no_button');
    expect(fallback.platformReason).toContain('request_agent_handoff');
    expect(fallback.handover).toContain('Vendor-B/Model-2');
    expect(fallback.action).toContain('New Chat');
    expect(fallback.action).toContain('Vendor-B/Model-2');
  });
});

describe('T14 handoff: sealed packet values are consumed, validated and never mutated', () => {
  it('consumes exactly the sealed {runId,scope,round,commitSha,packet:{path,sha256}}', async () => {
    const target = buildSealedHandoffTarget(sealedInput());
    expect(target.runId).toBe(RUN_ID);
    expect(target.scope).toBe(SCOPE);
    expect(target.round).toBe(2);
    expect(target.commitSha).toBe(COMMIT);
    expect(target.packet).toEqual({ path: PACKET_REL, sha256: PACKET_SHA });
  });

  it('rejects a packet path with the wrong round or run and unsafe paths', async () => {
    await expectHandoffError(
      async () => resolveHandoff(
          sealedInput({
            packet: {
              path: `.copilot-deliver/evidence/ui-v1/${SCOPE}/${RUN_ID}/round-1/packet.json`,
              sha256: PACKET_SHA,
            },
          }),
          prefsWith('Vendor-B/Model-2'),
        ),
      'PRECONDITION_FAILED',
    );
    await expectHandoffError(
      async () => resolveHandoff(
          sealedInput({
            packet: {
              path: `.copilot-deliver/evidence/ui-v1/${SCOPE}/run-OTHER/round-2/packet.json`,
              sha256: PACKET_SHA,
            },
          }),
          prefsWith('Vendor-B/Model-2'),
        ),
      'PRECONDITION_FAILED',
    );
    await expectHandoffError(
      () => resolveHandoff(sealedInput({ packet: { path: `../${PACKET_REL}`, sha256: PACKET_SHA } }), prefsWith('Vendor-B/Model-2')),
      'UNSAFE_PATH',
    );
    await expectHandoffError(
      () => resolveHandoff(sealedInput({ commitSha: 'abc' }), prefsWith('Vendor-B/Model-2')),
      'INVALID_INPUT',
    );
    await expectHandoffError(
      () => resolveHandoff(sealedInput({ round: 0 }), prefsWith('Vendor-B/Model-2')),
      'INVALID_INPUT',
    );
  });

  it('falls back when the sealed packet reference is incomplete', async () => {
    const result = await resolveHandoff(
      sealedInput({ packet: { path: PACKET_REL, sha256: '' } }),
      prefsWith('Vendor-B/Model-2'),
    );
    expect(result.cardParams).toBeNull();
    expect(result.nativeCard.status).toBe('packet_missing');
    expect(result.fallback?.mode).toBe('manual_fresh_chat');
    expect(result.fallback?.status).toBe('packet_missing');
    expect(result.fallback?.handover).toContain(PACKET_REL);
    expect(result.reasonCode).toBe('PRECONDITION_FAILED');
  });

  it('leaves the packet bytes untouched and returns no persisted handoff params', async () => {
    const dir = await tempDir('t14-handoff-packet-');
    const packetFile = path.join(dir, 'packet.json');
    const packetBytes = `${JSON.stringify({ runId: RUN_ID, round: 2, commitSha: COMMIT, acs: [] })}\n`;
    await writeFile(packetFile, packetBytes, 'utf8');
    const input = sealedInput();
    const snapshot = JSON.stringify(input);
    const result = await resolveHandoff(input, prefsWith('Vendor-B/Model-2'));
    expect(JSON.stringify(input)).toBe(snapshot);
    await expect(readFile(packetFile, 'utf8')).resolves.toBe(packetBytes);
    expect(result.persisted).toEqual({});
    expect(result.envelope.facts).not.toHaveProperty('handoff');
    expect(result.envelope.artifacts).toEqual({});
    expect(findHandoffArtifactsInPacket(packetBytes)).toEqual([]);
    assertNoHandoffParamsInPacket(packetBytes);
  });

  it('detects handoff params leaked into a packet so registration can refuse', async () => {
    const leaked = JSON.stringify({
      runId: RUN_ID,
      handoff: { model: 'Vendor-B/Model-2', prompt: 'open packet', packetSha256: PACKET_SHA },
    });
    expect(findHandoffArtifactsInPacket(leaked)).toContain('handoff');
    await expectHandoffError(() => assertNoHandoffParamsInPacket(leaked), 'POLICY_FORBIDDEN_FIELD');
    const nested = JSON.stringify({ acs: [{ id: 'AC-1', handoffParams: { model: 'x' } }] });
    expect(findHandoffArtifactsInPacket(nested)).toContain('acs.0.handoffParams');
    await expectHandoffError(
      () => assertNoHandoffParamsInPacket(JSON.stringify({ card: { label: 'x', agent: 'deliver-verifier', model: 'm-1', prompt: 'y' } })),
      'POLICY_FORBIDDEN_FIELD',
    );
    expect(() => assertNoHandoffParamsInPacket('{"runId":"x","round":1}')).not.toThrow();
  });
});

describe('T14 handoff: user-side model-only prefs under ~ only', () => {
  it('stores model preferences only and rejects any trust anchor field', async () => {
    expect(HANDOFF_PREFS_RELATIVE_PATH).toBe(path.join('.copilot-deliver', 'ui-prefs.json'));
    const ok = parseHandoffPrefs(prefsWith('Vendor-B/Model-2'));
    expect(ok.projects[WORKTREE_KEY]?.handoff.model).toBe('Vendor-B/Model-2');
    for (const bad of [
      { version: 1, projects: {}, trustAnchor: true },
      {
        version: 1,
        projects: {
          [WORKTREE_KEY]: { handoff: { agent: HANDOFF_AGENT, model: 'm-1', reviewedCommit: COMMIT } },
        },
      },
      {
        version: 1,
        projects: {
          [WORKTREE_KEY]: { handoff: { agent: HANDOFF_AGENT, model: 'm-1' }, baseRef: 'refs/heads/main' },
        },
      },
      {
        version: 1,
        projects: {
          [WORKTREE_KEY]: { handoff: { agent: HANDOFF_AGENT, model: 'm-1', approved: true } },
        },
      },
    ]) {
      await expectHandoffError(() => HandoffPrefsSchema.parse(bad), 'POLICY_FORBIDDEN_FIELD');
      await expectHandoffError(() => parseHandoffPrefs(bad), 'POLICY_FORBIDDEN_FIELD');
    }
    await expectHandoffError(() => parseHandoffPrefs({ version: 2, projects: {} }), 'INVALID_INPUT');
  });

  it('reads and writes prefs only under HOME (temp HOME in tests), keyed by worktreeKey', async () => {
    const home = await tempDir('t14-handoff-home-');
    const cwd = await tempDir('t14-handoff-cwd-');
    const env = { HOME: home, [HANDOFF_HOME_ENV]: cwd };
    expect(resolveHandoffPrefsHome(env)).toBe(home);
    expect(resolveHandoffPrefsHome({ ...env, HOME: undefined })).toBeNull();
    await saveHandoffPrefs(prefsWith('Vendor-B/Model-2'), { env, homeDir: home });
    const file = path.join(home, '.copilot-deliver', 'ui-prefs.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(prefsWith('Vendor-B/Model-2'));
    expect(await readHandoffPrefs({ env })).toEqual(prefsWith('Vendor-B/Model-2'));
    // Nothing is written into the working directory (repo).
    await expect(readdirNames(cwd)).resolves.toEqual([]);

    // Two projects (worktreeKeys) coexist; a branch switch changes only scope, not the key.
    const otherKey = 'w-fedcba9876543210';
    const second = parseHandoffPrefs(await readFile(file, 'utf8'));
    second.projects[otherKey] = { handoff: { agent: HANDOFF_AGENT, model: 'Vendor-C/Model-3' } };
    await saveHandoffPrefs(second, { env, homeDir: home });
    const reread = await readHandoffPrefs({ env });
    expect(reread?.projects[WORKTREE_KEY]?.handoff.model).toBe('Vendor-B/Model-2');
    expect(reread?.projects[otherKey]?.handoff.model).toBe('Vendor-C/Model-3');
    expect((await readdirNames(path.join(home, '.copilot-deliver'))).sort()).toEqual(['ui-prefs.json']);
  });

  it('asks once when prefs are missing or corrupt instead of trusting them', async () => {
    const home = await tempDir('t14-handoff-home-');
    const env = { HOME: home, [HANDOFF_HOME_ENV]: home };
    expect(await readHandoffPrefs({ env })).toBeNull();
    const missing = await resolveHandoff(sealedInput(), null, { env });
    expect(missing.reasonCode).toBe('HANDOFF_PREFS_MISSING');
    expect(missing.askUser?.kind).toBe('ask_once');
    expect(missing.cardParams).toBeNull();

    const dir = path.join(home, '.copilot-deliver');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'ui-prefs.json'), '{not json', 'utf8');
    expect(await readHandoffPrefs({ env })).toBeNull();
    await expectHandoffError(() => parseHandoffPrefs('{not json'), 'PARSE_ERROR');
    const corrupt = await resolveHandoff(sealedInput(), null, { env });
    expect(corrupt.reasonCode).toBe('HANDOFF_PREFS_MISSING');
    expect(corrupt.askUser?.kind).toBe('ask_once');
  });

  it('rejects a symlinked prefs file and a repo-controlled prefs path', async () => {
    const home = await tempDir('t14-handoff-home-');
    const dir = path.join(home, '.copilot-deliver');
    await mkdir(dir, { recursive: true });
    const real = path.join(home, 'elsewhere.json');
    await writeFile(real, JSON.stringify(prefsWith('Vendor-B/Model-2')), 'utf8');
    await symlink(real, path.join(dir, 'ui-prefs.json'));
    const env = { HOME: home, [HANDOFF_HOME_ENV]: home };
    expect(await readHandoffPrefs({ env })).toBeNull();
    const result = await resolveHandoff(sealedInput(), null, { env });
    expect(result.reasonCode).toBe('HANDOFF_PREFS_MISSING');
    expect(result.askUser?.kind).toBe('ask_once');
    await expect(saveHandoffPrefs(prefsWith('Vendor-C/Model-3'), { env, homeDir: home })).rejects.toBeInstanceOf(
      UiProtocolError,
    );
  });

  it('resolves with a saved model pref loaded from HOME', async () => {
    const home = await tempDir('t14-handoff-home-');
    const env = { HOME: home, [HANDOFF_HOME_ENV]: home };
    await saveHandoffPrefs(prefsWith('Vendor-B/Model-2'), { env, homeDir: home });
    const result = await resolveHandoff(sealedInput(), null, { env });
    expect(result.cardParams?.model).toBe('Vendor-B/Model-2');
    expect(result.envelope.phase).toBe('pending_verifier');
    // T15/T16 can read the prefs directly without touching repo files.
    expect(HandoffPrefsSchema.parse(await readHandoffPrefs({ env })).projects[WORKTREE_KEY]?.handoff.model).toBe(
      'Vendor-B/Model-2',
    );
    UiEnvelopeSchema.parse(result.envelope);
  });
});

describe('T14 handoff: environment and output hygiene', () => {
  it('writes no artifacts under the cwd and returns empty artifacts', async () => {
    const cwd = await tempDir('t14-handoff-cwd-');
    expect(await readdirNames(cwd)).toEqual([]);
    const result = await resolveHandoff(sealedInput(), prefsWith('Vendor-B/Model-2'));
    expect(result.artifacts).toEqual({});
    expect(result.envelope.artifacts).toEqual({});
    expect(await readdirNames(cwd)).toEqual([]);
  });

  it('envelope carries the pending result and reason; choices are labels only', async () => {
    const result = await resolveHandoff(sealedInput(), prefsWith('Vendor-B/Model-2'));
    const envelope = UiEnvelopeSchema.parse(result.envelope as unknown as Record<string, unknown>);
    expect(envelope.protocolVersion).toBe('ui-v1');
    expect(envelope.phase).toBe('pending_verifier');
    expect(envelope.nextAction).toBe('prepare_handoff');
    expect(envelope.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(envelope.trust.independentPassEnabled).toBe(false);
    expect(envelope.choices.every((c) => typeof c.label === 'string' && c.label.length > 0)).toBe(true);
    expect(envelope.opId).toBeNull();
  });
});
async function readdirNames(dir: string): Promise<string[]> {
  return readdir(dir);
}
