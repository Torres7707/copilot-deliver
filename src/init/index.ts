import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { ContractType, PackageManager } from '../core/config.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import { detectProject } from './detect.js';
import {
  isCustomManagedSkill,
  prepareFileAction,
  readExistingText,
  writeManagedFile,
} from './flow-copy.js';
import {
  buildManagedFiles,
  VERIFY_SCRIPT_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  VSCODE_SETTINGS_PATH,
} from './templates.js';
import {
  loadRollbackManifest,
  planUpgrade,
  renderUpgradePreview,
  runRollback,
  runUpgrade,
  type UpgradePlan,
} from './upgrade.js';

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
  /** v0.2.0: upgrade an existing project instead of a fresh scaffold. */
  upgrade?: boolean;
  /** v0.2.0: restore the state recorded by the previous upgrade. */
  rollback?: boolean;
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
  /** Files the user customized; preserved byte-for-byte by init and upgrade. */
  preservedCustomSkills: string[];
}

export interface InitResult {
  ok: boolean;
  dryRun: boolean;
  plan: InitPlan;
  writtenFiles: string[];
  skippedFiles: string[];
}

async function promptForConfirmation(plan: InitPlan): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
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

function toInitAction(action: { path: string; action: string; reason: string; content?: string }): InitFileAction {
  return {
    path: action.path,
    action: action.action === 'create' ? 'create' : action.action === 'update' ? 'update' : 'skip',
    reason: action.reason,
    content: action.content,
  };
}

/** Fresh install: create the full managed registry plus optional v0.2.0 assets. */
async function planFreshInit(options: InitOptions): Promise<InitPlan> {
  const cwd = path.resolve(options.cwd);
  const detection = await detectProject(cwd, options.contractType);

  if (!detection.hasPackageJson) {
    return {
      cwd,
      hasPackageJson: false,
      contractType: 'none',
      actions: [],
      warnings: detection.warnings,
      preservedCustomSkills: [],
    };
  }

  const force = options.force === true;
  const { files } = buildManagedFiles(detection);
  const warnings: string[] = [];
  const actions: InitFileAction[] = [];
  const preservedCustomSkills: string[] = [];

  for (const file of files) {
    const existing = await readExistingText(path.join(cwd, file.path));
    let recommendedExisting: string | null | undefined;
    if (file.path === VSCODE_SETTINGS_PATH && existing !== null) {
      recommendedExisting = await readExistingText(path.join(cwd, VSCODE_RECOMMENDED_SETTINGS_PATH));
      if (existing !== file.content) {
        warnings.push(
          `Existing ${VSCODE_SETTINGS_PATH} was preserved; review and merge safe keys from ${VSCODE_RECOMMENDED_SETTINGS_PATH}.`,
        );
      }
    }
    if (
      file.path.startsWith('.github/skills/') &&
      existing !== null &&
      isCustomManagedSkill(file.path, existing)
    ) {
      preservedCustomSkills.push(file.path);
    }
    actions.push(
      toInitAction(
        prepareFileAction({
          file,
          existing,
          force,
          mode: 'init',
          ...(recommendedExisting !== undefined ? { recommendedExisting } : {}),
        }),
      ),
    );
  }

  return {
    cwd,
    hasPackageJson: true,
    packageManager: detection.packageManager,
    contractType: detection.contract.type,
    actions,
    warnings: [...detection.warnings, ...warnings],
    preservedCustomSkills,
  };
}

async function planUpgradeInit(options: InitOptions): Promise<UpgradePlan> {
  return planUpgrade({ cwd: options.cwd, force: options.force });
}

