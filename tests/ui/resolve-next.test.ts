import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { makeFakeGitState, makeFakeRunner } from './resolve-fake-git.js';
import { reanchorUiRun, runUiNext } from '../../src/ui/next.js';
import { ensureUiDeliveryBranch } from '../../src/ui/branch.js';
import { assertScopeMatches, resolveWorktreeScope } from '../../src/ui/scope.js';
import {
  acquireWorktreeLock,
  listUiRunStates,
  loadUiRunState,
  releaseWorktreeLock,
  saveUiRunState,
} from '../../src/ui/store.js';
import {
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  git,
  makeApprovalResolver,
  makeUiRepo,
  readyPreflight,
  readJsonFile,
  readUiStateFiles,
  seedRun,
  sha256Hex,
  trustedCandidate,
  writeSpec,
} from './resolve-helpers.js';

afterEach(cleanupTempDirs);


describe('T06 ui next resolution order and scope isolation', () => {
  it('creates a frozen stage0 run from a trusted candidate with baseSha and policyDigest', async () => {
    const repo = await makeUiRepo();
    const specPath = 'docs/specs/order-export.md';
    const body = '# Order Export\n\n## AC-1\nExport CSV.\n';
    const full = path.join(repo.root, specPath);
    await import('node:fs/promises').then(({ mkdir }) => mkdir(path.dirname(full), { recursive: true }));
    await writeFile(full, body, 'utf8');
    await git(repo.root, ['add', '--', specPath]);
    await git(repo.root, ['commit', '-q', '-m', 'spec']);
    const sha = sha256Hex(body);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      policyDigest: 'policy-digest-trusted',
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    const envelope = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(envelope.runId).toBeTruthy();
    expect(envelope.rev).toBe(1);
    expect(envelope.scope).toBe(repo.scope.scope);
    expect(envelope.phase).toBe('stage0');
    expect(envelope.nextAction).toBe('stage0_verdict');
    expect(envelope.reasonCode).toBe('TRUSTED_SPEC_REGISTERED');
    expect(envelope.trust).toEqual({
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    expect(envelope.result).toEqual({ kind: 'in_progress', success: false });
    expect(envelope.facts.baseSha).toBe(repo.head);
    expect(envelope.facts.startHead).toBe(await git(repo.root, ['rev-parse', 'HEAD']));
    expect(envelope.facts.specSha256).toBe(sha);
    expect(envelope.facts.origin).toBe('ui_trusted');
    expect(envelope.facts.approvalRef).toBe(`trusted:docs/specs/order-export.md@${sha}`);
    expect(approval.calls.every((call) => call.worktreeKey === repo.scope.worktreeKey)).toBe(true);
  });

  it('resumes an existing unfinished run without creating a second one and respects rev', async () => {
    const repo = await makeUiRepo();
    const specPath = 'docs/specs/order-export.md';
    const body = '# Order Export\n\n## AC-1\nExport CSV.\n';
    const full = path.join(repo.root, specPath);
    await import('node:fs/promises').then(({ mkdir }) => mkdir(path.dirname(full), { recursive: true }));
    await writeFile(full, body, 'utf8');
    await git(repo.root, ['add', '--', specPath]);
    await git(repo.root, ['commit', '-q', '-m', 'spec']);
    const sha = sha256Hex(body);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const state = (await readUiStateFiles(repo.root)).map((file) => path.basename(file));
    expect(state).toHaveLength(1);
    const runId = state[0]?.slice(0, -'.json'.length) ?? '';
    const saved = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId,
    });
    expect(saved).not.toBeNull();
    if (!saved) {
      throw new Error('expected saved run');
    }
    const advanced = await import('../../src/ui/store.js').then(({ saveUiRunState }) =>
      saveUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: repo.scope.scope,
        runId,
        state: { ...saved, phase: 'stage1', stage: 'stage-1-contract-tests' },
        expectedRev: saved.rev,
      }),
    );
    expect(advanced.rev).toBe(2);

    const resumed = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(resumed.runId).toBe(runId);
    expect(resumed.rev).toBe(2);
    expect(resumed.phase).toBe('stage1');
    expect(resumed.nextAction).toBe('prepare_tests');
    expect(await readUiStateFiles(repo.root)).toHaveLength(1);
  });

  it('isolates scopes across branches and refuses explicit --run from the wrong scope', async () => {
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

    await git(repo.root, ['checkout', '-q', '-b', 'feature/other']);
    const otherScope = await resolveWorktreeScope({ cwd: repo.root });
    expect(otherScope.scope).not.toBe(first.scope);

    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: first.runId ?? undefined,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'UNKNOWN_RUN',
      1,
    );

    const second = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(second.scope).toBe(otherScope.scope);
    expect(second.runId).not.toBe(first.runId);
    expect(await readUiStateFiles(repo.root)).toHaveLength(2);
  });

  it('keeps separate worktrees isolated via canonical worktreeKey and fixed gitDir lock', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const sibling = path.join(path.dirname(repo.root), `${path.basename(repo.root)}-wt2`);
    await git(repo.root, ['worktree', 'add', '-q', '-b', 'wt2', sibling]);
    try {
      const scope1 = await resolveWorktreeScope({ cwd: repo.root });
      const scope2 = await resolveWorktreeScope({ cwd: sibling });
      expect(scope1.worktreeKey).not.toBe(scope2.worktreeKey);
      expect(scope1.scope).not.toBe(scope2.scope);
      assertScopeMatches(
        { worktreeKey: scope2.worktreeKey, branchRef: scope2.branchRef, generation: 1 },
        scope2,
      );

      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      const a = await runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      const b = await runUiNext({
        cwd: sibling,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      expect(a.runId).not.toBe(b.runId);
      expect(a.scope).not.toBe(b.scope);
    } finally {
      await git(repo.root, ['worktree', 'remove', '--force', sibling]).catch(() => undefined);
    }
  });
});

