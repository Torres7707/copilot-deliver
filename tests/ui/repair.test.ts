import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildUiEnvelope,
  makeUiResult,
} from '../../src/ui/protocol.js';
import {
  applyRepairRequest,
  applyRepairRetry,
  assertScopeRepairBudget,
  findScopeRepairBlocker,
} from '../../src/ui/repair.js';
import {
  beginUiOp,
  commitUiOpState,
  computeUiOpInputHash,
  createUiRunState,
  loadUiRunState,
  saveUiRunState,
} from '../../src/ui/store.js';
import { applyStage0Verdict, deriveUiTrust } from '../../src/ui/stage0.js';
import {
  createUiFixtureWithSpec,
  expectUiError,
  seedUiRun,
  UI_SCOPE,
  UI_STATE_DIR,
} from './stage0-helpers.js';

const ERR_A = `${String.fromCharCode(0x1b)}[31mTypeError:${String.fromCharCode(0x1b)}[0m 2027-01-01T10:00:00Z /tmp/wt-a/src/csv.ts:10:2 boom (100ms)`;
const ERR_B = 'TypeError: 2027-01-01T10:01:00Z /Users/dev/app/src/csv.ts:44:7 boom (2.5s)';
const ERR_C = 'TypeError: 2027-01-01T10:02:00Z /tmp/wt-b/src/csv.ts:99:1 boom (320ms)';

