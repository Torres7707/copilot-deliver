import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseShellCommand, type ParsedShellSegment } from '../shell-parser.js';
import { sanitizeEnvPath } from './audit-log.js';
import { extractCopilotDeliverInvocation } from './delivery-policy.js';
import { findForbiddenEnvRef, isForbiddenEnvPath, resolveRepoRoot } from './paths.js';
import { toResult } from './result.js';
import {
  extractCommandBasename,
  splitLeadingEnvAssignments,
  stripPipelinePrefixKeywords,
  unwrapDangerWrappers,
} from './shell-wrappers.js';
import { validateUiActionArgs } from './ui-policy-actions.js';
import type { HookPreToolResult } from './types.js';

export {
  UI_EVENT_ALIASES,
  isExplicitUiEvent,
  isRequiredUiEventAllowed,
  isUiPolicyEmptyPayload,
  parseHookEventName,
} from './ui-event.js';

export const UI_POLICY_ACTIONS = ['draft', 'next', 'step', 'report'] as const;
export type UiPolicyAction = (typeof UI_POLICY_ACTIONS)[number];

export interface UiPolicyEvaluationResult {
  kind: 'allow' | 'deny' | 'not_ui';
  decision: 'allow' | 'deny';
  reason: string;
  result?: HookPreToolResult;
}

/** Canonical paths the narrow ui route reasons about. */
export interface UiPolicyRouteContext {
  /** Canonical (realpath) working directory of the hook invocation. */
  cwd: string;
  /** Canonical repository root that owns the worktree. */
  repoRoot: string;
}

export interface EvaluateUiPolicyRouteOptions {
  cwd: string;
  command: string;
  /** Pre-resolved route context; resolved on demand when omitted. */
  context?: UiPolicyRouteContext;
}

interface UiInvocation {
  /** `null` when the ui subcommand is not one of the four routed actions. */
  action: UiPolicyAction | null;
  args: string[];
}

const UI_INPUT_PATH_PATTERN = /^\.copilot-deliver\/ui-input\/ui-input-[a-z0-9-]+\.md$/;

const UI_FORBIDDEN_FLAGS: ReadonlySet<string> = new Set([
  '--approved',
  '--approve',
  '--success',
  '--verdict',
  '--model',
  '--commit-sha',
  '--commitSha',
  '--head',
  '--waive',
  '--config',
  '--shell',
  '--auto-approve',
  '--autoApprove',
  '--force',
  '--trusted',
  '--write-mode',
  '--mark-verified',
  '--sign',
]);

const UI_ALLOWED_FLAGS: Readonly<Record<UiPolicyAction, ReadonlySet<string>>> = {
  draft: new Set(['--prepare-input', '--target', '--action', '--input', '--json']),
  next: new Set(['--spec', '--run', '--json']),
  step: new Set(['--run', '--rev', '--action', '--op', '--input', '--json']),
  report: new Set(['--run', '--json']),
};

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--target',
  '--action',
  '--input',
  '--spec',
  '--run',
  '--rev',
  '--op',
]);

const DANGEROUS_WRAPPERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'pwsh',
  'powershell',
  'eval',
  'source',
  '.',
  'xargs',
  'parallel',
  'env',
  'sudo',
  'doas',
  'ssh',
  'docker',
  'podman',
  'kubectl',
  'script',
  'timeout',
  'nice',
  'nohup',
  'command',
  'exec',
  'time',
  'builtin',
]);

