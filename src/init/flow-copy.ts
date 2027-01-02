/**
 * File-copy semantics shared by init and upgrade (T16).
 *
 * Managed files are refreshed from the current sources while user-owned files keep their bytes
 * and their place. User-owned files are only created when absent or merged when safe.
 */
import { access } from 'node:fs/promises';
import type { DetectedProject } from './detect.js';
import { readSafeText, writeSafeFile } from './flow-safety.js';
import { mergeManagedHooks } from './flow-hooks.js';
import {
  HANDOFF_VERIFIER_PROMPT_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  VSCODE_SETTINGS_PATH,
  GITIGNORE_PATH,
  COPILOT_INSTRUCTIONS_PATH,
} from './templates-registry.js';
import {
  COPILOT_INSTRUCTIONS_END,
  COPILOT_INSTRUCTIONS_START,
  hasCopilotDeliverGitignoreEntry,
  mergeCopilotInstructions,
  mergeGitignore,
  type ManagedTemplateFile,
} from './templates-instructions.js';
import { buildManagedFiles } from './templates.js';
import {
  MANAGED_SKILL_PATHS,
  idealSkillContent,
  isCustomManagedSkill,
} from './flow-skills.js';

export { MANAGED_SKILL_PATHS, isCustomManagedSkill } from './flow-skills.js';
export { checkUpgradeAssets, inspectProjectAssets, type UpgradeAssetIssue } from './flow-hazards.js';

export type FileActionKind = 'create' | 'update' | 'skip';

export interface FileAction {
  path: string;
  action: FileActionKind;
  reason: string;
  content?: string;
}

export const USER_OWNED_PATHS: readonly string[] = [
  GITIGNORE_PATH,
  VSCODE_SETTINGS_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  '.github/CODEOWNERS',
];

export function isUserOwnedPath(relPath: string): boolean {
  return USER_OWNED_PATHS.includes(relPath);
}

export function isManagedSkillPath(relPath: string): boolean {
  return MANAGED_SKILL_PATHS.includes(relPath);
}

