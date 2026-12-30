import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_SIGNALS_DIR,
  type StageNumber,
  StageNumberSchema,
  type StopSignalPayload,
  StopSignalSchema,
  assertSafeRunId,
  getStopSignalPath,
} from '../core/checkpoint-schema.js';
import { DEFAULT_RUNNER_CONFIG } from '../core/config.js';
import { listRunStates } from '../core/run-state.js';
import { readOptionalStdin } from './stdin.js';

export {
  DEFAULT_SIGNALS_DIR,
  StopSignalSchema,
  getStopSignalPath,
  type StopSignalPayload,
};

export interface HookStopOptions {
  cwd?: string;
  runId?: string;
  stage?: StageNumber;
  reason?: string;
  env?: NodeJS.ProcessEnv;
  stdinText?: string;
  createdAt?: string;
}

export interface HookStopResult {
  ok: true;
  skipped: boolean;
  path?: string;
  signal?: StopSignalPayload;
  reason?: string;
}

async function resolveMainRepoRootIfWorktree(cwd: string): Promise<string | null> {
  const dotGitPath = path.join(cwd, '.git');
  let raw: string;
  try {
    raw = await readFile(dotGitPath, 'utf8');
  } catch {
    return null;
  }

  const match = /^gitdir:\s*(.+)$/im.exec(raw);
  if (!match || !match[1]) {
    return null;
  }
  const gitDir = path.resolve(cwd, match[1].trim());
  const normalized = gitDir.replaceAll('\\', '/');
  const marker = '/.git/worktrees/';
  const index = normalized.indexOf(marker);
  if (index === -1) {
    return null;
  }
  return path.resolve(normalized.slice(0, index));
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

export async function resolveActiveRunId(
  cwd: string,
  explicitRunId?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (explicitRunId && explicitRunId.trim().length > 0) {
    return assertSafeRunId(explicitRunId);
  }

  const envRunId = env.COPILOT_DELIVER_RUN_ID?.trim();
  if (envRunId && envRunId.length > 0) {
    return assertSafeRunId(envRunId);
  }

  const resolvedCwd = await safeRealpath(cwd);
  const candidateRoots = [cwd];
  const mainRepoRoot = await resolveMainRepoRootIfWorktree(cwd);
  if (mainRepoRoot && path.resolve(mainRepoRoot) !== path.resolve(cwd)) {
    candidateRoots.push(mainRepoRoot);
  }

  const runningCandidates: Array<{ runId: string; updatedAt: string; matchesCwd: boolean }> = [];
  for (const root of candidateRoots) {
    let states;
    try {
      states = await listRunStates(root, DEFAULT_RUNNER_CONFIG.stateDir);
    } catch {
      continue;
    }
    for (const state of states) {
      if (state.status !== 'running') {
        continue;
      }
      const matchesCwd =
        state.worktreePath !== undefined &&
        (await safeRealpath(state.worktreePath)) === resolvedCwd;
      runningCandidates.push({
        runId: state.runId,
        updatedAt: state.updatedAt,
        matchesCwd,
      });
    }
  }

  if (runningCandidates.length === 0) {
    return null;
  }

  runningCandidates.sort((a, b) => {
    if (a.matchesCwd !== b.matchesCwd) {
      return a.matchesCwd ? -1 : 1;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const best = runningCandidates[0];
  return best ? assertSafeRunId(best.runId) : null;
}

function parseStageEnv(env: NodeJS.ProcessEnv): StageNumber | undefined {
  const raw = env.COPILOT_DELIVER_STAGE?.trim();
  if (!raw) {
    return undefined;
  }
  const num = Number.parseInt(raw, 10);
  const parsed = StageNumberSchema.safeParse(num);
  return parsed.success ? parsed.data : undefined;
}

function parseOptionalPayload(raw: string | undefined): unknown {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw.trim();
  }
}

export async function runHookStop(options: HookStopOptions = {}): Promise<HookStopResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;

  let runId: string | null;
  try {
    runId = await resolveActiveRunId(cwd, options.runId, env);
  } catch {
    return {
      ok: true,
      skipped: true,
      reason: 'Unable to resolve active runId; skipped stop signal.',
    };
  }

  if (!runId) {
    return {
      ok: true,
      skipped: true,
      reason: 'No active runner session; skipped stop signal.',
    };
  }

  const stdinText =
    options.stdinText !== undefined ? options.stdinText : await readOptionalStdin();
  const hookPayload = parseOptionalPayload(stdinText);
  const stage = options.stage ?? parseStageEnv(env);
  const createdAt = options.createdAt ?? new Date().toISOString();

  const signal: StopSignalPayload = StopSignalSchema.parse({
    version: 1,
    runId,
    ...(stage !== undefined ? { stage } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
    createdAt,
    ...(hookPayload !== undefined ? { hookPayload } : {}),
  });

  const targetPath = getStopSignalPath(cwd, runId);
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
  try {
    await writeFile(tmpPath, `${JSON.stringify(signal, null, 2)}\n`, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }

  return {
    ok: true,
    skipped: false,
    path: targetPath,
    signal,
  };
}
