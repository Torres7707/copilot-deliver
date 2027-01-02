import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveUiApproval } from '../../src/ui/approval.js';
import { reanchorUiRun, runUiNext } from '../../src/ui/next.js';
import { computeScopeKey } from '../../src/ui/scope.js';
import { loadUiRunState } from '../../src/ui/store.js';
import type { UiApprovalResolver } from '../../src/ui/resolve-types.js';
import {
  STATE_DIR,
  cleanupTempDirs,
  expectUiError,
  git,
  makeUiRepo,
  readyPreflight,
  writeSpec,
} from './resolve-helpers.js';

afterEach(cleanupTempDirs);

describe('T06 multi-project projectRoot forwarding', () => {
  it('uses the real apps/a config, registry and spec for create, resume, invalidation and redeliver', async () => {
    const repo = await makeUiRepo();
    await mkdir(path.join(repo.root, 'apps', 'a'), { recursive: true });
    const appA = await realpath(path.join(repo.root, 'apps', 'a'));
    const specPath = 'docs/specs/a.md';
    const specBody = '# App A\n\n## AC-1\nA.\n';
    const specSha = await writeSpec(repo.root, `apps/a/${specPath}`, specBody);
    await mkdir(path.join(appA, '.github', 'copilot-deliver'), { recursive: true });
    await writeFile(
      path.join(appA, '.copilot-deliver.json'),
      `${JSON.stringify(
        {
          version: 1,
          mode: 'enforce',
          evidence: { outputDir: '.copilot-deliver/evidence-app-a' },
          runner: { maxRepairRounds: 2 },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    await writeFile(
      path.join(appA, '.github', 'copilot-deliver', 'trusted-specs.json'),
      `${JSON.stringify(
        {
          version: 1,
          specs: [{ path: specPath, sha256: specSha }],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    await git(repo.root, ['add', '-A']);
    await git(repo.root, ['commit', '-q', '-m', 'app a governance']);
    const head = await git(repo.root, ['rev-parse', 'HEAD']);

    const seen: Array<{ cwd: string; worktreeKey: string }> = [];
    const resolveApproval: UiApprovalResolver = async (input) => {
      seen.push({ cwd: input.cwd, worktreeKey: input.worktreeKey });
      return resolveUiApproval(input, {
        policyReader: async (worktreeKey) => ({
          path: '/private/etc/copilot-deliver/trust.json',
          digest: 'a'.repeat(64),
          policy: {
            version: 1,
            worktrees: {
              [worktreeKey]: { baseRef: 'refs/heads/main', reviewedCommit: head },
            },
          },
        }),
      });
    };

    const created = await runUiNext({
      cwd: repo.root,
      projectRoot: 'apps/a',
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval,
    });
    expect(created.facts.specPath).toBe(specPath);
    expect(created.facts.specSha256).toBe(specSha);
    expect(created.facts.approvalRef).toBe(`trusted:${specPath}@${specSha}`);
    expect(created.facts.origin).toBe('ui_trusted');
    const worktreeKey = seen[0]?.worktreeKey ?? '';
    expect(worktreeKey).toMatch(/^w-[0-9a-f]{16}$/);
    expect(created.scope).toBe(computeScopeKey(worktreeKey, 'refs/heads/main', 1));
    const createdRun = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: created.scope,
      runId: created.runId ?? '',
    });
    expect(createdRun?.maxRepairRounds).toBe(2);

    const resumed = await runUiNext({
      cwd: repo.root,
      projectRoot: 'apps/a',
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      resolveApproval,
    });
    expect(resumed.runId).toBe(created.runId);
    expect(resumed.phase).toBe('stage0');

    const explicit = await runUiNext({
      cwd: repo.root,
      projectRoot: 'apps/a',
      stateDir: STATE_DIR,
      runId: created.runId ?? undefined,
      preflight: readyPreflight,
      resolveApproval,
    });
    expect(explicit.runId).toBe(created.runId);
    expect(explicit.scope).toBe(created.scope);

    await writeFile(
      path.join(appA, '.copilot-deliver.json'),
      `${JSON.stringify({ version: 1, mode: 'observe' }, null, 2)}\n`,
      'utf8',
    );
    await expectUiError(
      runUiNext({
        cwd: repo.root,
        projectRoot: 'apps/a',
        stateDir: STATE_DIR,
        preflight: readyPreflight,
        resolveApproval,
      }),
      'POLICY_REFUSED',
      2,
      (err) => {
        expect(JSON.stringify(err.details?.invalidation)).toContain(
          'worktree/HEAD config mismatch',
        );
      },
    );

    const redelivered = await reanchorUiRun({
      cwd: repo.root,
      projectRoot: 'apps/a',
      stateDir: STATE_DIR,
      preflight: readyPreflight,
      redeliver: true,
      resolveApproval,
    });
    expect(redelivered.runId).not.toBe(created.runId);
    expect(redelivered.scope).toBe(computeScopeKey(worktreeKey, 'refs/heads/main', 2));
    expect(seen.length).toBeGreaterThanOrEqual(7);
    expect(seen.every((entry) => entry.cwd === appA)).toBe(true);
    expect(seen.every((entry) => entry.worktreeKey === worktreeKey)).toBe(true);
  });
});
