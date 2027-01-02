/** Re-export surface for the T16 templates package (private modules stay private). */
export {
  buildCodeowners,
  buildFeatureMap,
  buildImplementGuardSkill,
  buildPrVerifierSkill,
  buildProtectedInstructions,
  buildSpecSeamsSkill,
  buildSpecTemplate,
} from './templates-guardrails.js';
export {
  buildDeliverAgent,
  buildDeliverPrompt,
  buildDeliverSkill,
} from './templates-deliver.js';
export { buildSafeVsCodeSettings } from './templates-vscode.js';
export { buildCopilotInstructions } from './templates-skills.js';
export { buildWorkflow, buildVerifyScript } from './templates-scripts.js';
export {
  mergeCopilotInstructions,
  mergeGitignore,
  hasCopilotDeliverGitignoreEntry,
  hasManagedInstructionsMarkers,
  COPILOT_INSTRUCTIONS_START,
  COPILOT_INSTRUCTIONS_END,
  type ManagedTemplateFile,
} from './templates-instructions.js';
export { buildLegacyDeliverAgent } from './templates-verifier.js';
export { buildConfigContent } from './templates-config.js';
