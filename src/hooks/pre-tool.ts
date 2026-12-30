import { access } from 'node:fs/promises';
import path from 'node:path';
import { matchesPathPattern, normalizeRepoPath } from '../audit/protected-paths.js';
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_PROTECTED_PATHS,
  loadConfig,
} from '../core/config.js';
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

const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'readfile',
  'view_file',
  'get_file',
  'search',
  'grep',
  'grep_search',
  'find_files',
  'list_dir',
  'list_files',
  'glob',
  'codebase_search',
  'semantic_search',
  'file_search',
  'text_search',
]);

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'shell',
  'bash',
  'sh',
  'terminal',
  'run_command',
  'run_in_terminal',
  'execute',
  'exec',
  'command',
  'runshellcommand',
]);

const WRITE_TOOL_PATTERN =
  /(write|edit|create|delete|remove|patch|replace|insert|rename|move|unlink|modify|append|apply_patch)/i;

const ENV_BASENAME_REGEX = /^\.env(?:\..+)?$/i;
const ENV_TOKEN_IN_CMD_REGEX = /(?:^|[\s"'`=:(/\\])(\.env(?:\.[A-Za-z0-9._-]+)?)(?=$|[\s"'`):;,&|<>])/gi;
const GIT_PUSH_REGEX = /\bgit(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+push\b/i;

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

function toResult(decision: PreToolDecision, reason: string): HookPreToolResult {
  const allowed = decision === 'allow';
  return {
    ok: allowed,
    exitCode: allowed ? 0 : 2,
    decision,
    reason,
    output: buildOutput(decision, reason),
  };
}

async function loadProtectedPaths(cwd: string): Promise<string[]> {
  const merged = new Set<string>(ALWAYS_PROTECTED_PATHS);
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  let loadedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS;

  try {
    await access(configPath);
    const config = await loadConfig(cwd);
    loadedPaths = config.protectedPaths;
  } catch (err) {
    if (!isEnoent(err)) {
      loadedPaths = DEFAULT_PROTECTED_PATHS;
    }
  }

  for (const entry of loadedPaths) {
    merged.add(entry);
  }
  return [...merged];
}

function toRepoRelativePath(cwd: string, rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (trimmed.length === 0) {
    return '';
  }
  if (path.isAbsolute(trimmed)) {
    const rel = path.relative(cwd, trimmed);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return normalizeRepoPath(rel);
    }
  }
  return normalizeRepoPath(trimmed);
}

export function isForbiddenEnvPath(rawPath: string): boolean {
  const normalized = rawPath.trim().replace(/^['"]|['"]$/g, '').replaceAll('\\', '/');
  if (normalized.length === 0) {
    return false;
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (ENV_BASENAME_REGEX.test(segment) && segment.toLowerCase() !== '.env.example') {
      return true;
    }
  }
  return false;
}

function findForbiddenEnvInCommand(command: string): string | null {
  ENV_TOKEN_IN_CMD_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENV_TOKEN_IN_CMD_REGEX.exec(command)) !== null) {
    const token = match[1];
    if (token && token.toLowerCase() !== '.env.example') {
      return token;
    }
  }
  return null;
}

function matchesAnyProtectedPath(
  cwd: string,
  rawPath: string,
  protectedPaths: readonly string[],
): string | null {
  const candidate = toRepoRelativePath(cwd, rawPath);
  if (candidate.length === 0) {
    return null;
  }
  for (const pattern of protectedPaths) {
    if (matchesPathPattern(candidate, pattern)) {
      return pattern;
    }
  }
  return null;
}

function splitShellSegments(command: string): string[] {
  return command
    .split(/(?:&&|\|\||;|\||\r?\n)+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(segment)) !== null) {
    const value = match[1] ?? match[2] ?? match[3];
    if (value !== undefined) {
      tokens.push(value);
    }
  }
  return tokens;
}

function isRecursiveForceRm(tokens: readonly string[]): boolean {
  const cmd = tokens[0]?.toLowerCase();
  if (cmd !== 'rm') {
    return false;
  }
  let hasRecursive = false;
  let hasForce = false;
  for (const token of tokens.slice(1)) {
    if (token === '--') {
      break;
    }
    if (!token.startsWith('-')) {
      continue;
    }
    if (token === '--recursive') {
      hasRecursive = true;
    } else if (token === '--force') {
      hasForce = true;
    } else if (!token.startsWith('--')) {
      const flags = token.slice(1);
      if (flags.includes('r') || flags.includes('R')) {
        hasRecursive = true;
      }
      if (flags.includes('f')) {
        hasForce = true;
      }
    }
  }
  return hasRecursive && hasForce;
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

function evaluateShellCommand(
  cwd: string,
  command: string,
  protectedPaths: readonly string[],
): HookPreToolResult | null {
  const forbiddenEnv = findForbiddenEnvInCommand(command);
  if (forbiddenEnv) {
    return toResult(
      'deny',
      `Blocked shell access to secret environment file "${forbiddenEnv}" (.env.example is allowed).`,
    );
  }

  if (GIT_PUSH_REGEX.test(command)) {
    return toResult(
      'deny',
      'Blocked "git push" inside agent tool execution. Pushing requires human review or explicit runner handling.',
    );
  }

  const segments = splitShellSegments(command);
  for (const segment of segments) {
    const tokens = tokenizeShellSegment(segment);
    if (tokens.length === 0) {
      continue;
    }

    if (isRecursiveForceRm(tokens)) {
      const targets = tokens.slice(1).filter((t) => !t.startsWith('-') && t !== '--');
      for (const target of targets) {
        if (isDangerousRmTarget(target)) {
          return toResult('deny', `Blocked destructive "rm -rf" targeting "${target}".`);
        }
        const matched = matchesAnyProtectedPath(cwd, target, protectedPaths);
        if (matched) {
          return toResult(
            'deny',
            `Blocked destructive "rm -rf" targeting protected path "${target}" (matched "${matched}").`,
          );
        }
      }
    }

    // Check output redirection (>, >>) into a protected path.
    const redirectRegex = /(?:>>?)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))/g;
    let redirMatch: RegExpExecArray | null;
    while ((redirMatch = redirectRegex.exec(segment)) !== null) {
      const target = redirMatch[1] ?? redirMatch[2] ?? redirMatch[3];
      if (!target) {
        continue;
      }
      if (isForbiddenEnvPath(target)) {
        return toResult('deny', `Blocked shell redirect targeting "${target}".`);
      }
      const matched = matchesAnyProtectedPath(cwd, target, protectedPaths);
      if (matched) {
        return toResult(
          'deny',
          `Blocked shell redirect modifying protected path "${target}" (matched "${matched}").`,
        );
      }
    }

    const cmd = (tokens[0] ?? '').toLowerCase();
    const args = tokens.slice(1);
    const nonFlagArgs = args.filter((token) => !token.startsWith('-') && token !== '--');

    if (
      cmd === 'tee' ||
      cmd === 'rm' ||
      cmd === 'mv' ||
      cmd === 'cp' ||
      cmd === 'chmod' ||
      cmd === 'chown' ||
      cmd === 'touch' ||
      cmd === 'truncate'
    ) {
      for (const arg of nonFlagArgs) {
        const matched = matchesAnyProtectedPath(cwd, arg, protectedPaths);
        if (matched) {
          return toResult(
            'deny',
            `Blocked shell command "${cmd}" targeting protected path "${arg}" (matched "${matched}").`,
          );
        }
      }
    }

    if (
      (cmd === 'sed' || cmd === 'perl') &&
      args.some((token) => token === '-i' || token.startsWith('-i') || token === '--in-place')
    ) {
      for (const arg of nonFlagArgs) {
        const matched = matchesAnyProtectedPath(cwd, arg, protectedPaths);
        if (matched) {
          return toResult(
            'deny',
            `Blocked in-place "${cmd} -i" modifying protected path "${arg}" (matched "${matched}").`,
          );
        }
      }
    }

    if (
      cmd === 'git' &&
      (args[0] === 'restore' || (args[0] === 'checkout' && args.includes('--')))
    ) {
      for (const arg of nonFlagArgs.slice(1)) {
        const matched = matchesAnyProtectedPath(cwd, arg, protectedPaths);
        if (matched) {
          return toResult(
            'deny',
            `Blocked "git ${args[0]}" modifying protected path "${arg}" (matched "${matched}").`,
          );
        }
      }
    }
  }

  return null;
}

