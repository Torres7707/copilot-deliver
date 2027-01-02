import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureUiDeliveryBranch, type EnsureUiDeliveryBranchResult } from '../../src/ui/branch.js';
import { replayResult } from '../../src/ui/branch-ops.js';
import { runUiNext } from '../../src/ui/next.js';
import { resolveWorktreeScope, type WorktreeScope } from '../../src/ui/scope.js';
import { sha256Hex } from '../../src/ui/resolve.js';
import {
  acquireWorktreeLock,
  beginUiOp,
  listUiOps,
  loadUiOpRecord,
  loadUiRunState,
  releaseWorktreeLock,
} from '../../src/ui/store.js';
import type { UiRunState } from '../../src/ui/store.js';
import type { ApprovalResolverFixture } from './resolve-helpers.js';
import {
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  git,
  makeApprovalResolver,
  makeUiRepo,
  readyPreflight,
  runner,
  seedRun,
  trustedCandidate,
  writeSpec,
} from './resolve-helpers.js';

afterEach(cleanupTempDirs);

function opInput(action: string, runId: string, rev: number): string {
  return sha256Hex(JSON.stringify({ action, runId, rev }));
}

async function commitSpec(root: string, specPath: string): Promise<void> {
  await git(root, ['add', '--', specPath]);
  await git(root, ['commit', '-q', '-m', `spec ${specPath}`]);
}

interface BranchFixtureRepo {
  root: string;
  head: string;
  branchRef: string;
  scope: WorktreeScope;
}

interface BranchFixture {
  repo: BranchFixtureRepo;
  run: UiRunState;
  approval: ApprovalResolverFixture;
  sha: string;
  head: string;
}

interface BoundBranch {
  result: EnsureUiDeliveryBranchResult;
  opId: string;
  inputHash: string;
}

async function makeBranchFixture(options?: {
  policyDigest?: string;
}): Promise<BranchFixture> {
  const repo = await makeUiRepo();
  const sha = await writeSpec(repo.root);
  await commitSpec(repo.root, 'docs/specs/order-export.md');
  const head = await git(repo.root, ['rev-parse', 'HEAD']);
  const run = await seedRun(repo.root, repo.scope.scope, {
    specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
    approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
    baseSha: head,
    expectedHead: head,
    phase: 'stage1',
    stage: 'stage-1-contract-tests',
    ...(options?.policyDigest ? { policyDigest: options.policyDigest } : {}),
  });
  const approval = makeApprovalResolver({
    baseSha: head,
    ...(options?.policyDigest ? { policyDigest: options.policyDigest } : {}),
    candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
  });
  return { repo, run, approval, sha, head };
}

async function uiOpRecord(input: {
  root: string;
  scope: string;
  runId: string;
  opId: string;
}) {
  return loadUiOpRecord({
    repoRoot: input.root,
    stateDir: STATE_DIR,
    scope: input.scope,
    runId: input.runId,
    opId: input.opId,
  }).catch(() => null);
}

async function startPendingOp(
  fixture: BranchFixture,
  opId: string,
): Promise<string> {
  const { repo, run } = fixture;
  const inputHash = opInput('prepare_tests', run.runId, run.rev);
  const lock = await acquireWorktreeLock({
    repoRoot: repo.root,
    stateDir: STATE_DIR,
    worktreeKey: repo.scope.worktreeKey,
    scope: repo.scope.scope,
  });
  const op = await beginUiOp({
    repoRoot: repo.root,
    stateDir: STATE_DIR,
    scope: repo.scope.scope,
    runId: run.runId,
    opId,
    action: 'prepare_tests',
    inputHash,
    expectedRev: run.rev,
  });
  expect(op.kind).toBe('started');
  // Simulate a crash: release the lock without checkout or commitUiOpState.
  await releaseWorktreeLock({
    repoRoot: repo.root,
    stateDir: STATE_DIR,
    worktreeKey: repo.scope.worktreeKey,
    instance: lock.record.instance,
  });
  return inputHash;
}

async function bindOnce(fixture: BranchFixture, opId = 'op-bind-1'): Promise<BoundBranch> {
  const { repo, run, approval } = fixture;
  const inputHash = opInput('prepare_tests', run.runId, run.rev);
  const result = await ensureUiDeliveryBranch({
    cwd: repo.root,
    stateDir: STATE_DIR,
    runId: run.runId,
    expectedRev: run.rev,
    opId,
    inputHash,
    resolveApproval: approval.resolveApproval,
  });
  return { result, opId, inputHash };
}

