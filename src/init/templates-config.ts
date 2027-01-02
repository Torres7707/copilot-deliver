/** Generated `.copilot-deliver.json` content owned by T16 (`src/init/templates/config.ts`). */
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_EVIDENCE_CONFIG,
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RUNNER_CONFIG,
  DEFAULT_VSCODE_RUNNER_CONFIG,
  serializeConfig,
} from '../core/config.js';
import type { DetectedProject } from './detect.js';
import { buildUnitEvidenceConfig } from './templates-unit-evidence.js';

/** Write the detected unit-evidence block into the generated `.copilot-deliver.json`. */
export function buildConfigContent(detection: DetectedProject): string {
  const unit = buildUnitEvidenceConfig(detection);

  return serializeConfig({
    version: 1,
    mode: 'enforce',
    protectedPaths: [...DEFAULT_PROTECTED_PATHS],
    commands: { ...detection.commands },
    contract: { ...detection.contract },
    runner: {
      ...DEFAULT_RUNNER_CONFIG,
      driver: 'vscode-agent',
      vscode: { ...DEFAULT_VSCODE_RUNNER_CONFIG },
    },
    evidence: {
      outputDir: DEFAULT_EVIDENCE_CONFIG.outputDir,
      viewports: [...DEFAULT_EVIDENCE_CONFIG.viewports],
      requireAxe: DEFAULT_EVIDENCE_CONFIG.requireAxe,
      unit,
    },
    workspace: {
      root: '.',
      packageManager: detection.packageManager,
      monorepo: detection.monorepo,
      ...(detection.workspacePackages.length > 0
        ? { packages: [...detection.workspacePackages] }
        : {}),
    },
    waivers: [],
  });
}

/** Legacy-safe accessors used by the upgrade diff; the Runner block is never rewritten. */
export function buildLegacyRunnerConfigBlock(): {
  driver: 'vscode-agent';
  stateDir: string;
  stageDir: string;
  signalDir: string;
} {
  return {
    driver: 'vscode-agent',
    stateDir: DEFAULT_RUNNER_CONFIG.stateDir,
    stageDir: '.copilot-deliver/stages',
    signalDir: '.copilot-deliver/signals',
  };
}

export const CONFIG_TEMPLATE_PATH = DEFAULT_CONFIG_FILENAME;
export { DEFAULT_CONFIG_FILENAME };