const UI_ROUTE_MARKER =
  /(?:^|[\s;&|()'"`])(?:\.\/)?(?:[^\s;&|()'"`]*\/)?(?:copilot-deliver|node_modules\/\.bin\/copilot-deliver)(?:\s|$)[\s\S]*\bui\b/;

function notUi(): UiPolicyEvaluationResult {
  return { kind: 'not_ui', decision: 'allow', reason: 'not a copilot-deliver ui invocation' };
}

function reject(reason: string): UiPolicyEvaluationResult {
  const result = toResult('deny', `Blocked ui policy route: ${reason}.`);
  return { kind: 'deny', decision: 'deny', reason: result.reason, result };
}

function allow(reason: string): UiPolicyEvaluationResult {
  const result = toResult('allow', `Allowed by ui policy route: ${reason}.`);
  return { kind: 'allow', decision: 'allow', reason: result.reason, result };
}

/**
 * Cheap textual pre-filter: only commands that mention the local `copilot-deliver` binary and
 * the `ui` command group enter the narrow route. Everything else keeps the legacy evaluation.
 */
export function isUiRouteCommand(command: string): boolean {
  if (!/copilot-deliver/i.test(command)) {
    return false;
  }
  if (!/\bui\b/i.test(command)) {
    return false;
  }
  return UI_ROUTE_MARKER.test(command) || /\bui\b\s+(?:draft|next|step|report)\b/i.test(command);
}

function parseUiInvocation(tokens: readonly string[]): UiInvocation | null {
  const invocation = extractCopilotDeliverInvocation(tokens);
  if (!invocation.isDelivery) {
    return null;
  }
  if (invocation.subcommand?.toLowerCase() !== 'ui') {
    return null;
  }
  if (!invocation.allowListEligible) {
    // Only the local, auditable binary may run ui commands: versioned specs and package
    // runners that can fetch remote code stay out of the narrow route.
    return { action: null, args: invocation.args };
  }
  const first = invocation.args[0]?.toLowerCase();
  if (!first || !UI_POLICY_ACTIONS.includes(first as UiPolicyAction)) {
    return { action: null, args: invocation.args };
  }
  return { action: first as UiPolicyAction, args: invocation.args.slice(1) };
}

function hasUnsafeUiToken(args: readonly string[]): string | null {
  for (const arg of args) {
    if (arg.includes('\0')) {
      return 'NUL byte';
    }
    if (arg === '--') {
      return 'argument separator is forbidden in ui route';
    }
  }
  return null;
}

function validateUiFlagShape(
  action: UiPolicyAction,
  args: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  const allowed = UI_ALLOWED_FLAGS[action];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (!flag.startsWith('--')) {
      return { ok: false, reason: `unexpected positional argument "${arg}" in ui ${action}` };
    }
    if (UI_FORBIDDEN_FLAGS.has(flag)) {
      return { ok: false, reason: `forbidden flag "${flag}" for ui ${action}` };
    }
    if (!allowed.has(flag)) {
      return { ok: false, reason: `unknown flag "${flag}" for ui ${action}` };
    }
    if (VALUE_FLAGS.has(flag) && eqIdx === -1) {
      const value = args[i + 1];
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        return { ok: false, reason: `missing value for ${flag} in ui ${action}` };
      }
      i += 1;
    }
    if (eqIdx !== -1) {
      const value = arg.slice(eqIdx + 1);
      if (value.length === 0) {
        return { ok: false, reason: `missing value for ${flag} in ui ${action}` };
      }
    }
  }
  return { ok: true };
}

async function isSafePreparedRedirectTarget(
  redirect: ParsedShellSegment['redirects'][number],
  repoRoot: string,
  cwd: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (redirect.operator !== '<' || redirect.fd !== undefined || redirect.rawTargetQuoted) {
    return { ok: false, reason: 'only an unquoted plain stdin redirect is allowed' };
  }
  if (!redirect.rawTarget || redirect.pathCandidateTarget !== undefined) {
    return { ok: false, reason: 'the stdin redirect target must be a plain path' };
  }
  if (
    redirect.rawTarget.includes('$') ||
    redirect.rawTarget.includes('`') ||
    redirect.rawTarget.includes('\\')
  ) {
    return { ok: false, reason: 'the stdin redirect target must not use substitutions' };
  }
  if (!UI_INPUT_PATH_PATTERN.test(redirect.rawTarget)) {
    return { ok: false, reason: 'the stdin redirect target is not a prepared ui-input path' };
  }
  // The prepared path is repo-relative: the shell resolves it against the invocation cwd, so
  // the resolved file must be exactly <repoRoot>/<redirect target>.
  const resolved = path.resolve(cwd, redirect.rawTarget);
  const relative = path.relative(repoRoot, resolved).replaceAll('\\', '/');
  if (relative !== redirect.rawTarget) {
    return { ok: false, reason: 'the stdin redirect target is not the prepared repo-relative file' };
  }
  try {
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isFile()) {
      return { ok: false, reason: 'the prepared stdin redirect target is not a regular file' };
    }
  } catch {
    return { ok: false, reason: 'the prepared stdin redirect target does not exist' };
  }
  return { ok: true };
}

