import type { ParsedShellSegment } from '../shell-parser.js';
import {
  ALLOWED_NODE_GATE_SCRIPTS,
  INLINE_COMMAND_INTERPRETERS,
  MUTATOR_VALUE_FLAGS,
  NESTED_POSIX_SHELLS,
  NESTED_PWSH_SHELLS,
  READ_ONLY_FILTER_BASES,
  REPO_MUTATING_COMMANDS,
  WRITE_STAGE_PIPE_BASES,
} from './constants.js';
import { isCopilotDeliverDistBinToken } from './delivery-policy.js';
import { analyzeReadOnlyNodeInvocation } from './node-readonly.js';
import {
  isPathInsideRepo,
  isStrictRepoScript,
  matchesProtectedOrAncestor,
  targetsRepositoryPath,
} from './paths.js';
import {
  hasInlineCommandFlag,
  isReadOnlyFilterCommand,
  isSafeFindInvocation,
} from './read-filters.js';
import {
  extractCommandBasename,
  hasEnvSplitString,
  stripShellPathPrefixes,
} from './shell-wrappers.js';

type PositionalTargetMode = 'all' | 'last' | 'first';

interface MutatorSpec {
  /** Flags whose value is a write target. */
  targetValueFlags: ReadonlySet<string>;
  /** Flags whose value is consumed but is not a path. */
  ignoredValueFlags: ReadonlySet<string>;
  /** Which positional operands are write targets. */
  positionalMode: PositionalTargetMode;
  /** The first positional is a script/expression, not a write target. */
  skipFirstPositional: boolean;
  /** The first positional is a mode/owner, not a write target. */
  skipModeLikeFirst: boolean;
}

const DEFAULT_MUTATOR_SPEC: MutatorSpec = {
  targetValueFlags: new Set([
    '-o',
    '--output',
    '--output-file',
    '--target-directory',
    '-T',
    '-t',
    '--directory',
    '-B',
    '--backup-dir',
    '--log-file',
    '-r',
    '--reject-file',
    '--prefix',
  ]),
  ignoredValueFlags: new Set([
    '--size',
    '--owner',
    '--group',
    '--reference',
    '--suffix',
    '--strip',
    '--field-separator',
    '--mode',
  ]),
  positionalMode: 'all',
  skipFirstPositional: false,
  skipModeLikeFirst: false,
};

function mutatorSpec(
  targetValueFlags: readonly string[],
  ignoredValueFlags: readonly string[],
  positionalMode: PositionalTargetMode,
  skipFirstPositional = false,
  skipModeLikeFirst = false,
): MutatorSpec {
  return {
    targetValueFlags: new Set(targetValueFlags),
    ignoredValueFlags: new Set(ignoredValueFlags),
    positionalMode,
    skipFirstPositional,
    skipModeLikeFirst,
  };
}

const MUTATOR_SPECS: ReadonlyMap<string, MutatorSpec> = new Map<string, MutatorSpec>([
  ['cp', mutatorSpec(['-t', '--target-directory', '-T'], [], 'last')],
  ['mv', mutatorSpec(['-t', '--target-directory', '-T'], [], 'all')],
  [
    'install',
    mutatorSpec(
      ['-D', '--directory', '-t', '--target-directory', '-T'],
      ['-m', '--mode', '-o', '--owner', '-g', '--group'],
      'last',
    ),
  ],
  ['ln', mutatorSpec(['-t', '--target-directory', '-T'], [], 'last')],
  [
    'tee',
    mutatorSpec([], [], 'all'),
  ],
  [
    'rm',
    mutatorSpec([], [], 'all'),
  ],
  ['chmod', mutatorSpec([], ['--reference'], 'all', false, true)],
  ['chown', mutatorSpec([], ['--reference', '--from'], 'all', false, true)],
  [
    'touch',
    mutatorSpec([], ['-d', '--date', '-t', '--time', '-r', '--reference'], 'all'),
  ],
  ['truncate', mutatorSpec([], ['-s', '--size', '-r', '--reference'], 'all')],
  [
    'patch',
    mutatorSpec(
      ['-o', '--output', '-r', '--reject-file', '--prefix', '-B', '--backup-dir', '--suffix'],
      ['-p', '--strip', '-i', '--input', '-d', '--directory', '-z'],
      'first',
    ),
  ],
  ['mkdir', mutatorSpec([], ['-m', '--mode'], 'all')],
  ['rmdir', mutatorSpec([], ['-m', '--mode'], 'all')],
  ['shred', mutatorSpec([], ['-n', '--iterations', '-z', '--zero'], 'all')],
  [
    'rsync',
    mutatorSpec(
      ['--backup-dir'],
      ['-e', '--rsh', '--exclude', '--include', '--filter', '--chmod', '--owner', '--group', '--suffix'],
      'all',
    ),
  ],
  ['sed', mutatorSpec([], [], 'all', true)],
  ['awk', mutatorSpec([], [], 'all', true)],
  ['gawk', mutatorSpec([], [], 'all', true)],
  ['mawk', mutatorSpec([], [], 'all', true)],
  ['python', mutatorSpec([], [], 'all', true)],
  ['python3', mutatorSpec([], [], 'all', true)],
]);