async function replayBound(
  fixture: BranchFixture,
  bound: BoundBranch,
): Promise<EnsureUiDeliveryBranchResult> {
  return ensureUiDeliveryBranch({
    cwd: fixture.repo.root,
    stateDir: STATE_DIR,
    runId: fixture.run.runId,
    expectedRev: bound.result.state.rev,
    opId: bound.opId,
    inputHash: bound.inputHash,
    resolveApproval: fixture.approval.resolveApproval,
  });
}

describe('T06 crash recovery - pre-checkout vs post-checkout', () => {
  it('pre-checkout retry leaves approval unconsumed on checkout failure, then binds once', async () => {
    const fixture = await makeBranchFixture();
    const { repo, run, approval } = fixture;
    const opId = 'op-crash-pre-checkout';
    const inputHash = await startPendingOp(fixture, opId);

    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(await git(repo.root, ['rev-parse', '--verify', '--quiet', 'deliver/order-export']).catch(() => 'missing')).toBe('missing');
    const pending = await uiOpRecord({ root: repo.root, scope: repo.scope.scope, runId: run.runId, opId });
    expect(pending?.status).toBe('pending');

    // Force checkout to fail on the retry: the pending op is rolled back, never completed,
    // and the approval must remain unconsumed.
    const indexLock = path.join(repo.root, '.git', 'index.lock');
    await writeFile(indexLock, '', 'utf8');
    try {
      await expectUiError(
        ensureUiDeliveryBranch({
          cwd: repo.root,
          stateDir: STATE_DIR,
          runId: run.runId,
          expectedRev: run.rev,
          opId,
          inputHash,
          resolveApproval: approval.resolveApproval,
        }),
        'BRANCH_CONFLICT',
        2,
      );
    } finally {
      await rm(indexLock, { force: true });
    }
    const afterFailedRetry = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(afterFailedRetry?.branchBinding).toBeUndefined();
    expect(afterFailedRetry?.phase).toBe('stage1');
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(await git(repo.root, ['rev-parse', '--verify', '--quiet', 'deliver/order-export']).catch(() => 'missing')).toBe('missing');
    const stillPending = await uiOpRecord({ root: repo.root, scope: repo.scope.scope, runId: run.runId, opId });
    expect(stillPending?.status).toBe('pending');

    const result = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId,
      inputHash,
      resolveApproval: approval.resolveApproval,
    });
    expect(result.created).toBe(true);
    expect(result.envelope.scope).toBe(result.scope);
    expect(result.state.branchBinding?.opId).toBe(opId);
    expect(result.state.branchBinding?.consumed).toBe(true);
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/deliver/order-export');
    const branchScope = await resolveWorktreeScope({ cwd: repo.root });
    const completed = await uiOpRecord({
      root: repo.root,
      scope: branchScope.scope,
      runId: run.runId,
      opId,
    });
    expect(completed?.status).toBe('completed');
    expect(completed?.revAfter).toBe(run.rev + 1);
    const sealedOld = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(sealedOld?.branchBinding).toBeUndefined();
    expect(sealedOld?.phase).toBe('stale');
  });

  it('post-checkout retry recovers binding once without recreating the branch or duplicating ops', async () => {
    const fixture = await makeBranchFixture();
    const { repo, run, approval } = fixture;
    const opId = 'op-crash-post-checkout';
    const inputHash = await startPendingOp(fixture, opId);
    await git(repo.root, ['checkout', '-q', '-b', 'deliver/order-export', fixture.head]);

    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/deliver/order-export');
    const before = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(before?.branchBinding).toBeUndefined();
    const pending = await uiOpRecord({ root: repo.root, scope: repo.scope.scope, runId: run.runId, opId });
    expect(pending?.status).toBe('pending');

    const recovered = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId,
      inputHash,
      resolveApproval: approval.resolveApproval,
    });
    expect(recovered.branchRef).toBe('refs/heads/deliver/order-export');
    expect(recovered.state.branchBinding?.opId).toBe(opId);
    expect(recovered.state.branchBinding?.consumed).toBe(true);
    expect(recovered.state.rev).toBe(run.rev + 1);
    const branchScope = await resolveWorktreeScope({ cwd: repo.root });
    expect(branchScope.branchRef).toBe('refs/heads/deliver/order-export');
    expect(recovered.scope).toBe(branchScope.scope);
    expect(recovered.envelope.scope).toBe(recovered.scope);
    const completed = await uiOpRecord({
      root: repo.root,
      scope: branchScope.scope,
      runId: run.runId,
      opId,
    });
    expect(completed?.status).toBe('completed');
    expect(completed?.revBefore).toBe(run.rev);
    expect(completed?.revAfter).toBe(run.rev + 1);
    expect(await uiOpRecord({ root: repo.root, scope: repo.scope.scope, runId: run.runId, opId })).toBeNull();
    const sealedMain = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(sealedMain?.phase).toBe('stale');
    expect(sealedMain?.branchBinding).toBeUndefined();
    const migrated = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: branchScope.scope,
      runId: run.runId,
    });
    expect(migrated?.branchBinding?.branchRef).toBe('refs/heads/deliver/order-export');

    const replayed = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: recovered.state.rev,
      opId,
      inputHash,
      resolveApproval: approval.resolveApproval,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.envelope.scope).toBe(replayed.scope);
    expect(replayed.branchRef).toBe('refs/heads/deliver/order-export');
    expect(replayed.state.branchBinding?.opId).toBe(opId);
    expect(replayed.state.rev).toBe(recovered.state.rev);
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/deliver/order-export');
    expect(
      await git(repo.root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/deliver/order-export']),
    ).toBe('deliver/order-export');
    expect(await git(repo.root, ['rev-parse', 'HEAD'])).toBe(fixture.head);
    const ops = await listUiOps({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: branchScope.scope,
      runId: run.runId,
    });
    expect(ops).toHaveLength(1);
    const resumed = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(resumed.runId).toBe(run.runId);
    expect(resumed.scope).toBe(branchScope.scope);
    expect(resumed.phase).toBe('stage1');
  });

  it('validates locked policy before reconciling a pre-checkout pending op', async () => {
    const fixture = await makeBranchFixture();
    const { repo, run, approval } = fixture;
    const opId = 'op-pre-checkout-policy';
    const inputHash = await startPendingOp(fixture, opId);
    approval.setResolution({ policyDigest: 'policy-digest-2' });

    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: run.rev,
        opId,
        inputHash,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(JSON.stringify(stale?.invalidation)).toContain('policy digest drift');
    const op = await uiOpRecord({ root: repo.root, scope: repo.scope.scope, runId: run.runId, opId });
    expect(op?.status).toBe('pending');
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(await git(repo.root, ['rev-parse', '--verify', '--quiet', 'deliver/order-export']).catch(() => 'missing')).toBe('missing');
  });

  it('validates locked spec digest before reconciling a post-checkout pending op', async () => {
    const fixture = await makeBranchFixture();
    const { repo, run, approval } = fixture;
    const opId = 'op-post-checkout-spec';
    const inputHash = await startPendingOp(fixture, opId);
    await git(repo.root, ['checkout', '-q', '-b', 'deliver/order-export', fixture.head]);
    const newSha = await writeSpec(
      repo.root,
      'docs/specs/order-export.md',
      '# Order Export\n\n## AC-1\nChanged after checkout.\n',
    );
    approval.setResolution({ candidates: [trustedCandidate('docs/specs/order-export.md', newSha)] });

    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: run.rev,
        opId,
        inputHash,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(stale?.branchBinding).toBeUndefined();
    expect(JSON.stringify(stale?.invalidation)).toContain('spec bytes drift');
    const op = await uiOpRecord({ root: repo.root, scope: repo.scope.scope, runId: run.runId, opId });
    expect(op?.status).toBe('pending');
  });
});

