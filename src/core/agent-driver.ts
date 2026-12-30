import { readFile, rm } from 'node:fs/promises';
import {
  StageCheckpointSchema,
  type StageCheckpointPayload,
  type StageNumber,
  StopSignalSchema,
  type StopSignalPayload,
  getStageCheckpointPath,
  getStopSignalPath,
} from './checkpoint-schema.js';
import { DEFAULT_VSCODE_RUNNER_CONFIG, type DriverType } from './config.js';
import { type CommandRunner, NodeCommandRunner } from './exec.js';

export type AgentDriverKind = DriverType;
export type AgentSignalSource = 'checkpoint' | 'hook-stop' | 'both' | 'stdout';

export interface AgentInvocationOptions {
  prompt: string;
  cwd: string;
  mode?: 'ask' | 'edit' | 'agent' | string;
  addFiles?: string[];
  agent?: string;
  model?: string;
  allowTools?: string[];
  denyTools?: string[];
  resumeSessionId?: string;
  runId?: string;
  stage?: StageNumber;
  reuseWindow?: boolean;
  newWindow?: boolean;
  profile?: string;
  silent?: boolean;
  timeoutMs?: number;
  signalTimeoutMs?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  stopGraceMs?: number;
  onHeartbeat?: (elapsedMs: number) => void;
  env?: NodeJS.ProcessEnv;
}

export interface AgentInvocationResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  sessionId?: string;
  durationMs: number;
  command: string;
  args: string[];
  signalSource?: AgentSignalSource;
  checkpoint?: StageCheckpointPayload;
}

export interface AgentDriver {
  readonly kind: AgentDriverKind;
  invoke(options: AgentInvocationOptions): Promise<AgentInvocationResult>;
  isAvailable(): Promise<boolean>;
}

export interface VsCodeAgentDriverConfig {
  executable?: string;
  profile?: string;
  reuseWindow?: boolean;
  stageTimeoutSeconds?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  stopGraceMs?: number;
}

export interface CodeOpenArgsOptions {
  reuseWindow?: boolean;
  newWindow?: boolean;
  profile?: string;
}

const DEFAULT_STOP_GRACE_MS = 1500;
const SIGNAL_CLOCK_SKEW_MS = 50;

const SESSION_ID_PATTERNS: readonly RegExp[] = [
  /session[_\s-]?id["']?\s*[:=]\s*["']?([A-Za-z0-9._:-]+)["']?/i,
  /--resume=([A-Za-z0-9._:-]+)/,
];

function extractSessionId(stdout: string, stderr: string): string | undefined {
  const combined = `${stdout}\n${stderr}`;
  for (const pattern of SESSION_ID_PATTERNS) {
    const match = pattern.exec(combined);
    if (match && match[1]) {
      return match[1];
    }
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isFreshTimestamp(createdAt: string, dispatchedAt: number): boolean {
  const parsed = Date.parse(createdAt);
  if (Number.isNaN(parsed)) {
    return false;
  }
  return parsed >= dispatchedAt - SIGNAL_CLOCK_SKEW_MS;
}

async function readFreshCheckpoint(
  filePath: string,
  runId: string,
  stage: StageNumber,
  dispatchedAt: number,
): Promise<StageCheckpointPayload | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return null;
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }

  const parsed = StageCheckpointSchema.safeParse(json);
  if (!parsed.success) {
    return null;
  }
  const payload = parsed.data;
  if (payload.runId !== runId || payload.stage !== stage) {
    return null;
  }
  if (!isFreshTimestamp(payload.createdAt, dispatchedAt)) {
    return null;
  }
  return payload;
}

async function readFreshStopSignal(
  filePath: string,
  runId: string,
  dispatchedAt: number,
  expectedStage?: StageNumber,
): Promise<StopSignalPayload | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return null;
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }

  const parsed = StopSignalSchema.safeParse(json);
  if (!parsed.success) {
    return null;
  }
  const payload = parsed.data;
  if (payload.runId !== runId) {
    return null;
  }
  if (expectedStage !== undefined && payload.stage !== undefined && payload.stage !== expectedStage) {
    return null;
  }
  if (!isFreshTimestamp(payload.createdAt, dispatchedAt)) {
    return null;
  }
  return payload;
}

