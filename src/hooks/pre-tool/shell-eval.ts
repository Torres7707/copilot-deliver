import path from 'node:path';
import { parseShellCommand, type ParsedShellSegment } from '../shell-parser.js';
import { isAuditedSafeCommandForProtectedPath } from './command-classify.js';
import {
  ALLOWED_NODE_GATE_SCRIPTS,
  COMPOUND_END_KEYWORDS,
  COMPOUND_START_KEYWORDS,
  DANGEROUS_INDIRECT_TARGETS,
  GLOB_OR_MAGIC_PATH_REGEX,
  NESTED_POSIX_SHELLS,
  NESTED_PWSH_SHELLS,
  PIPED_PASSTHROUGH_WRAPPERS,
  SAFE_DELIVERY_SUBCOMMANDS,
  SHELL_MUTATORS_OR_INTERPRETERS,
  SHELL_META_OR_SPACE_REGEX,
  SHELL_OR_EVAL_BASES,
} from './constants.js';
import {
  checkCopilotDeliverArgs,
  extractCopilotDeliverInvocation,
  formatDeliveryDenyMessage,
  isCopilotDeliverDistBinToken,
  skipGlobalPmFlags,
} from './delivery-policy.js';
import {
  checkAllowedNewE2eGitAddPath,
  checkDangerousGitCommand,
  formatBlockedCheckoutOrSwitchReason,
  parseGitAddArgs,
  parseGitCommitFlags,
  parseGitInvocation,
} from './git-policy.js';
import { sanitizeEnvPath } from './audit-log.js';
import { analyzeReadOnlyNodeInvocation } from './node-readonly.js';
import {
  findForbiddenEnvRef,
  isForbiddenEnvPath,
  isPathInsideRepo,
  isStrictRepoScript,
  matchesAnyProtectedPath,
  matchesProtectedOrAncestor,
  pathExists,
  resolveWithExistingParent,
  targetsRepositoryPath,
} from './paths.js';
import {
  findTargetsProtectedPathCheck,
  hasSedInPlaceFlag,
  isReadOnlyFilterCommand,
  isSafeFindInvocation,
  isSafePipeFilter,
  usesExternalScriptFile,
} from './read-filters.js';
import { toResult } from './result.js';
import {
  extractCommandBasename,
  extractSegmentPathCandidates,
  findDangerousEnvDeclaration,
  isDangerousRmFlags,
  isDangerousRmTarget,
  parseXargsTarget,
  splitLeadingEnvAssignments,
  stripPipelinePrefixKeywords,
  stripShellPathPrefixes,
  unwrapDangerWrappers,
} from './shell-wrappers.js';
import { areCommandSubstitutionsAuditedReadOnly } from './shell-substitution-audit.js';
import type { HookPreToolResult } from './types.js';
import {
  collectMutatorDirectoryContext,
  collectMutatorWriteTargets,
  FILTER_LIKE_BASES,
  findRepoWriteRedirectTarget,
  isRepoMutatingInvocation,
  isUnauditedInterpreterInvocation,
  isWriteStageOutsideRepo,
  requiresOutrightDeny,
} from './write-targets.js';

function findNestedPosixShellCommand(tokens: readonly string[]): {
  found: boolean;
  inner: string | undefined;
  unsafeStartupFlag: string | null;
} {
  let sawC = false;
  let i = 1;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) {
      break;
    }
    if (tok === '--') {
      i += 1;
      break;
    }
    if (
      tok === '--rcfile' ||
      tok.startsWith('--rcfile=') ||
      tok === '--init-file' ||
      tok.startsWith('--init-file=')
    ) {
      return { found: false, inner: undefined, unsafeStartupFlag: tok };
    }
    if (!tok.startsWith('-') && !tok.startsWith('+')) {
      break;
    }
    if (tok.startsWith('--')) {
      i += 1;
      continue;
    }
    const cluster = tok.slice(1);
    let consumedNext = false;
    for (let j = 0; j < cluster.length; j += 1) {
      const ch = cluster.charAt(j);
      if (ch === 'o' || ch === 'O') {
        if (j === cluster.length - 1) {
          consumedNext = true;
        }
        break;
      }
      if (tok.startsWith('-') && ch === 'c') {
        sawC = true;
      }
    }
    i += consumedNext ? 2 : 1;
  }

  return {
    found: sawC,
    inner: sawC ? tokens[i] : undefined,
    unsafeStartupFlag: null,
  };
}

interface ShellEvalContext {
  realCwd: string;
  realRepoRoot: string;
  protectedPaths: readonly string[];
  protectedAncestors: ReadonlySet<string>;
  depth: number;
}

interface ShellEvalState {
  anyProtectedReference: boolean;
  pendingRepoWriteDeny: string | null;
  effectiveCwd: string;
  previousCwd: string;
  dirStack: string[];
  pipelineTouchesProtected: boolean;
  pipedIntoGroup: boolean;
  pipedCompoundDepth: number;
}

interface SegmentPipeState {
  firstCompoundKeyword: string;
  segmentReceivesPipedStdin: boolean;
}

interface ProtectedReferenceAnalysis {
  segmentCandidates: string[];
  referencedProtected: string | null;
  segmentTouchesProtected: boolean;
}

interface SegmentAnalysis {
  rawTokenValues: string[];
  cmdTokens: string[];
  dangerTokens: string[];
  envSplitStrings: string[];
  hasDangerousEnvVar: boolean;
  firstCompoundKeyword: string;
  segmentReceivesPipedStdin: boolean;
  segmentCwd: string;
}

function validateSegmentTokens(segment: ParsedShellSegment): HookPreToolResult | null {
  if (segment.hasUnclosedQuote) {
    return toResult('deny', 'Blocked shell command with unclosed quote or substitution.');
  }

  // Check decoded token values for ANSI-C / locale-quoted `.env*` references (e.g. $'\x2eenv').
  for (const tok of segment.tokens) {
    if (isForbiddenEnvPath(tok.value) || findForbiddenEnvRef(tok.value)) {
      return toResult(
        'deny',
        `Blocked shell access to secret environment file "${sanitizeEnvPath(tok.value)}" (.env.example is allowed).`,
      );
    }
  }
  return null;
}

async function evaluateNestedSubstitutions(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
): Promise<HookPreToolResult | null> {
  for (const procSub of segment.processSubstitutions) {
    if (procSub.direction === '>') {
      const nestedDecision = await evaluateShellCommand(
        state.effectiveCwd,
        ctx.realRepoRoot,
        procSub.inner,
        ctx.protectedPaths,
        ctx.protectedAncestors,
        ctx.depth + 1,
        { stdinPiped: true },
      );
      if (nestedDecision) {
        return nestedDecision;
      }
    }
  }

  for (const sub of segment.commandSubstitutions) {
    const nestedDecision = await evaluateShellCommand(
      state.effectiveCwd,
      ctx.realRepoRoot,
      sub,
      ctx.protectedPaths,
      ctx.protectedAncestors,
      ctx.depth + 1,
    );
    if (nestedDecision) {
      return nestedDecision;
    }
  }
  return null;
}

function updatePipePropagation(
  state: ShellEvalState,
  segment: ParsedShellSegment,
  cmdTokens: readonly string[],
  inheritedStdinPiped: boolean,
): SegmentPipeState {
  // Track pipe propagation into grouped blocks and compound statements BEFORE any early continue.
  if (segment.isPipedTarget && segment.hasSubshellGrouping) {
    state.pipedIntoGroup = true;
  } else if (!segment.hasSubshellGrouping && !segment.isPipedTarget && state.pipedCompoundDepth === 0) {
    state.pipedIntoGroup = false;
  }
  const leadTokens = stripPipelinePrefixKeywords(cmdTokens);
  const firstCompoundKeyword = leadTokens[0] ?? '';
  const isPipedContext =
    inheritedStdinPiped || segment.isPipedTarget || state.pipedIntoGroup || state.pipedCompoundDepth > 0;
  if (isPipedContext && COMPOUND_START_KEYWORDS.has(firstCompoundKeyword)) {
    state.pipedCompoundDepth += 1;
  }
  const segmentReceivesPipedStdin = isPipedContext || state.pipedCompoundDepth > 0;
  return { firstCompoundKeyword, segmentReceivesPipedStdin };
}

