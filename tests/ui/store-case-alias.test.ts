import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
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
  uiRunFilePath,
  uiRunQuarantineMarkerPath,
  uiScopeDir,
} from '../../src/ui/scope.js';
import {
  atomicWriteJson,
  beginUiOp,
  completeUiOp,
  computeUiOpInputHash,
  createUiRunState,
  listUiOps,
  listUiRunStates,
  loadUiOpRecord,
  loadUiRunState,
  readQuarantineMarker,
  reconcileUiOp,
  saveUiRunState,
} from '../../src/ui/store.js';

const SCOPE = 's-0123456789abcdef';
const STATE_DIR = '.copilot-deliver/state';
const tempDirs: string[] = [];

const inputHash = computeUiOpInputHash({ action: 'recheck' });

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-case-alias-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

function seed(runId: string) {
  return {
    runId,
    slug: 'order-export',
    input: `docs/specs/${runId}.md`,
    origin: 'ui_trusted' as const,
    specDigest: { path: `docs/specs/${runId}.md`, sha256: 'a'.repeat(64) },
    now: '2027-01-01T00:00:00.000Z',
  };
}

function stepEnvelope(rev: number, opId: string): UiEnvelope {
  return buildUiEnvelope({
    runId: 'run-a',
    rev,
    scope: SCOPE,
    phase: 'stage1',
    nextAction: 'prepare_tests',
    opId,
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
  });
}

async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
  exitCode: number,
): Promise<UiProtocolError> {
  try {
    await promise;
    throw new Error('expected UiProtocolError');
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const uiErr = err as UiProtocolError;
    expect(uiErr.reasonCode).toBe(reasonCode);
    expect(uiErr.exitCode).toBe(exitCode);
    return uiErr;
  }
}

async function quarantineEntries(repo: string): Promise<string[]> {
  return readdir(uiQuarantineDir(repo, STATE_DIR, SCOPE)).catch(() => []);
}

