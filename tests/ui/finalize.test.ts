import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import {
  cleanupTempDirs,
  createApprovalFixture,
  SPEC_REL_PATH,
  type ApprovalFixture,
} from './approval-helpers.js';
import { finalizeUiRun, type UiFinalizeDependencies } from '../../src/ui/finalize.js';
import type { StrictEvidenceManifest } from '../../src/ui/evidence-manifest.js';
import { createUiRunState, loadUiRunState, saveUiRunState } from '../../src/ui/store.js';

const SCOPE = 's-0123456789abcdef';
const RUN_ID = 'run-01J-t13-finalize';
const STATE_DIR = '.copilot-deliver/state';
const EVIDENCE_DIR = '.copilot-deliver/evidence';
const testConfig = {
  mode: 'enforce',
  commands: { test: "node -e \"console.log('Tests  1 passed (1)')\"" },
};

afterEach(async () => {
  await cleanupTempDirs();
});

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const execFile = promisify(execFileCallback);

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFile('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return result.stdout;
}

function roundDir(root: string, round: number): string {
  return path.join(root, EVIDENCE_DIR, 'ui-v1', SCOPE, RUN_ID, `round-${round}`);
}

function fakeManifest(options: {
  screenshotPath: string;
  screenshotSha256: string;
  status?: 'verified' | 'unverified';
}): StrictEvidenceManifest {
  return {
    schemaVersion: 2,
    specPath: SPEC_REL_PATH,
    specSha256: 'a'.repeat(64),
    runId: RUN_ID,
    round: 1,
    commitSha: 'c'.repeat(40),
    roundStartedAt: '2027-01-01T00:00:00.000Z',
    generatedAt: '2027-01-01T00:01:00.000Z',
    viewports: ['1440x900'],
    requireAxe: true,
    rawReport: {
      path: 'playwright-raw.json',
      sha256: 'b'.repeat(64),
      format: 'playwright',
      schemaVersion: 2,
    },
    binding: { owned: true, degraded: false, reasonCodes: [] },
    entries: [
      {
        id: 'AC-1',
        description: 'Summary bar shows the visible row count.',
        evidenceMode: 'ui',
        status: options.status ?? 'verified',
        reasonCodes: [],
        notes: [],
        screenshots: [
          {
            path: options.screenshotPath,
            sha256: options.screenshotSha256,
            viewport: '1440x900',
            state: 'ready',
            testId: 'summary shows rows',
          },
        ],
        viewports: ['1440x900'],
        axeViolations: 0,
        axeVerified: true,
      },
    ],
    summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
  } as unknown as StrictEvidenceManifest;
}

interface FinalizeFixture {
  fixture: ApprovalFixture;
  treeSha: string;
}

async function createFinalizeFixture(options?: { phase?: 'stage3' | 'stage2' }): Promise<FinalizeFixture> {
  const fixture = await createApprovalFixture({ config: testConfig });
  const treeSha = (await git(fixture.root, ['rev-parse', 'HEAD^{tree}'])).trim();
  await createUiRunState({
    repoRoot: fixture.root,
    stateDir: STATE_DIR,
    scope: SCOPE,
    seed: {
      runId: RUN_ID,
      slug: 'order-export',
      input: SPEC_REL_PATH,
      origin: 'legacy_explicit',
      specDigest: { path: SPEC_REL_PATH, sha256: fixture.specSha, action: 'adopt' },
      specPath: SPEC_REL_PATH,
      phase: options?.phase ?? 'stage3',
      baseSha: fixture.baseSha,
      startHead: fixture.headSha,
      expectedHead: fixture.headSha,
      tree: treeSha,
      branch: 'deliver/order-export',
      now: '2027-01-01T00:00:00.000Z',
    },
  });
  return { fixture, treeSha };
}

async function finalizeRoundOneWithAttachment(): Promise<{
  fixture: ApprovalFixture;
  digest: string;
  deps: UiFinalizeDependencies;
  request: {
    repoRoot: string;
    runId: string;
    scope: string;
    stateDir: string;
    commitSha: string;
    round: number;
    reportPath: string;
  };
}> {
  const { fixture } = await createFinalizeFixture();
  const content = 'screenshot-bytes';
  const digest = sha256(content);
  const attachmentsDir = path.join(roundDir(fixture.root, 1), 'attachments');
  await mkdir(attachmentsDir, { recursive: true });
  await writeFile(path.join(attachmentsDir, 'shot.png'), content, 'utf8');
  const deps = baseDependencies(
    fakeManifest({ screenshotPath: 'attachments/shot.png', screenshotSha256: digest }),
  );
  const request = {
    repoRoot: fixture.root,
    runId: RUN_ID,
    scope: SCOPE,
    stateDir: STATE_DIR,
    commitSha: fixture.headSha,
    round: 1,
    reportPath: 'playwright-report.json',
  };
  const outcome = await finalizeUiRun(request, deps);
  expect(outcome.phase).toBe('pending_verifier');
  return { fixture, digest, deps, request };
}

