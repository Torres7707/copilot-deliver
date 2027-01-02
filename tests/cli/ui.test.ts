import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveUiApproval } from '../../src/ui/approval.js';
import {
  cleanupDraftInput,
  prepareDraftInput,
  runUiCommand,
  type RunUiCommandOptions,
} from '../../src/ui/transition.js';
import { type UiEnvelope, UiProtocolError, uiExitCodeForEnvelope } from '../../src/ui/protocol.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import {
  acquireWorktreeLock,
  createUiRunState,
  loadUiRunState,
  releaseWorktreeLock,
  saveUiRunState,
} from '../../src/ui/store.js';
import { beginUiOp } from '../../src/ui/store.js';
import { assertReportEnvelopeReadOnly } from '../../src/ui/review-report.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const OLD_HOME = process.env.HOME;

afterEach(async () => {
  if (OLD_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = OLD_HOME;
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

async function makeRepo(options: { withAssets?: boolean; config?: Record<string, unknown> } = {}): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t15-')));
  tempDirs.push(dir);
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  await writeRepoFile(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\n');
  await writeRepoFile(dir, 'package.json', JSON.stringify({ name: 't15-fixture', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n');
  await writeRepoFile(dir, 'vitest.config.ts', 'export default {};\n');
  await writeRepoFile(dir, '.copilot-deliver.json', JSON.stringify(options.config ?? CONFIG, null, 2) + '\n');
  await writeRepoFile(dir, 'docs/specs/order-export.md', SPEC_BODY);
  await writeRepoFile(dir, 'src/csv.ts', BASELINE_CSV);
  if (options.withAssets !== false) {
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
  }
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'baseline']);
  await git(dir, ['remote', 'add', 'origin', dir]);
  await git(dir, ['push', '-q', 'origin', 'main']);
  return dir;
}

async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
  exitCode: number,
): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    const protocolError = error as UiProtocolError;
    expect(protocolError.reasonCode).toBe(reasonCode);
    expect(protocolError.exitCode).toBe(exitCode);
    return protocolError;
  }
  throw new Error(`Expected UiProtocolError ${reasonCode}`);
}

async function nextRun(dir: string, overrides: Partial<RunUiCommandOptions> = {}) {
  return runUiCommand(
    'next',
    { cwd: dir, spec: 'docs/specs/order-export.md', preflight: readyPreflight, ...overrides },
    resolveUiApproval,
  );
}

const readyPreflight = async () => ({
  ok: true,
  ready: true,
  staticReadiness: { blockers: [] },
  userMessage: 'ready',
});

function op(counter: number): string {
  return `op-t15-${String(counter).padStart(4, '0')}`;
}

describe('T15 ui CLI transition wiring (real temp git)', { timeout: 90_000 }, () => {
  it('draft --prepare-input creates an ignored 0600 file, draft create freezes stdin and cleans up', async () => {
    const dir = await makeRepo();
    const prepared = await runUiCommand('draft', { cwd: dir, prepareInput: true }, resolveUiApproval);
    expect(prepared).toMatchObject({ protocolVersion: 'ui-v1' });
    const preparation = prepared as { path: string; artifacts: { inputPath: string } };
    expect(preparation.path).toMatch(/^\.copilot-deliver\/ui-input\/ui-input-[a-z0-9-]+\.md$/);
    expect(preparation.artifacts.inputPath).toBe(preparation.path);
    const absolute = path.join(dir, ...preparation.path.split('/'));
    await expect(access(absolute)).resolves.toBeUndefined();

    const envelope = await runUiCommand(
      'draft',
      {
        cwd: dir,
        target: 'docs/specs/new-spec.md',
        action: 'create',
        input: SPEC_BODY,
        preparedPath: preparation.path,
      },
      resolveUiApproval,
    );
    expect(envelope.phase).toBe('awaiting_approval');
    expect(envelope.nextAction).toBeNull();
    expect(envelope.trust).toEqual({
      approvalSource: 'none',
      provenance: 'unverified_draft',
      writeMode: 'draft_only',
      independentPassEnabled: false,
    });
    expect((envelope.artifacts as { fullText: string }).fullText).toContain('AC-2');
    await expect(access(path.join(dir, 'docs/specs/new-spec.md'))).rejects.toBeDefined();
    await expect(access(absolute)).rejects.toBeDefined();

    const ctx = {
      worktreeRoot: dir,
      stateDir: '.copilot-deliver/state',
      scope: envelope.scope,
    };
    const second = await prepareDraftInput(ctx);
    expect(await cleanupDraftInput(ctx, second.path)).toEqual({ path: second.path, removed: true });

    const adopt = await runUiCommand(
      'draft',
      { cwd: dir, target: 'docs/specs/order-export.md', action: 'adopt' },
      resolveUiApproval,
    );
    if (!('facts' in adopt)) throw new Error('expected UiEnvelope from draft adopt');
    const facts = adopt.facts;
    expect(facts && typeof facts === 'object' && 'action' in facts ? facts.action : undefined).toBe('adopt');
    expect(facts && typeof facts === 'object' && 'targetPath' in facts ? facts.targetPath : undefined).toBe('docs/specs/order-export.md');
  });

  it('next resolves State C legacy explicitly, resumes the same run, and rejects missing candidates', async () => {
    const dir = await makeRepo();
    const first = await nextRun(dir);
    expect(first.phase).toBe('stage0');
    expect(first.nextAction).toBe('stage0_verdict');
    expect(first.result).toEqual({ kind: 'legacy_unverified', success: false });
    expect(first.trust).toEqual({
      approvalSource: 'none',
      provenance: 'legacy_unverified',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    expect(first.facts.specPath).toBe('docs/specs/order-export.md');
    const second = await nextRun(dir);
    expect(second.runId).toBe(first.runId);
    expect(second.nextAction).toBe('stage0_verdict');
    await expectUiError(
      nextRun(dir, { spec: 'docs/specs/missing.md' }),
      'SPEC_NOT_REGISTERED',
      2,
    );
  });

  it('step enforces forbidden fields/actions, rev CAS, op idempotency and out-of-order refusal', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const runId = next.runId as string;
    for (const payload of [
      { verdict: 'clear' },
      { approved: true },
      { success: true },
      { model: 'Vendor/B' },
      { commitSha: 'a'.repeat(40) },
      { path: 'docs/specs/order-export.md' },
      { shell: 'rm -rf' },
      { waive: true },
      { config: {} },
      { head: 'HEAD' },
      { autoApprove: true },
    ]) {
      await expectUiError(
        runUiCommand(
          'step',
          { cwd: dir, run: runId, rev: next.rev, action: 'stage0_verdict', op: op(90), input: JSON.stringify(payload) },
          resolveUiApproval,
        ),
        'POLICY_FORBIDDEN_FIELD',
        2,
      );
    }
    for (const action of ['run_stage0', 'await_verifier', 'approve']) {
      await expectUiError(
        runUiCommand('step', { cwd: dir, run: runId, rev: next.rev, action, op: op(91) }, resolveUiApproval),
        'POLICY_FORBIDDEN_ACTION',
        2,
      );
    }
    await expectUiError(
      runUiCommand(
        'step',
        { cwd: dir, run: runId, rev: next.rev, action: 'answer_clarification', op: op(92), input: JSON.stringify({ answer: 'x' }) },
        resolveUiApproval,
      ),
      'INVALID_TRANSITION',
      2,
    );
    await expectUiError(
      runUiCommand(
        'step',
        { cwd: dir, run: runId, rev: 99, action: 'stage0_verdict', op: op(93), input: JSON.stringify({ status: 'clear' }) },
        resolveUiApproval,
      ),
      'STALE_REV',
      2,
    );

    const cleared = await runUiCommand(
      'step',
      {
        cwd: dir,
        run: runId,
        rev: next.rev,
        action: 'stage0_verdict',
        op: op(1),
        input: JSON.stringify({ status: 'clear', summary: 'Contract readable' }),
      },
      resolveUiApproval,
    );
    expect(cleared.phase).toBe('stage1');
    expect(cleared.nextAction).toBe('prepare_tests');
    expect(cleared.facts).toMatchObject({ status: 'clear', stage: 1 });
    expect(cleared.rev).toBe(next.rev + 1);
    expect(uiExitCodeForEnvelope(cleared)).toBe(0);

    const replay = await runUiCommand(
      'step',
      {
        cwd: dir,
        run: runId,
        rev: next.rev,
        action: 'stage0_verdict',
        op: op(1),
        input: JSON.stringify({ status: 'clear', summary: 'Contract readable' }),
      },
      resolveUiApproval,
    );
    expect(replay.reasonCode).toBe('IDEMPOTENT_REPLAY');
    expect(replay.rev).toBe(cleared.rev);
    await expectUiError(
      runUiCommand(
        'step',
        {
          cwd: dir,
          run: runId,
          rev: cleared.rev,
          action: 'stage0_verdict',
          op: op(1),
          input: JSON.stringify({ status: 'needs_clarification', summary: 'different' }),
        },
        resolveUiApproval,
      ),
      'OP_INPUT_MISMATCH',
      2,
    );
  });

  it('contract_conflict writes BLOCKED.md with exit 3 and clarification drift returns to awaiting approval', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const runId = next.runId as string;
    const blocked = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev: next.rev, action: 'stage0_verdict', op: op(1), input: JSON.stringify({ status: 'contract_conflict', summary: 'Missing field' }) },
      resolveUiApproval,
    );
    expect(blocked.phase).toBe('blocked');
    expect(blocked.result).toEqual({ kind: 'blocked', success: false });
    expect(blocked.nextAction).toBeNull();
    expect(uiExitCodeForEnvelope(blocked)).toBe(3);
    await expect(readFile(path.join(dir, 'BLOCKED.md'), 'utf8')).resolves.toContain('Missing field');

    const dir2 = await makeRepo();
    const next2 = await nextRun(dir2);
    const runId2 = next2.runId as string;
    const clarification = await runUiCommand(
      'step',
      {
        cwd: dir2,
        run: runId2,
        rev: next2.rev,
        action: 'stage0_verdict',
        op: op(2),
        input: JSON.stringify({
          status: 'needs_clarification',
          summary: 'Need details',
          questions: [{ id: 'q-1', question: 'Which format?', options: [{ label: 'CSV', value: 'csv' }] }],
        }),
      },
      resolveUiApproval,
    );
    expect(clarification.phase).toBe('awaiting_clarification');
    expect(clarification.nextAction).toBe('answer_clarification');
    const answered = await runUiCommand(
      'step',
      { cwd: dir2, run: runId2, rev: clarification.rev, action: 'answer_clarification', op: op(3), input: JSON.stringify({ answer: 'CSV' }) },
      resolveUiApproval,
    );
    expect(answered.phase).toBe('stage0');
    expect(answered.nextAction).toBe('stage0_verdict');
    await writeRepoFile(dir2, 'docs/specs/order-export.md', `${SPEC_BODY}\n- AC-3: extra\n`);
    const drifted = await runUiCommand(
      'step',
      { cwd: dir2, run: runId2, rev: answered.rev, action: 'answer_clarification', op: op(4), input: JSON.stringify({ answer: 'CSV' }) },
      resolveUiApproval,
    ).catch((error: unknown) => error);
    // Spec drift is observed by the locked step: it persists stale and refuses with exit 2.
    expect(drifted).toBeInstanceOf(UiProtocolError);
    expect((drifted as UiProtocolError).exitCode).toBe(2);
    const state = await loadUiRunState({
      repoRoot: dir2,
      stateDir: '.copilot-deliver/state',
      scope: next2.scope,
      runId: runId2,
    });
    expect(state?.phase).toBe('stale');
  });

  it('locks the writer, re-verifies policy before op replay, and recovers a pending op without duplicates', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const runId = next.runId as string;
    const scope = await resolveWorktreeScope({ cwd: dir });
    const lock = await acquireWorktreeLock({
      repoRoot: dir,
      stateDir: '.copilot-deliver/state',
      worktreeKey: scope.worktreeKey,
      scope: scope.scope,
    });
    await expectUiError(
      runUiCommand(
        'step',
        { cwd: dir, run: runId, rev: next.rev, action: 'stage0_verdict', op: op(1), input: JSON.stringify({ status: 'clear' }) },
        resolveUiApproval,
      ),
      'LOCK_CONFLICT',
      2,
    );
    await releaseWorktreeLock({
      repoRoot: dir,
      stateDir: '.copilot-deliver/state',
      worktreeKey: scope.worktreeKey,
      instance: lock.record.instance,
    });

    // Crash recovery: a pending op before state save is re-applied once.
    await beginUiOp({
      repoRoot: dir,
      stateDir: '.copilot-deliver/state',
      scope: scope.scope,
      runId,
      opId: op(2),
      action: 'stage0_verdict',
      inputHash: (
        await import('../../src/ui/store.js')
      ).computeUiOpInputHash({ action: 'stage0_verdict', payload: { status: 'clear', summary: 'recover' } }),
      expectedRev: next.rev,
    });
    const recovered = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev: next.rev, action: 'stage0_verdict', op: op(2), input: JSON.stringify({ status: 'clear', summary: 'recover' }) },
      resolveUiApproval,
    );
    expect(recovered.phase).toBe('stage1');
    expect(recovered.reasonCode).toBe('IDEMPOTENT_REPLAY');

    // State B is re-checked before replaying a stored op: stale is persisted, exit 2.
    let stateB = false;
    const resolver = async (options: Parameters<typeof resolveUiApproval>[0]) => {
      if (stateB) {
        throw new UiProtocolError('policy missing worktree entry', { reasonCode: 'TRUST_ANCHOR_MISMATCH', exitCode: 2 });
      }
      return resolveUiApproval(options);
    };
    const { runId: _runId, ..._ } = next;
    void _runId;
    void _;
    const dir2 = await makeRepo();
    const next2 = await runUiCommand('next', { cwd: dir2, spec: 'docs/specs/order-export.md', preflight: readyPreflight }, resolver);
    const cleared = await runUiCommand(
      'step',
      { cwd: dir2, run: next2.runId as string, rev: next2.rev, action: 'stage0_verdict', op: op(3), input: JSON.stringify({ status: 'clear' }) },
      resolver,
    );
    stateB = true;
    const error = await expectUiError(
      runUiCommand(
        'step',
        { cwd: dir2, run: next2.runId as string, rev: cleared.rev, action: 'stage0_verdict', op: op(3), input: JSON.stringify({ status: 'clear' }) },
        resolver,
      ),
      'POLICY_REFUSED',
      2,
    );
    expect(error.details).toMatchObject({ persisted: true, phase: 'stale' });
    const stamped = await loadUiRunState({
      repoRoot: dir2,
      stateDir: '.copilot-deliver/state',
      scope: next2.scope,
      runId: next2.runId as string,
    });
    expect(stamped?.phase).toBe('stale');
  });

  it('wires Stage 1 default runner, branch binding, gates, whitelist commit and default finalize', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const runId = next.runId as string;
    let rev = next.rev;
    const clear = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev, action: 'stage0_verdict', op: op(1), input: JSON.stringify({ status: 'clear' }) },
      resolveUiApproval,
    );
    rev = clear.rev;

    const prepared = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev, action: 'prepare_tests', op: op(2), input: JSON.stringify({ acIds: ['AC-2'] }) },
      resolveUiApproval,
    );
    expect(prepared.phase).toBe('stage1');
    expect(prepared.nextAction).toBe('record_red');
    // T06 keeps State C legacy_explicit runs in place on the current baseline branch while
    // still recording the one-time branch binding; only trusted runs create deliver/<slug>.
    expect(await git(dir, ['symbolic-ref', '-q', 'HEAD'])).toContain('refs/heads/main');
    rev = prepared.rev;

    await writeRepoFile(dir, 'tests/csv.test.mjs', RED_TEST);
    const red = await runUiCommand(
      'step',
      {
        cwd: dir,
        run: runId,
        rev,
        action: 'record_red',
        op: op(3),
        input: JSON.stringify({ cases: [{ acId: 'AC-2', testFile: 'tests/csv.test.mjs', caseName: 'AC-2 escapes commas', expectedFailure: 'commas quoted' }] }),
      },
      resolveUiApproval,
    );
    expect(red.phase).toBe('stage2');
    expect(red.nextAction).toBe('implement_slice');
    expect(red.facts.status).toBe('real_red');
    rev = red.rev;

    await writeRepoFile(dir, 'src/csv.ts', GREEN_CSV);
    const implemented = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev, action: 'implement_slice', op: op(4), input: '{}' },
      resolveUiApproval,
    );
    expect(implemented.phase).toBe('stage2');
    expect(implemented.nextAction).toBe('run_gates');
    expect(implemented.facts.status).toBe('slice_implemented');
    rev = implemented.rev;

    const gated = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev, action: 'run_gates', op: op(5), input: '{}' },
      resolveUiApproval,
    );
    expect(gated.phase).toBe('pending_commit');
    expect(gated.nextAction).toBe('commit');
    rev = gated.rev;

    // Foreign staged files are refused; the run stays pending_commit.
    await writeRepoFile(dir, 'foreign.txt', 'foreign\n');
    await git(dir, ['add', 'foreign.txt']);
    await expectUiError(
      runUiCommand('step', { cwd: dir, run: runId, rev, action: 'commit', op: op(6), input: '{}' }, resolveUiApproval),
      'FOREIGN_STAGED_FILES',
      2,
    );
    await git(dir, ['reset', '-q', 'HEAD', '--', 'foreign.txt']);
    await rm(path.join(dir, 'foreign.txt'));

    const committed = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev, action: 'commit', op: op(7), input: '{}' },
      resolveUiApproval,
    );
    expect(committed.phase).toBe('stage3');
    expect(committed.nextAction).toBe('finalize');
    const headSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    expect(committed.facts.commitSha).toBe(headSha);
    const changed = (await git(dir, ['show', '--name-only', '--format=', 'HEAD'])).trim().split('\n');
    expect(changed).toContain('src/csv.ts');
    expect(changed).toContain('tests/csv.test.mjs');
    rev = committed.rev;

    const finalized = await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev, action: 'finalize', op: op(8), input: '{}' },
      resolveUiApproval,
    );
    // Default T13 finalize reruns real gates and evidence; without a fresh Playwright report it
    // honestly returns to repair instead of sealing an unverified packet.
    expect(['repair', 'pending_verifier']).toContain(finalized.phase);
    expect(finalized.result.success).toBe(false);
    if (finalized.phase === 'repair') {
      expect(finalized.nextAction).toBe('implement_slice');
    }
  });

  it('budget trips at three repair rounds, blocks the scope, and retry resumes without incrementing', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const runId = next.runId as string;
    const scope = await resolveWorktreeScope({ cwd: dir });
    const state = await loadUiRunState({
      repoRoot: dir,
      stateDir: '.copilot-deliver/state',
      scope: next.scope,
      runId,
    });
    if (!state) throw new Error('missing seed');
    await runUiCommand(
      'step',
      { cwd: dir, run: runId, rev: state.rev, action: 'stage0_verdict', op: op(1), input: JSON.stringify({ status: 'clear' }) },
      resolveUiApproval,
    );
    const loaded = await loadUiRunState({ repoRoot: dir, stateDir: '.copilot-deliver/state', scope: next.scope, runId });
    if (!loaded) throw new Error('missing run after stage0_verdict');
    // Force repair-eligible stage2 state to exercise the T07 budget through the transition table.
    const preparedState = { ...loaded, phase: 'stage2' as const, stage: 'stage-2-implement' as const };
    await saveUiRunState({
      repoRoot: dir,
      stateDir: '.copilot-deliver/state',
      scope: next.scope,
      runId,
      state: preparedState,
      expectedRev: loaded.rev,
    });
    let envelope: UiEnvelope | null = null;
    for (const [index, message] of ['TypeError: same failure', 'TypeError: same failure', 'TypeError: same failure'].entries()) {
      const current = await loadUiRunState({ repoRoot: dir, stateDir: '.copilot-deliver/state', scope: next.scope, runId });
      if (!current) throw new Error('missing run');
      envelope = await runUiCommand(
        'step',
        { cwd: dir, run: runId, rev: current.rev, action: 'request_repair', op: op(20 + index), input: JSON.stringify({ error: message }) },
        resolveUiApproval,
      );
      if (envelope.phase === 'blocked') break;
    }
    if (!envelope) throw new Error('no envelope returned');
    expect(envelope.phase).toBe('blocked');
    expect(envelope.result).toEqual({ kind: 'blocked', success: false });
    expect(uiExitCodeForEnvelope(envelope)).toBe(3);
    await expect(readFile(path.join(dir, 'BLOCKED.md'), 'utf8')).resolves.toContain('max-repair-rounds');
    await expectUiError(
      nextRun(dir, { cwd: dir }),
      'REPAIR_BUDGET_EXHAUSTED',
      3,
    );
    void scope;
  });

  it('prepare_handoff returns transient manual fresh-chat params without persisting them or claiming a pass', async () => {
    const dir = await makeRepo();
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const specText = await readFile(path.join(dir, 'docs/specs/order-export.md'), 'utf8');
    const specSha = createHash('sha256').update(specText).digest('hex');
    const scope = await resolveWorktreeScope({ cwd: dir });
    const approval = await resolveUiApproval({ cwd: dir, worktreeKey: scope.worktreeKey });
    const runId = 'run-t15-handoff';
    const stateDir = '.copilot-deliver/state';
    const packetPath = `.copilot-deliver/evidence/ui-v1/${scope.scope}/${runId}/round-1/packet.json`;
    const packetSha = 'a'.repeat(64);
    await createUiRunState({
      repoRoot: dir,
      stateDir,
      scope: scope.scope,
      seed: {
        runId,
        slug: 'order-export',
        input: 'docs/specs/order-export.md',
        origin: 'legacy_explicit',
        specDigest: { path: 'docs/specs/order-export.md', sha256: specSha, action: 'adopt' },
        specPath: 'docs/specs/order-export.md',
        phase: 'pending_verifier',
        baseSha: head,
        policyDigest: approval.policyDigest,
        startHead: head,
        expectedHead: head,
        round: 1,
        receiptRefs: [{ kind: 'ui_packet', path: packetPath, sha256: packetSha, round: 1 }],
        review: {
          deterministic: 'pass',
          reviewOpinion: 'missing',
          modelIdentity: 'unknown',
          context: 'unknown',
          readOnly: 'unknown',
          receipt: 'missing',
          overall: 'pending',
        },
        now: '2027-01-01T00:00:00.000Z',
      },
    });
    const packetFile = path.join(dir, ...packetPath.split('/'));
    await mkdir(path.dirname(packetFile), { recursive: true });
    await writeFile(packetFile, '{"sealed":true}\n', 'utf8');
    const home = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t15-home-'));
    tempDirs.push(home);
    await mkdir(path.join(home, '.copilot-deliver'), { recursive: true });
    await writeFile(
      path.join(home, '.copilot-deliver/ui-prefs.json'),
      JSON.stringify({ version: 1, projects: { [scope.worktreeKey]: { handoff: { agent: 'deliver-verifier', model: 'Vendor-B/Model-2' } } } }),
      'utf8',
    );
    const beforeState = await readFile(path.join(dir, stateDir, 'ui-v1', scope.scope, `${runId}.json`), 'utf8');
    const envelope = await runUiCommand(
      'step',
      {
        cwd: dir,
        run: runId,
        rev: 1,
        action: 'prepare_handoff',
        op: op(1),
        input: '{}',
        env: { HOME: home },
      },
      resolveUiApproval,
    );
    expect(envelope.phase).toBe('pending_verifier');
    expect(envelope.nextAction).toBe('prepare_handoff');
    expect(envelope.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(envelope.facts.review).toEqual({
      deterministic: 'pass',
      reviewOpinion: 'missing',
      modelIdentity: 'unknown',
      context: 'unknown',
      readOnly: 'unknown',
      receipt: 'missing',
      overall: 'pending',
    });
    const facts = envelope.facts as {
      cardParams: { agent: string; model: string; prompt: string } | null;
      nativeCard: { cardShown: boolean; sent: boolean };
      fallback: { mode: string } | null;
    };
    expect(facts.nativeCard.cardShown).toBe(false);
    expect(facts.nativeCard.sent).toBe(false);
    expect(facts.cardParams).toMatchObject({ agent: 'deliver-verifier', model: 'Vendor-B/Model-2' });
    expect(facts.fallback?.mode).toBe('manual_fresh_chat');
    expect(await readFile(packetFile, 'utf8')).toBe('{"sealed":true}\n');
    const afterStateRaw = await readFile(path.join(dir, stateDir, 'ui-v1', scope.scope, `${runId}.json`), 'utf8');
    expect(afterStateRaw).not.toContain('Vendor-B/Model-2');
    expect(afterStateRaw).not.toContain('prompt');
    expect(JSON.parse(afterStateRaw).review).toEqual(JSON.parse(beforeState).review);
  });

  it('ui report is pure read-only and reports persisted facts without remembering restored drift', async () => {
    const dir = await makeRepo();
    const next = await nextRun(dir);
    const stateFile = path.join(dir, '.copilot-deliver/state/ui-v1', next.scope, `${next.runId}.json`);
    const before = await readFile(stateFile, 'utf8');
    const report = await runUiCommand('report', { cwd: dir, run: next.runId as string }, resolveUiApproval);
    expect(report.runId).toBe(next.runId);
    expect(report.phase).toBe('stage0');
    expect(report.nextAction).toBe('stage0_verdict');
    expect(report.opId).toBeNull();
    expect(report.facts.invalidation).toEqual([]);
    expect(report.result).toEqual({ kind: 'in_progress', success: false });
    expect(await readFile(stateFile, 'utf8')).toBe(before);
    assertReportEnvelopeReadOnly(report);

    // A drift observed by report is not persisted; restoring bytes leaves no memory.
    await writeRepoFile(dir, 'docs/specs/order-export.md', `${SPEC_BODY}\n- edited\n`);
    const observed = await runUiCommand('report', { cwd: dir, run: next.runId as string }, resolveUiApproval);
    expect(await readFile(stateFile, 'utf8')).toBe(before);
    expect(observed.phase).toBe('stage0');
    await writeRepoFile(dir, 'docs/specs/order-export.md', SPEC_BODY);
    const restored = await runUiCommand('report', { cwd: dir, run: next.runId as string }, resolveUiApproval);
    expect(restored.phase).toBe('stage0');
    expect(await readFile(stateFile, 'utf8')).toBe(before);

    // Explicit unknown run is a read error and writes nothing.
    await expectUiError(
      runUiCommand('report', { cwd: dir, run: 'run-missing' }, resolveUiApproval),
      'UNKNOWN_RUN',
      1,
    );
  });
});