async function resolveSegmentCwd(
  baseCwd: string,
  chdirArgs: readonly string[],
): Promise<string> {
  let segmentCwd = baseCwd;
  for (const dir of chdirArgs) {
    const next = path.resolve(segmentCwd, dir);
    segmentCwd = await resolveWithExistingParent(next);
  }
  return segmentCwd;
}

async function evaluateSegmentRedirects(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 1. Check all redirections FIRST (even on redirect-only segments like `> protected`).
  for (const redirect of segment.redirects) {
    if (!redirect.rawTarget) {
      if (redirect.isFileMutating) {
        return toResult('deny', 'Blocked shell redirect with missing target.');
      }
      continue;
    }
    const target = stripShellPathPrefixes(redirect.rawTarget, segmentCwd);
    if (isForbiddenEnvPath(target) || findForbiddenEnvRef(target)) {
      return toResult(
        'deny',
        `Blocked shell redirect targeting secret environment file "${sanitizeEnvPath(target)}" (.env.example is allowed).`,
      );
    }
    if (redirect.isFileMutating) {
      const matched =
        (await matchesProtectedOrAncestor(
          segmentCwd,
          ctx.realRepoRoot,
          target,
          ctx.protectedPaths,
          ctx.protectedAncestors,
        )) ??
        (await matchesProtectedOrAncestor(
          ctx.realCwd,
          ctx.realRepoRoot,
          target,
          ctx.protectedPaths,
          ctx.protectedAncestors,
        ));
      if (matched) {
        // A file-mutating redirect into a protected `tests/e2e/` test shares the base-ref allowance
        // used by `git add` (checkAllowedNewE2eGitAddPath): only a test file that is new to this
        // delivery may be created or appended to through shell `>` and `>>` redirects.
        // Tests that already exist on the base ref, every other protected path, glob/magic
        // targets and targets carrying shell substitutions stay denied.
        if (await isAllowedNewE2eRedirectTarget(ctx, segmentCwd, redirect)) {
          continue;
        }
        const isE2eTarget = await isProtectedE2eTestTarget(ctx, segmentCwd, target);
        const guidance = isE2eTarget
          ? ' Use a create/edit tool to write the new test, or confirm the file is newly created by this delivery (it must not already exist on the base ref).'
          : '';
        return toResult(
          'deny',
          `Blocked shell redirect modifying protected path "${target}" (matched "${matched}").${guidance}`,
        );
      }
      if (
        state.pendingRepoWriteDeny === null &&
        (await targetsRepositoryPath(segmentCwd, ctx.realCwd, ctx.realRepoRoot, target))
      ) {
        state.pendingRepoWriteDeny = `Blocked shell redirect writing into repository path "${target}" while the command reads a protected path.`;
      }
    }
  }
  return null;
}

async function isProtectedE2eTestTarget(
  ctx: ShellEvalContext,
  segmentCwd: string,
  target: string,
): Promise<boolean> {
  return (
    (await matchesProtectedOrAncestor(
      segmentCwd,
      ctx.realRepoRoot,
      target,
      ['tests/e2e/'],
      new Set<string>(),
    )) !== null
  );
}

async function isAllowedNewE2eRedirectTarget(
  ctx: ShellEvalContext,
  segmentCwd: string,
  redirect: ParsedShellSegment['redirects'][number],
): Promise<boolean> {
  // Fail closed on anything the shell would still expand or that cannot name a single file.
  if (
    (redirect.operator !== '>' && redirect.operator !== '>>') ||
    redirect.rawTargetQuoted ||
    !redirect.rawTarget ||
    GLOB_OR_MAGIC_PATH_REGEX.test(redirect.rawTarget) ||
    SHELL_META_OR_SPACE_REGEX.test(redirect.rawTarget)
  ) {
    return false;
  }
  const target = stripShellPathPrefixes(redirect.rawTarget, segmentCwd);
  if (!(await isProtectedE2eTestTarget(ctx, segmentCwd, target))) {
    return false;
  }
  const check = await checkAllowedNewE2eGitAddPath({
    gitCwd: segmentCwd,
    realRepoRoot: ctx.realRepoRoot,
    target,
    protectedPaths: ctx.protectedPaths,
    dryRun: true,
  });
  return check.allowed;
}

async function evaluateEnvSplitStrings(
  ctx: ShellEvalContext,
  segment: ParsedShellSegment,
  segments: readonly ParsedShellSegment[],
  segIdx: number,
  segmentCwd: string,
  envSplitStrings: readonly string[],
  segmentReceivesPipedStdin: boolean,
): Promise<HookPreToolResult | null> {
  // Evaluate `env -S/--split-string` payloads recursively before proceeding, preserving stdin redirects & piped state.
  if (envSplitStrings.length > 0 && segment.pipesToNext) {
    const nextSegment = segments[segIdx + 1];
    if (nextSegment && nextSegment.tokens.length > 0) {
      const nextBase = extractCommandBasename(
        unwrapDangerWrappers(nextSegment.tokens.map((t) => t.value)).tokens[0] ?? '',
      );
      if (
        NESTED_POSIX_SHELLS.has(nextBase) ||
        NESTED_PWSH_SHELLS.has(nextBase) ||
        nextBase === 'eval' ||
        nextBase === 'xargs' ||
        nextBase === 'parallel'
      ) {
        return toResult('deny', `Blocked "env -S/--split-string" piped into "${nextBase}".`);
      }
    }
  }
  if (envSplitStrings.length > 0) {
    for (const redirect of segment.redirects) {
      if (redirect.operator === '<<<' && redirect.rawTarget) {
        const nestedDecision = await evaluateShellCommand(
          segmentCwd,
          ctx.realRepoRoot,
          redirect.rawTarget,
          ctx.protectedPaths,
          ctx.protectedAncestors,
          ctx.depth + 1,
        );
        if (nestedDecision) {
          return nestedDecision;
        }
      }
    }
    const envHasDynamicStdin =
      segmentReceivesPipedStdin ||
      segment.hasCommandSubstitution ||
      segment.redirects.some(
        (r) =>
          !r.isBenign &&
          (r.operator === '<<<' || r.operator === '<<' || r.operator === '<<-' || r.operator === '<'),
      );
    for (const splitPayload of envSplitStrings) {
      if (splitPayload.trim().length === 0) {
        return toResult(
          'deny',
          'Blocked "env -S/--split-string" with empty or multiple split-string payloads.',
        );
      }
      const nestedDecision = await evaluateShellCommand(
        segmentCwd,
        ctx.realRepoRoot,
        splitPayload,
        ctx.protectedPaths,
        ctx.protectedAncestors,
        ctx.depth + 1,
        { stdinPiped: envHasDynamicStdin },
      );
      if (nestedDecision) {
        return nestedDecision;
      }
    }
  }
  return null;
}

function evaluateDangerousEnvDeclaration(
  cmdTokens: readonly string[],
  dangerTokens: readonly string[],
): HookPreToolResult | null {
  const dangerousEnvDecl =
    findDangerousEnvDeclaration(cmdTokens) ?? findDangerousEnvDeclaration(dangerTokens);
  if (dangerousEnvDecl) {
    return toResult(
      'deny',
      `Blocked dangerous environment variable declaration "${dangerousEnvDecl}" in shell command.`,
    );
  }
  return null;
}

function applyOutrightDenyForPendingWrite(
  state: ShellEvalState,
  rawTokenValues: readonly string[],
): void {
  if (state.pendingRepoWriteDeny === null) {
    const preBase = extractCommandBasename(rawTokenValues[0] ?? '');
    if (requiresOutrightDeny(preBase, rawTokenValues)) {
      const hint =
        preBase === 'node'
          ? ' Put JSON parsing into a single read-only "node -e" call or use "copilot-deliver logs --json".'
          : '';
      state.pendingRepoWriteDeny = `Blocked "${preBase}" inside a command that reads a protected path.${hint}`;
    }
  }
}

