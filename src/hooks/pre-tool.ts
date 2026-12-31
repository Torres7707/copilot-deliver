import { access, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isE2eDirectoryPattern,
  isTestFile,
  matchesPathPattern,
  normalizeRepoPath,
} from '../audit/protected-paths.js';
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_PROTECTED_PATHS,
  loadConfig,
} from '../core/config.js';
import { ExecGitClient } from '../core/git.js';
import { type ParsedShellSegment, parseShellCommand } from './shell-parser.js';
import { readOptionalStdin } from './stdin.js';

export type PreToolDecision = 'allow' | 'deny';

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
  decision: PreToolDecision;
  reason: string;
  stderr: string;
  output: VsCodePreToolOutput;
}

const ALWAYS_PROTECTED_PATHS: readonly string[] = [
  '.github/hooks/',
  '.github/workflows/',
  '.git/',
  'schemas/',
  'scripts/verify.sh',
  '.copilot-deliver.json',
  'docs/specs/',
];

const ALWAYS_PROTECTED_ANCESTORS: readonly string[] = [
  '.github',
  '.git',
  'scripts',
  'schemas',
  'docs',
  'tests',
];

const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'readfile',
  'view',
  'view_file',
  'get_file',
  'search',
  'grep',
  'grep_search',
  'find_files',
  'find_by_name',
  'list_dir',
  'list_directory',
  'list_files',
  'glob',
  'codebase_search',
  'semantic_search',
  'file_search',
  'text_search',
  'copilot_readfile',
  'copilot_read_file',
  'copilot_listdirectory',
  'copilot_findfiles',
  'copilot_findtextinfiles',
  'view_file_outline',
  'view_code_item',
  'list_code_usages',
  'get_errors',
  'get_changed_files',
  'read_notebook',
  'ask_user',
]);

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'shell',
  'bash',
  'sh',
  'zsh',
  'powershell',
  'terminal',
  'run_command',
  'run_in_terminal',
  'run_program',
  'execute',
  'exec',
  'command',
  'runshellcommand',
]);

const SIMPLE_READ_COMMANDS: ReadonlySet<string> = new Set([
  'cat',
  'head',
  'tail',
  'ls',
  'stat',
  'wc',
  'grep',
  'rg',
  'nl',
  'diff',
  'file',
  'echo',
  'printf',
  'test',
  '[',
  'pwd',
  'which',
  'cd',
]);

const SAFE_GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'diff',
  'status',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'check-ignore',
  'merge-base',
  'branch',
  'cat-file',
  'blame',
  'ls-tree',
  'rev-list',
  'show-ref',
  'describe',
  'diff-tree',
  'whatchanged',
  'shortlog',
  'name-rev',
]);

const GIT_MUTATING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'checkout',
  'checkout-index',
  'restore',
  'switch',
  'reset',
  'apply',
  'am',
  'cherry-pick',
  'rebase',
  'merge',
  'revert',
  'pull',
  'mv',
  'rm',
  'read-tree',
  'update-index',
  'update-ref',
  'worktree',
  'filter-branch',
  'sparse-checkout',
  'prune',
  'gc',
  'repack',
  'tag',
  'notes',
  'stash',
  'submodule',
  'write-tree',
  'commit-tree',
  'hash-object',
]);

const REPO_MUTATING_COMMANDS: ReadonlySet<string> = new Set([
  'cp',
  'mv',
  'tee',
  'rm',
  'chmod',
  'chown',
  'ln',
  'install',
  'dd',
  'touch',
  'truncate',
  'patch',
  'mkdir',
  'rmdir',
  'shred',
  'rsync',
]);

const READ_ONLY_FILTER_BASES: ReadonlySet<string> = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'nl',
  'wc',
  'grep',
  'rg',
  'sort',
  'uniq',
  'cut',
  'tr',
  'jq',
  'echo',
  'printf',
  'column',
  'od',
  'xxd',
  'diff',
  'comm',
  'file',
  'stat',
  'md5sum',
  'sha256sum',
  'base64',
  'tac',
  'rev',
  'fold',
  'expand',
  'unexpand',
  'paste',
  'fmt',
  'strings',
  'hexdump',
]);

const SED_SAFE_COMMAND_LETTERS: ReadonlySet<string> = new Set([
  'p',
  'P',
  'd',
  'D',
  'n',
  'N',
  'h',
  'H',
  'g',
  'G',
  'x',
  'q',
  'Q',
  '=',
  'l',
  'b',
  't',
  'T',
  ':',
  '#',
  'F',
  'z',
  'v',
]);

const SED_ADDRESS_REGEX =
  /^(?:\s*(?:\d+|\$|\/(?:\\.|[^\\/])*\/|\\(?:\\.|[^\\])*\\)(?:\s*[,+~]\s*(?:[+-]?\d+|\$|\/(?:\\.|[^\\/])*\/|\\(?:\\.|[^\\])*\\))?\s*!?\s*)+/;

const AWK_ALLOWED_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--field-separator',
  '--assign',
  '--posix',
  '--traditional',
  '--version',
  '--help',
  '--lint',
  '--characters-as-bytes',
]);

const AWK_ALLOWED_SHORT_FLAGS: ReadonlySet<string> = new Set(['F', 'v']);

const AWK_UNSAFE_PROGRAM_REGEX = /@|system|getline|close\s*\(|fflush|[|<>]/;

function isSafeSedScript(script: string): boolean {
  if (script.trim().length === 0) {
    return false;
  }
  const parts = script
    .split(/[;\n{}]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return false;
  }
  for (const part of parts) {
    if (part.startsWith('#')) {
      continue;
    }
    let rest = part;
    const addr = SED_ADDRESS_REGEX.exec(rest);
    if (addr) {
      rest = rest.slice(addr[0].length).trim();
    }
    if (rest.length === 0) {
      // Address-only fragment produced by splitting a `{ ... }` block opener.
      continue;
    }
    const cmd = rest.charAt(0);
    if (cmd === 's' || cmd === 'y') {
      const delim = rest.charAt(1);
      if (!delim || /[\s\\]/.test(delim)) {
        return false;
      }
      let i = 2;
      let sections = 0;
      while (i < rest.length && sections < 2) {
        const ch = rest.charAt(i);
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === delim) {
          sections += 1;
        }
        i += 1;
      }
      if (sections < 2) {
        return false;
      }
      const flags = rest.slice(i);
      if (!/^[A-Za-z0-9]*$/.test(flags) || /[wWeE]/.test(flags)) {
        return false;
      }
      continue;
    }
    if (!SED_SAFE_COMMAND_LETTERS.has(cmd)) {
      return false;
    }
  }
  return true;
}

function isReadOnlyGitSubcommandForm(subcommand: string, args: readonly string[]): boolean {
  if (subcommand === 'tag') {
    if (args.some((arg) => GIT_TAG_MUTATING_FLAGS.has(arg) || /^-[dsfmFu]/.test(arg))) {
      return false;
    }
    return args.length === 0 || args.includes('-l') || args.includes('--list');
  }
  if (subcommand === 'worktree') {
    return args[0] === 'list' && args.slice(1).every((arg) => arg.startsWith('-'));
  }
  if (subcommand === 'prune') {
    const hasDryRun = args.includes('--dry-run') || args.includes('-n');
    const onlySafe = args.every(
      (arg) => arg.startsWith('-') || (!arg.includes('/') && !arg.includes('.')),
    );
    return hasDryRun && onlySafe;
  }
  if (subcommand === 'stash') {
    return (
      (args[0] === 'list' || args[0] === 'show') &&
      args.slice(1).every((arg) => arg.startsWith('-'))
    );
  }
  return false;
}

const SAFE_DELIVERY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run',
  'watch',
  'verify',
  'audit',
  'evidence',
  'checkpoint',
  'doctor',
  'hook-stop',
  'hook-pre-tool',
  '--version',
  '-v',
  '--help',
  '-h',
]);

const ALLOWED_NODE_GATE_SCRIPTS: ReadonlySet<string> = new Set([
  'scripts/audit-gate.mjs',
  'scripts/verify-evidence.mjs',
  'scripts/ensure-copilot-deliver.mjs',
]);

const SAFE_PKG_SCRIPTS: ReadonlySet<string> = new Set([
  'test',
  'test:e2e',
  'test:unit',
  'verify',
  'typecheck',
  'lint',
  'build',
]);

const PKG_MANAGERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'bun']);

const SHELL_MUTATORS_OR_INTERPRETERS: ReadonlySet<string> = new Set([
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'eval',
  'xargs',
  'source',
  'dd',
  'ln',
  'install',
  'sed',
  'awk',
  'tee',
  'cp',
  'mv',
  'rm',
  'chmod',
  'chown',
  'touch',
  'truncate',
  'patch',
]);

const DANGEROUS_ENV_VAR_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'LESSOPEN',
  'LESSCLOSE',
  'LESS',
  'LESSEDIT',
  'LESSKEY',
  'AWKLIBPATH',
  'AWKPATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'IFS',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_SEQUENCE_EDITOR',
  'GIT_EDITOR',
  'EDITOR',
  'VISUAL',
  'GIT_PAGER',
  'PAGER',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_ASKPASS',
  'PERL5OPT',
  'PERL5LIB',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'RUBYLIB',
  'NPM_CONFIG_SCRIPT_SHELL',
]);

const SAFE_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'core.quotepath',
  'color.ui',
  'user.name',
  'user.email',
  'commit.gpgsign',
  'diff.colormoved',
]);

const NESTED_POSIX_SHELLS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
]);

