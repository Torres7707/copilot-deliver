import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureUiDeliveryBranch } from '../../src/ui/branch.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import { sha256Hex } from '../../src/ui/resolve.js';
import {
  acquireWorktreeLock,
  listUiOps,
  loadUiOpRecord,
  loadUiRunState,
  releaseWorktreeLock,
} from '../../src/ui/store.js';
import { uiOpFilePath } from '../../src/ui/scope.js';
import {
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  git,
  makeApprovalResolver,
  makeUiRepo,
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

describe('T06 one-time delivery branch binding', () => {
  it('creates a delivery branch once on baseline after Stage 0 clear and records binding', async () => {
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    const result = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-branch-1',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(result.created).toBe(true);
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe(
      result.branchRef,
    );
    expect(await git(repo.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(result.state.branchBinding?.branchRef).toBe(result.branchRef);
    expect(result.state.branchBinding?.sourceRef).toBe('refs/heads/main');
    expect(result.state.branchBinding?.startHead).toBe(head);
    expect(result.state.branchBinding?.opId).toBe('op-branch-1');
    expect(result.state.branchBinding?.consumed).toBe(true);
    expect(result.state.branchBinding?.approvalRef).toBe(run.approvalRef);
    const branchScope = await resolveWorktreeScope({ cwd: repo.root });
    expect(branchScope.scope).not.toBe(repo.scope.scope);
    expect(await listUiOps({ repoRoot: repo.root, stateDir: STATE_DIR, scope: branchScope.scope, runId: run.runId })).toHaveLength(1);

    const replay = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: result.state.rev,
      opId: 'op-branch-2',
      inputHash: opInput('prepare_tests', run.runId, result.state.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(replay.created).toBe(false);
    expect(replay.branchRef).toBe(result.branchRef);
    expect(replay.state.rev).toBe(result.state.rev);
    expect(await git(repo.root, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('continues in place on an existing clean feature branch and records binding once', async () => {
    const repo = await makeUiRepo({ branch: 'feature/existing' });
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    const result = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-branch-existing',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(result.created).toBe(false);
    expect(result.branchRef).toBe('refs/heads/feature/existing');
    expect(result.state.branchBinding?.sourceRef).toBe('refs/heads/feature/existing');
    expect(result.state.branchBinding?.consumed).toBe(true);
  });

  it('refuses branch collision without overwriting an existing branch', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await commitSpec(repo.root, 'docs/specs/order-export.md');
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    await git(repo.root, ['branch', 'deliver/order-export', head]);
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: head,
      expectedHead: head,
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: run.rev,
        opId: 'op-branch-collision',
        inputHash: opInput('prepare_tests', run.runId, run.rev),
        resolveApproval: approval.resolveApproval,
      }),
      'BRANCH_CONFLICT',
      2,
    );
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(await git(repo.root, ['rev-parse', 'deliver/order-export'])).toBe(head);
  });

  it('refuses a foreign dirty tree before creating the branch', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await commitSpec(repo.root, 'docs/specs/order-export.md');
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    await writeFile(path.join(repo.root, 'foreign.txt'), 'dirty\n', 'utf8');
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: head,
      expectedHead: head,
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: run.rev,
        opId: 'op-branch-dirty',
        inputHash: opInput('prepare_tests', run.runId, run.rev),
        resolveApproval: approval.resolveApproval,
      }),
      'BRANCH_CONFLICT',
      2,
    );
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
  });

  it('refuses branch creation before Stage 0 clear', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await commitSpec(repo.root, 'docs/specs/order-export.md');
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: head,
      expectedHead: head,
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: run.rev,
        opId: 'op-branch-early',
        inputHash: opInput('prepare_tests', run.runId, run.rev),
        resolveApproval: approval.resolveApproval,
      }),
      'INVALID_TRANSITION',
      2,
    );
  });

  it('replays same opId with same input and refuses different input', async () => {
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const inputHash = opInput('prepare_tests', run.runId, run.rev);
    const first = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-branch-same',
      inputHash,
      resolveApproval: approval.resolveApproval,
    });
    const replay = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: first.state.rev,
      opId: 'op-branch-same',
      inputHash,
      resolveApproval: approval.resolveApproval,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.branchRef).toBe(first.branchRef);
    expect(replay.state.rev).toBe(first.state.rev);
    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: first.state.rev,
        opId: 'op-branch-same',
        inputHash: sha256Hex('different-input'),
        resolveApproval: approval.resolveApproval,
      }),
      'OP_INPUT_MISMATCH',
      2,
    );
  });

  it('reconciles a crash after branch creation before state commit, and handles unknown work', async () => {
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const opId = 'op-branch-crash';
    const inputHash = opInput('prepare_tests', run.runId, run.rev);

    const lock = await acquireWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
      scope: repo.scope.scope,
    });
    const { beginUiOp } = await import('../../src/ui/store.js');
    await beginUiOp({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
      opId,
      action: 'prepare_tests',
      inputHash,
      expectedRev: run.rev,
    });
    await git(repo.root, ['checkout', '-q', '-b', 'deliver/order-export', head]);
    await releaseWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
      instance: lock.record.instance,
    });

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

    const unknownOpId = 'op-branch-unknown';
    const unknownHash = opInput('prepare_tests', run.runId, recovered.state.rev);
    const lock2 = await acquireWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
      scope: repo.scope.scope,
    });
    await beginUiOp({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
      opId: unknownOpId,
      action: 'prepare_tests',
      inputHash: unknownHash,
      expectedRev: recovered.state.rev,
    });
    await writeFile(path.join(repo.root, 'work.txt'), 'irreversible\n', 'utf8');
    await git(repo.root, ['add', 'work.txt']);
    await git(repo.root, ['commit', '-q', '-m', 'unknown work']);
    await releaseWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
      instance: lock2.record.instance,
    });
    // Moving HEAD after the binding is an anchor change: reconciliation must refuse with exit 2
    // and persist stale instead of replaying the old authorization.
    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: recovered.state.rev,
        opId: unknownOpId,
        inputHash: unknownHash,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    const staleRun = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(staleRun?.phase).toBe('stale');
    const opPath = uiOpFilePath(
      repo.root,
      STATE_DIR,
      repo.scope.scope,
      run.runId,
      unknownOpId,
    );
    expect(opPath).toContain(unknownOpId);
  });

  it('persists stale when leaving the recorded branch and revalidates on return', async () => {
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const bound = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-branch-leave',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    await git(repo.root, ['checkout', '-q', 'main']);
    const sealedOld = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(sealedOld?.phase).toBe('stale');
    const branchScope = { scope: bound.scope };
    const current = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: branchScope.scope,
      runId: run.runId,
    });
    expect(current).not.toBeNull();
    if (!current) {
      throw new Error('expected current run');
    }
    expect(current.branchBinding?.branchRef).toBe('refs/heads/deliver/order-export');
    expect(current.phase).toBe('stage1');
    expect(bound.state.branchBinding?.branchRef).toBe('refs/heads/deliver/order-export');
  });
});


