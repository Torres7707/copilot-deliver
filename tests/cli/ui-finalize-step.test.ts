import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveUiApproval } from '../../src/ui/approval.js';
import type { StrictEvidenceManifest } from '../../src/ui/evidence-manifest.js';
import type { UiFinalizeDependencies } from '../../src/ui/finalize.js';
import type { UiGatesResult } from '../../src/ui/gates.js';
import { UiProtocolError, type UiEnvelope } from '../../src/ui/protocol.js';
import { resolveWorktreeScope, type WorktreeScope } from '../../src/ui/scope.js';
import {
  createUiRunState,
  loadUiRunState,
  type CreateUiRunStateInput,
  type UiRunState,
} from '../../src/ui/store.js';
import { runUiCommand } from '../../src/ui/transition.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const STATE_DIR = '.copilot-deliver/state';
const SPEC_PATH = 'docs/specs/order-export.md';

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

const CONFIG = {
  version: 1,
  mode: 'enforce',
  commands: { test: "node -e \"console.log('Tests  1 passed (1)')\"" },
  evidence: {
    outputDir: '.copilot-deliver/evidence',
    viewports: ['1440x900'],
    requireAxe: false,
    playwrightReportPath: '.copilot-deliver/evidence/playwright-raw.json',
    unit: { runner: 'node', reportFormat: 'tap' },
  },
};

const FIELDS = {
  baseSha: 'a'.repeat(40),
  policyDigest: 'b'.repeat(64),
  specDigest: { path: SPEC_PATH, sha256: 'c'.repeat(64) },
};

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return result.stdout;
}

async function writeRepoFile(root: string, rel: string, content: string): Promise<void> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

async function makeRepo(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t15-finalize-')));
  tempDirs.push(dir);
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  await writeRepoFile(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\n');
  await writeRepoFile(dir, 'package.json', JSON.stringify({ name: 't15-finalize', private: true }, null, 2) + '\n');
  await writeRepoFile(dir, '.copilot-deliver.json', JSON.stringify(CONFIG, null, 2) + '\n');
  await writeRepoFile(
    dir,
    SPEC_PATH,
    `# Order Export\n\n## Acceptance Criteria\n\n- **AC-1**: Users can open the export dialog.\n- **AC-2** [logic] [sources: src/csv.ts]: Escapes commas.\n\n## Out of Scope\n\n- Scheduled exports.\n`,
  );
  await writeRepoFile(dir, 'src/csv.ts', 'export function toCsv(rows: string[]): string { return rows.join(","); }\n');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'baseline']);
  await git(dir, ['remote', 'add', 'origin', dir]);
  await git(dir, ['push', '-q', 'origin', 'main']);
  return dir;
}

async function seedFinalizeRun(
  dir: string,
  runId: string,
  phase: UiRunState['phase'],
  extra: Partial<CreateUiRunStateInput> = {},
): Promise<{ run: UiRunState; rootScope: WorktreeScope }> {
  const rootScope = await resolveWorktreeScope({ cwd: dir });
  const approval = await resolveUiApproval({ cwd: dir, worktreeKey: rootScope.worktreeKey, specPath: SPEC_PATH });
  const specSha = approval.candidates[0]?.specDigest ?? FIELDS.specDigest.sha256;
  const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
  const tree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).trim();
  const fields = {
    baseSha: approval.baseSha,
    policyDigest: approval.policyDigest,
    specDigest: { path: SPEC_PATH, sha256: specSha },
  };
  const run = await createUiRunState({
    repoRoot: dir,
    stateDir: STATE_DIR,
    scope: rootScope.scope,
    seed: {
      runId,
      slug: 'order-export',
      input: SPEC_PATH,
      origin: 'legacy_explicit',
      specPath: SPEC_PATH,
      ...fields,
      phase,
      status: 'running',
      stage: 'stage-2-implement',
      startHead: head,
      expectedHead: head,
      tree,
      round: 1,
      now: '2027-01-01T00:00:00.000Z',
      ...extra,
    },
  });
  return { run, rootScope };
}

function okGates(): UiGatesResult {
  return {
    ok: true,
    reasonCode: 'OK',
    findings: [],
    scopes: {
      worktree: { scope: 'worktree', verify: { ok: true }, audit: { ok: true }, ok: true, findings: [] },
      committed: { scope: 'committed', verify: { ok: true }, audit: { ok: true }, ok: true, findings: [] },
    },
    specAudit: { ok: true, findings: [] },
  } as unknown as UiGatesResult;
}

function verifiedManifest(runId: string, commitSha: string, specSha256: string): StrictEvidenceManifest {
  return {
    schemaVersion: 2,
    specPath: SPEC_PATH,
    specSha256,
    runId,
    round: 1,
    commitSha,
    roundStartedAt: '2027-01-01T00:00:00.000Z',
    generatedAt: '2027-01-01T00:01:00.000Z',
    viewports: ['1440x900'],
    requireAxe: false,
    rawReport: { path: 'playwright-raw.json', sha256: 'b'.repeat(64), format: 'playwright', schemaVersion: 2 },
    binding: { owned: true, degraded: false, reasonCodes: [] },
    entries: [
      {
        id: 'AC-1',
        description: 'Users can open the export dialog.',
        evidenceMode: 'ui',
        status: 'verified',
        reasonCodes: [],
        notes: [],
        screenshots: [],
        viewports: ['1440x900'],
        axeViolations: 0,
        axeVerified: true,
      },
    ],
    summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
  } as unknown as StrictEvidenceManifest;
}

