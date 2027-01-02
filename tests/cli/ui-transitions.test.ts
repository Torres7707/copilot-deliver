import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram, runCli } from '../../src/cli/index.js';
import { parseCheckpointStatus } from '../../src/cli/shared.js';
import { resolveUiApproval } from '../../src/ui/approval.js';
import { UiProtocolError, type UiEnvelope } from '../../src/ui/protocol.js';
import { computeScopeKey, resolveWorktreeScope } from '../../src/ui/scope.js';
import { readStage1SliceRecord } from '../../src/ui/slices.js';
import {
  createUiRunState,
  loadUiRunState,
  saveUiRunState,
  type CreateUiRunStateInput,
  type UiRunState,
} from '../../src/ui/store.js';
import { runUiCommand } from '../../src/ui/transition.js';
import { locateUiRun, resolveUiScopeForCwd } from '../../src/ui/transition-run.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const STATE_DIR = '.copilot-deliver/state';

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

const SPEC_BODY = `# Order Export

## Summary

Export the currently filtered order list as CSV.

## Acceptance Criteria

- **AC-1**: Users can open the export dialog from the orders page.
- **AC-2** [logic] [sources: src/csv.ts]: CSV escaping handles commas, quotes, and newlines.

## Frozen Contract

- \`GET /api/orders\` returns \`{ items: Order[] }\`.

## Out of Scope

- Scheduled exports.
`;

const BASELINE_CSV = `export function toCsv(rows: string[]): string {
  return rows.join(",");
}
`;
const GREEN_CSV = `export function toCsv(rows: string[]): string {
  return rows.map((row) => (row.includes(",") ? String.fromCharCode(34) + row + String.fromCharCode(34) : row)).join(",");
}
`;
const RED_TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { toCsv } from '../src/csv.ts';