function evaluateNodeFlagGuard(
  ctx: ShellEvalContext,
  dangerBase: string,
  dangerTokens: readonly string[],
  segmentCwd: string,
): HookPreToolResult | null {
  // 1b. Guard `node` flags before gate scripts / copilot-deliver dist bin (e.g., `node -r evil.js scripts/audit-gate.mjs`).
  if (dangerBase === 'node' && dangerTokens.length > 2 && dangerTokens[1]?.startsWith('-')) {
    for (const arg of dangerTokens.slice(1)) {
      if (
        isCopilotDeliverDistBinToken(arg) ||
        isStrictRepoScript(segmentCwd, ctx.realRepoRoot, arg, ALLOWED_NODE_GATE_SCRIPTS) ||
        isStrictRepoScript(ctx.realCwd, ctx.realRepoRoot, arg, ALLOWED_NODE_GATE_SCRIPTS)
      ) {
        return toResult(
          'deny',
          `Blocked "node" with flags before audited script "${arg}".`,
        );
      }
    }
  }
  return null;
}

async function evaluateNpmCallGuard(
  ctx: ShellEvalContext,
  dangerBase: string,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 1c. Recursively inspect `npx`/`npm exec`/`npm x` `-c/--call` and block `-p/--package` shadowing audited binaries.
  const npmSub =
    dangerBase === 'npm'
      ? dangerTokens[skipGlobalPmFlags(dangerTokens, 1).index]?.toLowerCase()
      : undefined;
  if (
    dangerBase === 'npx' ||
    (dangerBase === 'npm' && (npmSub === 'exec' || npmSub === 'x'))
  ) {
    const scanStart =
      dangerBase === 'npx' ? 1 : skipGlobalPmFlags(dangerTokens, 1).index + 1;
    let hasPackageOverride = false;
    for (let i = scanStart; i < dangerTokens.length; i += 1) {
      const tok = dangerTokens[i];
      if (!tok || tok === '--') {
        break;
      }
      if (tok === '-c' || tok === '--call' || tok.startsWith('--call=')) {
        const inner = tok.startsWith('--call=') ? tok.slice('--call='.length) : dangerTokens[i + 1];
        if (inner === undefined) {
          return toResult('deny', `Blocked "${dangerBase} -c" with missing command string.`);
        }
        const nestedDecision = await evaluateShellCommand(
          segmentCwd,
          ctx.realRepoRoot,
          inner,
          ctx.protectedPaths,
          ctx.protectedAncestors,
          ctx.depth + 1,
        );
        return nestedDecision ?? toResult('deny', `Blocked "${dangerBase} -c" shell execution wrapper.`);
      }
      if (tok === '-p' || tok === '--package' || tok.startsWith('--package=')) {
        hasPackageOverride = true;
        if (!tok.includes('=')) {
          i += 1;
        }
      }
    }
    if (hasPackageOverride) {
      return toResult(
        'deny',
        `Blocked "${dangerBase} -p/--package" package override inside agent tool execution.`,
      );
    }
  }
  return null;
}

async function evaluateShellOrEvalBaseGuard(
  ctx: ShellEvalContext,
  segment: ParsedShellSegment,
  dangerBase: string,
  segmentReceivesPipedStdin: boolean,
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 2. Block any stdin pipe into shells/eval/source (covers all transitive multi-stage pipelines),
  // reject dynamic command/process substitutions, and inspect here-strings.
  if (SHELL_OR_EVAL_BASES.has(dangerBase)) {
    if (segmentReceivesPipedStdin) {
      return toResult(
        'deny',
        `Blocked piping stdin into "${dangerBase}" inside agent tool execution.`,
      );
    }
    if (segment.hasCommandSubstitution) {
      return toResult(
        'deny',
        `Blocked "${dangerBase}" with dynamic command or process substitution.`,
      );
    }
    for (const redirect of segment.redirects) {
      if (redirect.operator === '<<<') {
        if (!redirect.rawTarget) {
          return toResult('deny', `Blocked "${dangerBase}" with empty here-string.`);
        }
        const nestedDecision = await evaluateShellCommand(
          segmentCwd,
          ctx.realRepoRoot,
          redirect.rawTarget,
          ctx.protectedPaths,
          ctx.protectedAncestors,
          ctx.depth + 1,
        );
        if (nestedDecision) {
          return nestedDecision;
        }
      }
    }
  }
  return null;
}

async function evaluatePipedPassthroughGuard(
  ctx: ShellEvalContext,
  dangerBase: string,
  dangerTokens: readonly string[],
  segmentReceivesPipedStdin: boolean,
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  if (PIPED_PASSTHROUGH_WRAPPERS.has(dangerBase)) {
    for (const tok of dangerTokens.slice(1)) {
      if (tok.startsWith('-')) {
        continue;
      }
      const targetBase = extractCommandBasename(tok);
      if (
        segmentReceivesPipedStdin &&
        (SHELL_OR_EVAL_BASES.has(targetBase) ||
          targetBase === 'git' ||
          targetBase === 'rm' ||
          targetBase === 'xargs' ||
          targetBase === 'parallel' ||
          targetBase === 'env' ||
          targetBase === 'sudo' ||
          targetBase === 'doas' ||
          targetBase === 'find')
      ) {
        return toResult(
          'deny',
          `Blocked piping stdin into "${dangerBase}" invoking "${targetBase}".`,
        );
      }
      if (SHELL_META_OR_SPACE_REGEX.test(tok)) {
        const nestedDecision = await evaluateShellCommand(
          segmentCwd,
          ctx.realRepoRoot,
          tok,
          ctx.protectedPaths,
          ctx.protectedAncestors,
          ctx.depth + 1,
          { stdinPiped: segmentReceivesPipedStdin },
        );
        if (nestedDecision) {
          return nestedDecision;
        }
        if (segmentReceivesPipedStdin) {
          for (const innerSeg of parseShellCommand(tok)) {
            const innerUnwrapped = unwrapDangerWrappers(innerSeg.tokens.map((t) => t.value)).tokens;
            for (const innerTok of innerUnwrapped) {
              const innerBase = extractCommandBasename(innerTok);
              if (DANGEROUS_INDIRECT_TARGETS.has(innerBase)) {
                return toResult(
                  'deny',
                  `Blocked piping stdin into "${dangerBase}" with command string invoking "${innerBase}".`,
                );
              }
            }
          }
        }
      }
    }
  }
  return null;
}

async function evaluateNestedShellGuard(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  dangerBase: string,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 2b. Recursively inspect nested POSIX shells & PowerShell.
  if (NESTED_POSIX_SHELLS.has(dangerBase)) {
    const nested = findNestedPosixShellCommand(dangerTokens);
    if (nested.unsafeStartupFlag) {
      return toResult(
        'deny',
        `Blocked "${dangerBase}" with startup script option "${nested.unsafeStartupFlag}".`,
      );
    }
    if (nested.found) {
      if (nested.inner === undefined) {
        return toResult('deny', `Blocked "${dangerBase} -c" with missing command string.`);
      }
      const nestedDecision = await evaluateShellCommand(
        segmentCwd,
        ctx.realRepoRoot,
        nested.inner,
        ctx.protectedPaths,
        ctx.protectedAncestors,
        ctx.depth + 1,
      );
      if (nestedDecision) {
        return nestedDecision;
      }
    }
  }
  if (NESTED_PWSH_SHELLS.has(dangerBase)) {
    for (let i = 1; i < dangerTokens.length; i += 1) {
      const tok = dangerTokens[i];
      if (!tok) {
        continue;
      }
      if (/^-(?:e|ec|en|enc|enco|encodedcommand)$/i.test(tok)) {
        return toResult('deny', `Blocked "${dangerBase} -EncodedCommand" inside agent tool execution.`);
      }
      if (/^-(?:c|co|com|comm|comma|comman|command)$/i.test(tok)) {
        const inner = dangerTokens.slice(i + 1).join(' ');
        const nestedDecision = await evaluateShellCommand(
          state.effectiveCwd,
          ctx.realRepoRoot,
          inner,
          ctx.protectedPaths,
          ctx.protectedAncestors,
          ctx.depth + 1,
        );
        if (nestedDecision) {
          return nestedDecision;
        }
        break;
      }
    }
  }
  return null;
}

async function evaluateEvalPayloadGuard(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  dangerBase: string,
  dangerTokens: readonly string[],
): Promise<HookPreToolResult | null> {
  // 3. Block eval & recursively inspect its payload.
  if (dangerBase === 'eval') {
    const evalInner = dangerTokens.slice(1).join(' ');
    if (evalInner.trim().length > 0) {
      const nestedDecision = await evaluateShellCommand(
        state.effectiveCwd,
        ctx.realRepoRoot,
        evalInner,
        ctx.protectedPaths,
        ctx.protectedAncestors,
        ctx.depth + 1,
      );
      if (nestedDecision) {
        return nestedDecision;
      }
    }
  }
  return null;
}

