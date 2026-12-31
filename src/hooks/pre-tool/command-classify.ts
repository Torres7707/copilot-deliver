import path from 'node:path';
import {
  ALLOWED_NODE_GATE_SCRIPTS,
  PKG_MANAGERS,
  SAFE_GIT_READ_SUBCOMMANDS,
  SAFE_PKG_SCRIPTS,
  SIMPLE_READ_COMMANDS,
} from './constants.js';
import {
  extractCopilotDeliverInvocation,
  isSafeCopilotDeliverArgs,
} from './delivery-policy.js';
import {
  checkAllowedNewE2eGitAddPath,
  hasGitBranchMutatingFlags,
  parseGitAddArgs,
  parseGitCommitFlags,
  parseGitInvocation,
} from './git-policy.js';
import {
  decodeCandidatePath,
  isStrictRepoScript,
  matchesProtectedOrAncestor,
  resolveWithExistingParent,
} from './paths.js';
import {
  analyzeReadOnlyJqInvocation,
  isReadOnlyFilterCommand,
  isSafeFindInvocation,
} from './read-filters.js';
import { extractCommandBasename } from './shell-wrappers.js';

export function hasUnsafePkgRunnerFlag(args: readonly string[]): boolean {
  const skipValueFlags = new Set(['-g', '--grep', '-t', '--testNamePattern', '--project', '-c', '--config']);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg || arg === '--') {
      continue;
    }
    if (skipValueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (
      arg === '-u' ||
      arg === '--update' ||
      arg.startsWith('--update=') ||
      arg === '--update-snapshots' ||
      arg.startsWith('--update-snapshots=') ||
      arg === '--update-source-method' ||
      arg.startsWith('--update-source-method=') ||
      arg === '--fix' ||
      arg === '--fix-type' ||
      arg.startsWith('--fix-type=') ||
      arg === '-o' ||
      arg === '--output-file' ||
      arg.startsWith('--output-file=') ||
      arg === '--output' ||
      arg.startsWith('--output=')
    ) {
      return true;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1 && /^[a-zA-Z]+$/.test(arg.slice(1))) {
      if (arg.slice(1).includes('u')) {
        return true;
      }
    }
  }
  return false;
}

export async function hasFlagTargetingProtected(
  args: readonly string[],
  flagNames: ReadonlySet<string>,
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<boolean> {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg || arg === '--') {
      break;
    }
    let target: string | undefined;
    if (flagNames.has(arg)) {
      target = args[i + 1];
      i += 1;
    } else {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1 && flagNames.has(arg.slice(0, eqIdx))) {
        target = arg.slice(eqIdx + 1);
      }
    }
    if (target !== undefined) {
      const matched =
        (await matchesProtectedOrAncestor(effectiveCwd, realRepoRoot, target, protectedPaths, protectedAncestors)) ??
        (await matchesProtectedOrAncestor(realCwd, realRepoRoot, target, protectedPaths, protectedAncestors));
      if (matched) {
        return true;
      }
    }
  }
  return false;
}

export function extractExecRunnerCommand(tokens: readonly string[]): string[] | null {
  const first = tokens[0];
  if (!first) {
    return null;
  }
  const base = extractCommandBasename(first);
  if (base === 'playwright' || base === 'vitest' || base === 'tsc' || base === 'eslint') {
    return [...tokens];
  }
  if (base === 'pnpm' || base === 'npm' || base === 'yarn') {
    if (tokens[1]?.toLowerCase() === 'exec') {
      let idx = 2;
      if (tokens[idx] === '--') {
        idx += 1;
      }
      return tokens[idx] ? tokens.slice(idx) : null;
    }
    return null;
  }
  if (base === 'npx' || base === 'bunx') {
    let idx = 1;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (!tok) {
        break;
      }
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok === '--no-install' || tok === '--no' || tok === '-q' || tok === '--quiet') {
        idx += 1;
        continue;
      }
      if (tok.startsWith('-')) {
        return null;
      }
      break;
    }
    return tokens[idx] ? tokens.slice(idx) : null;
  }
  if ((base === 'bun' || base === 'npm') && tokens[1]?.toLowerCase() === 'x') {
    let idx = 2;
    if (tokens[idx] === '--') {
      idx += 1;
    }
    return tokens[idx] ? tokens.slice(idx) : null;
  }
  return null;
}