interface NormalizedUiSegment {
  tokens: string[];
  /** Description of a stripped env assignment or wrapper prefix, or null for a direct command. */
  prefix: string | null;
}

function normalizeUiSegment(segment: ParsedShellSegment): NormalizedUiSegment {
  const rawValues = segment.tokens.map((tok) => tok.value);
  const envSplit = splitLeadingEnvAssignments(rawValues);
  const unwrapped = unwrapDangerWrappers(envSplit.rest);
  const tokens = stripPipelinePrefixKeywords(unwrapped.tokens);
  let prefix: string | null = null;
  if (envSplit.rest.length < rawValues.length || envSplit.hasDangerousEnvVar) {
    prefix = 'leading environment assignment';
  } else if (unwrapped.tokens.length < envSplit.rest.length) {
    prefix = `shell wrapper "${extractCommandBasename(envSplit.rest[0] ?? '')}"`;
  } else if (tokens.length < unwrapped.tokens.length) {
    prefix = `shell prefix "${extractCommandBasename(unwrapped.tokens[0] ?? '')}"`;
  }
  return { tokens, prefix };
}

async function resolveRouteContext(cwd: string): Promise<UiPolicyRouteContext> {
  const realCwd = await realpath(cwd).catch(() => path.resolve(cwd));
  const repoRoot = await resolveRepoRoot(realCwd);
  return { cwd: realCwd, repoRoot };
}

/**
 * Narrow ui policy route.
 *
 * It only recognizes the four `copilot-deliver ui {draft,next,step,report}` subcommands, refuses
 * self-approval and dangerous shell wrappers, allows exactly one stdin redirect from a prepared
 * `.copilot-deliver/ui-input/ui-input-*.md` file, and never widens terminal auto-authorization.
 */