describe('T06 locked policy/anchor/digest validation before replay', () => {
  it('persists stale and refuses replay when policyDigest changes to another valid State A', async () => {
    const fixture = await makeBranchFixture();
    const bound = await bindOnce(fixture);
    fixture.approval.setResolution({ policyDigest: 'policy-digest-2' });

    await expectUiError(replayBound(fixture, bound), 'POLICY_REFUSED', 2);
    const stale = await loadUiRunState({
      repoRoot: fixture.repo.root,
      stateDir: STATE_DIR,
      scope: bound.result.scope,
      runId: fixture.run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(JSON.stringify(stale?.invalidation)).toContain('policy digest drift');
    expect(await git(fixture.repo.root, ['rev-parse', 'HEAD'])).toBe(fixture.head);
  });

  it('persists stale and refuses replay when policyDigest changes to valid State C legacy policy', async () => {
    const fixture = await makeBranchFixture();
    const bound = await bindOnce(fixture);
    fixture.approval.setResolution({
      policyDigest: 'none',
      candidates: [
        {
          specPath: 'docs/specs/order-export.md',
          specDigest: fixture.sha,
          origin: 'legacy_explicit',
        },
      ],
    });

    await expectUiError(replayBound(fixture, bound), 'POLICY_REFUSED', 2);
    const stale = await loadUiRunState({
      repoRoot: fixture.repo.root,
      stateDir: STATE_DIR,
      scope: bound.result.scope,
      runId: fixture.run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(JSON.stringify(stale?.invalidation)).toContain('policy digest drift');
  });

  it('persists stale and refuses replay when the baseline baseSha changes', async () => {
    const fixture = await makeBranchFixture();
    const initialHead = fixture.repo.head;
    const bound = await bindOnce(fixture);
    fixture.approval.setResolution({ baseSha: initialHead });

    await expectUiError(replayBound(fixture, bound), 'POLICY_REFUSED', 2);
    const stale = await loadUiRunState({
      repoRoot: fixture.repo.root,
      stateDir: STATE_DIR,
      scope: bound.result.scope,
      runId: fixture.run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(JSON.stringify(stale?.invalidation)).toContain('baseline drift');
  });

  it('persists stale and refuses replay when HEAD moves away from the recorded binding anchor', async () => {
    const fixture = await makeBranchFixture();
    const bound = await bindOnce(fixture);
    await writeFile(path.join(fixture.repo.root, 'after-bind.txt'), 'drift\n', 'utf8');
    await git(fixture.repo.root, ['add', 'after-bind.txt']);
    await git(fixture.repo.root, ['commit', '-q', '-m', 'head drift']);
    const movedHead = await git(fixture.repo.root, ['rev-parse', 'HEAD']);
    expect(movedHead).not.toBe(fixture.head);

    await expectUiError(replayBound(fixture, bound), 'POLICY_REFUSED', 2);
    const stale = await loadUiRunState({
      repoRoot: fixture.repo.root,
      stateDir: STATE_DIR,
      scope: bound.result.scope,
      runId: fixture.run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(JSON.stringify(stale?.invalidation)).toContain('head');
  });

  it('persists stale and refuses replay when the spec digest changes', async () => {
    const fixture = await makeBranchFixture();
    const bound = await bindOnce(fixture);
    const newSha = await writeSpec(
      fixture.repo.root,
      'docs/specs/order-export.md',
      '# Order Export\n\n## AC-1\nDrifted spec bytes.\n',
    );
    expect(newSha).not.toBe(fixture.sha);
    fixture.approval.setResolution({
      candidates: [trustedCandidate('docs/specs/order-export.md', newSha)],
    });

    await expectUiError(replayBound(fixture, bound), 'POLICY_REFUSED', 2);
    const stale = await loadUiRunState({
      repoRoot: fixture.repo.root,
      stateDir: STATE_DIR,
      scope: bound.result.scope,
      runId: fixture.run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(JSON.stringify(stale?.invalidation)).toContain('spec bytes drift');
  });

  it('persists stale and refuses replay when branch identity differs from the recorded binding', async () => {
    const fixture = await makeBranchFixture();
    const bound = await bindOnce(fixture);
    await git(fixture.repo.root, ['checkout', '-q', '-b', 'feature/elsewhere']);

    await expectUiError(replayBound(fixture, bound), 'POLICY_REFUSED', 2);
    const stale = await loadUiRunState({
      repoRoot: fixture.repo.root,
      stateDir: STATE_DIR,
      scope: bound.result.scope,
      runId: fixture.run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(JSON.stringify(stale?.invalidation)).toContain('branch binding drift');
  });
});

describe('T06 replay envelope scope alignment', () => {
  it('reports the op scope key on the replayed envelope', async () => {
    const fixture = await makeBranchFixture();
    const { repo, run, approval, head } = fixture;
    const recordedScope = 's-1111111111111111';
    const currentScope = { ...repo.scope, scope: 's-2222222222222222' };
    await seedRun(repo.root, recordedScope, {
      runId: run.runId,
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
      branchBinding: {
        branchRef: 'refs/heads/deliver/order-export',
        sourceRef: 'refs/heads/main',
        targetRef: 'refs/heads/deliver/order-export',
        startHead: head,
        opId: 'op-replay-scope',
        boundAt: '2027-01-01T00:00:00.000Z',
        consumed: true,
        consumedAt: '2027-01-01T00:00:00.000Z',
      },
    });
    const result = await replayResult(
      {
        runner,
        root: repo.root,
        stateDir: STATE_DIR,
        scope: currentScope,
        opScopeId: recordedScope,
        foundBranchRef: 'refs/heads/main',
        run,
        options: {
          cwd: repo.root,
          stateDir: STATE_DIR,
          runId: run.runId,
          expectedRev: run.rev,
          opId: 'op-replay-scope',
          inputHash: opInput('prepare_tests', run.runId, run.rev),
          resolveApproval: approval.resolveApproval,
        },
        branchPrefix: 'deliver/',
      },
      'replay',
      'op-replay-scope',
      run.rev + 1,
    );
    expect(result.scope).toBe(recordedScope);
    expect(result.envelope.scope).toBe(result.scope);
  });
});
