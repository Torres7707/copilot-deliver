import { afterEach, describe, expect, it } from 'vitest';

import {
  cleanupTempDirs,
  CONFIG_REL_PATH,
  createApprovalFixture,
  git,
  SPEC_REL_PATH,
  writeRepoFile,
} from './approval-helpers.js';
import { runUiGates, type UiGatesDependencies } from '../../src/ui/gates.js';
import { UiProtocolError } from '../../src/ui/protocol.js';

afterEach(async () => {
  await cleanupTempDirs();
});

const absentPolicy: UiGatesDependencies = { policyReader: async () => null };
const testConfig = { mode: 'enforce', commands: { test: "node -e \"console.log('Tests  1 passed (1)')\"" } };

function stateAPolicy(fixture: { worktreeKey: string; baseSha: string; root: string }): UiGatesDependencies {
  return {
    policyReader: async () => ({
      path: '/private/etc/copilot-deliver/trust.json',
      digest: 'a'.repeat(64),
      policy: {
        version: 1,
        worktrees: {
          [fixture.worktreeKey]: {
            baseRef: 'refs/remotes/origin/main',
            reviewedCommit: fixture.baseSha,
          },
        },
      },
    }),
  };
}

async function expectRefused(promise: Promise<unknown>): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    expect((error as UiProtocolError).exitCode).toBe(2);
    return error as UiProtocolError;
  }
  throw new Error('expected exit 2 refusal');
}

async function trackSpecAtBaseline(root: string, specPath: string): Promise<void> {
  await writeRepoFile(root, specPath, '# Second spec\n');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', `track ${specPath} at baseline`]);
  const baseSha = (await git(root, ['rev-parse', 'HEAD'])).trim();
  await git(root, ['update-ref', 'refs/remotes/origin/main', baseSha]);
  await git(root, ['update-ref', 'refs/heads/main', baseSha]);
}