const NESTED_PWSH_SHELLS: ReadonlySet<string> = new Set(['pwsh', 'powershell']);
const SHELL_OR_EVAL_BASES: ReadonlySet<string> = new Set([
  ...NESTED_POSIX_SHELLS,
  ...NESTED_PWSH_SHELLS,
  'eval',
  'source',
  '.',
  'busybox',
  'toybox',
]);
const PIPED_PASSTHROUGH_WRAPPERS: ReadonlySet<string> = new Set([
  'ssh',
  'docker',
  'podman',
  'kubectl',
  'script',
]);
const COMPOUND_START_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'while',
  'until',
  'for',
  'case',
  'select',
]);
const COMPOUND_END_KEYWORDS: ReadonlySet<string> = new Set(['fi', 'done', 'esac']);
const SHELL_CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
]);
const DANGEROUS_INDIRECT_TARGETS: ReadonlySet<string> = new Set([
  'git',
  'rm',
  'eval',
  'find',
  'env',
  'sudo',
  'doas',
  'xargs',
  'parallel',
  'busybox',
  'toybox',
  ...NESTED_POSIX_SHELLS,
  ...NESTED_PWSH_SHELLS,
  ...SHELL_MUTATORS_OR_INTERPRETERS,
  ...PIPED_PASSTHROUGH_WRAPPERS,
]);
const SHELL_META_OR_SPACE_REGEX = /[\s;&|<>`$()]/;
const VERSIONED_DELIVERY_BASENAME_REGEX = /^copilot-deliver(?:@[^/]+)?$/i;

const FIND_DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const GIT_COMMIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-m',
  '-F',
  '-C',
  '-c',
  '-t',
  '-u',
  '-S',
  '--message',
  '--file',
  '--reuse-message',
  '--reedit-message',
  '--template',
  '--untracked-files',
  '--gpg-sign',
  '--author',
  '--date',
  '--cleanup',
  '--fixup',
  '--squash',
  '--trailer',
  '--pathspec-from-file',
]);

const GIT_BRANCH_MUTATING_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--force',
  '--delete',
  '--move',
  '--copy',
  '--edit-description',
  '--set-upstream-to',
  '--unset-upstream',
]);

const ENV_ASSIGNMENT_REGEX = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/;
const ENV_DECL_NAME_REGEX = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=.*)?$/;
const ENV_DECLARATION_COMMANDS: ReadonlySet<string> = new Set([
  'export',
  'declare',
  'typeset',
  'local',
  'readonly',
]);
const GLOB_OR_MAGIC_PATH_REGEX = /[*?[\]]/;

const SINGLE_PATH_KEYS: readonly string[] = [
  'path',
  'filePath',
  'file_path',
  'target_file',
  'TargetFile',
  'target',
  'uri',
  'file',
  'newPath',
  'oldPath',
  'destination',
  'dest',
  'source',
  'src',
];

const ARRAY_PATH_KEYS: readonly string[] = ['files', 'paths', 'targets', 'uris', 'edits'];

const SEARCH_FIELD_KEYS: readonly string[] = [
  'query',
  'pattern',
  'include',
  'includes',
  'glob',
  'glob_pattern',
  'filter',
  'regex',
  'searchTerm',
];

const ENV_BASENAME_REGEX = /^\.env(?:\..+)?$/i;
const ENV_REF_REGEX =
  /(?:^|[\s"'`=:(/\\*{,])(\.env(?:\.(?:\*|[A-Za-z0-9._-]+))?)(?=$|[\s"'`):;,&|<>*},/])/gi;

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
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

const ANSI_CSI_REGEX = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

export function formatPreToolDenyStderr(reason: string): string {
  const withoutAnsi = reason.replace(ANSI_CSI_REGEX, '');
  let cleaned = '';
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : withoutAnsi.charAt(i);
  }
  return cleaned.replace(/ +/g, ' ').trim();
}

function toResult(decision: PreToolDecision, reason: string): HookPreToolResult {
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

async function resolveWithExistingParent(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    const parent = path.dirname(targetPath);
    if (parent === targetPath) {
      return targetPath;
    }
    const resolvedParent = await resolveWithExistingParent(parent);
    return path.join(resolvedParent, path.basename(targetPath));
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function entryExistsOnDisk(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveRepoRoot(realCwd: string): Promise<string> {
  const git = new ExecGitClient();
  try {
    if (await git.isGitRepo(realCwd)) {
      const top = await git.getRepoRoot(realCwd);
      return await realpath(top).catch(() => path.resolve(top));
    }
  } catch {
    // Fallback to ancestor marker search below.
  }

  let current = realCwd;
  while (true) {
    if (
      (await pathExists(path.join(current, '.git'))) ||
      (await pathExists(path.join(current, DEFAULT_CONFIG_FILENAME)))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return realCwd;
    }
    current = parent;
  }
}

async function loadProtectedPaths(repoRoot: string, cwd: string): Promise<string[]> {
  const merged = new Set<string>(ALWAYS_PROTECTED_PATHS);
  let loadedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS;

  for (const base of [repoRoot, cwd]) {
    const configPath = path.join(base, DEFAULT_CONFIG_FILENAME);
    try {
      await access(configPath);
      const config = await loadConfig(base);
      loadedPaths = config.protectedPaths;
      break;
    } catch (err) {
      if (!isEnoent(err)) {
        loadedPaths = DEFAULT_PROTECTED_PATHS;
        break;
      }
    }
  }

  for (const entry of loadedPaths) {
    merged.add(entry);
  }
  return [...merged];
}

function buildProtectedAncestors(protectedPaths: readonly string[]): Set<string> {
  const ancestors = new Set<string>(ALWAYS_PROTECTED_ANCESTORS);
  for (const rawPattern of protectedPaths) {
    const normalized = normalizeRepoPath(rawPattern);
    if (normalized.length === 0) {
      continue;
    }
    const segments = normalized.split('/').filter((segment) => segment.length > 0);
    for (let i = 1; i < segments.length; i += 1) {
      const prefix = segments.slice(0, i).join('/');
      if (prefix.length > 0 && !prefix.includes('*') && !prefix.includes('?')) {
        ancestors.add(prefix);
      }
    }
    if (rawPattern.trim().endsWith('/') && !normalized.includes('*') && !normalized.includes('?')) {
      ancestors.add(normalized);
    }
  }
  return ancestors;
}

function decodeCandidatePath(raw: string): string {
  let value = raw.trim().replace(/^['"]|['"]$/g, '');
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(new URL(value));
    } catch {
      const stripped = value.replace(/^file:\/\//i, '');
      try {
        value = decodeURIComponent(stripped);
      } catch {
        value = stripped;
      }
    }
  }
  return value.trim();
}

async function toRepoRelativeCandidates(
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
): Promise<string[]> {
  const decoded = decodeCandidatePath(rawPath);
  if (decoded.length === 0) {
    return [];
  }

  const normalizedRaw = normalizeRepoPath(decoded);
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(realCwd, decoded);
  const resolved = await resolveWithExistingParent(abs);
  const rel = path.relative(realRepoRoot, resolved).replaceAll('\\', '/');
  const normalizedRel = normalizeRepoPath(rel);

  const candidates = new Set<string>();
  if (normalizedRel.length > 0) {
    candidates.add(normalizedRel);
  }
  if (normalizedRel.startsWith('../')) {
    const stripped = normalizedRel.replace(/^(?:\.\.\/)+/, '');
    if (stripped.length > 0) {
      candidates.add(stripped);
    }
  }
  if (normalizedRaw.length > 0 && !path.isAbsolute(decoded)) {
    candidates.add(normalizedRaw);
    if (normalizedRaw.startsWith('../')) {
      const stripped = normalizedRaw.replace(/^(?:\.\.\/)+/, '');
      if (stripped.length > 0) {
        candidates.add(stripped);
      }
    }
  }
  return [...candidates];
}

export function isForbiddenEnvPath(rawPath: string): boolean {
  const decoded = decodeCandidatePath(rawPath).replaceAll('\\', '/');
  if (decoded.length === 0) {
    return false;
  }
  const segments = decoded.split('/').filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (ENV_BASENAME_REGEX.test(segment) && segment.toLowerCase() !== '.env.example') {
      return true;
    }
  }
  return false;
}

function findForbiddenEnvRef(text: string): string | null {
  ENV_REF_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENV_REF_REGEX.exec(text)) !== null) {
    const token = match[1];
    if (token && token.toLowerCase() !== '.env.example') {
      return token;
    }
  }
  return null;
}

async function matchesAnyProtectedPath(
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
  protectedPaths: readonly string[],
): Promise<string | null> {
  const candidates = await toRepoRelativeCandidates(realCwd, realRepoRoot, rawPath);
  for (const candidate of candidates) {
    for (const pattern of protectedPaths) {
      if (matchesPathPattern(candidate, pattern)) {
        return pattern;
      }
    }
  }
  return null;
}

async function matchesProtectedOrAncestor(
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<string | null> {
  const direct = await matchesAnyProtectedPath(realCwd, realRepoRoot, rawPath, protectedPaths);
  if (direct) {
    return direct;
  }
  const candidates = await toRepoRelativeCandidates(realCwd, realRepoRoot, rawPath);
  for (const candidate of candidates) {
    const clean = candidate.replace(/\/+$/, '');
    if (protectedAncestors.has(clean)) {
      return `${clean}/`;
    }
  }
  return null;
}

function stripShellPathPrefixes(token: string, realCwd: string): string {
  let value = token.trim().replace(/^['"]|['"]$/g, '');
  const eqMatch = /^(?:if|of|src|dest|target|path|file)=(.+)$/i.exec(value);
  if (eqMatch && eqMatch[1]) {
    value = eqMatch[1].trim().replace(/^['"]|['"]$/g, '');
  }
  value = value
    .replace(/^\$\(pwd\)\//i, `${realCwd}/`)
    .replace(/^`pwd`\//i, `${realCwd}/`)
    .replace(/^\$\{PWD\}\//, `${realCwd}/`)
    .replace(/^\$PWD\//, `${realCwd}/`)
    .replace(/^\$\(pwd\)$/i, realCwd)
    .replace(/^`pwd`$/i, realCwd)
    .replace(/^\$\{PWD\}$/, realCwd)
    .replace(/^\$PWD$/, realCwd);
  return value;
}

function extractCommandBasename(token: string): string {
  const stripped = token.replace(/^['"]|['"]$/g, '').replaceAll('\\', '/');
  return path.posix.basename(stripped).toLowerCase();
}

function stripPipelinePrefixKeywords(tokens: readonly string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) {
      break;
    }
    if (tok === '!') {
      idx += 1;
      continue;
    }
    if (extractCommandBasename(tok) === 'time') {
      idx += 1;
      while (idx < tokens.length && (tokens[idx] === '-p' || tokens[idx] === '--')) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === '--') {
          break;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function splitLeadingEnvAssignments(tokens: readonly string[]): {
  rest: string[];
  hasDangerousEnvVar: boolean;
} {
  let idx = 0;
  let hasDangerousEnvVar = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) {
      break;
    }
    const match = ENV_ASSIGNMENT_REGEX.exec(tok);
    if (!match || !match[1]) {
      break;
    }
    if (DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
      hasDangerousEnvVar = true;
    }
    idx += 1;
  }
  return { rest: tokens.slice(idx), hasDangerousEnvVar };
}

function unwrapDangerWrappers(tokens: readonly string[]): {
  tokens: string[];
  hasDangerousEnvVar: boolean;
  envSplitStrings: string[];
  chdirArgs: string[];
} {
  let current = [...tokens];
  let hasDangerousEnvVar = false;
  const envSplitStrings: string[] = [];
  const chdirArgs: string[] = [];

  for (let i = 0; i < 8; i += 1) {
    const envSplit = splitLeadingEnvAssignments(current);
    if (envSplit.hasDangerousEnvVar) {
      hasDangerousEnvVar = true;
    }
    current = envSplit.rest;
    const first = current[0];
    if (!first) {
      break;
    }
    if (first === '!' || SHELL_CONTROL_KEYWORDS.has(first)) {
      current = current.slice(1);
      continue;
    }
    const base = extractCommandBasename(first);
    if (base === 'corepack') {
      current = current.slice(1);
      continue;
    }
    if (base === 'busybox' || base === 'toybox') {
      let idx = 1;
      if (current[idx] === '--') {
        idx += 1;
      }
      if (idx < current.length) {
        current = current.slice(idx);
        continue;
      }
      break;
    }
    if (base === 'env') {
      let idx = 1;
      const splitParts: string[] = [];
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '--unset') {
          idx += 2;
          continue;
        }
        if (tok.startsWith('--unset=')) {
          idx += 1;
          continue;
        }
        if (tok === '--chdir') {
          const dir = current[idx + 1];
          if (dir !== undefined) {
            chdirArgs.push(dir);
          }
          idx += 2;
          continue;
        }
        if (tok.startsWith('--chdir=')) {
          chdirArgs.push(tok.slice('--chdir='.length));
          idx += 1;
          continue;
        }
        if (tok === '--split-string') {
          splitParts.push(current[idx + 1] ?? '');
          idx += 2;
          continue;
        }
        if (tok.startsWith('--split-string=')) {
          splitParts.push(tok.slice('--split-string='.length));
          idx += 1;
          continue;
        }
        if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 1) {
          const cluster = tok.slice(1);
          if (!/^[i0v]*(?:[uCS].*)?$/.test(cluster)) {
            break;
          }
          let consumedNext = false;
          for (let j = 0; j < cluster.length; j += 1) {
            const flag = cluster.charAt(j);
            if (flag === 'u') {
              if (j === cluster.length - 1) {
                consumedNext = true;
              }
              break;
            }
            if (flag === 'C') {
              const attached = cluster.slice(j + 1);
              if (attached.length > 0) {
                chdirArgs.push(attached);
              } else {
                const dir = current[idx + 1];
                if (dir !== undefined) {
                  chdirArgs.push(dir);
                }
                consumedNext = true;
              }
              break;
            }
            if (flag === 'S') {
              const attached = cluster.slice(j + 1);
              const payload = attached.length > 0 ? attached : (current[idx + 1] ?? '');
              if (attached.length === 0) {
                consumedNext = true;
              }
              splitParts.push(payload);
              break;
            }
          }
          idx += consumedNext ? 2 : 1;
          continue;
        }
        if (tok.startsWith('-')) {
          if (
            tok === '--ignore-environment' ||
            tok === '--null' ||
            tok === '--debug' ||
            tok === '--help' ||
            tok === '--version'
          ) {
            idx += 1;
            continue;
          }
          break;
        }
        const assign = ENV_ASSIGNMENT_REGEX.exec(tok);
        if (assign && assign[1]) {
          if (DANGEROUS_ENV_VAR_NAMES.has(assign[1].toUpperCase())) {
            hasDangerousEnvVar = true;
          }
          idx += 1;
          continue;
        }
        break;
      }
      if (splitParts.length > 0) {
        if (splitParts.length > 1 || !splitParts[0]) {
          envSplitStrings.push('');
        } else {
          const remaining = current.slice(idx);
          envSplitStrings.push(
            remaining.length > 0
              ? `${splitParts[0]} ${formatArgvCommand(remaining)}`
              : splitParts[0],
          );
        }
        current = [];
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'command') {
      let idx = 1;
      let isLookupOnly = false;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-v' || tok === '-V') {
          isLookupOnly = true;
          break;
        }
        if (tok === '-p') {
          idx += 1;
          continue;
        }
        if (tok.startsWith('-') && !tok.startsWith('--') && /[vV]/.test(tok)) {
          isLookupOnly = true;
          break;
        }
        break;
      }
      if (isLookupOnly) {
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'builtin' || base === 'exec' || base === 'nohup' || base === 'time') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok.startsWith('-')) {
          if (base === 'exec' && tok === '-a') {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'sudo' || base === 'doas') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-u' || tok === '-g' || tok === '-C' || tok === '-p') {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'nice') {
      let idx = 1;
      if (current[idx] === '-n' && idx + 1 < current.length) {
        idx += 2;
      } else if (current[idx]?.startsWith('-n')) {
        idx += 1;
      }
      current = current.slice(idx);
      continue;
    }
    if (base === 'timeout') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx];
        if (!tok) {
          break;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-k' || tok === '--kill-after' || tok === '-s' || tok === '--signal') {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      // Skip duration positional argument.
      if (idx < current.length) {
        idx += 1;
      }
      current = current.slice(idx);
      continue;
    }
    break;
  }

  return { tokens: current, hasDangerousEnvVar, envSplitStrings, chdirArgs };
}

function findDangerousEnvDeclaration(tokens: readonly string[]): string | null {
  const first = tokens[0];
  if (!first) {
    return null;
  }
  const base = extractCommandBasename(first);
  if (ENV_DECLARATION_COMMANDS.has(base)) {
    let afterDoubleDash = false;
    for (const arg of tokens.slice(1)) {
      if (afterDoubleDash) {
        const match = ENV_DECL_NAME_REGEX.exec(arg);
        if (match && match[1] && DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
          return match[1];
        }
        continue;
      }
      if (arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (arg.startsWith('-') || arg.startsWith('+')) {
        continue;
      }
      const match = ENV_DECL_NAME_REGEX.exec(arg);
      if (match && match[1] && DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
        return match[1];
      }
    }
    return null;
  }
  if (base === 'set') {
    let isExport = false;
    for (const arg of tokens.slice(1)) {
      if (arg === '--') {
        continue;
      }
      if (arg === '--export' || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('x'))) {
        isExport = true;
        continue;
      }
      if (arg.startsWith('-')) {
        continue;
      }
      if (isExport) {
        const match = ENV_DECL_NAME_REGEX.exec(arg);
        if (match && match[1] && DANGEROUS_ENV_VAR_NAMES.has(match[1].toUpperCase())) {
          return match[1];
        }
      }
      break;
    }
  }
  return null;
}

function parseXargsTarget(tokens: readonly string[]): {
  targetTokens: string[];
  argFile: string | null;
} {
  const valueFlags = new Set([
    '-n',
    '-I',
    '-L',
    '-P',
    '-d',
    '-E',
    '-e',
    '-s',
    '-a',
    '-J',
    '-R',
    '-S',
    '-O',
    '--max-args',
    '--replace',
    '--max-replace-args',
    '--max-lines',
    '--max-procs',
    '--delimiter',
    '--eof',
    '--max-chars',
    '--arg-file',
  ]);
  const shortValueFlags = new Set(['n', 'I', 'L', 'P', 'd', 'E', 'e', 's', 'a', 'J', 'R', 'S', 'O']);
  let argFile: string | null = null;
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
    if (!tok.startsWith('-') || tok === '-') {
      break;
    }
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx !== -1) {
        const key = tok.slice(0, eqIdx);
        if (key === '--arg-file') {
          argFile = tok.slice(eqIdx + 1);
        }
        idx += 1;
        continue;
      }
      if (valueFlags.has(tok)) {
        if (tok === '--arg-file' && tokens[idx + 1] !== undefined) {
          argFile = tokens[idx + 1] ?? null;
        }
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    const cluster = tok.slice(1);
    let consumedNext = false;
    for (let j = 0; j < cluster.length; j += 1) {
      const ch = cluster.charAt(j);
      if (shortValueFlags.has(ch)) {
        const attached = cluster.slice(j + 1);
        if (ch === 'a') {
          argFile = attached.length > 0 ? attached : (tokens[idx + 1] ?? null);
        }
        if (attached.length === 0) {
          consumedNext = true;
        }
        break;
      }
    }
    idx += consumedNext ? 2 : 1;
  }

  return { targetTokens: tokens.slice(idx), argFile };
}

function isDangerousRmFlags(tokens: readonly string[]): { recursive: boolean; force: boolean } {
  let recursive = false;
  let force = false;
  for (const token of tokens.slice(1)) {
    if (token === '--') {
      break;
    }
    if (!token.startsWith('-')) {
      continue;
    }
    if (token === '--recursive') {
      recursive = true;
    } else if (token === '--force') {
      force = true;
    } else if (!token.startsWith('--')) {
      const flags = token.slice(1);
      if (flags.includes('r') || flags.includes('R')) {
        recursive = true;
      }
      if (flags.includes('f')) {
        force = true;
      }
    }
  }
  return { recursive, force };
}

function isDangerousRmTarget(target: string): boolean {
  const trimmed = target.trim().replace(/^['"]|['"]$/g, '');
  return (
    trimmed === '/' ||
    trimmed === '/*' ||
    trimmed === '~' ||
    trimmed === '~/' ||
    trimmed === '.' ||
    trimmed === './' ||
    trimmed === './*' ||
    trimmed === '..' ||
    trimmed === '../' ||
    trimmed === '*' ||
    trimmed === '$HOME' ||
    trimmed === '${HOME}'
  );
}

interface ParsedGitInvocation {
  subcommand: string | null;
  args: string[];
  cdArgs: string[];
  hasUnsafeGlobalConfig: boolean;
  unsafeConfigReason: string | null;
}

function parseGitInvocation(tokens: readonly string[]): ParsedGitInvocation {
  const cdArgs: string[] = [];
  let hasUnsafeGlobalConfig = false;
  let unsafeConfigReason: string | null = null;
  let idx = 1;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || !tok.startsWith('-')) {
      break;
    }
    if (tok === '--') {
      idx += 1;
      break;
    }
    if (tok === '-C') {
      const dir = tokens[idx + 1];
      if (dir !== undefined) {
        cdArgs.push(dir);
      } else {
        hasUnsafeGlobalConfig = true;
        unsafeConfigReason = 'missing argument for git -C';
      }
      idx += 2;
      continue;
    }
    if (tok === '-c') {
      const kv = tokens[idx + 1];
      if (kv === undefined) {
        hasUnsafeGlobalConfig = true;
        unsafeConfigReason = 'missing argument for git -c';
      } else {
        const eqIdx = kv.indexOf('=');
        const key = (eqIdx === -1 ? kv : kv.slice(0, eqIdx)).trim().toLowerCase();
        if (!SAFE_GIT_CONFIG_KEYS.has(key)) {
          hasUnsafeGlobalConfig = true;
          unsafeConfigReason = `unsafe git -c key "${key}"`;
        }
      }
      idx += 2;
      continue;
    }
    if (tok.startsWith('--config-env')) {
      hasUnsafeGlobalConfig = true;
      unsafeConfigReason = 'disallowed git --config-env';
      idx += tok.includes('=') ? 1 : 2;
      continue;
    }
    if (tok.startsWith('--exec-path')) {
      hasUnsafeGlobalConfig = true;
      unsafeConfigReason = 'disallowed git --exec-path';
      idx += tok.includes('=') ? 1 : 2;
      continue;
    }
    if (tok === '--git-dir' || tok === '--work-tree' || tok === '--namespace' || tok === '--super-prefix') {
      idx += 2;
      continue;
    }
    if (
      tok.startsWith('--git-dir=') ||
      tok.startsWith('--work-tree=') ||
      tok.startsWith('--namespace=') ||
      tok.startsWith('--super-prefix=') ||
      tok === '--no-pager' ||
      tok === '-P' ||
      tok === '--literal-pathspecs' ||
      tok === '--glob-pathspecs' ||
      tok === '--noglob-pathspecs' ||
      tok === '--icase-pathspecs' ||
      tok === '--no-replace-objects' ||
      tok === '--bare'
    ) {
      idx += 1;
      continue;
    }
    hasUnsafeGlobalConfig = true;
    unsafeConfigReason = `disallowed git global flag "${tok}"`;
    idx += 1;
  }

  const subcommand = tokens[idx]?.toLowerCase() ?? null;
  return {
    subcommand,
    args: tokens.slice(idx + 1),
    cdArgs,
    hasUnsafeGlobalConfig,
    unsafeConfigReason,
  };
}

function parseGitCommitFlags(args: readonly string[]): {
  hasNoVerify: boolean;
  hasPathspecFromFile: boolean;
  hasAll: boolean;
  pathspecs: string[];
} {
  let hasNoVerify = false;
  let hasPathspecFromFile = false;
  let hasAll = false;
  const pathspecs: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      pathspecs.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--no-verify') {
      hasNoVerify = true;
      continue;
    }
    if (arg === '--all') {
      hasAll = true;
      continue;
    }
    if (arg === '--pathspec-from-file' || arg.startsWith('--pathspec-from-file=')) {
      hasPathspecFromFile = true;
      if (arg === '--pathspec-from-file') {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx === -1 && GIT_COMMIT_VALUE_OPTIONS.has(arg)) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      for (let j = 0; j < cluster.length; j += 1) {
        const flag = `-${cluster.charAt(j)}`;
        if (flag === '-n') {
          hasNoVerify = true;
        } else if (flag === '-a') {
          hasAll = true;
        } else if (GIT_COMMIT_VALUE_OPTIONS.has(flag)) {
          if (j === cluster.length - 1) {
            i += 1;
          }
          break;
        }
      }
      continue;
    }
    pathspecs.push(arg);
  }

  return { hasNoVerify, hasPathspecFromFile, hasAll, pathspecs };
}

function isReadOnlyGitConfig(args: readonly string[]): boolean {
  const readFlags = new Set([
    '--get',
    '--get-all',
    '--get-regexp',
    '--get-urlmatch',
    '-l',
    '--list',
  ]);
  const writeFlags = new Set([
    '--add',
    '--replace-all',
    '--unset',
    '--unset-all',
    '--rename-section',
    '--remove-section',
    '-e',
    '--edit',
    '--fixed-value',
  ]);
  let sawList = false;
  let sawGet = false;
  let positionalCount = 0;
  let afterDoubleDash = false;

  for (const arg of args) {
    if (afterDoubleDash) {
      positionalCount += 1;
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (writeFlags.has(arg)) {
      return false;
    }
    if (arg === '-l' || arg === '--list') {
      sawList = true;
      continue;
    }
    if (readFlags.has(arg)) {
      sawGet = true;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    positionalCount += 1;
  }

  if (sawList) {
    return !sawGet && positionalCount === 0;
  }
  if (sawGet) {
    return positionalCount >= 1 && positionalCount <= 2;
  }
  return false;
}

function hasGitCleanDryRun(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') {
      break;
    }
    if (arg === '--dry-run') {
      return true;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      if (arg.slice(1).includes('n')) {
        return true;
      }
    }
  }
  return false;
}

function hasGitBranchMutatingFlags(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg || arg === '--') {
      break;
    }
    if (arg.startsWith('--')) {
      const baseFlag = arg.split('=')[0] ?? arg;
      if (GIT_BRANCH_MUTATING_LONG_FLAGS.has(baseFlag)) {
        return true;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const flags = arg.slice(1);
      if (/[fDdmMcCu]/.test(flags)) {
        return true;
      }
    }
  }
  return false;
}

function checkDangerousGitCommand(tokens: readonly string[]): string | null {
  let gitIndex = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token && extractCommandBasename(token) === 'git') {
      gitIndex = i;
      break;
    }
  }
  if (gitIndex === -1) {
    return null;
  }

  const parsed = parseGitInvocation(tokens.slice(gitIndex));
  if (parsed.hasUnsafeGlobalConfig) {
    return `Blocked git command with ${parsed.unsafeConfigReason ?? 'unsafe global options'}.`;
  }

  const { subcommand, args } = parsed;
  if (!subcommand) {
    return null;
  }
  if (subcommand.includes('$') || subcommand.includes('`')) {
    return 'Blocked "git" with dynamic variable or substitution subcommand inside agent tool execution.';
  }
  if (
    GIT_MUTATING_SUBCOMMANDS.has(subcommand) &&
    !isReadOnlyGitSubcommandForm(subcommand, args)
  ) {
    return `Blocked mutating "git ${subcommand}" inside agent tool execution.`;
  }

  if (subcommand === 'push') {
    return 'Blocked "git push" inside agent tool execution.';
  }
  if (subcommand === 'reset' && args.includes('--hard')) {
    return 'Blocked destructive "git reset --hard" inside agent tool execution.';
  }
  if (subcommand === 'branch' && hasGitBranchMutatingFlags(args)) {
    return 'Blocked destructive or mutating "git branch" flag inside agent tool execution.';
  }
  if (subcommand === 'apply') {
    return 'Blocked "git apply" inside agent tool execution.';
  }
  if (
    subcommand === 'stash' &&
    args.length > 0 &&
    (args[0] === 'pop' || args[0] === 'drop' || args[0] === 'clear')
  ) {
    return `Blocked destructive "git stash ${args[0]}" inside agent tool execution.`;
  }
  if (subcommand === 'commit') {
    const commitFlags = parseGitCommitFlags(args);
    if (commitFlags.hasNoVerify) {
      return 'Blocked "git commit --no-verify/-n" inside agent tool execution.';
    }
    if (commitFlags.hasAll) {
      return 'Blocked "git commit -a/--all" inside agent tool execution; stage explicit paths first.';
    }
    if (commitFlags.hasPathspecFromFile) {
      return 'Blocked "git commit --pathspec-from-file" inside agent tool execution.';
    }
  }
  if (subcommand === 'config' && !isReadOnlyGitConfig(args)) {
    return 'Blocked mutating "git config" inside agent tool execution.';
  }
  if (subcommand === 'clean' && !hasGitCleanDryRun(args)) {
    return 'Blocked destructive "git clean" without --dry-run/-n inside agent tool execution.';
  }

  return null;
}

function extractSegmentPathCandidates(
  segment: ParsedShellSegment,
  realCwd: string,
): string[] {
  const expanded = new Set<string>();
  const addText = (text: string): void => {
    const cleanedWhole = stripShellPathPrefixes(text, realCwd);
    if (cleanedWhole.length > 0) {
      expanded.add(cleanedWhole);
    }
    for (const part of text.split(/[\s"'`=(),;&|<>:[\]{}]+/)) {
      const cleaned = stripShellPathPrefixes(part, realCwd);
      if (cleaned.length > 0) {
        expanded.add(cleaned);
      }
    }
  };

  for (const token of segment.tokens) {
    addText(token.value);
  }
  for (const redirect of segment.redirects) {
    if (!redirect.isBenign && redirect.rawTarget) {
      addText(redirect.rawTarget);
    }
  }
  return [...expanded];
}

function isStrictRepoScript(
  effectiveCwd: string,
  realRepoRoot: string,
  rawPath: string,
  allowedRepoRelPaths: ReadonlySet<string>,
): boolean {
  const decoded = decodeCandidatePath(rawPath);
  if (decoded.length === 0) {
    return false;
  }
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(effectiveCwd, decoded);
  const rel = path.relative(realRepoRoot, abs).replaceAll('\\', '/');
  if (rel.length === 0 || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return false;
  }
  return allowedRepoRelPaths.has(normalizeRepoPath(rel));
}

function isCopilotDeliverBinaryToken(token: string): boolean {
  const normalized = token.replaceAll('\\', '/').replace(/\/+$/, '');
  return (
    normalized.toLowerCase() === 'copilot-deliver' ||
    normalized === 'node_modules/.bin/copilot-deliver' ||
    normalized === './node_modules/.bin/copilot-deliver' ||
    normalized.endsWith('/node_modules/.bin/copilot-deliver')
  );
}

function isCopilotDeliverVersionedSpec(token: string): boolean {
  const normalized = token.replaceAll('\\', '/').replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  return VERSIONED_DELIVERY_BASENAME_REGEX.test(base);
}

function resolveDeliverySubcommand(args: readonly string[]): {
  subcommand: string | undefined;
  rest: string[];
} {
  let idx = 0;
  if (args[idx] === '--') {
    idx += 1;
  }
  const first = args[idx]?.toLowerCase();
  if (first && SAFE_DELIVERY_SUBCOMMANDS.has(first)) {
    return { subcommand: first, rest: args.slice(idx + 1) };
  }
  // Scan past leading flags (e.g. `copilot-deliver --json init`) so `init` is always detected.
  let scan = idx;
  while (scan < args.length) {
    const tok = args[scan];
    if (!tok) {
      break;
    }
    if (tok === '--') {
      scan += 1;
      if (args[scan]?.toLowerCase() === 'init') {
        return { subcommand: 'init', rest: args.slice(scan + 1) };
      }
      break;
    }
    if (tok === '--cwd' || tok === '--config') {
      scan += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      scan += 1;
      continue;
    }
    if (tok.toLowerCase() === 'init') {
      return { subcommand: 'init', rest: args.slice(scan + 1) };
    }
    break;
  }
  return { subcommand: first, rest: args.slice(idx + 1) };
}

function skipGlobalPmFlags(tokens: readonly string[], startIndex: number): {
  index: number;
  hasScopedFlag: boolean;
} {
  const valueFlags = new Set(['--reporter', '-C', '--dir', '--prefix', '--cwd', '--filter']);
  let idx = startIndex;
  let hasScopedFlag = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || !tok.startsWith('-') || tok === '--') {
      break;
    }
    if (tok === '-s' || tok === '--silent' || tok === '--verbose' || tok === '-w' || tok === '--workspace-root' || tok === '--no-color') {
      idx += 1;
      continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx !== -1) {
      const key = tok.slice(0, eqIdx);
      if (key === '--dir' || key === '--prefix' || key === '--cwd' || key === '--filter') {
        hasScopedFlag = true;
      }
      if (valueFlags.has(key)) {
        idx += 1;
        continue;
      }
    }
    if (valueFlags.has(tok)) {
      if (tok === '-C' || tok === '--dir' || tok === '--prefix' || tok === '--cwd' || tok === '--filter') {
        hasScopedFlag = true;
      }
      idx += 2;
      continue;
    }
    idx += 1;
  }
  return { index: idx, hasScopedFlag };
}

function isCopilotDeliverDistBinToken(token: string): boolean {
  const normalized = token.replaceAll('\\', '/').replace(/\/+$/, '');
  return (
    normalized === 'node_modules/copilot-deliver/dist/bin/copilot-deliver.js' ||
    normalized === './node_modules/copilot-deliver/dist/bin/copilot-deliver.js' ||
    normalized.endsWith('/node_modules/copilot-deliver/dist/bin/copilot-deliver.js')
  );
}

function extractCopilotDeliverInvocation(tokens: readonly string[]): {
  isDelivery: boolean;
  allowListEligible: boolean;
  subcommand: string | undefined;
  args: string[];
} {
  const none = {
    isDelivery: false,
    allowListEligible: false,
    subcommand: undefined,
    args: [] as string[],
  };
  const first = tokens[0];
  if (!first) {
    return none;
  }
  if (isCopilotDeliverBinaryToken(first)) {
    const resolved = resolveDeliverySubcommand(tokens.slice(1));
    return {
      isDelivery: true,
      allowListEligible: true,
      subcommand: resolved.subcommand,
      args: resolved.rest,
    };
  }
  if (isCopilotDeliverVersionedSpec(first)) {
    const resolved = resolveDeliverySubcommand(tokens.slice(1));
    return {
      isDelivery: true,
      allowListEligible: false,
      subcommand: resolved.subcommand,
      args: resolved.rest,
    };
  }
  const base = extractCommandBasename(first);
  if (base === 'node') {
    const script = tokens[1];
    if (script && isCopilotDeliverDistBinToken(script)) {
      const resolved = resolveDeliverySubcommand(tokens.slice(2));
      return {
        isDelivery: true,
        allowListEligible: true,
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
    return none;
  }
  const scanExecFlags = (
    startIndex: number,
  ): {
    targetIndex: number;
    hasExtraFlag: boolean;
    packageMatchesDelivery: boolean;
  } => {
    let idx = startIndex;
    let hasExtraFlag = false;
    let packageMatchesDelivery = false;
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
      if (tok === '-y' || tok === '--yes') {
        hasExtraFlag = true;
        idx += 1;
        continue;
      }
      if (tok.startsWith('--package=')) {
        hasExtraFlag = true;
        if (isCopilotDeliverVersionedSpec(tok.slice('--package='.length))) {
          packageMatchesDelivery = true;
        }
        idx += 1;
        continue;
      }
      if (tok === '-p' || tok === '--package') {
        hasExtraFlag = true;
        const pkg = tokens[idx + 1];
        if (pkg && isCopilotDeliverVersionedSpec(pkg)) {
          packageMatchesDelivery = true;
        }
        idx += 2;
        continue;
      }
      if (tok === '-c' || tok === '--call' || tok.startsWith('--call=')) {
        hasExtraFlag = true;
        idx += tok.includes('=') ? 1 : 2;
        continue;
      }
      if (tok.startsWith('-')) {
        hasExtraFlag = true;
        idx += 1;
        continue;
      }
      break;
    }
    return { targetIndex: idx, hasExtraFlag, packageMatchesDelivery };
  };

  if (base === 'pnpm' || base === 'yarn' || base === 'npm' || base === 'bun') {
    const pm = skipGlobalPmFlags(tokens, 1);
    const arg1 = tokens[pm.index]?.toLowerCase();
    const argToken = tokens[pm.index];
    if (argToken && (isCopilotDeliverBinaryToken(argToken) || isCopilotDeliverVersionedSpec(argToken))) {
      const resolved = resolveDeliverySubcommand(tokens.slice(pm.index + 1));
      return {
        isDelivery: true,
        allowListEligible: base !== 'npm' && !pm.hasScopedFlag && isCopilotDeliverBinaryToken(argToken),
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
    if (
      arg1 === 'exec' ||
      arg1 === 'run' ||
      ((base === 'bun' || base === 'npm') && arg1 === 'x')
    ) {
      const scanned = scanExecFlags(pm.index + 1);
      const target = tokens[scanned.targetIndex];
      if (target && (isCopilotDeliverBinaryToken(target) || isCopilotDeliverVersionedSpec(target))) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex + 1));
        return {
          isDelivery: true,
          allowListEligible:
            !pm.hasScopedFlag &&
            !scanned.hasExtraFlag &&
            isCopilotDeliverBinaryToken(target) &&
            arg1 !== 'run',
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      if (scanned.packageMatchesDelivery) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex));
        return {
          isDelivery: true,
          allowListEligible: false,
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      return none;
    }
    if ((base === 'pnpm' || base === 'yarn') && arg1 === 'dlx') {
      const scanned = scanExecFlags(pm.index + 1);
      const target = tokens[scanned.targetIndex];
      if (target && (isCopilotDeliverBinaryToken(target) || isCopilotDeliverVersionedSpec(target))) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex + 1));
        return {
          isDelivery: true,
          allowListEligible: false,
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      if (scanned.packageMatchesDelivery) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex));
        return {
          isDelivery: true,
          allowListEligible: false,
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      return none;
    }
    return none;
  }
  if (base === 'npx' || base === 'bunx') {
    const scanned = scanExecFlags(1);
    const target = tokens[scanned.targetIndex];
    if (target && (isCopilotDeliverBinaryToken(target) || isCopilotDeliverVersionedSpec(target))) {
      const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex + 1));
      return {
        isDelivery: true,
        allowListEligible: !scanned.hasExtraFlag && isCopilotDeliverBinaryToken(target),
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
    if (scanned.packageMatchesDelivery) {
      const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex));
      return {
        isDelivery: true,
        allowListEligible: false,
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
  }
  return none;
}

/**
 * How a guarded flag target is validated.
 * - `protected`: the target must not resolve to (or inside) a protected path.
 * - `forbidden`: the flag may not be passed from agent tool execution at all, because its value
 *   would replace the repository's own governance configuration.
 */
type DeliveryGuardMode = 'protected' | 'forbidden';

const DELIVERY_GUARDED_FLAGS: ReadonlyMap<string, ReadonlyMap<string, DeliveryGuardMode>> = new Map([
  [
    'evidence',
    new Map<string, DeliveryGuardMode>([
      ['--output', 'protected'],
      ['-o', 'protected'],
      ['--manifest', 'protected'],
    ]),
  ],
  ['verify', new Map<string, DeliveryGuardMode>([['--canary-file', 'protected']])],
  [
    'run',
    new Map<string, DeliveryGuardMode>([
      ['--config', 'forbidden'],
      ['--cwd', 'protected'],
    ]),
  ],
  [
    'watch',
    new Map<string, DeliveryGuardMode>([
      ['--config', 'forbidden'],
      ['--cwd', 'protected'],
    ]),
  ],
  ['hook-stop', new Map<string, DeliveryGuardMode>([['--cwd', 'protected']])],
]);

/** Audited subcommands (the safe set minus the `--version` / `--help` style aliases). */
const AUDITED_DELIVERY_SUBCOMMANDS: readonly string[] = [...SAFE_DELIVERY_SUBCOMMANDS].filter(
  (subcommand) => !subcommand.startsWith('-'),
);

interface DeliveryArgsVerdict {
  allowed: boolean;
  reason?: string;
}

async function checkCopilotDeliverArgs(
  subcommand: string | undefined,
  args: readonly string[],
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<DeliveryArgsVerdict> {
  if (!subcommand || !SAFE_DELIVERY_SUBCOMMANDS.has(subcommand)) {
    return {
      allowed: false,
      reason: `the "${subcommand ?? 'unknown'}" subcommand is not on the audited allowlist`,
    };
  }
  const guardedFlags = DELIVERY_GUARDED_FLAGS.get(subcommand);
  if (!guardedFlags) {
    return { allowed: true };
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    let flag: string | undefined;
    let target: string | undefined;
    if (guardedFlags.has(arg)) {
      flag = arg;
      target = args[i + 1];
      i += 1;
    } else {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(0, eqIdx);
        if (guardedFlags.has(key)) {
          flag = key;
          target = arg.slice(eqIdx + 1);
        }
      }
    }
    if (target === undefined || flag === undefined) {
      continue;
    }
    const mode = guardedFlags.get(flag);
    if (!mode) {
      continue;
    }
    if (mode === 'forbidden') {
      return {
        allowed: false,
        reason: `the ${flag} flag is not allowed from agent tool execution because it would replace the repository's own governance configuration (the pinned .copilot-deliver.json is auto-discovered)`,
      };
    }
    const matched =
      (await matchesProtectedOrAncestor(effectiveCwd, realRepoRoot, target, protectedPaths, protectedAncestors)) ??
      (await matchesProtectedOrAncestor(realCwd, realRepoRoot, target, protectedPaths, protectedAncestors));
    if (matched) {
      return {
        allowed: false,
        reason: `the ${flag} flag must not target protected path "${target}" (matched "${matched}")`,
      };
    }
  }
  return { allowed: true };
}

async function isSafeCopilotDeliverArgs(
  subcommand: string | undefined,
  args: readonly string[],
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<boolean> {
  const verdict = await checkCopilotDeliverArgs(
    subcommand,
    args,
    effectiveCwd,
    realCwd,
    realRepoRoot,
    protectedPaths,
    protectedAncestors,
  );
  return verdict.allowed;
}

function formatDeliveryDenyMessage(subcommand: string | undefined, reason: string): string {
  const label = subcommand ? `"${subcommand}"` : 'unknown';
  return [
    `Blocked copilot-deliver ${label} invocation: ${reason}.`,
    `Audited copilot-deliver subcommands are: ${AUDITED_DELIVERY_SUBCOMMANDS.join(', ')}.`,
    'Protected paths may be passed as read-only inputs (for example the run/watch spec argument); guarded flags such as --config, --cwd, --output, --manifest and --canary-file must never target a protected path.',
  ].join(' ');
}

function hasUnsafePkgRunnerFlag(args: readonly string[]): boolean {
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

async function hasFlagTargetingProtected(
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

function extractExecRunnerCommand(tokens: readonly string[]): string[] | null {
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

async function isSafeReadOnlyToolRunner(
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

function isSafeFindInvocation(tokens: readonly string[]): boolean {
  for (const arg of tokens.slice(1)) {
    const flag = arg.split('=')[0] ?? arg;
    if (FIND_DANGEROUS_FLAGS.has(flag)) {
      return false;
    }
  }
  return true;
}

function findTargetsProtectedPathCheck(tokens: readonly string[]): string[] {
  const paths: string[] = [];
  for (const arg of tokens.slice(1)) {
    if (arg === '--') {
      continue;
    }
    if (arg.startsWith('-') || arg === '!' || arg === '(' || arg === ')') {
      break;
    }
    paths.push(arg);
  }
  return paths.length > 0 ? paths : ['.'];
}

function isReadOnlySedInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  const flagScripts: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--in-place' || arg.startsWith('--in-place=')) {
      return false;
    }
    if (arg === '--file' || arg.startsWith('--file=')) {
      return false;
    }
    if (arg === '--expression') {
      const value = args[i + 1];
      if (value === undefined) {
        return false;
      }
      flagScripts.push(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--expression=')) {
      flagScripts.push(arg.slice('--expression='.length));
      continue;
    }
    if (arg.startsWith('--')) {
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      if (cluster.includes('i') || cluster.includes('f')) {
        return false;
      }
      const eIdx = cluster.indexOf('e');
      if (eIdx !== -1) {
        const attached = cluster.slice(eIdx + 1);
        if (attached.length > 0) {
          flagScripts.push(attached);
        } else {
          const value = args[i + 1];
          if (value === undefined) {
            return false;
          }
          flagScripts.push(value);
          i += 1;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  const scripts = [...flagScripts];
  if (flagScripts.length === 0) {
    const first = positionals.shift();
    if (first === undefined) {
      return false;
    }
    scripts.push(first);
  }
  if (scripts.length === 0) {
    return false;
  }
  return scripts.every((script) => isSafeSedScript(script));
}

function isReadOnlyAwkInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  const programs: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const base = arg.split('=')[0] ?? arg;
      if (!AWK_ALLOWED_LONG_FLAGS.has(base)) {
        return false;
      }
      if (!arg.includes('=') && (base === '--field-separator' || base === '--assign')) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      const first = cluster.charAt(0);
      if (first === 'F' || first === 'v') {
        // -F: / -v x=1: the remainder is an attached value, otherwise the next arg is.
        if (cluster.length === 1) {
          i += 1;
        }
        continue;
      }
      for (const ch of cluster) {
        if (!AWK_ALLOWED_SHORT_FLAGS.has(ch)) {
          return false;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  if (programs.length === 0) {
    const first = positionals.shift();
    if (first === undefined) {
      return false;
    }
    programs.push(first);
  }
  return programs.every((program) => !AWK_UNSAFE_PROGRAM_REGEX.test(program));
}

const INLINE_COMMAND_INTERPRETERS: ReadonlySet<string> = new Set([
  'node',
  'perl',
  'ruby',
  'deno',
  'bun',
  'php',
  'lua',
  'tclsh',
  'expect',
  'rscript',
  'jruby',
  'make',
]);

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

const FILTER_LIKE_BASES: ReadonlySet<string> = new Set([
  ...READ_ONLY_FILTER_BASES,
  'xxd',
  'base64',
]);

function hasSedInPlaceFlag(tokens: readonly string[]): boolean {
  return tokens.slice(1).some(
    (arg) =>
      arg === '--in-place' ||
      arg.startsWith('--in-place=') ||
      (arg.startsWith('-') && !arg.startsWith('--') && /i/.test(arg.slice(1))),
  );
}

function usesExternalScriptFile(base: string, tokens: readonly string[]): boolean {
  if (base !== 'sed' && base !== 'awk' && base !== 'gawk' && base !== 'mawk') {
    return false;
  }
  return tokens.slice(1).some(
    (arg) =>
      arg === '-f' ||
      arg === '--file' ||
      arg.startsWith('--file=') ||
      (arg.startsWith('-') && !arg.startsWith('--') && /f/.test(arg.slice(1))),
  );
}

const PYTHON_STRING_LITERAL_REGEX = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;

function isSafePythonPrintStatement(statement: string): boolean {
  const match = /^print\s*\(([\s\S]*)\)$/.exec(statement.trim());
  if (!match) {
    return false;
  }
  const rest = (match[1] ?? '').replace(PYTHON_STRING_LITERAL_REGEX, '');
  if (/[A-Za-z_]/.test(rest)) {
    return false;
  }
  if (/[[\]{}<>=|$;:\\]/.test(rest)) {
    return false;
  }
  return true;
}

function isReadOnlyXxdInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  let positionals = 0;
  for (const arg of args) {
    if (arg === '--') {
      continue;
    }
    if (arg === '-r' || arg === '--reverse' || /^-[a-zA-Z]*r/.test(arg)) {
      return false;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    positionals += 1;
  }
  return positionals <= 1;
}

function hasInlineCommandFlag(base: string, tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  if (NESTED_POSIX_SHELLS.has(base) || NESTED_PWSH_SHELLS.has(base)) {
    return args.some(
      (arg) =>
        /^-[a-zA-Z]*c$/.test(arg) ||
        /^-[a-zA-Z]*c[^a-zA-Z]/.test(arg) ||
        /^-(?:command|encodedcommand)$/i.test(arg),
    );
  }
  if (INLINE_COMMAND_INTERPRETERS.has(base)) {
    return args.some(
      (arg) =>
        /^-[a-zA-Z]*[ep]$/.test(arg) ||
        arg === '--eval' ||
        arg.startsWith('--eval=') ||
        arg === '--execute',
    );
  }
  return false;
}

function isReadOnlyPythonInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  if (args.length !== 2 || args[0] !== '-c') {
    return false;
  }
  const code = args[1];
  if (code === undefined || code.trim().length === 0) {
    return false;
  }
  const statements = code
    .split(/[;\n]/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  if (statements.length === 0) {
    return false;
  }
  return statements.every((statement) => isSafePythonPrintStatement(statement));
}

function isReadOnlyFilterCommand(tokens: readonly string[]): boolean {
  const first = tokens[0];
  if (!first) {
    return false;
  }
  const base = extractCommandBasename(first);
  if (base === 'sed') {
    return isReadOnlySedInvocation(tokens);
  }
  if (base === 'awk' || base === 'gawk' || base === 'mawk') {
    return isReadOnlyAwkInvocation(tokens);
  }
  if (base === 'python' || base === 'python3') {
    return isReadOnlyPythonInvocation(tokens);
  }
  if (base === 'xxd') {
    return isReadOnlyXxdInvocation(tokens);
  }
  if (base === 'base64') {
    return !tokens.slice(1).some(
      (arg) =>
        arg === '-o' ||
        arg === '--output' ||
        arg.startsWith('--output=') ||
        (/^-[a-zA-Z]*o/.test(arg) && arg.length > 2),
    );
  }
  if (!READ_ONLY_FILTER_BASES.has(base)) {
    return false;
  }
  const args = tokens.slice(1);
  if (base === 'rg') {
    return !args.some((arg) => arg === '--pre' || arg.startsWith('--pre='));
  }
  if (base === 'sort') {
    return !args.some(
      (arg) =>
        arg === '-o' ||
        arg === '--output' ||
        arg.startsWith('--output=') ||
        arg === '-T' ||
        arg === '--temporary-directory' ||
        arg.startsWith('--temporary-directory=') ||
        arg === '--compress-program' ||
        arg.startsWith('--compress-program=') ||
        (/^-[a-zA-Z]*[oT]/.test(arg) && arg.length > 2),
    );
  }
  if (base === 'uniq') {
    const nonFlagArgs = args.filter((arg) => arg !== '--' && !arg.startsWith('-'));
    const dashCount = args.filter((arg) => arg === '-').length;
    return nonFlagArgs.length === 0 && dashCount === 0;
  }
  if (base === 'less' || base === 'more') {
    return !args.some((arg) => /^-[oO]/.test(arg) || /^--log-file/i.test(arg));
  }
  return true;
}

function isSafePipeFilter(tokens: readonly string[]): boolean {
  return isReadOnlyFilterCommand(tokens);
}

/**
 * Pipe stages that can write files. For these commands every file they can write is described by
 * MUTATOR_SPECS, so the per-target reasoning rule 7b already applies to repository writes can be
 * reused here: a stage is only acceptable when all of its write targets stay outside the
 * repository working tree and outside every protected path.
 */
const WRITE_STAGE_PIPE_BASES: ReadonlySet<string> = new Set(['tee', 'cp', 'install', 'dd']);

async function isWriteStageOutsideRepo(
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

const MUTATOR_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o',
  '-O',
  '-t',
  '-T',
  '-d',
  '-D',
  '-b',
  '-B',
  '-i',
  '-I',
  '-p',
  '-P',
  '-r',
  '-R',
  '-f',
  '-F',
  '-s',
  '-S',
  '-u',
  '-U',
  '--output',
  '--output-file',
  '--target-directory',
  '--directory',
  '--backup',
  '--backup-dir',
  '--input',
  '--reject-file',
  '--prefix',
  '--suffix',
  '--log-file',
]);

const GIT_TAG_MUTATING_FLAGS: ReadonlySet<string> = new Set([
  '-d',
  '--delete',
  '-a',
  '--annotate',
  '-s',
  '--sign',
  '-f',
  '--force',
  '-m',
  '--message',
  '-F',
  '--file',
  '-u',
  '--local-user',
  '--create-reflog',
]);

function hasEnvSplitString(tokens: readonly string[]): boolean {
  return tokens.some(
    (tok) =>
      tok === '-S' ||
      tok === '--split-string' ||
      tok.startsWith('--split-string=') ||
      /^-S\S/.test(tok),
  );
}

async function isUnauditedInterpreterInvocation(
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

function requiresOutrightDeny(base: string, tokens: readonly string[]): boolean {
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

function collectMutatorWriteTargets(base: string, tokens: readonly string[]): string[] {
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

function isRepoMutatingInvocation(base: string, tokens: readonly string[]): boolean {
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
    return true;
  }
  return false;
}

async function isPathInsideRepo(
  effectiveCwd: string,
  realRepoRoot: string,
  rawPath: string,
): Promise<boolean> {
  const decoded = decodeCandidatePath(rawPath);
  if (decoded.length === 0) {
    return false;
  }
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(effectiveCwd, decoded);
  const resolved = await resolveWithExistingParent(abs);
  const rel = path.relative(realRepoRoot, resolved).replaceAll('\\', '/');
  if (rel.length === 0) {
    return true;
  }
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
}

async function targetsRepositoryPath(
  cwd: string,
  realCwd: string,
  realRepoRoot: string,
  rawPath: string,
): Promise<boolean> {
  return (
    (await isPathInsideRepo(cwd, realRepoRoot, rawPath)) ||
    (await isPathInsideRepo(realCwd, realRepoRoot, rawPath))
  );
}

function collectMutatorDirectoryContext(base: string, tokens: readonly string[]): string | null {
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

async function findRepoWriteRedirectTarget(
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

async function isAllowedNewE2eGitAddPath(params: {
  gitCwd: string;
  realRepoRoot: string;
  target: string;
  protectedPaths: readonly string[];
}): Promise<boolean> {
  const { gitCwd, realRepoRoot, target, protectedPaths } = params;
  const decoded = decodeCandidatePath(target);
  if (decoded.length === 0 || decoded.startsWith(':') || GLOB_OR_MAGIC_PATH_REGEX.test(decoded)) {
    return false;
  }

  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(gitCwd, decoded);
  try {
    const stat = await lstat(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return false;
    }
  } catch {
    // The allowance covers staging a newly created acceptance test, never staging its deletion.
    return false;
  }

  const resolvedAbs = await resolveWithExistingParent(abs);
  const relRaw = path.relative(realRepoRoot, resolvedAbs).replaceAll('\\', '/');
  if (
    relRaw.length === 0 ||
    relRaw === '..' ||
    relRaw.startsWith('../') ||
    path.isAbsolute(relRaw)
  ) {
    return false;
  }
  const relPath = normalizeRepoPath(relRaw);
  if (relPath.length === 0) {
    return false;
  }

  if (!matchesPathPattern(relPath, 'tests/e2e/') || !isTestFile(relPath)) {
    return false;
  }

  const matchedPatterns = protectedPaths.filter((pattern) =>
    matchesPathPattern(relPath, pattern),
  );
  if (matchedPatterns.length === 0 || !matchedPatterns.every((p) => isE2eDirectoryPattern(p))) {
    return false;
  }
  const rawCandidates = await toRepoRelativeCandidates(gitCwd, realRepoRoot, target);
  for (const candidate of rawCandidates) {
    for (const pattern of protectedPaths) {
      if (matchesPathPattern(candidate, pattern) && !isE2eDirectoryPattern(pattern)) {
        return false;
      }
    }
  }

  const git = new ExecGitClient();
  if (await git.isGitRepo(realRepoRoot)) {
    // "New" is judged against the delivery's base ref (merge-base with origin/main or main), the
    // same reference the official audit gate diffs against. A spec this delivery added therefore
    // stays stageable across Stage 1 and Stage 3, while any protected test that already existed on
    // the base ref can never be modified or deleted through this allowance.
    const baseRef = await resolveDeliveryBaseRef(git, realRepoRoot);
    const comparisonRef = baseRef ?? 'HEAD';
    const existingAtBase = await git.getFileAtRef(realRepoRoot, comparisonRef, relPath);
    if (existingAtBase !== null) {
      return false;
    }
  }

  return true;
}

/**
 * Resolves the commit a delivery branch forked from, mirroring the audit gate's base ref resolution
 * (origin/main first, then main). Returns null when neither ref is available so callers can fall
 * back to the stricter HEAD comparison.
 */
async function resolveDeliveryBaseRef(
  git: ExecGitClient,
  repoRoot: string,
): Promise<string | null> {
  for (const candidate of ['origin/main', 'main']) {
    if ((await git.resolveRef(repoRoot, candidate)) === null) {
      continue;
    }
    try {
      const mergeBase = await git.getMergeBase(repoRoot, candidate, 'HEAD');
      if (mergeBase.length > 0) {
        return mergeBase;
      }
    } catch {
      // Unrelated histories or a missing ref: try the next candidate.
    }
  }
  return null;
}

async function isAuditedSafeCommandForProtectedPath(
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
      if (commitFlags.hasNoVerify || commitFlags.hasPathspecFromFile) {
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
          const allowed = await isAllowedNewE2eGitAddPath({
            gitCwd,
            realRepoRoot,
            target,
            protectedPaths,
          });
          if (!allowed) {
            return false;
          }
        }
      }
      return true;
    }

    if (parsed.subcommand === 'add') {
      const pathspecs: string[] = [];
      let afterDoubleDash = false;
      for (const arg of parsed.args) {
        if (afterDoubleDash) {
          pathspecs.push(arg);
          continue;
        }
        if (arg === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (
          arg === '-p' ||
          arg === '--patch' ||
          arg === '-i' ||
          arg === '--interactive' ||
          arg === '-e' ||
          arg === '--edit' ||
          arg === '--pathspec-from-file' ||
          arg.startsWith('--pathspec-from-file=')
        ) {
          return false;
        }
        if (arg.startsWith('-') && !arg.startsWith('--') && /[pie]/.test(arg.slice(1))) {
          return false;
        }
        if (arg.startsWith('-')) {
          continue;
        }
        pathspecs.push(arg);
      }
      if (pathspecs.length === 0) {
        return false;
      }
      for (const target of pathspecs) {
        const matched = await matchesProtectedOrAncestor(
          gitCwd,
          realRepoRoot,
          target,
          protectedPaths,
          protectedAncestors,
        );
        if (matched) {
          const allowed = await isAllowedNewE2eGitAddPath({
            gitCwd,
            realRepoRoot,
            target,
            protectedPaths,
          });
          if (!allowed) {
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

async function evaluateShellCommand(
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
      `Blocked shell access to secret environment file "${forbiddenEnv}" (.env.example is allowed).`,
    );
  }

  const segments = parseShellCommand(command);
  const inheritedStdinPiped = evalOptions?.stdinPiped === true;

  // Deferred repo-write denial: once any segment references a protected path (resolved with
  // that segment's own cwd), no segment of the same command may write into the repository.
  let anyProtectedReference = false;
  let pendingRepoWriteDeny: string | null = null;
  let effectiveCwd = realCwd;
  let previousCwd = realCwd;
  const dirStack: string[] = [];
  let pipelineTouchesProtected = false;
  let pipedIntoGroup = false;
  let pipedCompoundDepth = 0;

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const segment = segments[segIdx];
    if (!segment) {
      continue;
    }

    if (segment.hasUnclosedQuote) {
      return toResult('deny', 'Blocked shell command with unclosed quote or substitution.');
    }

    // Check decoded token values for ANSI-C / locale-quoted `.env*` references (e.g. $'\x2eenv').
    for (const tok of segment.tokens) {
      if (isForbiddenEnvPath(tok.value) || findForbiddenEnvRef(tok.value)) {
        return toResult(
          'deny',
          `Blocked shell access to secret environment file "${tok.value}" (.env.example is allowed).`,
        );
      }
    }

    for (const procSub of segment.processSubstitutions) {
      if (procSub.direction === '>') {
        const nestedDecision = await evaluateShellCommand(
          effectiveCwd,
          realRepoRoot,
          procSub.inner,
          protectedPaths,
          protectedAncestors,
          depth + 1,
          { stdinPiped: true },
        );
        if (nestedDecision) {
          return nestedDecision;
        }
      }
    }

    for (const sub of segment.commandSubstitutions) {
      const nestedDecision = await evaluateShellCommand(
        effectiveCwd,
        realRepoRoot,
        sub,
        protectedPaths,
        protectedAncestors,
        depth + 1,
      );
      if (nestedDecision) {
        return nestedDecision;
      }
    }

    const rawTokenValues = segment.tokens.map((tok) => tok.value);
    const leadingEnv = splitLeadingEnvAssignments(rawTokenValues);
    const cmdTokens = leadingEnv.rest;
    const unwrapped = unwrapDangerWrappers(rawTokenValues);
    const dangerTokens = unwrapped.tokens;
    const hasDangerousEnvVar = leadingEnv.hasDangerousEnvVar || unwrapped.hasDangerousEnvVar;

    // Track pipe propagation into grouped blocks and compound statements BEFORE any early continue.
    if (segment.isPipedTarget && segment.hasSubshellGrouping) {
      pipedIntoGroup = true;
    } else if (!segment.hasSubshellGrouping && !segment.isPipedTarget && pipedCompoundDepth === 0) {
      pipedIntoGroup = false;
    }
    const leadTokens = stripPipelinePrefixKeywords(cmdTokens);
    const firstCompoundKeyword = leadTokens[0] ?? '';
    const isPipedContext =
      inheritedStdinPiped || segment.isPipedTarget || pipedIntoGroup || pipedCompoundDepth > 0;
    if (isPipedContext && COMPOUND_START_KEYWORDS.has(firstCompoundKeyword)) {
      pipedCompoundDepth += 1;
    }
    const segmentReceivesPipedStdin = isPipedContext || pipedCompoundDepth > 0;

    let segmentCwd = effectiveCwd;
    for (const dir of unwrapped.chdirArgs) {
      const next = path.resolve(segmentCwd, dir);
      segmentCwd = await resolveWithExistingParent(next);
    }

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
        return toResult('deny', `Blocked shell redirect targeting "${target}".`);
      }
      if (redirect.isFileMutating) {
        const matched =
          (await matchesProtectedOrAncestor(
            segmentCwd,
            realRepoRoot,
            target,
            protectedPaths,
            protectedAncestors,
          )) ??
          (await matchesProtectedOrAncestor(
            realCwd,
            realRepoRoot,
            target,
            protectedPaths,
            protectedAncestors,
          ));
        if (matched) {
          return toResult(
            'deny',
            `Blocked shell redirect modifying protected path "${target}" (matched "${matched}").`,
          );
        }
        if (
          pendingRepoWriteDeny === null &&
          (await targetsRepositoryPath(segmentCwd, realCwd, realRepoRoot, target))
        ) {
          pendingRepoWriteDeny = `Blocked shell redirect writing into repository path "${target}" while the command reads a protected path.`;
        }
      }
    }

    if (segment.tokens.length === 0) {
      pipelineTouchesProtected = segment.pipesToNext ? pipelineTouchesProtected : false;
      continue;
    }

    if (hasDangerousEnvVar) {
      return toResult('deny', 'Blocked dangerous environment variable assignment in shell command.');
    }

    // Evaluate `env -S/--split-string` payloads recursively before proceeding, preserving stdin redirects & piped state.
    if (unwrapped.envSplitStrings.length > 0 && segment.pipesToNext) {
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
    if (unwrapped.envSplitStrings.length > 0) {
      for (const redirect of segment.redirects) {
        if (redirect.operator === '<<<' && redirect.rawTarget) {
          const nestedDecision = await evaluateShellCommand(
            segmentCwd,
            realRepoRoot,
            redirect.rawTarget,
            protectedPaths,
            protectedAncestors,
            depth + 1,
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
      for (const splitPayload of unwrapped.envSplitStrings) {
        if (splitPayload.trim().length === 0) {
          return toResult(
            'deny',
            'Blocked "env -S/--split-string" with empty or multiple split-string payloads.',
          );
        }
        const nestedDecision = await evaluateShellCommand(
          segmentCwd,
          realRepoRoot,
          splitPayload,
          protectedPaths,
          protectedAncestors,
          depth + 1,
          { stdinPiped: envHasDynamicStdin },
        );
        if (nestedDecision) {
          return nestedDecision;
        }
      }
    }

    const dangerousEnvDecl =
      findDangerousEnvDeclaration(cmdTokens) ?? findDangerousEnvDeclaration(dangerTokens);
    if (dangerousEnvDecl) {
      return toResult(
        'deny',
        `Blocked dangerous environment variable declaration "${dangerousEnvDecl}" in shell command.`,
      );
    }

    if (pendingRepoWriteDeny === null) {
      const preBase = extractCommandBasename(rawTokenValues[0] ?? '');
      if (requiresOutrightDeny(preBase, rawTokenValues)) {
        pendingRepoWriteDeny = `Blocked "${preBase}" inside a command that reads a protected path.`;
      }
    }

    if (dangerTokens.length === 0) {
      pipelineTouchesProtected = segment.pipesToNext ? pipelineTouchesProtected : false;
      continue;
    }

    const dangerBase = extractCommandBasename(dangerTokens[0] ?? '');

    // 1b. Guard `node` flags before gate scripts / copilot-deliver dist bin (e.g., `node -r evil.js scripts/audit-gate.mjs`).
    if (dangerBase === 'node' && dangerTokens.length > 2 && dangerTokens[1]?.startsWith('-')) {
      for (const arg of dangerTokens.slice(1)) {
        if (
          isCopilotDeliverDistBinToken(arg) ||
          isStrictRepoScript(segmentCwd, realRepoRoot, arg, ALLOWED_NODE_GATE_SCRIPTS) ||
          isStrictRepoScript(realCwd, realRepoRoot, arg, ALLOWED_NODE_GATE_SCRIPTS)
        ) {
          return toResult(
            'deny',
            `Blocked "node" with flags before audited script "${arg}".`,
          );
        }
      }
    }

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
            realRepoRoot,
            inner,
            protectedPaths,
            protectedAncestors,
            depth + 1,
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
            realRepoRoot,
            redirect.rawTarget,
            protectedPaths,
            protectedAncestors,
            depth + 1,
          );
          if (nestedDecision) {
            return nestedDecision;
          }
        }
      }
    }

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
            realRepoRoot,
            tok,
            protectedPaths,
            protectedAncestors,
            depth + 1,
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
          realRepoRoot,
          nested.inner,
          protectedPaths,
          protectedAncestors,
          depth + 1,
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
            effectiveCwd,
            realRepoRoot,
            inner,
            protectedPaths,
            protectedAncestors,
            depth + 1,
          );
          if (nestedDecision) {
            return nestedDecision;
          }
          break;
        }
      }
    }

    // 3. Block eval & recursively inspect its payload.
    if (dangerBase === 'eval') {
      const evalInner = dangerTokens.slice(1).join(' ');
      if (evalInner.trim().length > 0) {
        const nestedDecision = await evaluateShellCommand(
          effectiveCwd,
          realRepoRoot,
          evalInner,
          protectedPaths,
          protectedAncestors,
          depth + 1,
        );
        if (nestedDecision) {
          return nestedDecision;
        }
      }
    }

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
        realCwd,
        realRepoRoot,
        protectedPaths,
        protectedAncestors,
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
      if (parsedGit.subcommand === 'add' || parsedGit.subcommand === 'commit') {
        let pathspecs: string[];
        if (parsedGit.subcommand === 'commit') {
          const commitFlags = parseGitCommitFlags(parsedGit.args);
          if (commitFlags.hasAll) {
            return toResult('deny', 'Blocked "git commit -a/--all" inside agent tool execution.');
          }
          if (commitFlags.hasPathspecFromFile) {
            return toResult('deny', 'Blocked "git commit --pathspec-from-file" inside agent tool execution.');
          }
          pathspecs = commitFlags.pathspecs;
        } else {
          const list: string[] = [];
          let afterDoubleDash = false;
          for (const arg of parsedGit.args) {
            if (afterDoubleDash) {
              list.push(arg);
              continue;
            }
            if (arg === '--') {
              afterDoubleDash = true;
              continue;
            }
            if (
              arg === '-A' ||
              arg === '--all' ||
              arg === '-u' ||
              arg === '--update' ||
              arg === '-p' ||
              arg === '--patch' ||
              arg === '-i' ||
              arg === '--interactive' ||
              arg === '-e' ||
              arg === '--edit' ||
              arg === '--pathspec-from-file' ||
              arg.startsWith('--pathspec-from-file=')
            ) {
              return toResult('deny', `Blocked "git add ${arg}" inside agent tool execution.`);
            }
            if (arg.startsWith('-') && !arg.startsWith('--') && /[Aupie]/.test(arg.slice(1))) {
              return toResult('deny', `Blocked "git add ${arg}" inside agent tool execution.`);
            }
            if (arg.startsWith('-')) {
              continue;
            }
            list.push(arg);
          }
          pathspecs = list;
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
            realRepoRoot,
            target,
            protectedPaths,
            protectedAncestors,
          );
          if (matched) {
            const allowed = await isAllowedNewE2eGitAddPath({
              gitCwd,
              realRepoRoot,
              target,
              protectedPaths,
            });
            if (!allowed) {
              return toResult(
                'deny',
                `Blocked "git ${parsedGit.subcommand}" targeting protected path or ancestor "${target}" (matched "${matched}").`,
              );
            }
          }
        }
      }
    }

    // 5c. Guard `xargs` and `parallel` as indirect command launchers.
    if (dangerBase === 'xargs') {
      const { targetTokens, argFile } = parseXargsTarget(dangerTokens);
      if (argFile) {
        if (isForbiddenEnvPath(argFile) || findForbiddenEnvRef(argFile)) {
          return toResult('deny', `Blocked "xargs --arg-file" targeting "${argFile}".`);
        }
        const matched =
          (await matchesProtectedOrAncestor(
            segmentCwd,
            realRepoRoot,
            argFile,
            protectedPaths,
            protectedAncestors,
          )) ??
          (await matchesProtectedOrAncestor(
            realCwd,
            realRepoRoot,
            argFile,
            protectedPaths,
            protectedAncestors,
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
    }
    if (dangerBase === 'parallel') {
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
            return toResult('deny', `Blocked "parallel" arg-file targeting "${argFile}".`);
          }
          const matched =
            (await matchesProtectedOrAncestor(
              segmentCwd,
              realRepoRoot,
              argFile,
              protectedPaths,
              protectedAncestors,
            )) ??
            (await matchesProtectedOrAncestor(
              realCwd,
              realRepoRoot,
              argFile,
              protectedPaths,
              protectedAncestors,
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
              return toResult('deny', `Blocked "parallel" arg-file targeting "${argFile}".`);
            }
            const matched =
              (await matchesProtectedOrAncestor(
                segmentCwd,
                realRepoRoot,
                argFile,
                protectedPaths,
                protectedAncestors,
              )) ??
              (await matchesProtectedOrAncestor(
                realCwd,
                realRepoRoot,
                argFile,
                protectedPaths,
                protectedAncestors,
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
    }

    // 6. Block destructive `rm` and any `rm` targeting protected paths/ancestors.
    if (dangerBase === 'rm') {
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
            realRepoRoot,
            target,
            protectedPaths,
            protectedAncestors,
          )) ??
          (await matchesProtectedOrAncestor(
            realCwd,
            realRepoRoot,
            target,
            protectedPaths,
            protectedAncestors,
          ));
        if (matched) {
          return toResult(
            'deny',
            `Blocked "rm" targeting protected path or ancestor "${target}" (matched "${matched}").`,
          );
        }
      }
    }

    // 7. Block `find` with mutating/exec flags targeting protected paths/ancestors or `.`.
    if (dangerBase === 'find' && !isSafeFindInvocation(dangerTokens)) {
      const searchRoots = findTargetsProtectedPathCheck(dangerTokens);
      for (const root of searchRoots) {
        const cleaned = stripShellPathPrefixes(root, effectiveCwd);
        if (cleaned === '.' || cleaned === './') {
          return toResult(
            'deny',
            'Blocked "find" with mutating or exec flags targeting repository root ".".',
          );
        }
        const matched =
          (await matchesProtectedOrAncestor(
            effectiveCwd,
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
          return toResult(
            'deny',
            `Blocked "find" with mutating or exec flags targeting protected path or ancestor "${cleaned}" (matched "${matched}").`,
          );
        }
      }
    }

    // 7b. When the command reads a protected path, no segment may write into the repository.
    if (pendingRepoWriteDeny === null) {
      const rawBase = extractCommandBasename(rawTokenValues[0] ?? '');
      if (
        requiresOutrightDeny(dangerBase, dangerTokens) ||
        requiresOutrightDeny(rawBase, rawTokenValues)
      ) {
        pendingRepoWriteDeny = `Blocked "${rawBase}" inside a command that reads a protected path.`;
      } else if (
        await isUnauditedInterpreterInvocation(
          dangerBase,
          dangerTokens,
          segmentCwd,
          realRepoRoot,
        )
      ) {
        pendingRepoWriteDeny = `Blocked "${dangerBase}" running an unaudited script inside a command that reads a protected path.`;
      } else if (isRepoMutatingInvocation(dangerBase, dangerTokens)) {
        if (usesExternalScriptFile(dangerBase, dangerTokens)) {
          pendingRepoWriteDeny = `Blocked "${dangerBase}" running an external script while the command reads a protected path.`;
        } else if (
          (dangerBase === 'sed' ||
            dangerBase === 'awk' ||
            dangerBase === 'gawk' ||
            dangerBase === 'mawk') &&
          !isReadOnlyFilterCommand(dangerTokens) &&
          !hasSedInPlaceFlag(dangerTokens)
        ) {
          pendingRepoWriteDeny = `Blocked "${dangerBase}" with a writing script while the command reads a protected path.`;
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
              (await isPathInsideRepo(directoryCwd, realRepoRoot, cleaned));
            if (
              (await targetsRepositoryPath(segmentCwd, realCwd, realRepoRoot, cleaned)) ||
              inDirectoryContext
            ) {
              pendingRepoWriteDeny = `Blocked "${dangerBase}" writing into repository path "${cleaned}" while the command reads a protected path.`;
              break;
            }
          }
        }
      } else if (
        FILTER_LIKE_BASES.has(dangerBase) &&
        !isReadOnlyFilterCommand(dangerTokens)
      ) {
        pendingRepoWriteDeny = `Blocked "${dangerBase}" writing output while the command reads a protected path.`;
      }
    }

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
                realRepoRoot,
                redirect.rawTarget,
                protectedPaths,
                protectedAncestors,
                depth + 1,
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
                realRepoRoot,
                pipedPayload,
                protectedPaths,
                protectedAncestors,
                depth + 1,
              );
              if (nestedDecision) {
                return nestedDecision;
              }
            }
          }
        }
      }
    }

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
        (await matchesAnyProtectedPath(segmentCwd, realRepoRoot, candidate, protectedPaths)) ??
        (await matchesAnyProtectedPath(realCwd, realRepoRoot, candidate, protectedPaths)) ??
        (gitCwdForCandidates === null
          ? null
          : await matchesAnyProtectedPath(
              gitCwdForCandidates,
              realRepoRoot,
              candidate,
              protectedPaths,
            ));
      if (matched) {
        referencedProtected = `${candidate} (matched "${matched}")`;
        break;
      }
    }
    const segmentTouchesProtected = referencedProtected !== null;
    if (segmentTouchesProtected || pipelineTouchesProtected) {
      anyProtectedReference = true;
    }

    // 10. Downstream pipe taint rule: anything piped from a protected path may only hit safe read-only
    //     filters, or a write-capable stage whose write targets all stay outside the repository.
    if (pipelineTouchesProtected) {
      const repoWriteTarget = await findRepoWriteRedirectTarget(
        segment,
        segmentCwd,
        realRepoRoot,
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
            realCwd,
            realRepoRoot,
            protectedPaths,
            protectedAncestors,
          )));
      if (!safePipe) {
        return toResult(
          'deny',
          `Blocked piping protected path output into unsafe command "${cmdTokens[0] ?? ''}".`,
        );
      }
    }

    // 11. Enforce audited safe command set for segments touching any protected path.
    let auditedSafe = false;
    if (referencedProtected) {
      if (
        segment.hasCommandSubstitution ||
        segment.hasSubshellGrouping ||
        hasDangerousEnvVar
      ) {
        return toResult(
          'deny',
          `Blocked shell command referencing protected path ${referencedProtected} due to redirection, substitution, grouping, or unsafe environment variable.`,
        );
      }
      auditedSafe = await isAuditedSafeCommandForProtectedPath(
        cmdTokens,
        segmentCwd,
        realCwd,
        realRepoRoot,
        protectedPaths,
        protectedAncestors,
      );
      if (!auditedSafe) {
        const delivery = extractCopilotDeliverInvocation(cmdTokens);
        if (delivery.isDelivery) {
          const verdict = await checkCopilotDeliverArgs(
            delivery.subcommand,
            delivery.args,
            segmentCwd,
            realCwd,
            realRepoRoot,
            protectedPaths,
            protectedAncestors,
          );
          const reason = verdict.reason ?? 'this invocation is not on the audited allowlist';
          return toResult('deny', formatDeliveryDenyMessage(delivery.subcommand, reason));
        }
        return toResult(
          'deny',
          `Blocked shell command referencing protected path ${referencedProtected}. Only audited read-only commands, safe git operations, repo gate scripts, and copilot-deliver invocations are allowed.`,
        );
      }
    }

    // 12. Block mutators/interpreters touching protected ancestors (unless explicitly audited safe).
    if (!auditedSafe && SHELL_MUTATORS_OR_INTERPRETERS.has(dangerBase)) {
      let ancestorMatched: string | null = null;
      let ancestorCandidate = '';
      for (const candidate of segmentCandidates.slice(1)) {
        const matched =
          (await matchesProtectedOrAncestor(
            segmentCwd,
            realRepoRoot,
            candidate,
            protectedPaths,
            protectedAncestors,
          )) ??
          (await matchesProtectedOrAncestor(
            realCwd,
            realRepoRoot,
            candidate,
            protectedPaths,
            protectedAncestors,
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
            realCwd,
            realRepoRoot,
            protectedPaths,
            protectedAncestors,
          ));
        if (!allowScriptWrapper) {
          return toResult(
            'deny',
            `Blocked "${dangerBase}" targeting protected path or ancestor "${ancestorCandidate}" (matched "${ancestorMatched}").`,
          );
        }
      }
    }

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
        const prev = previousCwd;
        previousCwd = effectiveCwd;
        effectiveCwd = prev;
      } else if (cdTarget) {
        const nextCwd = path.resolve(effectiveCwd, cdTarget);
        const resolvedNext = await resolveWithExistingParent(nextCwd);
        const relToRoot = path.relative(realRepoRoot, resolvedNext).replaceAll('\\', '/');
        const insideRepo = relToRoot !== '..' && !relToRoot.startsWith('../') && !path.isAbsolute(relToRoot);
        if (insideRepo || (await pathExists(resolvedNext))) {
          previousCwd = effectiveCwd;
          effectiveCwd = resolvedNext;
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
        const nextCwd = path.resolve(effectiveCwd, pushTarget);
        const resolvedNext = await resolveWithExistingParent(nextCwd);
        const relToRoot = path.relative(realRepoRoot, resolvedNext).replaceAll('\\', '/');
        const insideRepo = relToRoot !== '..' && !relToRoot.startsWith('../') && !path.isAbsolute(relToRoot);
        if (insideRepo || (await pathExists(resolvedNext))) {
          dirStack.push(effectiveCwd);
          previousCwd = effectiveCwd;
          effectiveCwd = resolvedNext;
        }
      }
    } else if (dangerBase === 'popd') {
      const popped = dirStack.pop();
      if (popped) {
        previousCwd = effectiveCwd;
        effectiveCwd = popped;
      }
    }

    pipelineTouchesProtected = segment.pipesToNext
      ? pipelineTouchesProtected || segmentTouchesProtected
      : false;

    if (
      pipedCompoundDepth > 0 &&
      (COMPOUND_END_KEYWORDS.has(firstCompoundKeyword) ||
        rawTokenValues.some((tok) => COMPOUND_END_KEYWORDS.has(tok)))
    ) {
      pipedCompoundDepth = Math.max(0, pipedCompoundDepth - 1);
    }
  }

  if (anyProtectedReference && pendingRepoWriteDeny !== null) {
    return toResult('deny', pendingRepoWriteDeny);
  }

  return null;
}

