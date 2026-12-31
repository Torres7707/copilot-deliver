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
const JSON_QUOTED_SECRET_VALUE_REGEX =
  /(["'])(\s*[A-Za-z0-9_.-]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL|WEBHOOK)[A-Za-z0-9_.-]*\s*)\1(\s*:\s*)(["'])(\\.|(?!\4).)*\4/gi;
const COLON_SECRET_ASSIGNMENT_REGEX =
  /(\b[A-Za-z0-9_.-]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL)[A-Za-z0-9_.-]*\s*:\s*(?!Bearer\b|Basic\b|\[REDACTED\]))(?:"(?:\\.|[^"\\\n])*"|'(?:[^'\n\r])*'|[^\s;&|"'`,}\]]+)/gi;
const AUTHORIZATION_BEARER_COLON_REGEX =
  /(\bAuthorization\s*:\s*Bearer\s+)(?:"(?:\\.|[^"\\\n])*"|'(?:[^'\n\r])*'|[^\s;&|"'`,}\]]+)/gi;
const AUTHORIZATION_BASIC_COLON_REGEX =
  /(\bAuthorization\s*:\s*Basic\s+)(?:"(?:\\.|[^"\\\n])*"|'(?:[^'\n\r])*'|[^\s;&|"'`,}\]]+)/gi;
const COLON_DENY_WEBHOOK_ASSIGNMENT_REGEX =
  /(\bCOPILOT_DELIVER_DENY_WEBHOOK\s*:\s*(?!Bearer\b|Basic\b|\[REDACTED\]))(?:"(?:\\.|[^"\\\n])*"|'(?:[^'\n\r])*'|[^\s;&|"'`,}\]]+)/gi;
const CODEX_PATCH_BLOCK_REGEX =
  /\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch/g;
const CODEX_PATCH_OPEN_REGEX = /\*\*\* Begin Patch[\s\S]*/g;
const UNIFIED_DIFF_REGEX = /^[ \t]*diff --git [^\n]*(?:\n[^\n]*)*/gm;
const UNIFIED_DIFF_PROSE_LINE_REGEX = /^[ \t]*(?:[A-Za-z][A-Za-z0-9 _-]*:|[A-Za-z][A-Za-z0-9 _-]*$)/;
const HUNK_DIFF_REGEX = /^@@ [^\n]*\n(?:[+\- ][^\n]*(?:\n|$))*/gm;

const RUNTIME_SECRET_ENV_KEYS = [
  'COPILOT_DELIVER_DENY_WEBHOOK',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
] as const;

const SAFE_ENV_BASENAME_REGEX = /^\.env(?:\.(?:\*|[A-Za-z0-9._-]+))?$/i;
const QUOTED_ENV_PATH_REGEX =
  /(["'])(?:[^"'\r\n]*[\\/])+(\.env(?:\*|\.[A-Za-z0-9._*-]+)?)\1/gi;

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

function redactPatchAndDiffBodies(value: string): string {
  let result = value.replace(CODEX_PATCH_BLOCK_REGEX, '[redacted: patch content]');
  result = result.replace(CODEX_PATCH_OPEN_REGEX, '[redacted: patch content]');
  result = result.replace(UNIFIED_DIFF_REGEX, (match) => {
    const lines = match.split(/\r?\n/);
    let cutIndex = lines.length;
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      if (line.trim().length === 0) {
        cutIndex = index;
        break;
      }
      if (UNIFIED_DIFF_PROSE_LINE_REGEX.test(line) && /\{[^}]*"[A-Za-z0-9_-]+"\s*:/.test(line)) {
        cutIndex = index;
        break;
      }
    }
    const trailing = lines.slice(cutIndex);
    const prefix = '[redacted: diff content]';
    if (trailing.length === 0) {
      return prefix;
    }
    return `${prefix}\n${trailing.join('\n')}`;
  });
  result = result.replace(HUNK_DIFF_REGEX, (match) => {
    const lines = match.split(/\r?\n/);
    const hasDiffLines = lines.some(
      (line) => line.startsWith('+') || line.startsWith('-'),
    );
    const hasHunkHeader = lines.some((line) => line.startsWith('@@ '));
    if (!hasHunkHeader || !hasDiffLines) {
      return match;
    }
    const header = lines.find((line) => line.startsWith('@@ '));
    return header ? `${header} [redacted: diff content]` : '[redacted: diff content]';
  });
  return result;
}

const FORBIDDEN_DIAGNOSTIC_FIELD_NAMES: ReadonlySet<string> = new Set([
  'old_str',
  'new_str',
  'patch',
  'diff',
  'rawpatch',
  'raw_patch',
  'toolargs',
  'tool_args',
  'content',
  'filecontent',
]);
const SECRET_KEY_WORD_REGEX =
  /(?:token|secret|key|password|passwd|auth|cookie|credential|webhook)/i;
const IDENTIFIER_CHAR_REGEX = /[A-Za-z0-9_.-]/;
const PRESERVED_FIELD_CELLS: readonly string[] = [
  '[REDACTED]',
  '[redacted: patch content]',
  '[redacted: diff content]',
];
const MAX_QUOTED_KEY_LOOKAHEAD = 64;

function isForbiddenDiagnosticFieldName(name: string): boolean {
  return FORBIDDEN_DIAGNOSTIC_FIELD_NAMES.has(name.toLowerCase());
}

function isSecretAssignmentKeyName(name: string): boolean {
  return SECRET_KEY_WORD_REGEX.test(name);
}

function isIdentifierChar(ch: string): boolean {
  return ch.length > 0 && IDENTIFIER_CHAR_REGEX.test(ch);
}

function skipHorizontalWhitespace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length) {
    const ch = text.charAt(cursor);
    if (ch === ' ' || ch === '\t') {
      cursor += 1;
      continue;
    }
    break;
  }
  return cursor;
}

