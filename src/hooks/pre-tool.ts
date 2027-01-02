import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { recordPreToolAudit } from './pre-tool/audit-log.js';
import {
  ARRAY_PATH_KEYS,
  SEARCH_FIELD_KEYS,
  SHELL_TOOL_NAMES,
  SINGLE_PATH_KEYS,
} from './pre-tool/constants.js';
import { resolveRepoRoot } from './pre-tool/paths.js';
import { runHookPreTool as runLegacyHookPreTool } from './pre-tool/payload.js';
import { buildOutput } from './pre-tool/result.js';
import { formatArgvCommand } from './pre-tool/shell-wrappers.js';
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
  move('toolInput', 'tool_input');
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
 * neutral result with an empty output object so the host cannot mistake it for an authorization.
 */
function noDecisionResult(reason: string): HookPreToolResult {
  return {
    ok: true,
    exitCode: 0,
    decision: 'no_decision',
    reason,
    stderr: '',
    output: {},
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

const TOOL_NAME_ALIASES = ['tool_name', 'toolName', 'ToolName'] as const;
const INPUT_ALIASES = [
  'tool_input',
  'toolInput',
  'ToolInput',
  'input',
  'Input',
  'toolArgs',
  'ToolArgs',
  'tool_args',
] as const;
const COMMAND_ALIASES = ['command', 'CommandLine', 'cmd', 'script'] as const;
const JSON_INPUT_ALIASES: ReadonlySet<string> = new Set(['toolArgs', 'ToolArgs', 'tool_args']);
const PATH_SEARCH_ALIASES: ReadonlySet<string> = new Set([
  ...SINGLE_PATH_KEYS,
  ...ARRAY_PATH_KEYS,
  ...SEARCH_FIELD_KEYS,
]);

type ParsedValue<T> = { ok: true; value: T } | { ok: false; reason: string };

function parseInputContainer(key: string, value: unknown): ParsedValue<Record<string, unknown>> {
  if (isPlainObject(value)) {
    return { ok: true, value };
  }
  if (JSON_INPUT_ALIASES.has(key) && typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return { ok: true, value: {} };
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainObject(parsed)) {
        return { ok: true, value: parsed };
      }
    } catch {
      // Fall through to the fail-closed error below.
    }
  }
  return { ok: false, reason: `input alias "${key}" must be an object or JSON object string` };
}

function commandStringsFromValue(value: unknown): ParsedValue<string[]> {
  if (typeof value === 'string') {
    return { ok: true, value: value.trim().length > 0 ? [value] : [] };
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    const formatted = formatArgvCommand(value);
    return { ok: true, value: formatted.trim().length > 0 ? [formatted] : [] };
  }
  return { ok: false, reason: 'command alias must be a string or string array' };
}

function rawCommandsFromObject(object: Record<string, unknown>): string[] {
  const commands: string[] = [];
  for (const key of COMMAND_ALIASES) {
    if (!Object.hasOwn(object, key) || object[key] === undefined) {
      continue;
    }
    const parsed = commandStringsFromValue(object[key]);
    if (parsed.ok) {
      commands.push(...parsed.value);
    }
  }
  return commands;
}

function collectPayloadCandidateCommands(payload: Record<string, unknown>): string[] {
  const commands = rawCommandsFromObject(payload);
  for (const key of INPUT_ALIASES) {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) {
      continue;
    }
    const parsed = parseInputContainer(key, payload[key]);
    if (parsed.ok) {
      commands.push(...rawCommandsFromObject(parsed.value));
    }
  }
  return commands;
}

function singleCommandFromObject(
  object: Record<string, unknown>,
  context: string,
): ParsedValue<string> {
  const commands: string[] = [];
  const usedAliases: string[] = [];
  for (const key of COMMAND_ALIASES) {
    if (!Object.hasOwn(object, key) || object[key] === undefined) {
      continue;
    }
    const parsed = commandStringsFromValue(object[key]);
    if (!parsed.ok) {
      return { ok: false, reason: `${context} ${key}: ${parsed.reason}` };
    }
    if (parsed.value.length > 0) {
      usedAliases.push(key);
      commands.push(...parsed.value);
    }
  }
  if (usedAliases.length > 1 || commands.length > 1) {
    return {
      ok: false,
      reason: `conflicting command aliases (${usedAliases.join(', ')}) cannot use the ui route`,
    };
  }
  const command = commands[0];
  if (command === undefined) {
    return { ok: false, reason: `${context} has no command` };
  }
  return { ok: true, value: command };
}

function rejectPathOrSearchAliases(
  object: Record<string, unknown>,
  context: string,
): string | null {
  for (const key of Object.keys(object)) {
    if (PATH_SEARCH_ALIASES.has(key)) {
      return `unexpected ${context} path/search alias "${key}" cannot ride a ui command`;
    }
  }
  return null;
}