describe('UI repair breaker and budget', () => {
  it('trips after three consecutive identical normalized errors and writes BLOCKED.md', async () => {
    const fixture = await createUiFixtureWithSpec({
      phase: 'stage2',
      status: 'running',
      stage: 'stage-2-implement',
      branch: 'deliver/order-export',
    });
    const initial = await loadUiRunState(fixture);
    if (!initial) {
      throw new Error('expected seeded run');
    }
    const opts = { repoRoot: fixture.repoRoot, now: '2027-01-01T00:00:10.000Z' };
    const first = await applyRepairRequest(initial, { error: ERR_A, advice: 'Fix CSV quoting' }, opts);
    expect(first.phase).toBe('repair');
    expect(first.nextAction).toBe('implement_slice');
    expect(first.reasonCode).toBe('REPAIR_REQUIRED');
    expect(first.resultKind).toBe('in_progress');
    expect(first.exitCode).toBe(0);
    expect(first.state.repairRound).toBe(1);
    expect(first.state.sameErrorCount).toBe(1);
    expect(first.state.status).toBe('running');
    expect(first.state.stage).toBe('stage-2-implement');
    expect(first.facts).toMatchObject({ advice: 'Fix CSV quoting', sameErrorCount: 1 });
    expect(first.state.invalidation).toEqual([
      expect.objectContaining({ reason: 'REPAIR_REQUIRED', advice: 'Fix CSV quoting' }),
    ]);
    const fingerprint = first.facts.fingerprint;
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);

    const second = await applyRepairRequest(first.state, { error: ERR_B }, opts);
    expect(second.state.sameErrorCount).toBe(2);
    expect(second.state.repairRound).toBe(2);
    expect(second.facts.fingerprint).toBe(fingerprint);
    expect(second.exitCode).toBe(0);

    const third = await applyRepairRequest(second.state, { error: ERR_C }, opts);
    expect(third.phase).toBe('blocked');
    expect(third.nextAction).toBeNull();
    expect(third.reasonCode).toBe('CIRCUIT_BREAKER_TRIPPED');
    expect(third.resultKind).toBe('blocked');
    expect(third.exitCode).toBe(3);
    expect(third.state.status).toBe('blocked');
    expect(third.state.blockedFilePath).toBe('BLOCKED.md');
    expect(third.state.repairRound).toBe(3);
    expect(third.state.sameErrorCount).toBe(3);
    expect(third.state.attemptedRepairs).toHaveLength(3);
    expect(third.state.invalidation).toHaveLength(3);
    expect(third.facts).toMatchObject({ tripKind: 'same_fingerprint' });

    const blocked = await readFile(path.join(fixture.repoRoot, 'BLOCKED.md'), 'utf8');
    expect(blocked).toContain('# BLOCKED: Order Export');
    expect(blocked).toContain('AC-1');
    expect(blocked).toContain('max-repair-rounds');
    expect(blocked).toContain(String(fingerprint));
  });

  it('caps alternating errors by total repair budget', async () => {
    const fixture = await createUiFixtureWithSpec({
      phase: 'stage2',
      stage: 'stage-2-implement',
      maxRepairRounds: 3,
    });
    const initial = await loadUiRunState(fixture);
    if (!initial) {
      throw new Error('expected seeded run');
    }
    const opts = { repoRoot: fixture.repoRoot };
    const r1 = await applyRepairRequest(initial, { error: 'Error: alpha failed' }, opts);
    const r2 = await applyRepairRequest(r1.state, { error: 'Error: beta failed' }, opts);
    expect(r1.state.sameErrorCount).toBe(1);
    expect(r2.state.sameErrorCount).toBe(1);
    expect(r2.state.repairRound).toBe(2);
    expect(r2.exitCode).toBe(0);

    const r3 = await applyRepairRequest(r2.state, { error: 'Error: gamma failed' }, opts);
    expect(r3.phase).toBe('blocked');
    expect(r3.exitCode).toBe(3);
    expect(r3.reasonCode).toBe('REPAIR_BUDGET_EXHAUSTED');
    expect(r3.facts).toMatchObject({ tripKind: 'total_budget', repairRound: 3, totalBudget: 3 });
    expect(r3.state.attemptedRepairs).toHaveLength(3);
    expect(r3.state.repairRound).toBe(3);
  });

  it('redirects repair to Stage 1 on test/scope change and Stage 2 for impl-only', async () => {
    const fixture = await createUiFixtureWithSpec({
      phase: 'stage3',
      stage: 'stage-3-verify',
    });
    const initial = await loadUiRunState(fixture);
    if (!initial) {
      throw new Error('expected seeded run');
    }
    const testChange = await applyRepairRequest(
      initial,
      {
        error: 'evidence missing for AC-2',
        advice: 'Add mobile viewport assertion',
        testChange: true,
        failedGates: ['evidence'],
      },
      { repoRoot: fixture.repoRoot },
    );
    expect(testChange.phase).toBe('repair');
    expect(testChange.state.stage).toBe('stage-1-contract-tests');
    expect(testChange.nextAction).toBe('prepare_tests');
    expect(testChange.facts).toMatchObject({ failedGates: ['evidence'] });

    const implOnly = await applyRepairRequest(
      testChange.state,
      { error: 'typecheck failed on src/csv.ts' },
      { repoRoot: fixture.repoRoot },
    );
    expect(implOnly.state.stage).toBe('stage-2-implement');
    expect(implOnly.nextAction).toBe('implement_slice');
    expect(implOnly.state.repairRound).toBe(2);
    expect(implOnly.state.sameErrorCount).toBe(1);
  });

  it('rejects forbidden fields and post-blocker repair transitions', async () => {
    const fixture = await createUiFixtureWithSpec({ phase: 'stage2', stage: 'stage-2-implement' });
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    for (const payload of [
      { verdict: 'APPROVE' },
      { commitSha: 'abc123', error: 'boom' },
      { path: '../escape', error: 'boom' },
      { error: 'boom', success: true },
    ]) {
      await expectUiError(
        applyRepairRequest(run, payload, { repoRoot: fixture.repoRoot }),
        'POLICY_FORBIDDEN_FIELD',
        2,
      );
    }
    expect(await loadUiRunState(fixture)).toEqual(run);

    await expectUiError(
      applyRepairRequest(
        { ...run, phase: 'blocked', status: 'blocked' },
        { error: 'boom' },
        { repoRoot: fixture.repoRoot },
      ),
      'INVALID_TRANSITION',
      2,
    );
    await expectUiError(
      applyRepairRetry({ ...run, phase: 'blocked', status: 'blocked' }),
      'INVALID_TRANSITION',
      2,
    );
  });

  it('deduplicates repeated repair op via the T01 op journal', async () => {
    const fixture = await createUiFixtureWithSpec({ phase: 'stage2', stage: 'stage-2-implement' });
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const payload = { error: 'Error: alpha failed', advice: 'Fix it' } as const;
    const inputHash = computeUiOpInputHash({ action: 'request_repair', payload });
    const ctx = {
      repoRoot: fixture.repoRoot,
      stateDir: fixture.stateDir,
      scope: fixture.scope,
      runId: fixture.runId,
    };
    const begun = await beginUiOp({
      ...ctx,
      opId: 'op-repair-1',
      action: 'request_repair',
      inputHash,
      expectedRev: run.rev,
    });
    expect(begun.kind).toBe('started');
    const spy = vi.fn(applyRepairRequest);
    const outcome = await spy(run, payload, { repoRoot: fixture.repoRoot });
    const envelope = buildUiEnvelope({
      runId: fixture.runId,
      rev: run.rev + 1,
      scope: fixture.scope,
      phase: outcome.phase,
      nextAction: outcome.nextAction,
      reasonCode: outcome.reasonCode,
      opId: 'op-repair-1',
      facts: outcome.facts,
      artifacts: outcome.artifacts,
      trust: deriveUiTrust(run),
      result: makeUiResult(outcome.resultKind),
      userMessage: outcome.userMessage,
    });
    const committed = await commitUiOpState({
      ...ctx,
      opId: 'op-repair-1',
      inputHash,
      expectedRev: run.rev,
      nextState: outcome.state,
      result: envelope,
    });
    expect(committed.state.repairRound).toBe(1);
    const replay = await beginUiOp({
      ...ctx,
      opId: 'op-repair-1',
      action: 'request_repair',
      inputHash,
      expectedRev: committed.state.rev,
    });
    expect(replay.kind).toBe('replay');
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await loadUiRunState(ctx))?.repairRound).toBe(1);
    expect((await loadUiRunState(ctx))?.attemptedRepairs).toHaveLength(1);
  });

  it('resumes from repair with retry without incrementing repair count', async () => {
    const fixture = await createUiFixtureWithSpec({ phase: 'stage2', stage: 'stage-2-implement' });
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const requested = await applyRepairRequest(
      run,
      { error: 'Error: alpha failed', testChange: true },
      { repoRoot: fixture.repoRoot },
    );
    const retried = await applyRepairRetry(requested.state, { summary: 'Added missing assertion' });
    expect(retried.phase).toBe('stage1');
    expect(retried.nextAction).toBe('prepare_tests');
    expect(retried.state.stage).toBe('stage-1-contract-tests');
    expect(retried.state.repairRound).toBe(1);
    expect(retried.state.sameErrorCount).toBe(1);
    expect(retried.state.attemptedRepairs).toHaveLength(1);
    expect(retried.exitCode).toBe(0);

    await expectUiError(
      applyRepairRetry(retried.state),
      'INVALID_TRANSITION',
      2,
    );
  });

  it('prevents a new run ID in the same scope from escaping an exhausted repair budget', async () => {
    const fixture = await createUiFixtureWithSpec({
      phase: 'stage2',
      stage: 'stage-2-implement',
      maxRepairRounds: 2,
    });
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const opts = { repoRoot: fixture.repoRoot };
    const r1 = await applyRepairRequest(run, { error: 'Error: alpha' }, opts);
    const r2 = await applyRepairRequest(r1.state, { error: 'Error: beta' }, opts);
    expect(r2.exitCode).toBe(3);
    await saveUiRunState({
      ...fixture,
      state: r2.state,
      expectedRev: run.rev,
    });

    const ctx = {
      repoRoot: fixture.repoRoot,
      stateDir: UI_STATE_DIR,
      scope: UI_SCOPE,
    };
    expect((await findScopeRepairBlocker(ctx))?.runId).toBe(fixture.runId);
    await expectUiError(assertScopeRepairBudget(ctx), 'REPAIR_BUDGET_EXHAUSTED', 3);

    const otherScope = 's-fedcba9876543210';
    await createUiRunState({
      repoRoot: fixture.repoRoot,
      stateDir: UI_STATE_DIR,
      scope: otherScope,
      seed: seedUiRun({ runId: 'run-redeliver', phase: 'stage0', approvalRef: undefined }),
    });
    await expect(
      assertScopeRepairBudget({ ...ctx, scope: otherScope }),
    ).resolves.toBeUndefined();
  });

  it('keys repair budget blockers on structured invalidation rather than blocker copy', async () => {
    const fixture = await createUiFixtureWithSpec({
      phase: 'stage2',
      stage: 'stage-2-implement',
      maxRepairRounds: 3,
    });
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const opts = { repoRoot: fixture.repoRoot };
    let state = run;
    for (let i = 0; i < 3; i += 1) {
      const res = await applyRepairRequest(state, { error: 'TypeError: same failure' }, opts);
      state = res.state;
    }
    expect(state.phase).toBe('blocked');
    expect(state.invalidation[state.invalidation.length - 1]).toMatchObject({
      reason: 'CIRCUIT_BREAKER_TRIPPED',
      tripKind: 'same_fingerprint',
      repairBudgetExhausted: true,
    });

    // Rewriting the human-readable blocker copy must not let a new run escape the budget.
    await saveUiRunState({
      ...fixture,
      state: { ...state, blockerReason: '已停止：请人工处理（本地化文案）' },
      expectedRev: run.rev,
    });
    const ctx = { repoRoot: fixture.repoRoot, stateDir: UI_STATE_DIR, scope: UI_SCOPE };
    expect((await findScopeRepairBlocker(ctx))?.runId).toBe(fixture.runId);
    await expectUiError(assertScopeRepairBudget(ctx), 'REPAIR_BUDGET_EXHAUSTED', 3);
  });

  it('does not treat a contract_conflict blocker as a repair budget blocker', async () => {
    const fixture = await createUiFixtureWithSpec();
    const run = await loadUiRunState(fixture);
    if (!run) {
      throw new Error('expected seeded run');
    }
    const outcome = await applyStage0Verdict(
      run,
      { status: 'contract_conflict', summary: 'Missing avatarUrl field in OpenAPI schema' },
      { repoRoot: fixture.repoRoot },
    );
    expect(outcome.state.phase).toBe('blocked');
    await saveUiRunState({ ...fixture, state: outcome.state, expectedRev: run.rev });

    const ctx = { repoRoot: fixture.repoRoot, stateDir: UI_STATE_DIR, scope: UI_SCOPE };
    expect(await findScopeRepairBlocker(ctx)).toBeNull();
    await expect(assertScopeRepairBudget(ctx)).resolves.toBeUndefined();
  });
});
