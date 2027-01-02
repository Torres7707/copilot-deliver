import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureUiDeliveryBranch } from '../../src/ui/branch.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { sha256Hex } from '../../src/ui/resolve.js';
import type { UiApprovalResolver } from '../../src/ui/resolve-types.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import { loadUiRunState } from '../../src/ui/store.js';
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

describe('T06 projectRoot and scope ownership isolation', () => {
  it('isolates apps/a and apps/b runs sharing a runId with different approvals in one worktree', async () => {
    const repo = await makeUiRepo();
    await mkdir(path.join(repo.root, 'apps/a/docs/specs'), { recursive: true });
    await mkdir(path.join(repo.root, 'apps/b/docs/specs'), { recursive: true });
    const shaA = await writeSpec(repo.root, 'apps/a/docs/specs/a.md', '# App A\n\n## AC-1\nA.\n');
    const shaB = await writeSpec(repo.root, 'apps/b/docs/specs/b.md', '# App B\n\n## AC-1\nB.\n');
    await git(repo.root, ['add', '-A']);
    await git(repo.root, ['commit', '-q', '-m', 'app specs']);
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    const appA = await realpath(path.join(repo.root, 'apps/a'));
    const appB = await realpath(path.join(repo.root, 'apps/b'));
    const scopeA = await resolveWorktreeScope({ cwd: repo.root, projectRoot: 'apps/a' });
    const scopeB = await resolveWorktreeScope({ cwd: repo.root, projectRoot: 'apps/b' });
    expect(scopeA.worktreeKey).not.toBe(scopeB.worktreeKey);
    expect(scopeA.scope).not.toBe(scopeB.scope);

    const runId = 'run-shared';
    const runA = await seedRun(repo.root, scopeA.scope, {
      runId,
      slug: 'app-a',
      input: 'docs/specs/a.md',
      specPath: 'docs/specs/a.md',
      specDigest: { path: 'docs/specs/a.md', sha256: shaA },
      approvalRef: `trusted:docs/specs/a.md@${shaA}`,
      baseSha: head,
      startHead: head,
      expectedHead: head,
      policyDigest: 'policy-a',
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });
    const runB = await seedRun(repo.root, scopeB.scope, {
      runId,
      slug: 'app-b',
      input: 'docs/specs/b.md',
      specPath: 'docs/specs/b.md',
      specDigest: { path: 'docs/specs/b.md', sha256: shaB },
      approvalRef: `trusted:docs/specs/b.md@${shaB}`,
      baseSha: head,
      startHead: head,
      expectedHead: head,
      policyDigest: 'policy-b',
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });

    const approvalA = makeApprovalResolver({
      baseSha: head,
      policyDigest: 'policy-a',
      candidates: [trustedCandidate('docs/specs/a.md', shaA)],
    });
    const approvalB = makeApprovalResolver({
      baseSha: head,
      policyDigest: 'policy-b',
      candidates: [trustedCandidate('docs/specs/b.md', shaB)],
    });
    const seen: Array<{ cwd: string; worktreeKey: string; project: 'a' | 'b' }> = [];
    const resolveApproval: UiApprovalResolver = async (input) => {
      const resolved = await realpath(input.cwd);
      if (resolved === appA) {
        seen.push({ cwd: input.cwd, worktreeKey: input.worktreeKey, project: 'a' });
        return approvalA.resolveApproval(input);
      }
      if (resolved === appB) {
        seen.push({ cwd: input.cwd, worktreeKey: input.worktreeKey, project: 'b' });
        return approvalB.resolveApproval(input);
      }
      throw new UiProtocolError(`Unexpected approval cwd: ${input.cwd}`, {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
      });
    };

    // cwd subdirectory inside the worktree derives the actual projectRoot for apps/a.
    const resultA = await ensureUiDeliveryBranch({
      cwd: appA,
      stateDir: STATE_DIR,
      runId,
      expectedRev: runA.rev,
      opId: 'op-app-a',
      inputHash: opInput('prepare_tests', runId, runA.rev),
      resolveApproval,
    });
    expect(resultA.created).toBe(true);
    expect(resultA.branchRef).toBe('refs/heads/deliver/app-a');
    expect(resultA.state.branchBinding?.branchRef).toBe('refs/heads/deliver/app-a');
    expect(seen).toEqual([{ cwd: appA, worktreeKey: scopeA.worktreeKey, project: 'a' }]);
    const boundScopeA = await resolveWorktreeScope({ cwd: repo.root, projectRoot: 'apps/a' });
    expect(resultA.scope).toBe(boundScopeA.scope);
    const untouchedB = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: scopeB.scope,
      runId,
    });
    expect(untouchedB?.branchBinding).toBeUndefined();
    expect(untouchedB?.phase).toBe('stage1');

    await git(repo.root, ['checkout', '-q', 'main']);

    // Explicit options.projectRoot with cwd at the worktree root resolves apps/b.
    const resultB = await ensureUiDeliveryBranch({
      cwd: repo.root,
      projectRoot: 'apps/b',
      stateDir: STATE_DIR,
      runId,
      expectedRev: runB.rev,
      opId: 'op-app-b',
      inputHash: opInput('prepare_tests', runId, runB.rev),
      resolveApproval,
    });
    expect(resultB.created).toBe(true);
    expect(resultB.branchRef).toBe('refs/heads/deliver/app-b');
    expect(resultB.state.branchBinding?.branchRef).toBe('refs/heads/deliver/app-b');
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ cwd: appB, worktreeKey: scopeB.worktreeKey, project: 'b' });
    const boundScopeB = await resolveWorktreeScope({ cwd: repo.root, projectRoot: 'apps/b' });
    expect(resultB.scope).toBe(boundScopeB.scope);
    expect(scopeA.worktreeKey).not.toBe(scopeB.worktreeKey);

    // Fingerprinting the two worktrees by projectRoot proves each run stayed isolated.
    const boundA = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: boundScopeA.scope,
      runId,
    });
    expect(boundA?.branchBinding?.branchRef).toBe('refs/heads/deliver/app-a');
    expect(boundA?.branchBinding?.opId).toBe('op-app-a');
    const boundB = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: boundScopeB.scope,
      runId,
    });
    expect(boundB?.branchBinding?.branchRef).toBe('refs/heads/deliver/app-b');
    expect(boundB?.branchBinding?.opId).toBe('op-app-b');
    expect(approvalA.calls.every((call) => call.worktreeKey === scopeA.worktreeKey)).toBe(true);
    expect(approvalB.calls.every((call) => call.worktreeKey === scopeB.worktreeKey)).toBe(true);
  });

  it('passes the worktree root as approval cwd when cwd is the repository root', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await git(repo.root, ['add', '--', 'docs/specs/order-export.md']);
    await git(repo.root, ['commit', '-q', '-m', 'spec']);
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
      opId: 'op-root-cwd',
      inputHash: opInput('prepare_tests', run.runId, run.rev),
      resolveApproval: approval.resolveApproval,
    });
    expect(result.created).toBe(true);
    expect(approval.calls).toHaveLength(1);
    expect(approval.calls[0]?.cwd).toBe(repo.root);
    expect(approval.calls[0]?.worktreeKey).toBe(repo.scope.worktreeKey);
  });

  it('does not find or transition a run owned by another projectRoot', async () => {
    const repo = await makeUiRepo();
    await mkdir(path.join(repo.root, 'apps/a'), { recursive: true });
    await mkdir(path.join(repo.root, 'apps/b/docs/specs'), { recursive: true });
    const sha = await writeSpec(repo.root, 'apps/b/docs/specs/b.md', '# App B\n\n## AC-1\nB.\n');
    await git(repo.root, ['add', '-A']);
    await git(repo.root, ['commit', '-q', '-m', 'app b spec']);
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    const scopeB = await resolveWorktreeScope({ cwd: repo.root, projectRoot: 'apps/b' });
    const runB = await seedRun(repo.root, scopeB.scope, {
      runId: 'run-owned-by-b',
      specPath: 'docs/specs/b.md',
      specDigest: { path: 'docs/specs/b.md', sha256: sha },
      approvalRef: `trusted:docs/specs/b.md@${sha}`,
      baseSha: head,
      startHead: head,
      expectedHead: head,
      policyDigest: 'policy-b',
      phase: 'stage1',
      stage: 'stage-1-contract-tests',
    });
    const approvalA = makeApprovalResolver({
      baseSha: head,
      policyDigest: 'policy-b',
      candidates: [trustedCandidate('docs/specs/b.md', sha)],
    });

    // Calling from apps/a must not find the apps/b run by runId alone.
    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: path.join(repo.root, 'apps/a'),
        stateDir: STATE_DIR,
        runId: 'run-owned-by-b',
        expectedRev: runB.rev,
        opId: 'op-wrong-project',
        inputHash: opInput('prepare_tests', 'run-owned-by-b', runB.rev),
        resolveApproval: approvalA.resolveApproval,
      }),
      'UNKNOWN_RUN',
      1,
    );
    expect(approvalA.calls).toHaveLength(0);
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(
      await git(repo.root, ['rev-parse', '--verify', '--quiet', 'deliver/order-export']).catch(
        () => 'missing',
      ),
    ).toBe('missing');
    const untouched = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: scopeB.scope,
      runId: 'run-owned-by-b',
    });
    expect(untouched?.branchBinding).toBeUndefined();
    expect(untouched?.phase).toBe('stage1');
  });

  it('rejects a run from another branch scope in the same projectRoot', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await git(repo.root, ['add', '--', 'docs/specs/order-export.md']);
    await git(repo.root, ['commit', '-q', '-m', 'spec']);
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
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
    await git(repo.root, ['checkout', '-q', 'main']);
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
        opId: 'op-cross-branch',
        inputHash: opInput('prepare_tests', run.runId, run.rev),
        resolveApproval: approval.resolveApproval,
      }),
      'UNKNOWN_RUN',
      1,
    );
    const untouched = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: sideScope.scope,
      runId: run.runId,
    });
    expect(untouched?.branchBinding).toBeUndefined();
    expect(untouched?.phase).toBe('stage1');
    expect(await git(repo.root, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
  });
});
