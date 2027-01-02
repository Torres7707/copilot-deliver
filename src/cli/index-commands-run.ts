import { readFile } from 'node:fs/promises';
import { type Command } from 'commander';
import {
  type ClarificationQuestion,
  type StageNumber,
} from '../core/checkpoint-schema.js';
import { isDiagnosticErrorRecorded, recordDiagnosticEvent } from '../core/diagnostics.js';
import { runCheckpoint, runHookPreTool, runHookStop } from '../hooks/index.js';
import { runDelivery, runWatch } from '../runner/index.js';
import {
  parseCheckpointStatus,
  parseDriver,
  parsePositiveInt,
  parseQuestionsJson,
  parseStageNumber,
  writeJson,
} from './shared.js';

export function registerRunCommand(program: Command, setExitCode: (code: number) => void): void {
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
}

export function registerWatchCommand(program: Command, setExitCode: (code: number) => void): void {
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
}

export function registerHookStopCommand(program: Command, setExitCode: (code: number) => void): void {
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
}

export function registerHookPreToolCommand(
  program: Command,
  setExitCode: (code: number) => void,
): void {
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
}

export function registerCheckpointCommand(
  program: Command,
  setExitCode: (code: number) => void,
): void {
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
          stage: parseStageNumber(opts.stage) as StageNumber,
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
}