function invalidationText(run: { invalidation: ReadonlyArray<unknown> } | null): string {
  if (run === null) {
    return '';
  }
  return run.invalidation
    .map((entry) => {
      if (typeof entry === 'string') {
        return entry;
      }
      if (
        typeof entry === 'object' &&
        entry !== null &&
        'reason' in entry &&
        typeof entry.reason === 'string'
      ) {
        return entry.reason;
      }
      return '';
    })
    .join('; ');
}

function baseDependencies(
  manifest: StrictEvidenceManifest,
): UiFinalizeDependencies {
  return {
    gatesDependencies: { policyReader: async () => null },
    archiveEvidence: async () => ({
      ok: true,
      degraded: false,
      reasonCodes: [],
      manifestPath: path.join(roundDir('/tmp', 1), 'evidence.json'),
      manifest,
      rawReportSha256: 'b'.repeat(64),
      roundDir: roundDir('/tmp', 1),
    }),
    verifyEvidence: async (input) => ({
      ok: true,
      degraded: false,
      reasonCodes: [],
      mismatches: [],
      manifestPath: input.manifestPath,
      commitMatches: true,
      specMatches: true,
      rawReportMatches: true,
    }),
  };
}

describe('T13 finalize and sealed packet', { timeout: 60_000 }, () => {
  it('seals the packet, keeps the digest outside it and persists pending_verifier', async () => {
    const { fixture } = await createFinalizeFixture();
    const content = 'screenshot-bytes';
    const digest = sha256(content);
    const attachmentsDir = path.join(roundDir(fixture.root, 1), 'attachments');
    await mkdir(attachmentsDir, { recursive: true });
    await writeFile(path.join(attachmentsDir, 'shot.png'), content, 'utf8');

    const outcome = await finalizeUiRun(
      {
        repoRoot: fixture.root,
        runId: RUN_ID,
        scope: SCOPE,
        stateDir: STATE_DIR,
        commitSha: fixture.headSha,
        round: 1,
        reportPath: 'playwright-report.json',
      },
      baseDependencies(fakeManifest({ screenshotPath: 'attachments/shot.png', screenshotSha256: digest })),
    );

    expect(outcome.phase).toBe('pending_verifier');
    expect(outcome.resultKind).toBe('pending_verifier');
    expect(outcome.exitCode).toBe(0);
    expect(outcome.envelope.result.success).toBe(false);
    expect(outcome.envelope.nextAction).toBe('prepare_handoff');

    // The packet is sealed at the canonical path; the digest is external.
    const packetPath = path.join(roundDir(fixture.root, 1), 'packet.json');
    const packetBytes = await readFile(packetPath, 'utf8');
    expect(outcome.packet?.sha256).toBe(sha256(packetBytes));
    expect(packetBytes).not.toContain(outcome.packet?.sha256 ?? '');
    expect(JSON.parse(packetBytes).sha256).toBeUndefined();

    // The sealed handoff target carries exactly the fields T14 consumes.
    expect(outcome.target).toEqual({
      runId: RUN_ID,
      scope: SCOPE,
      round: 1,
      commitSha: fixture.headSha,
      packet: { path: outcome.packet?.relativePath, sha256: outcome.packet?.sha256 },
    });

    // The digest is written outside the packet, in the report and the run metadata.
    const report = await readFile(path.join(roundDir(fixture.root, 1), 'report.md'), 'utf8');
    expect(report).toContain(outcome.packet?.sha256 ?? '');
    const state = await loadUiRunState({
      repoRoot: fixture.root,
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
    expect(
      state?.receiptRefs.some(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { kind?: string }).kind === 'ui_packet' &&
          (entry as { sha256?: string }).sha256 === outcome.packet?.sha256,
      ),
    ).toBe(true);
  });

  it('marks the affected AC unverified when an attachment is missing', async () => {
    const { fixture } = await createFinalizeFixture();
    const outcome = await finalizeUiRun(
      {
        repoRoot: fixture.root,
        runId: RUN_ID,
        scope: SCOPE,
        stateDir: STATE_DIR,
        commitSha: fixture.headSha,
        round: 1,
        reportPath: 'playwright-report.json',
      },
      baseDependencies(
        fakeManifest({ screenshotPath: 'attachments/missing.png', screenshotSha256: 'd'.repeat(64) }),
      ),
    );

    expect(outcome.phase).toBe('repair');
    expect(outcome.resultKind).toBe('in_progress');
    expect(outcome.packet).toBeUndefined();
    expect(outcome.findings.some((finding) => finding.rule === 'attachment-missing')).toBe(true);
    await expect(
      readFile(path.join(roundDir(fixture.root, 1), 'packet.json'), 'utf8'),
    ).rejects.toThrow();
  });

  it('records drift as stale and refuses', async () => {
    const { fixture } = await createFinalizeFixture();
    await writeFile(
      path.join(fixture.root, SPEC_REL_PATH),
      '# Changed after the commit\n',
      'utf8',
    );

    await expect(
      finalizeUiRun(
        {
          repoRoot: fixture.root,
          runId: RUN_ID,
          scope: SCOPE,
          stateDir: STATE_DIR,
          commitSha: fixture.headSha,
          round: 1,
        },
        baseDependencies(
          fakeManifest({ screenshotPath: 'attachments/shot.png', screenshotSha256: 'e'.repeat(64) }),
        ),
      ),
    ).rejects.toMatchObject({ reasonCode: 'STALE', exitCode: 2 });

    const state = await loadUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('stale');
    expect(state?.review?.overall).toBe('blocked');
  });

  it('returns to repair when the frozen gates fail', async () => {
    const { fixture } = await createFinalizeFixture();
    const deps = baseDependencies(
      fakeManifest({ screenshotPath: 'attachments/shot.png', screenshotSha256: 'f'.repeat(64) }),
    );
    const outcome = await finalizeUiRun(
      {
        repoRoot: fixture.root,
        runId: RUN_ID,
        scope: SCOPE,
        stateDir: STATE_DIR,
        commitSha: fixture.headSha,
        round: 1,
        reportPath: 'playwright-report.json',
      },
      {
        ...deps,
        runGates: async () => ({
          ok: false,
          reasonCode: 'GATES_FAILED',
          baseSha: fixture.baseSha,
          worktreeKey: fixture.worktreeKey,
          frozen: {} as never,
          approval: { policyDigest: 'none', candidates: [] },
          scopes: {} as never,
          specAudit: { ok: false, findings: [] } as never,
          config: {} as never,
          findings: [{ rule: 'verify-test', message: 'the frozen verify failed' }],
        }),
      },
    );

    expect(outcome.phase).toBe('repair');
    expect(outcome.packet).toBeUndefined();
    const state = await loadUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('repair');
  });

  it('replays the sealed packet without sealing it twice', async () => {
    const { fixture } = await createFinalizeFixture();
    const content = 'screenshot-bytes';
    const digest = sha256(content);
    const attachmentsDir = path.join(roundDir(fixture.root, 1), 'attachments');
    await mkdir(attachmentsDir, { recursive: true });
    await writeFile(path.join(attachmentsDir, 'shot.png'), content, 'utf8');

    const deps = baseDependencies(
      fakeManifest({ screenshotPath: 'attachments/shot.png', screenshotSha256: digest }),
    );
    const request = {
      repoRoot: fixture.root,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.headSha,
      round: 1,
      reportPath: 'playwright-report.json',
    };
    const first = await finalizeUiRun(request, deps);
    const packetBytes = await readFile(path.join(roundDir(fixture.root, 1), 'packet.json'), 'utf8');
    const second = await finalizeUiRun(request, deps);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.packet?.sha256).toBe(first.packet?.sha256);
    expect(await readFile(path.join(roundDir(fixture.root, 1), 'packet.json'), 'utf8')).toBe(
      packetBytes,
    );
  });

  it('persists stale instead of replaying when the spec drifts after sealing', async () => {
    const { fixture, deps, request } = await finalizeRoundOneWithAttachment();
    await writeFile(
      path.join(fixture.root, SPEC_REL_PATH),
      '# Changed after sealing\n',
      'utf8',
    );

    await expect(finalizeUiRun(request, deps)).rejects.toMatchObject({
      reasonCode: 'STALE',
      exitCode: 2,
    });

    const state = await loadUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('stale');
  });

  it('persists stale instead of replaying when the delivery HEAD advances after sealing', async () => {
    const { fixture, deps, request } = await finalizeRoundOneWithAttachment();
    await git(fixture.root, ['commit', '--allow-empty', '-q', '-m', 'advance after seal']);

    await expect(finalizeUiRun(request, deps)).rejects.toMatchObject({
      reasonCode: 'STALE',
      exitCode: 2,
    });

    const state = await loadUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('stale');
    expect(invalidationText(state)).toContain('commit drift');
  });

  it('persists stale instead of replaying when a sealed attachment is corrupted', async () => {
    const { fixture, deps, request } = await finalizeRoundOneWithAttachment();
    await writeFile(
      path.join(roundDir(fixture.root, 1), 'attachments', 'shot.png'),
      'tampered-bytes',
      'utf8',
    );

    await expect(finalizeUiRun(request, deps)).rejects.toMatchObject({
      reasonCode: 'STALE',
      exitCode: 2,
    });

    const state = await loadUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('stale');
    expect(invalidationText(state)).toContain('attachment drift');
  });

  it('persists stale instead of replaying when a sealed attachment is removed', async () => {
    const { fixture, deps, request } = await finalizeRoundOneWithAttachment();
    await rm(path.join(roundDir(fixture.root, 1), 'attachments', 'shot.png'), { force: true });

    await expect(finalizeUiRun(request, deps)).rejects.toMatchObject({
      reasonCode: 'STALE',
      exitCode: 2,
    });

    const state = await loadUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    expect(state?.phase).toBe('stale');
    expect(invalidationText(state)).toContain('attachment drift');
  });

  it('replays the packet of the requested round when receiptRefs carry several rounds', async () => {
    const { fixture, digest, deps, request } = await finalizeRoundOneWithAttachment();
    const secondAttachments = path.join(roundDir(fixture.root, 2), 'attachments');
    await mkdir(secondAttachments, { recursive: true });
    await writeFile(path.join(secondAttachments, 'shot.png'), 'screenshot-bytes', 'utf8');

    const first = await finalizeUiRun(request, deps);
    const sealedRun = await loadUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
    });
    if (sealedRun === null) {
      throw new Error('round 1 run state was not persisted');
    }
    await saveUiRunState({
      repoRoot: fixture.root,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: RUN_ID,
      state: { ...sealedRun, phase: 'stage3' },
      expectedRev: sealedRun.rev,
      now: '2027-01-01T00:01:00.000Z',
    });

    const second = await finalizeUiRun({ ...request, round: 2 }, deps);
    expect(second.phase).toBe('pending_verifier');
    expect(second.packet?.sha256).not.toBe(first.packet?.sha256);
    expect(second.packet?.document.round).toBe(2);

    const replay = await finalizeUiRun({ ...request, round: 2 }, deps);
    expect(replay.replayed).toBe(true);
    expect(replay.target?.round).toBe(2);
    expect(replay.packet?.sha256).toBe(second.packet?.sha256);
    expect(replay.packet?.sha256).not.toBe(first.packet?.sha256);
    expect(replay.packet?.document.attachments[0]?.sha256).toBe(digest);
  });

  it('re-verifies a sealed manifest with the real T08 integrity check', async () => {
    const { fixture } = await createFinalizeFixture();
    const manifestPath = path.join(roundDir(fixture.root, 1), 'evidence.json');
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(
      manifestPath,
      JSON.stringify(fakeManifest({ screenshotPath: 'attachments/shot.png', screenshotSha256: '1'.repeat(64) })),
      'utf8',
    );

    const outcome = await finalizeUiRun({
      repoRoot: fixture.root,
      runId: RUN_ID,
      scope: SCOPE,
      stateDir: STATE_DIR,
      commitSha: fixture.headSha,
      round: 1,
      manifestPath,
    });

    // The real T08 integrity check cannot confirm this manifest, so no packet is sealed.
    expect(outcome.phase).toBe('repair');
    expect(outcome.packet).toBeUndefined();
    expect(
      outcome.findings.some((finding) => finding.rule === 'evidence-integrity'),
    ).toBe(true);
  });

  it('refuses to finalize outside the finalize phases', async () => {
    const { fixture } = await createFinalizeFixture({ phase: 'stage2' });
    await expect(
      finalizeUiRun({
        repoRoot: fixture.root,
        runId: RUN_ID,
        scope: SCOPE,
        stateDir: STATE_DIR,
        commitSha: fixture.headSha,
        round: 1,
      }),
    ).rejects.toMatchObject({ reasonCode: 'INVALID_TRANSITION', exitCode: 2 });
  });
});
