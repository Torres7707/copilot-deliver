import { z } from 'zod';
import { type CommandRunner, NodeCommandRunner } from './exec.js';

export const ClarificationOptionSchema = z.object({
  label: z.string().min(1),
  value: z.string().min(1),
  recommended: z.boolean().optional(),
});
export type ClarificationOption = z.infer<typeof ClarificationOptionSchema>;

export const ClarificationQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(ClarificationOptionSchema).min(1),
  reason: z.string().min(1).optional(),
});
export type ClarificationQuestion = z.infer<typeof ClarificationQuestionSchema>;

export const Stage0VerdictSchema = z
  .object({
    status: z.enum(['clear', 'needs_clarification']),
    summary: z.string().min(1),
    questions: z.array(ClarificationQuestionSchema).optional(),
    blindspots: z.array(z.string().min(1)).optional(),
    risks: z.array(z.string().min(1)).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.status === 'needs_clarification' && (!value.questions || value.questions.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['questions'],
        message: 'At least one question is required when status is needs_clarification',
      });
    }
  });
export type Stage0Verdict = z.infer<typeof Stage0VerdictSchema>;

export interface CopilotInvocationOptions {
  prompt: string;
  cwd: string;
  agent?: string;
  model?: string;
  allowTools?: string[];
  denyTools?: string[];
  resumeSessionId?: string;
  silent?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface CopilotInvocationResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  sessionId?: string;
  durationMs: number;
  command: string;
  args: string[];
}

export interface CopilotDriver {
  invoke(options: CopilotInvocationOptions): Promise<CopilotInvocationResult>;
  isAvailable(): Promise<boolean>;
}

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

export function buildCopilotArgs(options: CopilotInvocationOptions): string[] {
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

export class CliCopilotDriver implements CopilotDriver {
  private readonly runner: CommandRunner;
  private readonly executable: string;

  constructor(runner: CommandRunner = new NodeCommandRunner(), executable = 'copilot') {
    this.runner = runner;
    this.executable = executable;
  }

  async invoke(options: CopilotInvocationOptions): Promise<CopilotInvocationResult> {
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
    };
  }

  async isAvailable(): Promise<boolean> {
    const result = await this.runner.run(this.executable, ['--version']);
    return result.exitCode === 0;
  }
}

export type MockCopilotResponse = Partial<
  Omit<CopilotInvocationResult, 'command' | 'args'>
>;

export type MockCopilotHandler = (
  options: CopilotInvocationOptions,
  callIndex: number,
) => Promise<MockCopilotResponse> | MockCopilotResponse;

export interface MockCopilotDriverOptions {
  available?: boolean;
  handler?: MockCopilotHandler;
  responses?: MockCopilotResponse[];
}

export class MockCopilotDriver implements CopilotDriver {
  readonly calls: CopilotInvocationOptions[] = [];
  available: boolean;
  private readonly handler?: MockCopilotHandler;
  private readonly queue: MockCopilotResponse[];

  constructor(options: MockCopilotDriverOptions = {}) {
    this.available = options.available ?? true;
    this.handler = options.handler;
    this.queue = options.responses ? [...options.responses] : [];
  }

  enqueue(...responses: MockCopilotResponse[]): void {
    this.queue.push(...responses);
  }

  async invoke(options: CopilotInvocationOptions): Promise<CopilotInvocationResult> {
    const callIndex = this.calls.length;
    this.calls.push(options);
    const args = buildCopilotArgs(options);

    let response: MockCopilotResponse | undefined;
    if (this.handler) {
      response = await this.handler(options, callIndex);
    } else if (this.queue.length > 0) {
      response = this.queue.shift();
    }

    return {
      exitCode: response?.exitCode ?? 0,
      stdout: response?.stdout ?? '',
      stderr: response?.stderr ?? '',
      sessionId: response?.sessionId ?? options.resumeSessionId,
      durationMs: response?.durationMs ?? 0,
      command: 'copilot',
      args,
    };
  }

  async isAvailable(): Promise<boolean> {
    return this.available;
  }
}
