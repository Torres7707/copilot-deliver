import { lstat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveUiApproval,
  type UiApprovalDependencies,
  type UiApprovalResolution,
} from '../../src/ui/approval.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  CONFIG_REL_PATH,
  REGISTRY_REL_PATH,
  SPEC_REL_PATH,
  cleanupTempDirs,
  createApprovalFixture,
  git,
  gitHashBlob,
  makeTempDir,
  sha256,
  writeRepoFile,
} from './approval-helpers.js';

const POLICY_DIGEST = 'a'.repeat(64);
const POLICY_PATH = '/private/etc/copilot-deliver/trust.json';

function policyDeps(
  worktreeKey: string,
  baseRef: string,
  reviewedCommit: string,
  overrides: Record<string, unknown> = {},
): UiApprovalDependencies {
  return {
    policyReader: async () => ({
      path: POLICY_PATH,
      digest: POLICY_DIGEST,
      policy: {
        version: 1,
        worktrees: {
          [worktreeKey]: { baseRef, reviewedCommit },
        },
        ...overrides,
      },
    }),
  };
}

async function expectPolicyRefusal(promise: Promise<unknown>): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    const uiError = error as UiProtocolError;
    expect(uiError.exitCode).toBe(2);
    return uiError;
  }
  throw new Error('Expected UiProtocolError with exitCode 2');
}

afterEach(async () => {
  await cleanupTempDirs();
});

describe('resolveUiApproval: verified external policy', () => {
  it('pins exact B from policy, reads registry at B, and returns read-only adopt candidates', async () => {
    const fixture = await createApprovalFixture();
    const resolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
      policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.baseSha),
    );
    expect(resolution.baseSha).toBe(fixture.baseSha);
    expect(resolution.policyDigest).toBe(POLICY_DIGEST);
    expect(resolution.config.mode).toBe('enforce');
    expect(resolution.candidates).toEqual([
      {
        specPath: SPEC_REL_PATH,
        specDigest: fixture.specSha,
        approvalRef: `trusted:${SPEC_REL_PATH}@${fixture.specSha}`,
        origin: 'ui_trusted',
      },
    ]);
    // Read-only adopt: no automatic write or copy of B into docs/specs.
    expect(await lstat(path.join(fixture.root, REGISTRY_REL_PATH))).toBeTruthy();
  });

  it('filters candidates by explicit specPath and never falls back to legacy when registered', async () => {
    const fixture = await createApprovalFixture();
    const deps = policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.baseSha);
    const resolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      deps,
    );
    expect(resolution.candidates).toHaveLength(1);
    expect(resolution.candidates[0]?.origin).toBe('ui_trusted');

    const missing = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: 'docs/specs/other.md' },
      deps,
    );
    expect(missing.candidates).toEqual([]);
  });

  it('blocks when worktree bytes differ from registered SHA without legacy downgrade', async () => {
    const fixture = await createApprovalFixture();
    await writeRepoFile(fixture.root, SPEC_REL_PATH, '# Tampered\n');
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.baseSha),
      ),
    );
  });

  it('blocks when spec is missing in worktree or in B', async () => {
    const missingWorktree = await createApprovalFixture({ specInWorktree: false });
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: missingWorktree.root, worktreeKey: missingWorktree.worktreeKey },
        policyDeps(
          missingWorktree.worktreeKey,
          'refs/remotes/origin/main',
          missingWorktree.baseSha,
        ),
      ),
    );

    const missingBase = await createApprovalFixture({ specAtBase: false });
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: missingBase.root, worktreeKey: missingBase.worktreeKey },
        policyDeps(missingBase.worktreeKey, 'refs/remotes/origin/main', missingBase.baseSha),
      ),
    );
  });

  it('blocks on a symlinked spec path in the worktree', async () => {
    const fixture = await createApprovalFixture();
    await writeRepoFile(fixture.root, 'outside.md', '# Outside\n');
    const target = path.join(fixture.root, SPEC_REL_PATH);
    const { rm } = await import('node:fs/promises');
    await rm(target);
    await symlink(path.join(fixture.root, 'outside.md'), target);
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
        policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.baseSha),
      ),
    );
  });

  it('refuses all degradation when policy has no entry for worktreeKey', async () => {
    const fixture = await createApprovalFixture();
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        {
          policyReader: async () => ({
            path: POLICY_PATH,
            digest: POLICY_DIGEST,
            policy: { version: 1, worktrees: {} },
          }),
        },
      ),
    );
  });

  it('refuses all degradation on baseline advance, ref mismatch, or non-ancestor B', async () => {
    const fixture = await createApprovalFixture();
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
        policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.headSha),
      ),
    );
    await git(fixture.root, ['update-ref', 'refs/heads/main', fixture.headSha]);
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
        policyDeps(fixture.worktreeKey, 'refs/heads/main', fixture.baseSha),
      ),
    );
    await git(fixture.root, ['checkout', '-q', '-b', 'side', fixture.baseSha]);
    await writeRepoFile(fixture.root, 'side.txt', 'side\n');
    await git(fixture.root, ['add', '-A']);
    await git(fixture.root, ['commit', '-q', '-m', 'side']);
    const sideSha = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
    await git(fixture.root, ['update-ref', 'refs/remotes/origin/main', sideSha]);
    await git(fixture.root, ['checkout', '-q', 'deliver/order-export']);
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
        policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', sideSha),
      ),
    );
  });

  it('forbids reading registry from the worktree instead of B', async () => {
    const fixture = await createApprovalFixture();
    await writeRepoFile(
      fixture.root,
      REGISTRY_REL_PATH,
      JSON.stringify({
        version: 1,
        specs: [{ path: 'docs/specs/other.md', sha256: 'b'.repeat(64) }],
      }),
    );
    const resolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
      policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.baseSha),
    );
    expect(resolution.candidates.map((candidate) => candidate.specPath)).toEqual([SPEC_REL_PATH]);
  });

  it('does not allow requireTrustedApproval=true to block a compliant verified_registry', async () => {
    const fixture = await createApprovalFixture({
      config: { mode: 'enforce', ui: { requireTrustedApproval: true } },
    });
    const resolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
      policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.baseSha),
    );
    expect(resolution.candidates[0]?.origin).toBe('ui_trusted');
  });
});

