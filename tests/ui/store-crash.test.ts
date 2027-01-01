import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  resolveCanonicalGitDir,
  uiLockPath,
  uiRunFilePath,
  uiRunQuarantineMarkerPath,
} from '../../src/ui/scope.js';
import {
  WorktreeLockSchema,
  acquireWorktreeLock,
  createUiRunState,
  loadUiRunState,
  readQuarantineMarker,
} from '../../src/ui/store.js';

const mockState = vi.hoisted(() => ({
  failRename: null as null | ((src: string, dest: string) => boolean),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: async (
      src: Parameters<typeof actual.rename>[0],
      dest: Parameters<typeof actual.rename>[1],
    ): Promise<void> => {
      if (mockState.failRename?.(String(src), String(dest))) {
        throw new Error('simulated crash');
      }
      return actual.rename(src, dest);
    },
  };
});

const SCOPE = 's-0123456789abcdef';
const STATE_DIR = '.copilot-deliver/state';
const WORKTREE_KEY = 'w-0123456789abcdef';
const tempDirs: string[] = [];
const commandRunner = new NodeCommandRunner();

afterEach(async () => {
  mockState.failRename = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-crash-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

async function makeTempRepo(): Promise<string> {
  const repo = await makeTempDir();
  const result = await commandRunner.run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
  return repo;
}

describe('crash injection for atomic publication and quarantine', () => {
  it('does not publish an empty worktree lock when publish is interrupted', async () => {
    const repo = await makeTempRepo();
    const lockPath = uiLockPath(await resolveCanonicalGitDir(repo));
    mockState.failRename = (_src, dest) => path.resolve(dest) === lockPath;
    await expect(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_000_000,
      }),
    ).rejects.toThrow('simulated crash');
    mockState.failRename = null;

    let raw: string | null = null;
    try {
      raw = await readFileOrNull(lockPath);
    } catch {
      raw = null;
    }
    if (raw !== null) {
      expect(WorktreeLockSchema.safeParse(JSON.parse(raw)).success).toBe(true);
    }
    const acquired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      now: 1_000_000,
    });
    expect(acquired.path).toBe(lockPath);
    expect(WorktreeLockSchema.safeParse(JSON.parse(await readFileOrNull(lockPath) ?? '{}')).success).toBe(true);
    expect((await readdir(path.dirname(lockPath))).filter((name) => name.includes('.claims'))).toEqual([]);
  });

  it('publishes the quarantine marker before moving a corrupt record and refuses re-creation', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: {
        runId: 'run-01J',
        slug: 'order-export',
        input: 'docs/specs/order-export.md',
        origin: 'ui_trusted',
        specDigest: { path: 'docs/specs/order-export.md', sha256: 'a'.repeat(64) },
        now: '2027-01-01T00:00:00.000Z',
      },
    });
    const runPath = uiRunFilePath(repo, STATE_DIR, SCOPE, 'run-01J');
    await writeFile(runPath, '{broken', 'utf8');
    mockState.failRename = (src) => path.resolve(src) === runPath;
    await expect(
      loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' }),
    ).rejects.toThrow('simulated crash');
    mockState.failRename = null;

    const markerPath = uiRunQuarantineMarkerPath(repo, STATE_DIR, SCOPE, 'run-01J');
    const marker = await readQuarantineMarker(markerPath, { rootDir: repo });
    expect(marker?.reason).toBe('CORRUPT_RECORD');
    expect(await readFileOrNull(runPath)).toBe('{broken');
    try {
      await loadUiRunState({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: 'run-01J' });
      throw new Error('expected QUARANTINED_RECORD');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('QUARANTINED_RECORD');
    }
    try {
      await createUiRunState({
        repoRoot: repo,
        stateDir: STATE_DIR,
        scope: SCOPE,
        seed: {
          runId: 'run-01J',
          slug: 'order-export',
          input: 'docs/specs/order-export.md',
          origin: 'ui_trusted',
          specDigest: { path: 'docs/specs/order-export.md', sha256: 'a'.repeat(64) },
        },
      });
      throw new Error('expected QUARANTINED_RECORD');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      expect((err as UiProtocolError).reasonCode).toBe('QUARANTINED_RECORD');
    }
  });
});

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}
