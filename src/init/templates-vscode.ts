/** VS Code integration assets owned by T16 (`src/init/templates/vscode.ts`). */
import { VERIFY_SCRIPT_PATH } from './templates-registry.js';

export const VSCODE_HOOKS_CONFIG_PATH = '.github/hooks/hooks.json';
export const VSCODE_SETTINGS_PATH = '.vscode/settings.json';
export const VSCODE_RECOMMENDED_SETTINGS_PATH =
  '.vscode/settings.copilot-deliver.recommended.json';

const UNSAFE_AUTO_APPROVE_META_REGEX = /[;&|`$<>]/;

/** Generated hook configuration: local-first binary resolution, stdin-safe probes. */
export function buildHooksConfig(): string {
  const payload = {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: 'command',
          command: buildLocalFirstHookCommand('hook-pre-tool'),
          timeoutSec: 15,
        },
      ],
      stop: [
        {
          type: 'command',
          command: buildLocalFirstHookCommand('hook-stop'),
          timeoutSec: 15,
        },
      ],
      agentStop: [
        {
          type: 'command',
          command: buildLocalFirstHookCommand('hook-stop'),
          timeoutSec: 15,
        },
      ],
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function buildLocalFirstHookCommand(subcommand: 'hook-pre-tool' | 'hook-stop'): string {
  return [
    'if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    `exec ./node_modules/.bin/copilot-deliver ${subcommand};`,
    'elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    `exec pnpm exec copilot-deliver ${subcommand};`,
    'elif command -v npx >/dev/null 2>&1 && npx --no-install copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    `exec npx --no-install copilot-deliver ${subcommand};`,
    'else',
    `exec copilot-deliver ${subcommand};`,
    'fi',
  ].join(' ');
}

/**
 * Reversible, minimal auto-approve settings. Never global: upgrade only ever writes the
 * side-by-side recommended file when the user already owns `.vscode/settings.json`.
 */
export function buildSafeVsCodeSettings(
  detection: { commands: Record<string, string | undefined>; scriptBodies?: Record<string, string> },
): string {
  const autoApprove: Record<string, boolean> = {
    [`./${VERIFY_SCRIPT_PATH}`]: true,
    'copilot-deliver checkpoint': true,
    'copilot-deliver verify': true,
    'copilot-deliver audit': true,
    'copilot-deliver evidence': true,
    './node_modules/.bin/copilot-deliver checkpoint': true,
    './node_modules/.bin/copilot-deliver verify': true,
    './node_modules/.bin/copilot-deliver audit': true,
    './node_modules/.bin/copilot-deliver evidence': true,
  };

  for (const slot of ['typecheck', 'lint', 'test', 'build'] as const) {
    const candidate = detection.commands[slot];
    const body = detection.scriptBodies?.[slot] ?? '';
    if (
      candidate &&
      !UNSAFE_AUTO_APPROVE_META_REGEX.test(candidate) &&
      !UNSAFE_AUTO_APPROVE_META_REGEX.test(body)
    ) {
      autoApprove[candidate] = true;
    }
  }

  autoApprove['git push'] = false;
  autoApprove['rm -rf'] = false;
  autoApprove['.env'] = false;

  const settings = {
    'chat.tools.terminal.autoApprove': autoApprove,
    'search.exclude': {
      '**/.env': true,
      '**/.env.*': true,
      '**/.env.example': false,
    },
  };
  return `${JSON.stringify(settings, null, 2)}\n`;
}
