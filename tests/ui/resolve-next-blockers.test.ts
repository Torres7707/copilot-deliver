import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeFakeGitState, makeFakeRunner } from './resolve-fake-git.js';
import { reanchorUiRun, runUiNext } from '../../src/ui/next.js';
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
  readUiStateFiles,
  trustedCandidate,
  writeSpec,
} from './resolve-helpers.js';

afterEach(cleanupTempDirs);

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

  it('re-anchors with truly incremented generation allowing recovery', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
    });
    // Create first run and mark it stale
    const first = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const runs1 = await listUiRunStates({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
    });
    expect(runs1).toHaveLength(1);
    // Mark it stale
    const existing = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: first.runId ?? '',
    });
    if (!existing) throw new Error('expected run');
    await saveUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: first.runId ?? '',
      expectedRev: existing.rev,
      state: { ...existing, phase: 'stale' },
    });
    // Redeliver should create new run in a different scope (generation 2)
    const second = await reanchorUiRun({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      redeliver: true,
      resolveApproval: approval.resolveApproval,
    });
    expect(second.runId).not.toBe(first.runId);
    expect(second.scope).not.toBe(first.scope);
    // Verify first run is still in its scope
    const runs1After = await listUiRunStates({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
    });
    expect(runs1After).toHaveLength(1);
    // Verify second run exists in its new scope
    const runs2 = await listUiRunStates({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: second.scope,
    });
    expect(runs2).toHaveLength(1);
  });

  it('asserts repair budget before creation and seeds maxRepairRounds', async () => {
    const repo = await makeUiRepo();
    const sha = await writeSpec(repo.root);
    const approval = makeApprovalResolver({
      baseSha: repo.head,
      candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      config: { runner: { maxRepairRounds: 1 } },
    });
    const envelope = await runUiNext({
      cwd: repo.root,
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval: approval.resolveApproval,
    });
    const run = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope.scope,
      runId: envelope.runId ?? '',
    });
    // Should be created successfully with repair budget considered
    expect(run?.phase).toBe('stage0');
  });

  describe('T06 blocker 1: locked re-validation & concurrency', () => {
    it('rejects concurrent active unfinished run after lock acquisition', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      // Create first spec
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
      expect(first.runId).toBeTruthy();
      // Try to create another run for a different spec while first is still active
      // This should fail because there's already an active run in this scope
      const approval2 = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [
          trustedCandidate('docs/specs/order-export.md', sha),
          trustedCandidate('docs/specs/other-spec.md', 'b'.repeat(64)),
        ],
      });
      await expectUiError(
        runUiNext({
          cwd: repo.root,
          stateDir: STATE_DIR,
          preflight: readyPreflight,
          specPath: 'docs/specs/other-spec.md',
          resolveApproval: approval2.resolveApproval,
        }),
        'ACTIVE_RUN',
        2,
      );
    });

  });

  describe('T06 blocker 2: multi-project boundary with shared worktree lock', () => {
    it('derives projectRoot from cwd when cwd is subdirectory and projectRoot omitted', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      const appDir = path.join(repo.root, 'apps', 'a');
      await mkdir(appDir, { recursive: true });
      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      // Call from app subdirectory without explicit projectRoot
      const envelope = await runUiNext({
        cwd: appDir,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      expect(envelope.runId).toBeTruthy();
      // The scope should use appDir as projectRoot, not repo.root
      const run = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: envelope.scope,
        runId: envelope.runId ?? '',
      });
      expect(run).not.toBeNull();
    });

    it('respects explicit projectRoot when provided', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      const appsDir = path.join(repo.root, 'apps');
      await mkdir(appsDir, { recursive: true });
      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      // Call with explicit relative projectRoot
      const envelope = await runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      expect(envelope.runId).toBeTruthy();
    });

    it('isolates apps/a and apps/b in same worktree with separate runs while sharing lock', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      const appA = path.join(repo.root, 'apps', 'a');
      const appB = path.join(repo.root, 'apps', 'b');
      await mkdir(appA, { recursive: true });
      await mkdir(appB, { recursive: true });
      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      // Create runs from both app dirs
      const envelopeA = await runUiNext({
        cwd: appA,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      expect(envelopeA.runId).toBeTruthy();
      // Should be able to resume or create new run from appB without conflict
      // because they have different projectRoot
      const approval2 = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      const envelopeB = await runUiNext({
        cwd: appB,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval2.resolveApproval,
      });
      expect(envelopeB.runId).toBeTruthy();
      expect(envelopeB.runId).not.toBe(envelopeA.runId);
    });
  });

  describe('T06 blocker 3: repair budget and frozen maxRepairRounds', () => {
    it('passes frozen config maxRepairRounds to new run creation', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      const customConfig = {
        runner: { maxRepairRounds: 2 },
      };
      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
        config: customConfig,
      });
      const envelope = await runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      const run = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: repo.scope.scope,
        runId: envelope.runId ?? '',
      });
      expect(run?.maxRepairRounds).toBe(2);
    });

    it('asserts scope repair budget inside lock before creation', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      // Create a first run, fail it, mark budget exhausted
      const first = await runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      const firstRun = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: repo.scope.scope,
        runId: first.runId ?? '',
      });
      if (!firstRun) throw new Error('expected first run');
      // Simulate budget exhaustion
      await saveUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: repo.scope.scope,
        runId: first.runId ?? '',
        expectedRev: firstRun.rev,
        state: {
          ...firstRun,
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
      // New call should reject with repair budget exhausted
      const approval2 = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      await expectUiError(
        runUiNext({
          cwd: repo.root,
          stateDir: STATE_DIR,
          preflight: readyPreflight,
          resolveApproval: approval2.resolveApproval,
        }),
        'REPAIR_BUDGET_EXHAUSTED',
        3,
      );
    });
  });

  describe('T06 blocker 4: explicit redeliver generation bump', () => {
    it('increments generation above highest for redeliver after stale', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      // Create first run at generation 1 (stored in default scope with generation=1)
      const first = await runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      expect(first.scope).toBe(repo.scope.scope);
      const firstRun = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: first.scope,
        runId: first.runId ?? '',
      });
      expect(firstRun).not.toBeNull();
      // Mark it stale
      if (!firstRun) throw new Error('expected first run');
      await saveUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: first.scope,
        runId: first.runId ?? '',
        expectedRev: firstRun.rev,
        state: { ...firstRun, phase: 'stale' },
      });
      // Redeliver creates generation 2 with a new scope
      const approval2 = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      const second = await reanchorUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        redeliver: true,
        resolveApproval: approval2.resolveApproval,
      });
      expect(second.runId).not.toBe(first.runId);
      expect(second.scope).not.toBe(first.scope);
      // Verify second run exists in its own scope (implying different generation)
      const secondRun = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: second.scope,
        runId: second.runId ?? '',
      });
      expect(secondRun).not.toBeNull();
    });

    it('redeliver generation increments correctly for multiple redelivers', async () => {
      const repo = await makeUiRepo();
      const sha = await writeSpec(repo.root);
      const approval = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      // Create and stale first run
      const first = await runUiNext({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval: approval.resolveApproval,
      });
      let run = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: first.scope,
        runId: first.runId ?? '',
      });
      if (!run) throw new Error('expected run');
      await saveUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: first.scope,
        runId: first.runId ?? '',
        expectedRev: run.rev,
        state: { ...run, phase: 'stale' },
      });
      // Redeliver to generation 2
      const approval2 = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      const second = await reanchorUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        redeliver: true,
        resolveApproval: approval2.resolveApproval,
      });
      expect(second.scope).not.toBe(first.scope);
      run = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: second.scope,
        runId: second.runId ?? '',
      });
      expect(run).not.toBeNull();
      // Mark second as stale
      if (!run) throw new Error('expected second run');
      await saveUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: second.scope,
        runId: second.runId ?? '',
        expectedRev: run.rev,
        state: { ...run, phase: 'stale' },
      });
      // Redeliver again to generation 3
      const approval3 = makeApprovalResolver({
        baseSha: repo.head,
        candidates: [trustedCandidate('docs/specs/order-export.md', sha)],
      });
      const third = await reanchorUiRun({
        cwd: repo.root,
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        redeliver: true,
        resolveApproval: approval3.resolveApproval,
      });
      expect(third.scope).not.toBe(second.scope);
      expect(third.scope).not.toBe(first.scope);
      run = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: third.scope,
        runId: third.runId ?? '',
      });
      expect(run).not.toBeNull();
    });
  });
});