export async function planInit(options: InitOptions): Promise<InitPlan> {
  if (options.upgrade === true) {
    const plan = await planUpgradeInit(options);
    return {
      cwd: plan.cwd,
      hasPackageJson: plan.hasPackageJson,
      packageManager: undefined,
      contractType: 'none',
      actions: plan.actions.map(toInitAction),
      warnings: plan.warnings,
      preservedCustomSkills: plan.preservedCustomSkills,
    };
  }

  if (options.rollback === true) {
    const manifest = await loadRollbackManifest(options.cwd);
    return {
      cwd: path.resolve(options.cwd),
      hasPackageJson: true,
      contractType: 'none',
      actions: (manifest ?? []).map((entry: { path: string; action: string; content?: string }) => ({
        path: entry.path,
        action: entry.action === 'create' ? 'create' : 'update',
        reason: `Restore ${entry.path} to its previous state (upgrade rollback)`,
      })),
      warnings:
        manifest === null || manifest.length === 0
          ? ['No upgrade rollback manifest found; nothing to restore']
          : [],
      preservedCustomSkills: [],
    };
  }

  return planFreshInit(options);
}

/** Shared consent gate: `--yes` skips it; otherwise confirmFn, TTY prompt, or refusal. */
async function requestConfirmation(
  plan: InitPlan,
  options: InitOptions,
  skippedFiles: string[],
): Promise<InitResult | null> {
  if (options.yes) {
    return null;
  }
  if (options.confirmFn) {
    const confirmed = await options.confirmFn(plan);
    return confirmed ? null : { ok: false, dryRun: false, plan, writtenFiles: [], skippedFiles };
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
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
  }
  const confirmed = await promptForConfirmation(plan);
  return confirmed ? null : { ok: false, dryRun: false, plan, writtenFiles: [], skippedFiles };
}

export async function runInit(options: InitOptions): Promise<InitResult> {
  const plan = await planInit(options);
  const dryRun = options.dryRun === true;

  if (options.rollback === true) {
    const manifest = await loadRollbackManifest(options.cwd);
    if (manifest === null || manifest.length === 0) {
      return { ok: false, dryRun, plan, writtenFiles: [], skippedFiles: [] };
    }
    if (dryRun) {
      return { ok: true, dryRun: true, plan, writtenFiles: [], skippedFiles: [] };
    }
    const cancelled = await requestConfirmation(plan, options, []);
    if (cancelled !== null) {
      return cancelled;
    }
    const outcome = await runRollback(path.resolve(options.cwd), { entries: manifest });
    return { ok: outcome.ok, dryRun, plan, writtenFiles: outcome.changedFiles, skippedFiles: [] };
  }

  if (options.upgrade === true) {
    const result = await runUpgrade({
      cwd: options.cwd,
      yes: options.yes,
      dryRun: options.dryRun,
      force: options.force,
      plan: {
        cwd: plan.cwd,
        hasPackageJson: plan.hasPackageJson,
        actions: plan.actions.map((action) => ({
          path: action.path,
          action: action.action === 'update' ? 'update' : action.action === 'create' ? 'create' : 'skip',
          reason: action.reason,
          content: action.content,
        })),
        preservedCustomSkills: plan.preservedCustomSkills,
        warnings: plan.warnings,
      },
    });
    return {
      ok: result.ok,
      dryRun: result.dryRun,
      plan,
      writtenFiles: result.writtenFiles,
      skippedFiles: result.skippedFiles,
    };
  }

  const skippedFiles = plan.actions
    .filter((item) => item.action === 'skip')
    .map((item) => item.path);

  if (!plan.hasPackageJson) {
    return { ok: false, dryRun, plan, writtenFiles: [], skippedFiles: [] };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, plan, writtenFiles: [], skippedFiles };
  }

  const hasWrites = plan.actions.some(
    (item) => item.action === 'create' || item.action === 'update',
  );

  if (hasWrites) {
    const cancelled = await requestConfirmation(plan, options, skippedFiles);
    if (cancelled !== null) {
      return cancelled;
    }
  }

  const writtenFiles: string[] = [];
  for (const item of plan.actions) {
    if ((item.action !== 'create' && item.action !== 'update') || item.content === undefined) {
      continue;
    }
    await writeManagedFile(plan.cwd, item.path, item.content, {
      executable: item.path === VERIFY_SCRIPT_PATH,
    });
    writtenFiles.push(item.path);
  }

  return { ok: true, dryRun: false, plan, writtenFiles, skippedFiles };
}

export { buildManagedFiles, renderUpgradePreview };
