/** Upgrade flow (T16): non-destructive 0.1.2 -> v0.2.0 sources diff with safe rollback. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { detectProject } from './detect.js';
import {
  isCustomManagedSkill,
  managedRegistryFiles,
  neutralDetection,
  prepareFileAction,
  readExistingText,
  type FileAction,
} from './flow-copy.js';
import { checkUpgradeAssets, type UpgradeAssetIssue } from './flow-hazards.js';
import {
  normalizeManagedRelPath,
  removeSafeFile,
  resolveSafeTarget,
  sha256Text,
  writeSafeFile,
} from './flow-safety.js';
import {
  UPGRADE_SOURCES_VERSION,
  VERIFY_SCRIPT_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  VSCODE_SETTINGS_PATH,
} from './templates.js';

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
}

export interface RollbackEntry {
  path: string;
  action: 'create' | 'update';
  reason: string;
  beforeContent?: string;
  afterContent?: string;
  afterSha256?: string;
}

export interface UpgradeResult {
  ok: boolean;
  dryRun: boolean;
  plan: UpgradePlan;
  writtenFiles: string[];
  skippedFiles: string[];
  rollback: { entries: RollbackEntry[] } | null;
}

export interface RollbackOutcome {
  ok: boolean;
  rolledBack: boolean;
  reason: string;
  changedFiles: string[];
}

const ROLLBACK_MANIFEST_REL = path.join('.copilot-deliver', 'upgrade-rollback.json');

function allowedRollbackPaths(): Set<string> {
  const allowed = new Set<string>(
    managedRegistryFiles(neutralDetection()).map((file) => file.path),
  );
  allowed.add(VSCODE_RECOMMENDED_SETTINGS_PATH);
  return allowed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates one manifest entry fail-closed; only managed paths are accepted. */
function normalizeRollbackEntry(raw: unknown): RollbackEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  const relPath = raw.path;
  if (typeof relPath !== 'string' || normalizeManagedRelPath(relPath) === null) {
    return null;
  }
  if (!allowedRollbackPaths().has(relPath)) {
    return null;
  }
  const action = raw.action;
  if (action !== 'create' && action !== 'update') {
    return null;
  }
  const beforeContent =
    typeof raw.beforeContent === 'string'
      ? raw.beforeContent
      : action === 'update' && typeof raw.content === 'string'
        ? raw.content
        : undefined;
  const afterContent = typeof raw.afterContent === 'string' ? raw.afterContent : undefined;
  const afterSha256 = typeof raw.afterSha256 === 'string' ? raw.afterSha256 : undefined;
  if (action === 'update' && beforeContent === undefined) {
    return null;
  }
  if (afterSha256 !== undefined && (afterContent === undefined || sha256Text(afterContent) !== afterSha256)) {
    return null;
  }
  return {
    path: relPath,
    action,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    ...(beforeContent !== undefined ? { beforeContent } : {}),
    ...(afterContent !== undefined ? { afterContent } : {}),
    ...(afterSha256 !== undefined ? { afterSha256 } : {}),
  };
}

/** Reads the manifest the previous upgrade wrote; corrupt or forged manifests are ignored. */
export async function loadRollbackManifest(cwd: string): Promise<RollbackEntry[] | null> {
  const base = path.resolve(cwd);
  const target = await resolveSafeTarget(base, ROLLBACK_MANIFEST_REL);
  if (!target.ok || !target.exists) {
    return null;
  }
  let raw: string;
  try {
    raw = await readFile(target.absolutePath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      return null;
    }
    if (parsed.version !== undefined && parsed.version !== 1 && parsed.version !== 2) {
      return null;
    }
    const entries: RollbackEntry[] = [];
    for (const candidate of parsed.entries) {
      const normalized = normalizeRollbackEntry(candidate);
      if (normalized === null) {
        return null;
      }
      entries.push(normalized);
    }
    return entries.length > 0 ? entries : null;
  } catch {
    return null;
  }
}

/**
 * Public rollback entry point. Restores only managed files that still match the upgraded bytes;
 * files missing, modified after the upgrade, or reachable through a symlink are preserved.
 */