export function buildCodeOpenArgs(
  worktreePath: string,
  opts: CodeOpenArgsOptions = {},
): string[] {
  const args: string[] = [];
  if (opts.reuseWindow) {
    args.push('-r');
  } else if (opts.newWindow) {
    args.push('-n');
  }
  if (opts.profile) {
    args.push('--profile', opts.profile);
  }
  args.push(worktreePath);
  return args;
}

export function buildCodeChatArgs(options: AgentInvocationOptions): string[] {
  const mode = options.mode ?? options.agent ?? 'agent';
  const args: string[] = ['chat', '-m', mode];

  if (options.addFiles) {
    for (const file of options.addFiles) {
      args.push('-a', file);
    }
  }

  if (options.reuseWindow) {
    args.push('-r');
  } else if (options.newWindow) {
    args.push('-n');
  }

  if (options.profile) {
    args.push('--profile', options.profile);
  }

  args.push('-');
  return args;
}

export class VsCodeAgentDriver implements AgentDriver {
  readonly kind: AgentDriverKind = 'vscode-agent';
  private readonly runner: CommandRunner;
  private readonly executable: string;
  private readonly profile?: string;
  private readonly reuseWindow: boolean;
  private readonly stageTimeoutSeconds: number;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly stopGraceMs: number;

  constructor(
    runner: CommandRunner = new NodeCommandRunner(),
    config: VsCodeAgentDriverConfig = {},
  ) {
    this.runner = runner;
    this.executable = config.executable ?? DEFAULT_VSCODE_RUNNER_CONFIG.executable;
    this.profile = config.profile;
    this.reuseWindow = config.reuseWindow ?? DEFAULT_VSCODE_RUNNER_CONFIG.reuseWindow;
    this.stageTimeoutSeconds =
      config.stageTimeoutSeconds ?? DEFAULT_VSCODE_RUNNER_CONFIG.stageTimeoutSeconds;
    this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_VSCODE_RUNNER_CONFIG.pollIntervalMs;
    this.heartbeatIntervalMs =
      config.heartbeatIntervalMs ?? DEFAULT_VSCODE_RUNNER_CONFIG.heartbeatIntervalMs;
    this.stopGraceMs = config.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  }

  async isAvailable(): Promise<boolean> {
    const versionResult = await this.runner.run(this.executable, ['--version']);
    if (versionResult.exitCode !== 0) {
      return false;
    }
    const helpResult = await this.runner.run(this.executable, ['chat', '--help']);
    return helpResult.exitCode === 0 && helpResult.stdout.includes('--mode');
  }

  async invoke(options: AgentInvocationOptions): Promise<AgentInvocationResult> {
    const startMs = Date.now();
    const runId = options.runId;
    const stage = options.stage;
    const checkpointPath =
      runId !== undefined && stage !== undefined
        ? getStageCheckpointPath(options.cwd, runId, stage)
        : undefined;
    const stopSignalPath =
      runId !== undefined ? getStopSignalPath(options.cwd, runId) : undefined;

    if (checkpointPath) {
      await rm(checkpointPath, { force: true }).catch(() => undefined);
    }
    if (stopSignalPath) {
      await rm(stopSignalPath, { force: true }).catch(() => undefined);
    }

    const dispatchedAt = Date.now();
    const effectiveNewWindow = options.newWindow === true;
    const effectiveReuseWindow = effectiveNewWindow
      ? false
      : (options.reuseWindow ?? this.reuseWindow);
    const effectiveProfile = options.profile ?? this.profile;

    const dispatchEnv: NodeJS.ProcessEnv = {
      ...options.env,
      ...(runId !== undefined ? { COPILOT_DELIVER_RUN_ID: runId } : {}),
      ...(stage !== undefined ? { COPILOT_DELIVER_STAGE: String(stage) } : {}),
    };

    const openArgs = buildCodeOpenArgs(options.cwd, {
      reuseWindow: effectiveReuseWindow,
      newWindow: effectiveNewWindow,
      profile: effectiveProfile,
    });
    const openResult = await this.runner.run(this.executable, openArgs, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      env: dispatchEnv,
    });
    if (openResult.exitCode !== 0) {
      return {
        exitCode: openResult.exitCode,
        stdout: openResult.stdout,
        stderr: openResult.stderr,
        sessionId: options.resumeSessionId,
        durationMs: Date.now() - startMs,
        command: this.executable,
        args: openArgs,
        signalSource: 'stdout',
      };
    }

