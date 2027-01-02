/** Upgrade flow (T16): non-destructive 0.1.2 -> v0.2.0 sources diff with safe rollback. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { detectProject } from './detect.js';
import {
  isCustomManagedSkill,
  managedRegistryFiles,
  prepareFileAction,
  readExistingText,
  type FileAction,
} from './flow-copy.js';
import {
  checkUpgradeAssets,
  isBlockingUpgradeHazard,
  type UpgradeAssetIssue,
} from './flow-hazards.js';
import { resolveSafeTarget, sha256Text, writeSafeFile } from './flow-safety.js';
import {
  UPGRADE_SOURCES_VERSION,
  VERIFY_SCRIPT_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  VSCODE_SETTINGS_PATH,
} from './templates.js';
import {
  ROLLBACK_MANIFEST_REL,
  loadRollbackManifest,
  mergeRollbackEntries,
  runRollback,
  writeRollbackManifest,
  type RollbackEntry,
  type RollbackOutcome,
} from './upgrade-rollback.js';

export {
  ROLLBACK_MANIFEST_REL,
  loadRollbackManifest,
  runRollback,
  type RollbackEntry,
  type RollbackOutcome,
};

export interface UpgradeOptions {
  cwd: string;
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
  contractType?: Parameters<typeof detectProject>[1];
  /** Legacy hint accepted for API compatibility; upgrade always re-plans against current disk. */
  plan?: UpgradePlan;
}

export interface UpgradePlan {
  cwd: string;
  hasPackageJson: boolean;
  actions: FileAction[];
  preservedCustomSkills: string[];
  warnings: string[];
  /** Hazards that refuse apply even with `--yes`; empty for a clean plan. */
  blockingHazards: UpgradeAssetIssue[];
}

export interface UpgradeResult {
  ok: boolean;
  dryRun: boolean;
  plan: UpgradePlan;
  writtenFiles: string[];
  skippedFiles: string[];
  rollback: { entries: RollbackEntry[] } | null;
}

/** Fields the plain-text preview needs; hazards are already rendered in `warnings`. */
export type UpgradePreviewPlan = Omit<UpgradePlan, 'blockingHazards'>;

/** Plain-text preview of the planned diff; safe to print in a terminal or a chat. */
export function renderUpgradePreview(plan: UpgradePreviewPlan): string {
  const lines: string[] = [
    'copilot-deliver upgrade preview (non-destructive; rollback always available)',
    `Sources: v0.1.2 -> v0.2.0 templates (registry v${UPGRADE_SOURCES_VERSION})`,
    `Target: ${plan.cwd}`,
    `Planned actions: ${plan.actions.length}`,
  ];
  for (const action of plan.actions) {
    const marker = action.action === 'create' ? '+' : action.action === 'update' ? '~' : '=';
    lines.push(`${marker} ${action.action.toUpperCase().padEnd(6)} ${action.path}`);
    lines.push(`    ${action.reason}`);
  }
  for (const skill of plan.preservedCustomSkills) {
    lines.push(`= SKIP   ${skill} (team-owned, preserved)`);
  }
  for (const warning of plan.warnings) {
    lines.push(`Warning: ${warning}`);
  }
  lines.push('Apply with: copilot-deliver init --upgrade --yes');
  return `${lines.join('\n')}\n`;
}

function formatHazard(issue: UpgradeAssetIssue): string {
  return `Upgrade hazard [${issue.kind}] ${issue.path}: ${issue.detail}`;
}

/** Idempotent upgrade plan: comparing current bytes with the sources decides every action. */
export async function planUpgrade(options: UpgradeOptions): Promise<UpgradePlan> {
  const cwd = path.resolve(options.cwd);
  const detection = await detectProject(cwd, options.contractType);
  if (!detection.hasPackageJson) {
    return {
      cwd,
      hasPackageJson: false,
      actions: [],
      preservedCustomSkills: [],
      warnings: ['no package.json found; run init in a project directory first'],
      blockingHazards: [],
    };
  }

  const files = managedRegistryFiles(detection);
  const force = options.force === true;
  const actions: FileAction[] = [];
  const preservedCustomSkills: string[] = [];
  const warnings: string[] = [...detection.warnings];
  const issues = await checkUpgradeAssets(cwd);
  const blockingHazards = issues.filter(isBlockingUpgradeHazard);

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
    if (file.path === '.copilot-deliver.json' && existing !== null && existing !== file.content) {
      warnings.push('Existing .copilot-deliver.json is preserved; review new v0.2.0 fields manually');
    }
    if (
      file.path.startsWith('.github/skills/') &&
      existing !== null &&
      isCustomManagedSkill(file.path, existing)
    ) {
      preservedCustomSkills.push(file.path);
    }
    actions.push(
      prepareFileAction({
        file,
        existing,
        force,
        mode: 'upgrade',
        ...(recommendedExisting !== undefined ? { recommendedExisting } : {}),
      }),
    );
  }

  warnings.push(
    ...issues.map(formatHazard),
    'Upgrade only writes repository files; no global VS Code setting is edited',
    'Existing .vscode/settings.json, custom config, user CODEOWNERS lines, hook order, feature-map and user tests are preserved',
    'Run `copilot-deliver init --upgrade --rollback` to restore the previous state',
  );

  return {
    cwd,
    hasPackageJson: true,
    actions,
    preservedCustomSkills,
    warnings,
    blockingHazards,
  };
}

