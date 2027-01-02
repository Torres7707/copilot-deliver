export type PreToolDecision = 'allow' | 'deny';
export type PreToolOutcomeDecision = PreToolDecision | 'no_decision';

export interface VsCodePreToolOutput {
  permissionDecision: PreToolDecision;
  permissionDecisionReason: string;
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: PreToolDecision;
    permissionDecisionReason: string;
  };
}

export interface HookPreToolOptions {
  cwd?: string;
  tool?: string;
  path?: string;
  paths?: string[];
  command?: string;
  input?: Record<string, unknown>;
  stdinText?: string;
}

export interface HookPreToolResult {
  ok: boolean;
  exitCode: 0 | 2;
  decision: PreToolOutcomeDecision;
  reason: string;
  stderr: string;
  output: VsCodePreToolOutput | Record<string, never>;
}
