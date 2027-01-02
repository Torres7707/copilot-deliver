import { type Command } from 'commander';
import { ConfigError } from '../core/errors.js';
import { renderUpgradePreview, runInit, type InitResult } from '../init/index.js';
import { parseContractType } from './init-parse.js';
import { writeJson } from './shared.js';

function writeUpgradeText(result: InitResult): void {
  if (result.dryRun) {
    process.stdout.write(
      renderUpgradePreview({
        cwd: result.plan.cwd,
        hasPackageJson: result.plan.hasPackageJson,
        actions: result.plan.actions.map((action) => ({
          path: action.path,
          action:
            action.action === 'create'
              ? ('create' as const)
              : action.action === 'update'
                ? ('update' as const)
                : ('skip' as const),
          reason: action.reason,
          ...(action.content !== undefined ? { content: action.content } : {}),
        })),
        preservedCustomSkills: result.plan.preservedCustomSkills,
        warnings: result.plan.warnings,
      }),
    );
    return;
  }
  if (result.ok) {
    process.stdout.write(
      `Applied ${result.writtenFiles.length} upgrade action(s) (${result.skippedFiles.length} skipped).\n`,
    );
    if (result.writtenFiles.length > 0) {
      process.stdout.write(
        'Rollback manifest recorded; restore with `copilot-deliver init --rollback --yes`.\n',
      );
    }
  } else {
    process.stdout.write(
      `Aborted upgrade (${result.plan.actions.length} action(s) planned, 0 applied).\n`,
    );
  }
  for (const warning of result.plan.warnings) {
    process.stdout.write(`Warning: ${warning}\n`);
  }
}

function writeRollbackText(result: InitResult): void {
  const actions = result.plan.actions;
  if (result.dryRun) {
    process.stdout.write(`Planned rollback of ${actions.length} file(s).\n`);
    for (const action of actions) {
      process.stdout.write(`  ${action.path} (${action.action})\n`);
    }
  } else if (result.ok) {
    process.stdout.write(`Rolled back ${result.writtenFiles.length} file(s).\n`);
    for (const changed of result.writtenFiles) {
      process.stdout.write(`  ${changed}\n`);
    }
  } else {
    process.stdout.write(
      `Aborted rollback (${actions.length} action(s) planned, ${result.writtenFiles.length} applied).\n`,
    );
    for (const changed of result.writtenFiles) {
      process.stdout.write(`  restored ${changed}\n`);
    }
  }
  for (const warning of result.plan.warnings) {
    process.stdout.write(`Warning: ${warning}\n`);
  }
}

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
    .option('--upgrade', 'Non-destructively upgrade an existing project to v0.2.0 assets')
    .option('--rollback', 'Restore the state recorded by the previous v0.2.0 upgrade')
    .option('--contract <type>', 'Contract strategy (generated-from-schema|type-shared|manual|none)')
    .option('--json', 'Output JSON report')
    .action(
      async (opts: {
        cwd: string;
        yes?: boolean;
        dryRun?: boolean;
        force?: boolean;
        upgrade?: boolean;
        rollback?: boolean;
        contract?: string;
        json?: boolean;
      }) => {
        if (opts.upgrade === true && opts.rollback === true) {
          throw new ConfigError('--upgrade and --rollback cannot be combined.');
        }
        const result = await runInit({
          cwd: opts.cwd,
          yes: opts.yes,
          dryRun: opts.dryRun,
          force: opts.force,
          upgrade: opts.upgrade,
          rollback: opts.rollback,
          contractType: opts.contract ? parseContractType(opts.contract) : undefined,
        });
        if (opts.json) {
          writeJson(result);
        } else if (!result.plan.hasPackageJson) {
          process.stdout.write(`Refused: no package.json found in ${result.plan.cwd}.\n`);
          for (const warning of result.plan.warnings) {
            process.stdout.write(`${warning}\n`);
          }
        } else if (opts.upgrade === true) {
          writeUpgradeText(result);
        } else if (opts.rollback === true) {
          writeRollbackText(result);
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
