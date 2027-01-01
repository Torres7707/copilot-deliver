import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UiProtocolError,
  buildUiEnvelope,
  makeUiResult,
  type UiEnvelope,
} from '../../src/ui/protocol.js';
import {
  uiOpFilePath,
  uiOpQuarantineMarkerPath,
  uiQuarantineDir,
} from '../../src/ui/scope.js';
import {
  UiOpRecordSchema,
  beginUiOp,
  commitUiOpState,
  completeUiOp,
  computeUiOpInputHash,
  createUiRunState,
  listUiOps,
  loadUiOpRecord,
  loadUiRunState,
  reconcileUiOp,
  saveUiRunState,
  type CreateUiRunStateInput,
  type UiRunState,
} from '../../src/ui/store.js';

const SCOPE = 's-0123456789abcdef';
const STATE_DIR = '.copilot-deliver/state';
const SPEC_SHA = 'a'.repeat(64);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-store-op-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

function seed(overrides?: Partial<CreateUiRunStateInput>): CreateUiRunStateInput {
  return {
    runId: 'run-01J',
    slug: 'order-export',
    input: 'docs/specs/order-export.md',
    origin: 'ui_trusted',
    specDigest: { path: 'docs/specs/order-export.md', sha256: SPEC_SHA },
    now: '2027-01-01T00:00:00.000Z',
    ...(overrides ?? {}),
  };
}

function stepEnvelope(
  rev: number,
  overrides?: Partial<Parameters<typeof buildUiEnvelope>[0]>,
): UiEnvelope {
  return buildUiEnvelope({
    runId: 'run-01J',
    rev,
    scope: SCOPE,
    phase: 'stage1',
    nextAction: 'prepare_tests',
    opId: 'op-1',
    reasonCode: 'OK',
    choices: [],
    facts: { status: 'clear', stage: 1 },
    artifacts: {},
    trust: {
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    },
    result: makeUiResult('in_progress'),
    userMessage: 'Stage 0 clear. Preparing failing AC tests.',
    ...(overrides ?? {}),
  });
}

async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
  exitCode: number,
): Promise<void> {
  try {
    await promise;
    throw new Error('expected UiProtocolError');
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const uiErr = err as UiProtocolError;
    expect(uiErr.reasonCode).toBe(reasonCode);
    expect(uiErr.exitCode).toBe(exitCode);
  }
}

