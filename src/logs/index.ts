import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import {
  readCurrentGitBranch,
  readJsonlEntries,
  resolveDiagnosticRoot,
} from '../core/diagnostics.js';
import {
  anonymizeHomePaths,
  redactSecrets,
  sanitizeDiagnosticObject,
} from '../core/redaction.js';

const PACKAGE_VERSION: string = (
  JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
).version;

export type LogsKind = 'cli' | 'errors' | 'hooks' | 'export';

export interface LogsOptions {
  cwd?: string;
  errors?: boolean;
  hooks?: boolean;
  limit?: number;
  json?: boolean;
  export?: boolean;
  output?: string;
}

export interface LogsResult {
  ok: true;
  kind: LogsKind;
  limit: number;
  entries: unknown[];
  report?: string;
  markdown?: string;
  outputPath?: string;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/).find((candidate) => candidate.trim().length > 0);
  return line ? line.trim() : '';
}

function escapeTableCell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/\r?\n/g, ' ').trim();
}

function clipCell(value: string, maxLength = 240): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 3)}...` : value;
}

function formatEntrySummary(entry: Record<string, unknown>): string {
  const summary = stringValue(entry.summary);
  if (summary.length > 0) {
    return summary;
  }
  const verdict = stringValue(entry.verdict);
  if (verdict.length > 0) {
    return `verdict=${verdict}`;
  }
  const error = stringValue(entry.error);
  if (error.length > 0) {
    return firstLine(error);
  }
  return '';
}

function formatErrorEntriesMarkdown(entries: readonly unknown[]): string {
  if (entries.length === 0) {
    return 'No error entries recorded.';
  }
  const blocks: string[] = [];
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    const ts = stringValue(entry.ts) || 'unknown time';
    const event = stringValue(entry.event) || 'unknown';
    const level = stringValue(entry.level) || 'error';
    const command = stringValue(entry.command);
    const exitCode = numberValue(entry.exitCode);
    const meta = [
      `level=${level}`,
      ...(command.length > 0 ? [`command=${command}`] : []),
      ...(exitCode !== undefined ? [`exitCode=${exitCode}`] : []),
    ].join(', ');
    const lines = [`- **${ts}** \`${event}\` (${meta})`];
    const summary = stringValue(entry.summary);
    if (summary.length > 0) {
      lines.push(`  - Summary: ${summary}`);
    }
    const error = stringValue(entry.error);
    if (error.length > 0) {
      lines.push('  - Error:');
      lines.push('    ```text');
      for (const errorLine of error.split(/\r?\n/)) {
        lines.push(`    ${errorLine}`);
      }
      lines.push('    ```');
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n');
}

function formatCliTimelineMarkdown(entries: readonly unknown[]): string {
  if (entries.length === 0) {
    return 'No CLI log entries recorded.';
  }
  const rows = [
    '| Time | Level | Event | Command | Exit | Duration (ms) | Summary |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    const exitCode = numberValue(entry.exitCode);
    const durationMs = numberValue(entry.durationMs);
    rows.push(
      `| ${escapeTableCell(stringValue(entry.ts))} | ${escapeTableCell(
        stringValue(entry.level),
      )} | ${escapeTableCell(stringValue(entry.event))} | ${escapeTableCell(
        stringValue(entry.command),
      )} | ${exitCode !== undefined ? String(exitCode) : ''} | ${
        durationMs !== undefined ? String(durationMs) : ''
      } | ${escapeTableCell(clipCell(formatEntrySummary(entry)))} |`,
    );
  }
  return rows.join('\n');
}

function formatHookEntriesMarkdown(entries: readonly unknown[]): string {
  if (entries.length === 0) {
    return 'No hook interceptions recorded.';
  }
  const deniedCount = entries.filter((rawEntry) => {
    const decision = stringValue(asRecord(rawEntry).decision).toLowerCase();
    return decision === 'deny';
  }).length;
  const rows = [
    `Denied: ${deniedCount} of ${entries.length} hook decisions.`,
    '',
    '| Time | Decision | Tool | Target | Reason |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    const decision = stringValue(entry.decision) || 'unknown';
    const highlightedDecision =
      decision.toLowerCase() === 'deny' ? '**DENY** (deny)' : decision;
    const target = stringValue(entry.path) || stringValue(entry.command);
    rows.push(
      `| ${escapeTableCell(stringValue(entry.ts))} | ${escapeTableCell(
        highlightedDecision,
      )} | ${escapeTableCell(stringValue(entry.tool))} | ${escapeTableCell(
        clipCell(target),
      )} | ${escapeTableCell(clipCell(stringValue(entry.reason)))} |`,
    );
  }
  return rows.join('\n');
}

