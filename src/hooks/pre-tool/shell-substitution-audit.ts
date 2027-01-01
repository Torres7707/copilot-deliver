import { parseShellCommand, type ParsedShellSegment } from '../shell-parser.js';
import {
  NESTED_POSIX_SHELLS,
  NESTED_PWSH_SHELLS,
  SAFE_GIT_READ_SUBCOMMANDS,
  SIMPLE_READ_COMMANDS,
} from './constants.js';
import { hasGitBranchMutatingFlags, parseGitInvocation } from './git-policy.js';
import { matchesAnyProtectedPath } from './paths.js';
import { isReadOnlyFilterCommand, isSafeFindInvocation } from './read-filters.js';
import {
  extractCommandBasename,
  extractSegmentPathCandidates,
  findDangerousEnvDeclaration,
  splitLeadingEnvAssignments,
  stripPipelinePrefixKeywords,
  unwrapDangerWrappers,
} from './shell-wrappers.js';

export interface SubstitutionAuditContext {
  segmentCwd: string;
  realCwd: string;
  realRepoRoot: string;
  protectedPaths: readonly string[];
}

export const MAX_SUBSTITUTION_AUDIT_DEPTH = 4;

const FORBIDDEN_SUBSTITUTION_BASES: ReadonlySet<string> = new Set([
  ...NESTED_POSIX_SHELLS,
  ...NESTED_PWSH_SHELLS,
  'node',
  'nodejs',
  'python',
  'python3',
  'perl',
  'ruby',
  'php',
  'lua',
  'eval',
  'source',
  '.',
  'busybox',
  'toybox',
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
]);

function isReadOnlySubstitutionCommand(tokens: readonly string[]): boolean {
  const first = tokens[0];
  if (!first) {
    return false;
  }
  const base = extractCommandBasename(first);
  if (FORBIDDEN_SUBSTITUTION_BASES.has(base)) {
    return false;
  }
  if (base === 'git') {
    const parsed = parseGitInvocation(tokens);
    if (parsed.hasUnsafeGlobalConfig || !parsed.subcommand) {
      return false;
    }
    if (!SAFE_GIT_READ_SUBCOMMANDS.has(parsed.subcommand)) {
      return false;
    }
    if (
      (parsed.subcommand === 'diff' || parsed.subcommand === 'log' || parsed.subcommand === 'show') &&
      parsed.args.some(
        (arg) => arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff',
      )
    ) {
      return false;
    }
    if (parsed.subcommand === 'branch' && hasGitBranchMutatingFlags(parsed.args)) {
      return false;
    }
    return true;
  }
  if (SIMPLE_READ_COMMANDS.has(base)) {
    if (base === 'rg' && tokens.slice(1).some((arg) => arg === '--pre' || arg.startsWith('--pre='))) {
      return false;
    }
    return true;
  }
  if (base === 'find') {
    return isSafeFindInvocation(tokens);
  }
  return isReadOnlyFilterCommand(tokens);
}

async function segmentReferencesProtected(
  segment: ParsedShellSegment,
  ctx: SubstitutionAuditContext,
): Promise<boolean> {
  const candidates = extractSegmentPathCandidates(segment, ctx.segmentCwd);
  for (const candidate of candidates) {
    const matched =
      (await matchesAnyProtectedPath(
        ctx.segmentCwd,
        ctx.realRepoRoot,
        candidate,
        ctx.protectedPaths,
      )) ??
      (await matchesAnyProtectedPath(ctx.realCwd, ctx.realRepoRoot, candidate, ctx.protectedPaths));
    if (matched) {
      return true;
    }
  }
  return false;
}

async function isAuditedReadOnlySubstitutionSegment(
  segment: ParsedShellSegment,
  depth: number,
  ctx: SubstitutionAuditContext,
): Promise<boolean> {
  if (
    segment.hasUnclosedQuote ||
    segment.hasSubshellGrouping ||
    segment.hasFileRedirect ||
    segment.processSubstitutions.length > 0
  ) {
    return false;
  }
  if (await segmentReferencesProtected(segment, ctx)) {
    return false;
  }
  const rawTokenValues = segment.tokens.map((tok) => tok.value);
  if (rawTokenValues.length === 0) {
    return false;
  }
  const leadingEnv = splitLeadingEnvAssignments(rawTokenValues);
  if (leadingEnv.hasDangerousEnvVar) {
    return false;
  }
  const unwrapped = unwrapDangerWrappers(rawTokenValues);
  if (unwrapped.hasDangerousEnvVar) {
    return false;
  }
  if (unwrapped.envSplitStrings.length > 0 || unwrapped.chdirArgs.length > 0) {
    return false;
  }
  if (findDangerousEnvDeclaration(leadingEnv.rest) !== null) {
    return false;
  }
  if (findDangerousEnvDeclaration(unwrapped.tokens) !== null) {
    return false;
  }
  const cmdTokens = stripPipelinePrefixKeywords(leadingEnv.rest);
  if (cmdTokens.length === 0 || !isReadOnlySubstitutionCommand(cmdTokens)) {
    return false;
  }
  for (const nested of segment.commandSubstitutions) {
    if (!(await isAuditedReadOnlySubstitutionText(nested, depth + 1, ctx))) {
      return false;
    }
  }
  return true;
}

async function isAuditedReadOnlySubstitutionText(
  text: string,
  depth: number,
  ctx: SubstitutionAuditContext,
): Promise<boolean> {
  if (depth > MAX_SUBSTITUTION_AUDIT_DEPTH) {
    return false;
  }
  if (text.trim().length === 0) {
    return false;
  }
  const segments = parseShellCommand(text);
  if (segments.length === 0) {
    return false;
  }
  for (const segment of segments) {
    if (!(await isAuditedReadOnlySubstitutionSegment(segment, depth, ctx))) {
      return false;
    }
  }
  return true;
}

/**
 * Fail-closed audit for relaxing the `hasCommandSubstitution` deny on a protected-path segment.
 * Every command substitution must parse completely into read-only commands only: no interpreters
 * or nested shells, no dangerous environment variables, no write redirects or process
 * substitutions, no protected-path references inside the substitution, and no over-depth nesting.
 */
export async function areCommandSubstitutionsAuditedReadOnly(
  substitutions: readonly string[],
  ctx: SubstitutionAuditContext,
): Promise<boolean> {
  if (substitutions.length === 0) {
    return true;
  }
  for (const substitution of substitutions) {
    if (!(await isAuditedReadOnlySubstitutionText(substitution, 0, ctx))) {
      return false;
    }
  }
  return true;
}