function extractPatchPaths(text: string): string[] {
  const paths: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const codexMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/i.exec(line);
    if (codexMatch && codexMatch[1]) {
      paths.push(codexMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move to:\s*(.+)$/i.exec(line);
    if (moveMatch && moveMatch[1]) {
      paths.push(moveMatch[1].trim());
      continue;
    }
    const unifiedMatch = /^(?:\+\+\+|---)\s+(.+)$/.exec(line);
    if (unifiedMatch && unifiedMatch[1]) {
      const target = unifiedMatch[1].trim().split('\t')[0]?.trim() ?? '';
      if (target.length > 0 && target !== '/dev/null') {
        paths.push(target.replace(/^[ab]\//, ''));
      }
      continue;
    }
    const diffGitMatch = /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(line);
    if (diffGitMatch) {
      if (diffGitMatch[1]) paths.push(diffGitMatch[1].trim());
      if (diffGitMatch[2]) paths.push(diffGitMatch[2].trim());
    }
  }
  return paths;
}

function extractNonAddPatchPaths(
  input: Record<string, unknown>,
  normalizedTool: string,
): string[] {
  const texts: string[] = [];
  for (const patchKey of ['patch', 'diff']) {
    const raw = input[patchKey];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      texts.push(raw);
    }
  }
  if (/patch|diff/.test(normalizedTool)) {
    for (const key of ['input', 'text', 'rawPatch', 'content']) {
      const raw = input[key];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        texts.push(raw);
      }
    }
  }

  const paths: string[] = [];
  for (const text of texts) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      const codexMatch = /^\*\*\*\s+(?:Update|Delete)\s+File:\s*(.+)$/i.exec(line);
      if (codexMatch && codexMatch[1]) {
        paths.push(codexMatch[1].trim());
        continue;
      }
      const moveMatch = /^\*\*\*\s+Move to:\s*(.+)$/i.exec(line);
      if (moveMatch && moveMatch[1]) {
        paths.push(moveMatch[1].trim());
        continue;
      }
      const minusMatch = /^---\s+a\/(.+)$/.exec(line);
      if (minusMatch && minusMatch[1]) {
        const target = minusMatch[1].trim().split('\t')[0]?.trim() ?? '';
        if (target.length > 0 && target !== '/dev/null') {
          paths.push(target);
        }
      }
    }
  }
  return paths;
}

