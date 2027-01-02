import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { resolveCanonicalGitDir, uiLockPath, uiScopeDir } from '../../src/ui/scope.js';
import {
  acquireWorktreeLock,
  atomicWriteJson,
  createUiRunState,
  listUiRunStates,
  readFileIfExists,
} from '../../src/ui/store.js';
import {
  acquireOwnershipClaim,
  releaseOwnershipClaim,
} from '../../src/ui/store-lock-claims.js';

interface Injection {
  op: 'open' | 'rename' | 'readdir' | 'mkdir' | 'lstat' | 'rm' | 'rmdir';
  pathIncludes: string;
  code: string;
  times: number;
  used: number;
}

const mockState = vi.hoisted(() => ({
  inject: null as null | {
    op: string;
    pathIncludes: string;
    code: string;
    times: number;
    used: number;
  },
  rmTargets: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const maybeFail = (op: string, target: unknown): void => {
    const inject = mockState.inject;
    if (!inject || inject.op !== op || inject.used >= inject.times) {
      return;
    }
    const filePath = String(target);
    if (!filePath.includes(inject.pathIncludes)) {
      return;
    }
    inject.used += 1;
    const err = new Error(`${inject.code}: simulated ${op} failure`) as NodeJS.ErrnoException;
    err.code = inject.code;
    err.syscall = op;
    err.path = filePath;
    throw err;
  };
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) => {
      maybeFail('open', args[0]);
      return actual.open(...args);
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      maybeFail('rename', args[1]);
      return actual.rename(...args);
    },
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      maybeFail('readdir', args[0]);
      return actual.readdir(...(args as Parameters<typeof actual.readdir>));
    }) as typeof actual.readdir,
    mkdir: (...args: Parameters<typeof actual.mkdir>) => {
      maybeFail('mkdir', args[0]);
      return actual.mkdir(...args);
    },
    lstat: (...args: Parameters<typeof actual.lstat>) => {
      maybeFail('lstat', args[0]);
      return actual.lstat(...args);
    },
    rm: (...args: Parameters<typeof actual.rm>) => {
      mockState.rmTargets.push(String(args[0]));
      maybeFail('rm', args[0]);
      return actual.rm(...args);
    },
    rmdir: (...args: Parameters<typeof actual.rmdir>) => {
      maybeFail('rmdir', args[0]);
      return actual.rmdir(...args);
    },
  };
});

const SCOPE = 's-0123456789abcdef';
const STATE_DIR = '.copilot-deliver/state';
const WORKTREE_KEY = 'w-0123456789abcdef';

const tempDirs: string[] = [];
const commandRunner = new NodeCommandRunner();

afterEach(async () => {
  mockState.inject = null;
  mockState.rmTargets.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function inject(injection: Omit<Injection, 'used'>): Injection {
  const state: Injection = { ...injection, used: 0 };
  mockState.inject = state;
  return state;
}

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-io-errors-'));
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

async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const uiErr = err as UiProtocolError;
    expect(uiErr.reasonCode).toBe(reasonCode);
    return uiErr;
  }
  throw new Error(`expected UiProtocolError with ${reasonCode}`);
}

describe('unexpected io failures fail closed with an explicit ui error', () => {
  it('maps an invalid-argument open failure to IO_ERROR instead of a raw node error', async () => {
    const repo = await makeTempDir();
    const dir = path.join(repo, 'state');
    const target = path.join(dir, 'record.json');
    await mkdir(dir, { recursive: true });
    await writeFile(target, 'x', 'utf8');
    const injection = inject({ op: 'open', pathIncludes: 'record.json', code: 'EINVAL', times: 5 });

    const err = await expectUiError(
      readFileIfExists(target, { rootDir: repo, label: 'ui record' }),
      'IO_ERROR',
    );
    expect(err.exitCode).toBe(1);
    expect(injection.used).toBe(1);
  });

  it('maps an invalid-argument temp file failure to IO_ERROR and leaves no temp file', async () => {
    const repo = await makeTempDir();
    const dir = path.join(repo, 'state');
    const target = path.join(dir, 'record.json');
    inject({ op: 'open', pathIncludes: '.tmp-', code: 'EINVAL', times: 5 });

    const err = await expectUiError(
      atomicWriteJson(target, { ok: true }, { rootDir: repo, label: 'ui record' }),
      'IO_ERROR',
    );
    expect(err.exitCode).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it('maps a rename failure that is not a race to IO_ERROR', async () => {
    const repo = await makeTempDir();
    const dir = path.join(repo, 'state');
    const target = path.join(dir, 'record.json');
    inject({ op: 'rename', pathIncludes: 'record.json', code: 'EACCES', times: 5 });

    await expectUiError(
      atomicWriteJson(target, { ok: true }, { rootDir: repo, label: 'ui record' }),
      'IO_ERROR',
    );
    expect(await readdir(dir)).toEqual([]);
  });

  it('maps an enumeration failure to IO_ERROR', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed('run-a'),
    });
    const injection = inject({ op: 'readdir', pathIncludes: SCOPE, code: 'EIO', times: 5 });

    await expectUiError(
      listUiRunStates({ repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE }),
      'IO_ERROR',
    );
    expect(injection.used).toBe(1);
    mockState.inject = null;
    expect(await readdir(uiScopeDir(repo, STATE_DIR, SCOPE))).toEqual(['run-a.json']);
  });

  it('retries a temp file name collision without removing the colliding file', async () => {
    const repo = await makeTempDir();
    const dir = path.join(repo, 'state');
    const target = path.join(dir, 'record.json');
    await mkdir(dir, { recursive: true });
    const injection = inject({ op: 'open', pathIncludes: '.tmp-', code: 'EEXIST', times: 1 });

    await atomicWriteJson(target, { ok: true }, { rootDir: repo, label: 'ui record' });
    expect(injection.used).toBe(1);
    // The colliding temp file belongs to another writer, so the failed open must not rm it.
    expect(mockState.rmTargets.filter((name) => path.basename(name).startsWith('.tmp-'))).toEqual([]);
    mockState.inject = null;
    expect(await readdir(dir)).toEqual(['record.json']);
  });
});

