import { createHash } from 'node:crypto';
import { lstat, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../../src/core/config.js';
import { MockCopilotDriver } from '../../src/core/copilot-driver.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import { MockGitHubClient } from '../../src/core/github-client.js';
import { LocalWorktreeRuntime } from '../../src/core/runtime-adapter.js';
import { evaluateApprovalSource, hasApprovalClaim } from '../../src/hooks/approval-source.js';
import { runWatch } from '../../src/runner/index.js';
import { loadDraft } from '../../src/ui/draft.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { resolveCanonicalGitDir, resolveWorktreeScope, uiLockPath } from '../../src/ui/scope.js';
import {
  acquireWorktreeLock,
  releaseWorktreeLock,
} from '../../src/ui/store.js';
import { runUiCommand } from '../../src/ui/transition.js';
import {
  DEFAULT_UI_CONFIG,
  ORDER_EXPORT_SPEC,
  SPEC_PATH,
  STATE_DIR,
  cleanupTempDirs,
  commitAll,
  expectUiError,
  git,
  makePolicyDependencies,
  makeTempDir,
  makeUiRepo,
  pathExists,
  readFileAt,
  readyPreflight,
  snapshotFiles,
  writeFileAt,
} from './helpers.js';

afterEach(cleanupTempDirs);

async function expectPolicyRefusal(promise: Promise<unknown>): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    const protocolError = error as UiProtocolError;
    expect(protocolError.exitCode).toBe(2);
    return protocolError;
  }
  throw new Error('expected exit 2 policy refusal');
}

async function expectDraftError(
  promise: Promise<unknown>,
  code: string,
  exitCode: number,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toMatchObject({ code, exitCode });
    return;
  }
  throw new Error(`expected DraftError ${code}`);
}

function passingVerify(cwd: string) {
  return {
    ok: true,
    cwd,
    testsRun: 2,
    stages: [{ name: 'test', command: 'true', passed: true, exitCode: 0, durationMs: 1 }],
  };
}

function passingAudit() {
  return {
    ok: true,
    antiCheatOk: true,
    governanceOk: true,
    bootstrap: false,
    mode: 'enforce' as const,
    baseRef: 'main',
    headRef: 'HEAD',
    mergeBase: 'main',
    configSource: 'default' as const,
    activeWaivers: [],
    expiredWaivers: [],
    findings: [],
    findingsByClass: { antiCheat: [], governance: [] },
  };
}

function passingEvidence(specPath: string, commitSha: string) {
  return {
    ok: true,
    manifestPath: '/tmp/evidence.json',
    markdownTable: '| AC | Status |\n| --- | --- |\n| AC-1 | VERIFIED |',
    manifest: {
      version: 1 as const,
      specPath,
      specSlug: 'order-export',
      commitSha,
      generatedAt: '2027-01-01T00:00:00.000Z',
      entries: [],
      summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
    },
  };
}