async function evaluateDeliveryInvocationGuards(
  ctx: ShellEvalContext,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 4. Block `copilot-deliver init` unconditionally (writes protected governance files).
  const deliveryInvocation = extractCopilotDeliverInvocation(dangerTokens);
  if (deliveryInvocation.isDelivery && deliveryInvocation.subcommand === 'init') {
    return toResult(
      'deny',
      'Blocked "copilot-deliver init" inside agent tool execution because it writes protected governance files.',
    );
  }

  // 4b. Guarded flags of audited `copilot-deliver` subcommands are enforced even when the
  //     invocation mentions no protected path, so a pipeline cannot be pointed at a foreign
  //     governance configuration through an argument alone.
  if (
    deliveryInvocation.isDelivery &&
    deliveryInvocation.allowListEligible &&
    deliveryInvocation.subcommand &&
    SAFE_DELIVERY_SUBCOMMANDS.has(deliveryInvocation.subcommand)
  ) {
    const guardedVerdict = await checkCopilotDeliverArgs(
      deliveryInvocation.subcommand,
      deliveryInvocation.args,
      segmentCwd,
      ctx.realCwd,
      ctx.realRepoRoot,
      ctx.protectedPaths,
      ctx.protectedAncestors,
    );
    if (!guardedVerdict.allowed) {
      return toResult(
        'deny',
        formatDeliveryDenyMessage(
          deliveryInvocation.subcommand,
          guardedVerdict.reason ?? 'this invocation is not on the audited allowlist',
        ),
      );
    }
  }
  return null;
}

async function evaluateGitGuards(
  ctx: ShellEvalContext,
  dangerBase: string,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 5. Block dangerous git invocations regardless of wrappers.
  const gitDanger = checkDangerousGitCommand(dangerTokens);
  if (gitDanger) {
    return toResult('deny', gitDanger);
  }

  // 5b. Guard `git add` / `git commit` pathspecs unconditionally (implicit flags, magic `:`, `--pathspec-from-file`, protected ancestors).
  if (dangerBase === 'git') {
    const parsedGit = parseGitInvocation(dangerTokens);
    let gitCwd = segmentCwd;
    for (const dir of parsedGit.cdArgs) {
      gitCwd = path.resolve(gitCwd, dir);
    }
    if (parsedGit.subcommand === 'checkout' || parsedGit.subcommand === 'switch') {
      if (!(await isPathInsideRepo(segmentCwd, ctx.realRepoRoot, '.'))) {
        return toResult('deny', formatBlockedCheckoutOrSwitchReason(parsedGit.subcommand));
      }
    }
    if (parsedGit.subcommand === 'add' || parsedGit.subcommand === 'commit') {
      let pathspecs: string[];
      let dryRun = false;
      if (parsedGit.subcommand === 'commit') {
        const commitFlags = parseGitCommitFlags(parsedGit.args);
        if (commitFlags.hasAll) {
          return toResult('deny', 'Blocked "git commit -a/--all" inside agent tool execution.');
        }
        if (commitFlags.hasPathspecFromFile) {
          return toResult('deny', 'Blocked "git commit --pathspec-from-file" inside agent tool execution.');
        }
        pathspecs = commitFlags.pathspecs;
        dryRun = false;
      } else {
        const addArgs = parseGitAddArgs(parsedGit.args);
        if (addArgs.blockedFlag !== null) {
          return toResult(
            'deny',
            `Blocked "git add ${addArgs.blockedFlag}" inside agent tool execution.`,
          );
        }
        pathspecs = addArgs.pathspecs;
        dryRun = addArgs.dryRun;
      }
      for (const target of pathspecs) {
        if (
          target === '.' ||
          target === './' ||
          target === '..' ||
          target === '../' ||
          target.startsWith(':') ||
          GLOB_OR_MAGIC_PATH_REGEX.test(target)
        ) {
          return toResult(
            'deny',
            `Blocked implicit or magic pathspec "${target}" in "git ${parsedGit.subcommand}".`,
          );
        }
        const matched = await matchesProtectedOrAncestor(
          gitCwd,
          ctx.realRepoRoot,
          target,
          ctx.protectedPaths,
          ctx.protectedAncestors,
        );
        if (matched) {
          const check = await checkAllowedNewE2eGitAddPath({
            gitCwd,
            realRepoRoot: ctx.realRepoRoot,
            target,
            protectedPaths: ctx.protectedPaths,
            dryRun,
          });
          if (!check.allowed) {
            if (check.reason === 'not-on-disk') {
              return toResult(
                'deny',
                `Blocked "git ${parsedGit.subcommand}" targeting "${target}": file does not exist on disk yet (create the new tests/e2e/ test file first, or use "git add --dry-run" to probe; staging deletions or modifying tests that already exist on the base ref is blocked).`,
              );
            }
            if (check.reason === 'exists-at-base') {
              return toResult(
                'deny',
                `Blocked "git ${parsedGit.subcommand}" targeting existing protected test "${target}" (matched "${matched}"; modifying or deleting tests that already exist on the base ref is blocked).`,
              );
            }
            return toResult(
              'deny',
              `Blocked "git ${parsedGit.subcommand}" targeting protected path or ancestor "${target}" (matched "${matched}").`,
            );
          }
        }
      }
    }
  }
  return null;
}

async function evaluateXargsGuard(
  ctx: ShellEvalContext,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 5c. Guard `xargs` and `parallel` as indirect command launchers.
  const { targetTokens, argFile } = parseXargsTarget(dangerTokens);
  if (argFile) {
    if (isForbiddenEnvPath(argFile) || findForbiddenEnvRef(argFile)) {
      return toResult(
        'deny',
        `Blocked "xargs --arg-file" targeting secret environment file "${sanitizeEnvPath(argFile)}" (.env.example is allowed).`,
      );
    }
    const matched =
      (await matchesProtectedOrAncestor(
        segmentCwd,
        ctx.realRepoRoot,
        argFile,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      )) ??
      (await matchesProtectedOrAncestor(
        ctx.realCwd,
        ctx.realRepoRoot,
        argFile,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      ));
    if (matched) {
      return toResult(
        'deny',
        `Blocked "xargs --arg-file" targeting protected path "${argFile}" (matched "${matched}").`,
      );
    }
  }
  if (targetTokens.length > 0) {
    const candidates = [...targetTokens, ...unwrapDangerWrappers(targetTokens).tokens];
    for (const tok of candidates) {
      const targetBase = extractCommandBasename(tok);
      if (DANGEROUS_INDIRECT_TARGETS.has(targetBase)) {
        return toResult(
          'deny',
          `Blocked "xargs" invoking "${targetBase}" inside agent tool execution.`,
        );
      }
      if (SHELL_META_OR_SPACE_REGEX.test(tok)) {
        for (const innerSeg of parseShellCommand(tok)) {
          const innerToks = innerSeg.tokens.map((t) => t.value);
          for (const innerTok of [...innerToks, ...unwrapDangerWrappers(innerToks).tokens]) {
            const innerBase = extractCommandBasename(innerTok);
            if (DANGEROUS_INDIRECT_TARGETS.has(innerBase)) {
              return toResult(
                'deny',
                `Blocked "xargs" invoking "${innerBase}" inside agent tool execution.`,
              );
            }
          }
        }
      }
    }
  }
  return null;
}

