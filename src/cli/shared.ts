import { z } from 'zod';
import {
  type ClarificationQuestion,
  ClarificationQuestionSchema,
  type StageCheckpointStatus,
  StageCheckpointStatusSchema,
  type StageNumber,
} from '../core/checkpoint-schema.js';
import {
  DeliverModeSchema,
  DriverTypeSchema,
  type DeliverMode,
  type DriverType,
} from '../core/config.js';
import { ConfigError, CopilotDeliverError } from '../core/errors.js';

export function parseMode(value: string): DeliverMode {
  const parsed = DeliverModeSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid --mode value "${value}". Expected one of: ${DeliverModeSchema.options.join(', ')}`,
    );
  }
  return parsed.data;
}

export function parseDriver(value: string): DriverType {
  if (value === 'cli') {
    return 'copilot-cli';
  }
  const parsed = DriverTypeSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid --driver value "${value}". Expected one of: vscode-agent, copilot-cli, mock (alias: cli).`,
    );
  }
  return parsed.data;
}

export function parseStageNumber(value: string): StageNumber {
  const num = Number.parseInt(value, 10);
  if (String(num) !== value.trim() || (num !== 0 && num !== 1 && num !== 2 && num !== 3)) {
    throw new ConfigError(`Invalid --stage value "${value}". Expected 0, 1, 2, or 3.`);
  }
  return num;
}

export function parseCheckpointStatus(value: string): StageCheckpointStatus {
  const parsed = StageCheckpointStatusSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid --status value "${value}". Expected one of: ${StageCheckpointStatusSchema.options.join(', ')}.`,
    );
  }
  return parsed.data;
}

export function parseQuestionsJson(raw: string): ClarificationQuestion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid --questions-json payload: ${message}`, undefined, { cause: err });
  }
  const validated = z.array(ClarificationQuestionSchema).safeParse(parsed);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid clarification questions: ${summary}`);
  }
  return validated.data;
}

export function parsePositiveInt(value: string, flagName: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || String(parsed) !== value.trim()) {
    throw new ConfigError(`Invalid ${flagName} value "${value}". Expected a positive integer.`);
  }
  return parsed;
}

export function writeJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

export function writeError(err: unknown, asJson: boolean): void {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err instanceof CopilotDeliverError
      ? err.code
      : typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : 'ERROR';
  const details =
    err instanceof CopilotDeliverError
      ? err.details
      : typeof err === 'object' &&
          err !== null &&
          'details' in err &&
          typeof (err as { details?: unknown }).details === 'object' &&
          (err as { details?: unknown }).details !== null
        ? (err as { details: Record<string, unknown> }).details
        : undefined;

  if (asJson) {
    const payload: Record<string, unknown> = { ok: false, error: { code, message } };
    if (details) {
      payload.details = details;
    }
    process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  process.stderr.write(`Error [${code}]: ${message}\n`);
}

export function hasJsonFlag(argv: readonly string[]): boolean {
  return argv.includes('--json');
}

export const TRACKED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'init',
  'doctor',
  'verify',
  'audit',
  'evidence',
  'checkpoint',
  'run',
  'watch',
  'hook-stop',
  'logs',
]);

export const CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config',
  '--base',
  '--head',
  '--mode',
  '--canary-file',
  '--spec',
  '--playwright-report',
  '--axe-report',
  '--test-report',
  '--vitest-report',
  '--coverage-report',
  '--output',
  '-o',
  '--commit-sha',
  '--manifest',
  '--resume',
  '--answer',
  '--driver',
  '--interval',
  '--label',
  '--specs-dir',
  '--run',
  '--stage',
  '--status',
  '--summary',
  '--questions-json',
  '--questions-file',
  '--reason',
  '--verifier-summary',
  '--error',
  '--error-file',
  '--branch',
  '--max-rounds',
  '--limit',
  '--tool',
  '--path',
  '--command',
  '--contract',
]);

export function stripLeadingNodeEntries(argv: readonly string[]): string[] {
  if (argv.length >= 2) {
    const first = argv[0] ?? '';
    const second = argv[1] ?? '';
    const basename = first.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? '';
    const isNode =
      basename === 'node' || basename === 'node.exe' || first === process.execPath;
    if (isNode && second.length > 0 && !second.startsWith('-')) {
      return argv.slice(2);
    }
  }
  return [...argv];
}

export interface CliInvocationInfo {
  subcommand?: string;
  cwd?: string;
  helpOrVersion: boolean;
}

export function extractCliInvocation(argv: readonly string[]): CliInvocationInfo {
  const args = stripLeadingNodeEntries(argv);
  let subcommand: string | undefined;
  let cwd: string | undefined;
  let helpOrVersion = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) {
      continue;
    }
    if (
      token === '--version' ||
      token === '-v' ||
      ((token === '--help' || token === '-h') && subcommand === undefined)
    ) {
      helpOrVersion = true;
      continue;
    }
    if (token === '--cwd') {
      const next = args[index + 1];
      if (next !== undefined) {
        cwd = next;
        index += 1;
      }
      continue;
    }
    if (token.startsWith('--cwd=')) {
      cwd = token.slice('--cwd='.length);
      continue;
    }
    if (token.startsWith('-')) {
      if (
        subcommand === undefined &&
        !token.includes('=') &&
        CLI_VALUE_FLAGS.has(token)
      ) {
        index += 1;
      }
      continue;
    }
    if (subcommand === undefined) {
      subcommand = token.toLowerCase();
    }
  }
  return {
    ...(subcommand !== undefined ? { subcommand } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    helpOrVersion,
  };
}
