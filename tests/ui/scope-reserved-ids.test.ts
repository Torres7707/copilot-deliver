import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  assertSafeUiRunId,
  uiCurrentPointerPath,
  uiOpFilePath,
  uiOpQuarantineMarkerPath,
  uiRoundDir,
  uiRunFilePath,
  uiRunOpsDir,
  uiRunQuarantineMarkerPath,
  uiScopeDir,
} from '../../src/ui/scope.js';
import {
  beginUiOp,
  computeUiOpInputHash,
  createUiRunState,
  listUiOps,
  listUiRunStates,
  loadUiRunState,
} from '../../src/ui/store.js';

const SCOPE = 's-0123456789abcdef';
const STATE_DIR = '.copilot-deliver/state';
const EVIDENCE_DIR = '.copilot-deliver/evidence';
const repoRoot = path.resolve('/repo');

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
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-reserved-ids-'));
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

describe('reserved run ids', () => {
  it('rejects a run id whose name would collide with another run state file', () => {
    for (const runId of ['run-a.json', 'RUN-A.JSON', 'run-a.Json', 'x.json']) {
      expect(() => assertSafeUiRunId(runId)).toThrow(UiProtocolError);
      try {
        assertSafeUiRunId(runId);
        throw new Error('expected throw');
      } catch (err) {
        expect((err as UiProtocolError).reasonCode).toBe('UNSAFE_PATH');
        expect((err as UiProtocolError).exitCode).toBe(2);
      }
    }
  });

  it('keeps legal run ids legal', () => {
    for (const runId of [
      'run-a',
      'run-a-2',
      'run.jsonx',
      'run-json',
      'json',
      'run.a.b_c',
      '..cache',
    ]) {
      expect(assertSafeUiRunId(runId)).toBe(runId);
    }
  });

  it('applies the same rule to every run id path entry point', () => {
    const entryPoints: Array<() => string> = [
      () => uiRunFilePath(repoRoot, STATE_DIR, SCOPE, 'run-a.json'),
      () => uiRunOpsDir(repoRoot, STATE_DIR, SCOPE, 'run-a.json'),
      () => uiOpFilePath(repoRoot, STATE_DIR, SCOPE, 'run-a.json', 'op-1'),
      () => uiRunQuarantineMarkerPath(repoRoot, STATE_DIR, SCOPE, 'run-a.json'),
      () => uiOpQuarantineMarkerPath(repoRoot, STATE_DIR, SCOPE, 'run-a.json', 'op-1'),
      () => uiRoundDir(repoRoot, EVIDENCE_DIR, SCOPE, 'run-a.json', 1),
      () => uiCurrentPointerPath(repoRoot, EVIDENCE_DIR, SCOPE, 'run-a.json'),
    ];
    for (const entryPoint of entryPoints) {
      expect(entryPoint).toThrow(UiProtocolError);
    }

    const scopeDir = uiScopeDir(repoRoot, STATE_DIR, SCOPE);
    expect(uiRunFilePath(repoRoot, STATE_DIR, SCOPE, 'run-a')).toBe(
      path.join(scopeDir, 'run-a.json'),
    );
    expect(uiRunOpsDir(repoRoot, STATE_DIR, SCOPE, 'run-a')).toBe(
      path.join(scopeDir, 'run-a', 'ops'),
    );
    expect(uiOpFilePath(repoRoot, STATE_DIR, SCOPE, 'run-a', 'op-1')).toBe(
      path.join(scopeDir, 'run-a', 'ops', 'op-1.json'),
    );
  });
});

describe('reserved run ids in the store', () => {
  it('refuses a reserved run id before writing anything', async () => {
    const repo = await makeTempDir();
    await expect(
      createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed('run-a.json'),
      }),
    ).rejects.toMatchObject({ reasonCode: 'UNSAFE_PATH', exitCode: 2 });

    // The reserved id is rejected before any state directory or file is created.
    await expect(
      readdir(uiScopeDir(repo, STATE_DIR, SCOPE)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never lets a reserved run id break the sibling run that owns the file name', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    const sibling = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-a' };
    const inputHash = computeUiOpInputHash({ action: 'recheck' });
    await beginUiOp({
      ...sibling,
      opId: 'op-1',
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });

    await expect(
      createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed('run-a.json'),
      }),
    ).rejects.toMatchObject({ reasonCode: 'UNSAFE_PATH' });

    const reserved = { ...sibling, runId: 'run-a.json' };
    await expect(
      beginUiOp({
        ...reserved,
        opId: 'op-2',
        action: 'recheck',
        inputHash,
        expectedRev: 1,
      }),
    ).rejects.toMatchObject({ reasonCode: 'UNSAFE_PATH' });

    expect(await loadUiRunState(sibling)).toMatchObject({ runId: 'run-a' });
    expect((await listUiOps(sibling)).map((op) => op.opId)).toEqual(['op-1']);
    expect((await listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE })).map(
      (run) => run.runId,
    )).toEqual(['run-a']);

    const entries = await readdir(uiScopeDir(repo, STATE_DIR, SCOPE));
    expect(entries.sort()).toEqual(['run-a', 'run-a.json']);
  });

  it('skips a stray reserved run record during enumeration', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    await writeFile(
      path.join(uiScopeDir(repo, STATE_DIR, SCOPE), 'ghost.json.json'),
      '{corrupt',
      'utf8',
    );

    const runs = await listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE });
    expect(runs.map((run) => run.runId)).toEqual(['run-a']);
  });

  it('round-trips a legal run whose id only looks reserved', async () => {
    const repo = await makeTempDir();
    const runId = 'run.jsonx';
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(runId),
    });
    const context = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId };
    const inputHash = computeUiOpInputHash({ action: 'recheck' });
    await beginUiOp({
      ...context,
      opId: 'op-1',
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });

    expect(await loadUiRunState(context)).toMatchObject({ runId });
    expect((await listUiOps(context)).map((op) => op.opId)).toEqual(['op-1']);
    expect(
      (await listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE })).map(
        (run) => run.runId,
      ),
    ).toEqual([runId]);
  });
});