async function buildConfigurationSummary(root: string): Promise<string> {
  const configPath = path.join(root, '.copilot-deliver.json');
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (err) {
    if (isEnoent(err)) {
      return 'No `.copilot-deliver.json` configuration file found.';
    }
    const message = err instanceof Error ? err.message : String(err);
    return `Configuration file could not be read: ${redactSecrets(message)}`;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Configuration file could not be parsed: ${redactSecrets(message)}`;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'Configuration file is not a JSON object.';
  }

  const record = parsed as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const key of [
    'version',
    'mode',
    'protectedPaths',
    'commands',
    'contract',
    'evidence',
    'runner',
    'workspace',
  ]) {
    if (key in record) {
      safe[key] = record[key];
    }
  }
  const sanitized = sanitizeDiagnosticObject(safe);
  return ['```json', JSON.stringify(sanitized, null, 2), '```'].join('\n');
}

interface BuildReportParams {
  root: string;
  cwd: string;
  limit: number;
  errors: readonly unknown[];
  cli: readonly unknown[];
  hooks: readonly unknown[];
}

async function buildDiagnosticReport(params: BuildReportParams): Promise<string> {
  const branch = (await readCurrentGitBranch(params.root)) ?? 'unknown';
  const configSummary = await buildConfigurationSummary(params.root);
  const lines = [
    '# copilot-deliver Diagnostic Report',
    '',
    '## Environment',
    '',
    `- Version: ${PACKAGE_VERSION}`,
    `- Node: ${process.version}`,
    `- Platform: ${process.platform} (${process.arch})`,
    `- Branch: ${branch}`,
    `- Working directory: ${anonymizeHomePaths(params.cwd)}`,
    `- Generated at: ${new Date().toISOString()}`,
    '',
    '## Configuration Summary',
    '',
    configSummary,
    '',
    '## Recent Errors',
    '',
    `_Source: \`.copilot-deliver/logs/errors.jsonl\` (last ${params.limit} entries)._`,
    '',
    formatErrorEntriesMarkdown(params.errors),
    '',
    '## Recent CLI Timeline',
    '',
    `_Source: \`.copilot-deliver/logs/cli.jsonl\` (last ${params.limit} entries)._`,
    '',
    formatCliTimelineMarkdown(params.cli),
    '',
    '## Recent Hook Interceptions',
    '',
    `_Source: \`.copilot-deliver/hooks/pre-tool.jsonl\` (last ${params.limit} entries)._`,
    '',
    formatHookEntriesMarkdown(params.hooks),
    '',
  ];
  return lines.join('\n');
}

export function formatLogsText(kind: LogsKind, entries: readonly unknown[]): string {
  if (entries.length === 0) {
    return `No ${kind} log entries found.\n`;
  }
  const lines: string[] = [];
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    const ts = stringValue(entry.ts);
    if (kind === 'hooks') {
      const parts = [
        ts,
        stringValue(entry.decision),
        `tool=${stringValue(entry.tool)}`,
      ];
      const entryPath = stringValue(entry.path);
      if (entryPath.length > 0) {
        parts.push(`path=${entryPath}`);
      }
      const command = stringValue(entry.command);
      if (command.length > 0) {
        parts.push(`command=${command}`);
      }
      const reason = stringValue(entry.reason);
      if (reason.length > 0) {
        parts.push(`reason=${reason}`);
      }
      lines.push(parts.join(' '));
      continue;
    }
    const parts = [
      ts,
      `[${stringValue(entry.level)}]`,
      stringValue(entry.event),
    ];
    const command = stringValue(entry.command);
    if (command.length > 0) {
      parts.push(`command=${command}`);
    }
    const exitCode = numberValue(entry.exitCode);
    if (exitCode !== undefined) {
      parts.push(`exitCode=${exitCode}`);
    }
    const summary = formatEntrySummary(entry);
    if (summary.length > 0) {
      parts.push(summary);
    }
    if (kind === 'errors') {
      const error = stringValue(entry.error);
      if (error.length > 0) {
        const line = firstLine(error);
        if (line.length > 0 && line !== summary) {
          parts.push(`error=${line}`);
        }
      }
    }
    lines.push(parts.join(' '));
  }
  return `${lines.join('\n')}\n`;
}

async function writeLogsOutput(
  output: string,
  cwd: string,
  content: string,
): Promise<string> {
  const outputPath = path.resolve(cwd, output);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, content, 'utf8');
  return outputPath;
}

export async function runLogs(options: LogsOptions = {}): Promise<LogsResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const limit = options.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ConfigError(
      `Invalid --limit value "${String(options.limit)}". Expected a positive integer.`,
    );
  }
  const isExport = Boolean(options.export);
  if (options.errors && options.hooks && !isExport) {
    throw new ConfigError(
      'Cannot combine --errors and --hooks; choose one log stream or use --export.',
    );
  }

  const root = await resolveDiagnosticRoot(cwd);
  const logsDir = path.join(root, '.copilot-deliver', 'logs');
  const cliPath = path.join(logsDir, 'cli.jsonl');
  const errorsPath = path.join(logsDir, 'errors.jsonl');
  const hooksPath = path.join(root, '.copilot-deliver', 'hooks', 'pre-tool.jsonl');

  if (isExport) {
    const [errors, cli, hooks] = await Promise.all([
      readJsonlEntries<unknown>(errorsPath, limit),
      readJsonlEntries<unknown>(cliPath, limit),
      readJsonlEntries<unknown>(hooksPath, limit),
    ]);
    const markdown = anonymizeHomePaths(
      redactSecrets(
        await buildDiagnosticReport({
          root,
          cwd,
          limit,
          errors,
          cli,
          hooks,
        }),
      ),
    );
    const result: LogsResult = {
      ok: true,
      kind: 'export',
      limit,
      entries: [],
      report: markdown,
      markdown,
    };
    if (options.output) {
      result.outputPath = await writeLogsOutput(options.output, cwd, markdown);
    }
    return result;
  }

  const kind: LogsKind = options.errors ? 'errors' : options.hooks ? 'hooks' : 'cli';
  const entryPath = kind === 'errors' ? errorsPath : kind === 'hooks' ? hooksPath : cliPath;
  const entries = await readJsonlEntries<unknown>(entryPath, limit);
  const result: LogsResult = { ok: true, kind, limit, entries };
  if (options.output) {
    const content = options.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatLogsText(kind, entries);
    result.outputPath = await writeLogsOutput(options.output, cwd, content);
  }
  return result;
}