function hasAssignmentAt(text: string, startIndex: number): boolean {
  if (startIndex >= text.length || !isIdentifierChar(text.charAt(startIndex))) {
    return false;
  }
  let nameEnd = startIndex;
  while (nameEnd < text.length && isIdentifierChar(text.charAt(nameEnd))) {
    nameEnd += 1;
  }
  const opEnd = skipHorizontalWhitespace(text, nameEnd);
  if (opEnd >= text.length) {
    return false;
  }
  const op = text.charAt(opEnd);
  if (op !== ':' && op !== '=') {
    return false;
  }
  const name = text.slice(startIndex, nameEnd);
  return isForbiddenDiagnosticFieldName(name) || isSecretAssignmentKeyName(name);
}

function scanQuotedStringEnd(text: string, startIndex: number): number {
  const quote = text.charAt(startIndex);
  let index = startIndex + 1;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) {
      return index + 1;
    }
    index += 1;
  }
  return text.length;
}

function scanBalancedValueEnd(text: string, startIndex: number): number {
  const expectedClosers: string[] = [];
  let index = startIndex;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === '"' || ch === "'") {
      index = scanQuotedStringEnd(text, index);
      if (index >= text.length) {
        return text.length;
      }
      continue;
    }
    if (ch === '{') {
      expectedClosers.push('}');
      index += 1;
      continue;
    }
    if (ch === '[') {
      expectedClosers.push(']');
      index += 1;
      continue;
    }
    if (ch === '(') {
      expectedClosers.push(')');
      index += 1;
      continue;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      if (
        expectedClosers.length === 0 ||
        expectedClosers[expectedClosers.length - 1] !== ch
      ) {
        return text.length;
      }
      expectedClosers.pop();
      index += 1;
      if (expectedClosers.length === 0) {
        return index;
      }
      continue;
    }
    index += 1;
  }
  return text.length;
}

function findUnquotedValueEnd(
  text: string,
  startIndex: number,
  stopAtAssignment: boolean,
  stopAtComma = false,
): number {
  let index = startIndex;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (
      ch === '\n' ||
      ch === '\r' ||
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '}' ||
      ch === ']' ||
      (stopAtComma && ch === ',')
    ) {
      break;
    }
    if (ch === ' ' || ch === '\t') {
      const wsEnd = skipHorizontalWhitespace(text, index);
      if (stopAtAssignment && hasAssignmentAt(text, wsEnd)) {
        return index;
      }
      index = wsEnd;
      continue;
    }
    index += 1;
  }
  return index;
}

function matchLeadingPreservedMarker(value: string): string | undefined {
  for (const marker of PRESERVED_FIELD_CELLS) {
    if (value.startsWith(marker)) {
      return marker;
    }
  }
  return undefined;
}

