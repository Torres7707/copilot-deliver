import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitUiRun } from '../../src/ui/commit.js';
import { finalizeUiRun } from '../../src/ui/finalize.js';
import { uiExitCodeForEnvelope } from '../../src/ui/protocol.js';
import {
  acquireWorktreeLock,
  beginUiOp,
  computeUiOpInputHash,
  loadUiRunState,
  releaseWorktreeLock,
} from '../../src/ui/store.js';
import { runUiCommand } from '../../src/ui/transition.js';
import {
  EVIDENCE_DIR,
  SPEC_PATH,
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  git,
  gitHead,
  makePolicyDependencies,
  makeTempDir,
  makeUiRepo,
  pathExists,
  readFileAt,
  readyPreflight,
  writeFileAt,
  writeHandoffHomePrefs,
} from './helpers.js';
import {
  createStrictProject,
  loadStrictState,
  sealStrictProject,
  seedStrictRun,
} from './strict-fixture.js';

afterEach(cleanupTempDirs);

const BASELINE_CSV = 'export function toCsv(rows: string[]): string {\n  return rows.join(",");\n}\n';
const TEST_HEADER =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/csv.ts';\n";
const RED_TEST = `${TEST_HEADER}test('AC-2 escapes commas', () => { assert.equal(toCsv(['a,b']), '"a,b"'); });\n`;

function opId(prefix: string, index: number): string {
  return `${prefix}-${String(index).padStart(3, '0')}`;
}