async function isAllowedNewE2eTestCreation(params: {
  realCwd: string;
  realRepoRoot: string;
  target: string;
  normalizedTool: string;
  protectedPaths: readonly string[];
  nonAddPatchRelPaths: Set<string>;
}): Promise<boolean> {
  const {
    realCwd,
    realRepoRoot,
    target,
    normalizedTool,
    protectedPaths,
    nonAddPatchRelPaths,
  } = params;

  // 1. Disallow delete/remove/unlink tools.
  if (/delete|remove|unlink/i.test(normalizedTool)) {
    return false;
  }

  // 2. Resolve strictly inside realRepoRoot.
  const decoded = decodeCandidatePath(target);
  if (decoded.length === 0) {
    return false;
  }
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(realCwd, decoded);
  const resolvedAbsPath = await resolveWithExistingParent(abs);
  const relRaw = path.relative(realRepoRoot, resolvedAbsPath).replaceAll('\\', '/');
  if (
    relRaw.length === 0 ||
    relRaw === '..' ||
    relRaw.startsWith('../') ||
    path.isAbsolute(relRaw)
  ) {
    return false;
  }
  const relPath = normalizeRepoPath(relRaw);
  if (relPath.length === 0) {
    return false;
  }

  // Also block if patch/diff input updates, deletes, or moves this path.
  if (nonAddPatchRelPaths.has(relPath)) {
    return false;
  }

  // 3. Path must be a test file under tests/e2e/.
  if (!matchesPathPattern(relPath, 'tests/e2e/') || !isTestFile(relPath)) {
    return false;
  }

  // 4. Every matching pattern in protectedPaths (and raw candidate paths) must be an e2e dir pattern.
  const matchedPatterns = protectedPaths.filter((pattern) =>
    matchesPathPattern(relPath, pattern),
  );
  if (matchedPatterns.length === 0 || !matchedPatterns.every((p) => isE2eDirectoryPattern(p))) {
    return false;
  }
  const rawCandidates = await toRepoRelativeCandidates(realCwd, realRepoRoot, target);
  for (const candidate of rawCandidates) {
    for (const pattern of protectedPaths) {
      if (matchesPathPattern(candidate, pattern) && !isE2eDirectoryPattern(pattern)) {
        return false;
      }
    }
  }

  // 5. Must not exist on disk (including dangling symlinks) or at HEAD in git.
  if (await entryExistsOnDisk(resolvedAbsPath)) {
    return false;
  }
  const git = new ExecGitClient();
  if (await git.isGitRepo(realRepoRoot)) {
    const headSha = await git.resolveRef(realRepoRoot, 'HEAD');
    if (headSha !== null) {
      const existingAtHead = await git.getFileAtRef(realRepoRoot, 'HEAD', relPath);
      if (existingAtHead !== null) {
        return false;
      }
    }
  }

  return true;
}

