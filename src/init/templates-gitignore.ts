/** Managed `.gitignore` entry and merge rules owned by T16 (`src/init/templates/gitignore.ts`). */
export const GITIGNORE_PATH = '.gitignore';
export const GITIGNORE_COPILOT_DELIVER_ENTRY = '.copilot-deliver/';

export function hasCopilotDeliverGitignoreEntry(content: string): boolean {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some(
      (line) =>
        line === '.copilot-deliver' ||
        line === '.copilot-deliver/' ||
        line === '/.copilot-deliver' ||
        line === '/.copilot-deliver/',
    );
}

/** Appends the managed entry without disturbing a single existing user rule. */
export function mergeGitignore(existing: string): string {
  if (hasCopilotDeliverGitignoreEntry(existing)) {
    return existing;
  }
  if (existing.length === 0) {
    return `${GITIGNORE_COPILOT_DELIVER_ENTRY}\n`;
  }
  const separator = existing.endsWith('\n') ? '' : '\n';
  return `${existing}${separator}${GITIGNORE_COPILOT_DELIVER_ENTRY}\n`;
}
