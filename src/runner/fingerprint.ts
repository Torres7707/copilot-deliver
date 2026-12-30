import { createHash } from 'node:crypto';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

// Build ANSI escape matchers dynamically to satisfy ESLint no-control-regex.
const ANSI_OSC_REGEX = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g');
const ANSI_CSI_REGEX = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'g');
const ANSI_SINGLE_REGEX = new RegExp(`${ESC}[@-_]`, 'g');

const ISO_TIMESTAMP_REGEX =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const STANDALONE_TIME_REGEX = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const DURATION_REGEX = /\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|seconds|s)\b/gi;

const ABSOLUTE_PATH_REGEX =
  /(?:[A-Za-z]:\\[^\s"'`<>(),;]+|\/(?:Users|home|tmp|var|private|opt|srv|workspace|workspaces|mnt|root)\/[^\s"'`<>(),;]+)(?:\(\d+,\s*\d+\))?/g;

const PROJECT_MARKER_REGEX = /(?:^|\/)((?:src|tests|test|packages|apps|lib|docs|scripts)\/.+)$/;
const FILE_EXTENSION_REGEX = /\.[A-Za-z0-9]{1,8}$/;
const TRAILING_LINE_COL_REGEX = /(?::\d+){1,2}$|\(\d+,\s*\d+\)$/;
const INLINE_LINE_COL_REGEX = /(?<=[\w./\\-])(?::\d+){1,2}\b/g;
const INLINE_PAREN_LINE_COL_REGEX = /(?<=[\w./\\-])\(\d+,\s*\d+\)/g;

const NOISE_LINE_REGEX = /^(?:duration|start at|time)\b[:\s]/i;
const ERROR_KEYWORD_REGEX =
  /error|fail|failed|exception|assert|expected|received|ts\d{4}|typeerror|referenceerror|syntaxerror|rangeerror|cannot\s|unable\s|enoent|eaddrinuse|audit|violation|blocked|conflict|✗|×|✖/i;

function stripAnsi(text: string): string {
  return text
    .replace(ANSI_OSC_REGEX, '')
    .replace(ANSI_CSI_REGEX, '')
    .replace(ANSI_SINGLE_REGEX, '');
}

function normalizeAbsolutePath(rawPath: string): string {
  const slashNormalized = rawPath.replaceAll('\\', '/');
  const withoutLocation = slashNormalized.replace(TRAILING_LINE_COL_REGEX, '');

  const markerMatch = PROJECT_MARKER_REGEX.exec(withoutLocation);
  if (markerMatch && markerMatch[1]) {
    return markerMatch[1];
  }

  const trimmed = withoutLocation.replace(/\/+$/, '');
  const segments = trimmed.split('/').filter((segment) => segment.length > 0);
  const basename = segments[segments.length - 1];
  if (basename && FILE_EXTENSION_REGEX.test(basename)) {
    return `<path>/${basename}`;
  }

  return '<path>';
}

export function normalizeErrorText(raw: string): string {
  const cleaned = stripAnsi(raw)
    .replace(/\r\n?/g, '\n')
    .replace(ISO_TIMESTAMP_REGEX, '')
    .replace(STANDALONE_TIME_REGEX, '')
    .replace(DURATION_REGEX, '')
    .replace(/\(\s*\)/g, '')
    .replace(ABSOLUTE_PATH_REGEX, normalizeAbsolutePath)
    .replace(INLINE_PAREN_LINE_COL_REGEX, '')
    .replace(INLINE_LINE_COL_REGEX, '');

  const lines = cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0 && !NOISE_LINE_REGEX.test(line));

  const errorLines: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (ERROR_KEYWORD_REGEX.test(line) && !seen.has(line)) {
      seen.add(line);
      errorLines.push(line);
    }
  }

  if (errorLines.length > 0) {
    return errorLines.join('\n');
  }

  const uniqueLines: string[] = [];
  const seenFallback = new Set<string>();
  for (const line of lines) {
    if (!seenFallback.has(line)) {
      seenFallback.add(line);
      uniqueLines.push(line);
    }
  }
  return uniqueLines.join('\n');
}

export function fingerprintError(raw: string): string {
  const normalized = normalizeErrorText(raw);
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}