export async function evaluateUiPolicyRoute(
  options: EvaluateUiPolicyRouteOptions,
): Promise<UiPolicyEvaluationResult> {
  const command = options.command;
  if (!isUiRouteCommand(command)) {
    return notUi();
  }
  const context = options.context ?? (await resolveRouteContext(options.cwd));
  const { cwd, repoRoot } = context;

  const envRef = findForbiddenEnvRef(command);
  if (envRef) {
    return reject(`secret environment reference "${sanitizeEnvPath(envRef)}"`);
  }

  const segments = parseShellCommand(command);
  if (segments.length === 0) {
    return reject('empty ui command');
  }

  const parsedSegments = segments.map((segment) => {
    const normalized = normalizeUiSegment(segment);
    const rawBase = extractCommandBasename(segment.tokens[0]?.value ?? '');
    return {
      segment,
      tokens: normalized.tokens,
      prefix: normalized.prefix,
      rawBase,
      invocation: parseUiInvocation(normalized.tokens),
    };
  });

  // Scan every parsed segment before deciding this is not the ui route: a ui invocation hidden
  // after `&&`, `|`, `;`, a subshell, an env assignment, or a wrapper must never fall back to
  // the legacy evaluator. Shell wrappers stay route-triggering even when the payload is only a
  // quoted string, because legacy evaluation cannot be trusted to catch them everywhere.
  const hasUiRouteTrigger = parsedSegments.some(
    (entry) => entry.invocation !== null || DANGEROUS_WRAPPERS.has(entry.rawBase),
  );
  if (!hasUiRouteTrigger) {
    return notUi();
  }

  let hasUiSegment = false;
  for (let index = 0; index < parsedSegments.length; index += 1) {
    const entry = parsedSegments[index];
    if (!entry) {
      continue;
    }
    const { segment } = entry;
    if (segment.hasUnclosedQuote) {
      return reject('unclosed quote or substitution');
    }
    if (segment.hasSubshellGrouping || segment.processSubstitutions.length > 0) {
      return reject('compound grouping and process substitution are not allowed in the narrow ui route');
    }
    if (segment.commandSubstitutions.length > 0) {
      return reject('command substitution is not allowed in the narrow ui route');
    }
    if (segment.separatorBefore !== null && segment.separatorBefore !== '\n' && index > 0) {
      return reject('chained shell commands are forbidden; run exactly one ui command');
    }

    const { tokens } = entry;
    if (tokens.length === 0) {
      return reject('empty ui segment');
    }
    if (DANGEROUS_WRAPPERS.has(entry.rawBase)) {
      return reject(`dangerous shell wrapper "${entry.rawBase}" is not allowed in the narrow ui route`);
    }
    if (entry.prefix !== null) {
      return reject(`${entry.prefix} is not allowed in the narrow ui route`);
    }
    const unsafeToken = hasUnsafeUiToken(tokens);
    if (unsafeToken) {
      return reject(unsafeToken);
    }

    const invocation = entry.invocation;
    if (invocation === null) {
      if (hasUiSegment) {
        return reject('secondary non-ui shell command is not allowed in the narrow ui route');
      }
      if (index > 0) {
        return reject('commands before a ui command are forbidden; run exactly one ui command');
      }
      return reject('compound shell command invoking copilot-deliver ui is forbidden; run exactly one ui command');
    }
    if (invocation.action === null) {
      return reject(
        `only the four ui subcommands (${UI_POLICY_ACTIONS.join(', ')}) are routed, and only through the local copilot-deliver binary`,
      );
    }
    hasUiSegment = true;
    if (segment.separatorAfter !== null && segment.separatorAfter !== '\n') {
      return reject('chained shell commands are forbidden; run exactly one ui command');
    }
    if (index !== parsedSegments.length - 1) {
      return reject('commands after a ui command are forbidden; run exactly one ui command');
    }

    const nonBenign = segment.redirects.filter((redirect) => !redirect.isBenign);
    if (nonBenign.length > 0) {
      if (invocation.action !== 'draft' && invocation.action !== 'step') {
        return reject('shell redirects are not allowed on ui next/report');
      }
      if (nonBenign.length !== 1) {
        return reject('only one exact stdin redirect is allowed on ui draft/step');
      }
      const redirect = nonBenign[0];
      if (!redirect) {
        return reject('missing redirect target');
      }
      if (isForbiddenEnvPath(redirect.rawTarget ?? '') || findForbiddenEnvRef(redirect.rawTarget ?? '')) {
        return reject('stdin redirect must not target .env*');
      }
      const redirectCheck = await isSafePreparedRedirectTarget(redirect, repoRoot, cwd);
      if (!redirectCheck.ok) {
        return reject(
          `${redirectCheck.reason}; the only allowed redirect is a single stdin redirect from an exact prepared .copilot-deliver/ui-input/ui-input-*.md path`,
        );
      }
    }

    const flagCheck = validateUiFlagShape(invocation.action, invocation.args);
    if (!flagCheck.ok) {
      return reject(flagCheck.reason);
    }
    const actionCheck = validateUiActionArgs(invocation.action, invocation.args, {
      hasPreparedRedirect: nonBenign.length > 0,
    });
    if (!actionCheck.ok) {
      return reject(actionCheck.reason);
    }
  }

  if (!hasUiSegment) {
    return notUi();
  }
  return allow('copilot-deliver ui command matches the narrow four-subcommand route');
}