test('AC-2 escapes commas', () => {
  assert.equal(toCsv(['a,b']), '"a,b"');
});
`;

const CONFIG = {
  version: 1,
  mode: 'enforce',
  commands: { test: "node -e \"console.log('Tests  1 passed (1)')\"" },
  evidence: {
    outputDir: '.copilot-deliver/evidence',
    viewports: ['1440x900', '390x844'],
    requireAxe: false,
    playwrightReportPath: '.copilot-deliver/evidence/playwright-raw.json',
    unit: { runner: 'node', reportFormat: 'tap' },
  },
};

const STAGE0_CLEAR = {
  kind: 'stage0_clear',
  stage: 0,
  status: 'clear',
  summary: 'Contract clear',
  createdAt: '2027-01-01T00:00:00.000Z',
};

const readyPreflight = async () => ({
  ok: true,
  ready: true,
  staticReadiness: { blockers: [] },
  userMessage: 'ready',
});

function op(counter: number): string {
  return `op-t15-${String(counter).padStart(4, '0')}`;
}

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
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t15-fix-')));
  tempDirs.push(dir);
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  await writeRepoFile(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\n');
  await writeRepoFile(dir, 'package.json', JSON.stringify({ name: 't15-fix', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n');
  await writeRepoFile(dir, 'vitest.config.ts', 'export default {};\n');
  await writeRepoFile(dir, '.copilot-deliver.json', JSON.stringify(CONFIG, null, 2) + '\n');
  await writeRepoFile(dir, 'docs/specs/order-export.md', SPEC_BODY);
  await writeRepoFile(dir, 'src/csv.ts', BASELINE_CSV);
  const agent = '---\nname: deliver\ndescription: Deliver\n---\n\nAgent.\n';
  for (const rel of ['.github/agents/deliver.agent.md', '.github/agents/deliver-verifier.agent.md']) {
    await writeRepoFile(dir, rel, agent);
  }
  await writeRepoFile(dir, '.github/prompts/deliver.prompt.md', '# /deliver\n');
  await writeRepoFile(dir, '.github/skills/deliver/SKILL.md', '# /deliver\n');
  await writeRepoFile(
    dir,
    '.github/hooks/hooks.json',
    JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [{ command: 'copilot-deliver hook-pre-tool --cwd . --tool Edit --path', timeout: 5 }],
        stop: [{ command: 'copilot-deliver hook-stop --cwd .', timeout: 5 }],
      },
    }, null, 2) + '\n',
  );
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'baseline']);
  await git(dir, ['remote', 'add', 'origin', dir]);
  await git(dir, ['push', '-q', 'origin', 'main']);
  return dir;
}

async function expectUiError(promise: Promise<unknown>, reasonCode: string, exitCode: number): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    const protocolError = error as UiProtocolError;
    expect(protocolError.reasonCode, JSON.stringify(protocolError.details)).toBe(reasonCode);
    expect(protocolError.exitCode).toBe(exitCode);
    return protocolError;
  }
  throw new Error(`Expected UiProtocolError ${reasonCode}`);
}

function nextRun(dir: string) {
  return runUiCommand(
    'next',
    { cwd: dir, spec: 'docs/specs/order-export.md', preflight: readyPreflight },
    resolveUiApproval,
  );
}

function step(dir: string, runId: string, rev: number, action: string, opId: string, input: unknown = {}) {
  return runUiCommand(
    'step',
    { cwd: dir, run: runId, rev, action, op: opId, input: JSON.stringify(input) },
    resolveUiApproval,
  );
}

function loadRun(dir: string, scope: string, runId: string): Promise<UiRunState> {
  return loadUiRunState({ repoRoot: dir, stateDir: STATE_DIR, scope, runId }).then((state) => {
    if (!state) throw new Error(`missing run ${runId}`);
    return state;
  });
}

function seedRun(
  dir: string,
  scope: string,
  runId: string,
  overrides: Partial<CreateUiRunStateInput> = {},
): Promise<UiRunState> {
  return createUiRunState({
    repoRoot: dir,
    stateDir: STATE_DIR,
    scope,
    seed: {
      runId,
      slug: 'order-export',
      input: 'docs/specs/order-export.md',
      origin: 'legacy_explicit',
      specDigest: { path: 'docs/specs/order-export.md', sha256: 'a'.repeat(64) },
      specPath: 'docs/specs/order-export.md',
      ...overrides,
    },
  });
}

async function approvalFields(dir: string): Promise<{
  baseSha: string;
  policyDigest: string;
  specDigest: { path: string; sha256: string };
}> {
  const scope = await resolveWorktreeScope({ cwd: dir });
  const approval = await resolveUiApproval({
    cwd: dir,
    worktreeKey: scope.worktreeKey,
    specPath: 'docs/specs/order-export.md',
  });
  const sha = approval.candidates[0]?.specDigest ?? 'a'.repeat(64);
  return {
    baseSha: approval.baseSha,
    policyDigest: approval.policyDigest,
    specDigest: { path: 'docs/specs/order-export.md', sha256: sha },
  };
}

function sliceRecord(runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'stage1_slice',
    stage: 1,
    runId,
    round: 1,
    acIds: ['AC-1'],
    snapshot: {
      headSha: 'a'.repeat(40),
      statusHash: 'status',
      indexHash: 'index',
      productionTreeDigest: 'digest',
      testContentHashes: {},
    },
    bindings: [{ acId: 'AC-1', testFile: 'tests/ac.test.ts', green: true }],
    implemented: true,
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function replaceState(
  dir: string,
  scope: string,
  runId: string,
  existing: UiRunState,
  patch: Partial<UiRunState>,
): Promise<UiRunState> {
  return saveUiRunState({
    repoRoot: dir,
    stateDir: STATE_DIR,
    scope,
    runId,
    expectedRev: existing.rev,
    now: '2027-01-01T00:00:00.000Z',
    state: { ...existing, ...patch },
  });
}

async function driveToImplemented(dir: string): Promise<{ runId: string; rev: number; scope: string }> {
  const next = await nextRun(dir);
  const runId = next.runId as string;
  const scope = next.scope;
  let rev = next.rev;
  rev = (await step(dir, runId, rev, 'stage0_verdict', op(1), { status: 'clear' })).rev;
  rev = (await step(dir, runId, rev, 'prepare_tests', op(2), { acIds: ['AC-2'] })).rev;
  await writeRepoFile(dir, 'tests/csv.test.mjs', RED_TEST);
  rev = (await step(dir, runId, rev, 'record_red', op(3), {
    cases: [{ acId: 'AC-2', testFile: 'tests/csv.test.mjs', caseName: 'AC-2 escapes commas', expectedFailure: 'commas quoted' }],
  })).rev;
  await writeRepoFile(dir, 'src/csv.ts', GREEN_CSV);
  rev = (await step(dir, runId, rev, 'implement_slice', op(4), {})).rev;
  return { runId, rev, scope };
}

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe('T15 Batch F precheck fixes (B1-B4, N2, N5)', { timeout: 90_000 }, () => {
  it('B1 rejects run_gates from stage0/blocked and with missing, unimplemented or invalidated slice records', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const runId = next.runId as string;
    await expectUiError(step(dir, runId, next.rev, 'run_gates', op(1), {}), 'INVALID_TRANSITION', 2);
    const blocked = await step(dir, runId, next.rev, 'stage0_verdict', op(2), {
      status: 'contract_conflict',
      summary: 'Missing field',
    });
    expect(blocked.phase).toBe('blocked');
    await expectUiError(step(dir, runId, blocked.rev, 'run_gates', op(3), {}), 'INVALID_TRANSITION', 2);

    const scope = next.scope;
    const fields = await approvalFields(dir);
    await seedRun(dir, scope, 'run-no-slice', {
      ...fields,
      phase: 'stage2',
      status: 'running',
      stage: 'stage-2-implement',
      receiptRefs: [STAGE0_CLEAR],
    });
    await expectUiError(step(dir, 'run-no-slice', 1, 'run_gates', op(4), {}), 'PRECONDITION_FAILED', 2);

    await seedRun(dir, scope, 'run-unimplemented', {
      ...fields,
      phase: 'stage2',
      status: 'running',
      stage: 'stage-2-implement',
      receiptRefs: [STAGE0_CLEAR, sliceRecord('run-unimplemented', { implemented: false })],
    });
    await expectUiError(step(dir, 'run-unimplemented', 1, 'run_gates', op(5), {}), 'PRECONDITION_FAILED', 2);

    await seedRun(dir, scope, 'run-invalidated', {
      ...fields,
      phase: 'stage2',
      status: 'running',
      stage: 'stage-2-implement',
      receiptRefs: [
        STAGE0_CLEAR,
        sliceRecord('run-invalidated', { invalidated: { reason: 'RED_REPLAY_FAILED', at: '2027-01-01T00:00:00.000Z' } }),
      ],
    });
    await expectUiError(step(dir, 'run-invalidated', 1, 'run_gates', op(6), {}), 'PRECONDITION_FAILED', 2);

    const okDir = await makeRepo();
    const impl = await driveToImplemented(okDir);
    const gated = await step(okDir, impl.runId, impl.rev, 'run_gates', op(5), {});
    expect(gated.phase).toBe('pending_commit');
    expect(gated.nextAction).toBe('commit');
    expect(gated.facts.status).toBe('gates_passed');
  });

  it('B2 rejects prepare_tests before branch binding on blocked/stage0 and malformed payloads', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const runId = next.runId as string;
    await expectUiError(step(dir, runId, next.rev, 'prepare_tests', op(1), { acIds: ['AC-2'] }), 'INVALID_TRANSITION', 2);
    let state = await loadRun(dir, next.scope, runId);
    expect(state.branchBinding).toBeUndefined();
    expect(state.rev).toBe(next.rev);
    expect(await git(dir, ['symbolic-ref', '-q', 'HEAD'])).toContain('refs/heads/main');

    const blocked = await step(dir, runId, next.rev, 'stage0_verdict', op(2), {
      status: 'contract_conflict',
      summary: 'Conflict',
    });
    expect(blocked.phase).toBe('blocked');
    await expectUiError(step(dir, runId, blocked.rev, 'prepare_tests', op(3), { acIds: ['AC-2'] }), 'INVALID_TRANSITION', 2);
    state = await loadRun(dir, next.scope, runId);
    expect(state.phase).toBe('blocked');
    expect(state.rev).toBe(blocked.rev);
    expect(state.branchBinding).toBeUndefined();
    expect(await git(dir, ['symbolic-ref', '-q', 'HEAD'])).toContain('refs/heads/main');
    expect(await git(dir, ['branch', '--list', 'deliver/*'])).toBe('');

    const stage1Dir = await makeRepo();
    const stage1Next = await nextRun(stage1Dir);
    const clear = await step(stage1Dir, stage1Next.runId as string, stage1Next.rev, 'stage0_verdict', op(1), { status: 'clear' });
    await expectUiError(
      step(stage1Dir, stage1Next.runId as string, clear.rev, 'prepare_tests', op(2), { acIds: 'AC-2' }),
      'INVALID_INPUT',
      1,
    );
    const unchanged = await loadRun(stage1Dir, stage1Next.scope, stage1Next.runId as string);
    expect(unchanged.rev).toBe(clear.rev);
    expect(unchanged.branchBinding).toBeUndefined();
    expect(await git(stage1Dir, ['symbolic-ref', '-q', 'HEAD'])).toContain('refs/heads/main');
  });

  it('B3 clears slice completion so repair prepare_tests succeeds after implement_slice', async () => {
    const dirA = await makeRepo();
    const implA = await driveToImplemented(dirA);
    const beforeA = await loadRun(dirA, implA.scope, implA.runId);
    expect(readStage1SliceRecord(beforeA.receiptRefs)?.implemented).toBe(true);
    const repairA = await step(dirA, implA.runId, implA.rev, 'request_repair', op(5), { error: 'implement issue' });
    expect(repairA.phase).toBe('repair');
    expect(repairA.nextAction).toBe('implement_slice');
    await writeRepoFile(dirA, 'src/csv.ts', BASELINE_CSV);
    const preparedA = await step(dirA, implA.runId, repairA.rev, 'prepare_tests', op(6), { acIds: ['AC-2'] });
    expect(preparedA.phase).toBe('stage1');
    expect(preparedA.nextAction).toBe('record_red');
    expect(preparedA.facts.acIds).toEqual(['AC-2']);

    const dirB = await makeRepo();
    const implB = await driveToImplemented(dirB);
    const repairB = await step(dirB, implB.runId, implB.rev, 'request_repair', op(5), {
      error: 'tests need update',
      testChange: true,
    });
    expect(repairB.phase).toBe('repair');
    expect(repairB.nextAction).toBe('prepare_tests');
    const afterRepairB = await loadRun(dirB, implB.scope, implB.runId);
    const recordB = readStage1SliceRecord(afterRepairB.receiptRefs);
    expect(recordB?.implemented).toBe(false);
    expect(recordB?.bindings.every((binding) => binding.green === false)).toBe(true);
    await writeRepoFile(dirB, 'src/csv.ts', BASELINE_CSV);
    const preparedB = await step(dirB, implB.runId, repairB.rev, 'prepare_tests', op(6), { acIds: ['AC-2'] });
    expect(preparedB.phase).toBe('stage1');
    expect(preparedB.nextAction).toBe('record_red');
  });

  it('B3 guards implement_slice and retry against contract-test repair and invalidated slices', async () => {
    const dir = await makeRepo();
    const impl = await driveToImplemented(dir);
    const requested = await step(dir, impl.runId, impl.rev, 'request_repair', op(5), {
      error: 'tests need update',
      testChange: true,
    });
    expect(requested.phase).toBe('repair');
    expect(requested.nextAction).toBe('prepare_tests');

    await expectUiError(step(dir, impl.runId, requested.rev, 'implement_slice', op(6), {}), 'INVALID_TRANSITION', 2);
    await expectUiError(
      step(dir, impl.runId, requested.rev, 'retry', op(7), { testChange: false }),
      'INVALID_TRANSITION',
      2,
    );
    const current = await loadRun(dir, impl.scope, impl.runId);
    expect(current.phase).toBe('repair');
    expect(current.stage).toBe('stage-1-contract-tests');

    const invalidated = sliceRecord(impl.runId, {
      invalidated: { reason: 'RED_REPLAY_FAILED', at: '2027-01-01T00:00:00.000Z' },
    });
    const stage2Invalid = await replaceState(dir, impl.scope, impl.runId, current, {
      phase: 'stage2',
      stage: 'stage-2-implement',
      receiptRefs: [STAGE0_CLEAR, invalidated],
    });
    await expectUiError(
      step(dir, impl.runId, stage2Invalid.rev, 'implement_slice', op(8), {}),
      'PRECONDITION_FAILED',
      2,
    );

    const repairStage2 = await replaceState(dir, impl.scope, impl.runId, stage2Invalid, {
      phase: 'repair',
      stage: 'stage-2-implement',
    });
    await expectUiError(
      step(dir, impl.runId, repairStage2.rev, 'retry', op(9), { testChange: false }),
      'INVALID_TRANSITION',
      2,
    );
    const retried = await step(dir, impl.runId, repairStage2.rev, 'retry', op(10), { testChange: true });
    expect(retried.phase).toBe('stage1');
    expect(retried.nextAction).toBe('prepare_tests');
    const afterRetry = await loadRun(dir, impl.scope, impl.runId);
    const record = readStage1SliceRecord(afterRetry.receiptRefs);
    expect(record?.implemented).toBe(false);
    expect(record?.bindings.every((binding) => binding.green === false)).toBe(true);
    expect(record !== undefined && 'invalidated' in record).toBe(false);
  });

  it('B4 isolates projects sharing a worktree and enforces projectRoot forwarding', async () => {
    const dir = await makeRepo();
    const projectA = path.join(dir, 'apps/a');
    const projectB = path.join(dir, 'apps/b');
    await mkdir(path.join(projectA, 'docs/specs'), { recursive: true });
    await mkdir(path.join(projectB, 'docs/specs'), { recursive: true });
    const scopeA = await resolveUiScopeForCwd({ cwd: projectA, commandRunner: undefined });
    const scopeB = await resolveUiScopeForCwd({ cwd: projectB, commandRunner: undefined });
    const rootScope = await resolveWorktreeScope({ cwd: dir });
    expect(scopeA.worktreeKey).not.toBe(scopeB.worktreeKey);
    expect(scopeA.worktreeKey).not.toBe(rootScope.worktreeKey);
    expect(scopeA.worktreeKey).toBe(
      (await resolveWorktreeScope({ cwd: dir, projectRoot: 'apps/a' })).worktreeKey,
    );

    await seedRun(dir, scopeA.scope, 'run-shared', {
      specDigest: { path: 'apps/a/docs/specs/x.md', sha256: 'b'.repeat(64) },
      specPath: 'apps/a/docs/specs/x.md',
    });
    await expectUiError(
      locateUiRun(dir, STATE_DIR, 'run-shared', scopeB),
      'UNKNOWN_RUN',
      1,
    );
    await expectUiError(
      runUiCommand('report', { cwd: projectB, run: 'run-shared' }),
      'UNKNOWN_RUN',
      1,
    );
    await expectUiError(
      runUiCommand('step', { cwd: projectB, run: 'run-shared', rev: 1, action: 'recheck', op: op(1), input: '{}' }, resolveUiApproval),
      'UNKNOWN_RUN',
      1,
    );
    const fromA = await runUiCommand('report', { cwd: projectA, run: 'run-shared' });
    expect(fromA.scope).toBe(scopeA.scope);
    const viaProjectRoot = await runUiCommand('report', { cwd: dir, projectRoot: 'apps/a', run: 'run-shared' });
    expect(viaProjectRoot.scope).toBe(scopeA.scope);
    await expectUiError(
      runUiCommand('report', { cwd: dir, run: 'run-shared' }),
      'UNKNOWN_RUN',
      1,
    );
    const untouched = await loadRun(dir, scopeA.scope, 'run-shared');
    expect(untouched.rev).toBe(1);
  });

  it('B4 prefers the migrated active copy on the delivery branch over the stale main copy', async () => {
    const dir = await makeRepo();
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    await git(dir, ['checkout', '-q', '-b', 'deliver/order-export']);
    await git(dir, ['checkout', '-q', 'main']);
    const rootScope = await resolveWorktreeScope({ cwd: dir });
    const deliveryRef = 'refs/heads/deliver/order-export';
    const deliveryScope = computeScopeKey(rootScope.worktreeKey, deliveryRef, 1);
    await seedRun(dir, rootScope.scope, 'run-migrated', {
      phase: 'stale',
      status: 'failed',
      invalidation: ['branch migration sealed old scope'],
    });
    await seedRun(dir, deliveryScope, 'run-migrated', {
      phase: 'stage2',
      status: 'running',
      stage: 'stage-2-implement',
      branchBinding: {
        branchRef: deliveryRef,
        sourceRef: 'refs/heads/main',
        targetRef: deliveryRef,
        startHead: head,
        opId: 'op-bind',
        boundAt: '2027-01-01T00:00:00.000Z',
        consumed: true,
      },
    });
    const located = await locateUiRun(dir, STATE_DIR, 'run-migrated', rootScope);
    expect(located.run.phase).toBe('stage2');
    expect(located.scopeId).toBe(deliveryScope);
    expect(located.scope.branchRef).toBe(deliveryRef);
    expect(located.scope.scope).toBe(deliveryScope);
    const report = await runUiCommand('report', { cwd: dir, run: 'run-migrated' });
    expect(report.phase).toBe('stage2');
    expect(report.scope).toBe(deliveryScope);
    const sealed = await loadRun(dir, rootScope.scope, 'run-migrated');
    expect(sealed.phase).toBe('stale');
  });

  it('B4 locates generation > 1 and report without --run prefers the latest non-stale generation', async () => {
    const dir = await makeRepo();
    const rootScope = await resolveWorktreeScope({ cwd: dir });
    const gen1 = computeScopeKey(rootScope.worktreeKey, rootScope.branchRef, 1);
    const gen2 = computeScopeKey(rootScope.worktreeKey, rootScope.branchRef, 2);
    await seedRun(dir, gen1, 'run-gen1', { phase: 'stale', status: 'failed', invalidation: ['old'] });
    await seedRun(dir, gen2, 'run-gen2', { phase: 'stage0', status: 'running' });
    const current = await resolveUiScopeForCwd({ cwd: dir });
    const located = await locateUiRun(dir, STATE_DIR, 'run-gen2', current);
    expect(located.run.runId).toBe('run-gen2');
    expect(located.scope.generation).toBe(2);
    expect(located.scopeId).toBe(gen2);
    expect(located.scope.scope).toBe(gen2);
    const report = await runUiCommand('report', { cwd: dir });
    expect(report.runId).toBe('run-gen2');
    expect(report.phase).toBe('stage0');
    expect(report.scope).toBe(gen2);

    await seedRun(dir, gen2, 'run-gen2b', { phase: 'stage0', status: 'running' });
    const conflict = await expectUiError(runUiCommand('report', { cwd: dir }), 'ACTIVE_RUN', 0);
    expect(conflict.details?.runIds).toEqual(expect.arrayContaining(['run-gen2', 'run-gen2b']));
  });

  it('N2/N5 wires ui next --redeliver and keeps the parseCheckpointStatus colon', async () => {
    expect(() => parseCheckpointStatus('not-a-status')).toThrow(/Expected one of:/);
    const program = createProgram();
    const ui = program.commands.find((command) => command.name() === 'ui');
    const nextCommand = ui?.commands.find((command) => command.name() === 'next');
    expect(nextCommand?.options.some((option) => option.long === '--redeliver')).toBe(true);

    const dir = await makeRepo();
    const stale = await nextRun(dir);
    const staleState = await loadRun(dir, stale.scope, stale.runId as string);
    await replaceState(dir, stale.scope, stale.runId as string, staleState, {
      phase: 'stale',
      status: 'failed',
      invalidation: [...staleState.invalidation, 'stale for redeliver'],
      receiptRefs: [],
      autoSelectable: false,
    });
    const result = await captureCli([
      'node',
      'copilot-deliver',
      'ui',
      'next',
      '--cwd',
      dir,
      '--spec',
      'docs/specs/order-export.md',
      '--redeliver',
      '--json',
    ]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as UiEnvelope;
    expect(envelope.runId).not.toBe(stale.runId);
    expect(envelope.phase).toBe('stage0');
  });

  it('B4 redelivers into generation 3 across existing stale generations', async () => {
    const dir = await makeRepo();
    const rootScope = await resolveWorktreeScope({ cwd: dir });
    const first = await nextRun(dir);
    const markStale = async (runId: string, scope: string) => {
      const state = await loadRun(dir, scope, runId);
      await replaceState(dir, scope, runId, state, {
        phase: 'stale',
        status: 'failed',
        invalidation: [...state.invalidation, 'stale for redeliver'],
        receiptRefs: [],
        autoSelectable: false,
      });
    };
    await markStale(first.runId as string, first.scope);
    const second = await runUiCommand(
      'next',
      { cwd: dir, spec: 'docs/specs/order-export.md', preflight: readyPreflight, redeliver: true },
      resolveUiApproval,
    );
    expect(second.scope).toBe(computeScopeKey(rootScope.worktreeKey, rootScope.branchRef, 2));
    expect(second.runId).not.toBe(first.runId);
    await markStale(second.runId as string, second.scope);
    const third = await runUiCommand(
      'next',
      { cwd: dir, spec: 'docs/specs/order-export.md', preflight: readyPreflight, redeliver: true },
      resolveUiApproval,
    );
    expect(third.scope).toBe(computeScopeKey(rootScope.worktreeKey, rootScope.branchRef, 3));
    expect(third.runId).not.toBe(second.runId);
    const report = await runUiCommand('report', { cwd: dir });
    expect(report.runId).toBe(third.runId);
    expect(report.scope).toBe(third.scope);
  });
});