describe('T06 policy invalidation under lock', () => {
  it('persists stale then refuses exit 2 when State B appears for an active run', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const created = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(created.runId).toBeTruthy();
    approval.statuses.length = 0;

    approval.setError(
      new UiProtocolError('Policy invalid after creation', {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { state: 'B', sentinel: 'policy-mismatch' },
      }),
    );
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
      (err) => {
        // The refusal keeps the §5.2 State B details and reports the persisted stale run.
        expect(err.details).toMatchObject({
          state: 'B',
          sentinel: 'policy-mismatch',
          persisted: true,
          phase: 'stale',
        });
      },
    );
    // §5.4: the existing run is persisted stale before refusing; it is never left reusable.
    const runs = await listUiRunStates({ repoRoot: repo.root, stateDir: STATE_DIR, scope: repo.scope.scope });
    expect(runs.map((entry) => entry.phase)).toEqual(['stale']);
    const stale = runs[0];
    expect(stale?.status).toBe('failed');
    expect(stale?.rev).toBe(2);
    expect(stale?.invalidation.length).toBeGreaterThan(0);
    expect(JSON.stringify(stale?.invalidation)).toContain('policy invalidation');
    expect(stale?.receiptRefs).toEqual([]);
    expect(stale?.review).toBeUndefined();
    expect(stale?.autoSelectable).toBe(false);
    expect(approval.statuses).toEqual(['main']);
    expect(await readUiStateFiles(repo.root)).toHaveLength(1);
  });

  it('keeps a pending_verifier run stale and unusable after the policy reference is restored', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const run = await seedRun(repo.root, repo.scope.scope, {
      specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
      approvalRef: `trusted:docs/specs/order-export.md@${sha}`,
      baseSha: repo.head,
      startHead: repo.head,
      expectedHead: repo.head,
      phase: 'pending_verifier',
      status: 'running',
      stage: 'stage-3-verify',
      review: {
        deterministic: 'pass',
        modelIdentity: 'unknown',
        receipt: 'missing',
        overall: 'pending',
      },
      receiptRefs: ['receipt-old'],
    });
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });

    // §5.2 State B: the locked next persists stale, revokes evidence/review, then refuses.
    approval.setError(
      new UiProtocolError('Policy invalid after sealing', {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { state: 'B' },
      }),
    );
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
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
    expect(stale?.status).toBe('failed');
    expect(stale?.review).toBeUndefined();
    expect(stale?.receiptRefs).toEqual([]);
    expect(stale?.expectedHead).toBeUndefined();
    expect(stale?.invalidation.length).toBeGreaterThan(0);
    const staleRev = stale?.rev;

    // Restoring the reference never un-stales the run and never reuses its evidence.
    approval.setError(null);
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'ACTIVE_RUN',
      2,
    );
    const afterRestore = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: run.runId,
    });
    expect(afterRestore?.phase).toBe('stale');
    expect(afterRestore?.rev).toBe(staleRev);
    expect(afterRestore?.invalidation.length).toBeGreaterThan(0);
    expect(afterRestore?.review).toBeUndefined();
    expect(
      (
        await listUiRunStates({ repoRoot: repo.root, stateDir: STATE_DIR, scope: repo.scope.scope })
      ).map((entry) => entry.phase),
    ).toEqual(['stale']);

    // Only an explicit redeliver creates a new generation, without the stale evidence.
    const redelivered = await reanchorUiRun({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      redeliver: true,
      resolveApproval: approval.resolveApproval,
    });
    expect(redelivered.runId).not.toBe(run.runId);
    const fresh = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: redelivered.scope,
      runId: redelivered.runId ?? 'missing',
    });
    expect(fresh?.phase).toBe('stage0');
    expect(fresh?.review).toBeUndefined();
    expect(fresh?.receiptRefs).toEqual([]);
    expect(fresh?.branchBinding).toBeUndefined();
    expect(fresh?.invalidation).toEqual([]);
  });

  it('refuses an op replay after State B instead of returning the stored branch result', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await git(repo.root, ['add', '--', 'docs/specs/order-export.md']);
    await git(repo.root, ['commit', '-q', '-m', 'spec order-export']);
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
    const inputHash = sha256Hex(
      JSON.stringify({ action: 'prepare_tests', runId: run.runId, rev: run.rev }),
    );
    const bound = await ensureUiDeliveryBranch({
      cwd: repo.root,
      stateDir: STATE_DIR,
      runId: run.runId,
      expectedRev: run.rev,
      opId: 'op-branch-state-b',
      inputHash,
      resolveApproval: approval.resolveApproval,
    });
    expect(bound.created).toBe(true);

    // §5.2 State B: the replay must not return the stored result; stale is persisted first.
    approval.setError(
      new UiProtocolError('Policy invalid after branch binding', {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { state: 'B' },
      }),
    );
    await expectUiError(
      ensureUiDeliveryBranch({
        cwd: repo.root,
        stateDir: STATE_DIR,
        runId: run.runId,
        expectedRev: bound.state.rev,
        opId: 'op-branch-state-b',
        inputHash,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
      (err) => {
        expect(err.details).toMatchObject({ state: 'B', persisted: true, phase: 'stale' });
      },
    );
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: bound.scope,
      runId: run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(stale?.invalidation.length).toBeGreaterThan(0);
  });

  it('detects worktree config differing from HEAD config and persists stale', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const created = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    await writeFile(
      path.join(repo.root, '.copilot-deliver.json'),
      `${JSON.stringify(
        { version: 1, mode: 'observe', evidence: { outputDir: '.copilot-deliver/evidence' } },
        null,
        2,
      )}\n`,
      'utf8',
    );
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
    );
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: created.runId ?? '',
    });
    expect(stale?.phase).toBe('stale');
    expect(stale?.invalidation.some((entry) => JSON.stringify(entry).includes('config'))).toBe(true);
  });

  it('refuses on active worktree lock conflict without touching the run', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const created = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const lock = await acquireWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
      scope: repo.scope.scope,
    });
    try {
      await expectUiError(
        runUiNext({
          cwd: repo.root,
          stateDir: STATE_DIR,
          preflight: readyPreflight,
          resolveApproval: approval.resolveApproval,
        }),
        'LOCK_CONFLICT',
        2,
      );
    } finally {
      await releaseWorktreeLock({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        worktreeKey: repo.scope.worktreeKey,
        instance: lock.record.instance,
      });
    }
    const state = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: created.runId ?? '',
    });
    expect(state?.phase).toBe('stage0');
    expect(state?.rev).toBe(1);
  });

  it('creates legacy_unverified explicitly with no approval and no auto_selectable', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      policyDigest: 'policy-absent',
      candidates: [
        {
          specPath: 'docs/specs/order-export.md',
          specDigest: sha,
          origin: 'legacy_explicit',
        },
      ],
    });
    const envelope = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      specPath: 'docs/specs/order-export.md',
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(envelope.trust).toEqual({
      approvalSource: 'none',
      provenance: 'legacy_unverified',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    expect(envelope.result).toEqual({ kind: 'legacy_unverified', success: false });
    expect(envelope.reasonCode).toBe('LEGACY_UNVERIFIED');
    expect(envelope.facts.approvalRef).toBeUndefined();
    expect(envelope.facts.autoSelectable).toBe(false);
    const runFile = path.join(
      repo.root,
      STATE_DIR,
      'ui-v1',
      repo.scope.scope,
      `${envelope.runId}.json`,
    );
    const record = await readJsonFile(runFile);
    expect(record.origin).toBe('legacy_explicit');
    expect(record.autoSelectable).toBe(false);
    expect(record.approvalRef).toBeUndefined();
    expect(record.policyDigest).toBe('policy-absent');
  });
});