describe('op journal and idempotent recovery', () => {
  const inputHash = computeUiOpInputHash({
    action: 'stage0_verdict',
    payload: { status: 'clear', summary: 'ok' },
  });

  it('hashes op input canonically', () => {
    expect(inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      computeUiOpInputHash({
        payload: { summary: 'ok', status: 'clear' },
        action: 'stage0_verdict',
      }),
    ).toBe(inputHash);
    expect(
      computeUiOpInputHash({
        action: 'stage0_verdict',
        payload: { status: 'needs_clarification' },
      }),
    ).not.toBe(inputHash);
  });

  it('replays same opId with same input and refuses different input', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const ctx = {
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-01J',
    };
    const begun = await beginUiOp({
      ...ctx,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
      now: '2027-01-01T00:00:10.000Z',
    });
    expect(begun.kind).toBe('started');
    expect(begun.record.status).toBe('pending');
    expect(begun.record.revBefore).toBe(1);
    expect(await loadUiOpRecord({ ...ctx, opId: 'op-1' })).toEqual(begun.record);
    expect(
      await readFile(uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1'), 'utf8'),
    ).toContain('"status": "pending"');

    const pendingAgain = await beginUiOp({
      ...ctx,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    expect(pendingAgain.kind).toBe('pending');

    const result = stepEnvelope(2, { opId: 'op-1' });
    const completed = await completeUiOp({
      ...ctx,
      opId: 'op-1',
      inputHash,
      result,
      revAfter: 2,
      now: '2027-01-01T00:00:20.000Z',
    });
    expect(completed.status).toBe('completed');
    expect(completed.result).toEqual(result);
    expect(completed.revAfter).toBe(2);
    expect(UiOpRecordSchema.parse(completed)).toEqual(completed);

    const replay = await beginUiOp({
      ...ctx,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 2,
    });
    expect(replay.kind).toBe('replay');
    expect(replay.record.result).toEqual(result);

    await expectUiError(
      beginUiOp({
        ...ctx,
        opId: 'op-1',
        action: 'stage0_verdict',
        inputHash: computeUiOpInputHash({
          action: 'stage0_verdict',
          payload: { status: 'contract_conflict' },
        }),
        expectedRev: 2,
      }),
      'OP_INPUT_MISMATCH',
      2,
    );
    expect(await loadUiOpRecord({ ...ctx, opId: 'op-1' })).toEqual(completed);
    await expectUiError(
      completeUiOp({
        ...ctx,
        opId: 'missing-op',
        inputHash,
        result,
      }),
      'UNKNOWN_OP',
      1,
    );
  });

  it('rejects stale rev for a new op and commits state plus op result', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const ctx = {
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-01J',
    };
    await expectUiError(
      beginUiOp({
        ...ctx,
        opId: 'op-stale',
        action: 'stage0_verdict',
        inputHash,
        expectedRev: 99,
      }),
      'STALE_REV',
      2,
    );

    await beginUiOp({
      ...ctx,
      opId: 'op-2',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    const nextState: UiRunState = {
      ...created,
      phase: 'stage1',
      updatedAt: '2027-01-01T00:01:00.000Z',
    };
    const result = stepEnvelope(2, { opId: 'op-2' });
    const committed = await commitUiOpState({
      ...ctx,
      opId: 'op-2',
      inputHash,
      expectedRev: 1,
      nextState,
      result,
      now: '2027-01-01T00:01:00.000Z',
    });
    expect(committed.state.rev).toBe(2);
    expect(committed.state.phase).toBe('stage1');
    expect(committed.record.status).toBe('completed');
    expect(committed.record.result).toEqual(result);
    expect(committed.record.revAfter).toBe(2);
    expect(
      (
        await loadUiRunState({ ...ctx, runId: 'run-01J' })
      )?.rev,
    ).toBe(2);

    const replay = await beginUiOp({
      ...ctx,
      opId: 'op-2',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 2,
    });
    expect(replay.kind).toBe('replay');
    expect(replay.record.result).toEqual(result);
  });

  it('reconciles pending ops and never replays unknown irreversible work', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const ctx = {
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-01J',
    };
    await beginUiOp({
      ...ctx,
      opId: 'op-3',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    await expectUiError(
      reconcileUiOp({
        ...ctx,
        opId: 'op-3',
        inputHash,
        reconcile: async () => ({ outcome: 'unknown', detail: 'unknown commit state' }),
      }),
      'OP_RECONCILIATION_REQUIRED',
      1,
    );
    expect((await loadUiOpRecord({ ...ctx, opId: 'op-3' }))?.status).toBe('pending');

    const notApplied = await reconcileUiOp({
      ...ctx,
      opId: 'op-3',
      inputHash,
      reconcile: async () => ({ outcome: 'not_applied' }),
    });
    expect(notApplied.kind).toBe('not_applied');
    expect(await loadUiOpRecord({ ...ctx, opId: 'op-3' })).toBeNull();
    const retried = await beginUiOp({
      ...ctx,
      opId: 'op-3',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    expect(retried.kind).toBe('started');

    await beginUiOp({
      ...ctx,
      opId: 'op-4',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    const result = stepEnvelope(2, { opId: 'op-4' });
    const recovered = await reconcileUiOp({
      ...ctx,
      opId: 'op-4',
      inputHash,
      reconcile: async () => ({ outcome: 'applied', result, revAfter: 2 }),
    });
    expect(recovered.kind).toBe('recovered');
    if (recovered.kind === 'recovered') {
      expect(recovered.record.status).toBe('completed');
      expect(recovered.record.result).toEqual(result);
    }
  });

  it('quarantines corrupt op records and lists ops while ignoring temp files', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const ctx = {
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-01J',
    };
    await beginUiOp({
      ...ctx,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    await writeFile(
      path.join(path.dirname(uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1')), '.tmp-op.json'),
      '{partial',
      'utf8',
    );
    expect((await listUiOps(ctx)).map((item) => item.opId)).toEqual(['op-1']);

    await writeFile(uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1'), '{corrupt', 'utf8');
    await expectUiError(
      loadUiOpRecord({ ...ctx, opId: 'op-1' }),
      'CORRUPT_RECORD',
      1,
    );
    await expectUiError(
      loadUiOpRecord({ ...ctx, opId: 'op-1' }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      beginUiOp({
        ...ctx,
        opId: 'op-1',
        action: 'stage0_verdict',
        inputHash,
        expectedRev: 1,
      }),
      'QUARANTINED_RECORD',
      1,
    );
    const quarantine = await readdir(uiQuarantineDir(repo, STATE_DIR, SCOPE));
    expect(quarantine.some((name) => name.includes('op-1'))).toBe(true);
  });
});

describe('ui op directory safety, links, and permissions', () => {
  const inputHash = computeUiOpInputHash({
    action: 'stage0_verdict',
    payload: { status: 'clear' },
  });

  async function makeOutsideDir(): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-op-outside-'));
    const dir = await realpath(raw);
    tempDirs.push(dir);
    return dir;
  }

  function ctx(repo: string) {
    return { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' };
  }

  it('rejects symlinked ops directories and op records without writing outside', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const opsDir = path.dirname(uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1'));
    await mkdir(path.dirname(opsDir), { recursive: true });
    await symlink(outside, opsDir);
    await expectUiError(
      beginUiOp({
        ...ctx(repo),
        opId: 'op-1',
        action: 'stage0_verdict',
        inputHash,
        expectedRev: 1,
      }),
      'STATE_DIR_SYMLINK',
      2,
    );
    expect(await readdir(outside)).toEqual([]);

    const repo2 = await makeTempDir();
    const outside2 = await makeOutsideDir();
    await createUiRunState({ repoRoot: repo2, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const opPath2 = uiOpFilePath(repo2, STATE_DIR, SCOPE, 'run-01J', 'op-1');
    await mkdir(path.dirname(opPath2), { recursive: true });
    await symlink(path.join(outside2, 'missing.json'), opPath2);
    await expectUiError(loadUiOpRecord({ ...ctx(repo2), opId: 'op-1' }), 'UNSAFE_PATH', 2);
    await expectUiError(
      beginUiOp({
        ...ctx(repo2),
        opId: 'op-1',
        action: 'stage0_verdict',
        inputHash,
        expectedRev: 1,
      }),
      'UNSAFE_PATH',
      2,
    );
    expect(await readdir(outside2)).toEqual([]);
  });

  it('rejects hardlinked op records', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const context = ctx(repo);
    await beginUiOp({
      ...context,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    const opPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1');
    await link(opPath, path.join(outside, 'hard-op.json'));
    await expectUiError(loadUiOpRecord({ ...context, opId: 'op-1' }), 'UNSAFE_PATH', 2);
    await expectUiError(listUiOps(context), 'UNSAFE_PATH', 2);
    await expectUiError(
      completeUiOp({
        ...context,
        opId: 'op-1',
        inputHash,
        result: stepEnvelope(2, { opId: 'op-1' }),
      }),
      'UNSAFE_PATH',
      2,
    );
  });

  it('rejects symlinked quarantine directories when isolating a corrupt op', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const context = ctx(repo);
    await beginUiOp({
      ...context,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    const opPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1');
    await writeFile(opPath, '{corrupt', 'utf8');
    const quarantineParent = path.join(repo, '.copilot-deliver', 'state', 'ui-v1', 'quarantine');
    await mkdir(quarantineParent, { recursive: true });
    await symlink(outside, path.join(quarantineParent, SCOPE));
    await expectUiError(loadUiOpRecord({ ...context, opId: 'op-1' }), 'STATE_DIR_SYMLINK', 2);
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(opPath, 'utf8')).toBe('{corrupt');
  });

  it('creates op records with owner-only permissions and no leftover temp files', async () => {
    const repo = await makeTempDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const context = ctx(repo);
    const begun = await beginUiOp({
      ...context,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    expect(begun.kind).toBe('started');
    const opPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1');
    if (process.platform !== 'win32') {
      const info = await stat(opPath);
      expect(info.mode & 0o777).toBe(0o600);
    }
    const opsDir = path.dirname(opPath);
    expect((await readdir(opsDir)).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('rejects committing an op older than expectedRev after state advanced', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const ctx = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' };
    const begun = await beginUiOp({
      ...ctx,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    expect(begun.kind).toBe('started');
    const crashState = await saveUiRunState({
      ...ctx,
      state: { ...created, phase: 'stage1', updatedAt: '2027-01-01T00:01:00.000Z' },
      expectedRev: 1,
    });
    expect(crashState.rev).toBe(2);
    await expectUiError(
      commitUiOpState({
        ...ctx,
        opId: 'op-1',
        inputHash,
        expectedRev: 2,
        nextState: { ...crashState, phase: 'stage2', updatedAt: '2027-01-01T00:02:00.000Z' },
        result: stepEnvelope(3, { opId: 'op-1' }),
      }),
      'STALE_REV',
      2,
    );
    expect((await loadUiRunState(ctx))?.rev).toBe(2);
    expect((await loadUiOpRecord({ ...ctx, opId: 'op-1' }))?.status).toBe('pending');
    const recovered = await reconcileUiOp({
      ...ctx,
      opId: 'op-1',
      inputHash,
      reconcile: async () => ({
        outcome: 'applied',
        result: stepEnvelope(2, { opId: 'op-1' }),
        revAfter: 2,
      }),
    });
    expect(recovered.kind).toBe('recovered');
    const replay = await beginUiOp({
      ...ctx,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 2,
    });
    expect(replay.kind).toBe('replay');
  });

  it('rejects a mismatched result envelope before saving state', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const ctx = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' };
    await beginUiOp({
      ...ctx,
      opId: 'op-1',
      action: 'stage0_verdict',
      inputHash,
      expectedRev: 1,
    });
    const badResults = [
      stepEnvelope(2, { opId: 'op-1', runId: 'run-99K' }),
      stepEnvelope(2, { opId: 'op-1', scope: 's-ffffffffffffffff' }),
      stepEnvelope(3, { opId: 'op-1' }),
      stepEnvelope(2, { opId: 'op-other' }),
    ];
    for (const result of badResults) {
      await expectUiError(
        commitUiOpState({
          ...ctx,
          opId: 'op-1',
          inputHash,
          expectedRev: 1,
          nextState: { ...created, phase: 'stage1', updatedAt: '2027-01-01T00:01:00.000Z' },
          result,
        }),
        'INVALID_STATE',
        1,
      );
      expect((await loadUiRunState(ctx))?.rev).toBe(1);
    }
    expect((await loadUiOpRecord({ ...ctx, opId: 'op-1' }))?.status).toBe('pending');
  });

  it('rejects completeUiOp results with wrong identity or rev', async () => {
    const repo = await makeTempDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const ctx = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' };
    await beginUiOp({ ...ctx, opId: 'op-1', action: 'stage0_verdict', inputHash, expectedRev: 1 });
    const badResults = [
      stepEnvelope(2, { opId: 'op-1', runId: 'run-99K' }),
      stepEnvelope(2, { opId: 'op-1', scope: 's-ffffffffffffffff' }),
      stepEnvelope(2, { opId: 'op-other' }),
      stepEnvelope(3, { opId: 'op-1' }),
    ];
    for (const result of badResults) {
      await expectUiError(
        completeUiOp({ ...ctx, opId: 'op-1', inputHash, result, revAfter: 2 }),
        'INVALID_STATE',
        1,
      );
      expect((await loadUiOpRecord({ ...ctx, opId: 'op-1' }))?.status).toBe('pending');
    }
    await expectUiError(
      reconcileUiOp({
        ...ctx,
        opId: 'op-1',
        inputHash,
        reconcile: async () => ({
          outcome: 'applied',
          result: stepEnvelope(3, { opId: 'op-1' }),
          revAfter: 2,
        }),
      }),
      'INVALID_STATE',
      1,
    );
    expect((await loadUiOpRecord({ ...ctx, opId: 'op-1' }))?.status).toBe('pending');
  });

  it('rejects completed op records with mismatched result identity or rev on load and replay', async () => {
    const repo = await makeTempDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const ctx = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' };
    await beginUiOp({ ...ctx, opId: 'op-1', action: 'stage0_verdict', inputHash, expectedRev: 1 });
    const opPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1');
    const pending = JSON.parse(await readFile(opPath, 'utf8')) as Record<string, unknown>;
    const badResults = [
      stepEnvelope(2, { opId: 'op-1', runId: 'run-99K' }),
      stepEnvelope(2, { opId: 'op-1', scope: 's-ffffffffffffffff' }),
      stepEnvelope(2, { opId: 'op-other' }),
      stepEnvelope(3, { opId: 'op-1' }),
    ];
    const markerPath = uiOpQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-1');
    for (const result of badResults) {
      await writeFile(
        opPath,
        JSON.stringify({
          ...pending,
          status: 'completed',
          result,
          revAfter: 2,
          updatedAt: '2027-01-01T00:00:20.000Z',
        }),
        'utf8',
      );
      await expectUiError(loadUiOpRecord({ ...ctx, opId: 'op-1' }), 'CORRUPT_RECORD', 1);
      await expectUiError(loadUiOpRecord({ ...ctx, opId: 'op-1' }), 'QUARANTINED_RECORD', 1);
      await expectUiError(
        beginUiOp({ ...ctx, opId: 'op-1', action: 'stage0_verdict', inputHash, expectedRev: 2 }),
        'QUARANTINED_RECORD',
        1,
      );
      await rm(markerPath, { force: true });
    }
  });

  it('keeps quarantine markers distinct for colliding run and op names', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed({ runId: 'run-a' }),
    });
    const runPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-a', 'op-b--op-c');
    const otherPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-a--op-b', 'op-c');
    await mkdir(path.dirname(runPath), { recursive: true });
    await mkdir(path.dirname(otherPath), { recursive: true });
    await writeFile(runPath, '{first broken', 'utf8');
    await writeFile(otherPath, '{second broken', 'utf8');
    await expectUiError(
      loadUiOpRecord({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-a',
        opId: 'op-b--op-c',
      }),
      'CORRUPT_RECORD',
      1,
    );
    const markerOne = uiOpQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'run-a', 'op-b--op-c');
    const markerTwo = uiOpQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'run-a--op-b', 'op-c');
    expect(markerOne).not.toBe(markerTwo);
    await expectUiError(
      loadUiOpRecord({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-a--op-b',
        opId: 'op-c',
      }),
      'CORRUPT_RECORD',
      1,
    );
    const quarantine = await readdir(uiQuarantineDir(repo, STATE_DIR, SCOPE));
    const markers = quarantine.filter((name) => name.endsWith('.marker.json'));
    expect(markers.length).toBeGreaterThanOrEqual(2);
  });
});
