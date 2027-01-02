import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { recordPreToolAudit } from './pre-tool/audit-log.js';
import { resolveRepoRoot } from './pre-tool/paths.js';
import { runHookPreTool as runLegacyHookPreTool } from './pre-tool/payload.js';
import {
  evaluateUiPolicyRoute,
  isRequiredUiEventAllowed,
  isUiPolicyEmptyPayload,
  isUiRouteCommand,
  parseHookEventName,
} from './pre-tool/ui-policy.js';
import { readOptionalStdin } from './stdin.js';
import type {
  HookPreToolOptions,
  HookPreToolResult,
  PreToolDecision,
  VsCodePreToolOutput,
} from './pre-tool/types.js';

export type {
  HookPreToolOptions,
  HookPreToolResult,
  PreToolDecision,
  VsCodePreToolOutput,
} from './pre-tool/types.js';
export { formatPreToolDenyStderr } from './pre-tool/delivery-policy.js';
export { isForbiddenEnvPath } from './pre-tool/paths.js';
export {
  UI_POLICY_ACTIONS,
  evaluateUiPolicyRoute,
  isExplicitUiEvent,
  isRequiredUiEventAllowed,
  isUiPolicyEmptyPayload,
  isUiRouteCommand,
  parseHookEventName,
  type UiPolicyAction,
  type UiPolicyEvaluationResult,
} from './pre-tool/ui-policy.js';

const NO_DECISION_REASON =
  'Explicit no-decision: empty hook payload; no tool or approval decision was made.';

interface HookContext {
  realCwd: string;
  realRepoRoot: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Convert PascalCase host payload keys to the legacy camelCase shape so the unchanged payload
 * evaluator can parse them with its existing fail-closed rules.
 * Only aliases keys; conflicting values still fail closed in the legacy parser.
 */
function toLegacyCamelPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...payload };
  const move = (from: string, to: string): void => {
    if (Object.hasOwn(copy, from) && !Object.hasOwn(copy, to)) {
      copy[to] = copy[from];
    }
  };
  move('ToolName', 'toolName');
  move('toolInput', 'tool_input');
  move('ToolInput', 'tool_input');
  move('Input', 'input');
  move('ToolArgs', 'toolArgs');
  return copy;
}

function isPascalPayload(payload: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(payload, 'ToolName') ||
    Object.hasOwn(payload, 'ToolInput') ||
    Object.hasOwn(payload, 'ToolArgs') ||
    Object.hasOwn(payload, 'Input') ||
    Object.hasOwn(payload, 'HookEventName')
  );
}

function buildOutput(decision: PreToolDecision, reason: string): VsCodePreToolOutput {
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

function denyResult(reason: string): HookPreToolResult {
  return {
    ok: false,
    exitCode: 2,
    decision: 'deny',
    reason,
    stderr: reason,
    output: buildOutput('deny', reason),
  };
}

/**
 * Explicit no-decision: an empty hook payload never becomes an approval or a denial. It is a
 * neutral allow with a distinct reason so the host can tell it apart from a real evaluation.
 */
function noDecisionResult(reason: string): HookPreToolResult {
  return {
    ok: true,
    exitCode: 0,
    decision: 'allow',
    reason,
    stderr: '',
    output: buildOutput('allow', reason),
  };
}

async function resolveHookContext(cwd: string | undefined): Promise<HookContext> {
  const rawCwd = path.resolve(cwd ?? process.cwd());
  const realCwd = await realpath(rawCwd).catch(() => rawCwd);
  const realRepoRoot = await resolveRepoRoot(realCwd);
  return { realCwd, realRepoRoot };
}

/**
 * Records exactly one audit entry per hook invocation, including the ui route and the explicit
 * no-decision branch, so the hook never double-fires and never loses an entry.
 */
async function auditHookDecision(
  context: HookContext,
  result: HookPreToolResult,
  details: { tool?: string; path?: string; command?: string } = {},
): Promise<HookPreToolResult> {
  try {
    await recordPreToolAudit({
      realCwd: context.realCwd,
      realRepoRoot: context.realRepoRoot,
      tool: details.tool,
      path: details.path,
      command: details.command,
      result,
    });
  } catch {
    // Auditing must never affect the hook decision.
  }
  return result;
}

function collectPayloadCommands(payload: Record<string, unknown>): string[] {
  const commands: string[] = [];
  const nested = [
    payload.tool_input,
    payload.toolInput,
    payload.ToolInput,
    payload.input,
    payload.Input,
    payload.toolArgs,
    payload.ToolArgs,
  ];
  for (const key of ['command', 'CommandLine', 'cmd', 'script'] as const) {
    const candidates: unknown[] = [payload[key]];
    for (const source of nested) {
      if (isPlainObject(source)) {
        candidates.push(source[key]);
      }
    }
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim().length > 0) {
        commands.push(value);
      } else if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
        const formatted = value.join(' ');
        if (formatted.trim().length > 0) {
          commands.push(formatted);
        }
      }
    }
  }
  return commands;
}