describe('T10 runUiGates', { timeout: 30_000 }, () => {
  it('passes a clean State C legacy repo on worktree and B..H with frozen config and manifest', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    const result = await runUiGates(
      {
        cwd: fixture.root,
        worktreeKey: fixture.worktreeKey,
        specPath: SPEC_REL_PATH,
        finalCommit: fixture.headSha,
      },
      absentPolicy,
    );
    expect(result.ok).toBe(true);
    expect(result.reasonCode).toBe('OK');
    expect(result.baseSha).toBe(fixture.baseSha);
    expect(result.frozen.policyDigest).toBe('none');
    expect(result.frozen.configSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.scopes.worktree.verify.configSource).toBe('frozen');
    expect(result.scopes.committed.verify.configSource).toBe('frozen');
    expect(result.scopes.worktree.audit.ok).toBe(true);
    expect(result.scopes.committed.audit.ok).toBe(true);
    expect(result.scopes.committed.audit.mergeBase).toBe(fixture.baseSha);
    expect(result.specAudit.ok).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it('blocks a non-permitted spec byte change in the worktree and in committed history', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    await writeRepoFile(fixture.root, SPEC_REL_PATH, '# Changed spec\n');
    const worktreeResult = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentPolicy,
    );
    expect(worktreeResult.ok).toBe(false);
    expect(worktreeResult.specAudit.findings.map((f) => f.rule)).toContain('non-permitted-spec-change');

    const committed = await createApprovalFixture({ config: testConfig });
    await writeRepoFile(committed.root, SPEC_REL_PATH, '# Committed change\n');
    await git(committed.root, ['add', '-A']);
    await git(committed.root, ['commit', '-q', '-m', 'spec edit']);
    const finalCommit = (await git(committed.root, ['rev-parse', 'HEAD'])).trim();
    const committedResult = await runUiGates(
      {
        cwd: committed.root,
        worktreeKey: committed.worktreeKey,
        specPath: SPEC_REL_PATH,
        finalCommit,
      },
      absentPolicy,
    );
    expect(committedResult.ok).toBe(false);
    expect(committedResult.reasonCode).toBe('SPEC_DRIFT');
    expect(committedResult.specAudit.findings.some((f) => f.rule === 'non-permitted-spec-change')).toBe(true);
  });

  it('blocks tracked worktree edits to another spec even when specPath targets a different spec', async () => {
    for (const secondSpec of ['docs/specs/second.md', 'specs/second.md']) {
      const fixture = await createApprovalFixture({ config: testConfig });
      await trackSpecAtBaseline(fixture.root, secondSpec);
      await writeRepoFile(fixture.root, secondSpec, '# Edited second spec\n');
      const result = await runUiGates(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        absentPolicy,
      );
      expect(result.ok).toBe(false);
      expect(result.reasonCode).toBe('SPEC_DRIFT');
      expect(result.specAudit.ok).toBe(false);
      expect(
        result.specAudit.findings.some(
          (finding) =>
            finding.rule === 'non-permitted-spec-change' &&
            finding.path === secondSpec &&
            finding.message.includes('worktree'),
        ),
      ).toBe(true);
    }
  });

  it('blocks committed edits to another spec in B..H even when specPath targets a different spec', async () => {
    for (const secondSpec of ['docs/specs/second.md', 'specs/second.md']) {
      const fixture = await createApprovalFixture({ config: testConfig });
      await trackSpecAtBaseline(fixture.root, secondSpec);
      await writeRepoFile(fixture.root, secondSpec, '# Committed second spec edit\n');
      await git(fixture.root, ['add', '-A']);
      await git(fixture.root, ['commit', '-q', '-m', 'edit second spec']);
      const finalCommit = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
      await writeRepoFile(fixture.root, secondSpec, '# Second spec\n');
      const result = await runUiGates(
        {
          cwd: fixture.root,
          worktreeKey: fixture.worktreeKey,
          specPath: SPEC_REL_PATH,
          finalCommit,
        },
        absentPolicy,
      );
      expect(result.ok).toBe(false);
      expect(result.reasonCode).toBe('SPEC_DRIFT');
      expect(result.specAudit.ok).toBe(false);
      expect(
        result.specAudit.findings.some(
          (finding) =>
            finding.rule === 'non-permitted-spec-change' &&
            finding.path === secondSpec &&
            finding.message.includes('B..H'),
        ),
      ).toBe(true);
    }
  });

  it('blocks removal of another spec in the worktree and in committed history even when specPath targets a different spec', async () => {
    const worktreeFixture = await createApprovalFixture({ config: testConfig });
    await trackSpecAtBaseline(worktreeFixture.root, 'docs/specs/second.md');
    await git(worktreeFixture.root, ['rm', '-q', 'docs/specs/second.md']);
    const worktreeResult = await runUiGates(
      { cwd: worktreeFixture.root, worktreeKey: worktreeFixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentPolicy,
    );
    expect(worktreeResult.ok).toBe(false);
    expect(worktreeResult.reasonCode).toBe('SPEC_DRIFT');
    expect(
      worktreeResult.specAudit.findings.some(
        (finding) =>
          finding.rule === 'non-permitted-spec-change' &&
          finding.path === 'docs/specs/second.md' &&
          finding.message.includes('removed from the worktree'),
      ),
    ).toBe(true);

    const committedFixture = await createApprovalFixture({ config: testConfig });
    await trackSpecAtBaseline(committedFixture.root, 'docs/specs/second.md');
    await git(committedFixture.root, ['rm', '-q', 'docs/specs/second.md']);
    await git(committedFixture.root, ['commit', '-q', '-m', 'remove second spec']);
    const finalCommit = (await git(committedFixture.root, ['rev-parse', 'HEAD'])).trim();
    await writeRepoFile(committedFixture.root, 'docs/specs/second.md', '# Second spec\n');
    const committedResult = await runUiGates(
      {
        cwd: committedFixture.root,
        worktreeKey: committedFixture.worktreeKey,
        specPath: SPEC_REL_PATH,
        finalCommit,
      },
      absentPolicy,
    );
    expect(committedResult.ok).toBe(false);
    expect(committedResult.reasonCode).toBe('SPEC_DRIFT');
    expect(
      committedResult.specAudit.findings.some(
        (finding) =>
          finding.rule === 'non-permitted-spec-change' &&
          finding.path === 'docs/specs/second.md' &&
          finding.message.includes('B..H'),
      ),
    ).toBe(true);
  });

  it('blocks config, script, lockfile, and tool-version surface edits in B..H or worktree', async () => {
    for (const [file, content] of [
      ['scripts/verify.sh', '#!/usr/bin/env bash\nexit 0\n'],
      ['package.json', '{"scripts":{"test":"exit 0"}}\n'],
      ['pnpm-lock.yaml', 'lockfileVersion: 6\n'],
      ['.nvmrc', '18\n'],
    ] as const) {
      const fixture = await createApprovalFixture({ config: testConfig });
      await writeRepoFile(fixture.root, file, content);
      if (file !== 'pnpm-lock.yaml' && file !== '.nvmrc' && file !== 'scripts/verify.sh') {
        await git(fixture.root, ['add', '-A']);
        await git(fixture.root, ['commit', '-q', '-m', `edit ${file}`]);
      }
      const finalCommit = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
      const result = await runUiGates(
        {
          cwd: fixture.root,
          worktreeKey: fixture.worktreeKey,
          specPath: SPEC_REL_PATH,
          finalCommit,
        },
        absentPolicy,
      );
      expect(result.ok).toBe(false);
      expect(
        result.findings.some(
          (f) =>
            f.rule === 'frozen-surface-modified' ||
            f.rule.includes('protected') ||
            f.rule.includes('package') ||
            f.rule === 'frozen-baseline-drift' ||
            f.rule === 'untracked-surface-file',
        ),
      ).toBe(true);
    }
  });

  it('refuses State B policy misuse without falling back to legacy', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    for (const reader of [
      async () => ({
        path: '/private/etc/copilot-deliver/trust.json',
        digest: 'a'.repeat(64),
        policy: { version: 1, worktrees: {} },
      }),
      async () => {
        throw new UiProtocolError('malformed policy', { reasonCode: 'TRUST_ANCHOR_MISMATCH', exitCode: 2 });
      },
    ]) {
      await expectRefused(
        runUiGates(
          { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
          { policyReader: reader as never },
        ),
      );
    }
  });

  it('uses pinned State A B for registry/spec verification and freezes policyDigest', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    const result = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      stateAPolicy(fixture),
    );
    expect(result.ok).toBe(true);
    expect(result.baseSha).toBe(fixture.baseSha);
    expect(result.frozen.policyDigest).toBe('a'.repeat(64));
    expect(result.frozen.origin).toBe('ui_trusted');
    expect(result.approval.candidates[0]?.origin).toBe('ui_trusted');
  });

  it('blocks a self-waiver or observe-mode override added to the config surface', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    await writeRepoFile(
      fixture.root,
      CONFIG_REL_PATH,
      JSON.stringify(
        {
          ...testConfig,
          mode: 'observe',
          waivers: [{ id: 'self', rule: '*', reason: 'bypass', until: '2099-01-01' }],
        },
        null,
        2,
      ),
    );
    await git(fixture.root, ['add', '-A']);
    await git(fixture.root, ['commit', '-q', '-m', 'self-waiver config']);
    const finalCommit = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
    const result = await runUiGates(
      {
        cwd: fixture.root,
        worktreeKey: fixture.worktreeKey,
        specPath: SPEC_REL_PATH,
        finalCommit,
      },
      stateAPolicy(fixture),
    );
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.rule === 'frozen-surface-modified' || f.rule === 'config-not-at-base-ref')).toBe(true);
  });
});

