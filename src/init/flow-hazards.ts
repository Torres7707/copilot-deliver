/** Upgrade hazard detection for legacy 0.1.2 assets (T16, AC-20). */
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { DetectedProject } from './detect.js';
import { readSafeText } from './flow-safety.js';
import { MANAGED_SKILL_PATHS, isCustomManagedSkill } from './flow-skills.js';
import { VSCODE_SETTINGS_PATH } from './templates-registry.js';
import { buildManagedFiles } from './templates.js';

export interface UpgradeAssetIssue {
  kind:
    | 'custom-skill'
    | 'model-less-handoff'
    | 'overbroad-allow'
    | 'legacy-stop'
    | 'mixed-assets'
    | 'mixed-version'
    | 'custom-config';
  path: string;
  detail: string;
  /** Blocking hazards refuse apply even with `--yes`; informational ones are preserved. */
  blocking?: boolean;
}

/** Blocking hazards stop an upgrade apply; informational hazards are reported and preserved. */
export function isBlockingUpgradeHazard(issue: UpgradeAssetIssue): boolean {
  return issue.blocking === true;
}

export interface AssetContext {
  enabledAssets: Set<string>;
  hooksStop: string[];
  hooksPreToolUse: string[];
  hooksAgentStop: string[];
  hooksVersion: number | null;
  settingsAutoApprove: Record<string, boolean>;
  customSkills: string[];
  legacyDeliverAgent: string | null;
  legacyVerifierAgent: string | null;
}

const NEW_ASSET_PATHS = [
  '.github/skills/grill-spec/SKILL.md',
  '.github/prompts/deliver-verifier.prompt.md',
] as const;

const UNSAFE_AUTO_APPROVE =
  /^(?:rm(?:\s|$)|\*|sudo|git\s+push|git\s+reset|curl|wget|eval|chmod|chown|sh(?:\s|$)|bash(?:\s|$)|zsh(?:\s|$)|node\s+-e|python|npm\s+publish)/;

async function readExistingText(filePath: string): Promise<string | null> {
  try {
    await access(filePath);
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    return null;
  }
  try {
    return await readSafeText(filePath);
  } catch {
    return null;
  }
}

