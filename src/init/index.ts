import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { ContractType, PackageManager } from '../core/config.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import { detectProject } from './detect.js';
import {
  COPILOT_INSTRUCTIONS_PATH,
  GITIGNORE_PATH,
  VERIFY_SCRIPT_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  VSCODE_SETTINGS_PATH,
  buildManagedFiles,
  hasCopilotDeliverGitignoreEntry,
  hasManagedInstructionsMarkers,
  mergeCopilotInstructions,
  mergeGitignore,
} from './templates.js';

export type InitActionType = 'create' | 'update' | 'skip' | 'conflict';

export interface InitOptions {
  cwd: string;
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
  contractType?: ContractType;
  commandRunner?: CommandRunner;
  git?: GitClient;
  confirmFn?: (plan: InitPlan) => Promise<boolean>;
}

export interface InitFileAction {
  path: string;
  action: InitActionType;
  reason: string;
  content?: string;
}

export interface InitPlan {
  cwd: string;
  hasPackageJson: boolean;
  packageManager?: PackageManager;
  contractType: ContractType;
  actions: InitFileAction[];
  warnings: string[];
}

export interface InitResult {
  ok: boolean;
  dryRun: boolean;
  plan: InitPlan;
  writtenFiles: string[];
  skippedFiles: string[];
}

async function readExistingText(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function promptForConfirmation(plan: InitPlan): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const count = plan.actions.filter(
      (item) => item.action === 'create' || item.action === 'update',
    ).length;
    const answer = await rl.question(
      `Apply ${count} copilot-deliver init change(s) in ${plan.cwd}? [y/N] `,
    );
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } finally {
    rl.close();
  }
}

export async function planInit(options: InitOptions): Promise<InitPlan> {
  const cwd = path.resolve(options.cwd);
  const detection = await detectProject(cwd, options.contractType);

  if (!detection.hasPackageJson) {
    return {
      cwd,
      hasPackageJson: false,
      contractType: 'none',
      actions: [],
      warnings: detection.warnings,
    };
  }

  const force = options.force === true;
  const { files, copilotInstructionsFencedBlock } = buildManagedFiles(detection);
  const actions: InitFileAction[] = [];
  const warnings: string[] = [...detection.warnings];

  for (const file of files) {
    const targetPath = path.join(cwd, file.path);
    const existing = await readExistingText(targetPath);

    if (file.path === GITIGNORE_PATH) {
      if (existing === null) {
        actions.push({
          path: file.path,
          action: 'create',
          reason: 'Create .gitignore ignoring .copilot-deliver/ artifacts',
          content: file.content,
        });
      } else if (hasCopilotDeliverGitignoreEntry(existing)) {
        actions.push({
          path: file.path,
          action: 'skip',
          reason: '.gitignore already excludes .copilot-deliver/',
        });
      } else {
        actions.push({
          path: file.path,
          action: 'update',
          reason: 'Preserve existing .gitignore rules and append .copilot-deliver/',
          content: mergeGitignore(existing),
        });
      }
      continue;
    }

    if (file.path === VSCODE_SETTINGS_PATH && existing !== null) {
      if (existing === file.content) {
        actions.push({
          path: file.path,
          action: 'skip',
          reason: 'Existing .vscode/settings.json already matches recommended copilot-deliver settings',
        });
        continue;
      }

      const recommendedPath = path.join(cwd, VSCODE_RECOMMENDED_SETTINGS_PATH);
      const existingRecommended = await readExistingText(recommendedPath);
      if (existingRecommended === null) {
        actions.push({
          path: VSCODE_RECOMMENDED_SETTINGS_PATH,
          action: 'create',
          reason:
            'Preserve existing .vscode/settings.json and write recommended safe terminal auto-approve settings separately',
          content: file.content,
        });
      } else if (force) {
        actions.push({
          path: VSCODE_RECOMMENDED_SETTINGS_PATH,
          action: 'update',
          reason: `Overwrite ${VSCODE_RECOMMENDED_SETTINGS_PATH} (--force) while preserving ${VSCODE_SETTINGS_PATH}`,
          content: file.content,
        });
      } else {
        actions.push({
          path: VSCODE_RECOMMENDED_SETTINGS_PATH,
          action: 'skip',
          reason: `${VSCODE_RECOMMENDED_SETTINGS_PATH} already exists (use --force to refresh)`,
        });
      }
      warnings.push(
        `Existing ${VSCODE_SETTINGS_PATH} was preserved. Review and merge safe terminal auto-approve keys from ${VSCODE_RECOMMENDED_SETTINGS_PATH}.`,
      );
      continue;
    }

    if (file.path === COPILOT_INSTRUCTIONS_PATH) {
      if (existing === null) {
        actions.push({
          path: file.path,
          action: 'create',
          reason: 'Create concise repository Copilot instructions',
          content: file.content,
        });
      } else if (!hasManagedInstructionsMarkers(existing)) {
        actions.push({
          path: file.path,
          action: 'update',
          reason: 'Preserve existing instructions and append fenced copilot-deliver block',
          content: mergeCopilotInstructions(existing, copilotInstructionsFencedBlock, force),
        });
      } else if (force) {
        actions.push({
          path: file.path,
          action: 'update',
          reason: 'Refresh fenced copilot-deliver block while preserving surrounding user content',
          content: mergeCopilotInstructions(existing, copilotInstructionsFencedBlock, true),
        });
      } else {
        actions.push({
          path: file.path,
          action: 'skip',
          reason: 'Managed copilot-deliver section already exists (use --force to refresh)',
        });
      }
      continue;
    }

    if (existing === null) {
      actions.push({
        path: file.path,
        action: 'create',
        reason: `Create ${file.path}`,
        content: file.content,
      });
    } else if (force) {
      actions.push({
        path: file.path,
        action: 'update',
        reason: `Overwrite existing ${file.path} (--force)`,
        content: file.content,
      });
    } else {
      actions.push({
        path: file.path,
        action: 'skip',
        reason: `File already exists (use --force to overwrite)`,
      });
    }
  }

  return {
    cwd,
    hasPackageJson: true,
    packageManager: detection.packageManager,
    contractType: detection.contract.type,
    actions,
    warnings,
  };
}

