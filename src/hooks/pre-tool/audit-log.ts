import { access, appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { decodeCandidatePath, findForbiddenEnvRef, isForbiddenEnvPath } from './paths.js';
import type { HookPreToolResult, PreToolDecision } from './types.js';

export interface PreToolAuditEntry {
  ts: string;
  decision: PreToolDecision;
  exitCode: number;
  tool: string;
  path?: string;
  command?: string;
  reason: string;
  branch?: string;
  cwd: string;
}

export interface BuildSanitizedAuditEntryParams {
  tool?: string;
  path?: string;
  command?: string;
  result: HookPreToolResult;
  branch?: string;
  cwd: string;
  ts?: string;
}

export interface RecordPreToolAuditParams {
  realCwd: string;
  realRepoRoot: string;
  tool?: string;
  path?: string;
  command?: string;
  result: HookPreToolResult;
}

const SAFE_ENV_BASENAME_REGEX = /^\.env(?:\.(?:\*|[A-Za-z0-9._-]+))?$/i;
const INLINE_SECRET_ASSIGNMENT_REGEX =
  /(\b[A-Za-z0-9_.-]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL)[A-Za-z0-9_.-]*\s*=\s*)(?:"(?:\\.|[^"\\])*"|'(?:[^']*)'|[^\s;&|"'`]+)/gi;
const BEARER_TOKEN_REGEX =
  /(\bBearer\s+)(?:"(?:\\.|[^"\\])*"|'(?:[^']*)'|[^\s;&|"'`]+)/gi;