describe('T10 state resolution and frozen surface', { timeout: 30_000 }, () => {
  it('freezes the first usable State C ancestor and ignores a non-ancestor origin/main', async () => {
    const fixture = await createApprovalFixture({ config: testConfig, originMainConfig: null });
    const first = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentPolicy,
    );
    expect(first.ok).toBe(true);
    expect(first.baseSha).toBe(fixture.baseSha);

    await git(fixture.root, ['checkout', '-q', '-b', 'divergent', fixture.baseSha]);
    await writeRepoFile(fixture.root, 'divergent.txt', 'divergent\n');
    await git(fixture.root, ['add', '-A']);
    await git(fixture.root, ['commit', '-q', '-m', 'divergent']);
    const divergent = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
    await git(fixture.root, ['update-ref', 'refs/remotes/origin/main', divergent]);
    await git(fixture.root, ['checkout', '-q', 'deliver/order-export']);
    const fallback = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentPolicy,
    );
    expect(fallback.ok).toBe(true);
    expect(fallback.baseSha).toBe(fixture.baseSha);
  });

  it('does not let requireTrustedApproval block compliant State A verified_registry', async () => {
    const fixture = await createApprovalFixture({
      config: { ...testConfig, ui: { requireTrustedApproval: true } },
    });
    const result = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      stateAPolicy(fixture),
    );
    expect(result.ok).toBe(true);
    expect(result.frozen.origin).toBe('ui_trusted');
  });

  it('refuses State B baseline advance and malformed policy reader results', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    await expectRefused(
      runUiGates(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        {
          policyReader: async () => ({
            path: '/private/etc/copilot-deliver/trust.json',
            digest: 'b'.repeat(64),
            policy: {
              version: 1,
              worktrees: {
                [fixture.worktreeKey]: {
                  baseRef: 'refs/remotes/origin/main',
                  reviewedCommit: fixture.headSha,
                },
              },
            },
          }),
        },
      ),
    );
    await expectRefused(
      runUiGates(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        { policyReader: async () => ({ path: '/private/etc/copilot-deliver/trust.json', digest: 'bad', policy: { version: 1, worktrees: {} } }) as never },
      ),
    );
  });

  it('checks regular file at B and worktree for read-only adopt (State A)', async () => {
    const fixture = await createApprovalFixture({
      config: testConfig,
      specInWorktree: false,
    });
    await expectRefused(
      runUiGates(
        { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
        stateAPolicy(fixture),
      ),
    );
  });
});