async function evaluateParallelGuard(
  ctx: ShellEvalContext,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  const parallelDelimiters = new Set([':::', '::::', ':::+', '::::+']);
  const parallelArgFileFlags = new Set(['-a', '--arg-file', '--afile', '::::', '::::+']);
  const args = dangerTokens.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) {
      continue;
    }
    if (tok.startsWith('--arg-file=') || tok.startsWith('--afile=')) {
      const argFile = tok.slice(tok.indexOf('=') + 1);
      if (isForbiddenEnvPath(argFile) || findForbiddenEnvRef(argFile)) {
        return toResult(
          'deny',
          `Blocked "parallel" arg-file targeting secret environment file "${sanitizeEnvPath(argFile)}" (.env.example is allowed).`,
        );
      }
      const matched =
        (await matchesProtectedOrAncestor(
          segmentCwd,
          ctx.realRepoRoot,
          argFile,
          ctx.protectedPaths,
          ctx.protectedAncestors,
        )) ??
        (await matchesProtectedOrAncestor(
          ctx.realCwd,
          ctx.realRepoRoot,
          argFile,
          ctx.protectedPaths,
          ctx.protectedAncestors,
        ));
      if (matched) {
        return toResult(
          'deny',
          `Blocked "parallel" arg-file targeting protected path "${argFile}" (matched "${matched}").`,
        );
      }
      continue;
    }
    if (parallelArgFileFlags.has(tok)) {
      const argFile = args[i + 1];
      if (argFile !== undefined) {
        if (isForbiddenEnvPath(argFile) || findForbiddenEnvRef(argFile)) {
          return toResult(
            'deny',
            `Blocked "parallel" arg-file targeting secret environment file "${sanitizeEnvPath(argFile)}" (.env.example is allowed).`,
          );
        }
        const matched =
          (await matchesProtectedOrAncestor(
            segmentCwd,
            ctx.realRepoRoot,
            argFile,
            ctx.protectedPaths,
            ctx.protectedAncestors,
          )) ??
          (await matchesProtectedOrAncestor(
            ctx.realCwd,
            ctx.realRepoRoot,
            argFile,
            ctx.protectedPaths,
            ctx.protectedAncestors,
          ));
        if (matched) {
          return toResult(
            'deny',
            `Blocked "parallel" arg-file targeting protected path "${argFile}" (matched "${matched}").`,
          );
        }
      }
      continue;
    }
    if (parallelDelimiters.has(tok) || tok.startsWith('-')) {
      continue;
    }
    const candidates = [tok, ...(unwrapDangerWrappers([tok]).tokens.slice(0, 1))];
    for (const candidate of candidates) {
      const targetBase = extractCommandBasename(candidate);
      if (DANGEROUS_INDIRECT_TARGETS.has(targetBase)) {
        return toResult(
          'deny',
          `Blocked "parallel" invoking "${targetBase}" inside agent tool execution.`,
        );
      }
    }
    if (SHELL_META_OR_SPACE_REGEX.test(tok)) {
      for (const innerSeg of parseShellCommand(tok)) {
        const innerToks = innerSeg.tokens.map((t) => t.value);
        for (const innerTok of [...innerToks, ...unwrapDangerWrappers(innerToks).tokens]) {
          const innerBase = extractCommandBasename(innerTok);
          if (DANGEROUS_INDIRECT_TARGETS.has(innerBase)) {
            return toResult(
              'deny',
              `Blocked "parallel" invoking "${innerBase}" inside agent tool execution.`,
            );
          }
        }
      }
    }
  }
  return null;
}

async function evaluateRmGuard(
  ctx: ShellEvalContext,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 6. Block destructive `rm` and any `rm` targeting protected paths/ancestors.
  const { recursive, force } = isDangerousRmFlags(dangerTokens);
  const targets = dangerTokens
    .slice(1)
    .filter((t) => !t.startsWith('-') && t !== '--')
    .map((t) => stripShellPathPrefixes(t, segmentCwd));
  for (const target of targets) {
    if ((recursive || force) && isDangerousRmTarget(target)) {
      return toResult('deny', `Blocked destructive "rm" targeting "${target}".`);
    }
    const matched =
      (await matchesProtectedOrAncestor(
        segmentCwd,
        ctx.realRepoRoot,
        target,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      )) ??
      (await matchesProtectedOrAncestor(
        ctx.realCwd,
        ctx.realRepoRoot,
        target,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      ));
    if (matched) {
      return toResult(
        'deny',
        `Blocked "rm" targeting protected path or ancestor "${target}" (matched "${matched}").`,
      );
    }
  }
  return null;
}

async function evaluateFindGuard(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  dangerTokens: readonly string[],
): Promise<HookPreToolResult | null> {
  // 7. Block `find` with mutating/exec flags targeting protected paths/ancestors or `.`.
  const searchRoots = findTargetsProtectedPathCheck(dangerTokens);
  for (const root of searchRoots) {
    const cleaned = stripShellPathPrefixes(root, state.effectiveCwd);
    if (cleaned === '.' || cleaned === './') {
      return toResult(
        'deny',
        'Blocked "find" with mutating or exec flags targeting repository root ".".',
      );
    }
    const matched =
      (await matchesProtectedOrAncestor(
        state.effectiveCwd,
        ctx.realRepoRoot,
        cleaned,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      )) ??
      (await matchesProtectedOrAncestor(
        ctx.realCwd,
        ctx.realRepoRoot,
        cleaned,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      ));
    if (matched) {
      return toResult(
        'deny',
        `Blocked "find" with mutating or exec flags targeting protected path or ancestor "${cleaned}" (matched "${matched}").`,
      );
    }
  }
  return null;
}

async function evaluatePendingRepoWritePolicy(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  dangerBase: string,
  dangerTokens: readonly string[],
  rawTokenValues: readonly string[],
  segmentCwd: string,
): Promise<void> {
  // 7b. When the command reads a protected path, no segment may write into the repository.
  if (state.pendingRepoWriteDeny !== null) {
    return;
  }
  const rawBase = extractCommandBasename(rawTokenValues[0] ?? '');
  if (
    requiresOutrightDeny(dangerBase, dangerTokens) ||
    requiresOutrightDeny(rawBase, rawTokenValues)
  ) {
    const hint =
      rawBase === 'node' || dangerBase === 'node'
        ? ' Put JSON parsing into a single read-only "node -e" call or use "copilot-deliver logs --json".'
        : '';
    state.pendingRepoWriteDeny = `Blocked "${rawBase}" inside a command that reads a protected path.${hint}`;
  } else if (
    await isUnauditedInterpreterInvocation(
      dangerBase,
      dangerTokens,
      segmentCwd,
      ctx.realRepoRoot,
    )
  ) {
    const hint =
      dangerBase === 'node'
        ? ' Put JSON parsing into a single read-only "node -e" call or use "copilot-deliver logs --json".'
        : '';
    state.pendingRepoWriteDeny = `Blocked "${dangerBase}" running an unaudited script inside a command that reads a protected path.${hint}`;
  } else if (isRepoMutatingInvocation(dangerBase, dangerTokens)) {
    if (usesExternalScriptFile(dangerBase, dangerTokens)) {
      state.pendingRepoWriteDeny = `Blocked "${dangerBase}" running an external script while the command reads a protected path.`;
    } else if (
      (dangerBase === 'sed' ||
        dangerBase === 'awk' ||
        dangerBase === 'gawk' ||
        dangerBase === 'mawk') &&
      !isReadOnlyFilterCommand(dangerTokens) &&
      !hasSedInPlaceFlag(dangerTokens)
    ) {
      state.pendingRepoWriteDeny = `Blocked "${dangerBase}" with a writing script while the command reads a protected path.`;
    } else {
      const directoryContext = collectMutatorDirectoryContext(dangerBase, dangerTokens);
      let directoryCwd: string | null = null;
      if (directoryContext !== null) {
        directoryCwd = path.resolve(segmentCwd, stripShellPathPrefixes(directoryContext, segmentCwd));
      }
      for (const candidate of collectMutatorWriteTargets(dangerBase, dangerTokens)) {
        const cleaned = stripShellPathPrefixes(candidate, segmentCwd);
        const inDirectoryContext =
          directoryCwd !== null &&
          (await isPathInsideRepo(directoryCwd, ctx.realRepoRoot, cleaned));
        if (
          (await targetsRepositoryPath(segmentCwd, ctx.realCwd, ctx.realRepoRoot, cleaned)) ||
          inDirectoryContext
        ) {
          state.pendingRepoWriteDeny = `Blocked "${dangerBase}" writing into repository path "${cleaned}" while the command reads a protected path.`;
          break;
        }
      }
    }
  } else if (
    FILTER_LIKE_BASES.has(dangerBase) &&
    !isReadOnlyFilterCommand(dangerTokens)
  ) {
    state.pendingRepoWriteDeny = `Blocked "${dangerBase}" writing output while the command reads a protected path.`;
  }
}

