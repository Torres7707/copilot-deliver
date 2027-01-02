import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NATIVE_CARD_BUTTON_PARAMS_FIELDS,
  assertNoHandoffParamsInPacket,
  buildHandoffApi,
  isNativeHandoffCardAvailable,
  resolveHandoff,
} from '../../src/ui/handoff.js';
import { UiEnvelopeSchema } from '../../src/ui/protocol.js';
import {
  resolveReviewFromReceipt,
  validateBoundedReceipt,
  type ExpectedReceiptBinding,
} from '../../src/ui/review-receipt.js';
import {
  NO_RECEIPT_REVIEW_DIMENSIONS,
  P1_HANDOFF_DECISION,
  P2_IDENTITY_DECISION,
  assertNoIndependentPass,
  classifyChatOpinion,
} from '../../src/ui/review-policy.js';
import {
  compareReviewSnapshots,
  resolveReadOnlyFromSnapshots,
  takeReviewSnapshot,
} from '../../src/ui/review-snapshot.js';
import { runUiCommand } from '../../src/ui/transition.js';
import {
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  makePolicyDependencies,
  makeTempDir,
  makeUiRepo,
  pathExists,
  writeFileAt,
  writeHandoffHomePrefs,
} from './helpers.js';
import {
  createStrictProject,
  loadStrictState,
  sealStrictProject,
} from './strict-fixture.js';

afterEach(cleanupTempDirs);

function packetRelative(scope: string, runId: string, round = 1): string {
  return `.copilot-deliver/evidence/ui-v1/${scope}/${runId}/round-${round}/packet.json`;
}

function sealedHandoffInput(fixture: {
  runId: string;
  scope: string;
  commitSha: string;
  worktreeKey: string;
}) {
  return {
    worktreeKey: fixture.worktreeKey,
    runId: fixture.runId,
    scope: fixture.scope,
    round: 1,
    commitSha: fixture.commitSha,
    packet: {
      path: packetRelative(fixture.scope, fixture.runId),
      sha256: 'c'.repeat(64),
    },
    implementerModels: ['Vendor-A/Model-1'],
  };
}

function prefFor(worktreeKey: string, handoff: Record<string, unknown>) {
  return { version: 1 as const, projects: { [worktreeKey]: { handoff: handoff as never } } };
}

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    receiptId: 'receipt-e2e',
    runId: 'run-identity',
    round: 1,
    commitSha: 'a'.repeat(40),
    packetSha256: 'c'.repeat(64),
    sessionId: 'session-verifier',
    turnId: 'turn-1',
    reviewerModel: 'vendor-b/model-2',
    implementerModels: ['vendor-a/model-1'],
    freshContext: true,
    isFork: false,
    readOnlyBefore: 'snap-before',
    readOnlyAfter: 'snap-before',
    readOnlyVerified: true,
    verdict: 'APPROVE',
    issuedAt: '2027-01-01T11:55:00.000Z',
    expiresAt: '2027-01-01T12:15:00.000Z',
    ...overrides,
  };
}

function expectedBinding(overrides: Partial<ExpectedReceiptBinding> = {}): ExpectedReceiptBinding {
  return {
    runId: 'run-identity',
    round: 1,
    commitSha: 'a'.repeat(40),
    packetSha256: 'c'.repeat(64),
    now: '2027-01-01T12:00:00.000Z',
    ...overrides,
  };
}

async function expectValidationError(
  fn: () => unknown,
  reasonCode: string,
): Promise<void> {
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ reasonCode, exitCode: 2 });
    return;
  }
  throw new Error(`expected ${reasonCode}`);
}