export const FILTER_LIKE_BASES: ReadonlySet<string> = new Set([
  ...READ_ONLY_FILTER_BASES,
  'jq',
  'xxd',
  'base64',
]);

export async function isWriteStageOutsideRepo(
  tokens: readonly string[],
  segmentCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<boolean> {
  const base = extractCommandBasename(tokens[0] ?? '');
  if (!WRITE_STAGE_PIPE_BASES.has(base)) {
    return false;
  }
  for (const rawTarget of collectMutatorWriteTargets(base, tokens)) {
    const cleaned = stripShellPathPrefixes(rawTarget, segmentCwd);
    if (cleaned.length === 0) {
      return false;
    }
    if (cleaned.includes('$') || cleaned.includes('`')) {
      // An unresolved variable or substitution cannot be proven to stay outside the repository.
      return false;
    }
    if (await targetsRepositoryPath(segmentCwd, realCwd, realRepoRoot, cleaned)) {
      return false;
    }
    const matched =
      (await matchesProtectedOrAncestor(
        segmentCwd,
        realRepoRoot,
        cleaned,
        protectedPaths,
        protectedAncestors,
      )) ??
      (await matchesProtectedOrAncestor(
        realCwd,
        realRepoRoot,
        cleaned,
        protectedPaths,
        protectedAncestors,
      ));
    if (matched) {
      return false;
    }
  }
  return true;
}

export async function isUnauditedInterpreterInvocation(
  base: string,
  tokens: readonly string[],
  cwd: string,
  realRepoRoot: string,
): Promise<boolean> {
  const isInterpreter =
    NESTED_POSIX_SHELLS.has(base) ||
    NESTED_PWSH_SHELLS.has(base) ||
    INLINE_COMMAND_INTERPRETERS.has(base) ||
    base === 'python' ||
    base === 'python3';
  if (!isInterpreter) {
    return false;
  }
  if ((base === 'python' || base === 'python3') && isReadOnlyFilterCommand(tokens)) {
    return false;
  }
  if (base === 'node' && analyzeReadOnlyNodeInvocation(tokens) !== null) {
    return false;
  }
  if (hasInlineCommandFlag(base, tokens)) {
    return true;
  }
  const args = tokens.slice(1);
  let script: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === '--') {
      continue;
    }
    if (arg.startsWith('-')) {
      if (MUTATOR_VALUE_FLAGS.has(arg)) {
        i += 1;
      }
      continue;
    }
    script = arg;
    break;
  }
  if (script === undefined) {
    return true;
  }
  if (base === 'node' && isCopilotDeliverDistBinToken(script)) {
    return false;
  }
  const allowed =
    base === 'node' ? ALLOWED_NODE_GATE_SCRIPTS : new Set(['scripts/verify.sh']);
  return !isStrictRepoScript(cwd, realRepoRoot, script, allowed);
}

export function requiresOutrightDeny(base: string, tokens: readonly string[]): boolean {
  if (
    base === 'rsync' &&
    tokens.some((tok) => tok === '-e' || tok === '--rsh' || tok.startsWith('--rsh='))
  ) {
    return true;
  }
  if (
    hasEnvSplitString(tokens) &&
    tokens.some((tok) => extractCommandBasename(tok) === 'env')
  ) {
    return true;
  }
  if (hasInlineCommandFlag(base, tokens)) {
    if (base === 'node' && analyzeReadOnlyNodeInvocation(tokens) !== null) {
      return false;
    }
    return true;
  }
  if (base === 'xargs' || base === 'parallel' || base === 'eval' || base === 'source' || base === '.') {
    return true;
  }
  if (base === 'find') {
    return !isSafeFindInvocation(tokens);
  }
  return false;
}