/** Plain-text upgrade notes shown in the plugin README (T16 upgrade surface). */
export function findMigrationNotes(): string[] {
  return [
    '## Upgrading from 0.1.2',
    '',
    'Run `copilot-deliver init --upgrade --dry-run` first: it prints a non-destructive',
    'diff against the current sources (templates registry v' +
      `${UPGRADE_SOURCES_VERSION})` +
      ' and writes nothing.',
    '',
    '- Existing `.copilot-deliver.json`, `.vscode/settings.json`, user CODEOWNERS lines, hook order and user tests are preserved.',
    '- A same-name custom skill is skipped, never overwritten; official 0.1.2 skills are refreshed safely.',
    '- New v0.2.0 `/grill-spec` skill, read-only verifier prompt, UI `agentStop` hook and updated deliver assets are added.',
    '- The native handoff card stays closed (P1 BLOCKED); manual fresh chat with `deliver-verifier` on a distinct model is the fallback.',
    '- `copilot-deliver init --upgrade --rollback` restores every managed file the previous upgrade wrote, preserving files edited afterwards.',
    '- Upgrade never edits global VS Code settings and never grants approval.',
  ];
}

export async function runUpgrade(options: UpgradeOptions): Promise<UpgradeResult> {
  // Re-plan against current disk so a stale preview cannot overwrite later user edits.
  const plan = await planUpgrade(options);
  const cwd = path.resolve(plan.cwd);
  const dryRun = options.dryRun === true;
  const skippedFiles = plan.actions.filter((item) => item.action === 'skip').map((item) => item.path);

  if (!plan.hasPackageJson || dryRun) {
    return {
      ok: plan.hasPackageJson,
      dryRun,
      plan,
      writtenFiles: [],
      skippedFiles,
      rollback: null,
    };
  }
  if (plan.blockingHazards.length > 0) {
    return { ok: false, dryRun: false, plan, writtenFiles: [], skippedFiles, rollback: null };
  }

  const writes = plan.actions.filter(
    (item) => (item.action === 'create' || item.action === 'update') && item.content !== undefined,
  );
  if (writes.length === 0) {
    return {
      ok: true,
      dryRun: false,
      plan,
      writtenFiles: [],
      skippedFiles,
      rollback: { entries: [] },
    };
  }
  if (options.yes !== true) {
    return { ok: false, dryRun: false, plan, writtenFiles: [], skippedFiles, rollback: null };
  }

  const plannedEntries: RollbackEntry[] = [];
  for (const action of writes) {
    const content = action.content as string;
    const target = await resolveSafeTarget(cwd, action.path);
    if (!target.ok) {
      throw new Error(`Refusing upgrade target ${action.path}: ${target.reason}`);
    }
    const previous = target.exists ? await readFile(target.absolutePath, 'utf8') : null;
    if (action.action === 'create' && previous !== null) {
      throw new Error(`Refusing to overwrite file created during upgrade: ${action.path}`);
    }
    if (action.action === 'update' && previous === null) {
      throw new Error(`Expected existing file to update: ${action.path}`);
    }
    plannedEntries.push({
      path: action.path,
      action: action.action === 'create' ? 'create' : 'update',
      reason: action.reason,
      ...(previous !== null ? { beforeContent: previous } : {}),
      afterContent: content,
      afterSha256: sha256Text(content),
    });
  }

  const previousManifest = await loadRollbackManifest(cwd);
  const manifestEntries = mergeRollbackEntries(previousManifest, plannedEntries);
  await writeRollbackManifest(cwd, manifestEntries);

  const writtenFiles: string[] = [];
  for (const action of writes) {
    await writeSafeFile(cwd, action.path, action.content as string, {
      ...(action.path === VERIFY_SCRIPT_PATH ? { mode: 0o755 } : {}),
    });
    writtenFiles.push(action.path);
  }

  return {
    ok: true,
    dryRun: false,
    plan,
    writtenFiles,
    skippedFiles,
    rollback: { entries: manifestEntries },
  };
}
