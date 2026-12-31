import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Command, CommanderError } from 'commander';
import { runAudit } from '../audit/index.js';
import {
  type ClarificationQuestion,
  ClarificationQuestionSchema,
  type StageCheckpointStatus,
  StageCheckpointStatusSchema,
  type StageNumber,
} from '../core/checkpoint-schema.js';
import {
  type ContractType,
  ContractTypeSchema,
  type DeliverMode,
  DeliverModeSchema,
  type DriverType,
  DriverTypeSchema,
} from '../core/config.js';
import { DIAGNOSTIC_ERROR_HINT, isDiagnosticErrorRecorded, recordDiagnosticEvent } from '../core/diagnostics.js';
import { ConfigError, CopilotDeliverError } from '../core/errors.js';
import { runDoctor } from '../doctor/index.js';
import {
  checkEvidenceManifest,
  resolveEvidenceManifestPath,
  runEvidence,
} from '../evidence/index.js';
import { runCheckpoint, runHookPreTool, runHookStop } from '../hooks/index.js';
import { runInit } from '../init/index.js';
import { formatLogsText, runLogs } from '../logs/index.js';
import { runDelivery, runWatch } from '../runner/index.js';
import { runVerify } from '../verify/index.js';
import { z } from 'zod';

const PACKAGE_VERSION: string = (
  JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
).version;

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