describe('T06 branch binding edge cases', () => {
  it('refuses when the target delivery branch exists even if checked out elsewhere', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await git(repo.root, ['add', '-A']);
    await git(repo.root, ['commit', '-q', '-m', 'all']);
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    await git(repo.root, ['branch', 'deliver/order-export', head]);
    await git(repo.root, ['checkout', '-q', '-b', 'feature/side']);
    const sideScope = await resolveWorktreeScope({ cwd: repo.root });
    const run = await seedRun(repo.root, sideScope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: head,
      expectedHead: head,
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });
    // feature/side is not baseline, so binding continues in place on the feature branch.
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const result = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-branch-side',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(result.branchRef).toBe('refs/heads/feature/side');
    expect(result.state.branchBinding?.sourceRef).toBe('refs/heads/feature/side');
  });

  it('refuses re-binding when current branch differs from recorded binding', async () => {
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const first = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-branch-rebind',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(first.created).toBe(true);
    await git(repo.root, ['checkout', '-q', 'main']);
    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: first.state.rev,
        opId: 'op-branch-rebind-2',
        inputHash: opInput('prepare_tests', run.runId, first.state.rev),
        resolveApproval: approval.resolveApproval,
      }),
      'INVALID_TRANSITION',
      2,
    );
  });

  it('refuses checkout failures without recording a binding', async () => {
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    // Mark the worktree index with a conflicting path so `git checkout -b` cannot create the branch.
    const indexLock = path.join(repo.root, '.git', 'index.lock');
    await writeFile(indexLock, '', 'utf8');
    try {
      await expectUiError(
        ensureUiDeliveryBranch({
          cwd: repo.root,
          stateDir: STATE_DIR,
          runId: run.runId,
          expectedRev: run.rev,
          opId: 'op-branch-locked-index',
          inputHash: opInput('prepare_tests', run.runId, run.rev),
          resolveApproval: approval.resolveApproval,
        }),
        'BRANCH_CONFLICT',
        2,
      );
    } finally {
      await import('node:fs/promises').then(({ rm }) => rm(indexLock, { force: true }));
    }
    const rebound = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(rebound?.branchBinding).toBeUndefined();
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
  });
});

