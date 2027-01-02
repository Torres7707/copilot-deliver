import { type Command } from 'commander';
import { runInit } from '../init/index.js';
import { parseContractType } from './init-parse.js';
import { writeJson } from './shared.js';

/** The `init` registration keeps the closure it needs: it reports its exit code back to the owner. */
export function registerInitCommand(
  program: Command & { setUiExitCode?: (code: number) => void },
  reportExitCode: (code: number) => void,
): void {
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
        reportExitCode(result.ok ? 0 : 1);
      },
    );
}
