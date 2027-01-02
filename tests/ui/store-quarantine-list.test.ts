import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  uiOpFilePath,
  uiOpQuarantineMarkerPath,
  uiRunFilePath,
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
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-quarantine-list-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

function seed(runId = 'run-01J') {
  return {
    runId,
    slug: runId,
    input: `docs/specs/${runId}.md`,
    origin: 'ui_trusted' as const,
    specDigest: { path: `docs/specs/${runId}.md`, sha256: 'a'.repeat(64) },
    now: '2027-01-01T00:00:00.000Z',
  };
}

async function expectQuarantined(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    throw new Error('expected QUARANTINED_RECORD');
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    expect((err as UiProtocolError).reasonCode).toBe('QUARANTINED_RECORD');
  }
}

describe('listing stays fail-closed after quarantine', () => {
  it('keeps rejecting listUiOps for the affected run after the first corrupt op is isolated', async () => {
    const repo = await makeTempDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    const context = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' };
    const inputHash = computeUiOpInputHash({ action: 'recheck' });
    await beginUiOp({
      ...context,
      opId: 'op-good',
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });
    await writeFile(uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-bad'), '{corrupt', 'utf8');

    try {
      await listUiOps(context);
      throw new Error('expected first list to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('CORRUPT_RECORD');
    }
    await expectQuarantined(listUiOps(context));
    await expectQuarantined(listUiOps(context));
    expect(
      uiOpQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-bad').endsWith('.marker.json'),
    ).toBe(true);
  });

  it('does not let a quarantined op affect a different run in the same scope', async () => {
    const repo = await makeTempDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-02K'),
    });
    const runnerContext = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' };
    const healthyContext = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-02K' };
    const inputHash = computeUiOpInputHash({ action: 'recheck' });
    await beginUiOp({
      ...runnerContext,
      opId: 'op-good',
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });
    await writeFile(uiOpFilePath(repo, STATE_DIR, SCOPE, 'run-01J', 'op-bad'), '{corrupt', 'utf8');
    await beginUiOp({
      ...healthyContext,
      opId: 'op-fine',
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });

    await expect(listUiOps(runnerContext)).rejects.toMatchObject({ reasonCode: 'CORRUPT_RECORD' });
    await expectQuarantined(listUiOps(runnerContext));
    expect((await listUiOps(healthyContext)).map((item) => item.opId)).toEqual(['op-fine']);
    await expectQuarantined(listUiOps(runnerContext));
    expect((await listUiOps(healthyContext)).map((item) => item.opId)).toEqual(['op-fine']);
  });

  it('keeps rejecting listUiRunStates after the corrupt run is isolated without affecting siblings', async () => {
    const repo = await makeTempDir();
    await createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() });
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-02K'),
    });
    await writeFile(uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J'), '{corrupt', 'utf8');

    try {
      await listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE });
      throw new Error('expected first list to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('CORRUPT_RECORD');
    }
    await expectQuarantined(
      listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE }),
    );
    await expectQuarantined(
      listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE }),
    );
    expect(
      await loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-02K',
      }),
    ).toMatchObject({ runId: 'run-02K' });
    expect(
      await loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
      }).catch((err: unknown) => (err as UiProtocolError).reasonCode),
    ).toBe('QUARANTINED_RECORD');
  });
});