async function evaluatePipedShellFeed(
  ctx: ShellEvalContext,
  segments: readonly ParsedShellSegment[],
  segIdx: number,
  segment: ParsedShellSegment,
  dangerBase: string,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<HookPreToolResult | null> {
  // 8. Check `echo`/`printf` or here-strings piped directly into a shell, eval, or source.
  if (segment.pipesToNext) {
    const nextSegment = segments[segIdx + 1];
    if (nextSegment && nextSegment.tokens.length > 0) {
      const nextUnwrapped = unwrapDangerWrappers(nextSegment.tokens.map((t) => t.value));
      const nextBase = extractCommandBasename(nextUnwrapped.tokens[0] ?? '');
      if (SHELL_OR_EVAL_BASES.has(nextBase)) {
        for (const redirect of segment.redirects) {
          if (redirect.operator === '<<<' && redirect.rawTarget) {
            const nestedDecision = await evaluateShellCommand(
              segmentCwd,
              ctx.realRepoRoot,
              redirect.rawTarget,
              ctx.protectedPaths,
              ctx.protectedAncestors,
              ctx.depth + 1,
            );
            if (nestedDecision) {
              return nestedDecision;
            }
          }
        }
        if (dangerBase === 'echo' || dangerBase === 'printf') {
          const nonFlagArgs = dangerTokens.slice(1).filter((t) => !t.startsWith('-'));
          const payloads = [...nonFlagArgs];
          const joined = nonFlagArgs.join(' ');
          if (joined.trim().length > 0) {
            payloads.push(joined);
          }
          for (const pipedPayload of payloads) {
            if (pipedPayload.trim().length === 0) {
              continue;
            }
            const nestedDecision = await evaluateShellCommand(
              segmentCwd,
              ctx.realRepoRoot,
              pipedPayload,
              ctx.protectedPaths,
              ctx.protectedAncestors,
              ctx.depth + 1,
            );
            if (nestedDecision) {
              return nestedDecision;
            }
          }
        }
      }
    }
  }
  return null;
}

async function collectProtectedReference(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
  dangerBase: string,
  dangerTokens: readonly string[],
  segmentCwd: string,
): Promise<ProtectedReferenceAnalysis> {
  // 9. Determine whether this segment references any protected path.
  const segmentCandidates = extractSegmentPathCandidates(segment, segmentCwd);
  let gitCwdForCandidates: string | null = null;
  if (dangerBase === 'git') {
    const parsedForCwd = parseGitInvocation(dangerTokens);
    let gitCwd = segmentCwd;
    for (const dir of parsedForCwd.cdArgs) {
      gitCwd = path.resolve(gitCwd, dir);
    }
    gitCwdForCandidates = gitCwd;
  }
  let referencedProtected: string | null = null;
  for (const candidate of segmentCandidates) {
    const matched =
      (await matchesAnyProtectedPath(segmentCwd, ctx.realRepoRoot, candidate, ctx.protectedPaths)) ??
      (await matchesAnyProtectedPath(ctx.realCwd, ctx.realRepoRoot, candidate, ctx.protectedPaths)) ??
      (gitCwdForCandidates === null
        ? null
        : await matchesAnyProtectedPath(
            gitCwdForCandidates,
            ctx.realRepoRoot,
            candidate,
            ctx.protectedPaths,
          ));
    if (matched) {
      referencedProtected = `${candidate} (matched "${matched}")`;
      break;
    }
  }
  const segmentTouchesProtected = referencedProtected !== null;
  if (segmentTouchesProtected || state.pipelineTouchesProtected) {
    state.anyProtectedReference = true;
  }
  return { segmentCandidates, referencedProtected, segmentTouchesProtected };
}

async function evaluatePipelineTaint(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
  cmdTokens: readonly string[],
  segmentCwd: string,
  hasDangerousEnvVar: boolean,
): Promise<HookPreToolResult | null> {
  // 10. Downstream pipe taint rule: anything piped from a protected path may only hit safe read-only
  //     filters, or a write-capable stage whose write targets all stay outside the repository.
  if (!state.pipelineTouchesProtected) {
    return null;
  }
  const repoWriteTarget = await findRepoWriteRedirectTarget(
    segment,
    segmentCwd,
    ctx.realRepoRoot,
  );
  const safePipe =
    repoWriteTarget === null &&
    !segment.hasCommandSubstitution &&
    !segment.hasSubshellGrouping &&
    !hasDangerousEnvVar &&
    (isSafePipeFilter(cmdTokens) ||
      (await isWriteStageOutsideRepo(
        cmdTokens,
        segmentCwd,
        ctx.realCwd,
        ctx.realRepoRoot,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      )));
  if (!safePipe) {
    return toResult(
      'deny',
      `Blocked piping protected path output into unsafe command "${cmdTokens[0] ?? ''}".`,
    );
  }
  return null;
}

async function evaluateProtectedPathAudit(
  ctx: ShellEvalContext,
  segment: ParsedShellSegment,
  cmdTokens: readonly string[],
  referencedProtected: string | null,
  segmentCwd: string,
  hasDangerousEnvVar: boolean,
): Promise<{ decision: HookPreToolResult | null; auditedSafe: boolean }> {
  // 11. Enforce audited safe command set for segments touching any protected path.
  if (!referencedProtected) {
    return { decision: null, auditedSafe: false };
  }
  if (segment.hasSubshellGrouping || hasDangerousEnvVar) {
    return {
      decision: toResult(
        'deny',
        `Blocked shell command referencing protected path ${referencedProtected} due to redirection, substitution, grouping, or unsafe environment variable.`,
      ),
      auditedSafe: false,
    };
  }
  const auditedSafe = await isAuditedSafeCommandForProtectedPath(
    cmdTokens,
    segmentCwd,
    ctx.realCwd,
    ctx.realRepoRoot,
    ctx.protectedPaths,
    ctx.protectedAncestors,
  );
  if (segment.hasCommandSubstitution) {
    const substitutionsSafe =
      auditedSafe &&
      segment.processSubstitutions.length === 0 &&
      segment.commandSubstitutions.length > 0 &&
      (await areCommandSubstitutionsAuditedReadOnly(segment.commandSubstitutions, {
        segmentCwd,
        realCwd: ctx.realCwd,
        realRepoRoot: ctx.realRepoRoot,
        protectedPaths: ctx.protectedPaths,
      }));
    if (!substitutionsSafe) {
      return {
        decision: toResult(
          'deny',
          `Blocked shell command referencing protected path ${referencedProtected} due to redirection, substitution, grouping, or unsafe environment variable.`,
        ),
        auditedSafe: false,
      };
    }
  }
  if (!auditedSafe) {
    const delivery = extractCopilotDeliverInvocation(cmdTokens);
    if (delivery.isDelivery) {
      const verdict = await checkCopilotDeliverArgs(
        delivery.subcommand,
        delivery.args,
        segmentCwd,
        ctx.realCwd,
        ctx.realRepoRoot,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      );
      const reason = verdict.reason ?? 'this invocation is not on the audited allowlist';
      return {
        decision: toResult('deny', formatDeliveryDenyMessage(delivery.subcommand, reason)),
        auditedSafe: false,
      };
    }
    return {
      decision: toResult(
        'deny',
        `Blocked shell command referencing protected path ${referencedProtected}. Only audited read-only commands, safe git operations, repo gate scripts, and copilot-deliver invocations are allowed.`,
      ),
      auditedSafe: false,
    };
  }
  return { decision: null, auditedSafe: true };
}

async function evaluateMutatorAncestorGuard(
  ctx: ShellEvalContext,
  segment: ParsedShellSegment,
  dangerBase: string,
  cmdTokens: readonly string[],
  dangerTokens: readonly string[],
  segmentCandidates: readonly string[],
  auditedSafe: boolean,
  segmentCwd: string,
  hasDangerousEnvVar: boolean,
): Promise<HookPreToolResult | null> {
  // 12. Block mutators/interpreters touching protected ancestors (unless explicitly audited safe).
  if (auditedSafe || !SHELL_MUTATORS_OR_INTERPRETERS.has(dangerBase)) {
    return null;
  }
  const readOnlyNode =
    dangerBase === 'node' &&
    extractCommandBasename(cmdTokens[0] ?? '') === 'node' &&
    !segment.hasCommandSubstitution &&
    !segment.hasSubshellGrouping &&
    !hasDangerousEnvVar
      ? analyzeReadOnlyNodeInvocation(dangerTokens)
      : null;
  if (readOnlyNode !== null) {
    for (const fsPath of readOnlyNode.fsPaths) {
      if (isForbiddenEnvPath(fsPath) || findForbiddenEnvRef(fsPath)) {
        return toResult(
          'deny',
          `Blocked "node" accessing secret environment file "${sanitizeEnvPath(fsPath)}" (.env.example is allowed).`,
        );
      }
      const matched =
        (await matchesProtectedOrAncestor(
          segmentCwd,
          ctx.realRepoRoot,
          fsPath,
          ctx.protectedPaths,
          ctx.protectedAncestors,
        )) ??
        (await matchesProtectedOrAncestor(
          ctx.realCwd,
          ctx.realRepoRoot,
          fsPath,
          ctx.protectedPaths,
          ctx.protectedAncestors,
        ));
      if (matched) {
        return toResult(
          'deny',
          `Blocked "node" targeting protected path or ancestor "${fsPath}" (matched "${matched}"). Only provably read-only inline "node -e/-p/--print" commands reading non-protected paths are allowed; put JSON parsing into a single read-only "node -e" call or use "copilot-deliver logs --json".`,
        );
      }
    }
    return null;
  }
  let ancestorMatched: string | null = null;
  let ancestorCandidate = '';
  for (const candidate of segmentCandidates.slice(1)) {
    const matched =
      (await matchesProtectedOrAncestor(
        segmentCwd,
        ctx.realRepoRoot,
        candidate,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      )) ??
      (await matchesProtectedOrAncestor(
        ctx.realCwd,
        ctx.realRepoRoot,
        candidate,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      ));
    if (matched) {
      ancestorMatched = matched;
      ancestorCandidate = candidate;
      break;
    }
  }
  if (ancestorMatched) {
    const allowScriptWrapper =
      !segment.hasFileRedirect &&
      !segment.hasCommandSubstitution &&
      !segment.hasSubshellGrouping &&
      !hasDangerousEnvVar &&
      (await isAuditedSafeCommandForProtectedPath(
        cmdTokens,
        segmentCwd,
        ctx.realCwd,
        ctx.realRepoRoot,
        ctx.protectedPaths,
        ctx.protectedAncestors,
      ));
    if (!allowScriptWrapper) {
      const hint =
        dangerBase === 'node'
          ? ' Could not confirm this inline "node" command is read-only; only statically verifiable read-only "node -e/-p/--print" commands reading non-protected paths are allowed, or use "copilot-deliver logs --json".'
          : '';
      return toResult(
        'deny',
        `Blocked "${dangerBase}" targeting protected path or ancestor "${ancestorCandidate}" (matched "${ancestorMatched}").${hint}`,
      );
    }
  }
  return null;
}

async function updateDirectoryTracking(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  dangerBase: string,
  dangerTokens: readonly string[],
): Promise<void> {
  // 13. Track `cd`, `pushd`, `popd` directory changes across chained segments (using unwrapped tokens and handling `--`/`-L`/`-P`/`-`).
  if (dangerBase === 'cd') {
    let idx = 1;
    while (idx < dangerTokens.length) {
      const tok = dangerTokens[idx];
      if (!tok) {
        break;
      }
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok.startsWith('-') && tok.length > 1 && /^[LPe@]+$/.test(tok.slice(1))) {
        idx += 1;
        continue;
      }
      break;
    }
    const cdTarget = dangerTokens[idx];
    if (cdTarget === '-') {
      const prev = state.previousCwd;
      state.previousCwd = state.effectiveCwd;
      state.effectiveCwd = prev;
    } else if (cdTarget) {
      const nextCwd = path.resolve(state.effectiveCwd, cdTarget);
      const resolvedNext = await resolveWithExistingParent(nextCwd);
      const relToRoot = path.relative(ctx.realRepoRoot, resolvedNext).replaceAll('\\', '/');
      const insideRepo = relToRoot !== '..' && !relToRoot.startsWith('../') && !path.isAbsolute(relToRoot);
      if (insideRepo || (await pathExists(resolvedNext))) {
        state.previousCwd = state.effectiveCwd;
        state.effectiveCwd = resolvedNext;
      }
    }
  } else if (dangerBase === 'pushd') {
    let idx = 1;
    while (idx < dangerTokens.length) {
      const tok = dangerTokens[idx];
      if (!tok) {
        break;
      }
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok === '-n') {
        idx += 1;
        continue;
      }
      break;
    }
    const pushTarget = dangerTokens[idx];
    if (pushTarget) {
      const nextCwd = path.resolve(state.effectiveCwd, pushTarget);
      const resolvedNext = await resolveWithExistingParent(nextCwd);
      const relToRoot = path.relative(ctx.realRepoRoot, resolvedNext).replaceAll('\\', '/');
      const insideRepo = relToRoot !== '..' && !relToRoot.startsWith('../') && !path.isAbsolute(relToRoot);
      if (insideRepo || (await pathExists(resolvedNext))) {
        state.dirStack.push(state.effectiveCwd);
        state.previousCwd = state.effectiveCwd;
        state.effectiveCwd = resolvedNext;
      }
    }
  } else if (dangerBase === 'popd') {
    const popped = state.dirStack.pop();
    if (popped) {
      state.previousCwd = state.effectiveCwd;
      state.effectiveCwd = popped;
    }
  }
}

