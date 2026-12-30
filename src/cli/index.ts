import { Command, CommanderError } from 'commander';
import { runAudit } from '../audit/index.js';
import {
  type ContractType,
  ContractTypeSchema,
  type DeliverMode,
  DeliverModeSchema,
} from '../core/config.js';
import { ConfigError, CopilotDeliverError } from '../core/errors.js';
import { runDoctor } from '../doctor/index.js';
import { runEvidence } from '../evidence/index.js';
import { runInit } from '../init/index.js';
import { runDelivery, runWatch } from '../runner/index.js';
import { runVerify } from '../verify/index.js';

const PACKAGE_VERSION = '0.1.0';

function parseContractType(value: string): ContractType {
  const parsed = ContractTypeSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid --contract value "${value}". Expected one of: ${ContractTypeSchema.options.join(', ')}`,
    );
  }
  return parsed.data;
}

function parseMode(value: string): DeliverMode {
  const parsed = DeliverModeSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid --mode value "${value}". Expected one of: ${DeliverModeSchema.options.join(', ')}`,
    );
  }
  return parsed.data;
}

function parseDriver(value: string): 'cli' | 'mock' {
  if (value === 'cli' || value === 'mock') {
    return value;
  }
  throw new ConfigError(`Invalid --driver value "${value}". Expected "cli" or "mock".`);
}

function parsePositiveInt(value: string, flagName: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || String(parsed) !== value.trim()) {
    throw new ConfigError(`Invalid ${flagName} value "${value}". Expected a positive integer.`);
  }
  return parsed;
}

function writeJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function writeError(err: unknown, asJson: boolean): void {
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof CopilotDeliverError ? err.code : 'ERROR';
  const details = err instanceof CopilotDeliverError ? err.details : undefined;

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

function hasJsonFlag(argv: readonly string[]): boolean {
  return argv.includes('--json');
}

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

  program
    .command('doctor')
    .description('Check local environment readiness for copilot-deliver')
    .option('--cwd <dir>', 'Working directory to inspect')
    .option('--json', 'Output JSON report')
    .action(async (opts: { cwd?: string; json?: boolean }) => {
      const report = await runDoctor({ cwd: opts.cwd });
      if (opts.json) {
        writeJson(report);
      } else {
        for (const item of report.checks) {
          process.stdout.write(`[${item.status.toUpperCase()}] ${item.name}: ${item.summary}\n`);
        }
      }
      setExitCode(report.ok ? 0 : 1);
    });

  program
    .command('init')
    .description('Plan and scaffold stack-agnostic copilot-deliver config and Copilot assets')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .option('--yes', 'Apply planned changes without prompting')
    .option('--dry-run', 'Preview planned file actions without writing files')
    .option('--force', 'Overwrite existing managed files')
    .option('--contract <type>', 'Contract strategy (generated-from-schema|type-shared|manual|none)')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd: string;
        yes?: boolean;
        dryRun?: boolean;
        force?: boolean;
        contract?: string;
        json?: boolean;
      }) => {
        const result = await runInit({
          cwd: opts.cwd,
          yes: opts.yes,
          dryRun: opts.dryRun,
          force: opts.force,
          contractType: opts.contract ? parseContractType(opts.contract) : undefined,
        });
        if (opts.json) {
          writeJson(result);
        } else {
          process.stdout.write(
            `${result.dryRun ? 'Planned' : 'Applied'} ${result.plan.actions.length} init action(s).\n`,
          );
        }
        setExitCode(result.ok ? 0 : 1);
      },
    );

  program
    .command('audit')
    .description('Run zero-config L0 anti-cheat diff audit against base ref')
    .option('--cwd <dir>', 'Repository directory')
    .option('--base <ref>', 'Base git reference (default: origin/main)')
    .option('--head <ref>', 'Head git reference (default: HEAD)')
    .option('--mode <mode>', 'Audit mode (enforce|observe)')
    .option('--config <path>', 'Path to configuration file')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd?: string;
        base?: string;
        head?: string;
        mode?: string;
        config?: string;
        json?: boolean;
      }) => {
        const report = await runAudit({
          cwd: opts.cwd,
          base: opts.base,
          head: opts.head,
          mode: opts.mode ? parseMode(opts.mode) : undefined,
          configPath: opts.config,
        });
        if (opts.json) {
          writeJson(report);
        } else {
          process.stdout.write(
            `Audit ${report.ok ? 'passed' : 'failed'} (${report.findings.length} finding(s), mode=${report.mode}).\n`,
          );
        }
        setExitCode(report.ok ? 0 : 1);
      },
    );

  program
    .command('verify')
    .description('Run frozen verification commands with optional negative canary check')
    .option('--cwd <dir>', 'Repository directory')
    .option('--canary', 'Run negative canary check to prove tests catch regressions')
    .option('--canary-file <path>', 'Target file for canary mutation')
    .option('--config <path>', 'Path to configuration file')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd?: string;
        canary?: boolean;
        canaryFile?: string;
        config?: string;
        json?: boolean;
      }) => {
        const report = await runVerify({
          cwd: opts.cwd,
          canary: opts.canary,
          canaryFile: opts.canaryFile,
          configPath: opts.config,
        });
        if (opts.json) {
          writeJson(report);
        } else {
          process.stdout.write(
            `Verify ${report.ok ? 'passed' : 'failed'} (${report.stages.length} stage(s)).\n`,
          );
        }
        setExitCode(report.ok ? 0 : 1);
      },
    );

  program
    .command('evidence')
    .description('Assemble deterministic AC evidence manifest and PR traceability table')
    .option('--cwd <dir>', 'Repository directory')
    .requiredOption('--spec <path>', 'Path to feature specification markdown file')
    .option('--playwright-report <path>', 'Path to Playwright JSON or reporter output')
    .option('--axe-report <path>', 'Path to axe accessibility report JSON')
    .option('--output <dir>', 'Output directory for evidence manifest')
    .option('--commit-sha <sha>', 'Commit SHA to bind into evidence manifest')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd?: string;
        spec: string;
        playwrightReport?: string;
        axeReport?: string;
        output?: string;
        commitSha?: string;
        json?: boolean;
      }) => {
        const result = await runEvidence({
          cwd: opts.cwd,
          specPath: opts.spec,
          playwrightReportPath: opts.playwrightReport,
          axeReportPath: opts.axeReport,
          outputDir: opts.output,
          commitSha: opts.commitSha,
        });
        if (opts.json) {
          writeJson(result);
        } else {
          process.stdout.write(`${result.markdownTable}\n`);
        }
        setExitCode(result.ok ? 0 : 1);
      },
    );

  program
    .command('run')
    .description('Execute the 4-stage automated delivery pipeline for a spec file or issue')
    .argument('<spec-or-issue>', 'Path to spec markdown file or GitHub issue number')
    .option('--cwd <dir>', 'Repository directory')
    .option('--resume <runId>', 'Resume a paused run by run ID')
    .option('--answer <text>', 'Answer to pending clarification questions')
    .option('--driver <name>', 'Copilot driver (cli|mock)')
    .option('--config <path>', 'Path to configuration file')
    .option('--dry-run', 'Preview stages without invoking mutating actions')
    .option('--json', 'Output JSON report')
    .action(
      async (
        input: string,
        opts: {
          cwd?: string;
          resume?: string;
          answer?: string;
          driver?: string;
          config?: string;
          dryRun?: boolean;
          json?: boolean;
        },
      ) => {
        const result = await runDelivery({
          cwd: opts.cwd,
          input,
          resumeRunId: opts.resume,
          answer: opts.answer,
          driver: opts.driver ? parseDriver(opts.driver) : undefined,
          configPath: opts.config,
          dryRun: opts.dryRun,
        });
        if (opts.json) {
          writeJson(result);
        } else {
          process.stdout.write(
            `Run ${result.state.runId} finished with status=${result.status} (stage=${result.state.stage}).\n`,
          );
        }
        setExitCode(result.ok ? 0 : 1);
      },
    );

  program
    .command('watch')
    .description('Poll labeled GitHub Issues or a local specs directory and run delivery')
    .option('--cwd <dir>', 'Repository directory')
    .option('--once', 'Execute a single poll cycle and exit')
    .option('--interval <seconds>', 'Poll interval in seconds')
    .option('--label <name>', 'GitHub Issue label to poll')
    .option('--specs-dir <dir>', 'Local specs directory to poll')
    .option('--driver <name>', 'Copilot driver (cli|mock)')
    .option('--config <path>', 'Path to configuration file')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd?: string;
        once?: boolean;
        interval?: string;
        label?: string;
        specsDir?: string;
        driver?: string;
        config?: string;
        json?: boolean;
      }) => {
        const result = await runWatch({
          cwd: opts.cwd,
          once: opts.once,
          intervalSeconds: opts.interval
            ? parsePositiveInt(opts.interval, '--interval')
            : undefined,
          label: opts.label,
          specsDir: opts.specsDir,
          driver: opts.driver ? parseDriver(opts.driver) : undefined,
          configPath: opts.config,
        });
        if (opts.json) {
          writeJson(result);
        } else {
          process.stdout.write(
            `Watch ${result.ok ? 'completed' : 'failed'} after ${result.iterations} iteration(s), ${result.processed.length} item(s).\n`,
          );
        }
        setExitCode(result.ok ? 0 : 1);
      },
    );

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

export async function runCli(argv: string[] = process.argv): Promise<number> {
  const program = createProgram();
  const asJson = hasJsonFlag(argv);

  if (asJson) {
    program.configureOutput({
      writeErr: () => {
        // Suppress Commander's plain-text error output in JSON mode.
      },
    });
  }

  try {
    await program.parseAsync(argv);
    return readProgramExitCode(program);
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) {
        return 0;
      }
      if (asJson) {
        writeError(new ConfigError(err.message), true);
      }
      return err.exitCode || 1;
    }
    writeError(err, asJson);
    return 1;
  }
}
