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
  'schemas/',
  'scripts/verify.sh',
  '.copilot-deliver.json',
  'docs/specs/',
];

const ALWAYS_PROTECTED_ANCESTORS: readonly string[] = [
  '.github',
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
]);

const SAFE_GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'diff',
  'status',
  'log',
  'show',
]);

const SAFE_DELIVERY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'verify',
  'audit',
  'evidence',
  'checkpoint',
  'doctor',
]);

const SHELL_MUTATORS_OR_INTERPRETERS: ReadonlySet<string> = new Set([
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'sh',
  'bash',
  'zsh',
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
const SHELL_REDIRECT_REGEX = /(?:^|[\s])(?:[0-9]&|&)?(?:>>?|\|>|>\|)/;
const SHELL_CHAIN_OR_SUBSHELL_REGEX = /(?:&&|\|\||;|\||`|\$\(|\r?\n)/;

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

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  const regex = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(segment)) !== null) {
    const value =
      match[1] !== undefined
        ? match[1].replace(/\\(["\\$`])/g, '$1')
        : (match[2] ?? match[3]);
    if (value !== undefined) {
      tokens.push(value);
    }
  }
  return tokens;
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

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command.charAt(i);
    const next = command.charAt(i + 1);
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (current.trim().length > 0) {
          segments.push(current.trim());
        }
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
        if (current.trim().length > 0) {
          segments.push(current.trim());
        }
        current = '';
        continue;
      }
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current.trim());
  }
  return segments;
}

function extractCommandBasename(token: string): string {
  const stripped = token.replace(/^['"]|['"]$/g, '').replaceAll('\\', '/');
  return path.posix.basename(stripped).toLowerCase();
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

  // Skip leading git global flags (-C <dir>, -c <k=v>, --git-dir <dir>, etc.)
  let idx = gitIndex + 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || !tok.startsWith('-')) {
      break;
    }
    if (
      tok === '-C' ||
      tok === '-c' ||
      tok === '--git-dir' ||
      tok === '--work-tree' ||
      tok === '--namespace'
    ) {
      idx += 2;
      continue;
    }
    idx += 1;
  }

  const subcommand = tokens[idx]?.toLowerCase();
  const rest = tokens.slice(idx + 1);
  if (!subcommand) {
    return null;
  }

  if (subcommand === 'push') {
    return 'Blocked "git push" inside agent tool execution.';
  }
  if (subcommand === 'reset' && rest.includes('--hard')) {
    return 'Blocked destructive "git reset --hard" inside agent tool execution.';
  }
  if (
    subcommand === 'branch' &&
    rest.some((arg) => arg === '-f' || arg === '--force' || arg === '-D')
  ) {
    return 'Blocked destructive "git branch -f/-D" inside agent tool execution.';
  }
  if (subcommand === 'apply') {
    return 'Blocked "git apply" inside agent tool execution.';
  }
  if (
    subcommand === 'stash' &&
    rest.length > 0 &&
    (rest[0] === 'pop' || rest[0] === 'drop' || rest[0] === 'clear')
  ) {
    return `Blocked destructive "git stash ${rest[0]}" inside agent tool execution.`;
  }

  return null;
}

function getGitSubcommand(tokens: readonly string[]): string | null {
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || !tok.startsWith('-')) {
      break;
    }
    if (
      tok === '-C' ||
      tok === '-c' ||
      tok === '--git-dir' ||
      tok === '--work-tree' ||
      tok === '--namespace'
    ) {
      idx += 2;
      continue;
    }
    idx += 1;
  }
  return tokens[idx]?.toLowerCase() ?? null;
}