function collectNestedPaths(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim().length > 0) {
      out.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNestedPaths(item, out);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of SINGLE_PATH_KEYS) {
      const val = record[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        out.push(val);
      }
    }
    for (const key of ARRAY_PATH_KEYS) {
      if (key in record) {
        collectNestedPaths(record[key], out);
      }
    }
  }
}

function extractStringPaths(input: Record<string, unknown>, normalizedTool: string): string[] {
  const paths: string[] = [];
  collectNestedPaths(input, paths);

  for (const patchKey of ['patch', 'diff']) {
    const raw = input[patchKey];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      paths.push(...extractPatchPaths(raw));
    }
  }

  if (/patch|diff/.test(normalizedTool)) {
    for (const key of ['input', 'text', 'rawPatch', 'content']) {
      const raw = input[key];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        paths.push(...extractPatchPaths(raw));
      }
    }
  }

  return paths;
}

function extractSearchFields(input: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const key of SEARCH_FIELD_KEYS) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      values.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim().length > 0) {
          values.push(item);
        }
      }
    }
  }
  return values;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseToolInputField(
  fieldName: string,
  value: unknown,
  allowJsonString: boolean,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  if (isPlainObject(value)) {
    return { ok: true, value };
  }
  if (allowJsonString && typeof value === 'string') {
    if (value.trim().length === 0) {
      return { ok: true, value: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return {
        ok: false,
        reason: `Blocked tool invocation: malformed JSON in ${fieldName}.`,
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        reason: `Blocked tool invocation: ${fieldName} JSON must decode to a JSON object.`,
      };
    }
    return { ok: true, value: parsed };
  }
  return {
    ok: false,
    reason: `Blocked tool invocation: ${fieldName} must be a JSON object${allowJsonString ? ' or JSON-encoded object string' : ''}.`,
  };
}

function parsePayloadToolName(
  payload: Record<string, unknown>,
): { ok: true; toolName: string | undefined } | { ok: false; reason: string } {
  const nonEmpty: string[] = [];
  for (const key of ['tool_name', 'toolName'] as const) {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) {
      continue;
    }
    const val = payload[key];
    if (typeof val !== 'string') {
      return {
        ok: false,
        reason: `Blocked tool invocation: ${key} must be a string.`,
      };
    }
    if (val.trim().length > 0) {
      nonEmpty.push(val);
    }
  }
  const first = nonEmpty[0];
  const second = nonEmpty[1];
  if (
    first !== undefined &&
    second !== undefined &&
    first.trim().toLowerCase() !== second.trim().toLowerCase()
  ) {
    return {
      ok: false,
      reason: 'Blocked tool invocation: conflicting tool_name and toolName values.',
    };
  }
  return { ok: true, toolName: first };
}

