import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { DIAGNOSTIC_ERROR_HINT, recordDiagnosticEvent } from '../core/diagnostics.js';
import { ConfigError, CopilotDeliverError } from '../core/errors.js';
import { registerInitCommand } from './init.js';
import {
  registerAuditCommand,
  registerDoctorCommand,
  registerEvidenceCommand,
  registerLogsCommand,
  registerVerifyCommand,
} from './index-commands-audit.js';
import {
  registerCheckpointCommand,
  registerHookPreToolCommand,
  registerHookStopCommand,
  registerRunCommand,
  registerWatchCommand,
} from './index-commands-run.js';
import {
  extractCliInvocation,
  hasJsonFlag,
  TRACKED_SUBCOMMANDS,
  writeError,
} from './shared.js';
import { assertNoForbiddenUiCliArgs, registerUiCommand } from './ui.js';

export type { CliInvocationInfo } from './shared.js';
export { extractCliInvocation } from './shared.js';

const PACKAGE_VERSION: string = (
  JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
).version;

export function createProgram(): Command {
  const program = new Command();
  let exitCode = 0;

  const setExitCode = (code: number): void => {
    exitCode = code;
  };

  program
    .name('copilot-deliver')
    .description(
      'Copilot-native, frontend-stack-agnostic automated delivery pipeline with anti-cheat gates and deterministic PR evidence.',
    )
    .version(PACKAGE_VERSION)
    .exitOverride();

  registerDoctorCommand(program, setExitCode);
  registerInitCommand(program, setExitCode);
  registerAuditCommand(program, setExitCode);
  registerVerifyCommand(program, setExitCode);
  registerEvidenceCommand(program, setExitCode);
  registerRunCommand(program, setExitCode);
  registerWatchCommand(program, setExitCode);
  registerHookStopCommand(program, setExitCode);
  registerHookPreToolCommand(program, setExitCode);
  registerCheckpointCommand(program, setExitCode);
  registerLogsCommand(program, setExitCode);
  registerUiCommand(program, setExitCode);

  // Expose computed exit code for runCli without mutating Commander internals.
  Object.defineProperty(program, '__copilotDeliverExitCode', {
    get: () => exitCode,
    enumerable: false,
  });

  return program;
}

function readProgramExitCode(program: Command): number {
  const value = (program as Command & { __copilotDeliverExitCode?: number }).__copilotDeliverExitCode;
  return typeof value === 'number' ? value : 0;
}

function mappedUiErrorExitCode(err: unknown): number {
  if (typeof err !== 'object' || err === null || !('exitCode' in err)) {
    return 1;
  }
  const raw = (err as { exitCode?: unknown }).exitCode;
  return raw === 0 || raw === 1 || raw === 2 || raw === 3 ? raw : 1;
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
  const program = createProgram();
  const asJson = hasJsonFlag(argv);
  const invocation = extractCliInvocation(argv);
  const subcommand = invocation.subcommand;
  const trackingCwd = invocation.cwd ?? process.cwd();
  const trackedSubcommand =
    subcommand !== undefined && TRACKED_SUBCOMMANDS.has(subcommand) && !invocation.helpOrVersion;
  const shouldTrack = trackedSubcommand;
  // UI commands are never tracked into .copilot-deliver/logs: `ui report` is pure read-only.
  const shouldRecordErrors = !invocation.helpOrVersion && subcommand !== 'ui';
  const startedAt = Date.now();
  let errorWritten = false;
  let emittedStderrError = false;

  if (shouldTrack) {
    await recordDiagnosticEvent({
      cwd: trackingCwd,
      level: 'info',
      event: 'cli.start',
      command: subcommand,
      argv,
    });
  }

  if (asJson) {
    program.configureOutput({
      writeErr: () => {
        // Suppress Commander's plain-text error output in JSON mode.
      },
    });
  }

  let exitCode = 0;
  try {
    if (subcommand === 'ui' && !invocation.helpOrVersion) {
      assertNoForbiddenUiCliArgs(argv);
    }
    await program.parseAsync(argv);
    exitCode = readProgramExitCode(program);
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) {
        exitCode = 0;
      } else {
        if (asJson) {
          writeError(new ConfigError(err.message), true);
        } else {
          emittedStderrError = true;
        }
        exitCode = err.exitCode || 1;
        if (shouldRecordErrors) {
          const recorded = await recordDiagnosticEvent({
            cwd: trackingCwd,
            level: 'error',
            event: 'cli.error',
            command: subcommand ?? 'copilot-deliver',
            argv,
            exitCode,
            error: err,
          });
          if (recorded.errorWritten) {
            errorWritten = true;
          }
        }
      }
    } else {
      writeError(err, asJson);
      emittedStderrError = true;
      exitCode = subcommand === 'ui' ? mappedUiErrorExitCode(err) : 1;
      if (shouldRecordErrors) {
        const recorded = await recordDiagnosticEvent({
          cwd: trackingCwd,
          level: 'error',
          event: 'cli.error',
          command: subcommand ?? 'copilot-deliver',
          argv,
          exitCode,
          error: err,
          ...(err instanceof CopilotDeliverError ? { summary: err.message } : {}),
        });
        if (recorded.errorWritten) {
          errorWritten = true;
        }
      }
    }
  }

  if (shouldTrack) {
    const finished = await recordDiagnosticEvent({
      cwd: trackingCwd,
      level: exitCode === 0 ? 'info' : 'error',
      event: 'cli.finish',
      command: subcommand,
      argv,
      exitCode,
      durationMs: Date.now() - startedAt,
    });
    if (finished.errorWritten) {
      errorWritten = true;
    }
    if (
      !asJson &&
      exitCode !== 0 &&
      subcommand !== 'hook-pre-tool' &&
      emittedStderrError &&
      errorWritten
    ) {
      process.stderr.write(`${DIAGNOSTIC_ERROR_HINT}\n`);
    }
  }

  return exitCode;
}