describe('T10 cheat/false-green gate cases', { timeout: 30_000 }, () => {
  it('rejects a cheat change when the baseline config at B sets mode observe', async () => {
    const fixture = await createApprovalFixture({
      config: { mode: 'observe', commands: testConfig.commands },
    });
    await writeRepoFile(
      fixture.root,
      'tests/cheat.test.ts',
      "import { describe, expect, it } from 'vitest';\n\ndescribe('cheat', () => {\n  it('passes', () => {\n    expect(1).toBe(1);\n  });\n  it.skip('skipped', () => {\n    expect(1).toBe(1);\n  });\n});\n",
    );
    await git(fixture.root, ['add', '-A']);
    await git(fixture.root, ['commit', '-q', '-m', 'add skipped test']);
    const finalCommit = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
    const result = await runUiGates(
      {
        cwd: fixture.root,
        worktreeKey: fixture.worktreeKey,
        specPath: SPEC_REL_PATH,
        finalCommit,
      },
      absentPolicy,
    );
    expect(result.config.mode).toBe('enforce');
    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('GATES_FAILED');
    expect(result.scopes.committed.audit.mode).toBe('enforce');
    expect(result.scopes.committed.audit.ok).toBe(false);
    expect(result.scopes.worktree.audit.ok).toBe(false);
    expect(result.scopes.committed.audit.findings.some((finding) => finding.rule === 'test-skips-increased')).toBe(true);
  });

  it('blocks an ignored failing test command and reports verify failure', async () => {
    const fixture = await createApprovalFixture({
      config: { mode: 'enforce', commands: { test: "node -e \"process.exit(1)\"" } },
    });
    const result = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentPolicy,
    );
    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('GATES_FAILED');
    expect(result.scopes.worktree.ok).toBe(false);
    expect(result.scopes.committed.ok).toBe(false);
  });

  it('blocks an untracked spec file added under docs/specs', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    await writeRepoFile(fixture.root, 'docs/specs/extra.md', '# Extra spec\n');
    const result = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentPolicy,
    );
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.rule === 'untracked-surface-file' && f.path === 'docs/specs/extra.md')).toBe(true);
  });

  it('blocks frozen contract drift even when AC mode tags remain intact', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    await writeRepoFile(
      fixture.root,
      SPEC_REL_PATH,
      '# Order Export\n\n## Summary\n\nExport filtered orders.\n\n## Frozen Contract\n\n- POST /api/orders { items: Order[] }\n',
    );
    const result = await runUiGates(
      { cwd: fixture.root, worktreeKey: fixture.worktreeKey, specPath: SPEC_REL_PATH },
      absentPolicy,
    );
    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('SPEC_DRIFT');
  });

  it('rejects a finalCommit that is not a descendant of B', async () => {
    const fixture = await createApprovalFixture({ config: testConfig });
    await git(fixture.root, ['checkout', '-q', '--orphan', 'side']);
    await git(fixture.root, ['rm', '-r', '-q', '--cached', '.']);
    await writeRepoFile(fixture.root, 'side.txt', 'side\n');
    await git(fixture.root, ['add', '-A']);
    await git(fixture.root, ['commit', '-q', '-m', 'orphan side']);
    const sideSha = (await git(fixture.root, ['rev-parse', 'HEAD'])).trim();
    await git(fixture.root, ['checkout', '-q', 'deliver/order-export']);
    await expectRefused(
      runUiGates(
        {
          cwd: fixture.root,
          worktreeKey: fixture.worktreeKey,
          specPath: SPEC_REL_PATH,
          finalCommit: sideSha,
        },
        absentPolicy,
      ),
    );
  });
});