    const chatArgs = buildCodeChatArgs({
      ...options,
      reuseWindow: effectiveReuseWindow,
      newWindow: effectiveNewWindow,
      profile: effectiveProfile,
    });
    const chatResult = await this.runner.run(this.executable, chatArgs, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      input: options.prompt,
      env: dispatchEnv,
    });
    if (chatResult.exitCode !== 0) {
      return {
        exitCode: chatResult.exitCode,
        stdout: chatResult.stdout,
        stderr: chatResult.stderr,
        sessionId: options.resumeSessionId,
        durationMs: Date.now() - startMs,
        command: this.executable,
        args: chatArgs,
        signalSource: 'stdout',
      };
    }

    if (runId === undefined) {
      return {
        exitCode: chatResult.exitCode,
        stdout: chatResult.stdout,
        stderr: chatResult.stderr,
        sessionId: extractSessionId(chatResult.stdout, chatResult.stderr) ?? options.resumeSessionId,
        durationMs: Date.now() - startMs,
        command: this.executable,
        args: chatArgs,
        signalSource: 'stdout',
      };
    }

    const signalTimeoutMs =
      options.signalTimeoutMs ?? options.timeoutMs ?? this.stageTimeoutSeconds * 1000;
    const pollIntervalMs = Math.max(5, options.pollIntervalMs ?? this.pollIntervalMs);
    const heartbeatIntervalMs = Math.max(
      10,
      options.heartbeatIntervalMs ?? this.heartbeatIntervalMs,
    );
    const stopGraceMs = Math.max(0, options.stopGraceMs ?? this.stopGraceMs);

    let lastHeartbeatAt = Date.now();
    let stopSignal: StopSignalPayload | null = null;
    let stopDetectedAt: number | undefined;

    while (true) {
      const now = Date.now();
      const elapsedMs = now - dispatchedAt;

      if (checkpointPath && stage !== undefined) {
        const checkpoint = await readFreshCheckpoint(checkpointPath, runId, stage, dispatchedAt);
        if (checkpoint) {
          const maybeStop = stopSignal ?? (stopSignalPath
            ? await readFreshStopSignal(stopSignalPath, runId, dispatchedAt, stage)
            : null);
          return {
            exitCode: 0,
            stdout: JSON.stringify(checkpoint),
            stderr: chatResult.stderr,
            sessionId: options.resumeSessionId,
            durationMs: Date.now() - startMs,
            command: this.executable,
            args: chatArgs,
            signalSource: maybeStop ? 'both' : 'checkpoint',
            checkpoint,
          };
        }
      }

      if (!stopSignal && stopSignalPath) {
        stopSignal = await readFreshStopSignal(stopSignalPath, runId, dispatchedAt, stage);
        if (stopSignal) {
          stopDetectedAt = Date.now();
        }
      }

      if (stopSignal && stopDetectedAt !== undefined) {
        const graceElapsed = Date.now() - stopDetectedAt;
        if (!checkpointPath || graceElapsed >= stopGraceMs) {
          if (checkpointPath && stage !== undefined) {
            const finalCheckpoint = await readFreshCheckpoint(
              checkpointPath,
              runId,
              stage,
              dispatchedAt,
            );
            if (finalCheckpoint) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(finalCheckpoint),
                stderr: chatResult.stderr,
                sessionId: options.resumeSessionId,
                durationMs: Date.now() - startMs,
                command: this.executable,
                args: chatArgs,
                signalSource: 'both',
                checkpoint: finalCheckpoint,
              };
            }
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify(stopSignal),
            stderr: chatResult.stderr,
            sessionId: options.resumeSessionId,
            durationMs: Date.now() - startMs,
            command: this.executable,
            args: chatArgs,
            signalSource: 'hook-stop',
          };
        }
      }

      if (options.onHeartbeat && now - lastHeartbeatAt >= heartbeatIntervalMs) {
        lastHeartbeatAt = now;
        options.onHeartbeat(elapsedMs);
      }

      if (elapsedMs >= signalTimeoutMs) {
        const expectedCheckpoint =
          checkpointPath ?? `.copilot-deliver/stages/${runId}-stage-<n>.json`;
        const expectedStop = stopSignalPath ?? `.copilot-deliver/signals/${runId}.stop.json`;
        const stageArg = stage !== undefined ? String(stage) : '<0|1|2|3>';
        return {
          exitCode: 124,
          stdout: '',
          stderr:
            `Timed out after ${signalTimeoutMs}ms waiting for VS Code Agent completion signal.\n` +
            `Expected checkpoint file: ${expectedCheckpoint}\n` +
            `Expected stop hook signal: ${expectedStop}\n` +
            `Record completion manually with: copilot-deliver checkpoint --run ${runId} --stage ${stageArg} --status done --summary "<summary>"`,
          sessionId: options.resumeSessionId,
          durationMs: Date.now() - startMs,
          command: this.executable,
          args: chatArgs,
        };
      }

      const remainingTimeoutMs = Math.max(1, signalTimeoutMs - elapsedMs);
      const remainingGraceMs =
        stopSignal && stopDetectedAt !== undefined
          ? Math.max(1, stopGraceMs - (Date.now() - stopDetectedAt))
          : remainingTimeoutMs;
      await delay(Math.min(pollIntervalMs, remainingTimeoutMs, remainingGraceMs));
    }
  }
}