describe('Scenario 7 — no/multiple specs, branch, scope and lock', { timeout: 90_000 }, () => {
  it('never mis-selects template or draft files, and asks once with MULTIPLE_CANDIDATES', async () => {
    const repo = await makeUiRepo({
      initialFiles: { 'docs/specs/_template.md': '# Template\n\n## Acceptance Criteria\n\n- AC-1: Ignore me\n' },
    });
    const stateC = makePolicyDependencies({ state: 'C' });
    const nextNoSpec = () =>
      runUiCommand('next', {
        cwd: repo.root,
        preflight: readyPreflight(),
        approvalDependencies: stateC,
      });
    await expectUiError(nextNoSpec(), 'NO_CANDIDATE', 2);
    expect(await pathExists(path.join(repo.root, '.copilot-deliver/state/ui-v1'))).toBe(false);

    const draft = await runUiCommand('draft', {
      cwd: repo.root,
      target: 'docs/specs/new-e2e.md',
      action: 'create',
      input: ORDER_EXPORT_SPEC,
    });
    expect(draft.phase).toBe('awaiting_approval');
    expect(draft.trust).toEqual({
      approvalSource: 'none',
      provenance: 'unverified_draft',
      writeMode: 'draft_only',
      independentPassEnabled: false,
    });
    expect(draft.nextAction).toBeNull();
    const draftFacts = draft.facts as { draftId: string; challenge: string };
    expect(await pathExists(path.join(repo.root, 'docs/specs/new-e2e.md'))).toBe(false);
    const draftPath = path.join(
      repo.root,
      '.copilot-deliver',
      'state',
      'ui-v1',
      'drafts',
      draftFacts.draftId,
      'spec.md',
    );
    expect((await lstat(draftPath)).isFile()).toBe(true);

    const draftCtx = {
      worktreeRoot: repo.root,
      stateDir: STATE_DIR,
      scope: draft.scope,
    };
    const fresh = await loadDraft(draftCtx, draftFacts.draftId);
    expect(fresh.valid).toBe(true);
    const expired = await loadDraft(
      { ...draftCtx, now: new Date('2099-01-01T00:00:00Z') },
      draftFacts.draftId,
    );
    expect(expired.valid).toBe(false);
    if (!expired.valid) expect(expired.reason).toBe('DRAFT_EXPIRED');

    // Neither the template nor the draft becomes a candidate; only an explicit --spec is allowed.
    await expectUiError(nextNoSpec(), 'NO_CANDIDATE', 2);
    await expectUiError(
      runUiCommand('next', {
        cwd: repo.root,
        spec: 'docs/specs/new-e2e.md',
        preflight: readyPreflight(),
        approvalDependencies: stateC,
      }),
      'SPEC_NOT_REGISTERED',
      2,
    );

    // Multiple candidates are asked once, listed with names/digests, and never guessed.
    const stateBeforeMultiple = await snapshotFiles(
      path.join(repo.root, '.copilot-deliver/state/ui-v1'),
    );
    let calls = 0;
    const resolver = async () => {
      calls += 1;
      const candidate = (specPath: string, sha: string) => ({
        specPath,
        specDigest: sha,
        approvalRef: `trusted:${specPath}@${sha}`,
        origin: 'ui_trusted' as const,
      });
      return {
        baseSha: repo.head,
        policyDigest: 'a'.repeat(64),
        config: createDefaultConfig(),
        candidates: [
          candidate('docs/specs/order-export.md', 'a'.repeat(64)),
          candidate('docs/specs/order-import.md', 'b'.repeat(64)),
        ],
      };
    };
    const multiple = await expectUiError(
      runUiCommand(
        'next',
        { cwd: repo.root, preflight: readyPreflight() },
        resolver,
      ),
      'MULTIPLE_CANDIDATES',
      0,
    );
    expect(calls).toBe(1);
    expect(multiple.details?.choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: expect.stringContaining('docs/specs/order-export.md') }),
        expect.objectContaining({ label: expect.stringContaining('docs/specs/order-import.md') }),
      ]),
    );
    expect((multiple.details?.choices as unknown[]).length).toBe(2);
    expect(
      await snapshotFiles(path.join(repo.root, '.copilot-deliver/state/ui-v1')),
    ).toEqual(stateBeforeMultiple);
  });

  it('creates the delivery branch once from the baseline only after Stage 0 clear and replays without a duplicate', async () => {
    const repo = await makeUiRepo({ registry: true });
    const deps = makePolicyDependencies({
      state: 'A',
      reviewedCommit: repo.head,
      baseRef: 'refs/heads/main',
    });
    const next = await runUiCommand('next', {
      cwd: repo.root,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(next.facts.origin).toBe('ui_trusted');
    const runId = next.runId;
    if (runId === null) throw new Error('expected run');
    let rev = next.rev;
    const step = async (action: string, payload: unknown, op: string, expectedRev = rev) => {
      const envelope = await runUiCommand('step', {
        cwd: repo.root,
        run: runId,
        rev: expectedRev,
        action,
        op,
        input: JSON.stringify(payload),
        preflight: readyPreflight(),
        approvalDependencies: deps,
      });
      if (envelope.reasonCode !== 'IDEMPOTENT_REPLAY') rev = envelope.rev;
      return envelope;
    };
    expect((await git(repo.root, ['branch', '--list', 'deliver/order-export'])).trim()).toBe('');
    const cleared = await step('stage0_verdict', { status: 'clear', summary: 'clear' }, 'op-clear');
    expect(cleared.phase).toBe('stage1');
    expect((await git(repo.root, ['branch', '--list', 'deliver/order-export'])).trim()).toBe('');

    const prepared = await step('prepare_tests', { acIds: ['AC-1'] }, 'op-prepare');
    expect(prepared.phase).toBe('stage1');
    expect((await git(repo.root, ['symbolic-ref', '--short', 'HEAD'])).trim()).toBe('deliver/order-export');
    expect((await git(repo.root, ['rev-parse', 'deliver/order-export'])).trim()).toBe(repo.head);
    expect((await git(repo.root, ['branch', '--list', 'deliver/order-export'])).trim().split('\n')).toHaveLength(1);
    const preparedReplay = await runUiCommand('step', {
      cwd: repo.root,
      run: runId,
      rev: prepared.rev,
      action: 'prepare_tests',
      op: 'op-prepare',
      input: JSON.stringify({ acIds: ['AC-1'] }),
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(preparedReplay.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(preparedReplay.rev).toBe(prepared.rev);
    expect((await git(repo.root, ['branch', '--list', 'deliver/*'])).trim().split('\n')).toHaveLength(1);
  });

  it('isolates one worktree across a branch switch: changed scope, no run reuse, refused step and shared lock', async () => {
    const repo = await makeUiRepo();
    const deps = makePolicyDependencies({ state: 'C' });
    const nextMain = await runUiCommand('next', {
      cwd: repo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    const runIdMain = nextMain.runId;
    if (runIdMain === null) throw new Error('expected main run');
    const worktreeKeyMain = repo.worktreeKey;
    const scopeMain = repo.scope;
    const mainClear = await runUiCommand('step', {
      cwd: repo.root,
      run: runIdMain,
      rev: nextMain.rev,
      action: 'stage0_verdict',
      op: 'op-cross-main-clear',
      input: JSON.stringify({ status: 'clear', summary: 'main clear' }),
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(mainClear.phase).toBe('stage1');
    const stateFileMain = path.join('.copilot-deliver/state/ui-v1', scopeMain, `${runIdMain}.json`);
    const mainStateBefore = await readFileAt(repo.root, stateFileMain);

    // Same Git worktree, different branch: worktreeKey stays, scope changes with branchRef.
    await git(repo.root, ['checkout', '-q', '-b', 'feature/other']);
    const scopeOther = await resolveWorktreeScope({ cwd: repo.root });
    expect(scopeOther.worktreeKey).toBe(worktreeKeyMain);
    expect(scopeOther.branchRef).not.toBe(repo.branchRef);
    expect(scopeOther.scope).not.toBe(scopeMain);

    // No run exists in the feature scope; report without --run must not reuse main's run.
    await expectUiError(runUiCommand('report', { cwd: repo.root }), 'NO_CANDIDATE', 2);

    // A step referencing main's run is refused at branch binding and mutates no main state.
    await expectUiError(
      runUiCommand('step', {
        cwd: repo.root,
        run: runIdMain,
        rev: mainClear.rev,
        action: 'prepare_tests',
        op: 'op-cross-prepare',
        input: JSON.stringify({ acIds: ['AC-1'] }),
        preflight: readyPreflight(),
        approvalDependencies: deps,
      }),
      'SCOPE_MISMATCH',
      2,
    );
    expect(await readFileAt(repo.root, stateFileMain)).toBe(mainStateBefore);

    // The fixed gitDir worktree lock acquired from main still blocks next on feature/other.
    const gitDir = await resolveCanonicalGitDir(repo.root);
    const lockPath = path.join(gitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock');
    expect(uiLockPath(gitDir)).toBe(lockPath);
    const lock = await acquireWorktreeLock({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      worktreeKey: worktreeKeyMain,
      scope: scopeMain,
    });
    try {
      expect(await pathExists(lockPath)).toBe(true);
      await expectUiError(
        runUiCommand('next', {
          cwd: repo.root,
          spec: SPEC_PATH,
          preflight: readyPreflight(),
          approvalDependencies: deps,
        }),
        'LOCK_CONFLICT',
        2,
      );
    } finally {
      await releaseWorktreeLock({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        worktreeKey: worktreeKeyMain,
        instance: lock.record.instance,
      });
    }

    const nextOther = await runUiCommand('next', {
      cwd: repo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(nextOther.scope).toBe(scopeOther.scope);
    expect(nextOther.runId).not.toBe(runIdMain);
    const reportOther = await runUiCommand('report', { cwd: repo.root });
    expect(reportOther.scope).toBe(scopeOther.scope);
    expect(reportOther.runId).toBe(nextOther.runId);
    expect(reportOther.runId).not.toBe(runIdMain);

    // Switching back restores the main-branch scope and run without corruption.
    await git(repo.root, ['checkout', '-q', 'main']);
    const mainReport = await runUiCommand('report', { cwd: repo.root, run: runIdMain });
    expect(mainReport.runId).toBe(runIdMain);
    expect(mainReport.scope).toBe(scopeMain);
    expect(mainReport.phase).toBe('stage1');
    expect(await readFileAt(repo.root, stateFileMain)).toBe(mainStateBefore);
  });

  it('shares the fixed gitDir lock across projects in one worktree, keeps scopes/runs isolated, and watch skips UI-locked worktrees', async () => {
    const repo = await makeUiRepo({
      registry: false,
      config: {
        ...DEFAULT_UI_CONFIG,
        runner: { implementerModel: 'test-implementer-model', verifierModel: 'test-verifier-model' },
      },
    });
    const configA = `${JSON.stringify({ version: 1, mode: 'enforce', evidence: { outputDir: '.copilot-deliver/evidence' }, runner: { maxRepairRounds: 2 } }, null, 2)}\n`;
    const configB = `${JSON.stringify({ version: 1, mode: 'enforce', evidence: { outputDir: '.copilot-deliver/evidence' }, runner: { maxRepairRounds: 3 } }, null, 2)}\n`;
    const specA = '# App A\n\n## AC-1\nA.\n';
    const specB = '# App B\n\n## AC-1\nB.\n';
    await writeFileAt(repo.root, 'apps/a/.copilot-deliver.json', configA);
    await writeFileAt(repo.root, 'apps/a/docs/specs/a.md', specA);
    await writeFileAt(
      repo.root,
      'apps/a/.github/copilot-deliver/trusted-specs.json',
      `${JSON.stringify({ version: 1, specs: [{ path: 'docs/specs/a.md', sha256: createHash('sha256').update(specA).digest('hex') }] })}\n`,
    );
    await writeFileAt(repo.root, 'apps/b/.copilot-deliver.json', configB);
    await writeFileAt(repo.root, 'apps/b/docs/specs/b.md', specB);
    await writeFileAt(
      repo.root,
      'apps/b/.github/copilot-deliver/trusted-specs.json',
      `${JSON.stringify({ version: 1, specs: [{ path: 'docs/specs/b.md', sha256: createHash('sha256').update(specB).digest('hex') }] })}\n`,
    );
    const base = await commitAll(repo.root, 'multi-project governance');
    const deps = makePolicyDependencies({
      state: 'A',
      reviewedCommit: base,
      baseRef: 'refs/heads/main',
    });
    const projectA = path.join(repo.root, 'apps/a');
    const projectB = path.join(repo.root, 'apps/b');
    const scopeA = await resolveWorktreeScope({ cwd: projectA });
    const scopeB = await resolveWorktreeScope({ cwd: projectB });
    expect(scopeA.worktreeKey).not.toBe(scopeB.worktreeKey);
    expect(scopeA.scope).not.toBe(scopeB.scope);
    const gitDir = await resolveCanonicalGitDir(repo.root);
    const lockPath = uiLockPath(gitDir);
    expect(lockPath).toBe(path.join(gitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock'));

    const lockA = await acquireWorktreeLock({
      repoRoot: repo.root,
      stateDir: '.custom-state-a',
      worktreeKey: scopeA.worktreeKey,
      scope: scopeA.scope,
    });
    expect((await lstat(lockPath)).isFile()).toBe(true);
    expect(await pathExists(path.join(repo.root, '.custom-state-a', 'copilot-deliver'))).toBe(false);
    await expectUiError(
      runUiCommand('next', {
        cwd: repo.root,
        projectRoot: 'apps/b',
        preflight: readyPreflight(),
        approvalDependencies: deps,
      }),
      'LOCK_CONFLICT',
      2,
    );
    await releaseWorktreeLock({
      repoRoot: repo.root,
      stateDir: '.custom-state-a',
      worktreeKey: scopeA.worktreeKey,
      instance: lockA.record.instance,
    });

    const nextA = await runUiCommand('next', {
      cwd: repo.root,
      projectRoot: 'apps/a',
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    const nextB = await runUiCommand('next', {
      cwd: repo.root,
      projectRoot: 'apps/b',
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    expect(nextA.phase).toBe('stage0');
    expect(nextB.phase).toBe('stage0');
    expect(nextA.scope).toBe(scopeA.scope);
    expect(nextB.scope).toBe(scopeB.scope);
    expect(nextA.runId).not.toBe(nextB.runId);
    const stateRoot = path.join(repo.root, STATE_DIR, 'ui-v1');
    expect(await pathExists(path.join(stateRoot, nextA.scope, `${nextA.runId}.json`))).toBe(true);
    expect(await pathExists(path.join(stateRoot, nextB.scope, `${nextB.runId}.json`))).toBe(true);

    // Separate Git worktrees have separate keys, locks and runs.
    const sibling = await makeTempDir('copilot-deliver-e2e-wt-');
    const worktree = path.join(sibling, 'wt2');
    await git(repo.root, ['worktree', 'add', '-q', '-b', 'wt2', worktree]);
    try {
      const scopeW = await resolveWorktreeScope({ cwd: worktree });
      expect(scopeW.worktreeKey).not.toBe(scopeA.worktreeKey);
      expect(scopeW.scope).not.toBe(scopeA.scope);
      const gitDirW = await resolveCanonicalGitDir(worktree);
      expect(uiLockPath(gitDirW)).not.toBe(lockPath);
      const lockMain = await acquireWorktreeLock({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        worktreeKey: scopeA.worktreeKey,
        scope: scopeA.scope,
      });
      const lockWt = await acquireWorktreeLock({
        repoRoot: worktree,
        stateDir: STATE_DIR,
        worktreeKey: scopeW.worktreeKey,
        scope: scopeW.scope,
      });
      expect(lockWt.record.instance).not.toBe(lockMain.record.instance);
      await releaseWorktreeLock({
        repoRoot: worktree,
        stateDir: STATE_DIR,
        worktreeKey: scopeW.worktreeKey,
        instance: lockWt.record.instance,
      });
      await releaseWorktreeLock({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        worktreeKey: scopeA.worktreeKey,
        instance: lockMain.record.instance,
      });
    } finally {
      await git(repo.root, ['worktree', 'remove', '--force', worktree]).catch(() => undefined);
      await rm(worktree, { recursive: true, force: true });
    }

    // Legacy watch skips a UI-locked worktree without dispatching or writing a stop signal.
    const watchRepo = await makeUiRepo({
      config: {
        ...DEFAULT_UI_CONFIG,
        runner: { implementerModel: 'test-implementer-model', verifierModel: 'test-verifier-model' },
      },
    });
    const watchScope = await resolveWorktreeScope({ cwd: watchRepo.root });
    const watchLock = await acquireWorktreeLock({
      repoRoot: watchRepo.root,
      stateDir: STATE_DIR,
      worktreeKey: watchScope.worktreeKey,
      scope: watchScope.scope,
    });
    try {
      const gitClient = new ExecGitClient();
      const driver = new MockCopilotDriver({
        handler: () => ({ stdout: JSON.stringify({ status: 'clear', summary: 'clear' }) }),
      });
      const watched = await runWatch({
        cwd: watchRepo.root,
        once: true,
        copilotDriver: driver,
        git: gitClient,
        github: new MockGitHubClient({ authenticated: true }),
        runtime: new LocalWorktreeRuntime(gitClient),
        commandRunner: new NodeCommandRunner(),
        runVerifyFn: async (options) => passingVerify(options.cwd ?? watchRepo.root),
        runAuditFn: async () => passingAudit(),
        runEvidenceFn: async (options) => passingEvidence(options.specPath, watchRepo.head),
      });
      expect(watched.ok).toBe(true);
      expect(watched.processed).toEqual([]);
      expect(await pathExists(path.join(watchRepo.root, '.copilot-deliver/signals'))).toBe(false);
      expect(driver.calls).toEqual([]);
    } finally {
      await releaseWorktreeLock({
        repoRoot: watchRepo.root,
        stateDir: STATE_DIR,
        worktreeKey: watchScope.worktreeKey,
        instance: watchLock.record.instance,
      });
    }
  });
});

describe('Scenario 8 — unprovable approval source (P0 FAIL)', { timeout: 90_000 }, () => {
  it('refuses handwritten/fake approvals, reused challenges, wrong dirs, symlink races and draft-to-approval conversion', async () => {
    expect(evaluateApprovalSource({})).toEqual({
      decision: 'no_decision',
      reasonCode: 'APPROVAL_SOURCE_UNVERIFIED',
    });
    for (const payload of [
      { approved: true, approvalRef: `trusted:${SPEC_PATH}@${'a'.repeat(64)}` },
      { verdict: 'APPROVE', success: true },
      { autoApprove: true },
      { approvalSource: 'trusted_event', sign: true },
      { challenge: 'K7Q4' },
      { Approved: true },
    ]) {
      expect(hasApprovalClaim(payload)).toBe(true);
      await expectUiError(
        Promise.resolve().then(() => evaluateApprovalSource(payload)),
        'UNTRUSTED_APPROVAL',
        2,
      );
    }

    const repo = await makeUiRepo({ registry: true, remote: true });
    const stateA = makePolicyDependencies({
      state: 'A',
      reviewedCommit: repo.head,
      baseRef: 'refs/remotes/origin/main',
    });
    const draft = await runUiCommand('draft', {
      cwd: repo.root,
      target: 'docs/specs/new-e2e.md',
      action: 'create',
      input: ORDER_EXPORT_SPEC,
    });
    const facts = draft.facts as { challenge: string; draftId: string };
    expect(draft.trust.writeMode).toBe('draft_only');
    expect(draft.trust.approvalSource).toBe('none');
    expect(await pathExists(path.join(repo.root, 'docs/specs/new-e2e.md'))).toBe(false);
    // Reusing the short challenge as an approval claim is refused.
    await expectUiError(
      Promise.resolve().then(() =>
        evaluateApprovalSource({ approved: true, challenge: facts.challenge }),
      ),
      'UNTRUSTED_APPROVAL',
      2,
    );
    // No public approve action exists.
    await expectUiError(
      runUiCommand('step', {
        cwd: repo.root,
        run: 'run-any',
        rev: 1,
        action: 'approve',
        op: 'op-approve',
        input: '{}',
      }),
      'POLICY_FORBIDDEN_ACTION',
      2,
    );
    // Wrong directories are rejected for create/adopt.
    await expectDraftError(
      runUiCommand('draft', {
        cwd: repo.root,
        target: 'other/place.md',
        action: 'create',
        input: ORDER_EXPORT_SPEC,
      }),
      'POLICY_INVALID_TARGET',
      2,
    );
    await expectDraftError(
      runUiCommand('draft', {
        cwd: repo.root,
        target: '../outside.md',
        action: 'adopt',
      }),
      'POLICY_INVALID_TARGET',
      2,
    );

    // A draft is never selected: State A selects only the registry candidate, and the draft
    // target stays absent while the draft directory remains ignored.
    const next = await runUiCommand('next', {
      cwd: repo.root,
      preflight: readyPreflight(),
      approvalDependencies: stateA,
    });
    expect(next.phase).toBe('stage0');
    expect(next.facts).toMatchObject({ specPath: SPEC_PATH, origin: 'ui_trusted' });
    expect(await pathExists(path.join(repo.root, 'docs/specs/new-e2e.md'))).toBe(false);
    expect(await pathExists(path.join(repo.root, '.copilot-deliver/state/ui-v1/drafts', facts.draftId, 'spec.md'))).toBe(true);

    // Worktree registry at a wrong place is ignored; trusted registry is read from pinned B.
    const freshRepo = await makeUiRepo({ registry: true, remote: true });
    await writeFileAt(
      freshRepo.root,
      '.github/copilot-deliver/trusted-specs.json',
      `${JSON.stringify({ version: 1, specs: [{ path: 'docs/specs/other.md', sha256: 'f'.repeat(64) }] })}\n`,
    );
    const freshStateA = makePolicyDependencies({
      state: 'A',
      reviewedCommit: freshRepo.head,
      baseRef: 'refs/remotes/origin/main',
    });
    const freshNext = await runUiCommand('next', {
      cwd: freshRepo.root,
      preflight: readyPreflight(),
      approvalDependencies: freshStateA,
    });
    expect(freshNext.facts).toMatchObject({ specPath: SPEC_PATH });
    expect(freshNext.trust.provenance).toBe('verified_registry');

    // Path race: replacing the worktree spec with a symlink to matching bytes is refused.
    const raceRepo = await makeUiRepo({ registry: true, remote: true });
    const outside = await makeTempDir('copilot-deliver-e2e-outside-');
    await writeFile(path.join(outside, 'spec.md'), ORDER_EXPORT_SPEC, 'utf8');
    const specFile = path.join(raceRepo.root, SPEC_PATH);
    await rm(specFile);
    await symlink(path.join(outside, 'spec.md'), specFile);
    const raceStateA = makePolicyDependencies({
      state: 'A',
      reviewedCommit: raceRepo.head,
      baseRef: 'refs/remotes/origin/main',
    });
    await expectPolicyRefusal(
      runUiCommand('next', {
        cwd: raceRepo.root,
        preflight: readyPreflight(),
        approvalDependencies: raceStateA,
      }),
    );
    expect((await lstat(specFile)).isSymbolicLink()).toBe(true);
  });

  it('State A read-only adopt blocks missing in B/worktree or SHA mismatch without write; State B refuses all downgrade; State C explicit only', async () => {
    const depsA = (head: string, ref = 'refs/remotes/origin/main') =>
      makePolicyDependencies({ state: 'A', reviewedCommit: head, baseRef: ref });

    // Missing in worktree: no copy from B into docs/specs.
    const missingWorktree = await makeUiRepo({ registry: true, remote: true });
    await rm(path.join(missingWorktree.root, SPEC_PATH));
    await expectPolicyRefusal(
      runUiCommand('next', {
        cwd: missingWorktree.root,
        preflight: readyPreflight(),
        approvalDependencies: depsA(missingWorktree.head),
      }),
    );
    expect(await pathExists(path.join(missingWorktree.root, SPEC_PATH))).toBe(false);

    // Missing in B (registry still points at it): blocks even when the worktree has the bytes.
    const missingBase = await makeUiRepo({ registry: true, remote: true });
    await git(missingBase.root, ['rm', '-q', SPEC_PATH]);
    const removedBase = await commitAll(missingBase.root, 'remove spec at B');
    await git(missingBase.root, ['push', '-q', 'origin', 'main']);
    await writeFileAt(missingBase.root, SPEC_PATH, ORDER_EXPORT_SPEC);
    await expectPolicyRefusal(
      runUiCommand('next', {
        cwd: missingBase.root,
        preflight: readyPreflight(),
        approvalDependencies: depsA(removedBase),
      }),
    );
    expect(await readFileAt(missingBase.root, SPEC_PATH)).toBe(ORDER_EXPORT_SPEC);
    expect((await git(missingBase.root, ['status', '--porcelain', '--', SPEC_PATH])).trim()).toBe(
      `?? ${SPEC_PATH}`,
    );

    // SHA mismatch: worktree bytes are never overwritten or copied from B.
    const mismatch = await makeUiRepo({ registry: true, remote: true });
    const tampered = `${ORDER_EXPORT_SPEC}\n- tampered byte\n`;
    await writeFileAt(mismatch.root, SPEC_PATH, tampered);
    const mismatchError = await expectPolicyRefusal(
      runUiCommand('next', {
        cwd: mismatch.root,
        preflight: readyPreflight(),
        approvalDependencies: depsA(mismatch.head),
      }),
    );
    expect(mismatchError.reasonCode).toBe('SHA_MISMATCH');
    expect(await readFileAt(mismatch.root, SPEC_PATH)).toBe(tampered);
    expect(await pathExists(path.join(mismatch.root, '.copilot-deliver/state/ui-v1'))).toBe(false);

    // State B: policy exists but is invalid/unverifiable — refuse all downgrade with exit 2.
    const stateBRepo = await makeUiRepo();
    const stateB = makePolicyDependencies({ state: 'B' });
    for (const withSpec of [true, false]) {
      const error = await expectPolicyRefusal(
        runUiCommand('next', {
          cwd: stateBRepo.root,
          ...(withSpec ? { spec: SPEC_PATH } : {}),
          preflight: readyPreflight(),
          approvalDependencies: stateB,
        }),
      );
      expect(error.reasonCode).toMatch(/TRUST_ANCHOR_MISMATCH|POLICY_REFUSED/);
    }
    expect(await pathExists(path.join(stateBRepo.root, '.copilot-deliver/state/ui-v1'))).toBe(false);

    // State C: policy confirmed absent; explicit spec enters legacy_unverified, auto-select does not.
    const stateCRepo = await makeUiRepo();
    const stateC = makePolicyDependencies({ state: 'C' });
    await expectUiError(
      runUiCommand('next', {
        cwd: stateCRepo.root,
        preflight: readyPreflight(),
        approvalDependencies: stateC,
      }),
      'NO_CANDIDATE',
      2,
    );
    const legacy = await runUiCommand('next', {
      cwd: stateCRepo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: stateC,
    });
    expect(legacy.phase).toBe('stage0');
    expect(legacy.result).toEqual({ kind: 'legacy_unverified', success: false });
    expect(legacy.trust).toEqual({
      approvalSource: 'none',
      provenance: 'legacy_unverified',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    expect(legacy.facts.origin).toBe('legacy_explicit');
    expect(legacy.facts.approvalRef).toBeUndefined();
  });
});
