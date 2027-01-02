import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { resolveCanonicalGitDir, uiLockPath } from '../../src/ui/scope.js';
import { WorktreeLockSchema, acquireWorktreeLock } from '../../src/ui/store.js';

const SCOPE_STATE_DIR = '.copilot-deliver/state';
const STATE_DIR = SCOPE_STATE_DIR;
const WORKTREE_KEY = 'w-0123456789abcdef';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tempDirs: string[] = [];
const commandRunner = new NodeCommandRunner();

const WORKER_SOURCE = `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.endsWith('.js') && context.parentURL) {
        try {
          return nextResolve(specifier.slice(0, -3) + '.ts', context);
        } catch {}
      }
      throw err;
    }
  },
});
const config = JSON.parse(process.env.LOCK_WORKER_CONFIG ?? '{}');
const store = await import(config.storeUrl);
const protocol = await import(config.protocolUrl);
process.send?.({ type: 'ready' });
await new Promise((resolve) => {
  process.once('message', (message) => {
    if (message === 'go') resolve();
  });
});
let payload;
try {
  const result = await store.acquireWorktreeLock(config.options);
  payload = { type: 'result', ok: true, instance: result.record.instance, path: result.path };
} catch (err) {
  payload = {
    type: 'result',
    ok: false,
    isUiProtocolError: err instanceof protocol.UiProtocolError,
    reasonCode: err?.reasonCode,
    exitCode: err?.exitCode,
    message: String(err?.message ?? err),
  };
}
await new Promise((resolve) => {
  if (!process.send) {
    resolve();
    return;
  }
  process.send(payload, () => resolve());
});
process.disconnect?.();
`;

interface WorkerResult {
  type: 'result';
  ok: boolean;
  instance?: string;
  path?: string;
  isUiProtocolError?: boolean;
  reasonCode?: string;
  exitCode?: number;
  message?: string;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-lock-process-'));
  const repo = await realpath(raw);
  tempDirs.push(repo);
  const result = await commandRunner.run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
  return repo;
}

async function getDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const deadPid = child.pid;
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', () => resolve());
  });
  if (!deadPid) {
    throw new Error('missing dead pid');
  }
  return deadPid;
}

async function raceLockProcesses(
  count: number,
  options: Record<string, unknown>,
): Promise<WorkerResult[]> {
  const storeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/ui/store.ts')).href;
  const protocolUrl = pathToFileURL(path.join(REPO_ROOT, 'src/ui/protocol.ts')).href;
  const children: ChildProcess[] = [];
  const readyPromises: Promise<void>[] = [];
  const resultPromises: Promise<WorkerResult>[] = [];
  for (let index = 0; index < count; index += 1) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', WORKER_SOURCE], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        LOCK_WORKER_CONFIG: JSON.stringify({ storeUrl, protocolUrl, options }),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    let ready = false;
    readyPromises.push(
      new Promise<void>((resolve, reject) => {
        child.on('message', (raw: unknown) => {
          if ((raw as { type?: string }).type === 'ready') {
            ready = true;
            resolve();
          }
        });
        child.once('error', reject);
        child.once('exit', (code, signal) => {
          if (!ready) {
            reject(
              new Error(
                `worker exited before ready code=${String(code)} signal=${String(signal)} stderr=${stderr}`,
              ),
            );
          }
        });
      }),
    );
    let finished = false;
    resultPromises.push(
      new Promise<WorkerResult>((resolve, reject) => {
        child.on('message', (raw: unknown) => {
          const message = raw as WorkerResult;
          if (message.type === 'result') {
            finished = true;
            resolve(message);
          }
        });
        child.once('error', reject);
        child.once('exit', (code, signal) => {
          if (!finished) {
            reject(
              new Error(
                `worker exited before result code=${String(code)} signal=${String(signal)} stderr=${stderr}`,
              ),
            );
          }
        });
      }),
    );
  }
  await Promise.all(readyPromises);
  for (const child of children) {
    child.send('go');
  }
  try {
    return await Promise.all(resultPromises);
  } finally {
    for (const child of children) {
      if (child.connected) {
        child.disconnect();
      }
    }
  }
}

async function assertClaimsAndTempClean(repo: string): Promise<void> {
  const lockPath = uiLockPath(await resolveCanonicalGitDir(repo));
  const entries = await readdir(path.dirname(lockPath));
  expect(entries.filter((name) => name.includes('.claims') || name.startsWith('.tmp-'))).toEqual(
    [],
  );
}

describe('worktree lock serializes real OS processes', () => {
  it('grants exactly one fresh acquisition across concurrent processes', async () => {
    const repo = await makeTempRepo();
    const results = await raceLockProcesses(3, {
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 5000,
      now: 1_000_000,
    });
    const winners = results.filter((result) => result.ok);
    const losers = results.filter((result) => !result.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(2);
    for (const loser of losers) {
      expect(loser.isUiProtocolError).toBe(true);
      expect(loser.reasonCode).toBe('LOCK_CONFLICT');
      expect(loser.exitCode).toBe(2);
    }
    const lockPath = uiLockPath(await resolveCanonicalGitDir(repo));
    const record = WorktreeLockSchema.parse(
      JSON.parse(await readFile(lockPath, 'utf8')) as unknown,
    );
    expect(record.instance).toBe(winners[0]?.instance);
    await assertClaimsAndTempClean(repo);
  }, 20_000);

  it('grants exactly one expired takeover across concurrent processes', async () => {
    const repo = await makeTempRepo();
    const deadPid = await getDeadPid();
    const expired = await acquireWorktreeLock({
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      pid: deadPid,
      host: os.hostname(),
      ttlMs: 1000,
      now: 2_000_000,
    });
    const results = await raceLockProcesses(3, {
      repoRoot: repo,
      stateDir: STATE_DIR,
      worktreeKey: WORKTREE_KEY,
      ttlMs: 5000,
      now: 2_010_000,
    });
    const winners = results.filter((result) => result.ok);
    const losers = results.filter((result) => !result.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(2);
    for (const loser of losers) {
      expect(loser.isUiProtocolError).toBe(true);
      expect(loser.reasonCode).toBe('LOCK_CONFLICT');
      expect(loser.exitCode).toBe(2);
    }
    const lockPath = uiLockPath(await resolveCanonicalGitDir(repo));
    const record = WorktreeLockSchema.parse(
      JSON.parse(await readFile(lockPath, 'utf8')) as unknown,
    );
    expect(record.instance).toBe(winners[0]?.instance);
    expect(record.instance).not.toBe(expired.record.instance);
    await assertClaimsAndTempClean(repo);
  }, 20_000);
});