export function buildCopilotArgs(options: AgentInvocationOptions): string[] {
  const args: string[] = ['-p', options.prompt];

  if (options.silent !== false) {
    args.push('-s');
  }
  if (options.agent) {
    args.push('--agent', options.agent);
  }
  if (options.model) {
    args.push('--model', options.model);
  }
  if (options.allowTools) {
    for (const tool of options.allowTools) {
      args.push('--allow-tool', tool);
    }
  }
  if (options.denyTools) {
    for (const tool of options.denyTools) {
      args.push('--deny-tool', tool);
    }
  }
  if (options.resumeSessionId) {
    args.push(`--resume=${options.resumeSessionId}`);
  }

  return args;
}

export class CliCopilotDriver implements AgentDriver {
  readonly kind: AgentDriverKind = 'copilot-cli';
  private readonly runner: CommandRunner;
  private readonly executable: string;

  constructor(runner: CommandRunner = new NodeCommandRunner(), executable = 'copilot') {
    this.runner = runner;
    this.executable = executable;
  }

  async invoke(options: AgentInvocationOptions): Promise<AgentInvocationResult> {
    const args = buildCopilotArgs(options);
    const result = await this.runner.run(this.executable, args, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      env: options.env,
    });
    const sessionId =
      extractSessionId(result.stdout, result.stderr) ?? options.resumeSessionId;

    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      sessionId,
      durationMs: result.durationMs,
      command: this.executable,
      args,
      signalSource: 'stdout',
    };
  }

  async isAvailable(): Promise<boolean> {
    const result = await this.runner.run(this.executable, ['--version']);
    return result.exitCode === 0;
  }
}

export type MockCopilotResponse = Partial<Omit<AgentInvocationResult, 'command' | 'args'>>;

export type MockCopilotHandler = (
  options: AgentInvocationOptions,
  callIndex: number,
) => Promise<MockCopilotResponse> | MockCopilotResponse;

export interface MockCopilotDriverOptions {
  available?: boolean;
  handler?: MockCopilotHandler;
  responses?: MockCopilotResponse[];
  defaultResponses?: boolean;
}

const VERIFIER_AGENT_NAME = 'deliver-verifier';
const VERIFIER_PROMPT_MARKER = 'independent `deliver-verifier` agent';
const STAGE0_SKILL_NAME = 'deliver-spec-seams';

/**
 * Infer the stage for built-in mock responses when programmatic callers omit `options.stage`.
 * The CLI runner always passes an explicit `stage`, so this only affects direct API usage.
 * Order matters: explicit stage wins, then verifier identity (agent/mode/prompt marker), then Stage 0.
 * The verifier prompt marker is intentionally narrow so spec bodies mentioning `deliver-verifier`
 * in Stage 0/1/2 prompts cannot mis-route a mock response to Stage 3.
 */
export function inferMockStage(options: AgentInvocationOptions): StageNumber | undefined {
  if (options.stage !== undefined) {
    return options.stage;
  }
  const prompt = options.prompt ?? '';
  if (
    options.agent === VERIFIER_AGENT_NAME ||
    options.mode === VERIFIER_AGENT_NAME ||
    prompt.includes(VERIFIER_PROMPT_MARKER)
  ) {
    return 3;
  }
  if (prompt.includes(STAGE0_SKILL_NAME)) {
    return 0;
  }
  return undefined;
}

