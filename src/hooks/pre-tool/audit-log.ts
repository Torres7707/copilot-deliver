import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { appendJsonlWithRotation, readCurrentGitBranch } from '../../core/diagnostics.js';
import {
  redactEnvDirectoryPrefixes,
  redactInlineSecrets,
  sanitizeEnvPath,
} from '../../core/redaction.js';
import { findForbiddenEnvRef, isForbiddenEnvPath } from './paths.js';
import type { HookPreToolResult, PreToolOutcomeDecision } from './types.js';

export interface PreToolAuditEntry {
  ts: string;
  decision: PreToolOutcomeDecision;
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

const MAX_COMMAND_LENGTH = 300;
const AUDIT_LOG_MAX_BYTES = 5 * 1024 * 1024;

export { sanitizeEnvPath };
export { readCurrentGitBranch };

function isSecretEnvDenial(
  decision: PreToolOutcomeDecision,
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
        const logPath = path.join(realRepoRoot, '.copilot-deliver', 'hooks', 'pre-tool.jsonl');
        await appendJsonlWithRotation(logPath, `${JSON.stringify(entry)}\n`, {
          maxBytes: AUDIT_LOG_MAX_BYTES,
        });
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
