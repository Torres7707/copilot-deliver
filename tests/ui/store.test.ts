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
import { ConfigError } from '../../src/core/errors.js';
import {
  listRunStates,
  loadRunState,
  saveRunState,
  type RunState,
} from '../../src/core/run-state.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { uiQuarantineDir, uiRunFilePath, uiScopeDir } from '../../src/ui/scope.js';
import {
  UiRunStateSchema,
  atomicWriteJson,
  buildUiRunState,
  createUiRunState,
  listUiRunStates,
  loadUiRunState,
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
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-store-'));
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

describe('legacy RunState preservation and namespace isolation', () => {
  it('round-trips old RunState unchanged and keeps ui-v1 separate from old state', async () => {
    const repo = await makeTempDir();
    const oldState: RunState = {
      runId: 'run-old',
      slug: 'old-spec',
      input: 'docs/specs/old.md',
      status: 'running',
      stage: 'stage-1-contract-tests',
      repairRound: 1,
      maxRepairRounds: 3,
      questions: [
        {
          id: 'q1',
          question: 'Which viewport?',
          options: [{ label: 'Desktop', value: 'desktop' }],
        },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    };

    const savedPath = await saveRunState(repo, STATE_DIR, oldState);
    expect(savedPath).toBe(path.join(repo, STATE_DIR, 'run-old.json'));
    expect(await loadRunState(repo, STATE_DIR, 'run-old')).toEqual(oldState);
    expect(await readFile(savedPath, 'utf8')).toBe(
      `${JSON.stringify(oldState, null, 2)}\n`,
    );

    await expect(
      saveRunState(repo, STATE_DIR, {
        ...oldState,
        status: 'not-a-status' as RunState['status'],
      }),
    ).rejects.toBeInstanceOf(ConfigError);

    const uiState = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed({ runId: 'run-ui' }),
    });
    expect(uiState.rev).toBe(1);

    expect(await loadRunState(repo, STATE_DIR, 'run-ui')).toBeNull();
    expect((await listRunStates(repo, STATE_DIR)).map((item) => item.runId)).toEqual([
      'run-old',
    ]);
    expect(
      await loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-old',
      }),
    ).toBeNull();
    expect(
      await readFile(uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-ui'), 'utf8'),
    ).toContain('"protocolVersion": "ui-v1"');
  });
});

describe('ui run state store', () => {
  it('builds a first UI run from stateless defaults', () => {
    const state = buildUiRunState(seed());
    expect(state).toMatchObject({
      protocolVersion: 'ui-v1',
      runId: 'run-01J',
      slug: 'order-export',
      input: 'docs/specs/order-export.md',
      status: 'running',
      stage: 'stage-0-disambiguate',
      phase: 'stage0',
      rev: 1,
      origin: 'ui_trusted',
      repairRound: 0,
      maxRepairRounds: 3,
      round: 1,
      receiptRefs: [],
      invalidation: [],
      autoSelectable: false,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(UiRunStateSchema.parse(state)).toEqual(state);

    const legacy = buildUiRunState(seed({ origin: 'legacy_explicit' }));
    expect(legacy.origin).toBe('legacy_explicit');
    expect(legacy.autoSelectable).toBe(false);
    expect(() =>
      UiRunStateSchema.parse({ ...state, phase: 'not-a-phase' }),
    ).toThrow();
    expect(() =>
      UiRunStateSchema.parse({ ...state, protocolVersion: 'ui-v2' }),
    ).toThrow();
  });

  it('creates a run once without overwriting existing state', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    expect(created.rev).toBe(1);
    expect(
      await loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
      }),
    ).toEqual(created);

    await expectUiError(
      createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed({ slug: 'overwrite' }),
      }),
      'RUN_ALREADY_EXISTS',
      2,
    );
    const reloaded = await loadUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-01J',
    });
    expect(reloaded?.slug).toBe('order-export');
  });

  it('uses rev compare-and-swap and rejects stale revisions', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const nextInput: UiRunState = {
      ...created,
      phase: 'stage1',
      updatedAt: '2027-01-01T00:01:00.000Z',
    };
    const saved = await saveUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-01J',
      state: nextInput,
      expectedRev: 1,
    });
    expect(saved.rev).toBe(2);
    expect(saved.phase).toBe('stage1');
    expect(saved.createdAt).toBe(created.createdAt);

    await expectUiError(
      saveUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
        state: { ...saved, phase: 'stage2' },
        expectedRev: 1,
      }),
      'STALE_REV',
      2,
    );
    const afterStale = await loadUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-01J',
    });
    expect(afterStale?.rev).toBe(2);
    expect(afterStale?.phase).toBe('stage1');

    await expectUiError(
      saveUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'missing-run',
        state: { ...saved, runId: 'missing-run' },
        expectedRev: 0,
      }),
      'UNKNOWN_RUN',
      1,
    );
    await expectUiError(
      saveUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
        state: { ...saved, phase: 'bogus' as UiRunState['phase'] },
        expectedRev: 2,
      }),
      'INVALID_STATE',
      1,
    );
    expect(
      (
        await loadUiRunState({
          repoRoot: repo,
          stateDir: STATE_DIR,
          scope: SCOPE,
          runId: 'run-01J',
        })
      )?.rev,
    ).toBe(2);
  });

  it('lists runs in a scope and ignores temp files', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed({ runId: 'run-01J', now: '2027-01-01T00:00:00.000Z' }),
    });
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed({ runId: 'run-02K', now: '2027-01-01T00:02:00.000Z' }),
    });
    await writeFile(
      path.join(uiScopeDir(repo, STATE_DIR, SCOPE), '.tmp-crash.json'),
      '{"partial":',
      'utf8',
    );
    const states = await listUiRunStates({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
    });
    expect(states.map((item) => item.runId)).toEqual(['run-02K', 'run-01J']);
  });
});