function loadRun(dir: string, scope: string, runId: string): Promise<UiRunState> {
  return loadUiRunState({ repoRoot: dir, stateDir: STATE_DIR, scope, runId }).then((state) => {
    if (!state) throw new Error(`missing run ${runId}`);
    return state;
  });
}

async function expectUiError(promise: Promise<unknown>, reasonCode: string, exitCode: number): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    expect((error as UiProtocolError).reasonCode).toBe(reasonCode);
    expect((error as UiProtocolError).exitCode).toBe(exitCode);
    return;
  }
  throw new Error(`Expected UiProtocolError ${reasonCode}`);
}

async function finalizeStep(
  dir: string,
  run: UiRunState,
  opId: string,
  finalizeDependencies: UiFinalizeDependencies,
): Promise<UiEnvelope> {
  return runUiCommand(
    'step',
    { cwd: dir, run: run.runId, rev: run.rev, action: 'finalize', op: opId, input: '{}', finalizeDependencies },
    resolveUiApproval,
  );
}

describe('T15 step finalize with finalized Batch E finalizeUiRun', { timeout: 60_000 }, () => {
  it('seals pending_verifier through the finalized finalizeUiRun and forwards roundStartedAt', async () => {
    const dir = await makeRepo();
    const { run, rootScope } = await seedFinalizeRun(dir, 'run-finalize-ok', 'stage3');
    const seen: Array<{ roundStartedAt: string; reportPath: string; cwd: string }> = [];
    const specSha = typeof run.specDigest === 'object' ? run.specDigest.sha256 : '';
    const finalizeDependencies: UiFinalizeDependencies = {
      runGates: async () => okGates(),
      archiveEvidence: async (input) => {
        seen.push({
          roundStartedAt: input.roundStartedAt,
          reportPath: input.reportPath,
          cwd: input.cwd ?? '',
        });
        return {
          ok: true,
          degraded: false,
          reasonCodes: [],
          manifestPath: path.join(dir, '.copilot-deliver/evidence/manifest.json'),
          manifest: verifiedManifest(run.runId, run.expectedHead ?? '', specSha),
          rawReportSha256: 'b'.repeat(64),
          roundDir: path.join(dir, '.copilot-deliver/evidence'),
        };
      },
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
    const envelope = await finalizeStep(dir, run, 'op-finalize-ok', finalizeDependencies);
    expect(envelope.phase).toBe('pending_verifier');
    expect(envelope.nextAction).toBe('prepare_handoff');
    expect(envelope.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.roundStartedAt).toBe(run.createdAt);
    expect(seen[0]?.reportPath).toBe(path.join(dir, '.copilot-deliver/evidence/playwright-raw.json'));
    expect(seen[0]?.cwd).toBe(dir);
    const state = await loadRun(dir, rootScope.scope, run.runId);
    expect(state.phase).toBe('pending_verifier');
    expect(state.rev).toBe(run.rev + 1);
  });

  it('rejects an evidence report older than roundStartedAt and returns to repair', async () => {
    const dir = await makeRepo();
    const { run, rootScope } = await seedFinalizeRun(dir, 'run-finalize-stale', 'stage3');
    let seenRoundStartedAt = '';
    const finalizeDependencies: UiFinalizeDependencies = {
      runGates: async () => okGates(),
      archiveEvidence: async (input) => {
        seenRoundStartedAt = input.roundStartedAt;
        throw new Error(
          'Strict evidence requires a fresh report with startedAt >= roundStartedAt and generatedAt >= startedAt',
        );
      },
    };
    const envelope = await finalizeStep(dir, run, 'op-finalize-stale', finalizeDependencies);
    expect(seenRoundStartedAt).toBe(run.createdAt);
    expect(envelope.phase).toBe('repair');
    expect(envelope.nextAction).toBe('implement_slice');
    expect(envelope.result).toEqual({ kind: 'in_progress', success: false });
    const state = await loadRun(dir, rootScope.scope, run.runId);
    expect(state.phase).toBe('repair');
  });

  it('records drift as stale before replaying a sealed pending_verifier packet', async () => {
    const dir = await makeRepo();
    const { run, rootScope } = await seedFinalizeRun(dir, 'run-finalize-drift', 'pending_verifier', {
      receiptRefs: [
        {
          kind: 'ui_packet',
          path: '.copilot-deliver/evidence/ui-v1/s-0000000000000001/run-finalize-drift/round-1/packet.json',
          sha256: 'd'.repeat(64),
          round: 1,
        },
      ],
    });
    await expectUiError(
      finalizeStep(dir, run, 'op-finalize-drift', {
        detectDrift: async () => ({ fresh: false, reasons: ['commit drift: HEAD moved'] }),
      }),
      'STALE',
      2,
    );
    const state = await loadRun(dir, rootScope.scope, run.runId);
    expect(state.phase).toBe('stale');
    expect(state.rev).toBe(run.rev + 1);
    expect(JSON.stringify(state.invalidation)).toContain('commit drift');
  });
});