describe('resolveUiApproval: legacy explicit with policy confirmed absent', () => {
  const absentDeps: UiApprovalDependencies = { policyReader: async () => null };

  it('returns no candidates when specPath is omitted (no auto-select)', async () => {
    const fixture = await createApprovalFixture();
    const resolution: UiApprovalResolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey },
      absentDeps,
    );
    expect(resolution.candidates).toEqual([]);
    expect(resolution.baseSha).toBe(fixture.baseSha);
    expect(resolution.config.mode).toBe('enforce');
  });

  it('freezes first usable ancestor and enforce config for explicit legacy without approvalRef', async () => {
    const fixture = await createApprovalFixture();
    const resolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentDeps,
    );
    expect(resolution.baseSha).toBe(fixture.baseSha);
    expect(resolution.config.mode).toBe('enforce');
    expect(resolution.candidates).toEqual([
      { specPath: SPEC_REL_PATH, specDigest: fixture.specSha, origin: 'legacy_explicit' },
    ]);
    expect(resolution.candidates[0]?.approvalRef).toBeUndefined();
  });

  it('allows requireTrustedApproval=false but refuses any config requiring strong approval', async () => {
    const allowed = await createApprovalFixture({
      config: { mode: 'enforce', ui: { requireTrustedApproval: false } },
    });
    const ok = await resolveUiApproval(
      { cwd: allowed.root, worktreeKey: allowed.worktreeKey, specPath: SPEC_REL_PATH },
      absentDeps,
    );
    expect(ok.candidates[0]?.origin).toBe('legacy_explicit');

    const strict = await createApprovalFixture({
      config: { mode: 'enforce', ui: { requireTrustedApproval: true } },
    });
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: strict.root, worktreeKey: strict.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );
  });

  it('refuses when any ref config requires strong approval even if HEAD does not', async () => {
    const fixture = await createApprovalFixture({
      originMainConfig: { mode: 'enforce', ui: { requireTrustedApproval: true } },
    });
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );
  });

  it('refuses divergent configs, missing/malformed ref config, or worktree/HEAD mismatch', async () => {
    const divergent = await createApprovalFixture({
      originMainConfig: { mode: 'observe' },
    });
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: divergent.root, worktreeKey: divergent.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );

    const worktreeDrift = await createApprovalFixture();
    await writeRepoFile(
      worktreeDrift.root,
      CONFIG_REL_PATH,
      JSON.stringify({ mode: 'observe' }, null, 2),
    );
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: worktreeDrift.root, worktreeKey: worktreeDrift.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );

    const malformed = await createApprovalFixture();
    await writeRepoFile(malformed.root, CONFIG_REL_PATH, '{bad json');
    await git(malformed.root, ['add', CONFIG_REL_PATH]);
    await git(malformed.root, ['commit', '-q', '-m', 'malformed ref config']);
    await git(malformed.root, [
      'update-ref',
      'refs/remotes/origin/main',
      (await git(malformed.root, ['rev-parse', 'HEAD'])).trim(),
    ]);
    await git(malformed.root, ['reset', '--hard', '-q', malformed.headSha]);
    await writeRepoFile(malformed.root, CONFIG_REL_PATH, malformed.configRaw);
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: malformed.root, worktreeKey: malformed.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );

    const brokenRef = await createApprovalFixture();
    const blobSha = await gitHashBlob(brokenRef.root, 'not a commit\n');
    // A ref pointing at a non-commit object must be treated as unverifiable, not skipped.
    await git(brokenRef.root, ['update-ref', 'refs/remotes/origin/main', blobSha]);
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: brokenRef.root, worktreeKey: brokenRef.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );
  });

  it('skips missing refs and falls back from origin/main to main when not an ancestor', async () => {
    const fixture = await createApprovalFixture({ originMainConfig: null });
    const resolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentDeps,
    );
    expect(resolution.baseSha).toBe(fixture.baseSha);

    // origin/main exists but is a divergent commit (not an ancestor of HEAD),
    // while refs/heads/main is an ancestor with identical governance config.
    await git(fixture.root, ['checkout', '-q', '-b', 'divergent', fixture.baseSha]);
    await writeRepoFile(fixture.root, 'divergent.txt', 'divergent\n');
    await git(fixture.root, ['add', '-A']);
    await git(fixture.root, ['commit', '-q', '-m', 'divergent']);
    await git(fixture.root, [
      'update-ref',
      'refs/remotes/origin/main',
      (await git(fixture.root, ['rev-parse', 'HEAD'])).trim(),
    ]);
    await git(fixture.root, ['checkout', '-q', 'deliver/order-export']);
    const fallback = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentDeps,
    );
    expect(fallback.baseSha).toBe(fixture.baseSha);
  });
});