describe('corruption quarantine and atomic writes', () => {
  it('quarantines corrupt run records and never resets them as no history', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    await writeFile(runPath, '{broken json', 'utf8');

    await expectUiError(
      loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
      }),
      'CORRUPT_RECORD',
      1,
    );
    await expect(readFile(runPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const quarantined = await readdir(uiQuarantineDir(repo, STATE_DIR, SCOPE));
    expect(quarantined.some((name) => name.endsWith('.marker.json'))).toBe(true);
    expect(quarantined.some((name) => !name.endsWith('.marker.json'))).toBe(true);

    await expectUiError(
      loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
      }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: seed(),
      }),
      'QUARANTINED_RECORD',
      1,
    );
    await expectUiError(
      listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE }),
      'QUARANTINED_RECORD',
      1,
    );
  });

  it('quarantines unknown protocol versions and incomplete UI records', async () => {
    const repo = await makeTempDir();
    const valid = buildUiRunState(seed());
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    await atomicWriteJson(runPath, { ...valid, protocolVersion: 'ui-v2' });
    await expectUiError(
      loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
      }),
      'UNSUPPORTED_VERSION',
      1,
    );

    const repo2 = await makeTempDir();
    const { rev: _rev, ...withoutRev } = valid;
    await atomicWriteJson(uiRunFilePath(repo2, STATE_DIR, SCOPE, 'run-01J'), withoutRev);
    await expectUiError(
      loadUiRunState({
        repoRoot: repo2,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
      }),
      'CORRUPT_RECORD',
      1,
    );
  });

  it('lists quarantines corrupt runs instead of silently dropping them', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed({ runId: 'run-02K' }),
    });
    const corruptPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    await atomicWriteJson(corruptPath, { protocolVersion: 'ui-v1', broken: true });

    await expectUiError(
      listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE }),
      'CORRUPT_RECORD',
      1,
    );
    await expect(readFile(corruptPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const remaining = await loadUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      runId: 'run-02K',
    });
    expect(remaining?.runId).toBe('run-02K');
  });

  it('writes atomically and ignores leftover temp files after a crash mid-write', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const scopeDir = uiScopeDir(repo, STATE_DIR, SCOPE);
    await writeFile(path.join(scopeDir, '.tmp-run-01J-999-partial.json'), '{', 'utf8');
    expect(
      await loadUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
      }),
    ).toEqual(created);

    const target = path.join(repo, 'atomic-target.json');
    await atomicWriteJson(target, { ok: true });
    expect(await readFile(target, 'utf8')).toBe('{\n  "ok": true\n}\n');
    const leftovers = (await readdir(repo)).filter((name) => name.startsWith('.tmp-'));
    expect(leftovers).toEqual([]);
  });
});