export function collectMutatorWriteTargets(base: string, tokens: readonly string[]): string[] {
  const spec = MUTATOR_SPECS.get(base) ?? DEFAULT_MUTATOR_SPEC;
  const args = tokens.slice(1);
  if (base === 'dd') {
    return args.filter((arg) => arg.startsWith('of=')).map((arg) => arg.slice(3));
  }
  const targets: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
      if (spec.ignoredValueFlags.has(flag)) {
        if (eqIdx === -1) {
          i += 1;
        }
        continue;
      }
      if (spec.targetValueFlags.has(flag)) {
        if (eqIdx !== -1) {
          targets.push(arg.slice(eqIdx + 1));
        } else {
          const next = args[i + 1];
          if (next !== undefined) {
            targets.push(next);
            i += 1;
          }
        }
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      const head = '-' + cluster.charAt(0);
      if (spec.ignoredValueFlags.has(head)) {
        if (cluster.length === 1) {
          i += 1;
        }
        continue;
      }
      if (spec.targetValueFlags.has(head)) {
        const attached = cluster.slice(1);
        if (attached.length > 0) {
          targets.push(attached);
        } else {
          const next = args[i + 1];
          if (next !== undefined) {
            targets.push(next);
            i += 1;
          }
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  let operands = positionals;
  if (spec.skipFirstPositional && operands.length > 0) {
    operands = operands.slice(1);
  }
  if (spec.skipModeLikeFirst && operands.length > 0) {
    const first = operands[0] ?? '';
    if (
      /^(?:[0-7]{1,4}|[ugoa]*[+-=][rwxXstugo]*|[-+][rwxXstugo]*|[A-Za-z0-9_.]+(?::[A-Za-z0-9_.]+)?)$/.test(first)
    ) {
      operands = operands.slice(1);
    }
  }
  // `install -d` / `install -D` prepare every operand (directory creation and mode changes), so
  // all of them are write targets rather than just the last one.
  if (base === 'install' && args.some((arg) => arg === '-d' || arg === '-D' || arg === '--directory')) {
    return [...targets, ...operands];
  }
  if (spec.positionalMode === 'last') {
    const last = operands[operands.length - 1];
    if (last !== undefined) {
      targets.push(last);
    }
    return targets;
  }
  if (spec.positionalMode === 'first') {
    const first = operands[0];
    if (first !== undefined) {
      targets.push(first);
    }
    return targets;
  }
  return [...targets, ...operands];
}

export function isRepoMutatingInvocation(base: string, tokens: readonly string[]): boolean {
  if (REPO_MUTATING_COMMANDS.has(base)) {
    return true;
  }
  if (base === 'sed' || base === 'awk' || base === 'gawk' || base === 'mawk') {
    return !isReadOnlyFilterCommand(tokens);
  }
  if (base === 'python' || base === 'python3') {
    return !isReadOnlyFilterCommand(tokens);
  }
  if (base === 'xxd' || base === 'base64') {
    return !isReadOnlyFilterCommand(tokens);
  }
  if (hasInlineCommandFlag(base, tokens)) {
    if (base === 'node' && analyzeReadOnlyNodeInvocation(tokens) !== null) {
      return false;
    }
    return true;
  }
  return false;
}

export function collectMutatorDirectoryContext(base: string, tokens: readonly string[]): string | null {
  if (base !== 'patch') {
    return null;
  }
  const args = tokens.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '-d' || arg === '--directory') {
      return args[i + 1] ?? null;
    }
    if (arg.startsWith('--directory=')) {
      return arg.slice('--directory='.length);
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2 && arg.charAt(1) === 'd') {
      return arg.slice(2);
    }
  }
  return null;
}

export async function findRepoWriteRedirectTarget(
  segment: ParsedShellSegment,
  segmentCwd: string,
  realRepoRoot: string,
): Promise<string | null> {
  for (const redirect of segment.redirects) {
    if (!redirect.isFileMutating || !redirect.rawTarget) {
      continue;
    }
    const target = stripShellPathPrefixes(redirect.rawTarget, segmentCwd);
    if (await isPathInsideRepo(segmentCwd, realRepoRoot, target)) {
      return target;
    }
  }
  return null;
}