function tryScanQuotedFieldKey(
  text: string,
  startIndex: number,
): { keyEnd: number; key: string; colonIndex: number; valueStart: number } | undefined {
  const quote = text.charAt(startIndex);
  const maxEnd = Math.min(text.length, startIndex + MAX_QUOTED_KEY_LOOKAHEAD);
  let cursor = startIndex + 1;
  while (cursor < maxEnd) {
    const ch = text.charAt(cursor);
    if (ch === '\\') {
      cursor += 2;
      continue;
    }
    if (ch === quote) {
      const keyEnd = cursor + 1;
      const key = text.slice(startIndex + 1, cursor);
      if (!isForbiddenDiagnosticFieldName(key)) {
        return undefined;
      }
      const colonIndex = skipHorizontalWhitespace(text, keyEnd);
      if (colonIndex >= text.length || text.charAt(colonIndex) !== ':') {
        return undefined;
      }
      const valueStart = skipHorizontalWhitespace(text, colonIndex + 1);
      return { keyEnd, key, colonIndex, valueStart };
    }
    cursor += 1;
  }
  return undefined;
}

function redactSerializedDiagnosticFields(value: string): string {
  let output = '';
  let index = 0;
  const length = value.length;
  while (index < length) {
    const ch = value.charAt(index);
    if (ch === '"' || ch === "'") {
      const quotedKey = tryScanQuotedFieldKey(value, index);
      if (quotedKey !== undefined) {
        output += value.slice(index, quotedKey.valueStart);
        if (quotedKey.valueStart < length) {
          const next = value.charAt(quotedKey.valueStart);
          if (next === '"' || next === "'") {
            const end = scanQuotedStringEnd(value, quotedKey.valueStart);
            output += `${next}[REDACTED]${next}`;
            index = end;
            continue;
          }
          if (next === '{' || next === '[') {
            const end = scanBalancedValueEnd(value, quotedKey.valueStart);
            output += '"[REDACTED]"';
            index = end;
            if (end >= length) {
              break;
            }
            continue;
          }
          const end = findUnquotedValueEnd(value, quotedKey.valueStart, false, true);
          output += '"[REDACTED]"';
          index = end;
          continue;
        }
        index = quotedKey.valueStart;
        continue;
      }
      // Not a forbidden key: copy only this quote (bounded lookahead avoids O(n^2) rescans)
      output += ch;
      index += 1;
      continue;
    }
    if (isIdentifierChar(ch)) {
      let nameEnd = index;
      while (nameEnd < length && isIdentifierChar(value.charAt(nameEnd))) {
        nameEnd += 1;
      }
      const name = value.slice(index, nameEnd);
      const opEnd = skipHorizontalWhitespace(value, nameEnd);
      if (
        isForbiddenDiagnosticFieldName(name) &&
        opEnd < length &&
        (value.charAt(opEnd) === ':' || value.charAt(opEnd) === '=')
      ) {
        output += value.slice(index, opEnd + 1);
        const cursor = skipHorizontalWhitespace(value, opEnd + 1);
        if (cursor >= length) {
          output += value.slice(opEnd + 1);
          index = cursor;
          continue;
        }
        output += value.slice(opEnd + 1, cursor);
        const marker = matchLeadingPreservedMarker(value.slice(cursor));
        if (marker !== undefined) {
          output += marker;
          index = cursor + marker.length;
          continue;
        }
        const next = value.charAt(cursor);
        if (next === '"' || next === "'") {
          const end = scanQuotedStringEnd(value, cursor);
          output += '[REDACTED]';
          index = end;
          continue;
        }
        if (next === '{' || next === '[') {
          const end = scanBalancedValueEnd(value, cursor);
          output += '[REDACTED]';
          index = end;
          if (end >= length) {
            break;
          }
          continue;
        }
        const end = findUnquotedValueEnd(value, cursor, true);
        output += '[REDACTED]';
        if (end > cursor && (value.charAt(end) === ' ' || value.charAt(end) === '\t')) {
          output += ' ';
          const wsEnd = skipHorizontalWhitespace(value, end);
          index = wsEnd;
        } else {
          index = end === cursor ? cursor + 1 : end;
        }
        continue;
      }
      output += value.slice(index, nameEnd);
      index = nameEnd;
      continue;
    }
    output += ch;
    index += 1;
  }
  return output;
}

const jsonQuotedReplace = (
  _match: string,
  quote: string,
  key: string,
  colon: string,
  valueQuote: string,
): string => `${quote}${key}${quote}${colon}${valueQuote}[REDACTED]${valueQuote}`;