/**
 * T11 hook entry: explicit no-decision + legacy/camel/Pascal event compatibility + the narrow
 * ui policy route, then the unchanged legacy pre-tool evaluator.
 */
export async function runHookPreTool(
  options: HookPreToolOptions = {},
): Promise<HookPreToolResult> {
  const hasExplicitInput =
    options.tool !== undefined ||
    options.path !== undefined ||
    options.paths !== undefined ||
    options.command !== undefined ||
    options.input !== undefined;

  let effectiveOptions: HookPreToolOptions = options;
  let payloadRecord: Record<string, unknown> | undefined;

  if (!hasExplicitInput) {
    const stdinText =
      options.stdinText !== undefined ? options.stdinText : await readOptionalStdin();
    if (stdinText === undefined || stdinText.trim().length === 0) {
      const context = await resolveHookContext(options.cwd);
      return auditHookDecision(context, noDecisionResult(NO_DECISION_REASON), {
        tool: options.tool,
        path: options.path,
      });
    }
    if (isUiPolicyEmptyPayload(stdinText)) {
      const context = await resolveHookContext(options.cwd);
      return auditHookDecision(context, noDecisionResult(NO_DECISION_REASON), {
        tool: options.tool,
        path: options.path,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdinText);
    } catch {
      parsed = undefined;
    }
    if (isPlainObject(parsed)) {
      payloadRecord = parsed;
      const eventName = parseHookEventName(parsed);
      if (eventName !== 'unknown' && !isRequiredUiEventAllowed(parsed)) {
        // Unknown/non-PreToolUse host events must not reuse PreToolUse policy and must not
        // double-fire: the payload is refused instead of being evaluated as a tool call.
        const context = await resolveHookContext(options.cwd);
        return auditHookDecision(
          context,
          denyResult(
            `Blocked hook event "${eventName}": only PreToolUse payloads are evaluated by hook-pre-tool.`,
          ),
        );
      }
      effectiveOptions = {
        ...options,
        stdinText: isPascalPayload(parsed)
          ? JSON.stringify(toLegacyCamelPayload(parsed))
          : stdinText,
      };
    } else {
      // Malformed or non-object payloads stay with the legacy evaluator, which denies them.
      effectiveOptions = { ...options, stdinText };
    }
  }

  // Narrow ui policy route first (only the four ui subcommands, exact stdin redirect, no wrapping).
  const commands: string[] = [];
  if (effectiveOptions.command !== undefined && effectiveOptions.command.trim().length > 0) {
    commands.push(effectiveOptions.command);
  }
  if (payloadRecord !== undefined) {
    commands.push(...collectPayloadCommands(payloadRecord));
  }
  const uiCommands = commands.filter((command) => isUiRouteCommand(command));
  if (uiCommands.length > 0) {
    const context = await resolveHookContext(options.cwd);
    for (const command of uiCommands) {
      const route = await evaluateUiPolicyRoute({
        cwd: context.realCwd,
        command,
        context: { cwd: context.realCwd, repoRoot: context.realRepoRoot },
      });
      if (route.result) {
        return auditHookDecision(context, route.result, { command });
      }
    }
  }

  return runLegacyHookPreTool(effectiveOptions);
}
