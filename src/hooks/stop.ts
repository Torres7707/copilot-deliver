import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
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
import { DEFAULT_CONFIG_FILENAME, DEFAULT_RUNNER_CONFIG, loadConfig } from '../core/config.js';
import { markDiagnosticErrorRecorded, recordDiagnosticEvent } from '../core/diagnostics.js';
import { type RunStage, listRunStates } from '../core/run-state.js';
import { readOptionalStdin } from './stdin.js';
import { parseHookEventName } from './pre-tool/ui-policy.js';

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

interface ResolvedActiveSession {
  runId: string;
  targetCwd: string;
  stage?: StageNumber;
}

function runStageToNumber(stage: RunStage): StageNumber {
  switch (stage) {
    case 'stage-0-disambiguate':
      return 0;
    case 'stage-1-contract-tests':
      return 1;
    case 'stage-2-implement':
      return 2;
    case 'stage-3-verify':
      return 3;
  }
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

async function loadStateDir(candidateRoots: readonly string[]): Promise<string> {
  for (const root of candidateRoots) {
    const configPath = path.join(root, DEFAULT_CONFIG_FILENAME);
    try {
      await access(configPath);
      const config = await loadConfig(root);
      return config.runner.stateDir;
    } catch {
      // Try next root or default.
    }
  }
  return DEFAULT_RUNNER_CONFIG.stateDir;
}

async function resolveActiveSession(
  cwd: string,
  explicitRunId?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedActiveSession | null> {
  if (explicitRunId && explicitRunId.trim().length > 0) {
    return {
      runId: assertSafeRunId(explicitRunId),
      targetCwd: cwd,
    };
  }

  const envRunId = env.COPILOT_DELIVER_RUN_ID?.trim();
  if (envRunId && envRunId.length > 0) {
    return {
      runId: assertSafeRunId(envRunId),
      targetCwd: cwd,
    };
  }

  const resolvedCwd = await safeRealpath(cwd);
  const candidateRoots = [cwd];
  const mainRepoRoot = await resolveMainRepoRootIfWorktree(cwd);
  if (mainRepoRoot && path.resolve(mainRepoRoot) !== path.resolve(cwd)) {
    candidateRoots.push(mainRepoRoot);
  }

  const stateDir = await loadStateDir(candidateRoots);
  const matchingCandidates: Array<{
    runId: string;
    worktreePath: string;
    stage: StageNumber;
    updatedAt: string;
  }> = [];

  for (const root of candidateRoots) {
    let states;
    try {
      states = await listRunStates(root, stateDir);
    } catch {
      continue;
    }
    for (const state of states) {
      if (state.status !== 'running' || state.worktreePath === undefined) {
        continue;
      }
      if ((await safeRealpath(state.worktreePath)) !== resolvedCwd) {
        continue;
      }
      matchingCandidates.push({
        runId: state.runId,
        worktreePath: state.worktreePath,
        stage: runStageToNumber(state.stage),
        updatedAt: state.updatedAt,
      });
    }
  }

  if (matchingCandidates.length === 0) {
    return null;
  }

  matchingCandidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const best = matchingCandidates[0];
  if (!best) {
    return null;
  }

  return {
    runId: assertSafeRunId(best.runId),
    targetCwd: best.worktreePath,
    stage: best.stage,
  };
}

export async function resolveActiveRunId(
  cwd: string,
  explicitRunId?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const session = await resolveActiveSession(cwd, explicitRunId, env);
  return session?.runId ?? null;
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

/**
 * A UI/host Stop event is never handed to the old Runner.
 *
 * The legacy Runner stop payload is `{"event":"stop"}` and must keep writing the Runner stop
 * signal, so only an explicit host event key (`hook_event_name` / `hookEventName` /
 * `HookEventName`), or an `event` marker that is not the legacy lowercase `stop`, counts as a
 * UI/host Stop event.
 */
function isUiOriginatedStopPayload(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  const hasHostEventKey =
    Object.hasOwn(record, 'hook_event_name') ||
    Object.hasOwn(record, 'hookEventName') ||
    Object.hasOwn(record, 'HookEventName');
  if (!hasHostEventKey) {
    const legacyValue = record.event ?? record.eventName;
    if (legacyValue === undefined) {
      return false;
    }
    if (typeof legacyValue === 'string' && legacyValue.trim().toLowerCase() === 'stop') {
      return false;
    }
  }
  const event = parseHookEventName(payload);
  return event === 'stop' || event === 'agentStop';
}

export async function runHookStop(options: HookStopOptions = {}): Promise<HookStopResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;

  // UI/Agent Host Stop events are never handed to the old Runner. The payload is inspected
  // before any Runner state is resolved, so a UI session's Stop can never write a Runner stop
  // signal even when the worktree also has a Runner state record. Legacy Runner stop payloads
  // (no host event name) keep their original behavior.
  const stdinText =
    options.stdinText !== undefined ? options.stdinText : await readOptionalStdin();
  const hookPayload = parseOptionalPayload(stdinText);
  if (isUiOriginatedStopPayload(hookPayload)) {
    return {
      ok: true,
      skipped: true,
      reason: 'UI/agent Stop event is not handed to the Runner; skipped stop signal.',
    };
  }

  let session: ResolvedActiveSession | null;
  try {
    session = await resolveActiveSession(cwd, options.runId, env);
  } catch (err) {
    await recordDiagnosticEvent({
      cwd,
      level: 'error',
      event: 'hook-stop.error',
      command: 'hook-stop',
      argv: ['hook-stop'],
      error: err,
      summary: 'Unable to resolve active runId; skipped stop signal.',
    });
    return {
      ok: true,
      skipped: true,
      reason: 'Unable to resolve active runId; skipped stop signal.',
    };
  }

  if (!session) {
    return {
      ok: true,
      skipped: true,
      reason: 'No active runner session for this worktree; skipped stop signal.',
    };
  }

  const stage = options.stage ?? parseStageEnv(env) ?? session.stage;
  const createdAt = options.createdAt ?? new Date().toISOString();

  const signal: StopSignalPayload = StopSignalSchema.parse({
    version: 1,
    runId: session.runId,
    ...(stage !== undefined ? { stage } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
    createdAt,
    ...(hookPayload !== undefined ? { hookPayload } : {}),
  });

  const targetPath = getStopSignalPath(session.targetCwd, session.runId);
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmpPath, `${JSON.stringify(signal, null, 2)}\n`, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    await recordDiagnosticEvent({
      cwd,
      level: 'error',
      event: 'hook-stop.error',
      command: 'hook-stop',
      argv: ['hook-stop'],
      runId: session.runId,
      error: err,
      summary: 'Failed to write stop signal.',
    });
    markDiagnosticErrorRecorded(err);
    throw err;
  }

  return {
    ok: true,
    skipped: false,
    path: targetPath,
    signal,
  };
}