function parseDriver(value: string): DriverType {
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

function parseStageNumber(value: string): StageNumber {
  const num = Number.parseInt(value, 10);
  if (String(num) !== value.trim() || (num !== 0 && num !== 1 && num !== 2 && num !== 3)) {
    throw new ConfigError(`Invalid --stage value "${value}". Expected 0, 1, 2, or 3.`);
  }
  return num;
}

function parseCheckpointStatus(value: string): StageCheckpointStatus {
  const parsed = StageCheckpointStatusSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid --status value "${value}". Expected one of: ${StageCheckpointStatusSchema.options.join(', ')}.`,
    );
  }
  return parsed.data;
}

function parseQuestionsJson(raw: string): ClarificationQuestion[] {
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

const TRACKED_SUBCOMMANDS: ReadonlySet<string> = new Set([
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

const CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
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

function stripLeadingNodeEntries(argv: readonly string[]): string[] {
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
        process.stdout.write('\nMode readiness:\n');
        for (const mode of report.modes) {
          process.stdout.write(
            `- ${mode.id} (${mode.ready ? 'READY' : 'NOT READY'}): ${mode.summary}\n`,
          );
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
        } else if (!result.plan.hasPackageJson) {
          process.stdout.write(`Refused: no package.json found in ${result.plan.cwd}.\n`);
          for (const warning of result.plan.warnings) {
            process.stdout.write(`${warning}\n`);
          }
        } else {
          if (result.dryRun) {
            process.stdout.write(`Planned ${result.plan.actions.length} init action(s).\n`);
          } else if (result.ok) {
            process.stdout.write(
              `Applied ${result.writtenFiles.length} init action(s) (${result.skippedFiles.length} skipped).\n`,
            );
          } else {
            process.stdout.write(
              `Aborted init (${result.plan.actions.length} action(s) planned, 0 applied).\n`,
            );
          }
          for (const warning of result.plan.warnings) {
            process.stdout.write(`Warning: ${warning}\n`);
          }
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
    .option(
      '--bootstrap',
      'Downgrade missing base-ref config and newly added governance files to warnings while keeping anti-cheat rules fatal',
    )
    .option('--allow-missing-base-config', 'Alias for --bootstrap')
    .option('--config <path>', 'Path to configuration file')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd?: string;
        base?: string;
        head?: string;
        mode?: string;
        bootstrap?: boolean;
        allowMissingBaseConfig?: boolean;
        config?: string;
        json?: boolean;
      }) => {
        const report = await runAudit({
          cwd: opts.cwd,
          base: opts.base,
          head: opts.head,
          mode: opts.mode ? parseMode(opts.mode) : undefined,
          bootstrap: Boolean(opts.bootstrap || opts.allowMissingBaseConfig),
          configPath: opts.config,
        });
        if (opts.json) {
          writeJson(report);
        } else {
          const bootstrapSuffix = report.bootstrap ? ', bootstrap=true' : '';
          process.stdout.write(
            `Audit ${report.ok ? 'passed' : 'failed'} (${report.findings.length} finding(s), mode=${report.mode}, antiCheatOk=${report.antiCheatOk}${bootstrapSuffix}).\n`,
          );
          for (const finding of report.findings) {
            const location = finding.path ? ` (${finding.path})` : '';
            const waived = finding.waived ? ' [waived]' : '';
            const findingClass = finding.findingClass ?? 'anti-cheat';
            process.stdout.write(
              `  [${finding.severity.toUpperCase()}][${findingClass}] ${finding.rule}${location}${waived}: ${finding.message}\n`,
            );
          }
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
    .option('--spec <path>', 'Path to feature specification markdown file (required unless --check)')
    .option('--playwright-report <path>', 'Path to Playwright JSON or reporter output')
    .option('--axe-report <path>', 'Path to axe accessibility report JSON')
    .option('--test-report <path>', 'Path to the machine-readable unit test report')
    .option('--vitest-report <path>', 'Alias for --test-report')
    .option('--coverage-report <path>', 'Path to the unit coverage report')
    .option('--output <dir>', 'Output directory for evidence manifest')
    .option('--commit-sha <sha>', 'Commit SHA to bind into (or verify against) the evidence manifest')
    .option('--check', 'Re-verify an existing evidence manifest instead of generating one')
    .option('--manifest <path>', 'Path to the evidence manifest used by --check')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd?: string;
        spec?: string;
        playwrightReport?: string;
        axeReport?: string;
        testReport?: string;
        vitestReport?: string;
        coverageReport?: string;
        output?: string;
        commitSha?: string;
        check?: boolean;
        manifest?: string;
        json?: boolean;
      }) => {
        if (opts.check) {
          const manifestPath = await resolveEvidenceManifestPath({
            cwd: opts.cwd,
            manifestPath: opts.manifest,
            outputDir: opts.output,
          });
          const integrity = await checkEvidenceManifest({
            manifestPath,
            cwd: opts.cwd,
            expectedCommitSha: opts.commitSha,
            ...(opts.spec !== undefined ? { specPath: opts.spec } : {}),
          });
          if (opts.json) {
            writeJson(integrity);
          } else {
            process.stdout.write(
              `Evidence integrity check ${integrity.ok ? 'passed' : 'failed'} (manifest ${manifestPath}).\n`,
            );
            process.stdout.write(
              `  commitSha: expected ${integrity.expectedCommitSha}, manifest ${integrity.actualCommitSha ?? 'unknown'}\n`,
            );
            for (const file of integrity.missingFiles) {
              process.stdout.write(`  missing file: ${file}\n`);
            }
            for (const mismatch of integrity.hashMismatches) {
              process.stdout.write(
                `  sha256 mismatch: ${mismatch.path} (expected ${mismatch.expected}, actual ${mismatch.actual})\n`,
              );
            }
            for (const mismatch of integrity.unitEvidenceMismatches) {
              process.stdout.write(`  unit evidence: ${mismatch}\n`);
            }
          }
          setExitCode(integrity.ok ? 0 : 1);
          return;
        }

        if (!opts.spec) {
          throw new ConfigError('The --spec <path> option is required unless --check is used.');
        }

        const result = await runEvidence({
          cwd: opts.cwd,
          specPath: opts.spec,
          playwrightReportPath: opts.playwrightReport,
          axeReportPath: opts.axeReport,
          unitReportPath: opts.testReport ?? opts.vitestReport,
          coverageReportPath: opts.coverageReport,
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
    .option('--driver <name>', 'Agent driver (vscode-agent|copilot-cli|mock, alias: cli)')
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
    .option('--driver <name>', 'Agent driver (vscode-agent|copilot-cli|mock, alias: cli)')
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

  program
    .command('hook-stop')
    .description('Record a VS Code Agent stop-hook completion signal (always exits 0)')
    .option('--cwd <dir>', 'Working directory')
    .option('--run <id>', 'Run ID override')
    .option('--json', 'Output JSON report')
    .action(async (opts: { cwd?: string; run?: string; json?: boolean }) => {
      try {
        const result = await runHookStop({
          cwd: opts.cwd,
          runId: opts.run,
        });
        if (opts.json) {
          writeJson(result);
        } else if (!result.skipped && result.path) {
          process.stdout.write(`Recorded stop signal: ${result.path}\n`);
        }
      } catch (err) {
        if (!isDiagnosticErrorRecorded(err)) {
          await recordDiagnosticEvent({
            cwd: opts.cwd ?? process.cwd(),
            level: 'error',
            event: 'hook-stop.error',
            command: 'hook-stop',
            argv: ['hook-stop'],
            error: err,
            summary: err instanceof Error ? err.message : String(err),
          });
        }
        if (opts.json) {
          const message = err instanceof Error ? err.message : String(err);
          writeJson({ ok: true, skipped: true, reason: message });
        }
      }
      setExitCode(0);
    });

  program
    .command('hook-pre-tool')
    .description('Evaluate VS Code preToolUse safety rules for protected paths and secrets')
    .option('--cwd <dir>', 'Working directory')
    .option('--tool <name>', 'Tool name')
    .option('--path <path>', 'Target file path')
    .option('--command <cmd>', 'Shell command string')
    .option('--json', 'Output JSON decision (default)')
    .action(
      async (opts: { cwd?: string; tool?: string; path?: string; command?: string }) => {
        const result = await runHookPreTool({
          cwd: opts.cwd,
          tool: opts.tool,
          path: opts.path,
          command: opts.command,
        });
        writeJson(result.output);
        if (result.decision === 'deny' && result.stderr.length > 0) {
          process.stderr.write(`${result.stderr}\n`);
        }
        setExitCode(result.exitCode);
      },
    );

  program
    .command('checkpoint')
    .description('Record a stage checkpoint receipt and enforce the standalone 3-round circuit breaker')
    .requiredOption('--run <id>', 'Run ID')
    .requiredOption('--stage <n>', 'Stage number (0|1|2|3)')
    .requiredOption(
      '--status <status>',
      'Checkpoint status (clear|needs_clarification|done|blocked|contract_conflict|failed)',
    )
    .option('--summary <text>', 'Concise stage summary')
    .option('--questions-json <json>', 'JSON array of clarification questions')
    .option('--questions-file <path>', 'Path to JSON file containing clarification questions')
    .option('--reason <text>', 'Reason for block or contract conflict')
    .option('--verifier-summary <text>', 'Independent Stage 3 verifier summary')
    .option('--error <text>', 'Failure error output text')
    .option('--error-file <path>', 'Path to file containing failure error output')
    .option('--spec <path>', 'Path to feature specification markdown file')
    .option('--branch <name>', 'Git branch name for BLOCKED.md context')
    .option('--max-rounds <n>', 'Consecutive identical error limit before tripping breaker (default: 3)')
    .option('--cwd <dir>', 'Working directory')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        run: string;
        stage: string;
        status: string;
        summary?: string;
        questionsJson?: string;
        questionsFile?: string;
        reason?: string;
        verifierSummary?: string;
        error?: string;
        errorFile?: string;
        spec?: string;
        branch?: string;
        maxRounds?: string;
        cwd?: string;
        json?: boolean;
      }) => {
        let questions: ClarificationQuestion[] | undefined;
        if (opts.questionsJson) {
          questions = parseQuestionsJson(opts.questionsJson);
        } else if (opts.questionsFile) {
          const raw = await readFile(opts.questionsFile, 'utf8');
          questions = parseQuestionsJson(raw);
        }

        const result = await runCheckpoint({
          cwd: opts.cwd,
          runId: opts.run,
          stage: parseStageNumber(opts.stage),
          status: parseCheckpointStatus(opts.status),
          summary: opts.summary,
          questions,
          reason: opts.reason,
          verifierSummary: opts.verifierSummary,
          error: opts.error,
          errorFile: opts.errorFile,
          specPath: opts.spec,
          branch: opts.branch,
          maxRounds: opts.maxRounds ? parsePositiveInt(opts.maxRounds, '--max-rounds') : undefined,
        });
        if (opts.json) {
          writeJson(result);
        } else {
          process.stdout.write(
            `Checkpoint recorded at ${result.path} (status=${result.checkpoint.status}${result.circuitBreakerTripped ? ', circuit-breaker=TRIPPED' : ''}).\n`,
          );
        }
        setExitCode(result.exitCode);
      },
    );

  program
    .command('logs')
    .description('Show or export redacted diagnostic logs')
    .option('--cwd <dir>', 'Repository directory')
    .option('--errors', 'Show recent error log entries')
    .option('--hooks', 'Show recent pre-tool hook interceptions')
    .option('--limit <n>', 'Maximum number of entries to show (default: 30)', '30')
    .option('--json', 'Output JSON report')
    .option('--export', 'Generate a redacted GitHub-Issue-ready Markdown report')
    .option('-o, --output <path>', 'Write output to a file')
    .action(
      async (opts: {
        cwd?: string;
        errors?: boolean;
        hooks?: boolean;
        limit?: string;
        json?: boolean;
        export?: boolean;
        output?: string;
      }) => {
        const limit = opts.limit !== undefined ? parsePositiveInt(opts.limit, '--limit') : 30;
        const result = await runLogs({
          cwd: opts.cwd,
          errors: opts.errors,
          hooks: opts.hooks,
          limit,
          json: opts.json,
          export: opts.export,
          output: opts.output,
        });
        if (!opts.output) {
          if (opts.export) {
            process.stdout.write(result.report ?? '');
          } else if (opts.json) {
            writeJson(result);
          } else {
            process.stdout.write(formatLogsText(result.kind, result.entries));
          }
        }
        setExitCode(0);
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
  const invocation = extractCliInvocation(argv);
  const subcommand = invocation.subcommand;
  const trackingCwd = invocation.cwd ?? process.cwd();
  const trackedSubcommand =
    subcommand !== undefined && TRACKED_SUBCOMMANDS.has(subcommand) && !invocation.helpOrVersion;
  const shouldTrack = trackedSubcommand;
  const shouldRecordErrors =
    subcommand !== undefined && !invocation.helpOrVersion;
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
      exitCode = 1;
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
