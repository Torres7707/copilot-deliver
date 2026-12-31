import { formatPreToolDenyStderr } from './delivery-policy.js';
import type { HookPreToolResult, PreToolDecision, VsCodePreToolOutput } from './types.js';

export function buildOutput(decision: PreToolDecision, reason: string): VsCodePreToolOutput {
  return {
    permissionDecision: decision,
    permissionDecisionReason: reason,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  };
}

export function toResult(decision: PreToolDecision, reason: string): HookPreToolResult {
  const output = buildOutput(decision, reason);
  const allowed = decision === 'allow';
  return {
    ok: allowed,
    exitCode: allowed ? 0 : 2,
    decision,
    reason,
    stderr: allowed ? '' : formatPreToolDenyStderr(output.permissionDecisionReason),
    output,
  };
}
