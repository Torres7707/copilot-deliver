/**
 * T16 registration point for every scaffolded asset (`src/init/templates.ts`).
 *
 * This file used to carry 890 lines of inline template strings; it is now the ordered registry
 * over one module per template family (templates-*.ts). Adding an asset here is the only way it
 * ships: `buildManagedFiles` is consumed by `src/init/index.ts`, `src/init/flow-copy.ts`,
 * `src/plugin/package.ts` and the upgrade diff.
 *
 * T02's grill-spec skill and T14's handoff agent/prompt assets are registered here by T16.
 */
import type { DetectedProject } from './detect.js';
import {
  CONFIG_TEMPLATE_PATH,
  COPILOT_INSTRUCTIONS_PATH,
  DELIVER_AGENT_PATH,
  DELIVER_PROMPT_PATH,
  DELIVER_SKILL_PATH,
  DELIVER_VERIFIER_AGENT_PATH,
  GITIGNORE_COPILOT_DELIVER_ENTRY,
  GITIGNORE_PATH,
  VSCODE_HOOKS_CONFIG_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  VSCODE_SETTINGS_PATH,
  VERIFY_SCRIPT_PATH,
} from './templates-registry.js';
import { buildConfigContent } from './templates-config.js';
import {
  buildWorkflow,
  buildVerifyScript,
  buildSafeVsCodeSettings,
} from './templates-exports.js';
import { buildHooksConfig } from './templates-vscode.js';
import {
  buildCodeowners,
  buildFeatureMap,
  buildImplementGuardSkill,
  buildPrVerifierSkill,
  buildProtectedInstructions,
  buildSpecSeamsSkill,
  buildSpecTemplate,
} from './templates-guardrails.js';
import { buildDeliverAgent, buildDeliverPrompt, buildDeliverSkill } from './templates-deliver.js';
import { buildLegacyDeliverAgent } from './templates-verifier.js';
import { buildGrillSpecSkill } from './skills/grill-spec.js';
import {
  HANDOFF_AGENT_ASSET,
  HANDOFF_PROMPT_ASSET,
} from './agents/handoff-templates.js';
import { buildCopilotInstructions } from './templates-skills.js';
import {
  mergeCopilotInstructions,
  mergeGitignore,
  hasCopilotDeliverGitignoreEntry,
  hasManagedInstructionsMarkers,
  COPILOT_INSTRUCTIONS_START,
  COPILOT_INSTRUCTIONS_END,
  type ManagedTemplateFile,
} from './templates-instructions.js';

export {
  buildCodeowners,
  buildFeatureMap,
  buildImplementGuardSkill,
  buildPrVerifierSkill,
  buildProtectedInstructions,
  buildSpecSeamsSkill,
  buildSpecTemplate,
  buildDeliverAgent,
  buildDeliverPrompt,
  buildDeliverSkill,
  buildLegacyDeliverAgent,
  buildGrillSpecSkill,
  HANDOFF_AGENT_ASSET,
  HANDOFF_PROMPT_ASSET,
  buildCopilotInstructions,
  buildConfigContent,
  buildWorkflow,
  buildVerifyScript,
  buildSafeVsCodeSettings,
  buildHooksConfig,
  mergeCopilotInstructions,
  mergeGitignore,
  hasCopilotDeliverGitignoreEntry,
  hasManagedInstructionsMarkers,
  COPILOT_INSTRUCTIONS_START,
  COPILOT_INSTRUCTIONS_END,
  CONFIG_TEMPLATE_PATH,
  COPILOT_INSTRUCTIONS_PATH,
  DELIVER_AGENT_PATH,
  DELIVER_PROMPT_PATH,
  DELIVER_SKILL_PATH,
  DELIVER_VERIFIER_AGENT_PATH,
  GITIGNORE_COPILOT_DELIVER_ENTRY,
  GITIGNORE_PATH,
  VSCODE_HOOKS_CONFIG_PATH,
  VSCODE_RECOMMENDED_SETTINGS_PATH,
  VSCODE_SETTINGS_PATH,
  VERIFY_SCRIPT_PATH,
};

/** Version of the scaffolded sources; upgrade diffs are computed against it. */
export const UPGRADE_SOURCES_VERSION = 2;

export type { ManagedTemplateFile };

export interface ManagedFiles {
  files: ManagedTemplateFile[];
  copilotInstructionsFencedBlock: string;
}

/**
 * Ordered registry: every file `copilot-deliver init` scaffolds, plus the optional v0.2.0 assets
 * (grill-spec plus the T14 handoff verifier agent/prompt). Optional assets are created once; a
 * second run skips them, so repeated init/upgrade runs are idempotent.
 */
export function buildManagedFiles(detection: DetectedProject): ManagedFiles {
  const files: ManagedTemplateFile[] = [
    { path: CONFIG_TEMPLATE_PATH, content: buildConfigContent(detection) },
    { path: COPILOT_INSTRUCTIONS_PATH, content: `${buildCopilotInstructions(detection)}\n` },
    {
      path: '.github/instructions/deliver-protected.instructions.md',
      content: buildProtectedInstructions(),
    },
    { path: '.github/skills/deliver-spec-seams/SKILL.md', content: buildSpecSeamsSkill() },
    {
      path: '.github/skills/deliver-implement-guard/SKILL.md',
      content: buildImplementGuardSkill(),
    },
    {
      path: '.github/skills/deliver-pr-verifier/SKILL.md',
      content: buildPrVerifierSkill(),
    },
    { path: DELIVER_SKILL_PATH, content: buildDeliverSkill() },
    { path: DELIVER_AGENT_PATH, content: buildDeliverAgent() },
    { path: DELIVER_VERIFIER_AGENT_PATH, content: HANDOFF_AGENT_ASSET.content },
    { path: DELIVER_PROMPT_PATH, content: buildDeliverPrompt() },
    { path: HANDOFF_PROMPT_ASSET.path, content: HANDOFF_PROMPT_ASSET.content },
    { path: buildGrillSpecSkill().path, content: buildGrillSpecSkill().content },
    { path: VSCODE_HOOKS_CONFIG_PATH, content: buildHooksConfig() },
    { path: VSCODE_SETTINGS_PATH, content: buildSafeVsCodeSettings(detection) },
    { path: 'docs/specs/_template.md', content: buildSpecTemplate() },
    { path: 'docs/feature-map.md', content: buildFeatureMap() },
    { path: VERIFY_SCRIPT_PATH, content: buildVerifyScript(), executable: true },
    {
      path: '.github/workflows/copilot-deliver-ci.yml',
      content: buildWorkflow(detection),
    },
    { path: '.github/CODEOWNERS', content: buildCodeowners() },
    { path: GITIGNORE_PATH, content: `${GITIGNORE_COPILOT_DELIVER_ENTRY}\n` },
  ];

  return {
    files,
    copilotInstructionsFencedBlock: buildCopilotInstructions(detection),
  };
}
