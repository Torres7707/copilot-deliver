import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  assertBranchRef,
  assertSafeStateDir,
  assertScopeMatches,
  computeScopeKey,
  computeWorktreeKey,
  resolveCurrentBranchRef,
  resolveWorktreeIdentity,
  resolveWorktreeScope,
  trustedSpecRegistryPath,
  uiApprovalPath,
  uiAttachmentsDir,
  uiCurrentPointerPath,
  uiDraftDir,
  uiDraftMetaPath,
  uiDraftSpecPath,
  uiEvidenceRoot,
  uiLockPath,
  uiOpFilePath,
  uiOpQuarantineMarkerPath,
  uiPacketPath,
  uiPrefsPath,
  uiQuarantineDir,
  uiReportPath,
  uiRoundDir,
  uiRunFilePath,
  uiRunOpsDir,
  uiScopeDir,
  uiStateRoot,
  type WorktreeIdentity,
} from '../../src/ui/scope.js';

const runner = new NodeCommandRunner();
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function runGit(cwd: string, args: string[]): Promise<string> {
  const res = await runner.run('git', args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function createTempRepo(prefix = 'copilot-deliver-ui-scope-'): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
  const repo = await realpath(raw);
  tempDirs.push(repo);
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Test User']);
  await runGit(repo, ['config', 'user.email', 'test@example.com']);
  await runGit(repo, ['config', 'commit.gpgsign', 'false']);
  await writeFile(path.join(repo, '.gitignore'), '.copilot-deliver/\n', 'utf8');
  await runGit(repo, ['add', '.gitignore']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

describe('worktreeKey and scope identity', () => {
  const identity: WorktreeIdentity = {
    gitCommonDir: '/repo/.git',
    gitDir: '/repo/.git',
    worktreeRoot: '/repo',
    projectRoot: '/repo',
  };

  it('derives worktreeKey only from canonical gitCommonDir/gitDir/worktreeRoot/projectRoot', () => {
    const key = computeWorktreeKey(identity);
    expect(key).toMatch(/^w-[0-9a-f]{16}$/);
    expect(computeWorktreeKey({ ...identity })).toBe(key);
    expect(
      computeWorktreeKey({
        projectRoot: identity.projectRoot,
        worktreeRoot: identity.worktreeRoot,
        gitDir: identity.gitDir,
        gitCommonDir: identity.gitCommonDir,
      }),
    ).toBe(key);
    expect(computeWorktreeKey({ ...identity, projectRoot: '/repo/packages/app' })).not.toBe(key);
    expect(computeWorktreeKey({ ...identity, gitDir: '/repo/.git/worktrees/w1' })).not.toBe(key);
    expect(computeWorktreeKey({ ...identity, gitCommonDir: '/repo/.git2' })).not.toBe(key);
    expect(computeWorktreeKey({ ...identity, worktreeRoot: '/repo2' })).not.toBe(key);
  });

  it('derives scope from worktreeKey plus full branchRef and generation', () => {
    const key = computeWorktreeKey(identity);
    const scope = computeScopeKey(key, 'refs/heads/main', 1);
    expect(scope).toMatch(/^s-[0-9a-f]{16}$/);
    expect(computeScopeKey(key, 'refs/heads/main', 1)).toBe(scope);
    expect(computeScopeKey(key, 'refs/heads/feature/x', 1)).not.toBe(scope);
    expect(computeScopeKey(key, 'refs/heads/main', 2)).not.toBe(scope);
    expect(() => computeScopeKey(key, 'main', 1)).toThrow(UiProtocolError);
    expect(() => computeScopeKey(key, 'origin/main', 1)).toThrow(UiProtocolError);
    expect(() => computeScopeKey('main', 'refs/heads/main', 1)).toThrow(UiProtocolError);
    expect(() => computeScopeKey(key, 'refs/heads/main', 0)).toThrow(UiProtocolError);
  });

  it('does not collapse distinct POSIX paths containing backslashes into one key', () => {
    if (process.platform === 'win32') {
      return;
    }
    const slashIdentity: WorktreeIdentity = {
      gitCommonDir: '/repo/apps/ui/.git',
      gitDir: '/repo/apps/ui/.git',
      worktreeRoot: '/repo/apps/ui',
      projectRoot: '/repo/apps/ui',
    };
    const backslashIdentity: WorktreeIdentity = {
      gitCommonDir: '/repo/apps\\ui/.git',
      gitDir: '/repo/apps\\ui/.git',
      worktreeRoot: '/repo/apps\\ui',
      projectRoot: '/repo/apps\\ui',
    };
    expect(computeWorktreeKey(slashIdentity)).not.toBe(
      computeWorktreeKey(backslashIdentity),
    );
    expect(
      computeScopeKey(computeWorktreeKey(slashIdentity), 'refs/heads/main', 1),
    ).not.toBe(
      computeScopeKey(computeWorktreeKey(backslashIdentity), 'refs/heads/main', 1),
    );
  });

  it('rejects short branch names and detached HEAD', async () => {
    expect(() => assertBranchRef('main')).toThrow(UiProtocolError);
    expect(() => assertBranchRef('origin/main')).toThrow(UiProtocolError);
    expect(assertBranchRef('refs/heads/deliver/order-export')).toBe(
      'refs/heads/deliver/order-export',
    );

    const repo = await createTempRepo();
    expect(await resolveCurrentBranchRef(repo)).toBe('refs/heads/main');
    await runGit(repo, ['checkout', '--detach']);
    await expect(resolveCurrentBranchRef(repo)).rejects.toMatchObject({
      reasonCode: 'DETACHED_HEAD',
      exitCode: 2,
    });
    await expect(resolveWorktreeScope({ cwd: repo })).rejects.toMatchObject({
      reasonCode: 'DETACHED_HEAD',
      exitCode: 2,
    });
  });

  it('resolves canonical real identity and keeps key stable across branch and remote changes', async () => {
    const repo = await createTempRepo();
    const firstIdentity = await resolveWorktreeIdentity({ cwd: repo });
    expect(firstIdentity.worktreeRoot).toBe(repo);
    expect(firstIdentity.projectRoot).toBe(repo);
    expect(firstIdentity.gitCommonDir).toBe(await realpath(path.join(repo, '.git')));
    expect(firstIdentity.gitDir).toBe(firstIdentity.gitCommonDir);

    const mainScope = await resolveWorktreeScope({ cwd: repo });
    expect(mainScope.branchRef).toBe('refs/heads/main');
    expect(mainScope.generation).toBe(1);
    expect(mainScope.worktreeKey).toMatch(/^w-[0-9a-f]{16}$/);
    expect(mainScope.scope).toMatch(/^s-[0-9a-f]{16}$/);

    await runGit(repo, ['remote', 'add', 'origin', 'https://example.com/one.git']);
    const withRemote = await resolveWorktreeScope({ cwd: repo });
    expect(withRemote.worktreeKey).toBe(mainScope.worktreeKey);
    expect(withRemote.scope).toBe(mainScope.scope);
    await runGit(repo, ['remote', 'set-url', 'origin', 'https://example.com/two.git']);
    const changedRemote = await resolveWorktreeScope({ cwd: repo });
    expect(changedRemote.worktreeKey).toBe(mainScope.worktreeKey);
    expect(changedRemote.scope).toBe(mainScope.scope);

    await runGit(repo, ['checkout', '-b', 'feature/x']);
    const featureScope = await resolveWorktreeScope({ cwd: repo });
    expect(featureScope.worktreeKey).toBe(mainScope.worktreeKey);
    expect(featureScope.branchRef).toBe('refs/heads/feature/x');
    expect(featureScope.scope).not.toBe(mainScope.scope);

    await runGit(repo, ['checkout', 'main']);
    const backOnMain = await resolveWorktreeScope({ cwd: repo });
    expect(backOnMain.scope).toBe(mainScope.scope);
    await expect(
      resolveWorktreeScope({ cwd: repo, branchRef: 'main' }),
    ).rejects.toMatchObject({ reasonCode: 'INVALID_BRANCH_REF', exitCode: 2 });
  });

  it('changes worktreeKey when projectRoot differs and isolates separate worktrees', async () => {
    const repo = await createTempRepo();
    await mkdir(path.join(repo, 'packages/app'), { recursive: true });
    const rootScope = await resolveWorktreeScope({ cwd: repo });
    const subScope = await resolveWorktreeScope({ cwd: repo, projectRoot: 'packages/app' });
    expect(subScope.worktreeKey).not.toBe(rootScope.worktreeKey);
    expect(subScope.identity.projectRoot).toBe(await realpath(path.join(repo, 'packages/app')));
    expect(subScope.scope).not.toBe(rootScope.scope);

    const tmpRoot = await realpath(os.tmpdir());
    const worktreePath = path.join(tmpRoot, `copilot-deliver-wt-${Date.now()}`);
    tempDirs.push(worktreePath);
    await runGit(repo, ['worktree', 'add', '-b', 'wt-branch', worktreePath]);
    const worktreeScope = await resolveWorktreeScope({ cwd: worktreePath });
    expect(worktreeScope.identity.gitCommonDir).toBe(rootScope.identity.gitCommonDir);
    expect(worktreeScope.identity.gitDir).not.toBe(rootScope.identity.gitDir);
    expect(worktreeScope.identity.worktreeRoot).not.toBe(rootScope.identity.worktreeRoot);
    expect(worktreeScope.worktreeKey).not.toBe(rootScope.worktreeKey);
    expect(uiLockPath(worktreeScope.identity.gitDir)).toBe(
      path.join(worktreeScope.identity.gitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock'),
    );
    expect(uiLockPath(worktreeScope.identity.gitDir)).not.toBe(
      uiLockPath(rootScope.identity.gitDir),
    );
  });

  it('derives canonical subdirectory projectRoot through a symlinked cwd prefix', async () => {
    const repo = await createTempRepo();
    const subdir = path.join(repo, 'packages', 'app');
    await mkdir(subdir, { recursive: true });

    const linkBase = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-scope-link-'));
    tempDirs.push(linkBase);
    const repoLink = path.join(linkBase, 'repo-link');
    await symlink(repo, repoLink);

    const identity = await resolveWorktreeIdentity({ cwd: path.join(repoLink, 'packages', 'app') });
    expect(identity.worktreeRoot).toBe(repo);
    expect(identity.projectRoot).toBe(await realpath(subdir));
  });

  it('detects worktree, branch, generation, and scope mismatches', async () => {
    const repo = await createTempRepo();
    const current = await resolveWorktreeScope({ cwd: repo });
    expect(() =>
      assertScopeMatches(
        {
          worktreeKey: current.worktreeKey,
          scope: current.scope,
          branchRef: current.branchRef,
          generation: current.generation,
        },
        current,
      ),
    ).not.toThrow();
    try {
      assertScopeMatches(
        {
          worktreeKey: 'w-0000000000000000',
          scope: current.scope,
          branchRef: current.branchRef,
          generation: current.generation,
        },
        current,
      );
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('WORKTREE_MISMATCH');
    }
    try {
      assertScopeMatches(
        {
          worktreeKey: current.worktreeKey,
          scope: current.scope,
          branchRef: 'refs/heads/other',
          generation: current.generation,
        },
        current,
      );
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('BRANCH_MISMATCH');
    }
    try {
      assertScopeMatches(
        {
          worktreeKey: current.worktreeKey,
          scope: current.scope,
          branchRef: current.branchRef,
          generation: 2,
        },
        current,
      );
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('GENERATION_MISMATCH');
    }
    try {
      assertScopeMatches(
        {
          worktreeKey: current.worktreeKey,
          scope: 's-0000000000000000',
          branchRef: current.branchRef,
          generation: current.generation,
        },
        current,
      );
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('SCOPE_MISMATCH');
    }
  });
});

describe('ui-v1 paths', () => {
  const repoRoot = path.resolve('/repo');
  const stateDir = '.copilot-deliver/state';
  const evidenceDir = '.copilot-deliver/evidence';
  const scope = 's-0123456789abcdef';
  const gitDir = path.resolve('/repo/.git');
  const runId = 'run-01J';
  const opId = 'op-123';

  it('maps every artifact path in the frozen path table', () => {
    const stateRoot = path.join(repoRoot, stateDir, 'ui-v1');
    expect(uiStateRoot(repoRoot, stateDir)).toBe(stateRoot);
    expect(uiScopeDir(repoRoot, stateDir, scope)).toBe(path.join(stateRoot, scope));
    expect(uiRunFilePath(repoRoot, stateDir, scope, runId)).toBe(
      path.join(stateRoot, scope, `${runId}.json`),
    );
    expect(uiRunOpsDir(repoRoot, stateDir, scope, runId)).toBe(
      path.join(stateRoot, scope, runId, 'ops'),
    );
    expect(uiOpFilePath(repoRoot, stateDir, scope, runId, opId)).toBe(
      path.join(stateRoot, scope, runId, 'ops', `${opId}.json`),
    );
    expect(uiLockPath(gitDir)).toBe(
      path.join(gitDir, 'copilot-deliver', 'ui-v1', 'worktree.lock'),
    );
    expect(uiLockPath(repoRoot)).toBe(
      path.join(repoRoot, 'copilot-deliver', 'ui-v1', 'worktree.lock'),
    );
    expect(uiDraftDir(repoRoot, stateDir, 'draft-1')).toBe(
      path.join(stateRoot, 'drafts', 'draft-1'),
    );
    expect(uiDraftSpecPath(repoRoot, stateDir, 'draft-1')).toBe(
      path.join(stateRoot, 'drafts', 'draft-1', 'spec.md'),
    );
    expect(uiDraftMetaPath(repoRoot, stateDir, 'draft-1')).toBe(
      path.join(stateRoot, 'drafts', 'draft-1', 'draft.json'),
    );
    expect(uiApprovalPath(repoRoot, stateDir, 'approval-1')).toBe(
      path.join(stateRoot, 'approvals', 'approval-1.json'),
    );
    expect(uiQuarantineDir(repoRoot, stateDir, scope)).toBe(
      path.join(stateRoot, 'quarantine', scope),
    );
    const markerOne = uiOpQuarantineMarkerPath(repoRoot, stateDir, scope, 'run-a', 'op-b--op-c');
    const markerTwo = uiOpQuarantineMarkerPath(repoRoot, stateDir, scope, 'run-a--op-b', 'op-c');
    expect(markerOne).not.toBe(markerTwo);
    expect(
      uiOpQuarantineMarkerPath(repoRoot, stateDir, scope, 'run-a.op-b', 'op-c'),
    ).not.toBe(
      uiOpQuarantineMarkerPath(repoRoot, stateDir, scope, 'run-a', 'op-b.op-c'),
    );

    const evidenceRoot = path.join(repoRoot, evidenceDir, 'ui-v1');
    expect(uiEvidenceRoot(repoRoot, evidenceDir)).toBe(evidenceRoot);
    expect(uiRoundDir(repoRoot, evidenceDir, scope, runId, 2)).toBe(
      path.join(evidenceRoot, scope, runId, 'round-2'),
    );
    expect(uiPacketPath(repoRoot, evidenceDir, scope, runId, 2)).toBe(
      path.join(evidenceRoot, scope, runId, 'round-2', 'packet.json'),
    );
    expect(uiReportPath(repoRoot, evidenceDir, scope, runId, 2)).toBe(
      path.join(evidenceRoot, scope, runId, 'round-2', 'report.md'),
    );
    expect(uiAttachmentsDir(repoRoot, evidenceDir, scope, runId, 2)).toBe(
      path.join(evidenceRoot, scope, runId, 'round-2', 'attachments'),
    );
    expect(uiCurrentPointerPath(repoRoot, evidenceDir, scope, runId)).toBe(
      path.join(evidenceRoot, scope, runId, 'current.json'),
    );
    expect(trustedSpecRegistryPath(repoRoot)).toBe(
      path.join(repoRoot, '.github', 'copilot-deliver', 'trusted-specs.json'),
    );
    expect(uiPrefsPath('/home/tester')).toBe(
      path.join('/home/tester', '.copilot-deliver', 'ui-prefs.json'),
    );
  });

  it('rejects path traversal and unsafe identifiers', () => {
    expect(() => uiRunFilePath(repoRoot, stateDir, '../escape', runId)).toThrow(UiProtocolError);
    expect(() => uiRunFilePath(repoRoot, stateDir, scope, '../run')).toThrow(UiProtocolError);
    expect(() => uiOpFilePath(repoRoot, stateDir, scope, runId, '..')).toThrow(UiProtocolError);
    expect(() => uiOpFilePath(repoRoot, stateDir, scope, runId, 'a/b')).toThrow(UiProtocolError);
    expect(() => uiDraftDir(repoRoot, stateDir, 'draft/../x')).toThrow(UiProtocolError);
    expect(() => uiApprovalPath(repoRoot, stateDir, '..\\x')).toThrow(UiProtocolError);
    expect(() => uiRoundDir(repoRoot, evidenceDir, scope, runId, 0)).toThrow(UiProtocolError);
    expect(() => uiRoundDir(repoRoot, evidenceDir, scope, runId, 1.5)).toThrow(UiProtocolError);
  });
});

describe('safe worktree directory helper', () => {
  it('accepts an ignored directory inside the worktree', async () => {
    const repo = await createTempRepo();
    const resolved = await assertSafeStateDir(repo, '.copilot-deliver/state');
    expect(resolved).toBe(path.join(repo, '.copilot-deliver/state'));
  });

  it('rejects paths outside the worktree or the repo root itself', async () => {
    const repo = await createTempRepo();
    await expect(assertSafeStateDir(repo, '../outside')).rejects.toMatchObject({
      reasonCode: 'STATE_DIR_OUTSIDE_WORKTREE',
      exitCode: 2,
    });
    await expect(
      assertSafeStateDir(repo, path.join(os.tmpdir(), 'copilot-deliver-outside')),
    ).rejects.toMatchObject({ reasonCode: 'STATE_DIR_OUTSIDE_WORKTREE', exitCode: 2 });
    await expect(assertSafeStateDir(repo, '.')).rejects.toMatchObject({
      reasonCode: 'STATE_DIR_OUTSIDE_WORKTREE',
      exitCode: 2,
    });
  });

  it('rejects non-ignored directories', async () => {
    const repo = await createTempRepo();
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await expect(assertSafeStateDir(repo, 'src/state')).rejects.toMatchObject({
      reasonCode: 'STATE_DIR_NOT_IGNORED',
      exitCode: 2,
    });
  });

  it('rejects symlinked directories and symlinked path components', async () => {
    const repo = await createTempRepo();
    const outside = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-outside-'));
    tempDirs.push(outside);
    await symlink(outside, path.join(repo, 'linked-dir'));
    await expect(assertSafeStateDir(repo, 'linked-dir/state')).rejects.toMatchObject({
      reasonCode: 'STATE_DIR_SYMLINK',
      exitCode: 2,
    });
    await mkdir(path.join(repo, '.copilot-deliver'), { recursive: true });
    await symlink(outside, path.join(repo, '.copilot-deliver', 'state'));
    await expect(assertSafeStateDir(repo, '.copilot-deliver/state')).rejects.toMatchObject({
      reasonCode: 'STATE_DIR_SYMLINK',
      exitCode: 2,
    });
  });
});