function buildDefaultMockResponse(options: AgentInvocationOptions): MockCopilotResponse {
  const runId = options.runId ?? 'mock-run';
  const sessionId = options.resumeSessionId ?? `mock-session-${runId}`;
  const createdAt = new Date().toISOString();
  const stage = inferMockStage(options);

  if (stage === 0) {
    const verdict = {
      status: 'clear' as const,
      summary: 'Mock driver Stage 0 check clear.',
      blindspots: [],
      risks: [],
    };
    return {
      exitCode: 0,
      stdout: JSON.stringify(verdict),
      stderr: '',
      sessionId,
      signalSource: 'checkpoint',
      checkpoint: {
        version: 1,
        runId,
        stage: 0,
        status: 'clear',
        summary: verdict.summary,
        blindspots: [],
        risks: [],
        createdAt,
      },
    };
  }

  if (stage === 1) {
    const summary = 'Mock driver Stage 1 acceptance tests simulated.';
    return {
      exitCode: 0,
      stdout: JSON.stringify({ status: 'done', stage: 1, summary }),
      stderr: '',
      sessionId,
      signalSource: 'checkpoint',
      checkpoint: {
        version: 1,
        runId,
        stage: 1,
        status: 'done',
        summary,
        createdAt,
      },
    };
  }

  if (stage === 2) {
    const summary = 'Mock driver Stage 2 implementation simulated.';
    return {
      exitCode: 0,
      stdout: JSON.stringify({ status: 'done', stage: 2, summary }),
      stderr: '',
      sessionId,
      signalSource: 'checkpoint',
      checkpoint: {
        version: 1,
        runId,
        stage: 2,
        status: 'done',
        summary,
        createdAt,
      },
    };
  }

  if (stage === 3) {
    const verifierSummary =
      'Mock driver Stage 3 read-only review completed (simulated offline run).\nVerdict: APPROVE';
    return {
      exitCode: 0,
      stdout: verifierSummary,
      stderr: '',
      sessionId,
      signalSource: 'checkpoint',
      checkpoint: {
        version: 1,
        runId,
        stage: 3,
        status: 'done',
        summary: 'Mock driver Stage 3 review approved.',
        verifierSummary,
        createdAt,
      },
    };
  }

  return {
    exitCode: 0,
    stdout: JSON.stringify({ status: 'ok', summary: 'Mock driver completed.' }),
    stderr: '',
    sessionId,
  };
}

export class MockCopilotDriver implements AgentDriver {
  readonly kind: AgentDriverKind = 'mock';
  readonly calls: AgentInvocationOptions[] = [];
  available: boolean;
  private readonly handler?: MockCopilotHandler;
  private readonly queue: MockCopilotResponse[];
  private readonly useDefaultResponses: boolean;

  constructor(options: MockCopilotDriverOptions = {}) {
    this.available = options.available ?? true;
    this.handler = options.handler;
    this.queue = options.responses ? [...options.responses] : [];
    this.useDefaultResponses =
      options.defaultResponses ?? (options.handler === undefined && options.responses === undefined);
  }

  enqueue(...responses: MockCopilotResponse[]): void {
    this.queue.push(...responses);
  }

  async invoke(options: AgentInvocationOptions): Promise<AgentInvocationResult> {
    const callIndex = this.calls.length;
    this.calls.push(options);
    const args = buildCopilotArgs(options);

    let response: MockCopilotResponse | undefined;
    if (this.handler) {
      response = await this.handler(options, callIndex);
    } else if (this.queue.length > 0) {
      response = this.queue.shift();
    } else if (this.useDefaultResponses) {
      response = buildDefaultMockResponse(options);
    }

    return {
      exitCode: response?.exitCode ?? 0,
      stdout: response?.stdout ?? '',
      stderr: response?.stderr ?? '',
      sessionId: response?.sessionId ?? options.resumeSessionId,
      durationMs: response?.durationMs ?? 0,
      command: 'copilot',
      args,
      ...(response?.signalSource ? { signalSource: response.signalSource } : {}),
      ...(response?.checkpoint ? { checkpoint: response.checkpoint } : {}),
    };
  }

  async isAvailable(): Promise<boolean> {
    return this.available;
  }
}

export const MockAgentDriver = MockCopilotDriver;