/**
 * Validates the complete hook invocation before the narrow ui route may authorize it. Ambiguous,
 * conflicting, multiple-input, or non-shell payloads are refused instead of being allowed on the
 * strength of one ui-looking command alias.
 */
function validateUiRoutePayloadInvocation(payload: Record<string, unknown>): ParsedValue<string> {
  const toolNames: string[] = [];
  for (const key of TOOL_NAME_ALIASES) {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) {
      continue;
    }
    const value = payload[key];
    if (typeof value !== 'string') {
      return { ok: false, reason: `tool alias "${key}" must be a string` };
    }
    if (value.trim().length > 0) {
      toolNames.push(value.trim().toLowerCase());
    }
  }
  const distinctTools = [...new Set(toolNames)];
  if (distinctTools.length === 0) {
    return { ok: false, reason: 'missing tool name for ui route' };
  }
  if (distinctTools.length > 1) {
    return { ok: false, reason: `conflicting tool aliases (${distinctTools.join(', ')})` };
  }
  const toolName = distinctTools[0] ?? '';
  if (!SHELL_TOOL_NAMES.has(toolName)) {
    return { ok: false, reason: `non-shell tool "${toolName}" cannot use the ui route` };
  }

  const topLevelAliasProblem = rejectPathOrSearchAliases(payload, 'payload');
  if (topLevelAliasProblem) {
    return { ok: false, reason: topLevelAliasProblem };
  }

  const containers = INPUT_ALIASES.filter(
    (key) => Object.hasOwn(payload, key) && payload[key] !== undefined,
  );
  if (containers.length > 1) {
    return {
      ok: false,
      reason: `multiple tool inputs (${containers.join(', ')}) cannot use the ui route`,
    };
  }
  if (containers.length === 0) {
    const topCommand = singleCommandFromObject(payload, 'payload');
    if (!topCommand.ok) {
      return topCommand;
    }
    return { ok: true, value: topCommand.value };
  }

  const containerKey = containers[0] ?? '';
  const container = parseInputContainer(containerKey, payload[containerKey]);
  if (!container.ok) {
    return container;
  }
  const inputAliasProblem = rejectPathOrSearchAliases(container.value, 'tool input');
  if (inputAliasProblem) {
    return { ok: false, reason: inputAliasProblem };
  }
  const outOfInputCommands = rawCommandsFromObject(payload);
  if (outOfInputCommands.length > 0) {
    return {
      ok: false,
      reason: 'command aliases outside the tool input conflict with the ui invocation',
    };
  }
  const nestedCommand = singleCommandFromObject(container.value, 'tool input');
  if (!nestedCommand.ok) {
    return nestedCommand;
  }
  return { ok: true, value: nestedCommand.value };
}

function isShellToolName(tool: string | undefined): boolean {
  return tool === undefined || SHELL_TOOL_NAMES.has(tool.trim().toLowerCase());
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
  // The complete invocation is validated before this fast path may return any decision.
  if (hasExplicitInput) {
    const explicitCommand = options.command;
    if (
      explicitCommand !== undefined &&
      explicitCommand.trim().length > 0 &&
      isUiRouteCommand(explicitCommand)
    ) {
      const context = await resolveHookContext(options.cwd);
      if (!isShellToolName(options.tool)) {
        return auditHookDecision(
          context,
          denyResult('Blocked ui policy route: a non-shell tool cannot use the ui command route.'),
          { command: explicitCommand },
        );
      }
      if (
        options.path !== undefined ||
        (options.paths !== undefined && options.paths.length > 0) ||
        options.input !== undefined
      ) {
        return auditHookDecision(
          context,
          denyResult(
            'Blocked ui policy route: conflicting path or tool input aliases cannot ride a ui command.',
          ),
          { command: explicitCommand },
        );
      }
      const route = await evaluateUiPolicyRoute({
        cwd: context.realCwd,
        command: explicitCommand,
        context: { cwd: context.realCwd, repoRoot: context.realRepoRoot },
      });
      if (route.result) {
        return auditHookDecision(context, route.result, { command: explicitCommand });
      }
    }
  } else if (payloadRecord !== undefined) {
    const candidateCommands = collectPayloadCandidateCommands(payloadRecord);
    const hasUiCandidate = candidateCommands.some((command) => isUiRouteCommand(command));
    if (hasUiCandidate) {
      const context = await resolveHookContext(options.cwd);
      const validated = validateUiRoutePayloadInvocation(payloadRecord);
      if (!validated.ok) {
        return auditHookDecision(
          context,
          denyResult(`Blocked ui policy route: ${validated.reason}.`),
          { command: candidateCommands.find((command) => isUiRouteCommand(command)) },
        );
      }
      const route = await evaluateUiPolicyRoute({
        cwd: context.realCwd,
        command: validated.value,
        context: { cwd: context.realCwd, repoRoot: context.realRepoRoot },
      });
      if (route.result) {
        return auditHookDecision(context, route.result, { command: validated.value });
      }
    }
  }

  return runLegacyHookPreTool(effectiveOptions);
}