describe('resolveUiApproval: project boundary inside one Git worktree', () => {
  const absentDeps: UiApprovalDependencies = { policyReader: async () => null };

  async function createSubprojectFixture() {
    const fixture = await createApprovalFixture({ specAtBase: false, registryAtBase: false });
    const sub = path.join(fixture.root, 'packages/sub');
    const rootConfig = JSON.stringify({ mode: 'enforce' }, null, 2);
    const subConfig = JSON.stringify({ mode: 'enforce' }, null, 8);
    // Root project gets its own governance + spec + registry.
    await writeRepoFile(fixture.root, CONFIG_REL_PATH, rootConfig);
    await writeRepoFile(fixture.root, SPEC_REL_PATH, '# Root Spec\n');
    await writeRepoFile(
      fixture.root,
      REGISTRY_REL_PATH,
      JSON.stringify({
        version: 1,
        specs: [{ path: SPEC_REL_PATH, sha256: sha256('# Root Spec\n') }],
      }),
    );
    // Subproject lives under packages/sub inside the same Git worktree with its own
    // identical governance config (different whitespace), a same-named spec and registry.
    await writeRepoFile(sub, CONFIG_REL_PATH, subConfig);
    await writeRepoFile(sub, SPEC_REL_PATH, '# Sub Spec\n');
    await writeRepoFile(
      sub,
      REGISTRY_REL_PATH,
      JSON.stringify({
        version: 1,
        specs: [{ path: SPEC_REL_PATH, sha256: sha256('# Sub Spec\n') }],
      }),
    );
    await git(fixture.root, ['add', '-A']);
    await git(fixture.root, ['commit', '-q', '-m', 'root and subproject governance']);
    const base = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
    await git(fixture.root, ['update-ref', 'refs/remotes/origin/main', base]);
    await git(fixture.root, ['update-ref', 'refs/heads/main', base]);
    return { root: fixture.root, sub, base, worktreeKey: fixture.worktreeKey };
  }

  it('does not let a subproject obtain the root project legacy authorization', async () => {
    const { root, sub, base, worktreeKey } = await createSubprojectFixture();
    const resolution = await resolveUiApproval(
      { cwd: sub, worktreeKey, specPath: SPEC_REL_PATH },
      absentDeps,
    );
    expect(resolution.baseSha).toBe(base);
    expect(resolution.candidates).toEqual([
      {
        specPath: SPEC_REL_PATH,
        specDigest: sha256('# Sub Spec\n'),
        origin: 'legacy_explicit',
      },
    ]);
    expect(resolution.candidates[0]?.specDigest).not.toBe(sha256('# Root Spec\n'));

    // Root must still see the root spec, not the subproject one.
    const rootResolution = await resolveUiApproval(
      { cwd: root, worktreeKey, specPath: SPEC_REL_PATH },
      absentDeps,
    );
    expect(rootResolution.candidates[0]?.specDigest).toBe(sha256('# Root Spec\n'));
  });

  it('fails closed when a cwd is nested below the project root inside the Git worktree', async () => {
    const { sub, worktreeKey } = await createSubprojectFixture();
    // A directory below the project root is not itself a project with its own governance config.
    const nested = path.join(sub, 'docs');
    await expectPolicyRefusal(
      resolveUiApproval({ cwd: nested, worktreeKey, specPath: SPEC_REL_PATH }, absentDeps),
    );
  });

  it('does not let the root project adopt the subproject registry at B', async () => {
    const { root, sub, base, worktreeKey } = await createSubprojectFixture();
    const policyDeps: UiApprovalDependencies = {
      policyReader: async () => ({
        path: '/private/etc/copilot-deliver/trust.json',
        digest: 'a'.repeat(64),
        policy: {
          version: 1,
          worktrees: { [worktreeKey]: { baseRef: 'refs/remotes/origin/main', reviewedCommit: base } },
        },
      }),
    };
    const rootResolution = await resolveUiApproval(
      { cwd: root, worktreeKey, specPath: SPEC_REL_PATH },
      policyDeps,
    );
    expect(rootResolution.baseSha).toBe(base);
    expect(rootResolution.candidates).toEqual([
      {
        specPath: SPEC_REL_PATH,
        specDigest: sha256('# Root Spec\n'),
        approvalRef: `trusted:${SPEC_REL_PATH}@${sha256('# Root Spec\n')}`,
        origin: 'ui_trusted',
      },
    ]);
    const subResolution = await resolveUiApproval(
      { cwd: sub, worktreeKey, specPath: SPEC_REL_PATH },
      policyDeps,
    );
    expect(subResolution.candidates[0]?.specDigest).toBe(sha256('# Sub Spec\n'));
  });

  it('fails closed when a subproject has no own governance config or spec', async () => {
    const { root, sub, worktreeKey } = await createSubprojectFixture();
    const bare = path.join(root, 'packages/no-config');
    await writeRepoFile(bare, 'docs/specs/order-export.md', '# Bare Spec\n');
    await expectPolicyRefusal(
      resolveUiApproval({ cwd: bare, worktreeKey, specPath: SPEC_REL_PATH }, absentDeps),
    );
    await expectPolicyRefusal(
      resolveUiApproval({ cwd: sub, worktreeKey, specPath: 'docs/specs/missing.md' }, absentDeps),
    );
  });
});

