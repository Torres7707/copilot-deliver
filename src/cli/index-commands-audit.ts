import { type Command } from 'commander';
import { runAudit } from '../audit/index.js';
import { runDoctor } from '../doctor/index.js';
import {
  checkEvidenceManifest,
  resolveEvidenceManifestPath,
  runEvidence,
} from '../evidence/index.js';
import { formatLogsText, runLogs } from '../logs/index.js';
import { runVerify } from '../verify/index.js';
import { parseMode, parsePositiveInt, writeJson } from './shared.js';

export function registerDoctorCommand(program: Command, setExitCode: (code: number) => void): void {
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
}

export function registerAuditCommand(program: Command, setExitCode: (code: number) => void): void {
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
}

export function registerVerifyCommand(program: Command, setExitCode: (code: number) => void): void {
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
}

export function registerEvidenceCommand(
  program: Command,
  setExitCode: (code: number) => void,
): void {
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
          const { ConfigError } = await import('../core/errors.js');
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
}

export function registerLogsCommand(program: Command, setExitCode: (code: number) => void): void {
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
}