function extractShellPathTokens(command: string, realCwd: string): string[] {
  const rawTokens = command
    .split(/[\s"'`=(),;&|<>]+/)
    .map((part) => stripShellPathPrefixes(part, realCwd))
    .filter((part) => part.length > 0);
  const expanded = new Set<string>(rawTokens);
  for (const token of tokenizeShellSegment(command)) {
    const cleaned = stripShellPathPrefixes(token, realCwd);
    if (cleaned.length > 0) {
      expanded.add(cleaned);
    }
  }
  return [...expanded];
}

function isSimpleAllowedCommandForProtectedPath(tokens: readonly string[]): boolean {
  const first = tokens[0];
  if (!first) {
    return false;
  }
  const base = extractCommandBasename(first);
  if (SHELL_MUTATORS_OR_INTERPRETERS.has(base)) {
    return false;
  }
  if (SIMPLE_READ_COMMANDS.has(base)) {
    return true;
  }
  if (base === 'git') {
    const sub = getGitSubcommand(tokens);
    return sub !== null && SAFE_GIT_READ_SUBCOMMANDS.has(sub);
  }
  if (base === 'copilot-deliver') {
    const sub = tokens[1]?.toLowerCase();
    return sub !== undefined && SAFE_DELIVERY_SUBCOMMANDS.has(sub);
  }
  const normalizedFirst = normalizeRepoPath(first);
  if (normalizedFirst === 'scripts/verify.sh') {
    return true;
  }
  return false;
}

async function evaluateShellCommand(
  realCwd: string,
  realRepoRoot: string,
  command: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
  depth = 0,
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

  const hasRedirect = SHELL_REDIRECT_REGEX.test(command);
  const hasChainOrSubshell = SHELL_CHAIN_OR_SUBSHELL_REGEX.test(command);
  const segments = splitShellSegments(command);

  for (const segment of segments) {
    const tokens = tokenizeShellSegment(segment);
    if (tokens.length === 0) {
      continue;
    }

    const baseCmd = extractCommandBasename(tokens[0] ?? '');

    // Recursively inspect nested shell invocations (`sh -c "..."`, `bash -lc '...'`, etc.).
    if (baseCmd === 'sh' || baseCmd === 'bash' || baseCmd === 'zsh') {
      const cIdx = tokens.findIndex((tok, i) => i > 0 && /^-[a-z]*c$/i.test(tok));
      const inner = cIdx !== -1 ? tokens[cIdx + 1] : undefined;
      if (inner !== undefined) {
        const nestedDecision = await evaluateShellCommand(
          realCwd,
          realRepoRoot,
          inner,
          protectedPaths,
          protectedAncestors,
          depth + 1,
        );
        if (nestedDecision) {
          return nestedDecision;
        }
      }
    }

    const gitDanger = checkDangerousGitCommand(tokens);
    if (gitDanger) {
      return toResult('deny', gitDanger);
    }

    if (baseCmd === 'rm') {
      const { recursive, force } = isDangerousRmFlags(tokens);
      const targets = tokens
        .slice(1)
        .filter((t) => !t.startsWith('-') && t !== '--')
        .map((t) => stripShellPathPrefixes(t, realCwd));
      for (const target of targets) {
        if ((recursive || force) && isDangerousRmTarget(target)) {
          return toResult('deny', `Blocked destructive "rm" targeting "${target}".`);
        }
        const matched = await matchesProtectedOrAncestor(
          realCwd,
          realRepoRoot,
          target,
          protectedPaths,
          protectedAncestors,
        );
        if (matched) {
          return toResult(
            'deny',
            `Blocked "rm" targeting protected path or ancestor "${target}" (matched "${matched}").`,
          );
        }
      }
    }

    // Check output redirection into protected paths or .env*.
    const redirectRegex = /(?:>>?|\|>|>\|)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))/g;
    let redirMatch: RegExpExecArray | null;
    while ((redirMatch = redirectRegex.exec(segment)) !== null) {
      const rawTarget = redirMatch[1] ?? redirMatch[2] ?? redirMatch[3];
      if (!rawTarget) {
        continue;
      }
      const target = stripShellPathPrefixes(rawTarget, realCwd);
      if (isForbiddenEnvPath(target)) {
        return toResult('deny', `Blocked shell redirect targeting "${target}".`);
      }
      const matched = await matchesProtectedOrAncestor(
        realCwd,
        realRepoRoot,
        target,
        protectedPaths,
        protectedAncestors,
      );
      if (matched) {
        return toResult(
          'deny',
          `Blocked shell redirect modifying protected path "${target}" (matched "${matched}").`,
        );
      }
    }

    // Allow-list enforcement when a shell segment touches any protected path token.
    const segmentTokens = extractShellPathTokens(segment, realCwd);
    let referencedProtected: string | null = null;
    for (const candidate of segmentTokens) {
      const matched = await matchesAnyProtectedPath(
        realCwd,
        realRepoRoot,
        candidate,
        protectedPaths,
      );
      if (matched) {
        referencedProtected = `${candidate} (matched "${matched}")`;
        break;
      }
    }

    if (referencedProtected) {
      const simpleAllowed =
        !hasRedirect &&
        !hasChainOrSubshell &&
        isSimpleAllowedCommandForProtectedPath(tokens);
      if (!simpleAllowed) {
        return toResult(
          'deny',
          `Blocked shell command referencing protected path ${referencedProtected}. Only simple read-only commands or direct copilot-deliver/verify invocations without redirection or chaining are allowed.`,
        );
      }
    }

    // Also block mutating commands/interpreters targeting protected ancestor directories directly.
    if (SHELL_MUTATORS_OR_INTERPRETERS.has(baseCmd)) {
      for (const candidate of segmentTokens.slice(1)) {
        const matched = await matchesProtectedOrAncestor(
          realCwd,
          realRepoRoot,
          candidate,
          protectedPaths,
          protectedAncestors,
        );
        if (matched && !hasSimpleReadFlagOnly(baseCmd, tokens)) {
          return toResult(
            'deny',
            `Blocked "${baseCmd}" targeting protected path or ancestor "${candidate}" (matched "${matched}").`,
          );
        }
      }
    }
  }

  return null;
}

function hasSimpleReadFlagOnly(baseCmd: string, tokens: readonly string[]): boolean {
  if (baseCmd === 'cp' && tokens.length >= 3) {
    return false;
  }
  return false;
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
    searchFields.push(...extractSearchFields(input));
    const extractedCommands = extractCommands(input);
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
