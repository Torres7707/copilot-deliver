/** Managed `copilot-instructions.md` merge rules owned by T16 (`src/init/templates/instructions.ts`). */
export const COPILOT_INSTRUCTIONS_START = '<!-- copilot-deliver:start -->';
export const COPILOT_INSTRUCTIONS_END = '<!-- copilot-deliver:end -->';

export interface ManagedTemplateFile {
  path: string;
  content: string;
  executable?: boolean;
}

export {
  hasCopilotDeliverGitignoreEntry,
  mergeGitignore,
} from './templates-gitignore.js';

/**
 * Replace the managed fenced block while preserving every user sentence around it.
 * Without markers the block is appended; `force` replaces an existing managed block.
 */
export function mergeCopilotInstructions(
  existing: string,
  fencedBlock: string,
  force: boolean,
): string {
  const start = existing.indexOf(COPILOT_INSTRUCTIONS_START);
  const end = existing.indexOf(COPILOT_INSTRUCTIONS_END);

  if (start !== -1 && end !== -1 && end > start) {
    if (!force) {
      return existing;
    }
    const before = existing.slice(0, start);
    const after = existing.slice(end + COPILOT_INSTRUCTIONS_END.length);
    return `${before}${fencedBlock}${after}`;
  }

  if (existing.length === 0) {
    return `${fencedBlock}\n`;
  }
  const separator = existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${separator}${fencedBlock}\n`;
}

export function hasManagedInstructionsMarkers(content: string): boolean {
  const start = content.indexOf(COPILOT_INSTRUCTIONS_START);
  const end = content.indexOf(COPILOT_INSTRUCTIONS_END);
  return start !== -1 && end !== -1 && end > start;
}
