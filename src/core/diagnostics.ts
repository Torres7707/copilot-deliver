import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import {
  access,
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import {
  formatRedactedError,
  redactSecrets,
  sanitizeArgv,
} from './redaction.js';

export const DIAGNOSTIC_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DIAGNOSTIC_ERROR_HINT =
  'Diagnostic log saved to .copilot-deliver/logs/errors.jsonl; run "copilot-deliver logs --export" to generate a redacted issue report.';

const PACKAGE_VERSION: string = (() => {
  try {
    return (
      JSON.parse(
        readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
      ) as { version: string }
    ).version;
  } catch {
    return '0.0.0';
  }
})();

export type DiagnosticLogLevel = 'info' | 'warn' | 'error';

export interface DiagnosticLogEntry {
  ts: string;
  level: DiagnosticLogLevel;
  event: string;
  command: string;
  argv: string[];
  exitCode?: number;
  durationMs?: number;
  version: string;
  nodeVersion: string;
  platform: string;
  branch?: string;
  runId?: string;
  stage?: string;
  summary?: string;
  error?: string;
  errorFingerprint?: string;
  round?: number;
  sameErrorCount?: number;
  failedGates?: string[];
  verdict?: string;
}

export interface DiagnosticEventInput {
  cwd?: string;
  root?: string;
  repoRoot?: string;
  logDir?: string;
  level?: DiagnosticLogLevel;
  event: string;
  command?: string;
  argv?: readonly string[];
  exitCode?: number;
  durationMs?: number;
  branch?: string;
  runId?: string;
  stage?: string;
  summary?: string;
  error?: unknown;
  errorFingerprint?: string;
  round?: number;
  sameErrorCount?: number;
  failedGates?: readonly string[];
  verdict?: string;
  ts?: string;
  maxBytes?: number;
}

export interface DiagnosticRecordResult {
  written: boolean;
  errorWritten: boolean;
}

export interface AppendJsonlOptions {
  maxBytes?: number;
}

const ERROR_MIRROR_EVENTS: ReadonlySet<string> = new Set([
  'uncaught',
  'cli.error',
  'stage.failed',
  'breaker.tripped',
  'checkpoint.failed',
  'watch.error',
  'hook-stop.error',
]);

const DIAGNOSTIC_RECORDED_SYMBOL = Symbol.for('copilot-deliver.diagnostic-error-recorded');

export function markDiagnosticErrorRecorded(err: unknown): void {
  if (err !== null && typeof err === 'object') {
    try {
      (err as Record<symbol, unknown>)[DIAGNOSTIC_RECORDED_SYMBOL] = true;
    } catch {
      // Ignore frozen or non-extensible error objects.
    }
  }
}

export function isDiagnosticErrorRecorded(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  try {
    return (err as Record<symbol, unknown>)[DIAGNOSTIC_RECORDED_SYMBOL] === true;
  } catch {
    return false;
  }
}

function resolveMaxBytes(options?: AppendJsonlOptions | number): number {
  if (typeof options === 'number') {
    return Number.isFinite(options) && options > 0 ? options : DIAGNOSTIC_LOG_MAX_BYTES;
  }
  const value = options?.maxBytes;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DIAGNOSTIC_LOG_MAX_BYTES;
}

function formatJsonlLine(line: unknown): string {
  const raw = typeof line === 'string' ? line : JSON.stringify(line);
  const text = typeof raw === 'string' ? raw : String(line);
  return text.endsWith('\n') ? text : `${text}\n`;
}

export async function appendJsonlWithRotation(
  filePath: string,
  line: unknown,
  options?: AppendJsonlOptions | number,
): Promise<boolean> {
  try {
    const maxBytes = resolveMaxBytes(options);
    const payload = formatJsonlLine(line);
    let fileSize: number | undefined;
    try {
      const fileStat = await stat(filePath);
      if (fileStat.isFile()) {
        fileSize = fileStat.size;
      }
    } catch {
      fileSize = undefined;
    }
    if (fileSize === undefined) {
      await mkdir(path.dirname(filePath), { recursive: true });
    } else if (fileSize >= maxBytes) {
      const backupPath = `${filePath}.1`;
      try {
        await rm(backupPath, { force: true });
      } catch {
        // Best-effort cleanup of the old backup.
      }
      try {
        await rename(filePath, backupPath);
      } catch {
        // Best-effort rotation; appending still proceeds.
      }
    }
    await appendFile(filePath, payload, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function appendJsonlWithRotationSync(
  filePath: string,
  line: unknown,
  options?: AppendJsonlOptions | number,
): boolean {
  try {
    const maxBytes = resolveMaxBytes(options);
    const payload = formatJsonlLine(line);
    let fileSize: number | undefined;
    try {
      const fileStat = statSync(filePath);
      if (fileStat.isFile()) {
        fileSize = fileStat.size;
      }
    } catch {
      fileSize = undefined;
    }
    if (fileSize === undefined) {
      mkdirSync(path.dirname(filePath), { recursive: true });
    } else if (fileSize >= maxBytes) {
      const backupPath = `${filePath}.1`;
      try {
        rmSync(backupPath, { force: true });
      } catch {
        // Best-effort cleanup of the old backup.
      }
      try {
        renameSync(filePath, backupPath);
      } catch {
        // Best-effort rotation; appending still proceeds.
      }
    }
    appendFileSync(filePath, payload, 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function pathExistsSync(target: string): boolean {
  try {
    return existsSync(target);
  } catch {
    return false;
  }
}

async function isDirectoryAsync(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function isDirectorySync(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export async function resolveDiagnosticRoot(cwd: string): Promise<string> {
  const start = path.resolve(cwd);
  try {
    let current = start;
    while (true) {
      if (
        (await pathExistsAsync(path.join(current, '.git'))) ||
        (await pathExistsAsync(path.join(current, '.copilot-deliver.json'))) ||
        (await isDirectoryAsync(path.join(current, '.copilot-deliver')))
      ) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return start;
      }
      current = parent;
    }
  } catch {
    return start;
  }
}

export function resolveDiagnosticRootSync(cwd: string): string {
  const start = path.resolve(cwd);
  try {
    let current = start;
    while (true) {
      if (
        pathExistsSync(path.join(current, '.git')) ||
        pathExistsSync(path.join(current, '.copilot-deliver.json')) ||
        isDirectorySync(path.join(current, '.copilot-deliver'))
      ) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return start;
      }
      current = parent;
    }
  } catch {
    return start;
  }
}

async function hasDiagnosticMarkerAsync(root: string): Promise<boolean> {
  return (
    (await pathExistsAsync(path.join(root, '.copilot-deliver.json'))) ||
    (await isDirectoryAsync(path.join(root, '.copilot-deliver')))
  );
}

function hasDiagnosticMarkerSync(root: string): boolean {
  return (
    pathExistsSync(path.join(root, '.copilot-deliver.json')) ||
    isDirectorySync(path.join(root, '.copilot-deliver'))
  );
}

function readDiagnosticEnv(): string | undefined {
  return process.env.COPILOT_DELIVER_LOG?.trim().toLowerCase();
}

function isDiagnosticForceDisabled(env: string | undefined): boolean {
  return env === '0' || env === 'false';
}

async function isDiagnosticEnabledAsync(
  root: string,
  explicitLogDir: string | undefined,
): Promise<boolean> {
  const env = readDiagnosticEnv();
  if (isDiagnosticForceDisabled(env)) {
    return false;
  }
  if (explicitLogDir !== undefined && explicitLogDir.length > 0) {
    return true;
  }
  if (env === '1' || env === 'true') {
    return true;
  }
  return hasDiagnosticMarkerAsync(root);
}

function isDiagnosticEnabledSync(
  root: string,
  explicitLogDir: string | undefined,
): boolean {
  const env = readDiagnosticEnv();
  if (isDiagnosticForceDisabled(env)) {
    return false;
  }
  if (explicitLogDir !== undefined && explicitLogDir.length > 0) {
    return true;
  }
  if (env === '1' || env === 'true') {
    return true;
  }
  return hasDiagnosticMarkerSync(root);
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

function readHeadBranchSync(headPath: string): string | undefined {
  try {
    const head = readFileSync(headPath, 'utf8').trim();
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

export async function readCurrentGitBranch(
  realRepoRoot: string,
): Promise<string | undefined> {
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

export function readCurrentGitBranchSync(realRepoRoot: string): string | undefined {
  try {
    const dotGitPath = path.join(realRepoRoot, '.git');
    const dotGitStat = statSync(dotGitPath);
    if (dotGitStat.isDirectory()) {
      return readHeadBranchSync(path.join(dotGitPath, 'HEAD'));
    }
    if (dotGitStat.isFile()) {
      const content = readFileSync(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content.trim());
      if (!match || !match[1]) {
        return undefined;
      }
      const gitDir = path.resolve(realRepoRoot, match[1].trim());
      return readHeadBranchSync(path.join(gitDir, 'HEAD'));
    }
  } catch {
    // Swallow all errors and fall back to no branch metadata.
  }
  return undefined;
}

function normalizeErrorField(error: unknown): string {
  if (typeof error === 'string') {
    return redactSecrets(error);
  }
  if (error instanceof Error) {
    const formatted = formatRedactedError(error);
    return formatted.stack ?? `${formatted.name}: ${formatted.message}`;
  }
  if (error !== null && typeof error === 'object') {
    const formatted = formatRedactedError(error);
    return formatted.stack ?? `${formatted.name}: ${formatted.message}`;
  }
  return redactSecrets(String(error));
}

function buildDiagnosticEntry(
  input: DiagnosticEventInput,
  branch: string | undefined,
): DiagnosticLogEntry {
  const entry: DiagnosticLogEntry = {
    ts: input.ts ?? new Date().toISOString(),
    level: input.level ?? 'info',
    event: redactSecrets(input.event),
    command: redactSecrets(input.command ?? 'copilot-deliver'),
    argv: sanitizeArgv(input.argv ?? []),
    version: PACKAGE_VERSION,
    nodeVersion: process.version,
    platform: process.platform,
  };
  if (input.exitCode !== undefined) {
    entry.exitCode = input.exitCode;
  }
  if (input.durationMs !== undefined) {
    entry.durationMs = input.durationMs;
  }
  if (branch !== undefined && branch.length > 0) {
    entry.branch = redactSecrets(branch);
  }
  if (input.runId !== undefined) {
    entry.runId = redactSecrets(input.runId);
  }
  if (input.stage !== undefined) {
    entry.stage = redactSecrets(input.stage);
  }
  if (input.summary !== undefined) {
    entry.summary = redactSecrets(input.summary);
  }
  if (input.error !== undefined) {
    entry.error = normalizeErrorField(input.error);
  }
  if (input.errorFingerprint !== undefined) {
    entry.errorFingerprint = redactSecrets(input.errorFingerprint);
  }
  if (input.round !== undefined) {
    entry.round = input.round;
  }
  if (input.sameErrorCount !== undefined) {
    entry.sameErrorCount = input.sameErrorCount;
  }
  if (input.failedGates !== undefined) {
    entry.failedGates = input.failedGates.map((gate) => redactSecrets(gate));
  }
  if (input.verdict !== undefined) {
    entry.verdict = redactSecrets(input.verdict);
  }
  return entry;
}

function shouldMirrorToErrors(entry: DiagnosticLogEntry): boolean {
  return (
    entry.level === 'error' ||
    ERROR_MIRROR_EVENTS.has(entry.event) ||
    entry.error !== undefined
  );
}

function resolveRootInput(input: DiagnosticEventInput): string {
  return input.root ?? input.repoRoot ?? input.cwd ?? process.cwd();
}

export async function recordDiagnosticEvent(
  input: DiagnosticEventInput,
): Promise<DiagnosticRecordResult> {
  try {
    const explicitLogDir = input.logDir?.trim();
    const root = await resolveDiagnosticRoot(resolveRootInput(input));
    if (!(await isDiagnosticEnabledAsync(root, explicitLogDir))) {
      return { written: false, errorWritten: false };
    }
    const rootInput = resolveRootInput(input);
    const logsDir =
      explicitLogDir !== undefined && explicitLogDir.length > 0
        ? path.isAbsolute(explicitLogDir)
          ? explicitLogDir
          : path.resolve(rootInput, explicitLogDir)
        : path.join(root, '.copilot-deliver', 'logs');
    const branch = input.branch ?? (await readCurrentGitBranch(root));
    const entry = buildDiagnosticEntry(input, branch);
    const line = `${JSON.stringify(entry)}\n`;
    const written = await appendJsonlWithRotation(
      path.join(logsDir, 'cli.jsonl'),
      line,
      { maxBytes: input.maxBytes },
    );
    let errorWritten = false;
    if (shouldMirrorToErrors(entry)) {
      errorWritten = await appendJsonlWithRotation(
        path.join(logsDir, 'errors.jsonl'),
        line,
        { maxBytes: input.maxBytes },
      );
    }
    return { written, errorWritten };
  } catch {
    return { written: false, errorWritten: false };
  }
}

export function recordDiagnosticEventSync(
  input: DiagnosticEventInput,
): DiagnosticRecordResult {
  try {
    const explicitLogDir = input.logDir?.trim();
    const root = resolveDiagnosticRootSync(resolveRootInput(input));
    if (!isDiagnosticEnabledSync(root, explicitLogDir)) {
      return { written: false, errorWritten: false };
    }
    const rootInput = resolveRootInput(input);
    const logsDir =
      explicitLogDir !== undefined && explicitLogDir.length > 0
        ? path.isAbsolute(explicitLogDir)
          ? explicitLogDir
          : path.resolve(rootInput, explicitLogDir)
        : path.join(root, '.copilot-deliver', 'logs');
    const branch = input.branch ?? readCurrentGitBranchSync(root);
    const entry = buildDiagnosticEntry(input, branch);
    const line = `${JSON.stringify(entry)}\n`;
    const written = appendJsonlWithRotationSync(
      path.join(logsDir, 'cli.jsonl'),
      line,
      { maxBytes: input.maxBytes },
    );
    let errorWritten = false;
    if (shouldMirrorToErrors(entry)) {
      errorWritten = appendJsonlWithRotationSync(
        path.join(logsDir, 'errors.jsonl'),
        line,
        { maxBytes: input.maxBytes },
      );
    }
    return { written, errorWritten };
  } catch {
    return { written: false, errorWritten: false };
  }
}

async function readJsonlFile<T>(filePath: string): Promise<T[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const entries: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      entries.push(JSON.parse(trimmed) as T);
    } catch {
      // Skip malformed lines safely.
    }
  }
  return entries;
}

export async function readJsonlEntries<T>(
  filePath: string,
  limit: number = 30,
): Promise<T[]> {
  try {
    const max = Number.isFinite(limit) ? Math.floor(limit) : 0;
    if (max <= 0) {
      return [];
    }
    const active = await readJsonlFile<T>(filePath);
    if (active.length >= max) {
      return active.slice(active.length - max);
    }
    const remaining = max - active.length;
    const backup = await readJsonlFile<T>(`${filePath}.1`);
    const backupSlice = backup.slice(Math.max(0, backup.length - remaining));
    return [...backupSlice, ...active];
  } catch {
    return [];
  }
}
