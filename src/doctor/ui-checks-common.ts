import { access } from 'node:fs/promises';

export const MANUAL_FRESH_CHAT_ACTION =
  'Open a fresh non-fork deliver-verifier chat, select a different concrete model, and provide the review packet path and digest.';

export const SETTINGS_PATH = '.vscode/settings.json';
export const HOOKS_PATH = '.github/hooks/hooks.json';
export const HANDSOFF_POLICY_KEY = 'chat.agentHost.handoffs.enabled';
export const DEFAULT_PLAYWRIGHT_REPORT_PATH = '.copilot-deliver/evidence/playwright-raw.json';

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