function parseHookPayloadInputs(
  payload: Record<string, unknown>,
): { ok: true; inputs: Record<string, unknown>[] } | { ok: false; reason: string } {
  const fields: ReadonlyArray<readonly [string, boolean]> = [
    ['tool_input', false],
    ['input', false],
    ['toolArgs', true],
    ['tool_args', true],
  ];
  const inputs: Record<string, unknown>[] = [];
  for (const [fieldName, allowJsonString] of fields) {
    if (!Object.hasOwn(payload, fieldName) || payload[fieldName] === undefined) {
      continue;
    }
    const parsed = parseToolInputField(fieldName, payload[fieldName], allowJsonString);
    if (!parsed.ok) {
      return parsed;
    }
    inputs.push(parsed.value);
  }
  return { ok: true, inputs };
}

const SAFE_SHELL_ARG_REGEX = /^[^\s"'`$&|;<>()\\*?[\]{}~#!]+$/;

function shellQuoteArg(arg: string): string {
  if (SAFE_SHELL_ARG_REGEX.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/([\\"`$])/g, '\\$1')}"`;
}

function formatArgvCommand(args: readonly string[]): string {
  if (args.every((arg) => arg.trim().length === 0)) {
    return '';
  }
  return args.map(shellQuoteArg).join(' ');
}

function extractCommands(
  input: Record<string, unknown>,
  normalizedTool: string,
): { ok: true; commands: string[] } | { ok: false; reason: string } {
  const commands: string[] = [];
  for (const key of ['command', 'CommandLine', 'cmd', 'script'] as const) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) {
      continue;
    }
    const val = input[key];
    if (typeof val === 'string') {
      if (val.trim().length > 0) {
        commands.push(val);
      }
      continue;
    }
    if (Array.isArray(val)) {
      if (!val.every((entry): entry is string => typeof entry === 'string')) {
        return {
          ok: false,
          reason: `Blocked tool invocation: ${key} array must contain only strings.`,
        };
      }
      const formatted = formatArgvCommand(val);
      if (formatted.length > 0) {
        commands.push(formatted);
      }
      continue;
    }
    return {
      ok: false,
      reason: `Blocked tool invocation: ${key} must be a string or string array.`,
    };
  }

  if (normalizedTool === 'run_program' && Object.hasOwn(input, 'program') && input.program !== undefined) {
    if (typeof input.program !== 'string' || input.program.trim().length === 0) {
      return {
        ok: false,
        reason: 'Blocked tool invocation: run_program program must be a non-empty string.',
      };
    }
    let extraArgs: string[] = [];
    if (Object.hasOwn(input, 'args') && input.args !== undefined) {
      if (
        !Array.isArray(input.args) ||
        !input.args.every((entry): entry is string => typeof entry === 'string')
      ) {
        return {
          ok: false,
          reason: 'Blocked tool invocation: run_program args must be a string array.',
        };
      }
      extraArgs = input.args;
    }
    const formatted = formatArgvCommand([input.program, ...extraArgs]);
    if (formatted.length > 0) {
      commands.push(formatted);
    }
  }

  return { ok: true, commands };
}

export async function runHookPreTool(
  options: HookPreToolOptions = {},
): Promise<HookPreToolResult> {
  const rawCwd = path.resolve(options.cwd ?? process.cwd());
  const realCwd = await realpath(rawCwd).catch(() => rawCwd);
  const realRepoRoot = await resolveRepoRoot(realCwd);
  const protectedPaths = await loadProtectedPaths(realRepoRoot, realCwd);
  const protectedAncestors = buildProtectedAncestors(protectedPaths);

  let toolName = options.tool;
  const toolInputs: Record<string, unknown>[] = options.input ? [{ ...options.input }] : [];

  if (
    toolName === undefined &&
    options.path === undefined &&
    options.paths === undefined &&
    options.command === undefined &&
    options.input === undefined
  ) {
    const stdinText =
      options.stdinText !== undefined ? options.stdinText : await readOptionalStdin();
    if (stdinText !== undefined && stdinText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdinText);
      } catch {
        return toResult(
          'deny',
          'Blocked tool invocation: malformed or truncated JSON hook payload on stdin.',
        );
      }
      if (!isPlainObject(parsed)) {
        return toResult(
          'deny',
          'Blocked tool invocation: expected JSON object hook payload on stdin.',
        );
      }
      const parsedToolName = parsePayloadToolName(parsed);
      if (!parsedToolName.ok) {
        return toResult('deny', parsedToolName.reason);
      }
      toolName = parsedToolName.toolName;
      const parsedInputs = parseHookPayloadInputs(parsed);
      if (!parsedInputs.ok) {
        return toResult('deny', parsedInputs.reason);
      }
      toolInputs.push(...parsedInputs.inputs);
    }
  }

  const normalizedTool = toolName?.trim().toLowerCase() ?? '';
  const candidatePaths: string[] = [];
  const searchFields: string[] = [];
  const commands: string[] = [];
  if (options.command !== undefined && options.command.trim().length > 0) {
    commands.push(options.command);
  }
  for (const input of toolInputs) {
    candidatePaths.push(...extractStringPaths(input, normalizedTool));
    if (typeof input.url === 'string' && /^file:\/\//i.test(input.url.trim())) {
      candidatePaths.push(input.url);
    }
    searchFields.push(...extractSearchFields(input));
    const extractedCommands = extractCommands(input, normalizedTool);
    if (!extractedCommands.ok) {
      return toResult('deny', extractedCommands.reason);
    }
    commands.push(...extractedCommands.commands);
  }
  if (options.path) {
    candidatePaths.push(options.path);
  }
  if (options.paths) {
    candidatePaths.push(...options.paths);
  }

  // 1. Secret .env* check applies to EVERY tool (paths AND search/grep fields).
  for (const target of candidatePaths) {
    if (isForbiddenEnvPath(target)) {
      return toResult(
        'deny',
        `Blocked access to secret environment file "${target}" (.env.example is allowed).`,
      );
    }
    const envInPath = findForbiddenEnvRef(target);
    if (envInPath) {
      return toResult(
        'deny',
        `Blocked access matching secret environment pattern "${envInPath}" (.env.example is allowed).`,
      );
    }
  }
  for (const field of searchFields) {
    const envRef = findForbiddenEnvRef(field);
    if (envRef) {
      return toResult(
        'deny',
        `Blocked search/query referencing secret environment file "${envRef}" (.env.example is allowed).`,
      );
    }
  }

  // 2. Hardened shell/terminal safety checks.
  const isShellTool = SHELL_TOOL_NAMES.has(normalizedTool) || commands.length > 0;
  if (isShellTool && commands.length > 0) {
    for (const command of commands) {
      const shellDecision = await evaluateShellCommand(
        realCwd,
        realRepoRoot,
        command,
        protectedPaths,
        protectedAncestors,
      );
      if (shellDecision) {
        return shellDecision;
      }
    }
  }

  // 3. Strict read-only allow-list: ONLY known read-only tools with NO command may skip write checks.
  if (READ_ONLY_TOOL_NAMES.has(normalizedTool) && commands.length === 0) {
    return toResult('allow', `Read-only tool "${toolName ?? ''}" allowed.`);
  }

  // 4. Every non-read-only tool (including unknown/custom tools & patch tools) with any path is checked.
  const nonAddPatchPaths: string[] = [];
  for (const input of toolInputs) {
    nonAddPatchPaths.push(...extractNonAddPatchPaths(input, normalizedTool));
  }
  const nonAddPatchRelPaths = new Set<string>();
  for (const patchPath of nonAddPatchPaths) {
    const decodedPatch = decodeCandidatePath(patchPath);
    if (decodedPatch.length === 0) {
      continue;
    }
    const absPatch = path.isAbsolute(decodedPatch)
      ? path.resolve(decodedPatch)
      : path.resolve(realCwd, decodedPatch);
    const resolvedPatch = await resolveWithExistingParent(absPatch);
    const relPatchRaw = path.relative(realRepoRoot, resolvedPatch).replaceAll('\\', '/');
    if (
      relPatchRaw.length > 0 &&
      relPatchRaw !== '..' &&
      !relPatchRaw.startsWith('../') &&
      !path.isAbsolute(relPatchRaw)
    ) {
      nonAddPatchRelPaths.add(normalizeRepoPath(relPatchRaw));
    }
    const normalizedPatch = normalizeRepoPath(decodedPatch);
    if (normalizedPatch.length > 0) {
      nonAddPatchRelPaths.add(normalizedPatch);
    }
  }

  for (const target of candidatePaths) {
    const matched = await matchesAnyProtectedPath(
      realCwd,
      realRepoRoot,
      target,
      protectedPaths,
    );
    if (matched) {
      const allowedNewE2e = await isAllowedNewE2eTestCreation({
        realCwd,
        realRepoRoot,
        target,
        normalizedTool,
        protectedPaths,
        nonAddPatchRelPaths,
      });
      if (allowedNewE2e) {
        continue;
      }
      return toResult(
        'deny',
        `Blocked mutation of protected path "${target}" (matched "${matched}").`,
      );
    }
  }

  return toResult('allow', 'Tool invocation permitted by copilot-deliver preToolUse policy.');
}