function finishSegmentPipelineState(
  state: ShellEvalState,
  segment: ParsedShellSegment,
  segmentTouchesProtected: boolean,
  firstCompoundKeyword: string,
  rawTokenValues: readonly string[],
): void {
  state.pipelineTouchesProtected = segment.pipesToNext
    ? state.pipelineTouchesProtected || segmentTouchesProtected
    : false;

  if (
    state.pipedCompoundDepth > 0 &&
    (COMPOUND_END_KEYWORDS.has(firstCompoundKeyword) ||
      rawTokenValues.some((tok) => COMPOUND_END_KEYWORDS.has(tok)))
  ) {
    state.pipedCompoundDepth = Math.max(0, state.pipedCompoundDepth - 1);
  }
}

async function prepareSegment(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
  segments: readonly ParsedShellSegment[],
  segIdx: number,
  inheritedStdinPiped: boolean,
): Promise<
  { decision: HookPreToolResult } | { analysis: SegmentAnalysis } | { stop: true }
> {
  const tokenDecision = validateSegmentTokens(segment);
  if (tokenDecision) {
    return { decision: tokenDecision };
  }

  const nestedDecision = await evaluateNestedSubstitutions(ctx, state, segment);
  if (nestedDecision) {
    return { decision: nestedDecision };
  }

  const rawTokenValues = segment.tokens.map((tok) => tok.value);
  const leadingEnv = splitLeadingEnvAssignments(rawTokenValues);
  const cmdTokens = leadingEnv.rest;
  const unwrapped = unwrapDangerWrappers(rawTokenValues);
  const dangerTokens = unwrapped.tokens;
  const hasDangerousEnvVar = leadingEnv.hasDangerousEnvVar || unwrapped.hasDangerousEnvVar;

  const pipeState = updatePipePropagation(state, segment, cmdTokens, inheritedStdinPiped);
  const segmentCwd = await resolveSegmentCwd(state.effectiveCwd, unwrapped.chdirArgs);

  const redirectDecision = await evaluateSegmentRedirects(ctx, state, segment, segmentCwd);
  if (redirectDecision) {
    return { decision: redirectDecision };
  }

  if (segment.tokens.length === 0) {
    state.pipelineTouchesProtected = segment.pipesToNext ? state.pipelineTouchesProtected : false;
    return { stop: true };
  }

  if (hasDangerousEnvVar) {
    return {
      decision: toResult('deny', 'Blocked dangerous environment variable assignment in shell command.'),
    };
  }

  const envSplitDecision = await evaluateEnvSplitStrings(
    ctx,
    segment,
    segments,
    segIdx,
    segmentCwd,
    unwrapped.envSplitStrings,
    pipeState.segmentReceivesPipedStdin,
  );
  if (envSplitDecision) {
    return { decision: envSplitDecision };
  }

  const dangerousEnvDecision = evaluateDangerousEnvDeclaration(cmdTokens, dangerTokens);
  if (dangerousEnvDecision) {
    return { decision: dangerousEnvDecision };
  }

  applyOutrightDenyForPendingWrite(state, rawTokenValues);

  if (dangerTokens.length === 0) {
    state.pipelineTouchesProtected = segment.pipesToNext ? state.pipelineTouchesProtected : false;
    return { stop: true };
  }

  return {
    analysis: {
      rawTokenValues,
      cmdTokens,
      dangerTokens,
      envSplitStrings: unwrapped.envSplitStrings,
      hasDangerousEnvVar,
      firstCompoundKeyword: pipeState.firstCompoundKeyword,
      segmentReceivesPipedStdin: pipeState.segmentReceivesPipedStdin,
      segmentCwd,
    },
  };
}