describe('Scenario 6 — recovery and idempotency', { timeout: 120_000 }, () => {
  it('replays Stage 0 answer and post-red ops without duplicates; mismatched input is refused', async () => {
    const repo = await makeUiRepo({ initialFiles: { 'src/csv.ts': BASELINE_CSV } });
    const deps = makePolicyDependencies({ state: 'C' });
    const next = await runUiCommand('next', {
      cwd: repo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    const runId = next.runId;
    if (runId === null) throw new Error('expected run');
    let rev = next.rev;
    const stepRaw = async (
      action: string,
      input: string,
      op: string,
      expectedRev = rev,
    ) => {
      const envelope = await runUiCommand('step', {
        cwd: repo.root,
        run: runId,
        rev: expectedRev,
        action,
        op,
        input,
        preflight: readyPreflight(),
        approvalDependencies: deps,
      });
      if (envelope.reasonCode !== 'IDEMPOTENT_REPLAY') rev = envelope.rev;
      return envelope;
    };
    const clarify = await stepRaw(
      'stage0_verdict',
      JSON.stringify({
        status: 'needs_clarification',
        summary: 'Need format',
        questions: [{ id: 'q-1', question: 'Which format?', options: [{ label: 'CSV', value: 'csv' }] }],
      }),
      'op-clarify',
    );
    expect(clarify.phase).toBe('awaiting_clarification');

    const answerInput = JSON.stringify({ answer: 'CSV' });
    const answered = await stepRaw('answer_clarification', answerInput, 'op-answer');
    expect(answered.phase).toBe('stage0');
    expect(answered.nextAction).toBe('stage0_verdict');
    await stepRaw('answer_clarification', answerInput, 'op-answer', answered.rev);
    const answerReplay = await runUiCommand('step', {
      cwd: repo.root,
      run: runId,
      rev: answered.rev,
      action: 'answer_clarification',
      op: 'op-answer',
      input: answerInput,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(answerReplay.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(answerReplay.rev).toBe(answered.rev);
    expect(answerReplay.phase).toBe('stage0');
    const stateAfterAnswer = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope,
      runId,
    });
    expect(stateAfterAnswer?.rev).toBe(answered.rev);
    await expectUiError(
      runUiCommand('step', {
        cwd: repo.root,
        run: runId,
        rev: answered.rev,
        action: 'answer_clarification',
        op: 'op-answer',
        input: JSON.stringify({ answer: 'JSON' }),
        preflight: readyPreflight(),
        approvalDependencies: deps,
      }),
      'OP_INPUT_MISMATCH',
      2,
    );

    await stepRaw('stage0_verdict', JSON.stringify({ status: 'clear', summary: 'CSV confirmed' }), 'op-clear');
    await stepRaw('prepare_tests', JSON.stringify({ acIds: ['AC-2'] }), 'op-prepare');
    await writeFileAt(repo.root, 'tests/csv.test.mjs', RED_TEST);
    const redInput = JSON.stringify({
      cases: [
        {
          acId: 'AC-2',
          testFile: 'tests/csv.test.mjs',
          caseName: 'AC-2 escapes commas',
          expectedFailure: 'comma quoting',
        },
      ],
    });
    const red = await stepRaw('record_red', redInput, 'op-red');
    expect(red.phase).toBe('stage2');
    expect(red.facts.status).toBe('real_red');
    const stateAfterRed = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope,
      runId,
    });
    const sliceBindings = (state: typeof stateAfterRed) =>
      state?.receiptRefs
        .filter((entry) => typeof entry === 'object' && entry !== null && 'kind' in entry && entry.kind === 'stage1_slice')
        .map((entry) => (entry as { bindings?: unknown[] }).bindings?.length ?? 0) ?? [];
    expect(sliceBindings(stateAfterRed)).toEqual([1]);
    const redReplay = await runUiCommand('step', {
      cwd: repo.root,
      run: runId,
      rev: red.rev,
      action: 'record_red',
      op: 'op-red',
      input: redInput,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(redReplay.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(redReplay.rev).toBe(red.rev);
    expect(redReplay.facts).toMatchObject({ status: 'real_red' });
    const stateAfterReplay = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope,
      runId,
    });
    expect(sliceBindings(stateAfterReplay)).toEqual([1]);
    expect(stateAfterReplay?.rev).toBe(red.rev);
    await expectUiError(
      runUiCommand('step', {
        cwd: repo.root,
        run: runId,
        rev: red.rev,
        action: 'record_red',
        op: 'op-red',
        input: JSON.stringify({
          cases: [
            {
              acId: 'AC-2',
              testFile: 'tests/csv.test.mjs',
              caseName: 'AC-2 different case',
              expectedFailure: 'different',
            },
          ],
        }),
        preflight: readyPreflight(),
        approvalDependencies: deps,
      }),
      'OP_INPUT_MISMATCH',
      2,
    );
  });

  it('recovers pre/post-commit, mid-finalize and pre/post-handoff interruptions without repeating side effects', async () => {
    const deps = makePolicyDependencies({ state: 'C' });
    const noStarterAssets = async (fixture: { dir: string }) => {
      await rm(path.join(fixture.dir, 'shots'), { recursive: true, force: true });
      await rm(path.join(fixture.dir, 'axe'), { recursive: true, force: true });
    };

    // Pre-commit interruption: a pending op applies once and reports IDEMPOTENT_REPLAY.
    const preCommit = await createStrictProject();
    await noStarterAssets(preCommit);
    const preRun = await seedStrictRun(preCommit, {
      phase: 'pending_commit',
      stage: 'stage-2-implement',
    });
    await writeFileAt(preCommit.dir, 'src/export.ts', 'export const ok = "pre-commit";\n');
    const commitHash = computeUiOpInputHash({ action: 'commit', payload: {} });
    await beginUiOp({
      repoRoot: preCommit.dir,
      stateDir: STATE_DIR,
      scope: preCommit.scope,
      runId: preRun.runId,
      opId: 'op-commit-pre',
      action: 'commit',
      inputHash: commitHash,
      expectedRev: preRun.rev,
    });
    const preCommitted = await runUiCommand('step', {
      cwd: preCommit.dir,
      run: preRun.runId,
      rev: preRun.rev,
      action: 'commit',
      op: 'op-commit-pre',
      input: '{}',
      approvalDependencies: deps,
    });
    expect(preCommitted.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(preCommitted.phase).toBe('stage3');
    const preHead = await gitHead(preCommit.dir);
    expect(preHead).not.toBe(preCommit.commitSha);
    const preReplay = await runUiCommand('step', {
      cwd: preCommit.dir,
      run: preRun.runId,
      rev: preCommitted.rev,
      action: 'commit',
      op: 'op-commit-pre',
      input: '{}',
      approvalDependencies: deps,
    });
    expect(preReplay.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(preReplay.rev).toBe(preCommitted.rev);
    expect(await gitHead(preCommit.dir)).toBe(preHead);
    expect((await git(preCommit.dir, ['rev-list', '--count', `${preCommit.commitSha}..HEAD`])).trim()).toBe('1');

    // Post-commit interruption: state advanced, op journal pending; do not repeat the commit.
    const postCommit = await createStrictProject();
    await noStarterAssets(postCommit);
    const postRun = await seedStrictRun(postCommit, {
      phase: 'pending_commit',
      stage: 'stage-2-implement',
    });
    await writeFileAt(postCommit.dir, 'src/export.ts', 'export const ok = "post-commit";\n');
    const postOpId = 'op-commit-post';
    await beginUiOp({
      repoRoot: postCommit.dir,
      stateDir: STATE_DIR,
      scope: postCommit.scope,
      runId: postRun.runId,
      opId: postOpId,
      action: 'commit',
      inputHash: commitHash,
      expectedRev: postRun.rev,
    });
    const direct = await commitUiRun({
      repoRoot: postCommit.dir,
      runId: postRun.runId,
      scope: postCommit.scope,
      stateDir: STATE_DIR,
      whitelist: ['src/export.ts'],
      message: `deliver(order-export): ${postRun.runId}`,
    });
    expect(direct.committed).toBe(true);
    const postHead = await gitHead(postCommit.dir);
    const postRecovered = await runUiCommand('step', {
      cwd: postCommit.dir,
      run: postRun.runId,
      rev: postRun.rev,
      action: 'commit',
      op: postOpId,
      input: '{}',
      approvalDependencies: deps,
    });
    expect(postRecovered.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(postRecovered.phase).toBe('stage3');
    expect(postRecovered.rev).toBe(direct.state.rev);
    expect(await gitHead(postCommit.dir)).toBe(postHead);
    expect((await git(postCommit.dir, ['rev-list', '--count', `${postCommit.commitSha}..HEAD`])).trim()).toBe('1');

    // Mid-finalize interruption: the sealed packet is never re-sealed or duplicated.
    const midFinalize = await createStrictProject();
    const midRun = await seedStrictRun(midFinalize);
    const finalizeHash = computeUiOpInputHash({ action: 'finalize', payload: {} });
    await beginUiOp({
      repoRoot: midFinalize.dir,
      stateDir: STATE_DIR,
      scope: midFinalize.scope,
      runId: midRun.runId,
      opId: 'op-finalize-mid',
      action: 'finalize',
      inputHash: finalizeHash,
      expectedRev: midRun.rev,
    });
    const sealed = await finalizeUiRun({
      repoRoot: midFinalize.dir,
      runId: midRun.runId,
      scope: midFinalize.scope,
      stateDir: STATE_DIR,
      commitSha: midFinalize.commitSha,
      round: 1,
      now: '2027-01-01T00:01:00.000Z',
    });
    expect(sealed.phase).toBe('pending_verifier');
    const roundBase = path.join(midFinalize.dir, EVIDENCE_DIR, 'ui-v1', midFinalize.scope, midRun.runId);
    const packetPath = path.join(roundBase, 'round-1', 'packet.json');
    const packetBefore = await readFile(packetPath, 'utf8');
    const midStateBefore = await loadStrictState(midFinalize);
    const midRecovered = await runUiCommand('step', {
      cwd: midFinalize.dir,
      run: midRun.runId,
      rev: midRun.rev,
      action: 'finalize',
      op: 'op-finalize-mid',
      input: '{}',
      approvalDependencies: deps,
    });
    expect(midRecovered.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(midRecovered.phase).toBe('pending_verifier');
    expect(midRecovered.rev).toBe(midStateBefore?.rev);
    expect(await readFile(packetPath, 'utf8')).toBe(packetBefore);
    expect((await readdir(roundBase)).sort()).toEqual(['current.json', 'round-1']);
    expect(await pathExists(path.join(roundBase, 'round-2'))).toBe(false);

    // Pre/post-handoff interruption: same op replays without a duplicate card or side effect.
    const sealedProject = await sealStrictProject();
    const { fixture } = sealedProject;
    const home = await makeTempDir('copilot-deliver-e2e-handoff-home-');
    await writeHandoffHomePrefs(home, fixture.worktreeKey, {
      agent: 'deliver-verifier',
      model: 'Vendor-B/Model-2',
    });
    const env = { HOME: home };
    const handoffState = await loadStrictState(fixture);
    if (!handoffState) throw new Error('expected sealed run');
    const handoffHash = computeUiOpInputHash({ action: 'prepare_handoff', payload: {} });
    await beginUiOp({
      repoRoot: fixture.dir,
      stateDir: STATE_DIR,
      scope: fixture.scope,
      runId: fixture.runId,
      opId: 'op-handoff',
      action: 'prepare_handoff',
      inputHash: handoffHash,
      expectedRev: handoffState.rev,
    });
    const preHandoff = await runUiCommand('step', {
      cwd: fixture.dir,
      run: fixture.runId,
      rev: handoffState.rev,
      action: 'prepare_handoff',
      op: 'op-handoff',
      input: '{}',
      env,
      approvalDependencies: deps,
    });
    expect(preHandoff.phase).toBe('pending_verifier');
    expect(preHandoff.reasonCode).toBe('IDEMPOTENT_REPLAY');
    const preHandoffFacts = preHandoff.facts as {
      nativeCard: { cardShown: boolean; sent: boolean };
      cardParams: { model: string; prompt: string } | null;
      fallback: { mode: string } | null;
    };
    expect(preHandoffFacts.nativeCard).toMatchObject({ cardShown: false, sent: false });
    expect(preHandoffFacts.cardParams?.model).toBe('Vendor-B/Model-2');
    expect(preHandoffFacts.cardParams?.prompt).toContain(fixture.commitSha);
    expect(preHandoffFacts.fallback?.mode).toBe('manual_fresh_chat');
    const handoffStateAfter = await loadStrictState(fixture);
    expect(handoffStateAfter?.rev).toBe(handoffState.rev + 1);
    const postHandoff = await runUiCommand('step', {
      cwd: fixture.dir,
      run: fixture.runId,
      rev: handoffStateAfter?.rev ?? handoffState.rev,
      action: 'prepare_handoff',
      op: 'op-handoff',
      input: '{}',
      env,
      approvalDependencies: deps,
    });
    expect(postHandoff.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(postHandoff.rev).toBe(handoffStateAfter?.rev);
    expect(postHandoff.facts).toEqual(preHandoff.facts);
    expect((await loadStrictState(fixture))?.rev).toBe(handoffStateAfter?.rev);
    const rawState = await readFile(
      path.join(fixture.dir, STATE_DIR, 'ui-v1', fixture.scope, `${fixture.runId}.json`),
      'utf8',
    );
    expect(rawState).not.toContain('Vendor-B/Model-2');
    expect(rawState).not.toContain('prompt');
  });

  it('stops on contract conflict, lock conflict and exhausted repair breakers with BLOCKED.md and exit 3', async () => {
    const conflictRepo = await makeUiRepo();
    const deps = makePolicyDependencies({ state: 'C' });
    const next = await runUiCommand('next', {
      cwd: conflictRepo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    if (next.runId === null) throw new Error('expected run');
    const blocked = await runUiCommand('step', {
      cwd: conflictRepo.root,
      run: next.runId,
      rev: next.rev,
      action: 'stage0_verdict',
      op: 'op-conflict',
      input: JSON.stringify({ status: 'contract_conflict', summary: 'Missing frozen contract field' }),
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(blocked.phase).toBe('blocked');
    expect(uiExitCodeForEnvelope(blocked)).toBe(3);
    expect(await readFileAt(conflictRepo.root, 'BLOCKED.md')).toContain('Missing frozen contract field');

    const lockRepo = await makeUiRepo();
    const lockDeps = makePolicyDependencies({ state: 'C' });
    const lockNext = await runUiCommand('next', {
      cwd: lockRepo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: lockDeps,
    });
    if (lockNext.runId === null) throw new Error('expected run');
    const lock = await acquireWorktreeLock({
      repoRoot: lockRepo.root,
      stateDir: STATE_DIR,
      worktreeKey: lockRepo.worktreeKey,
      scope: lockRepo.scope,
    });
    try {
      await expectUiError(
        runUiCommand('step', {
          cwd: lockRepo.root,
          run: lockNext.runId,
          rev: lockNext.rev,
          action: 'stage0_verdict',
          op: 'op-lock',
          input: JSON.stringify({ status: 'clear' }),
          preflight: readyPreflight(),
          approvalDependencies: lockDeps,
        }),
        'LOCK_CONFLICT',
        2,
      );
    } finally {
      await releaseWorktreeLock({
        repoRoot: lockRepo.root,
        stateDir: STATE_DIR,
        worktreeKey: lockRepo.worktreeKey,
        instance: lock.record.instance,
      });
    }

    const breakerRepo = await makeUiRepo();
    const breakerDeps = makePolicyDependencies({ state: 'C' });
    const breakerNext = await runUiCommand('next', {
      cwd: breakerRepo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: breakerDeps,
    });
    if (breakerNext.runId === null) throw new Error('expected run');
    let rev = breakerNext.rev;
    let counter = 0;
    const breakerStep = async (action: string, payload: unknown, op: string) => {
      const envelope = await runUiCommand('step', {
        cwd: breakerRepo.root,
        run: breakerNext.runId as string,
        rev,
        action,
        op,
        input: JSON.stringify(payload),
        preflight: readyPreflight(),
        approvalDependencies: breakerDeps,
      });
      rev = envelope.rev;
      return envelope;
    };
    await breakerStep('stage0_verdict', { status: 'clear', summary: 'clear' }, opId('op-b', ++counter));
    let trip = await breakerStep('request_repair', { error: 'TypeError: same failure' }, opId('op-b', ++counter));
    expect(trip.phase).toBe('repair');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      trip = await breakerStep('request_repair', { error: 'TypeError: same failure' }, opId('op-b', ++counter));
    }
    expect(trip.phase).toBe('blocked');
    expect(uiExitCodeForEnvelope(trip)).toBe(3);
    expect(await readFileAt(breakerRepo.root, 'BLOCKED.md')).toContain('max-repair-rounds');
    await expectUiError(
      runUiCommand('next', {
        cwd: breakerRepo.root,
        preflight: readyPreflight(),
        approvalDependencies: breakerDeps,
      }),
      'REPAIR_BUDGET_EXHAUSTED',
      3,
    );
    await expectUiError(
      runUiCommand('next', {
        cwd: breakerRepo.root,
        redeliver: true,
        preflight: readyPreflight(),
        approvalDependencies: breakerDeps,
      }),
      'REPAIR_BUDGET_EXHAUSTED',
      3,
    );
    expect((await lstat(path.join(breakerRepo.root, 'BLOCKED.md'))).isFile()).toBe(true);
  });
});