function extractStringPaths(input: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of ['path', 'filePath', 'file_path', 'target_file', 'TargetFile', 'file']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      paths.push(val);
    }
  }
  const filesVal = input.files;
  if (Array.isArray(filesVal)) {
    for (const entry of filesVal) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        paths.push(entry);
      } else if (typeof entry === 'object' && entry !== null) {
        const record = entry as Record<string, unknown>;
        for (const key of ['path', 'filePath', 'file_path', 'target_file']) {
          const val = record[key];
          if (typeof val === 'string' && val.trim().length > 0) {
            paths.push(val);
          }
        }
      }
    }
  }
  return paths;
}

function extractCommand(input: Record<string, unknown>): string | undefined {
  for (const key of ['command', 'CommandLine', 'cmd', 'script']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return undefined;
}

export async function runHookPreTool(
  options: HookPreToolOptions = {},
): Promise<HookPreToolResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const protectedPaths = await loadProtectedPaths(cwd);

  let toolName = options.tool;
  let toolInput: Record<string, unknown> = options.input ? { ...options.input } : {};

  if (
    toolName === undefined &&
    options.path === undefined &&
    options.paths === undefined &&
    options.command === undefined &&
    options.input === undefined
  ) {
    const stdinText =
      options.stdinText !== undefined ? options.stdinText : await readOptionalStdin();
    if (stdinText) {
      try {
        const parsed = JSON.parse(stdinText) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const payload = parsed as Record<string, unknown>;
          if (typeof payload.tool_name === 'string') {
            toolName = payload.tool_name;
          } else if (typeof payload.toolName === 'string') {
            toolName = payload.toolName;
          }
          const nested = payload.tool_input ?? payload.input;
          if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
            toolInput = { ...(nested as Record<string, unknown>) };
          }
        }
      } catch {
        // Malformed hook stdin falls through cleanly as allow.
      }
    }
  }

  const candidatePaths = [...extractStringPaths(toolInput)];
  if (options.path) {
    candidatePaths.push(options.path);
  }
  if (options.paths) {
    candidatePaths.push(...options.paths);
  }
  const command = options.command ?? extractCommand(toolInput);
  const normalizedTool = toolName?.trim().toLowerCase() ?? '';

  // 1. Secret .env* check applies to EVERY tool (read, search, write, or shell).
  for (const target of candidatePaths) {
    if (isForbiddenEnvPath(target)) {
      return toResult(
        'deny',
        `Blocked access to secret environment file "${target}" (.env.example is allowed).`,
      );
    }
  }

  // 2. Shell/terminal safety checks.
  const isShellTool = SHELL_TOOL_NAMES.has(normalizedTool) || command !== undefined;
  if (isShellTool && command !== undefined) {
    const shellDecision = evaluateShellCommand(cwd, command, protectedPaths);
    if (shellDecision) {
      return shellDecision;
    }
  }

  // 3. Explicit read-only tools are allowed on non-.env paths.
  if (READ_ONLY_TOOL_NAMES.has(normalizedTool)) {
    return toResult('allow', `Read-only tool "${toolName ?? ''}" allowed.`);
  }

  // 4. Write/edit/create/delete/patch tools (or untyped path calls) cannot touch protected paths.
  const isWriteLike =
    WRITE_TOOL_PATTERN.test(normalizedTool) ||
    (normalizedTool.length === 0 && candidatePaths.length > 0);
  if (isWriteLike) {
    for (const target of candidatePaths) {
      const matched = matchesAnyProtectedPath(cwd, target, protectedPaths);
      if (matched) {
        return toResult(
          'deny',
          `Blocked mutation of protected path "${target}" (matched "${matched}").`,
        );
      }
    }
  }

  return toResult('allow', 'Tool invocation permitted by copilot-deliver preToolUse policy.');
}
