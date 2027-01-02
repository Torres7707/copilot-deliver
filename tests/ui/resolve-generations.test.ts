import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureUiDeliveryBranch } from '../../src/ui/branch.js';
import { reanchorUiRun, runUiNext } from '../../src/ui/next.js';
import type { UiApprovalCandidate, UiApprovalResolver } from '../../src/ui/resolve-types.js';
import { computeScopeKey, resolveWorktreeScope } from '../../src/ui/scope.js';
import { listUiRunStates, loadUiRunState, saveUiRunState } from '../../src/ui/store.js';
import {
  SPEC_SHA,
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  git,
  makeApprovalResolver,
  makeUiRepo,
  readyPreflight,
  seedRun,
  sha256Hex,
  trustedCandidate,
  writeSpec,
} from './resolve-helpers.js';

afterEach(cleanupTempDirs);

interface StaleRepo {
  root: string;
  branchRef: string;
  worktreeKey: string;
  scope: string;
  sha: string;
  head: string;
}

async function seedStaleRepo(): Promise<StaleRepo> {
  const repo = await makeUiRepo();
  const sha = await writeSpec(repo.root);
  await git(repo.root, ['add', '--', 'docs/specs/order-export.md']);
  await git(repo.root, ['commit', '-q', '-m', 'spec']);
  const head = await git(repo.root, ['rev-parse', 'HEAD']);
  await seedRun(repo.root, repo.scope.scope, {
    runId: 'run-stale-gen1',
    phase: 'stale',
    status: 'failed',
    specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
    baseSha: head,
  });
  return {
    root: repo.root,
    branchRef: repo.branchRef,
    worktreeKey: repo.scope.worktreeKey,
    scope: repo.scope.scope,
    sha,
    head,
  };
}