function redactJsonSecretValues(value: string): string {
  let result = value
    .replace(JSON_QUOTED_SECRET_VALUE_REGEX, jsonQuotedReplace);
  // Nested serialized JSON payloads such as "{\"API_TOKEN\":\"secret\"}".
  const escapedSecretRegex = /(\{)((?:\\.|[^{}"\\])*)"([A-Za-z0-9_.-]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL|WEBHOOK)[A-Za-z0-9_.-]*)"(\s*:\s*)"((?:\\.|[^"\\])*)"/gi;
  result = result.replace(
    escapedSecretRegex,
    (_match, open: string, prefix: string, key: string, colon: string) =>
      `${open}${prefix}"${key}"${colon}"[REDACTED]"`,
  );
  return result;
}

export function redactInlineSecrets(value: string): string {
  let redacted = redactPatchAndDiffBodies(value);
  redacted = redactSerializedDiagnosticFields(redacted);
  redacted = redacted
    .replace(JSON_QUOTED_SECRET_VALUE_REGEX, jsonQuotedReplace)
    .replace(INLINE_SECRET_ASSIGNMENT_REGEX, '$1[REDACTED]')
    .replace(DENY_WEBHOOK_ASSIGNMENT_REGEX, '$1[REDACTED]');
  // Handle escaped JSON payloads by unwrapping if the whole value is a quoted JSON string.
  redacted = redactJsonSecretValues(redacted);
  redacted = redacted
    .replace(COLON_DENY_WEBHOOK_ASSIGNMENT_REGEX, '$1[REDACTED]')
    .replace(AUTHORIZATION_BEARER_COLON_REGEX, '$1[REDACTED]')
    .replace(AUTHORIZATION_BASIC_COLON_REGEX, '$1[REDACTED]')
    .replace(COLON_SECRET_ASSIGNMENT_REGEX, '$1[REDACTED]')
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

function isEnvTokenBoundary(ch: string): boolean {
  return ch.length === 0 || /[\s"'`()]/.test(ch);
}

function sanitizeEnvDirectoryTokens(text: string): string {
  let result = '';
  let index = 0;
  while (index < text.length) {
    const start = text.charAt(index);
    if (isEnvTokenBoundary(start) || start === ';' || start === '&' || start === '|' || start === ',' || start === ':') {
      result += start;
      index += 1;
      continue;
    }
    // Consume a token containing path separators until whitespace or shell punctuation.
    let end = index;
    while (end < text.length) {
      const ch = text.charAt(end);
      if (isEnvTokenBoundary(ch) || ch === ';' || ch === '&' || ch === '|' || ch === ',' || ch === ':') {
        break;
      }
      end += 1;
    }
    const token = text.slice(index, end);
    const normalized = token.replaceAll('\\', '/');
    const segments = normalized.split('/');
    const envSegmentIndex = segments.findIndex((segment) =>
      /^\.env(?:\*|\.[A-Za-z0-9._*-]+)?$/i.test(segment),
    );
    if (envSegmentIndex === -1) {
      result += token;
    } else {
      const envName = segments[envSegmentIndex] ?? '.env';
      const hasPrefix = envSegmentIndex > 0;
      // Preserve a safe `.env.example` reference exactly as before.
      if (/^\.env\.example$/i.test(envName) && segments.length === envSegmentIndex + 1) {
        result += segments.slice(envSegmentIndex).join('/');
      } else {
        const envPartSanitized = sanitizeEnvBasename(envName);
        if (!hasPrefix) {
          result += envPartSanitized;
          const rest = segments.slice(1).join('/');
          if (rest.length > 0) {
            result += '/' + rest;
          } else if (normalized.endsWith('/')) {
            result += '/';
          }
        } else {
          const rest = segments.slice(envSegmentIndex + 1).join('/');
          const hasTrailingSlash = normalized.endsWith('/');
          if (rest.length > 0 || hasTrailingSlash) {
            result += '[redacted: secret .env path]';
          } else {
            result += envPartSanitized;
          }
        }
      }
    }
    index = end;
  }
  return result;
}

export function redactEnvDirectoryPrefixes(text: string): string {
  const withoutQuotedPrefixes = text.replace(
    QUOTED_ENV_PATH_REGEX,
    (_match, quote: string, basename: string) =>
      `${quote}${sanitizeEnvBasename(basename)}${quote}`,
  );
  return sanitizeEnvDirectoryTokens(withoutQuotedPrefixes);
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