describe('ownership claims retry only for directory and temp file races', () => {
  it('retries when the claims directory or temp file disappears', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    const injection = inject({ op: 'open', pathIncludes: '.tmp-', code: 'ENOENT', times: 1 });

    const claim = await acquireOwnershipClaim(gitDir, lockPath, {
      retryDelayMs: 1,
      maxAttempts: 4,
    });
    expect(claim.instance.length).toBeGreaterThan(0);
    expect(injection.used).toBe(1);
    await releaseOwnershipClaim(gitDir, claim);
  });

  it('retries when a claim temp file vanishes before rename', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    const injection = inject({ op: 'rename', pathIncludes: '.claim', code: 'ENOENT', times: 1 });

    const claim = await acquireOwnershipClaim(gitDir, lockPath, {
      retryDelayMs: 1,
      maxAttempts: 4,
    });
    expect(claim.instance.length).toBeGreaterThan(0);
    expect(injection.used).toBe(1);
    await releaseOwnershipClaim(gitDir, claim);
  });

  it('fails closed when enumerating claims hits a non-race io failure', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    const injection = inject({ op: 'readdir', pathIncludes: '.claims', code: 'EIO', times: 50 });

    const err = await expectUiError(
      acquireOwnershipClaim(gitDir, lockPath, { retryDelayMs: 1, maxAttempts: 8 }),
      'LOCK_CONFLICT',
    );
    expect(err.exitCode).toBe(2);
    // Non-race failures fail closed on the first attempt instead of spinning.
    expect(injection.used).toBe(1);
    mockState.inject = null;
    expect(await readdir(`${lockPath}.claims`).catch(() => [])).toEqual([]);
  });

  it('does not retry an invalid-argument failure and fails closed as a lock conflict', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    const injection = inject({ op: 'open', pathIncludes: '.tmp-', code: 'EINVAL', times: 50 });

    const err = await expectUiError(
      acquireOwnershipClaim(gitDir, lockPath, { retryDelayMs: 1, maxAttempts: 8 }),
      'LOCK_CONFLICT',
    );
    expect(err.exitCode).toBe(2);
    // No retry: the very first attempt fails closed.
    expect(injection.used).toBe(1);
    await expect(readdir(path.dirname(lockPath)).catch(() => [])).resolves.not.toContain(
      path.basename(lockPath),
    );
  });

  it('does not retry a permission failure', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    const injection = inject({ op: 'open', pathIncludes: '.tmp-', code: 'EACCES', times: 50 });

    await expectUiError(
      acquireOwnershipClaim(gitDir, lockPath, { retryDelayMs: 1, maxAttempts: 8 }),
      'LOCK_CONFLICT',
    );
    expect(injection.used).toBe(1);
  });
});

describe('worktree lock keeps failing closed on unexpected io failures', () => {
  it('maps an invalid-argument failure while reading the lock to a lock conflict', async () => {
    const repo = await makeTempRepo();
    const gitDir = await resolveCanonicalGitDir(repo);
    const lockPath = uiLockPath(gitDir);
    await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      now: 1_000_000,
    });
    inject({ op: 'open', pathIncludes: path.basename(lockPath), code: 'EINVAL', times: 50 });

    const err = await expectUiError(
      acquireWorktreeLock({
        repoRoot: repo,
        stateDir: STATE_DIR,
        worktreeKey: WORKTREE_KEY,
        now: 1_010_000,
      }),
      'LOCK_CONFLICT',
    );
    expect(err.exitCode).toBe(2);
    mockState.inject = null;
    // The published lock is untouched by the failed attempt.
    expect(await readFileIfExists(lockPath, { rootDir: gitDir, label: 'worktree lock' })).not.toBeNull();
  });
});
