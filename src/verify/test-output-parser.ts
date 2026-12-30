export type DetectedTestRunner = 'vitest' | 'jest' | 'node' | 'mocha' | 'playwright';

export interface ParsedTestRunOutput {
  testsRun?: number;
  zeroTestsDetected: boolean;
  runner?: DetectedTestRunner;
}

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_PATTERN = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-9;?]*[ -/]*[@-~]`,
  'g',
);

const ZERO_TEST_PATTERNS: readonly RegExp[] = [
  /\bno test files found\b/i,
  /\bno tests found\b/i,
  /\b0\s+tests?\b/i,
];

function extractCount(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text);
  if (!match || match[1] === undefined) {
    return undefined;
  }
  const value = Number.parseInt(match[1], 10);
  return Number.isNaN(value) ? undefined : value;
}

function parseVitest(cleaned: string): number | undefined {
  const linePattern = /^\s*Tests\s+(.+)$/gim;
  let found = false;
  let total = 0;

  let match: RegExpExecArray | null;
  while ((match = linePattern.exec(cleaned)) !== null) {
    const rest = match[1] ?? '';
    const passed = extractCount(rest, /(\d+)\s+passed\b/i);
    const failed = extractCount(rest, /(\d+)\s+failed\b/i);
    if (passed !== undefined || failed !== undefined) {
      found = true;
      total += (passed ?? 0) + (failed ?? 0);
    } else if (/\b(?:skipped|todo)\b/i.test(rest)) {
      found = true;
    }
  }

  return found ? total : undefined;
}

function parseJest(cleaned: string): number | undefined {
  const linePattern = /^\s*Tests:\s+(.+)$/gim;
  let found = false;
  let total = 0;

  let match: RegExpExecArray | null;
  while ((match = linePattern.exec(cleaned)) !== null) {
    const rest = match[1] ?? '';
    const passed = extractCount(rest, /(\d+)\s+passed\b/i);
    const failed = extractCount(rest, /(\d+)\s+failed\b/i);
    if (passed !== undefined || failed !== undefined) {
      found = true;
      total += (passed ?? 0) + (failed ?? 0);
    } else if (/\b(?:total|skipped|todo)\b/i.test(rest)) {
      found = true;
    }
  }

  return found ? total : undefined;
}

function parseNodeRunner(cleaned: string): number | undefined {
  const linePattern = /^\s*(?:#|ℹ)\s*(tests|pass|fail)\s+(\d+)\b/gim;
  let foundAny = false;
  let foundPassFail = false;
  let testsTotal = 0;
  let passFailTotal = 0;

  let match: RegExpExecArray | null;
  while ((match = linePattern.exec(cleaned)) !== null) {
    const label = (match[1] ?? '').toLowerCase();
    const count = Number.parseInt(match[2] ?? '', 10);
    if (Number.isNaN(count)) {
      continue;
    }
    foundAny = true;
    if (label === 'tests') {
      testsTotal += count;
    } else {
      foundPassFail = true;
      passFailTotal += count;
    }
  }

  if (!foundAny) {
    return undefined;
  }
  return foundPassFail ? passFailTotal : testsTotal;
}

function parseMocha(cleaned: string): number | undefined {
  const linePattern = /^\s*(\d+)\s+(passing|failing)\b/gim;
  let found = false;
  let total = 0;

  let match: RegExpExecArray | null;
  while ((match = linePattern.exec(cleaned)) !== null) {
    const count = Number.parseInt(match[1] ?? '', 10);
    if (!Number.isNaN(count)) {
      found = true;
      total += count;
    }
  }

  return found ? total : undefined;
}

function parsePlaywright(cleaned: string): number | undefined {
  const linePattern = /^\s*(\d+)\s+(passed|failed)\b/gim;
  let found = false;
  let total = 0;

  let match: RegExpExecArray | null;
  while ((match = linePattern.exec(cleaned)) !== null) {
    const count = Number.parseInt(match[1] ?? '', 10);
    if (!Number.isNaN(count)) {
      found = true;
      total += count;
    }
  }

  if (found) {
    return total;
  }

  const runningPattern = /\bRunning\s+(\d+)\s+tests?\b/gi;
  let foundRunning = false;
  let runningTotal = 0;
  while ((match = runningPattern.exec(cleaned)) !== null) {
    const count = Number.parseInt(match[1] ?? '', 10);
    if (!Number.isNaN(count)) {
      foundRunning = true;
      runningTotal += count;
    }
  }

  return foundRunning ? runningTotal : undefined;
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, '');
}

export function parseTestRunOutput(stdout: string, stderr: string): ParsedTestRunOutput {
  const cleaned = stripAnsi(`${stdout}\n${stderr}`);
  const hasZeroPhrase = ZERO_TEST_PATTERNS.some((pattern) => pattern.test(cleaned));

  const candidates: Array<{ runner: DetectedTestRunner; count: number | undefined }> = [
    { runner: 'vitest', count: parseVitest(cleaned) },
    { runner: 'jest', count: parseJest(cleaned) },
    { runner: 'node', count: parseNodeRunner(cleaned) },
    { runner: 'mocha', count: parseMocha(cleaned) },
    { runner: 'playwright', count: parsePlaywright(cleaned) },
  ];

  const matched = candidates.find((candidate) => candidate.count !== undefined);
  const testsRun = matched?.count ?? (hasZeroPhrase ? 0 : undefined);
  const zeroTestsDetected = hasZeroPhrase || testsRun === 0;

  return {
    testsRun,
    zeroTestsDetected,
    runner: matched?.runner,
  };
}