export async function runInit(options: InitOptions): Promise<InitResult> {
  const plan = await planInit(options);
  const dryRun = options.dryRun === true;
  const skippedFiles = plan.actions
    .filter((item) => item.action === 'skip')
    .map((item) => item.path);

  if (!plan.hasPackageJson) {
    return {
      ok: false,
      dryRun,
      plan,
      writtenFiles: [],
      skippedFiles: [],
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      plan,
      writtenFiles: [],
      skippedFiles,
    };
  }

  const hasWrites = plan.actions.some(
    (item) => item.action === 'create' || item.action === 'update',
  );

  if (!options.yes && hasWrites) {
    if (options.confirmFn) {
      const confirmed = await options.confirmFn(plan);
      if (!confirmed) {
        return {
          ok: false,
          dryRun: false,
          plan,
          writtenFiles: [],
          skippedFiles,
        };
      }
    } else if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return {
        ok: false,
        dryRun: false,
        plan: {
          ...plan,
          warnings: [
            ...plan.warnings,
            'Non-interactive environment detected without --yes. Re-run with --yes to apply changes or --dry-run to preview them.',
          ],
        },
        writtenFiles: [],
        skippedFiles,
      };
    } else {
      const confirmed = await promptForConfirmation(plan);
      if (!confirmed) {
        return {
          ok: false,
          dryRun: false,
          plan,
          writtenFiles: [],
          skippedFiles,
        };
      }
    }
  }

  const writtenFiles: string[] = [];
  for (const item of plan.actions) {
    if ((item.action !== 'create' && item.action !== 'update') || item.content === undefined) {
      continue;
    }
    const targetPath = path.join(plan.cwd, item.path);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, item.content, 'utf8');
    if (item.path === VERIFY_SCRIPT_PATH) {
      await chmod(targetPath, 0o755);
    }
    writtenFiles.push(item.path);
  }

  return {
    ok: true,
    dryRun: false,
    plan,
    writtenFiles,
    skippedFiles,
  };
}