export async function runRollback(
  cwd: string,
  record: { entries: RollbackEntry[] },
): Promise<RollbackOutcome> {
  const base = path.resolve(cwd);
  if (!Array.isArray(record.entries) || record.entries.length === 0) {
    return { ok: true, rolledBack: false, reason: 'No rollback entries to restore', changedFiles: [] };
  }
  const normalized: RollbackEntry[] = [];
  for (const raw of record.entries) {
    const entry = normalizeRollbackEntry(raw);
    if (entry === null) {
      return { ok: false, rolledBack: false, reason: 'Refusing invalid rollback manifest entry', changedFiles: [] };
    }
    normalized.push(entry);
  }

  let changed = false;
  const changedFiles: string[] = [];
  const conflicts: string[] = [];
  for (const entry of normalized) {
    const target = await resolveSafeTarget(base, entry.path);
    if (!target.ok) {
      conflicts.push(`${entry.path} (${target.reason})`);
      continue;
    }
    if (!target.exists) {
      if (entry.action === 'create') {
        continue;
      }
      conflicts.push(`${entry.path} (missing)`);
      continue;
    }
    let current: string;
    try {
      current = await readFile(target.absolutePath, 'utf8');
    } catch {
      conflicts.push(`${entry.path} (unreadable)`);
      continue;
    }
    if (entry.action === 'create') {
      if (entry.afterContent !== undefined && current !== entry.afterContent) {
        conflicts.push(`${entry.path} (modified after upgrade)`);
        continue;
      }
      const removed = await removeSafeFile(base, entry.path);
      if (removed.removed) {
        changed = true;
        changedFiles.push(entry.path);
      } else if (removed.reason !== undefined) {
        conflicts.push(`${entry.path} (${removed.reason})`);
      }
      continue;
    }
    if (current === entry.beforeContent) {
      continue;
    }
    if (entry.afterContent === undefined) {
      conflicts.push(`${entry.path} (cannot verify unmodified)`);
      continue;
    }
    if (current !== entry.afterContent) {
      conflicts.push(`${entry.path} (modified after upgrade)`);
      continue;
    }
    try {
      await writeSafeFile(base, entry.path, entry.beforeContent as string);
      changed = true;
      changedFiles.push(entry.path);
    } catch (err) {
      conflicts.push(`${entry.path} (${err instanceof Error ? err.message : 'write refused'})`);
    }
  }

  if (conflicts.length === 0) {
    const manifest = await loadRollbackManifest(base);
    if (manifest !== null) {
      const covered = new Set(normalized.map((entry) => entry.path));
      if (manifest.every((entry) => covered.has(entry.path))) {
        await removeSafeFile(base, ROLLBACK_MANIFEST_REL);
      }
    }
  }
  if (conflicts.length > 0) {
    return {
      ok: false,
      rolledBack: changed,
      reason: `Preserved ${conflicts.length} file(s): ${conflicts.join('; ')}`,
      changedFiles,
    };
  }
  return {
    ok: true,
    rolledBack: changed,
    reason: changed
      ? `Rolled back ${normalized.length} file(s) to their previous state`
      : 'No files needed rollback',
    changedFiles,
  };
}

/** Plain-text preview of the planned diff; safe to print in a terminal or a chat. */
export function renderUpgradePreview(plan: UpgradePlan): string {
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
    };
  }

  const files = managedRegistryFiles(detection);
  const force = options.force === true;
  const actions: FileAction[] = [];
  const preservedCustomSkills: string[] = [];
  const warnings: string[] = [...detection.warnings];
  const issues = await checkUpgradeAssets(cwd);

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

/** Rollback backups are written before any target file so an interrupted upgrade is recoverable. */
async function writeRollbackManifest(cwd: string, entries: RollbackEntry[]): Promise<void> {
  const manifest = {
    version: 2,
    sourcesVersion: UPGRADE_SOURCES_VERSION,
    createdAt: new Date().toISOString(),
    entries,
  };
  await writeSafeFile(cwd, ROLLBACK_MANIFEST_REL, `${JSON.stringify(manifest, null, 2)}\n`);
}

function mergeRollbackEntries(
  previous: RollbackEntry[] | null,
  planned: RollbackEntry[],
): RollbackEntry[] {
  const merged = new Map<string, RollbackEntry>();
  for (const entry of previous ?? []) {
    merged.set(entry.path, entry);
  }
  for (const entry of planned) {
    const existing = merged.get(entry.path);
    if (existing === undefined) {
      merged.set(entry.path, entry);
      continue;
    }
    merged.set(entry.path, {
      path: entry.path,
      action: existing.action,
      reason: entry.reason,
      ...(existing.beforeContent !== undefined ? { beforeContent: existing.beforeContent } : {}),
      ...(entry.afterContent !== undefined ? { afterContent: entry.afterContent } : {}),
      ...(entry.afterSha256 !== undefined ? { afterSha256: entry.afterSha256 } : {}),
    });
  }
  return [...merged.values()];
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