describe('T06 explicit spec and existing run resolution', () => {
  it('returns the active run when a spec is explicitly passed and keeps nextAction semantics', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const first = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      specPath: 'docs/specs/order-export.md',
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const second = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      specPath: 'docs/specs/order-export.md',
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    expect(second.runId).toBe(first.runId);
    expect(second.phase).toBe('stage0');
    expect(second.nextAction).toBe('stage0_verdict');
    expect(second.facts.autoSelectable).toBe(false);
  });

  it('refuses an active run bound to another spec', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        specPath: 'docs/specs/other.md',
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      }),
      'ACTIVE_RUN',
      2,
    );
  });

  it('detects expected head drift when HEAD moved after run creation', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const created = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const runId = created.runId ?? '';
    const state = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId,
    });
    expect(state?.startHead).toBe(repo.head);
    expect(state).not.toBeNull();
    if (!state) {
      throw new Error('expected created run');
    }
    await saveUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId,
      state: { ...state, expectedHead: state.startHead ?? repo.head },
      expectedRev: state.rev,
    });
    await writeFile(path.join(repo.root, 'first.md'), '# first\n', 'utf8');
    await git(repo.root, ['add', 'first.md']);
    await git(repo.root, ['commit', '-q', '-m', 'first']);
    const head2 = await git(repo.root, ['rev-parse', 'HEAD']);
    expect(head2).not.toBe(repo.head);
    const approvalAfterCommit = makeApprovalResolver({
      baseSha: head2,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approvalAfterCommit.resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
      (err) => {
        expect(err.details?.persisted).toBe(true);
        const invalidation = JSON.stringify(err.details?.invalidation);
        expect(invalidation).toContain('baseline drift');
        expect(invalidation).toContain('expected head drift');
      },
    );
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId,
    });
    expect(stale?.phase).toBe('stale');
  });

  it('keeps the injected git double available for non-scope command surfaces', () => {
    const state = makeFakeGitState();
    expect(state.branchRef).toBe('refs/heads/main');
    expect(typeof makeFakeRunner).toBe('function');
  });

  it('skips a rejected checkout result and reports lock conflict without touching state', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    await git(repo.root, ['add', '-A']);
    await git(repo.root, ['commit', '-q', '-m', 'all']);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    const lock = await acquireWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: repo.scope.worktreeKey,
    });
    try {
      await expectUiError(
        runUiNext({
          cwd: repo.root,
          stateDir: STATE_DIR,
          preflight: readyPreflight,
          resolveApproval: approval.resolveApproval,
        }),
        'LOCK_CONFLICT',
        2,
      );
    } finally {
      await releaseWorktreeLock({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        worktreeKey: repo.scope.worktreeKey,
        instance: lock.record.instance,
      });
    }
    expect(await readUiStateFiles(repo.root)).toEqual([]);
  });
});
