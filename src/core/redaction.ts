import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INLINE_SECRET_ASSIGNMENT_REGEX =
  /(\b[A-Za-z0-9_.-]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL)[A-Za-z0-9_.-]*\s*=\s*)(?:"(?:\\.|[^"\\])*"|'(?:[^']*)'|[^\s;&|"'`]+)/gi;
const DENY_WEBHOOK_ASSIGNMENT_REGEX =
  /(\bCOPILOT_DELIVER_DENY_WEBHOOK\s*=\s*)(?:"(?:\\.|[^"\\])*"|'(?:[^']*)'|[^\s;&|"'`]+)/gi;
const BEARER_TOKEN_REGEX =
  /(\bBearer\s+)(?:"(?:\\.|[^"\\])*"|'(?:[^']*)'|[^\s;&|"'`]+)/gi;
const BASIC_AUTH_REGEX =
  /(\bBasic\s+)(?:"(?:\\.|[^"\\])*"|'(?:[^']*)'|[^\s;&|"'`]+)/gi;

const RUNTIME_SECRET_ENV_KEYS = [
  'COPILOT_DELIVER_DENY_WEBHOOK',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
] as const;

const SAFE_ENV_BASENAME_REGEX = /^\.env(?:\.(?:\*|[A-Za-z0-9._-]+))?$/i;
const ENV_DIRECTORY_PREFIX_REGEX = /(?:[^\s"'`()]*[\\/])+(\.env(?:\*|\.[A-Za-z0-9._*-]+)?)/gi;
const QUOTED_ENV_PATH_REGEX =
  /(["'])(?:[^"'\r\n]*[\\/])+(\.env(?:\*|\.[A-Za-z0-9._*-]+)?)\1/gi;
const WEIRD_ENV_PATH_REGEX =
  /(?:[^\s"'`()]*[\\/])*\.env(?:\.[A-Za-z0-9._*-]+)?(?:[\\/][^\s"'`()]+)+/gi;

const POSIX_HOME_REGEX = /\/(?:Users|home)\/([^/\s"'`<>|]+)((?:\/[^\s"'`<>|]*)?)/g;
const WINDOWS_HOME_REGEX =
  /[A-Za-z]:[\\/]Users[\\/]([^\\/\s"'`<>|]+)((?:[\\/][^\s"'`<>|]*)?)/g;

const FORBIDDEN_DIAGNOSTIC_KEYS: ReadonlySet<string> = new Set([
  'old_str',
  'new_str',
  'patch',
  'diff',
  'rawPatch',
  'toolArgs',
  'tool_args',
  'content',
  'fileContent',
]);
const FORBIDDEN_DIAGNOSTIC_KEY_REGEX =
  /(?:token|secret|key|password|passwd|auth|cookie|credential|webhook)/i;

const MAX_TOKEN_LENGTH = 300;

function scrubRuntimeSecretValues(value: string): string {
  let result = value;
  for (const key of RUNTIME_SECRET_ENV_KEYS) {
    const raw = process.env[key];
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length < 4) {
      continue;
    }
    result = result.split(trimmed).join('[REDACTED]');
    if (raw !== trimmed && raw.length >= 4) {
      result = result.split(raw).join('[REDACTED]');
    }
  }
  return result;
}

export function redactInlineSecrets(value: string): string {
  const redacted = value
    .replace(INLINE_SECRET_ASSIGNMENT_REGEX, '$1[REDACTED]')
    .replace(DENY_WEBHOOK_ASSIGNMENT_REGEX, '$1[REDACTED]')
    .replace(BEARER_TOKEN_REGEX, '$1[REDACTED]')
    .replace(BASIC_AUTH_REGEX, '$1[REDACTED]');
  return scrubRuntimeSecretValues(redacted);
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

export function redactEnvDirectoryPrefixes(text: string): string {
  const withoutQuotedPrefixes = text.replace(
    QUOTED_ENV_PATH_REGEX,
    (_match, quote: string, basename: string) =>
      `${quote}${sanitizeEnvBasename(basename)}${quote}`,
  );
  const withoutPrefixes = withoutQuotedPrefixes.replace(
    ENV_DIRECTORY_PREFIX_REGEX,
    (_match, basename: string) => sanitizeEnvBasename(basename),
  );
  return withoutPrefixes.replace(
    WEIRD_ENV_PATH_REGEX,
    '[redacted: secret .env path]',
  );
}

export function redactSecrets(text: string): string {
  return redactEnvDirectoryPrefixes(redactInlineSecrets(text));
}

function replaceWindowsHomeMatch(_match: string, _user: string, rest: string | undefined): string {
  const normalizedRest = (rest ?? '').replaceAll('\\', '/');
  if (normalizedRest.length === 0 || normalizedRest === '/') {
    return '~';
  }
  return `~${normalizedRest}`;
}

function replacePosixHomeMatch(_match: string, _user: string, rest: string | undefined): string {
  const value = rest ?? '';
  if (value.length === 0 || value === '/') {
    return '~';
  }
  return `~${value}`;
}

function scrubExactHomeDirectory(text: string): string {
  let home: string;
  try {
    home = os.homedir();
  } catch {
    return text;
  }
  const trimmed = home.replace(/[\\/]+$/, '');
  if (trimmed.length === 0 || trimmed === '/' || /^[A-Za-z]:$/.test(trimmed)) {
    return text;
  }
  const tmp = os.tmpdir().replace(/[\\/]+$/, '');
  if (
    trimmed === tmp ||
    trimmed.startsWith(`${tmp}/`) ||
    trimmed.startsWith(`${tmp}\\`)
  ) {
    return text;
  }
  let result = text;
  const variants = new Set<string>([
    home,
    trimmed,
    trimmed.replaceAll('\\', '/'),
    path.normalize(trimmed),
  ]);
  for (const variant of variants) {
    if (variant.length > 1) {
      result = result.split(variant).join('~');
    }
  }
  return result;
}

export function anonymizeHomePaths(text: string): string {
  const withoutWindows = text.replace(WINDOWS_HOME_REGEX, replaceWindowsHomeMatch);
  const withoutPosix = withoutWindows.replace(POSIX_HOME_REGEX, replacePosixHomeMatch);
  return scrubExactHomeDirectory(withoutPosix);
}

function isNodeExecutableToken(token: string): boolean {
  const basename = token.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? '';
  if (basename === 'node' || basename === 'node.exe' || basename === 'nodejs') {
    return true;
  }
  return token === process.execPath;
}

function leadingEntryCount(argv: readonly string[]): number {
  if (argv.length >= 2) {
    const first = argv[0];
    const second = argv[1];
    if (
      first !== undefined &&
      second !== undefined &&
      isNodeExecutableToken(first) &&
      !second.startsWith('-')
    ) {
      return 2;
    }
  }
  return 0;
}

function truncateToken(token: string): string {
  if (token.length <= MAX_TOKEN_LENGTH) {
    return token;
  }
  return `${token.slice(0, MAX_TOKEN_LENGTH - 3)}...`;
}

export function sanitizeArgv(argv: readonly string[]): string[] {
  const start = leadingEntryCount(argv);
  const sanitized: string[] = [];
  for (let index = start; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    sanitized.push(truncateToken(redactSecrets(token)));
  }
  return sanitized;
}

function sanitizeDiagnosticValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (typeof value === 'function' || typeof value === 'symbol') {
      return undefined;
    }
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return formatRedactedError(value);
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDiagnosticValue(item, seen));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (FORBIDDEN_DIAGNOSTIC_KEYS.has(key) || FORBIDDEN_DIAGNOSTIC_KEY_REGEX.test(key)) {
      continue;
    }
    if (entryValue === undefined) {
      continue;
    }
    const sanitizedValue = sanitizeDiagnosticValue(entryValue, seen);
    if (sanitizedValue !== undefined) {
      result[key] = sanitizedValue;
    }
  }
  return result;
}

export function sanitizeDiagnosticObject(value: unknown): unknown {
  return sanitizeDiagnosticValue(value, new WeakSet<object>());
}

export interface RedactedErrorInfo {
  name: string;
  message: string;
  code?: string;
  stack?: string;
}

function truncateStack(rawStack: string, maxStackChars: number): string {
  let lines = rawStack.split(/\r?\n/);
  if (lines.length > 15) {
    lines = [...lines.slice(0, 14), '... (stack truncated)'];
  }
  let stack = lines.join('\n');
  if (stack.length > maxStackChars) {
    const max = Math.max(0, maxStackChars);
    if (max <= 3) {
      return stack.slice(0, max);
    }
    let cut = stack.slice(0, max - 3);
    const lastNewline = cut.lastIndexOf('\n');
    if (lastNewline > 0) {
      cut = cut.slice(0, lastNewline);
    }
    stack = `${cut}...`;
    if (stack.length > max) {
      stack = stack.slice(0, max);
    }
  }
  return stack;
}

export function formatRedactedError(
  err: unknown,
  maxStackChars = 2000,
): RedactedErrorInfo {
  let name = 'Error';
  let message: string;
  let code: string | undefined;
  let rawStack: string | undefined;

  if (err instanceof Error) {
    name = err.name || 'Error';
    message = err.message || String(err);
    const errorCode = (err as Error & { code?: unknown }).code;
    if (typeof errorCode === 'string' && errorCode.length > 0) {
      code = errorCode;
    } else if (typeof errorCode === 'number') {
      code = String(errorCode);
    }
    rawStack = typeof err.stack === 'string' ? err.stack : undefined;
  } else if (typeof err === 'string') {
    message = err;
  } else if (err !== null && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    name = typeof record.name === 'string' && record.name.length > 0 ? record.name : 'Error';
    if (typeof record.message === 'string') {
      message = record.message;
    } else {
      message = JSON.stringify(sanitizeDiagnosticObject(err));
    }
    const errorCode = record.code;
    if (typeof errorCode === 'string' && errorCode.length > 0) {
      code = errorCode;
    } else if (typeof errorCode === 'number') {
      code = String(errorCode);
    }
    rawStack = typeof record.stack === 'string' ? record.stack : undefined;
  } else {
    message = String(err);
  }

  const result: RedactedErrorInfo = {
    name: redactSecrets(name),
    message: redactSecrets(message),
  };
  if (code !== undefined) {
    result.code = redactSecrets(code);
  }
  if (rawStack !== undefined && rawStack.length > 0) {
    result.stack = truncateStack(redactSecrets(rawStack), maxStackChars);
  }
  return result;
}
