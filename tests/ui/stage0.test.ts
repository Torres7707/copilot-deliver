import { readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildUiEnvelope,
  makeUiResult,
  parseStage0VerdictPayload,
} from '../../src/ui/protocol.js';
import {
  applyClarificationAnswer,
  applyStage0Verdict,
  deriveUiTrust,
  parseAnswerClarificationPayload,
} from '../../src/ui/stage0.js';
import {
  beginUiOp,
  commitUiOpState,
  computeUiOpInputHash,
  loadUiRunState,
} from '../../src/ui/store.js';
import {
  createUiFixtureWithSpec,
  expectUiError,
  sha256File,
  writeFixtureSpec,
} from './stage0-helpers.js';

const QUESTIONS = [
  {
    id: 'q-viewport',
    question: 'Which viewports must be covered?',
    options: [
      { label: 'Desktop + mobile', value: 'both', recommended: true },
      { label: 'Desktop only', value: 'desktop' },
    ],
  },
];

describe('UI Stage 0 verdict kernel', () => {
  it('clear records a stage0 receipt and enters stage1 with nextAction prepare_tests', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    expect(run).not.toBeNull();
    if (!run) {
      return;
    }
    const outcome = await applyStage0Verdict(
      run,
      { status: 'clear', summary: '4 ACs clear', blindspots: ['403 state'], risks: ['CSV quoting'] },
      { repoRoot: fixture.repoRoot, now: '2027-01-01T00:00:10.000Z' },
    );
    expect(outcome.phase).toBe('stage1');
    expect(outcome.nextAction).toBe('prepare_tests');
    expect(outcome.reasonCode).toBe('OK');
    expect(outcome.resultKind).toBe('in_progress');
    expect(outcome.exitCode).toBe(0);
    expect(outcome.state.status).toBe('running');
    expect(outcome.state.stage).toBe('stage-1-contract-tests');
    expect(outcome.state.questions).toBeUndefined();
    expect(outcome.facts).toMatchObject({ status: 'clear', stage: 1 });
    expect(outcome.state.receiptRefs).toHaveLength(1);
    expect(outcome.state.receiptRefs[0]).toMatchObject({
      kind: 'stage0_clear',
      status: 'clear',
      summary: '4 ACs clear',
      blindspots: ['403 state'],
      risks: ['CSV quoting'],
    });
  });

  it('needs_clarification persists questions and accepts answers back into Stage 0', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const needs = await applyStage0Verdict(
      run,
      { status: 'needs_clarification', summary: 'Viewport unclear', questions: QUESTIONS },
      { repoRoot: fixture.repoRoot, now: '2027-01-01T00:00:10.000Z' },
    );
    expect(needs.phase).toBe('awaiting_clarification');
    expect(needs.nextAction).toBe('answer_clarification');
    expect(needs.resultKind).toBe('awaiting_clarification');
    expect(needs.reasonCode).toBe('NEEDS_CLARIFICATION');
    expect(needs.exitCode).toBe(0);
    expect(needs.state.status).toBe('awaiting_clarification');
    expect(needs.state.questions).toEqual(QUESTIONS);
    expect(needs.state.stage).toBe('stage-0-disambiguate');

    const answered = await applyClarificationAnswer(
      needs.state,
      { answer: 'Desktop + mobile' },
      { repoRoot: fixture.repoRoot, now: '2027-01-01T00:00:20.000Z' },
    );
    expect(answered.phase).toBe('stage0');
    expect(answered.nextAction).toBe('stage0_verdict');
    expect(answered.resultKind).toBe('in_progress');
    expect(answered.exitCode).toBe(0);
    expect(answered.state.status).toBe('running');
    expect(answered.state.resolvedAnswers).toHaveLength(1);
    expect(answered.state.resolvedAnswers?.[0]).toMatchObject({
      answer: 'Desktop + mobile',
      answeredAt: '2027-01-01T00:00:20.000Z',
      questions: QUESTIONS,
    });
  });

  it('accepts structured per-question answers', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const needs = await applyStage0Verdict(
      run,
      { status: 'needs_clarification', questions: QUESTIONS },
      { repoRoot: fixture.repoRoot },
    );
    const answered = await applyClarificationAnswer(
      needs.state,
      { answers: [{ questionId: 'q-viewport', answer: 'both' }] },
      { repoRoot: fixture.repoRoot },
    );
    expect(answered.state.resolvedAnswers?.[0]?.answer).toBe('both');
    expect(answered.phase).toBe('stage0');
  });

  it('contract_conflict writes BLOCKED.md safely and exits 3', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const outcome = await applyStage0Verdict(
      run,
      { status: 'contract_conflict', summary: 'Missing avatarUrl field in OpenAPI schema' },
      { repoRoot: fixture.repoRoot, now: '2027-01-01T00:00:10.000Z' },
    );
    expect(outcome.phase).toBe('blocked');
    expect(outcome.nextAction).toBeNull();
    expect(outcome.reasonCode).toBe('CONTRACT_CONFLICT');
    expect(outcome.resultKind).toBe('blocked');
    expect(outcome.exitCode).toBe(3);
    expect(outcome.state.status).toBe('blocked');
    expect(outcome.state.blockerReason).toContain('Missing avatarUrl');
    expect(outcome.state.blockedFilePath).toBe('BLOCKED.md');
    expect(outcome.state.lastErrorFingerprint).toMatch(/^[0-9a-f]{16}$/);
    const blocked = await readFile(path.join(fixture.repoRoot, 'BLOCKED.md'), 'utf8');
    expect(blocked).toContain('# BLOCKED: Order Export');
    expect(blocked).toContain('AC-1');
    expect(blocked).toContain('Missing avatarUrl field in OpenAPI schema');
  });

  it('rejects verdict and other forbidden fields with policy refusal exit 2', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    await expectUiError(
      applyStage0Verdict(run, { verdict: 'clear' }, { repoRoot: fixture.repoRoot }),
      'POLICY_FORBIDDEN_FIELD',
      2,
    );
    await expectUiError(
      applyStage0Verdict(run, { status: 'clear', approved: true }, { repoRoot: fixture.repoRoot }),
      'POLICY_FORBIDDEN_FIELD',
      2,
    );
    expect(() => parseStage0VerdictPayload({ verdict: 'clear' })).toThrow(/Forbidden field/);
    expect(await loadUiRunState(fixture)).toEqual(run);
  });

  it('returns to awaiting_approval when an answer coincides with changed spec bytes', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const needs = await applyStage0Verdict(
      run,
      { status: 'needs_clarification', questions: QUESTIONS },
      { repoRoot: fixture.repoRoot },
    );
    await writeFixtureSpec(fixture.repoRoot, '# Order Export\n\n## Acceptance Criteria\n- AC-1: Export XLSX\n');
    const actualSha256 = await sha256File(path.join(fixture.repoRoot, 'docs/specs/order-export.md'));
    const outcome = await applyClarificationAnswer(
      needs.state,
      { answer: 'Desktop + mobile' },
      { repoRoot: fixture.repoRoot, now: '2027-01-01T00:00:30.000Z' },
    );
    expect(outcome.phase).toBe('awaiting_approval');
    expect(outcome.nextAction).toBeNull();
    expect(outcome.resultKind).toBe('awaiting_approval');
    expect(outcome.reasonCode).toBe('SPEC_DRIFT');
    expect(outcome.exitCode).toBe(0);
    expect(outcome.state.status).toBe('pending');
    expect(outcome.state.approvalRef).toBeUndefined();
    expect(outcome.state.autoSelectable).toBe(false);
    expect(outcome.state.resolvedAnswers).toHaveLength(1);
    expect(outcome.state.invalidation).toEqual([
      expect.objectContaining({
        reason: 'SPEC_DRIFT',
        expectedSha256: fixture.specSha256,
        actualSha256,
      }),
    ]);
  });

  it('treats a symlinked spec with identical bytes as drift', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const needs = await applyStage0Verdict(
      run,
      { status: 'needs_clarification', questions: QUESTIONS },
      { repoRoot: fixture.repoRoot },
    );
    const specPath = path.join(fixture.repoRoot, 'docs', 'specs', 'order-export.md');
    const copyPath = path.join(fixture.repoRoot, 'docs', 'specs', 'order-export-copy.md');
    await writeFile(copyPath, await readFile(specPath, 'utf8'), 'utf8');
    await rm(specPath);
    await symlink(copyPath, specPath);

    const outcome = await applyClarificationAnswer(
      needs.state,
      { answer: 'Desktop + mobile' },
      { repoRoot: fixture.repoRoot, now: '2027-01-01T00:00:40.000Z' },
    );
    expect(outcome.phase).toBe('awaiting_approval');
    expect(outcome.reasonCode).toBe('SPEC_DRIFT');
    expect(outcome.nextAction).toBeNull();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.state.status).toBe('pending');
    expect(outcome.state.invalidation).toEqual([
      expect.objectContaining({ reason: 'SPEC_DRIFT', expectedSha256: fixture.specSha256 }),
    ]);
    expect(outcome.state.invalidation[0]).not.toHaveProperty('actualSha256');
  });

  it('rejects a malformed answer_clarification payload with INVALID_INPUT exit 1', () => {
    expect(() => parseAnswerClarificationPayload({})).toThrowError(
      expect.objectContaining({
        reasonCode: 'INVALID_INPUT',
        exitCode: 1,
      }),
    );
    expect(() =>
      parseAnswerClarificationPayload({ answer: 'a', answers: ['b'] }),
    ).toThrowError(expect.objectContaining({ reasonCode: 'INVALID_INPUT', exitCode: 1 }));
    expect(() => parseAnswerClarificationPayload({ answers: [] })).toThrowError(
      expect.objectContaining({ reasonCode: 'INVALID_INPUT', exitCode: 1 }),
    );
  });

  it('refuses out-of-order verdict or answer with invalid transition exit 2', async () => {
    const fixture = await createUiFixtureWithSpec({ phase: 'stage1', stage: 'stage-1-contract-tests' });
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    await expectUiError(
      applyStage0Verdict(run, { status: 'clear' }, { repoRoot: fixture.repoRoot }),
      'INVALID_TRANSITION',
      2,
    );
    await expectUiError(
      applyClarificationAnswer(run, { answer: 'yes' }, { repoRoot: fixture.repoRoot }),
      'INVALID_TRANSITION',
      2,
    );
  });

  it('rejects symlink BLOCKED.md target instead of writing through it', async () => {
    const fixture = await createUiFixtureWithSpec();
    const outside = await writeFixtureSpec(fixture.repoRoot, '# outside\n');
    await symlink(outside, path.join(fixture.repoRoot, 'BLOCKED.md'));
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    await expectUiError(
      applyStage0Verdict(
        run,
        { status: 'contract_conflict', summary: 'Conflict' },
        { repoRoot: fixture.repoRoot },
      ),
      'UNSAFE_PATH',
      2,
    );
  });

  it('deduplicates repeated op via the T01 op journal without applying twice', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const payload = { status: 'clear', summary: 'ok' } as const;
    const inputHash = computeUiOpInputHash({ action: 'stage0_verdict', payload });
    const ctx = {
      repoRoot: fixture.repoRoot,
      stateDir: fixture.stateDir,
      scope: fixture.scope,
      runId: fixture.runId,
    };
    const begun = await beginUiOp({
      ...ctx,
      opId: 'op-s0-clear',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: run.rev,
    });
    expect(begun.kind).toBe('started');
    const spy = vi.fn(applyStage0Verdict);
    const outcome = await spy(run, payload, { repoRoot: fixture.repoRoot });
    const envelope = buildUiEnvelope({
      runId: fixture.runId,
      rev: run.rev + 1,
      scope: fixture.scope,
      phase: outcome.phase,
      nextAction: outcome.nextAction,
      reasonCode: outcome.reasonCode,
      opId: 'op-s0-clear',
      facts: outcome.facts,
      artifacts: outcome.artifacts,
      trust: deriveUiTrust(run),
      result: makeUiResult(outcome.resultKind),
      userMessage: outcome.userMessage,
    });
    const committed = await commitUiOpState({
      ...ctx,
      opId: 'op-s0-clear',
      inputHash,
      expectedRev: run.rev,
      nextState: outcome.state,
      result: envelope,
    });
    expect(committed.state.rev).toBe(2);
    const replay = await beginUiOp({
      ...ctx,
      opId: 'op-s0-clear',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: committed.state.rev,
    });
    expect(replay.kind).toBe('replay');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(replay.record.result?.facts).toMatchObject({ status: 'clear', stage: 1 });
    expect((await loadUiRunState(ctx))?.receiptRefs).toHaveLength(1);
  });

  it('derives trust from run origin without enabling independent pass', async () => {
    const fixture = await createUiFixtureWithSpec();
    const trusted = await loadUiRunState(fixture);
    if (!trusted) {
      throw new Error('expected seeded run');
    }
    expect(deriveUiTrust(trusted)).toEqual({
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    const legacyFixture = await createUiFixtureWithSpec({
      runId: 'run-legacy',
      origin: 'legacy_explicit',
      approvalRef: undefined,
    });
    const legacy = await loadUiRunState(legacyFixture);
    if (!legacy) {
      throw new Error('expected legacy run');
    }
    expect(deriveUiTrust(legacy)).toEqual({
      approvalSource: 'none',
      provenance: 'legacy_unverified',
      writeMode: 'none',
      independentPassEnabled: false,
    });
  });
});