async function evaluateSegmentGuards(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
  analysis: SegmentAnalysis,
): Promise<HookPreToolResult | null> {
  const {
    rawTokenValues,
    dangerTokens,
    segmentCwd,
    segmentReceivesPipedStdin,
  } = analysis;
  const dangerBase = extractCommandBasename(dangerTokens[0] ?? '');

  if (dangerBase === 'jq' && !isReadOnlyFilterCommand(dangerTokens)) {
    return toResult(
      'deny',
      'Blocked jq invocation: only a direct inline jq program with read-only formatting flags is allowed; file, argument, stdout, and stdin input options plus external-input or environment/system-access program constructs are rejected.',
    );
  }

  const nodeGuardDecision = evaluateNodeFlagGuard(ctx, dangerBase, dangerTokens, segmentCwd);
  if (nodeGuardDecision) {
    return nodeGuardDecision;
  }

  const npmGuardDecision = await evaluateNpmCallGuard(ctx, dangerBase, dangerTokens, segmentCwd);
  if (npmGuardDecision) {
    return npmGuardDecision;
  }

  const shellOrEvalDecision = await evaluateShellOrEvalBaseGuard(
    ctx,
    segment,
    dangerBase,
    segmentReceivesPipedStdin,
    segmentCwd,
  );
  if (shellOrEvalDecision) {
    return shellOrEvalDecision;
  }

  const passthroughDecision = await evaluatePipedPassthroughGuard(
    ctx,
    dangerBase,
    dangerTokens,
    segmentReceivesPipedStdin,
    segmentCwd,
  );
  if (passthroughDecision) {
    return passthroughDecision;
  }

  const nestedShellDecision = await evaluateNestedShellGuard(
    ctx,
    state,
    dangerBase,
    dangerTokens,
    segmentCwd,
  );
  if (nestedShellDecision) {
    return nestedShellDecision;
  }

  const evalDecision = await evaluateEvalPayloadGuard(ctx, state, dangerBase, dangerTokens);
  if (evalDecision) {
    return evalDecision;
  }

  const deliveryDecision = await evaluateDeliveryInvocationGuards(ctx, dangerTokens, segmentCwd);
  if (deliveryDecision) {
    return deliveryDecision;
  }

  const gitDecision = await evaluateGitGuards(ctx, dangerBase, dangerTokens, segmentCwd);
  if (gitDecision) {
    return gitDecision;
  }

  if (dangerBase === 'xargs') {
    const xargsDecision = await evaluateXargsGuard(ctx, dangerTokens, segmentCwd);
    if (xargsDecision) {
      return xargsDecision;
    }
  }
  if (dangerBase === 'parallel') {
    const parallelDecision = await evaluateParallelGuard(ctx, dangerTokens, segmentCwd);
    if (parallelDecision) {
      return parallelDecision;
    }
  }
  if (dangerBase === 'rm') {
    const rmDecision = await evaluateRmGuard(ctx, dangerTokens, segmentCwd);
    if (rmDecision) {
      return rmDecision;
    }
  }
  if (dangerBase === 'find' && !isSafeFindInvocation(dangerTokens)) {
    const findDecision = await evaluateFindGuard(ctx, state, dangerTokens);
    if (findDecision) {
      return findDecision;
    }
  }

  await evaluatePendingRepoWritePolicy(
    ctx,
    state,
    dangerBase,
    dangerTokens,
    rawTokenValues,
    segmentCwd,
  );
  return null;
}

async function evaluateSegmentPolicy(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
  segments: readonly ParsedShellSegment[],
  segIdx: number,
  analysis: SegmentAnalysis,
): Promise<HookPreToolResult | null> {
  const {
    rawTokenValues,
    cmdTokens,
    dangerTokens,
    hasDangerousEnvVar,
    firstCompoundKeyword,
    segmentCwd,
  } = analysis;
  const dangerBase = extractCommandBasename(dangerTokens[0] ?? '');

  const pipedFeedDecision = await evaluatePipedShellFeed(
    ctx,
    segments,
    segIdx,
    segment,
    dangerBase,
    dangerTokens,
    segmentCwd,
  );
  if (pipedFeedDecision) {
    return pipedFeedDecision;
  }

  const referenceAnalysis = await collectProtectedReference(
    ctx,
    state,
    segment,
    dangerBase,
    dangerTokens,
    segmentCwd,
  );

  const pipelineTaintDecision = await evaluatePipelineTaint(
    ctx,
    state,
    segment,
    cmdTokens,
    segmentCwd,
    hasDangerousEnvVar,
  );
  if (pipelineTaintDecision) {
    return pipelineTaintDecision;
  }

  const auditResult = await evaluateProtectedPathAudit(
    ctx,
    segment,
    cmdTokens,
    referenceAnalysis.referencedProtected,
    segmentCwd,
    hasDangerousEnvVar,
  );
  if (auditResult.decision) {
    return auditResult.decision;
  }

  const ancestorDecision = await evaluateMutatorAncestorGuard(
    ctx,
    segment,
    dangerBase,
    cmdTokens,
    dangerTokens,
    referenceAnalysis.segmentCandidates,
    auditResult.auditedSafe,
    segmentCwd,
    hasDangerousEnvVar,
  );
  if (ancestorDecision) {
    return ancestorDecision;
  }

  await updateDirectoryTracking(ctx, state, dangerBase, dangerTokens);

  finishSegmentPipelineState(
    state,
    segment,
    referenceAnalysis.segmentTouchesProtected,
    firstCompoundKeyword,
    rawTokenValues,
  );

  return null;
}

async function evaluateShellSegment(
  ctx: ShellEvalContext,
  state: ShellEvalState,
  segment: ParsedShellSegment,
  segments: readonly ParsedShellSegment[],
  segIdx: number,
  inheritedStdinPiped: boolean,
): Promise<HookPreToolResult | null> {
  const prepared = await prepareSegment(
    ctx,
    state,
    segment,
    segments,
    segIdx,
    inheritedStdinPiped,
  );
  if ('decision' in prepared) {
    return prepared.decision;
  }
  if ('stop' in prepared) {
    return null;
  }
  const guardDecision = await evaluateSegmentGuards(ctx, state, segment, prepared.analysis);
  if (guardDecision) {
    return guardDecision;
  }
  return evaluateSegmentPolicy(ctx, state, segment, segments, segIdx, prepared.analysis);
}

export async function evaluateShellCommand(
  realCwd: string,
  realRepoRoot: string,
  command: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
  depth = 0,
  evalOptions?: { stdinPiped?: boolean },
): Promise<HookPreToolResult | null> {
  if (depth > 3) {
    return toResult('deny', 'Blocked overly nested shell command wrapper.');
  }

  const forbiddenEnv = findForbiddenEnvRef(command);
  if (forbiddenEnv) {
    return toResult(
      'deny',
      `Blocked shell access to secret environment file "${sanitizeEnvPath(forbiddenEnv)}" (.env.example is allowed).`,
    );
  }

  const segments = parseShellCommand(command);
  const inheritedStdinPiped = evalOptions?.stdinPiped === true;
  const ctx: ShellEvalContext = {
    realCwd,
    realRepoRoot,
    protectedPaths,
    protectedAncestors,
    depth,
  };
  const state: ShellEvalState = {
    anyProtectedReference: false,
    pendingRepoWriteDeny: null,
    effectiveCwd: realCwd,
    previousCwd: realCwd,
    dirStack: [],
    pipelineTouchesProtected: false,
    pipedIntoGroup: false,
    pipedCompoundDepth: 0,
  };

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const segment = segments[segIdx];
    if (!segment) {
      continue;
    }
    const decision = await evaluateShellSegment(
      ctx,
      state,
      segment,
      segments,
      segIdx,
      inheritedStdinPiped,
    );
    if (decision) {
      return decision;
    }
  }

  if (state.anyProtectedReference && state.pendingRepoWriteDeny !== null) {
    return toResult('deny', state.pendingRepoWriteDeny);
  }

  return null;
}
