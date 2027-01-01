import { toRepoRelativePath } from './playwright-reporter-provenance.js';
import type {
  PlaywrightReporterFailure,
  PlaywrightReporterFailureLocation,
  PlaywrightTestErrorLike,
} from './playwright-reporter-types.js';

function stringifyErrorValue(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function parseExpectedActualFromMessage(message: string): { expected?: string; actual?: string } {
  let expected: string | undefined;
  let actual: string | undefined;
  for (const line of message.split(/\r?\n/)) {
    const expectedMatch = /^\s*Expected(?:\s+value)?:\s*(.*)$/i.exec(line);
    if (expectedMatch?.[1] !== undefined && expected === undefined) {
      expected = expectedMatch[1].trim();
    }
    const actualMatch = /^\s*Received(?:\s+value)?:\s*(.*)$/i.exec(line);
    if (actualMatch?.[1] !== undefined && actual === undefined) {
      actual = actualMatch[1].trim();
    }
  }
  return {
    ...(expected !== undefined && expected.length > 0 ? { expected } : {}),
    ...(actual !== undefined && actual.length > 0 ? { actual } : {}),
  };
}

function parseLocationFromStack(
  stack: string,
  rootDir: string,
): PlaywrightReporterFailureLocation | undefined {
  const pattern = /((?:[A-Za-z]:)?[^\s()'"]+?\.(?:[cm]?[jt]sx?|vue|svelte)):(\d+):(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(stack)) !== null) {
    const rawFile = match[1];
    const line = Number.parseInt(match[2] ?? '', 10);
    const column = Number.parseInt(match[3] ?? '', 10);
    if (!rawFile || !Number.isInteger(line) || line < 1) {
      continue;
    }
    const file = toRepoRelativePath(rawFile, rootDir);
    if (file === undefined) {
      continue;
    }
    return {
      file,
      line,
      ...(Number.isInteger(column) && column >= 1 ? { column } : {}),
    };
  }
  return undefined;
}

function parseErrorLocation(
  error: PlaywrightTestErrorLike,
  rootDir: string,
): PlaywrightReporterFailureLocation | undefined {
  const loc = error.location;
  if (
    typeof loc === 'object' &&
    loc !== null &&
    typeof loc.file === 'string' &&
    typeof loc.line === 'number' &&
    Number.isInteger(loc.line) &&
    loc.line >= 1
  ) {
    const file = toRepoRelativePath(loc.file, rootDir);
    if (file !== undefined) {
      return {
        file,
        line: loc.line,
        ...(typeof loc.column === 'number' && Number.isInteger(loc.column) && loc.column >= 1
          ? { column: loc.column }
          : {}),
      };
    }
  }
  if (typeof error.stack === 'string' && error.stack.length > 0) {
    return parseLocationFromStack(error.stack, rootDir);
  }
  return undefined;
}

export function extractFailures(
  errors: readonly PlaywrightTestErrorLike[] | undefined,
  rootDir: string,
): PlaywrightReporterFailure[] {
  if (!Array.isArray(errors)) {
    return [];
  }
  const failures: PlaywrightReporterFailure[] = [];
  for (const rawError of errors) {
    if (typeof rawError !== 'object' || rawError === null) {
      continue;
    }
    const error = rawError as PlaywrightTestErrorLike;
    let message = typeof error.message === 'string' ? error.message.trim() : '';
    if (message.length === 0 && typeof error.stack === 'string') {
      message = error.stack.split(/\r?\n/)[0]?.trim() ?? '';
    }
    if (message.length === 0) {
      continue;
    }
    const location = parseErrorLocation(error, rootDir);
    const matcherResult =
      typeof error.matcherResult === 'object' && error.matcherResult !== null
        ? error.matcherResult
        : undefined;
    const expected =
      stringifyErrorValue(error.expected ?? matcherResult?.expected) ??
      parseExpectedActualFromMessage(message).expected;
    const actual =
      stringifyErrorValue(error.actual ?? matcherResult?.actual) ??
      parseExpectedActualFromMessage(message).actual;
    failures.push({
      message,
      ...(location !== undefined ? { location } : {}),
      ...(expected !== undefined ? { expected } : {}),
      ...(actual !== undefined ? { actual } : {}),
    });
  }
  return failures;
}