function neutralDetection(): DetectedProject {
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

export async function inspectProjectAssets(cwd: string): Promise<AssetContext> {
  const enabledAssets = new Set<string>();
  let hooksStop: string[] = [];
  let hooksPreToolUse: string[] = [];
  let hooksAgentStop: string[] = [];
  let hooksVersion: number | null = null;
  let settingsAutoApprove: Record<string, boolean> = {};
  const customSkills: string[] = [];

  const managedPaths = buildManagedFiles(neutralDetection()).files.map((file) => file.path);
  for (const candidate of [...managedPaths, ...NEW_ASSET_PATHS]) {
    if (candidate === VSCODE_SETTINGS_PATH) {
      if ((await readExistingText(path.join(cwd, candidate))) !== null) {
        enabledAssets.add(candidate);
      }
      continue;
    }
    if ((await readExistingText(path.join(cwd, candidate))) !== null) {
      enabledAssets.add(candidate);
    }
  }

  const hooksRaw = await readExistingText(path.join(cwd, '.github', 'hooks', 'hooks.json'));
  if (hooksRaw !== null) {
    try {
      const parsed = JSON.parse(hooksRaw) as {
        version?: number;
        hooks?: {
          preToolUse?: Array<{ command?: string }>;
          stop?: Array<{ command?: string }>;
          agentStop?: Array<{ command?: string }>;
        };
      };
      hooksVersion = typeof parsed.version === 'number' ? parsed.version : null;
      hooksPreToolUse = (parsed.hooks?.preToolUse ?? [])
        .map((entry) => entry.command ?? '')
        .filter(Boolean);
      hooksStop = (parsed.hooks?.stop ?? []).map((entry) => entry.command ?? '').filter(Boolean);
      hooksAgentStop = (parsed.hooks?.agentStop ?? [])
        .map((entry) => entry.command ?? '')
        .filter(Boolean);
    } catch {
      hooksVersion = null;
    }
  }

  const settingsRaw = await readExistingText(path.join(cwd, VSCODE_SETTINGS_PATH));
  if (settingsRaw !== null) {
    try {
      const parsed = JSON.parse(settingsRaw) as {
        'chat.tools.terminal.autoApprove'?: Record<string, boolean>;
      };
      settingsAutoApprove = parsed['chat.tools.terminal.autoApprove'] ?? {};
    } catch {
      settingsAutoApprove = {};
    }
  }

  for (const skillPath of MANAGED_SKILL_PATHS) {
    const text = await readExistingText(path.join(cwd, skillPath));
    if (text !== null && isCustomManagedSkill(skillPath, text)) {
      customSkills.push(skillPath);
    }
  }

  const legacyDeliverAgent = await readExistingText(
    path.join(cwd, '.github', 'agents', 'deliver.agent.md'),
  );
  const legacyVerifierAgent = await readExistingText(
    path.join(cwd, '.github', 'agents', 'deliver-verifier.agent.md'),
  );

  return {
    enabledAssets,
    hooksStop,
    hooksPreToolUse,
    hooksAgentStop,
    hooksVersion,
    settingsAutoApprove,
    customSkills,
    legacyDeliverAgent,
    legacyVerifierAgent,
  };
}

/** Human-readable upgrade hazards; an empty list means the project needs no review. */
export async function checkUpgradeAssets(cwd: string): Promise<UpgradeAssetIssue[]> {
  const ctx = await inspectProjectAssets(cwd);
  const issues: UpgradeAssetIssue[] = [];

  const hasAgentStop = ctx.hooksAgentStop.length > 0;
  for (const command of ctx.hooksStop) {
    if (!command.includes('copilot-deliver')) {
      issues.push({
        kind: 'legacy-stop',
        path: '.github/hooks/hooks.json',
        detail: `legacy stop hook "${command.slice(0, 60)}" is preserved in order; the Runner keeps its stop signal`,
        blocking: false,
      });
    } else if (!hasAgentStop) {
      issues.push({
        kind: 'legacy-stop',
        path: '.github/hooks/hooks.json',
        detail: 'v0.1.2 stop-only hook has no UI agentStop signal; upgrade preserves stop order and adds agentStop',
        blocking: false,
      });
    }
  }

  const deliverAgent = ctx.legacyDeliverAgent;
  if (deliverAgent !== null) {
    if (/^handoffs\s*:\s*\n\s*-\s/m.test(deliverAgent) || /^\s*send\s*:\s*(?:false|true)\s*$/m.test(deliverAgent)) {
      issues.push({
        kind: 'model-less-handoff',
        path: '.github/agents/deliver.agent.md',
        detail: 'legacy handoff entries carry no explicit model; P1 BLOCKED keeps the native card closed',
        blocking: true,
      });
    }
  }
  for (const [agentPath, content] of [
    ['.github/agents/deliver.agent.md', deliverAgent],
    ['.github/agents/deliver-verifier.agent.md', ctx.legacyVerifierAgent],
  ] as const) {
    if (content !== null && /^\s*model\s*:/m.test(content)) {
      issues.push({
        kind: 'model-less-handoff',
        path: agentPath,
        detail: 'a pinned model id is not portable; handoff requires an explicit user-chosen model',
        blocking: true,
      });
    }
  }

  for (const [command, allowed] of Object.entries(ctx.settingsAutoApprove)) {
    if (allowed !== true) {
      continue;
    }
    if (UNSAFE_AUTO_APPROVE.test(command.trim())) {
      issues.push({
        kind: 'overbroad-allow',
        path: VSCODE_SETTINGS_PATH,
        detail: `${VSCODE_SETTINGS_PATH} auto-approves "${command}"; narrow it to the read-only gate commands`,
        blocking: true,
      });
    }
  }

  for (const skillPath of ctx.customSkills) {
    issues.push({
      kind: 'custom-skill',
      path: skillPath,
      detail: `Custom ${skillPath} is team-owned; it is preserved and never overwritten`,
      blocking: false,
    });
  }

  const officialNewAssetsPresent = NEW_ASSET_PATHS.filter(
    (relPath) => ctx.enabledAssets.has(relPath) && !ctx.customSkills.includes(relPath),
  );
  const missingNewAssets = NEW_ASSET_PATHS.filter((relPath) => !ctx.enabledAssets.has(relPath));
  if (ctx.enabledAssets.size > 0 && missingNewAssets.length > 0) {
    const halfMigrated = officialNewAssetsPresent.length > 0;
    issues.push({
      kind: 'mixed-assets',
      path: '.github/',
      detail: `mixed assets (v0.1.2/v0.2.0: missing ${missingNewAssets.join(', ')}); ${
        halfMigrated ? 'partial v0.2.0 assets must be reconciled first' : 'upgrade reconciles them'
      }`,
      blocking: halfMigrated,
    });
  }
  if (ctx.hooksVersion !== null && ctx.hooksVersion !== 1) {
    issues.push({
      kind: 'mixed-version',
      path: '.github/hooks/hooks.json',
      detail: `.github/hooks/hooks.json declares version ${ctx.hooksVersion} instead of supported version 1`,
      blocking: true,
    });
  }
  return issues;
}
