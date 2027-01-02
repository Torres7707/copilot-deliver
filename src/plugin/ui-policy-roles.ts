/** Plugin-facing summary of the T11 hook policy route; the route itself lives in `src/hooks/pre-tool/`. */
import { UI_POLICY_ACTIONS } from '../hooks/pre-tool/ui-policy.js';

/** One-line hook summary of what the narrow UI route authorizes. */
export function uiRouteAdvertisement(): string {
  return [
    'UI hook route (ui-v1):',
    `  subcommands: ${UI_POLICY_ACTIONS.join(', ')}`,
    '  call shape: one itemized copilot-deliver ui <action> command, fixed local binary',
    '  stdin: exactly one prepared .copilot-deliver/ui-input/ui-input-*.md redirect (draft create / step)',
    '  forbidden: --approved/--verdict/--model/--commit-sha/--force/--shell wrappers and compound calls',
    '  native card: disabled (P1 BLOCKED); manual fresh chat is the documented fallback',
  ].join('\n');
}

/** True when a handoff role would exceed the read-only verifier tool set. */
export function isForbiddenHandoffRole(role: string): boolean {
  const normalized = role.trim().toLowerCase();
  return ['approver', 'admin', 'implementer', 'reviewer-admin'].includes(normalized);
}

/** True when a tool class may never be granted by the UI route. */
export function isUiForbiddenToolClass(toolClass: string): boolean {
  const normalized = toolClass.trim().toLowerCase();
  return ['write', 'edit', 'shell', 'terminal', 'command', 'bash', 'subagent', 'delegate'].includes(
    normalized,
  );
}