describe('resolveUiApproval: path and git bypass resistance', () => {
  const absentDeps: UiApprovalDependencies = { policyReader: async () => null };

  it('rejects traversal, absolute paths, and symlinked spec targets in legacy mode', async () => {
    const fixture = await createApprovalFixture();
    for (const specPath of ['../outside.md', '/tmp/spec.md', 'docs/specs/../../outside.md']) {
      await expectPolicyRefusal(
        resolveUiApproval(
          { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath },
          absentDeps,
        ),
      );
    }
    const replacement = await makeTempDir();
    await symlink(path.join(fixture.root, SPEC_REL_PATH), path.join(replacement, 'link.md'));
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: replacement, worktreeKey: fixture.worktreeKey, specPath: 'link.md' },
        absentDeps,
      ),
    );
  });

  it('fails closed when cwd is below the project root instead of using the worktree root', async () => {
    const fixture = await createApprovalFixture();
    const subdir = path.join(fixture.root, 'docs');
    // docs/ has no own governance config and is not the project root; do not silently
    // borrow the worktree-root authorization for arbitrary subdirectories.
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: subdir, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );
  });

  it('ignores git replace objects when resolving baseline commits', async () => {
    const fixture = await createApprovalFixture();
    await git(fixture.root, ['replace', fixture.baseSha, fixture.headSha]);
    const resolution = await resolveUiApproval(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      policyDeps(fixture.worktreeKey, 'refs/remotes/origin/main', fixture.baseSha),
    );
    expect(resolution.baseSha).toBe(fixture.baseSha);
    expect(resolution.candidates[0]?.specDigest).toBe(fixture.specSha);
  });

  it('rejects unsafe worktreeKey and unreadable spec path', async () => {
    const fixture = await createApprovalFixture();
    await expectPolicyRefusal(
      resolveUiApproval({ cwd: fixture.root, worktreeKey: 'bad-key', specPath: SPEC_REL_PATH }, absentDeps),
    );
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: 'docs/specs/missing.md' },
        absentDeps,
      ),
    );
    expect(sha256('')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a hardlinked policy or spec target by link count', async () => {
    const fixture = await createApprovalFixture();
    const specFile = path.join(fixture.root, SPEC_REL_PATH);
    const second = path.join(fixture.root, 'docs', 'specs', 'hardlink.md');
    const { link } = await import('node:fs/promises');
    await link(specFile, second);
    await expectPolicyRefusal(
      resolveUiApproval(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        absentDeps,
      ),
    );
    await writeFile(specFile, '# Changed\n', 'utf8');
  });
});