export async function readExistingText(filePath: string): Promise<string | null> {
  try {
    await access(filePath);
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  return readSafeText(filePath);
}

/** Managed fenced block of a merged instructions file. */
export function extractManagedBlock(content: string): string | null {
  const start = content.indexOf(COPILOT_INSTRUCTIONS_START);
  const end = content.indexOf(COPILOT_INSTRUCTIONS_END);
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  return content.slice(start, end + COPILOT_INSTRUCTIONS_END.length);
}

/**
 * Canonical neutral detection used only to render/compare detection-independent managed assets.
 */
export function neutralDetection(): DetectedProject {
  return {
    hasPackageJson: true,
    packageManager: 'npm' as const,
    monorepo: false,
    workspacePackages: [],
    commands: {},
    contract: { type: 'none' as const },
    unitTest: {
      runner: 'custom' as const,
      reportFormat: 'jest-json' as const,
      coverageFormat: 'istanbul-json-summary' as const,
      coverageThresholds: { lines: 80, branches: 75 },
    },
    warnings: [],
  };
}

export interface PrepareFileActionOptions {
  file: ManagedTemplateFile;
  existing: string | null;
  force: boolean;
  mode: 'init' | 'upgrade';
  recommendedExisting?: string | null;
}

/** Decides one managed file with identical safety rules for init and upgrade. */
export function prepareFileAction(options: PrepareFileActionOptions): FileAction {
  const { file, existing, force, mode } = options;

  if (file.path === GITIGNORE_PATH) {
    if (existing === null) {
      return {
        path: file.path,
        action: 'create',
        reason: 'Create .gitignore ignoring .copilot-deliver/ artifacts',
        content: file.content,
      };
    }
    if (hasCopilotDeliverGitignoreEntry(existing)) {
      return { path: file.path, action: 'skip', reason: '.gitignore already excludes .copilot-deliver/' };
    }
    return {
      path: file.path,
      action: 'update',
      reason: 'Preserve existing .gitignore rules and append .copilot-deliver/',
      content: mergeGitignore(existing),
    };
  }

  if (file.path === VSCODE_SETTINGS_PATH) {
    if (existing === null) {
      return {
        path: file.path,
        action: 'create',
        reason: 'Create safe .vscode/settings.json with reversible terminal auto-approve rules',
        content: file.content,
      };
    }
    if (existing === file.content) {
      return {
        path: file.path,
        action: 'skip',
        reason: 'Existing .vscode/settings.json already matches recommended copilot-deliver settings',
      };
    }
    const recommendedPath = VSCODE_RECOMMENDED_SETTINGS_PATH;
    const recommendedExisting = options.recommendedExisting ?? null;
    if (recommendedExisting === null) {
      return {
        path: recommendedPath,
        action: 'create',
        reason:
          'Preserve existing .vscode/settings.json and write recommended safe terminal auto-approve settings separately',
        content: file.content,
      };
    }
    if (recommendedExisting === file.content) {
      return {
        path: recommendedPath,
        action: 'skip',
        reason: `${VSCODE_RECOMMENDED_SETTINGS_PATH} already matches recommended copilot-deliver settings`,
      };
    }
    if (force || mode === 'upgrade') {
      return {
        path: recommendedPath,
        action: 'update',
        reason: `Refresh ${VSCODE_RECOMMENDED_SETTINGS_PATH} while preserving ${VSCODE_SETTINGS_PATH}`,
        content: file.content,
      };
    }
    return {
      path: recommendedPath,
      action: 'skip',
      reason: `${VSCODE_RECOMMENDED_SETTINGS_PATH} already exists (use --force to refresh)`,
    };
  }

  if (file.path === COPILOT_INSTRUCTIONS_PATH) {
    if (existing === null) {
      return {
        path: file.path,
        action: 'create',
        reason: 'Create concise repository Copilot instructions',
        content: file.content,
      };
    }
    const managed = extractManagedBlock(existing);
    if (managed !== null) {
      const expectedBlock = file.content.trimEnd();
      const alreadyCurrent = managed.trimEnd() === expectedBlock;
      if (alreadyCurrent && !(mode === 'init' && force)) {
        return {
          path: file.path,
          action: 'skip',
          reason: 'Managed copilot-deliver section already exists',
        };
      }
      if (mode === 'init' && !force) {
        return {
          path: file.path,
          action: 'skip',
          reason: 'Managed copilot-deliver section already exists (use --force to refresh)',
        };
      }
      return {
        path: file.path,
        action: 'update',
        reason: 'Refresh fenced copilot-deliver block while preserving surrounding user content',
        content: mergeCopilotInstructions(existing, file.content.trimEnd(), true),
      };
    }
    return {
      path: file.path,
      action: 'update',
      reason: 'Preserve existing instructions and append fenced copilot-deliver block',
      content: mergeCopilotInstructions(existing, file.content.trimEnd(), false),
    };
  }

  if (file.path === '.github/hooks/hooks.json') {
    if (existing === null) {
      return { path: file.path, action: 'create', reason: `Create ${file.path}`, content: file.content };
    }
    if (mode === 'init' && !force) {
      return {
        path: file.path,
        action: 'skip',
        reason: 'File already exists (use --force to overwrite)',
      };
    }
    const merged = mergeManagedHooks(existing, file.content);
    if (!merged.changed) {
      if (mode === 'init' && force && existing === file.content) {
        return { path: file.path, action: 'update', reason: `Refresh ${file.path} (--force)`, content: file.content };
      }
      return { path: file.path, action: 'skip', reason: `${file.path} hook order already up to date` };
    }
    return {
      path: file.path,
      action: 'update',
      reason: 'Preserve existing hook order and add/update managed copilot-deliver hooks',
      content: merged.content,
    };
  }

  if (isManagedSkillPath(file.path)) {
    const ideal = idealSkillContent(file.path);
    if (existing === null) {
      return { path: file.path, action: 'create', reason: `Create ${file.path}`, content: ideal };
    }
    if (existing.replace(/\r\n/g, '\n') === ideal.replace(/\r\n/g, '\n')) {
      if (mode === 'init' && force) {
        return { path: file.path, action: 'update', reason: `Refresh ${file.path} (--force)`, content: ideal };
      }
      return { path: file.path, action: 'skip', reason: `Skill ${file.path} already matches current sources` };
    }
    if (isCustomManagedSkill(file.path, existing)) {
      return {
        path: file.path,
        action: 'skip',
        reason: `Custom ${file.path} is team-owned; it is preserved and never overwritten`,
      };
    }
    return {
      path: file.path,
      action: 'update',
      reason: `Update ${file.path} to current sources`,
      content: ideal,
    };
  }

  if (isUserOwnedPath(file.path)) {
    if (existing === null) {
      return { path: file.path, action: 'create', reason: `Create ${file.path}`, content: file.content };
    }
    if (mode === 'init' && force && existing === file.content) {
      return { path: file.path, action: 'update', reason: `Overwrite ${file.path} (--force)`, content: file.content };
    }
    return { path: file.path, action: 'skip', reason: `User-owned ${file.path}; preserved byte-for-byte` };
  }

  const preserveCustom = mode === 'upgrade' && (
    file.path === '.copilot-deliver.json' ||
    file.path === 'docs/feature-map.md' ||
    file.path === 'docs/specs/_template.md'
  );
  if (existing === null) {
    return { path: file.path, action: 'create', reason: `Create ${file.path}`, content: file.content };
  }
  if (existing === file.content) {
    if (mode === 'init' && force) {
      return { path: file.path, action: 'update', reason: `Refresh ${file.path} (--force)`, content: file.content };
    }
    return { path: file.path, action: 'skip', reason: `${file.path} already matches current sources` };
  }
  if (preserveCustom || (mode === 'init' && !force)) {
    return {
      path: file.path,
      action: 'skip',
      reason: `Existing ${file.path} is user-configured; preserved byte-for-byte`,
    };
  }
  return {
    path: file.path,
    action: 'update',
    reason: `Update ${file.path} to current sources (v0.1.2 -> v0.2.0 sources)`,
    content: file.content,
  };
}

/** Canonical managed registry: init and upgrade generate from exactly the same file list. */
export function managedRegistryFiles(detection: Parameters<typeof buildManagedFiles>[0]) {
  return buildManagedFiles(detection).files;
}

export const NEW_ASSET_PATHS: readonly string[] = [
  '.github/skills/grill-spec/SKILL.md',
  HANDOFF_VERIFIER_PROMPT_PATH,
];

export function isNewAssetPath(relPath: string): boolean {
  return NEW_ASSET_PATHS.includes(relPath);
}

/** Safe write wrapper used by init and upgrade apply steps (rejects symlinks, atomic rename). */
export async function writeManagedFile(
  cwd: string,
  relPath: string,
  content: string,
  options: { executable?: boolean } = {},
): Promise<void> {
  await writeSafeFile(cwd, relPath, content, options.executable ? { mode: 0o755 } : {});
}