export async function isSafeReadOnlyToolRunner(
  tokens: readonly string[],
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<boolean> {
  const first = tokens[0];
  if (!first) {
    return false;
  }
  const base = extractCommandBasename(first);

  // Package manager scripts (`pnpm test`, `pnpm test:e2e ...`, `npm run lint`, etc.)
  if (PKG_MANAGERS.has(base)) {
    const arg1 = tokens[1]?.toLowerCase();
    if (arg1 === 'run') {
      const script = tokens[2]?.toLowerCase();
      if (script && SAFE_PKG_SCRIPTS.has(script)) {
        return !hasUnsafePkgRunnerFlag(tokens.slice(3));
      }
      return false;
    }
    if (arg1 && SAFE_PKG_SCRIPTS.has(arg1)) {
      return !hasUnsafePkgRunnerFlag(tokens.slice(2));
    }
  }

  const execTokens = extractExecRunnerCommand(tokens);
  if (!execTokens || !execTokens[0]) {
    return false;
  }
  const toolBase = extractCommandBasename(execTokens[0]);
  const args = execTokens.slice(1);

  if (toolBase === 'playwright') {
    if (args[0]?.toLowerCase() !== 'test') {
      return false;
    }
    const testArgs = args.slice(1);
    if (hasUnsafePkgRunnerFlag(testArgs)) {
      return false;
    }
    return !(await hasFlagTargetingProtected(
      testArgs,
      new Set(['--output', '-o']),
      effectiveCwd,
      realCwd,
      realRepoRoot,
      protectedPaths,
      protectedAncestors,
    ));
  }

  if (toolBase === 'vitest') {
    if (args[0]?.toLowerCase() === 'init') {
      return false;
    }
    if (hasUnsafePkgRunnerFlag(args)) {
      return false;
    }
    return !(await hasFlagTargetingProtected(
      args,
      new Set(['--outputFile', '--outputfile']),
      effectiveCwd,
      realCwd,
      realRepoRoot,
      protectedPaths,
      protectedAncestors,
    ));
  }

  if (toolBase === 'tsc') {
    let hasNoEmit = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (!arg) {
        continue;
      }
      if (arg === '--noEmit=false' || arg.toLowerCase() === '--noemit=false') {
        return false;
      }
      if (arg === '--noEmit' || arg.toLowerCase() === '--noemit') {
        if (args[i + 1]?.toLowerCase() === 'false') {
          return false;
        }
        hasNoEmit = true;
      }
    }
    if (!hasNoEmit) {
      return false;
    }
    return !(await hasFlagTargetingProtected(
      args,
      new Set(['--outFile', '--outDir', '--declarationDir', '--tsBuildInfoFile']),
      effectiveCwd,
      realCwd,
      realRepoRoot,
      protectedPaths,
      protectedAncestors,
    ));
  }

  if (toolBase === 'eslint') {
    for (const arg of args) {
      if (
        arg === '--fix' ||
        arg === '--fix-type' ||
        arg.startsWith('--fix-type=') ||
        arg === '--fix-dry-run' ||
        arg === '-o' ||
        arg === '--output-file' ||
        arg.startsWith('--output-file=')
      ) {
        return false;
      }
    }
    return !(await hasFlagTargetingProtected(
      args,
      new Set(['--cache-location']),
      effectiveCwd,
      realCwd,
      realRepoRoot,
      protectedPaths,
      protectedAncestors,
    ));
  }

  return false;
}

async function isProtectedSpecOperand(
  operand: string,
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
): Promise<boolean> {
  const decoded = decodeCandidatePath(operand);
  for (const cwd of [effectiveCwd, realCwd]) {
    const abs = path.isAbsolute(decoded) ? path.resolve(decoded) : path.resolve(cwd, decoded);
    const resolved = await resolveWithExistingParent(abs);
    const rel = path.relative(realRepoRoot, resolved).replaceAll('\\', '/');
    if (rel.startsWith('docs/specs/') && !rel.endsWith('/')) {
      return true;
    }
  }
  return false;
}