describe('case-insensitive record aliases stay isolated', () => {
  it('rejects a case-variant run read, save and create without touching the healthy record', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-a');
    const before = await readFile(runPath, 'utf8');

    // On a case-insensitive volume RUN-A opens the same file as run-a. The alias must be
    // rejected before the parser can treat it as corrupt or quarantine the healthy record.
    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'RUN-A' }),
      'UNSAFE_PATH',
      2,
    );
    expect(await readFile(runPath, 'utf8')).toBe(before);
    expect(await quarantineEntries(repo)).toEqual([]);

    await expectUiError(
      createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed('RUN-A'),
      }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      saveUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'RUN-A',
        state: { ...created, runId: 'RUN-A' },
        expectedRev: 1,
      }),
      'UNSAFE_PATH',
      2,
    );
    expect(await readFile(runPath, 'utf8')).toBe(before);
    expect(
      await loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-a' }),
    ).toEqual(created);
    expect(
      (await listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE })).map(
        (run) => run.runId,
      ),
    ).toEqual(['run-a']);
    expect(await quarantineEntries(repo)).toEqual([]);
  });

  it('rejects case-variant op and run aliases without touching healthy ops', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    const context = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-a' };
    const begun = await beginUiOp({
      ...context,
      opId: 'op-1',
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });
    const opPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-a', 'op-1');
    const before = await readFile(opPath, 'utf8');

    await expectUiError(
      loadUiOpRecord({ ...context, opId: 'OP-1' }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      loadUiOpRecord({ ...context, runId: 'RUN-A', opId: 'op-1' }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      loadUiOpRecord({ ...context, runId: 'RUN-A', opId: 'OP-1' }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      listUiOps({ ...context, runId: 'RUN-A' }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      beginUiOp({
        ...context,
        opId: 'OP-1',
        action: 'recheck',
        inputHash,
        expectedRev: 1,
      }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      completeUiOp({
        ...context,
        opId: 'OP-1',
        inputHash,
        result: stepEnvelope(2, 'OP-1'),
        revAfter: 2,
      }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      reconcileUiOp({
        ...context,
        opId: 'OP-1',
        inputHash,
        reconcile: async () => {
          throw new Error('alias must be rejected before reconcile');
        },
      }),
      'UNSAFE_PATH',
      2,
    );

    expect(await readFile(opPath, 'utf8')).toBe(before);
    expect(await loadUiOpRecord({ ...context, opId: 'op-1' })).toEqual(begun.record);
    expect((await listUiOps(context)).map((op) => op.opId)).toEqual(['op-1']);
    expect((await readdir(uiScopeDir(repo, STATE_DIR, SCOPE))).sort()).toEqual([
      'run-a',
      'run-a.json',
    ]);
    expect(await quarantineEntries(repo)).toEqual([]);
  });

  it('keeps genuine corrupt runs and their quarantine history under the original identity', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-02K'),
    });
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-a');
    await writeFile(runPath, '{broken', 'utf8');

    // An alias read must not move a genuine corrupt record or create an alias marker.
    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'RUN-A' }),
      'UNSAFE_PATH',
      2,
    );
    expect(await readFile(runPath, 'utf8')).toBe('{broken');
    expect(await quarantineEntries(repo)).toEqual([]);

    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-a' }),
      'CORRUPT_RECORD',
      1,
    );
    const markerPath = uiRunQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'run-a');
    const marker = await readQuarantineMarker(markerPath, { rootDir: repo });
    expect(marker?.metadata).toMatchObject({ kind: 'run', runId: 'run-a', scope: SCOPE });
    const entries = await quarantineEntries(repo);
    expect(entries.filter((name) => name.endsWith('.marker.json'))).toHaveLength(1);
    const quarantined = entries.filter((name) => !name.endsWith('.marker.json'));
    expect(quarantined).toHaveLength(1);
    const copyPath = path.join(uiQuarantineDir(repo, STATE_DIR, SCOPE), quarantined[0] ?? '');
    expect(await readFile(copyPath, 'utf8')).toBe('{broken');

    // Aliases fail closed against the original quarantine history and add no marker.
    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'RUN-A' }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed('RUN-A'),
      }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-a' }),
      'QUARANTINED_RECORD',
      1,
    );
    expect((await quarantineEntries(repo)).length).toBe(2);
    expect(
      await loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-02K' }),
    ).toMatchObject({ runId: 'run-02K' });
  });

  it('keeps op quarantine history under the original ids and rejects aliases', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    const context = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-a' };
    await beginUiOp({ ...context, opId: 'op-1', action: 'recheck', inputHash, expectedRev: 1 });
    await beginUiOp({ ...context, opId: 'op-good', action: 'recheck', inputHash, expectedRev: 1 });
    const opPath = uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-a', 'op-1');
    await writeFile(opPath, '{broken', 'utf8');

    await expectUiError(
      loadUiOpRecord({ ...context, opId: 'OP-1' }),
      'UNSAFE_PATH',
      2,
    );
    expect(await readFile(opPath, 'utf8')).toBe('{broken');
    expect(await quarantineEntries(repo)).toEqual([]);

    await expectUiError(
      loadUiOpRecord({ ...context, opId: 'op-1' }),
      'CORRUPT_RECORD',
      1,
    );
    const markerPath = uiOpQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'run-a', 'op-1');
    const marker = await readQuarantineMarker(markerPath, { rootDir: repo });
    expect(marker?.metadata).toMatchObject({
      kind: 'op',
      runId: 'run-a',
      opId: 'op-1',
      scope: SCOPE,
    });
    expect((await quarantineEntries(repo)).length).toBe(2);

    await expectUiError(
      loadUiOpRecord({ ...context, opId: 'OP-1' }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      loadUiOpRecord({ ...context, runId: 'RUN-A', opId: 'op-1' }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      beginUiOp({
        ...context,
        opId: 'OP-1',
        action: 'recheck',
        inputHash,
        expectedRev: 1,
      }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(listUiOps(context), 'QUARANTINED_RECORD', 1);
    expect((await quarantineEntries(repo)).length).toBe(2);
    expect((await loadUiOpRecord({ ...context, opId: 'op-good' }))?.status).toBe('pending');
  });

  it('does not quarantine-block an aliased op id in a different healthy run', async () => {
    const repo = await makeTempDir();
    for (const runId of ['run-1', 'run-2']) {
      await createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed(runId),
      });
    }
    const runOne = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-1' };
    const runTwo = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-2' };
    await beginUiOp({ ...runOne, opId: 'op-1', action: 'recheck', inputHash, expectedRev: 1 });
    await writeFile(
      uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-1', 'op-1'),
      '{broken',
      'utf8',
    );
    await expectUiError(loadUiOpRecord({ ...runOne, opId: 'op-1' }), 'CORRUPT_RECORD', 1);
    expect(await quarantineEntries(repo)).toHaveLength(2);

    const begun = await beginUiOp({
      ...runTwo,
      opId: 'OP-1',
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });
    expect(begun.kind).toBe('started');
    expect(begun.record).toMatchObject({ runId: 'run-2', opId: 'OP-1', status: 'pending' });
    expect(await loadUiOpRecord({ ...runTwo, opId: 'OP-1' })).toEqual(begun.record);
  });

  it('fails closed with UNSAFE_PATH for another op under an aliased run id', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-1'),
    });
    const context = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-1' };
    await beginUiOp({ ...context, opId: 'op-1', action: 'recheck', inputHash, expectedRev: 1 });
    await beginUiOp({ ...context, opId: 'op-2', action: 'recheck', inputHash, expectedRev: 1 });
    await writeFile(
      uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-1', 'op-1'),
      '{broken',
      'utf8',
    );
    await expectUiError(loadUiOpRecord({ ...context, opId: 'op-1' }), 'CORRUPT_RECORD', 1);

    await expectUiError(
      loadUiOpRecord({ ...context, runId: 'RUN-1', opId: 'op-2' }),
      'UNSAFE_PATH',
      2,
    );
    expect(await loadUiOpRecord({ ...context, opId: 'op-2' })).toMatchObject({
      runId: 'run-1',
      opId: 'op-2',
    });
  });

  it('fails closed when only a legacy alias marker records the quarantined identity', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-a');
    await rm(runPath);
    const legacyMarkerPath = uiRunQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'RUN-A');
    await atomicWriteJson(
      legacyMarkerPath,
      {
        markerPath: legacyMarkerPath,
        originalPath: runPath,
        quarantinePath: path.join(uiQuarantineDir(repo, STATE_DIR, SCOPE), 'legacy-copy.json'),
        reason: 'CORRUPT_RECORD',
        quarantinedAt: '2027-01-01T00:00:00.000Z',
        metadata: { kind: 'run', runId: 'RUN-A', scope: SCOPE },
      },
      { rootDir: repo, label: 'ui quarantine marker' },
    );

    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-a' }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed('run-a'),
      }),
      'QUARANTINED_RECORD',
      1,
    );
    expect(await readFile(runPath, 'utf8').catch(() => null)).toBeNull();
    expect(await quarantineEntries(repo)).toHaveLength(1);
  });
});