describe('T06 multi-generation scope lifecycle', () => {
  it('finds a generation-2 run by no-arg next, explicit runId, and ensureUiDeliveryBranch', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await git(repo.root, ['add', '--', 'docs/specs/order-export.md']);
    await git(repo.root, ['commit', '-q', '-m', 'spec']);
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const first = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const firstState = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: first.runId ?? '',
    });
    if (!firstState) {
      throw new Error('expected generation-1 run');
    }
    await saveUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: first.runId ?? '',
      expectedRev: firstState.rev,
      state: { ...firstState, phase: 'stale', status: 'failed' },
    });

    const secondApproval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const second = await reanchorUiRun({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      redeliver: true,
      resolveApproval: secondApproval.resolveApproval,
    });
    const gen2Scope = computeScopeKey(repo.scope.worktreeKey, repo.branchRef, 2);
    expect(second.scope).toBe(gen2Scope);
    expect(second.runId).not.toBe(first.runId);

    const resumed = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: secondApproval.resolveApproval,
    });
    expect(resumed.runId).toBe(second.runId);
    expect(resumed.scope).toBe(gen2Scope);
    expect(resumed.phase).toBe('stage0');

    const explicit = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: second.runId ?? undefined,
      preflight: readyPreflight,
      resolveApproval: secondApproval.resolveApproval,
    });
    expect(explicit.runId).toBe(second.runId);
    expect(explicit.scope).toBe(gen2Scope);
    expect(explicit.phase).toBe('stage0');

    const secondState = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: gen2Scope,
      runId: second.runId ?? '',
    });
    if (!secondState) {
      throw new Error('expected generation-2 run');
    }
    const advanced = await saveUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: gen2Scope,
      runId: second.runId ?? '',
      expectedRev: secondState.rev,
      state: { ...secondState, phase: 'stage1', stage: 'stage-1-contract-tests' },
    });
    const bound = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: second.runId ?? '',
      expectedRev: advanced.rev,
      opId: 'op-gen2-bind',
      inputHash: sha256Hex(
        JSON.stringify({ action: 'prepare_tests', runId: second.runId, rev: advanced.rev }),
      ),
      resolveApproval: secondApproval.resolveApproval,
    });
    expect(bound.created).toBe(true);
    expect(bound.branchRef).toBe('refs/heads/deliver/order-export');
    expect(bound.state.runId).toBe(second.runId);
    expect(bound.envelope.scope).toBe(bound.scope);
    const deliverScope = await resolveWorktreeScope({ cwd: repo.root });
    expect(deliverScope.branchRef).toBe('refs/heads/deliver/order-export');
    expect(bound.scope).toBe(deliverScope.scope);
    const migrated = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: deliverScope.scope,
      runId: second.runId ?? '',
    });
    expect(migrated?.branchBinding?.branchRef).toBe('refs/heads/deliver/order-export');
    const sealedGen2Main = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: gen2Scope,
      runId: second.runId ?? '',
    });
    expect(sealedGen2Main?.phase).toBe('stale');
    expect(sealedGen2Main?.branchBinding).toBeUndefined();
  });

  it('blocks redeliver true when a generation exhausted its repair budget', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const first = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const firstState = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: first.runId ?? '',
    });
    if (!firstState) {
      throw new Error('expected run');
    }
    await saveUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: first.runId ?? '',
      expectedRev: firstState.rev,
      state: {
        ...firstState,
        phase: 'blocked',
        status: 'blocked',
        invalidation: [
          {
            reason: 'REPAIR_BUDGET_EXHAUSTED',
            repairBudgetExhausted: true,
            at: new Date().toISOString(),
          },
        ],
      },
    });
    await expectUiError(
      reanchorUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        redeliver: true,
        resolveApproval: approval.resolveApproval,
      }),
      'REPAIR_BUDGET_EXHAUSTED',
      3,
    );
    const gen2Scope = computeScopeKey(repo.scope.worktreeKey, repo.branchRef, 2);
    expect(
      await listUiRunStates({ repoRoot: repo.root, stateDir: STATE_DIR, scope: gen2Scope }),
    ).toEqual([]);
  });

  it('probes only the current worktreeKey and branchRef generations', async () => {
    const repo = await makeUiRepo();
    await mkdir(path.join(repo.root, 'apps', 'a'), { recursive: true });
    await mkdir(path.join(repo.root, 'apps', 'b'), { recursive: true });
    const scopeA = await resolveWorktreeScope({ cwd: repo.root, projectRoot: 'apps/a' });
    const scopeB = await resolveWorktreeScope({ cwd: repo.root, projectRoot: 'apps/b' });
    await seedRun(repo.root, scopeA.scope, {
      runId: 'run-a-gen1',
      phase: 'stale',
      status: 'failed',
    });
    const scopeBGen5 = computeScopeKey(scopeB.worktreeKey, scopeB.branchRef, 5);
    await seedRun(repo.root, scopeBGen5, {
      runId: 'run-b-gen5',
      phase: 'stage0',
      status: 'running',
    });
    const otherBranchRef = 'refs/heads/feature/x';
    const scopeAOtherGen7 = computeScopeKey(scopeA.worktreeKey, otherBranchRef, 7);
    await seedRun(repo.root, scopeAOtherGen7, {
      runId: 'run-other-gen7',
      phase: 'stage0',
      status: 'running',
    });
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', SPEC_SHA)],
    });
    const redelivered = await reanchorUiRun({
      cwd: repo.root,
      projectRoot: 'apps/a',
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      redeliver: true,
      resolveApproval: approval.resolveApproval,
    });
    expect(redelivered.scope).toBe(computeScopeKey(scopeA.worktreeKey, scopeA.branchRef, 2));
    expect(redelivered.runId).not.toBe('run-a-gen1');
    expect(
      (
        await loadUiRunState({
          repoRoot: repo.root,
          stateDir: STATE_DIR,
          scope: scopeBGen5,
          runId: 'run-b-gen5',
        })
      )?.phase,
    ).toBe('stage0');
    expect(
      (
        await loadUiRunState({
          repoRoot: repo.root,
          stateDir: STATE_DIR,
          scope: scopeAOtherGen7,
          runId: 'run-other-gen7',
        })
      )?.phase,
    ).toBe('stage0');
  });

  it('rejects a concurrent active run created inside lock before redeliver creation', async () => {
    const { root, branchRef, worktreeKey, scope, sha, head } = await seedStaleRepo();
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    let calls = 0;
    const racingApproval: UiApprovalResolver = async (input) => {
      calls += 1;
      if (calls === 1) {
        await seedRun(root, scope, {
          runId: 'run-race-active',
          phase: 'stage0',
          status: 'running',
        });
      }
      return approval.resolveApproval(input);
    };
    await expectUiError(
      reanchorUiRun({
        cwd: root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        redeliver: true,
        resolveApproval: racingApproval,
      }),
      'ACTIVE_RUN',
      2,
    );
    expect(calls).toBe(1);
    const gen2Scope = computeScopeKey(worktreeKey, branchRef, 2);
    expect(
      await listUiRunStates({ repoRoot: root, stateDir: STATE_DIR, scope: gen2Scope }),
    ).toEqual([]);
    const gen1Runs = await listUiRunStates({
      repoRoot: root,
      stateDir: STATE_DIR,
      scope,
    });
    expect(gen1Runs.filter((run) => run.status === 'running')).toHaveLength(1);
    expect(gen1Runs.find((run) => run.runId === 'run-race-active')?.phase).toBe('stage0');
  });

  const driftVariants: Array<{ name: string; candidates: UiApprovalCandidate[] }> = [
    {
      name: 'changed specDigest',
      candidates: [trustedCandidate('docs/specs/order-export.md', 'f'.repeat(64))],
    },
    {
      name: 'changed origin',
      candidates: [
        {
          specPath: 'docs/specs/order-export.md',
          specDigest: SPEC_SHA,
          origin: 'legacy_explicit',
        },
      ],
    },
    { name: 'removed candidate', candidates: [] },
  ];

  it.each(driftVariants)(
    'rejects candidate drift inside lock before redeliver creation ($name)',
    async ({ candidates }) => {
      const { root, branchRef, worktreeKey, scope, sha, head } = await seedStaleRepo();
      const approval = makeApprovalResolver({
        baseSha: head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      let calls = 0;
      const driftingApproval: UiApprovalResolver = async (input) => {
        calls += 1;
        if (calls === 2) {
          approval.setResolution({ candidates });
        }
        return approval.resolveApproval(input);
      };
      await expectUiError(
        reanchorUiRun({
          cwd: root,
          stateDir: STATE_DIR,
          preflight: readyPreflight,
          redeliver: true,
          resolveApproval: driftingApproval,
        }),
        'NO_CANDIDATE',
        2,
      );
      expect(calls).toBe(2);
      const gen2Scope = computeScopeKey(worktreeKey, branchRef, 2);
      expect(
        await listUiRunStates({ repoRoot: root, stateDir: STATE_DIR, scope: gen2Scope }),
      ).toEqual([]);
      const gen1Runs = await listUiRunStates({
        repoRoot: root,
        stateDir: STATE_DIR,
        scope,
      });
      expect(gen1Runs.map((run) => run.runId)).toEqual(['run-stale-gen1']);
    },
  );
});