async function isSafeJqCommandForProtectedPath(
  tokens: readonly string[],
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<boolean> {
  const analysis = analyzeReadOnlyJqInvocation(tokens);
  if (!analysis) {
    return false;
  }
  for (const operand of analysis.operands) {
    const matched =
      (await matchesProtectedOrAncestor(
        effectiveCwd,
        realRepoRoot,
        operand,
        protectedPaths,
        protectedAncestors,
      )) ??
      (await matchesProtectedOrAncestor(
        realCwd,
        realRepoRoot,
        operand,
        protectedPaths,
        protectedAncestors,
      ));
    if (matched === null) {
      continue;
    }
    if (!(await isProtectedSpecOperand(operand, effectiveCwd, realCwd, realRepoRoot))) {
      return false;
    }
  }
  return true;
}

export async function isAuditedSafeCommandForProtectedPath(
  rawTokens: readonly string[],
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<boolean> {
  // Strip optional leading `command [--]` wrapper (preserving `command -v`/`-V`).
  let tokens = [...rawTokens];
  if (tokens[0] && extractCommandBasename(tokens[0]) === 'command') {
    const arg1 = tokens[1];
    if (arg1 === '-v' || arg1 === '-V') {
      return true;
    }
    let idx = 1;
    if (tokens[idx] === '-p') {
      idx += 1;
    }
    if (tokens[idx] === '--') {
      idx += 1;
    }
    tokens = tokens.slice(idx);
  }

  const first = tokens[0];
  if (!first) {
    return false;
  }
  const base = extractCommandBasename(first);

  // Family A: direct & wrapped copilot-deliver CLI
  const delivery = extractCopilotDeliverInvocation(tokens);
  if (delivery.isDelivery && delivery.allowListEligible) {
    return isSafeCopilotDeliverArgs(
      delivery.subcommand,
      delivery.args,
      effectiveCwd,
      realCwd,
      realRepoRoot,
      protectedPaths,
      protectedAncestors,
    );
  }

  // Family B: deterministic repo gate scripts
  const verifyScriptSet = new Set(['scripts/verify.sh']);
  if (isStrictRepoScript(effectiveCwd, realRepoRoot, first, verifyScriptSet)) {
    return true;
  }
  if (base === 'sh' || base === 'bash') {
    let idx = 1;
    let validFlags = true;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (!tok) {
        break;
      }
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok === '-e' || tok === '-x' || tok === '-u' || tok === '-eu' || tok === '-ex' || tok === '-ux' || tok === '-eux') {
        idx += 1;
        continue;
      }
      if (tok.startsWith('-')) {
        validFlags = false;
        break;
      }
      break;
    }
    const script = tokens[idx];
    if (validFlags && script && isStrictRepoScript(effectiveCwd, realRepoRoot, script, verifyScriptSet)) {
      return true;
    }
    return false;
  }
  if (base === 'node') {
    const script = tokens[1];
    if (
      script &&
      !script.startsWith('-') &&
      isStrictRepoScript(effectiveCwd, realRepoRoot, script, ALLOWED_NODE_GATE_SCRIPTS)
    ) {
      return true;
    }
    return false;
  }

  // Family C: read-only test / lint / typecheck / build runners
  if (
    await isSafeReadOnlyToolRunner(
      tokens,
      effectiveCwd,
      realCwd,
      realRepoRoot,
      protectedPaths,
      protectedAncestors,
    )
  ) {
    return true;
  }

  // Family D: read-only inspection commands & safe find
  if (SIMPLE_READ_COMMANDS.has(base)) {
    if (base === 'rg') {
      return !tokens.slice(1).some((arg) => arg === '--pre' || arg.startsWith('--pre='));
    }
    return true;
  }
  if (base === 'find') {
    return isSafeFindInvocation(tokens);
  }

  // Family D2: pure read-only filters and inspection commands (sed without -i, awk, python -c printing only, ...).
  if (base === 'jq') {
    return isSafeJqCommandForProtectedPath(
      tokens,
      effectiveCwd,
      realCwd,
      realRepoRoot,
      protectedPaths,
      protectedAncestors,
    );
  }
  if (isReadOnlyFilterCommand(tokens)) {
    return true;
  }

  // Family E: safe git commands
  if (base === 'git') {
    const parsed = parseGitInvocation(tokens);
    if (parsed.hasUnsafeGlobalConfig || !parsed.subcommand) {
      return false;
    }
    let gitCwd = effectiveCwd;
    for (const dir of parsed.cdArgs) {
      gitCwd = path.resolve(gitCwd, dir);
    }

    if (SAFE_GIT_READ_SUBCOMMANDS.has(parsed.subcommand)) {
      if (parsed.subcommand === 'diff' || parsed.subcommand === 'log' || parsed.subcommand === 'show') {
        if (
          parsed.args.some(
            (arg) => arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff',
          )
        ) {
          return false;
        }
      }
      if (parsed.subcommand === 'branch' && hasGitBranchMutatingFlags(parsed.args)) {
        return false;
      }
      return true;
    }

    if (parsed.subcommand === 'commit') {
      const commitFlags = parseGitCommitFlags(parsed.args);
      if (commitFlags.hasNoVerify || commitFlags.hasAll || commitFlags.hasPathspecFromFile) {
        return false;
      }
      for (const target of commitFlags.pathspecs) {
        const matched = await matchesProtectedOrAncestor(
          gitCwd,
          realRepoRoot,
          target,
          protectedPaths,
          protectedAncestors,
        );
        if (matched) {
          const check = await checkAllowedNewE2eGitAddPath({
            gitCwd,
            realRepoRoot,
            target,
            protectedPaths,
            dryRun: false,
          });
          if (!check.allowed) {
            return false;
          }
        }
      }
      return true;
    }

    if (parsed.subcommand === 'add') {
      const addArgs = parseGitAddArgs(parsed.args);
      if (addArgs.blockedFlag !== null || addArgs.pathspecs.length === 0) {
        return false;
      }
      for (const target of addArgs.pathspecs) {
        const matched = await matchesProtectedOrAncestor(
          gitCwd,
          realRepoRoot,
          target,
          protectedPaths,
          protectedAncestors,
        );
        if (matched) {
          const check = await checkAllowedNewE2eGitAddPath({
            gitCwd,
            realRepoRoot,
            target,
            protectedPaths,
            dryRun: addArgs.dryRun,
          });
          if (!check.allowed) {
            return false;
          }
        }
      }
      return true;
    }

    return false;
  }

  return false;
}