describe('Scenario 9 — native card (P1 BLOCKED)', { timeout: 90_000 }, () => {
  it('builds transient post-seal card params with model/H/round/packet/SHA, never inside packet.json, and keeps card hidden', async () => {
    expect(P1_HANDOFF_DECISION).toBe('BLOCKED');
    expect(isNativeHandoffCardAvailable({})).toBe(false);
    expect(isNativeHandoffCardAvailable({ nativeCardEnabled: true, p1Decision: 'PASS' })).toBe(false);
    const api = buildHandoffApi();
    expect(api.nativeCardEnabled).toBe(false);
    expect(api.manualFreshChat).toBe(true);

    const sealed = await sealStrictProject();
    const { fixture } = sealed;
    const state = await loadStrictState(fixture);
    if (!state) throw new Error('expected sealed state');
    const home = await makeTempDir('copilot-deliver-e2e-card-home-');
    await writeHandoffHomePrefs(home, fixture.worktreeKey, {
      agent: 'deliver-verifier',
      model: 'Vendor-B/Model-2',
    });
    const stateFile = await readFile(
      path.join(fixture.dir, STATE_DIR, 'ui-v1', fixture.scope, `${fixture.runId}.json`),
      'utf8',
    );
    const packetBefore = await readFile(sealed.packetPath, 'utf8');
    expect(() => assertNoHandoffParamsInPacket(packetBefore)).not.toThrow();

    const envelope = await runUiCommand('step', {
      cwd: fixture.dir,
      run: fixture.runId,
      rev: state.rev,
      action: 'prepare_handoff',
      op: 'op-card-1',
      input: '{}',
      env: { HOME: home },
      approvalDependencies: makePolicyDependencies({ state: 'C' }),
    });
    UiEnvelopeSchema.parse(envelope);
    expect(envelope.phase).toBe('pending_verifier');
    expect(envelope.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(envelope.trust.independentPassEnabled).toBe(false);
    const facts = envelope.facts as {
      cardParams: Record<string, unknown> | null;
      nativeCard: { cardShown: boolean; sent: boolean; status: string };
      delivery: { sent: boolean; autoSend: boolean };
      fallback: { mode: string; action: string; handover: string } | null;
    };
    const card = facts.cardParams;
    expect(card).not.toBeNull();
    expect(Object.keys(card ?? {}).sort()).toEqual([...NATIVE_CARD_BUTTON_PARAMS_FIELDS].sort());
    expect(card).toMatchObject({ agent: 'deliver-verifier', model: 'Vendor-B/Model-2' });
    expect(String(card?.label)).toContain('B');
    expect(String(card?.label)).toMatch(/只读复核/);
    expect(String(card).length).toBeGreaterThan(0);
    const prompt = String(card?.prompt);
    expect(prompt).toContain(fixture.runId);
    expect(prompt).toMatch(/Round: 1/);
    expect(prompt).toContain(fixture.commitSha);
    expect(prompt).toContain(packetRelative(fixture.scope, fixture.runId));
    expect(prompt).toContain(sealed.packetSha256);
    expect(prompt).toMatch(/read-only|read and search/i);
    expect(card).not.toHaveProperty('send');

    // P1 BLOCKED keeps the native card hidden/sent=false and provides manual fresh-chat fallback.
    expect(facts.nativeCard).toMatchObject({
      cardShown: false,
      sent: false,
      status: 'disabled_p1_blocked',
    });
    expect(facts.delivery).toEqual({ sent: false, autoSend: false });
    expect(facts.fallback?.mode).toBe('manual_fresh_chat');
    expect(facts.fallback?.action).toContain('New Chat');
    expect(facts.fallback?.action).toContain('deliver-verifier');
    expect(facts.fallback?.action).toContain('Vendor-B/Model-2');
    expect(facts.fallback?.handover).toContain(sealed.packetSha256);

    // The sealed packet and persisted state never store handoff parameters or the model id.
    expect(await readFile(sealed.packetPath, 'utf8')).toBe(packetBefore);
    expect(packetBefore).not.toContain('Vendor-B/Model-2');
    expect(packetBefore).not.toContain('Read-only review request');
    expect(packetBefore).not.toContain('cardParams');
    expect(packetBefore).not.toContain('"handoff"');
    const stateAfter = await readFile(
      path.join(fixture.dir, STATE_DIR, 'ui-v1', fixture.scope, `${fixture.runId}.json`),
      'utf8',
    );
    expect(stateAfter).not.toContain('Vendor-B/Model-2');
    expect(stateAfter).not.toContain('Read-only review request');
    expect(stateAfter).not.toContain('cardParams');
    expect(JSON.parse(stateAfter).review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(JSON.parse(stateFile).review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
  });

  it('suppresses card params for missing/ambiguous/compound/empty-catalog/same-model preferences and platform denials', async () => {
    const fixture = await createStrictProject();
    const input = sealedHandoffInput({
      runId: fixture.runId,
      scope: fixture.scope,
      commitSha: fixture.commitSha,
      worktreeKey: fixture.worktreeKey,
    });

    const missing = await resolveHandoff(input, { version: 1, projects: {} });
    expect(missing.cardParams).toBeNull();
    expect(missing.nativeCard.cardShown).toBe(false);
    expect(missing.nativeCard.status).toBe('missing_preference');
    expect(missing.reasonCode).toBe('HANDOFF_PREFS_MISSING');
    expect(missing.askUser).toEqual({
      kind: 'ask_once',
      prompt: 'handoff.missingPref',
      options: ['local_model_picker'],
    });
    expect(missing.fallback).toBeNull();

    const omitted = await resolveHandoff(input, prefFor(fixture.worktreeKey, { agent: 'deliver-verifier' }));
    expect(omitted.cardParams).toBeNull();
    expect(omitted.nativeCard.status).toBe('omitted_model');
    expect(omitted.reasonCode).toBe('MODEL_OMITTED');

    const emptyCatalog = await resolveHandoff(
      input,
      prefFor(fixture.worktreeKey, { agent: 'deliver-verifier', candidates: [] }),
    );
    expect(emptyCatalog.cardParams).toBeNull();
    expect(emptyCatalog.nativeCard.status).toBe('omitted_model');
    expect(emptyCatalog.reasonCode).toBe('MODEL_OMITTED');

    const ambiguous = await resolveHandoff(
      input,
      prefFor(fixture.worktreeKey, {
        agent: 'deliver-verifier',
        model: 'model-2',
        candidates: ['model-2', 'vendor-a/model-2'],
      }),
    );
    expect(ambiguous.cardParams).toBeNull();
    expect(ambiguous.nativeCard.status).toBe('ambiguous_model');
    expect(ambiguous.reasonCode).toBe('MODEL_AMBIGUOUS');

    const compound = await resolveHandoff(
      input,
      prefFor(fixture.worktreeKey, {
        agent: 'deliver-verifier',
        candidates: ['Vendor-B/Model-2', 'Vendor-C/Model-3'],
      }),
    );
    expect(compound.cardParams).toBeNull();
    expect(compound.nativeCard.status).toBe('ambiguous_model');
    expect(compound.reasonCode).toBe('MODEL_AMBIGUOUS');

    for (const model of ['Auto', 'Fusion', 'dynamic routing', 'vendor/*', '   ']) {
      const dynamic = await resolveHandoff(
        input,
        prefFor(fixture.worktreeKey, { agent: 'deliver-verifier', model }),
      );
      expect(dynamic.cardParams, model).toBeNull();
      expect(dynamic.nativeCard.cardShown, model).toBe(false);
      expect(dynamic.nativeCard.status, model).toBe('omitted_model');
      expect(dynamic.reasonCode, model).toBe('MODEL_OMITTED');
    }

    const same = await resolveHandoff(
      input,
      prefFor(fixture.worktreeKey, { agent: 'deliver-verifier', model: 'vendor-a/model-1' }),
    );
    expect(same.cardParams).toBeNull();
    expect(same.nativeCard.cardShown).toBe(false);
    expect(same.nativeCard.status).toBe('same_model');
    expect(same.reasonCode).toBe('SAME_MODEL');
    expect(same.fallback).toBeNull();

    const prefs = prefFor(fixture.worktreeKey, {
      agent: 'deliver-verifier',
      model: 'Vendor-B/Model-2',
    });
    for (const denial of ['no_button', 'policy_denied', 'tool_denied', 'model_removed'] as const) {
      const denied = await resolveHandoff(input, prefs, { platformDenial: denial });
      expect(denied.cardParams, denial).toBeNull();
      expect(denied.nativeCard.cardShown, denial).toBe(false);
      expect(denied.nativeCard.status, denial).toBe(denial);
      expect(denied.delivery, denial).toEqual({ sent: false, autoSend: false });
      expect(denied.fallback?.mode, denial).toBe('manual_fresh_chat');
      expect(denied.reasonCode, denial).toBe('NATIVE_CARD_DISABLED');
    }

    const blocked = await resolveHandoff(input, prefs, {
      nativeCardEnabled: true,
      enableNativeCard: true,
      p1Decision: 'PASS',
    });
    expect(blocked.nativeCard.cardShown).toBe(false);
    expect(blocked.nativeCard.sent).toBe(false);
    expect(blocked.nativeCard.status).toBe('disabled_p1_blocked');
    expect(blocked.fallback?.mode).toBe('manual_fresh_chat');
  });
});

describe('Scenario 10 — no button or no second model', { timeout: 90_000 }, () => {
  it('never auto-subagents or self-reviews; missing preference asks once without writing prefs', async () => {
    const fixture = await createStrictProject();
    const input = sealedHandoffInput({
      runId: fixture.runId,
      scope: fixture.scope,
      commitSha: fixture.commitSha,
      worktreeKey: fixture.worktreeKey,
    });
    const prefs = prefFor(fixture.worktreeKey, {
      agent: 'deliver-verifier',
      model: 'Vendor-B/Model-2',
    });
    const normal = await resolveHandoff(input, prefs);
    expect(normal.cardParams?.model).toBe('Vendor-B/Model-2');
    expect(normal.delivery).toEqual({ sent: false, autoSend: false });
    expect(normal.fallback?.action).toContain('Do not use a subagent');
    expect(normal.fallback?.action).toContain('New Chat');
    expect(normal.fallback?.mode).toBe('manual_fresh_chat');

    const sameModel = await resolveHandoff(
      input,
      prefFor(fixture.worktreeKey, { agent: 'deliver-verifier', model: 'Vendor-A/Model-1' }),
    );
    expect(sameModel.cardParams).toBeNull();
    expect(sameModel.nativeCard.cardShown).toBe(false);
    expect(sameModel.nativeCard.status).toBe('same_model');
    expect(sameModel.fallback).toBeNull();
    expect(sameModel.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);

    const sameChat = await resolveHandoff(input, prefs, { sameChat: true });
    expect(sameChat.cardParams).toBeNull();
    expect(sameChat.nativeCard.status).toBe('same_chat');
    expect(sameChat.fallback?.mode).toBe('same_chat_second_opinion');
    expect(sameChat.fallback?.action).toMatch(/second opinion/i);
    expect(sameChat.fallback?.action).toContain('New Chat');
    expect(sameChat.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(sameChat.result).toEqual({ kind: 'pending_verifier', success: false });

    const home = await makeTempDir('copilot-deliver-e2e-ask-home-');
    const env = { HOME: home };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const asked = await resolveHandoff(input, null, { env });
      expect(asked.askUser).toEqual({
        kind: 'ask_once',
        prompt: 'handoff.missingPref',
        options: ['local_model_picker'],
      });
      expect(asked.cardParams).toBeNull();
      expect(asked.fallback).toBeNull();
      expect(asked.nativeCard.cardShown).toBe(false);
    }
    expect(await pathExists(path.join(home, '.copilot-deliver', 'ui-prefs.json'))).toBe(false);
    const noButton = await resolveHandoff(input, prefs, { platformDenial: 'no_button' });
    expect(noButton.cardParams).toBeNull();
    expect(noButton.nativeCard.cardShown).toBe(false);
    expect(noButton.nativeCard.status).toBe('no_button');
    expect(noButton.fallback?.mode).toBe('manual_fresh_chat');
  });

  it('keeps the sealed packet, deterministic report and pending_verifier with no card when there is no second model', async () => {
    const sealed = await sealStrictProject();
    const { fixture } = sealed;
    expect(await pathExists(sealed.packetPath)).toBe(true);
    expect(await pathExists(sealed.reviewReportPath)).toBe(true);
    expect(sealed.reportText).toContain('# Delivery report');
    expect(sealed.reportText).toContain('AC-2 [ui] verified');
    expect(sealed.reportText).toContain('pass verify-worktree');
    expect(sealed.reportText).toContain(sealed.packetSha256);
    const state = await loadStrictState(fixture);
    if (!state) throw new Error('expected state');
    expect(state.phase).toBe('pending_verifier');
    expect(state.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);

    // Only one model exists (same as implementer): no card, no fallback, packet stays sealed.
    const single = await resolveHandoff(
      sealedHandoffInput({
        runId: fixture.runId,
        scope: fixture.scope,
        commitSha: fixture.commitSha,
        worktreeKey: fixture.worktreeKey,
      }),
      prefFor(fixture.worktreeKey, { agent: 'deliver-verifier', model: 'Vendor-A/Model-1' }),
    );
    expect(single.cardParams).toBeNull();
    expect(single.nativeCard.cardShown).toBe(false);
    expect(single.fallback).toBeNull();
    expect(single.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(single.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(await readFile(sealed.packetPath, 'utf8')).toBe(sealed.packetText);

    // prepare_handoff with no preference still keeps the packet/report and shows no card.
    const home = await makeTempDir('copilot-deliver-e2e-nosecond-home-');
    const envelope = await runUiCommand('step', {
      cwd: fixture.dir,
      run: fixture.runId,
      rev: state.rev,
      action: 'prepare_handoff',
      op: 'op-no-second',
      input: '{}',
      env: { HOME: home },
      approvalDependencies: makePolicyDependencies({ state: 'C' }),
    });
    expect(envelope.phase).toBe('pending_verifier');
    expect(envelope.result).toEqual({ kind: 'pending_verifier', success: false });
    const facts = envelope.facts as {
      nativeCard: { cardShown: boolean; sent: boolean };
      cardParams: unknown;
      fallback: unknown;
      askUser: { kind: string } | null;
    };
    expect(facts.nativeCard).toMatchObject({ cardShown: false, sent: false });
    expect(facts.cardParams).toBeNull();
    expect(facts.fallback).toBeNull();
    expect(facts.askUser?.kind).toBe('ask_once');
    expect(await readFile(sealed.packetPath, 'utf8')).toBe(sealed.packetText);
    expect(await pathExists(sealed.reviewReportPath)).toBe(true);
    const after = await loadStrictState(fixture);
    expect(after?.phase).toBe('pending_verifier');
    expect(after?.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(after?.receiptRefs).toEqual(state.receiptRefs);
  });
});

describe('Scenario 11 — unverifiable model identity (P2 BLOCKED)', { timeout: 90_000 }, () => {
  it('never yields independent_pass from self-report, missing sides, aliases/Auto, same chat, writable tool or digest mismatch', async () => {
    expect(P2_IDENTITY_DECISION).toBe('BLOCKED');
    const expected = expectedBinding();
    const valid = receipt();
    expect(validateBoundedReceipt(valid, expected)).toEqual(valid);

    // P2 BLOCKED: even a complete receipt cannot leave pending_verifier / produce a pass.
    await expectValidationError(
      () => resolveReviewFromReceipt({ receipt: valid, expected }),
      'INDEPENDENT_PASS_DISABLED',
    );
    expect(resolveReviewFromReceipt({ expected })).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);

    const invalidReceipts: Array<[string, unknown, ExpectedReceiptBinding, string]> = [
      ['missing implementer side', receipt({ implementerModels: [] }), expected, 'RECEIPT_INVALID'],
      ['missing reviewer side', receipt({ reviewerModel: '' }), expected, 'RECEIPT_INVALID'],
      ['missing body/verdict', receipt({ verdict: undefined }), expected, 'RECEIPT_INVALID'],
      ['bare alias punctuation', receipt({ reviewerModel: 'alias?' }), expected, 'RECEIPT_INVALID'],
      ['Auto model', receipt({ reviewerModel: 'Auto' }), expected, 'RECEIPT_INVALID'],
      ['Fusion model', receipt({ reviewerModel: 'Fusion' }), expected, 'RECEIPT_INVALID'],
      ['dynamic routing', receipt({ reviewerModel: 'dynamic' }), expected, 'RECEIPT_INVALID'],
      [
        'same chat',
        receipt(),
        expectedBinding({ implementerChatId: 'chat-1', reviewerChatId: 'chat-1' }),
        'SAME_CHAT',
      ],
      [
        'same model',
        receipt({ reviewerModel: 'Vendor-A/Model-1', implementerModels: ['vendor-a/model-1'] }),
        expected,
        'SAME_MODEL',
      ],
      ['missing fresh context', receipt({ freshContext: false }), expected, 'RECEIPT_INVALID'],
      ['forked context', receipt({ isFork: true }), expected, 'RECEIPT_INVALID'],
      ['writable tool (readOnly false)', receipt({ readOnlyVerified: false }), expected, 'READONLY_VIOLATION'],
      [
        'writable tool (before/after differ)',
        receipt({ readOnlyAfter: 'snap-after' }),
        expected,
        'READONLY_VIOLATION',
      ],
      ['packet digest mismatch', receipt({ packetSha256: 'd'.repeat(64) }), expected, 'RECEIPT_INVALID'],
      ['wrong commit', receipt({ commitSha: 'b'.repeat(40) }), expected, 'RECEIPT_INVALID'],
      ['wrong round', receipt({ round: 2 }), expected, 'RECEIPT_INVALID'],
    ];
    expect(() => assertNoIndependentPass({ kind: 'independent_pass', success: true })).toThrow();
    for (const [, candidate, binding, code] of invalidReceipts) {
      await expectValidationError(() => validateBoundedReceipt(candidate, binding), code);
    }

    // Self-reported/chat-only opinions are repair input, never a review or pass.
    for (const opinion of [
      { text: 'APPROVE', model: 'vendor-b/model-2' },
      { reviewOpinion: 'approve', overall: 'independent_pass', chatId: 'same-chat' },
      'APPROVE: looks good (self-reported vendor-b/model-2)',
    ]) {
      const disposition = classifyChatOpinion(opinion);
      expect(disposition.kind).toBe('repair_input');
      expect(disposition.allowedStepAction).toBe('request_repair');
      expect(disposition.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
      expect(disposition.independentPassEnabled).toBe(false);
      expect(disposition.review.overall).toBe('pending');
    }

    // Writable tool snapshots: without a verified adapter readOnly can never become verified.
    const snapRepo = await makeUiRepo();
    await writeFileAt(snapRepo.root, 'docs/scratch.txt', 'before\n');
    const before = await takeReviewSnapshot({ repoRoot: snapRepo.root });
    await writeFileAt(snapRepo.root, 'docs/scratch.txt', 'after writable edit\n');
    const after = await takeReviewSnapshot({ repoRoot: snapRepo.root });
    const comparison = compareReviewSnapshots(before, after);
    expect(comparison.equal).toBe(false);
    expect(comparison.worktreeChanges.map((change) => change.path)).toContain('docs/scratch.txt');
    expect(comparison.readOnly).toBe('unknown');
    expect(resolveReadOnlyFromSnapshots(before, after)).toBe('unknown');
    expect(resolveReadOnlyFromSnapshots(before, before, { verified: true })).toBe('unknown');

    // Persisted state stays pending_verifier with unknown/missing dimensions and rejects verdicts.
    const sealed = await sealStrictProject();
    const { fixture } = sealed;
    const state = await loadStrictState(fixture);
    if (!state) throw new Error('expected state');
    expect(state.phase).toBe('pending_verifier');
    expect(state.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(state.review).toMatchObject({
      reviewOpinion: 'missing',
      modelIdentity: 'unknown',
      context: 'unknown',
      readOnly: 'unknown',
      receipt: 'missing',
      overall: 'pending',
    });
    const report = await runUiCommand('report', { cwd: fixture.dir, run: fixture.runId });
    expect(report.phase).toBe('pending_verifier');
    expect(report.result.success).toBe(false);
    expect(report.facts.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);

    const stateFile = path.join(
      fixture.dir,
      STATE_DIR,
      'ui-v1',
      fixture.scope,
      `${fixture.runId}.json`,
    );
    const stateBytes = await readFile(stateFile, 'utf8');
    const forbiddenPayloads = [
      { verdict: 'APPROVE' },
      { reviewOpinion: 'approve' },
      { receipt: { id: 'r1' } },
      { overall: 'independent_pass' },
      { independentPass: true },
      { reviewedUnverified: true },
      { approved: true },
      { model: 'Vendor-B/Model-2' },
      { success: true },
      { commitSha: 'a'.repeat(40) },
      { path: '../escape' },
      { shell: 'rm -rf /' },
    ];
    for (const [index, payload] of forbiddenPayloads.entries()) {
      const error = await expectUiError(
        runUiCommand('step', {
          cwd: fixture.dir,
          run: fixture.runId,
          rev: state.rev + 1,
          action: 'prepare_handoff',
          op: `op-forbidden-${index}`,
          input: JSON.stringify(payload),
          approvalDependencies: makePolicyDependencies({ state: 'C' }),
        }),
        'POLICY_FORBIDDEN_FIELD',
        2,
      );
      expect(error.exitCode).toBe(2);
    }
    expect(await readFile(stateFile, 'utf8')).toBe(stateBytes);
  });
});