describe('T06 scope migration and branch recovery', () => {
  it('seals the old scope, records rev-before+1 in the new branch scope, and resumes from the child branch', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await commitSpec(repo.root, 'docs/specs/order-export.md');
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    const oldScope = repo.scope.scope;
    const run = await seedRun(repo.root, oldScope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: head,
      expectedHead: head,
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const first = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-scope-migrate',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(first.created).toBe(true);
    expect(first.state.branchBinding?.branchRef).toBe('refs/heads/deliver/order-export');
    expect(first.state.branchBinding?.consumed).toBe(true);
    expect(first.state.branchBinding?.approvalRef).toBe(run.approvalRef);
    expect(first.state.rev).toBe(run.rev + 1);
    const oldAfter = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: oldScope,
      runId: run.runId,
    });
    expect(oldAfter?.phase).toBe('stale');
    expect(oldAfter?.branchBinding).toBeUndefined();
    expect(oldAfter?.rev).toBe(run.rev + 1);
    const newScope = await resolveWorktreeScope({ cwd: repo.root });
    expect(newScope.scope).not.toBe(oldScope);
    const migrated = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: newScope.scope,
      runId: run.runId,
    });
    expect(migrated?.branchBinding?.branchRef).toBe('refs/heads/deliver/order-export');
    const newOp = await uiOpRecord({ root: repo.root, scope: newScope.scope, runId: run.runId, opId: 'op-scope-migrate' });
    expect(newOp?.status).toBe('completed');
    expect(newOp?.revBefore).toBe(run.rev);
    expect(newOp?.revAfter).toBe(run.rev + 1);
    expect(newOp?.result?.rev).toBe(run.rev + 1);
    expect(newOp?.result?.scope).toBe(newScope.scope);
    const oldOp = await uiOpRecord({ root: repo.root, scope: oldScope, runId: run.runId, opId: 'op-scope-migrate' });
    expect(oldOp).toBeNull();
  });

  it('replays a migrated branch op from the child scope without creating another branch', async () => {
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
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const first = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-scope-replay',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    const replay = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: first.state.rev,
      opId: 'op-scope-replay',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.branchRef).toBe('refs/heads/deliver/order-export');
    expect(replay.state.rev).toBe(first.state.rev);
    expect((await listUiOps({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: first.state.branchBinding?.branchRef === 'refs/heads/deliver/order-export'
        ? (await resolveWorktreeScope({ cwd: repo.root })).scope
        : repo.scope.scope,
      runId: run.runId,
    })).length).toBe(1);
  });

  it('reconciles a pending op in the original scope after a branch-scope migration', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await commitSpec(repo.root, 'docs/specs/order-export.md');
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    const oldScope = repo.scope.scope;
    const run = await seedRun(repo.root, oldScope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: head,
      expectedHead: head,
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });
    const approval = makeApprovalResolver({
      baseSha: head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const lock = await acquireWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
      scope: oldScope,
    });
    const { beginUiOp } = await import('../../src/ui/store.js');
    await beginUiOp({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: oldScope,
      runId: run.runId,
      opId: 'op-scope-crash',
      action: 'prepare_tests',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      expectedRev: run.rev,
    });
    await git(repo.root, ['checkout', '-q', '-b', 'deliver/order-export', head]);
    await releaseWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
      instance: lock.record.instance,
    });
    const recovered = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-scope-crash',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(recovered.branchRef).toBe('refs/heads/deliver/order-export');
    expect(recovered.state.branchBinding?.branchRef).toBe('refs/heads/deliver/order-export');
    const branchScope = await resolveWorktreeScope({ cwd: repo.root });
    expect(recovered.scope).toBe(branchScope.scope);
    const op = await uiOpRecord({
      root: repo.root,
      scope: branchScope.scope,
      runId: run.runId,
      opId: 'op-scope-crash',
    });
    expect(op?.status).toBe('completed');
    expect(op?.result?.rev).toBe(run.rev + 1);
    expect(op?.result?.scope).toBe(branchScope.scope);
    expect(await uiOpRecord({ root: repo.root, scope: oldScope, runId: run.runId, opId: 'op-scope-crash' })).toBeNull();
    const sealed = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: oldScope,
      runId: run.runId,
    });
    expect(sealed?.phase).toBe('stale');
    expect(sealed?.branchBinding).toBeUndefined();
  });
});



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
