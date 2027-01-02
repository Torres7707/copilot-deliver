import type {
  PlaywrightAnnotationLike,
  PlaywrightReporterFailure,
} from './playwright-reporter-types.js';

export const MAX_FAILURE_MESSAGE_LENGTH = 1000;
export const MAX_FAILURE_VALUE_LENGTH = 300;
export const MAX_FAILURE_COUNT = 8;
export const MAX_ANNOTATION_DESCRIPTION_LENGTH = 256;
export const MAX_ANNOTATION_COUNT = 24;
export const MAX_STATE_LENGTH = 128;
export const MAX_ROUTE_LENGTH = 512;

const ALLOWED_ANNOTATION_TYPES = new Set([
  'ac',
  'ac-id',
  'acid',
  'acids',
  'spec',
  'spec-path',
  'specpath',
  'spec-sha256',
  'specsha256',
  'spec-digest',
  'specdigest',
  'mode',
  'evidence-mode',
  'evidence',
  'state',
  'route',
  'viewport',
]);

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [/((?:authorization|password|passwd|api[_-]?key|token|secret)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]'],
];

const TRUNCATION_SUFFIX = '...[truncated]';

function stripAnsiSequences(input: string): string {
  let output = '';
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if (code !== 27) {
      output += input[index];
      continue;
    }
    const next = input.charCodeAt(index + 1);
    if (next === 91) {
      let cursor = index + 2;
      while (cursor < input.length) {
        const current = input.charCodeAt(cursor);
        cursor += 1;
        if (current >= 0x40 && current <= 0x7e) {
          break;
        }
      }
      index = cursor - 1;
      continue;
    }
    if (next === 93) {
      let cursor = index + 2;
      while (cursor < input.length) {
        const current = input.charCodeAt(cursor);
        if (current === 7) {
          cursor += 1;
          break;
        }
        if (current === 27 && input.charCodeAt(cursor + 1) === 92) {
          cursor += 2;
          break;
        }
        cursor += 1;
      }
      index = cursor - 1;
      continue;
    }
    index += 1;
  }
  return output;
}

export function sanitizeText(value: string, maxLength: number): string {
  let sanitized = stripAnsiSequences(value);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  let cleaned = '';
  for (const char of sanitized) {
    const code = char.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      continue;
    }
    cleaned += char;
  }
  sanitized = cleaned;
  if (sanitized.length <= maxLength) {
    return sanitized;
  }
  if (maxLength <= TRUNCATION_SUFFIX.length) {
    return sanitized.slice(0, maxLength);
  }
  return `${sanitized.slice(0, maxLength - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

export function isTruncatedSanitizedText(value: string): boolean {
  return value.length === MAX_ANNOTATION_DESCRIPTION_LENGTH && value.endsWith(TRUNCATION_SUFFIX);
}

/**
 * Sanitizes annotations: filters disallowed types, truncates descriptions,
 * and enforces a max count. Returns both the sanitized array and a flag
 * indicating whether annotations were truncated (count exceeded max).
 */
export function sanitizeAnnotations(
  annotations: readonly PlaywrightAnnotationLike[],
): [sanitized: PlaywrightAnnotationLike[], wasTruncated: boolean] {
  const sanitized: PlaywrightAnnotationLike[] = [];
  for (let i = 0; i < annotations.length; i += 1) {
    const annotation = annotations[i];
    if (annotation === undefined) {
      continue;
    }
    const type = annotation.type.trim().toLowerCase();
    if (!ALLOWED_ANNOTATION_TYPES.has(type)) {
      continue;
    }
    const output: PlaywrightAnnotationLike = { type };
    if (typeof annotation.description === 'string') {
      const description = sanitizeText(
        annotation.description.trim(),
        MAX_ANNOTATION_DESCRIPTION_LENGTH,
      );
      if (description.length > 0) {
        output.description = description;
      }
    }
    sanitized.push(output);
    if (sanitized.length >= MAX_ANNOTATION_COUNT) {
      // Check if there are more allowed annotations after the current input position.
      const wasTruncated = annotations
        .slice(i + 1)
        .some((ann) => ALLOWED_ANNOTATION_TYPES.has(ann.type.trim().toLowerCase()));
      return [sanitized, wasTruncated];
    }
  }
  return [sanitized, false];
}

export function sanitizeFailures(
  failures: readonly PlaywrightReporterFailure[],
): PlaywrightReporterFailure[] {
  return failures.slice(0, MAX_FAILURE_COUNT).map((failure) => {
    const sanitized: PlaywrightReporterFailure = {
      message: sanitizeText(failure.message, MAX_FAILURE_MESSAGE_LENGTH),
    };
    if (failure.location !== undefined) {
      sanitized.location = {
        file: failure.location.file,
        line: failure.location.line,
        ...(failure.location.column !== undefined ? { column: failure.location.column } : {}),
      };
    }
    if (failure.expected !== undefined) {
      sanitized.expected = sanitizeText(failure.expected, MAX_FAILURE_VALUE_LENGTH);
    }
    if (failure.actual !== undefined) {
      sanitized.actual = sanitizeText(failure.actual, MAX_FAILURE_VALUE_LENGTH);
    }
    return sanitized;
  });
}