describe('ui state directory safety, link rejection, and permissions', () => {
  async function makeOutsideDir(): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-outside-'));
    const dir = await realpath(raw);
    tempDirs.push(dir);
    return dir;
  }

  it('rejects symlinked stateDir sublevels and never writes outside the worktree', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    const stateRoot = path.join(repo, '.copilot-deliver', 'state');
    await mkdir(stateRoot, { recursive: true });
    await symlink(outside, path.join(stateRoot, 'ui-v1'));
    await expectUiError(
      createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() }),
      'STATE_DIR_SYMLINK',
      2,
    );
    expect(await readdir(outside)).toEqual([]);

    const repo2 = await makeTempDir();
    const outside2 = await makeOutsideDir();
    const uiRoot2 = path.join(repo2, '.copilot-deliver', 'state', 'ui-v1');
    await mkdir(uiRoot2, { recursive: true });
    await symlink(outside2, path.join(uiRoot2, SCOPE));
    await expectUiError(
      createUiRunState({ repoRoot: repo2, stateDir: STATE_DIR, scope: SCOPE, seed: seed() }),
      'STATE_DIR_SYMLINK',
      2,
    );
    expect(await readdir(outside2)).toEqual([]);
  });

  it('rejects symlinked and hardlinked run records without reading or overwriting them', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    await mkdir(path.dirname(runPath), { recursive: true });
    const outsideRecord = path.join(outside, 'record.json');
    const valid = buildUiRunState(seed());
    await writeFile(outsideRecord, `${JSON.stringify(valid, null, 2)}\n`, 'utf8');
    await symlink(outsideRecord, runPath);
    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' }),
      'UNSAFE_PATH',
      2,
    );
    await expectUiError(
      createUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, seed: seed() }),
      'UNSAFE_PATH',
      2,
    );

    const repo2 = await makeTempDir();
    const outside2 = await makeOutsideDir();
    const runPath2 = uiRunFilePath(repo2, STATE_DIR, SCOPE, 'run-01J');
    await mkdir(path.dirname(runPath2), { recursive: true });
    const outsideHard = path.join(outside2, 'hard.json');
    await writeFile(outsideHard, `${JSON.stringify(valid, null, 2)}\n`, 'utf8');
    await link(outsideHard, runPath2);
    await expectUiError(
      loadUiRunState({ repoRoot: repo2, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' }),
      'UNSAFE_PATH',
      2,
    );
    const hardTarget = path.join(repo2, 'atomic-hard.json');
    await link(outsideHard, hardTarget);
    await expectUiError(atomicWriteJson(hardTarget, { ok: true }), 'UNSAFE_PATH', 2);
    expect(JSON.parse(await readFile(outsideHard, 'utf8'))).toEqual(valid);
  });

  it('rejects overwriting a hardlinked existing run record on save', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    const created = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    const hardLink = path.join(outside, 'linked-run.json');
    await link(runPath, hardLink);
    const before = await readFile(hardLink, 'utf8');
    await expectUiError(
      saveUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        runId: 'run-01J',
        state: { ...created, phase: 'stage1' },
        expectedRev: 1,
      }),
      'UNSAFE_PATH',
      2,
    );
    expect(await readFile(hardLink, 'utf8')).toBe(before);
    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' }),
      'UNSAFE_PATH',
      2,
    );
  });

  it('rejects symlinked quarantine directories when isolating a corrupt record', async () => {
    const repo = await makeTempDir();
    const outside = await makeOutsideDir();
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    await mkdir(path.dirname(runPath), { recursive: true });
    await writeFile(runPath, '{broken', 'utf8');
    const quarantineParent = path.join(repo, '.copilot-deliver', 'state', 'ui-v1', 'quarantine');
    await mkdir(quarantineParent, { recursive: true });
    await symlink(outside, path.join(quarantineParent, SCOPE));
    await expectUiError(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' }),
      'STATE_DIR_SYMLINK',
      2,
    );
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(runPath, 'utf8')).toBe('{broken');
  });

  it('creates run records with owner-only permissions and no leftover temp files', async () => {
    const repo = await makeTempDir();
    const created = await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(),
    });
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    expect(created.runId).toBe('run-01J');
    if (process.platform !== 'win32') {
      const info = await stat(runPath);
      expect(info.mode & 0o777).toBe(0o600);
    }
    const scopeEntries = await readdir(uiScopeDir(repo, STATE_DIR, SCOPE));
    expect(scopeEntries.filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });
});