const ENV_DIRECTORY_PREFIX_REGEX = /(?:[^\s"'`()]*[\\/])+(\.env(?:\*|\.[A-Za-z0-9._*-]+)?)/gi;
const QUOTED_ENV_PATH_REGEX =
  /(["'])(?:[^"'\r\n]*[\\/])+(\.env(?:\*|\.[A-Za-z0-9._*-]+)?)\1/gi;

const MAX_COMMAND_LENGTH = 300;

function redactInlineSecrets(value: string): string {
  INLINE_SECRET_ASSIGNMENT_REGEX.lastIndex = 0;
  BEARER_TOKEN_REGEX.lastIndex = 0;
  return value
    .replace(INLINE_SECRET_ASSIGNMENT_REGEX, '$1[REDACTED]')
    .replace(BEARER_TOKEN_REGEX, '$1[REDACTED]');
}

function sanitizeEnvBasename(basename: string): string {
  return SAFE_ENV_BASENAME_REGEX.test(basename)
    ? basename
    : '[redacted: secret .env path]';
}

export function sanitizeEnvPath(rawPath: string): string {
  const decoded = decodeCandidatePath(rawPath);
  const normalized = decoded.replaceAll('\\', '/');
  const basename = normalized.slice(normalized.lastIndexOf('/') + 1);
  return sanitizeEnvBasename(basename);
}

function redactEnvDirectoryPrefixes(reason: string): string {
  QUOTED_ENV_PATH_REGEX.lastIndex = 0;
  const withoutQuotedPrefixes = reason.replace(
    QUOTED_ENV_PATH_REGEX,
    (_match, quote: string, basename: string) =>
      `${quote}${sanitizeEnvBasename(basename)}${quote}`,
  );
  ENV_DIRECTORY_PREFIX_REGEX.lastIndex = 0;
  return withoutQuotedPrefixes.replace(
    ENV_DIRECTORY_PREFIX_REGEX,
    (_match, basename: string) => sanitizeEnvBasename(basename),
  );
}

function isSecretEnvDenial(
  decision: PreToolDecision,
  rawPath: string | undefined,
  rawCommand: string | undefined,
  reason: string,
): boolean {
  if (decision !== 'deny') {
    return false;
  }
  return (
    (rawPath !== undefined && isForbiddenEnvPath(rawPath)) ||
    (rawPath !== undefined && findForbiddenEnvRef(rawPath) !== null) ||
    (rawCommand !== undefined && findForbiddenEnvRef(rawCommand) !== null) ||
    /\.env\b/i.test(reason)
  );
}

export function buildSanitizedAuditEntry(
  params: BuildSanitizedAuditEntryParams,
): PreToolAuditEntry {
  const { result, cwd } = params;
  const rawPath = params.path;
  const rawCommand = params.command;
  const envSecretDenial = isSecretEnvDenial(
    result.decision,
    rawPath,
    rawCommand,
    result.reason,
  );

  let sanitizedPath = rawPath;
  let sanitizedCommand = rawCommand;
  let sanitizedReason = result.reason;

  if (envSecretDenial) {
    if (rawCommand !== undefined && rawCommand.length > 0) {
      sanitizedCommand = '[redacted: secret .env reference]';
    }
    if (rawPath !== undefined && rawPath.length > 0) {
      sanitizedPath = sanitizeEnvPath(rawPath);
      if (sanitizedReason.includes(rawPath)) {
        sanitizedReason = sanitizedReason.split(rawPath).join(sanitizedPath);
      }
    }
    sanitizedReason = redactEnvDirectoryPrefixes(sanitizedReason);
  }

  if (sanitizedCommand !== undefined) {
    sanitizedCommand = redactInlineSecrets(sanitizedCommand);
    if (sanitizedCommand.length > MAX_COMMAND_LENGTH) {
      sanitizedCommand = `${sanitizedCommand.slice(0, MAX_COMMAND_LENGTH - 3)}...`;
    }
  }
  sanitizedReason = redactInlineSecrets(sanitizedReason);
  if (!envSecretDenial && sanitizedPath !== undefined) {
    sanitizedPath = redactInlineSecrets(sanitizedPath);
  }

  return {
    ts: params.ts ?? new Date().toISOString(),
    decision: result.decision,
    exitCode: result.exitCode,
    tool: params.tool ?? '',
    ...(sanitizedPath !== undefined && sanitizedPath.length > 0
      ? { path: sanitizedPath }
      : {}),
    ...(sanitizedCommand !== undefined && sanitizedCommand.length > 0
      ? { command: sanitizedCommand }
      : {}),
    reason: sanitizedReason,
    ...(params.branch !== undefined && params.branch.length > 0
      ? { branch: params.branch }
      : {}),
    cwd,
  };
}

async function readHeadBranch(headPath: string): Promise<string | undefined> {
  try {
    const head = (await readFile(headPath, 'utf8')).trim();
    const prefix = 'ref: refs/heads/';
    if (head.startsWith(prefix)) {
      const branch = head.slice(prefix.length).trim();
      return branch.length > 0 ? branch : undefined;
    }
  } catch {
    // Swallow all errors and fall back to no branch metadata.
  }
  return undefined;
}

export async function readCurrentGitBranch(realRepoRoot: string): Promise<string | undefined> {
  try {
    const dotGitPath = path.join(realRepoRoot, '.git');
    const dotGitStat = await stat(dotGitPath);
    if (dotGitStat.isDirectory()) {
      return await readHeadBranch(path.join(dotGitPath, 'HEAD'));
    }
    if (dotGitStat.isFile()) {
      const content = await readFile(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content.trim());
      if (!match || !match[1]) {
        return undefined;
      }
      const gitDir = path.resolve(realRepoRoot, match[1].trim());
      return await readHeadBranch(path.join(gitDir, 'HEAD'));
    }
  } catch {
    // Swallow all errors and fall back to no branch metadata.
  }
  return undefined;
}

async function shouldWriteLocalAuditLog(realRepoRoot: string): Promise<boolean> {
  const rawValue = process.env.COPILOT_DELIVER_HOOK_LOG?.trim();
  const lowered = rawValue?.toLowerCase();
  if (lowered === '0' || lowered === 'false') {
    return false;
  }
  if (rawValue === '1') {
    return true;
  }
  try {
    await access(path.join(realRepoRoot, '.copilot-deliver.json'));
    return true;
  } catch {
    // Configuration file is absent.
  }
  try {
    const directoryStat = await stat(path.join(realRepoRoot, '.copilot-deliver'));
    if (directoryStat.isDirectory()) {
      return true;
    }
  } catch {
    // State directory is absent.
  }
  return false;
}

export async function recordPreToolAudit(params: RecordPreToolAuditParams): Promise<void> {
  try {
    const { realCwd, realRepoRoot, tool, path: rawPath, command: rawCommand, result } = params;
    const localEnabled = await shouldWriteLocalAuditLog(realRepoRoot);
    const rawWebhookUrl = process.env.COPILOT_DELIVER_DENY_WEBHOOK?.trim();
    const webhookUrl =
      result.decision === 'deny' &&
      rawWebhookUrl !== undefined &&
      /^https?:\/\//i.test(rawWebhookUrl)
        ? rawWebhookUrl
        : undefined;

    if (!localEnabled && webhookUrl === undefined) {
      return;
    }

    const branch = await readCurrentGitBranch(realRepoRoot);
    const entry = buildSanitizedAuditEntry({
      tool,
      path: rawPath,
      command: rawCommand,
      result,
      branch,
      cwd: realCwd,
    });

    if (localEnabled) {
      try {
        const hooksDir = path.join(realRepoRoot, '.copilot-deliver', 'hooks');
        await mkdir(hooksDir, { recursive: true });
        await appendFile(
          path.join(hooksDir, 'pre-tool.jsonl'),
          `${JSON.stringify(entry)}\n`,
          'utf8',
        );
      } catch {
        // Logging failures must never affect the hook decision.
      }
    }

    if (webhookUrl !== undefined) {
      try {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(entry),
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        // Network, timeout, and non-2xx failures are silently ignored.
      }
    }
  } catch {
    // Auditing must never affect the hook decision.
  }
}
