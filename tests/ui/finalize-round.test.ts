import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { CommandOptions } from '../../src/core/exec.js';
import { finalizeUiRun } from '../../src/ui/finalize.js';
import { listUiDirtyPaths, runUiProductionRound } from '../../src/ui/finalize-round.js';
import { assertNoHandoffParamsInPacket, buildSealedHandoffTarget } from '../../src/ui/handoff.js';
import { loadUiRunState } from '../../src/ui/store.js';
import { cleanupTempDirs, realRunner } from '../evidence/evidence-test-helpers.js';
import {
  createProject,
  createRun,
  EVIDENCE_DIR,
  roundDir,
  SPEC_PATH,
  RUN_ID,
  SCOPE,
  sha256,
  STATE_DIR,
  staleManifest,
  staleReport,
  writeFileAt,
} from './finalize-round-helpers.js';

const WORKTREE_KEY = 'w-cf5df045f23884b9';

afterEach(async () => {
  await cleanupTempDirs();
});

describe('T13 production evidence round', { timeout: 120_000 }, () => {
  it('runs the trusted command on the clean H, archives this round and seals the packet', async () => {
    const fixture = await createProject();
    await createRun(fixture);

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.resultKind).toBe('pending_verifier');
    expect(outcome.envelope.result.success).toBe(false);
    expect(outcome.envelope.nextAction).toBe('prepare_handoff');

    // The report was produced by the trusted command and is bound to this round.
    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.runId).toBe(RUN_ID);
    expect(report.round).toBe(1);
    expect(report.commitSha).toBe(fixture.commitSha);
    expect(report.specSha256).toBe(fixture.specSha256);

    // The strict manifest of this round seals the real H.
    const manifest = JSON.parse(
      await readFile(path.join(roundDir(fixture.dir, 1), 'evidence.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest.commitSha).toBe(fixture.commitSha);
    expect(manifest.round).toBe(1);

    // The packet is sealed with an external digest and carries no handoff parameters.
    const packetPath = path.join(roundDir(fixture.dir, 1), 'packet.json');
    const packetText = await readFile(packetPath, 'utf8');
    expect(outcome.packet?.sha256).toBe(sha256(packetText));
    expect(packetText).not.toContain(outcome.packet?.sha256 ?? '');
    expect(() => assertNoHandoffParamsInPacket(packetText)).not.toThrow();
    const reportText = await readFile(path.join(roundDir(fixture.dir, 1), 'report.md'), 'utf8');
    expect(reportText).toContain(outcome.packet?.sha256 ?? '');

    // T12 keeps the persisted review at unknown/missing while P2 is BLOCKED.
    const state = await loadUiRunState({
      repoRoot: fixture.dir,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('pending_verifier');
    expect(state?.review).toEqual({
      deterministic: 'pass',
      reviewOpinion: 'missing',
      modelIdentity: 'unknown',
      context: 'unknown',
      readOnly: 'unknown',
      receipt: 'missing',
      overall: 'pending',
    });

    // T14 accepts the sealed target without any handoff parameter inside the packet.
    const target = outcome.target;
    expect(target).toBeDefined();
    const sealed = buildSealedHandoffTarget({
      ...(target as { runId: string; scope: string; round: number; commitSha: string; packet: { path: string; sha256: string } }),
      worktreeKey: 'w-0123456789abcdef',
      implementerModels: ['other-model'],
    });
    expect(sealed.packet.sha256).toBe(outcome.packet?.sha256);
  });

  it('never reuses an expired manifest or an old report', async () => {
    const fixture = await createProject();
    await createRun(fixture);
    await writeFileAt(
      fixture.dir,
      'reports/playwright-report.json',
      staleReport(RUN_ID, fixture.specSha256),
    );
    await writeFileAt(
      fixture.dir,
      path.join(EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, 'round-1', 'evidence.json'),
      staleManifest('b'.repeat(40), fixture.specSha256),
    );

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('pending_verifier');

    // The expired manifest was archived by the isolation and replaced by this round's one.
    const manifest = JSON.parse(
      await readFile(path.join(roundDir(fixture.dir, 1), 'evidence.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest.commitSha).toBe(fixture.commitSha);
    const archiveRoot = path.join(fixture.dir, EVIDENCE_DIR, 'archive');
    const archived = await readdir(archiveRoot);
    expect(archived.length).toBeGreaterThan(0);
    const archivedManifest = JSON.parse(
      await readFile(
        path.join(archiveRoot, archived[0] as string, 'round', 'evidence.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(archivedManifest.commitSha).toBe('b'.repeat(40));

    // The old report was replaced by the report of this round.
    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.commitSha).toBe(fixture.commitSha);
    expect(report.round).toBe(1);
  });

  it('refuses a report that the trusted command did not refresh', async () => {
    const fixture = await createProject({ reportCommand: 'node -e "process.exit(0)"' });
    await createRun(fixture);
    await writeFileAt(
      fixture.dir,
      'reports/playwright-report.json',
      staleReport(RUN_ID, fixture.specSha256),
    );

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('repair');
    expect(outcome.packet).toBeUndefined();
    expect(
      outcome.findings.some((finding) => finding.rule === 'evidence-report-stale'),
    ).toBe(true);
    await expect(
      readFile(path.join(roundDir(fixture.dir, 1), 'packet.json'), 'utf8'),
    ).rejects.toThrow();
  });

  it('produces its own report when the old one was deleted', async () => {
    const fixture = await createProject();
    await createRun(fixture);
    await rm(path.join(fixture.dir, 'reports', 'playwright-report.json'), { force: true });

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('pending_verifier');
    const report = JSON.parse(
      await readFile(path.join(fixture.dir, 'reports', 'playwright-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report.commitSha).toBe(fixture.commitSha);
  });

  it('fails closed when git status fails and stops before gates or evidence', async () => {
    const fixture = await createProject();
    const shellCalls: string[] = [];
    const failingRunner = {
      async run(cmd: string, args: string[], opts?: CommandOptions) {
        if (cmd === 'git' && args[0] === 'status') {
          return {
            command: cmd,
            args,
            stdout: '',
            stderr: 'fatal: injected status failure',
            exitCode: 128,
            durationMs: 1,
          };
        }
        return realRunner.run(cmd, args, opts);
      },
      async runShell(command: string, opts?: CommandOptions) {
        shellCalls.push(command);
        return realRunner.runShell(command, opts);
      },
    };

    await expect(listUiDirtyPaths(fixture.dir, failingRunner)).rejects.toMatchObject({
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
    });

    let gatesCalled = false;
    await expect(
      runUiProductionRound(
        {
          cwd: fixture.dir,
          worktreeKey: WORKTREE_KEY,
          runId: RUN_ID,
          scope: SCOPE,
          round: 1,
          finalCommit: fixture.commitSha,
          baseSha: fixture.baseSha,
          specPath: SPEC_PATH,
        },
        {
          commandRunner: failingRunner,
          runGates: async () => {
            gatesCalled = true;
            throw new Error('gates must not run after a failed status probe');
          },
        },
      ),
    ).rejects.toMatchObject({ reasonCode: 'PRECONDITION_FAILED', exitCode: 2 });
    expect(gatesCalled).toBe(false);
    expect(shellCalls).toEqual([]);
  });

  it('refuses a report that carries an expired commit SHA', async () => {
    const fixture = await createProject({
      reportCommand:
        "node -e \"require('fs').copyFileSync('reports/expired-report.json','reports/playwright-report.json')\"",
    });
    await createRun(fixture);
    // A fresh file that still carries the SHA of an expired commit.
    await writeFileAt(
      fixture.dir,
      'reports/expired-report.json',
      JSON.stringify({
        version: 1,
        schemaVersion: 2,
        startedAt: new Date().toISOString(),
        generatedAt: new Date().toISOString(),
        runId: RUN_ID,
        round: 1,
        commitSha: 'b'.repeat(40),
        specPath: 'docs/specs/order-export.md',
        specSha256: fixture.specSha256,
        tests: [],
      }),
    );

    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });

    expect(outcome.phase).toBe('repair');
    expect(outcome.packet).toBeUndefined();
    expect(
      outcome.findings.some(
        (finding) =>
          finding.rule === 'evidence-archive-failed' ||
          finding.rule === 'evidence-integrity' ||
          finding.rule === 'ac-unverified',
      ),
    ).toBe(true);
    await expect(
      readFile(path.join(roundDir(fixture.dir, 1), 'packet.json'), 'utf8'),
    ).rejects.toThrow();
  });

});
