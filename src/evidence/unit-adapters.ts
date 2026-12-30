import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import type { UnitCoverageFormat, UnitReportFormat } from '../core/config.js';

export type NormalizedTestStatus = 'passed' | 'failed' | 'skipped' | 'todo';

export interface NormalizedTestCase {
  /** Full test title (describe + it). */
  fullName: string;
  status: NormalizedTestStatus;
  /** Repo-relative posix path of the test file when the report exposes it. */
  file?: string;
  durationMs?: number;
}

export interface NormalizedFileCoverage {
  lines: { covered: number; total: number; pct: number };
  branches: { covered: number; total: number; pct: number };
}

export interface NormalizedCoverage {
  total: NormalizedFileCoverage;
  byFile: Record<string, NormalizedFileCoverage>;
}

export interface UnitTestReportAdapter {
  format: UnitReportFormat;
  parseTests(raw: string, sourcePath: string): NormalizedTestCase[];
}

export interface UnitCoverageAdapter {
  format: UnitCoverageFormat;
  parseCoverage(raw: string, sourcePath: string): NormalizedCoverage | null;
}

const NOT_MACHINE_PARSEABLE_MESSAGE =
  'is not machine-parseable by copilot-deliver; configure a supported report format so logic acceptance criteria can be verified';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Normalizes a coverage/test file path to a repo-relative posix path.
 * Backslashes become slashes, "./" prefixes are dropped and the current working
 * directory prefix is removed from absolute paths.
 */
export function normalizeCoverageFilePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }

  const posix = trimmed.replace(/\\/g, '/');
  const isAbsolute = posix.startsWith('/');
  const cwd = process.cwd().replace(/\\/g, '/');
  let relative = posix;
  if (posix === cwd) {
    relative = '.';
  } else if (posix.startsWith(`${cwd}/`)) {
    relative = posix.slice(cwd.length + 1);
  }

  relative = relative.replace(/^\.\//, '');
  if (!isAbsolute) {
    relative = relative.replace(/^\/+/, '');
  }

  const normalized = path.posix.normalize(relative);
  if (normalized === '.' || normalized === './') {
    return '';
  }
  return normalized.replace(/\/+$/, '');
}

function parseJson(raw: string, sourcePath: string, kind: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Unable to parse ${sourcePath} as a ${kind}: ${message}`,
      { sourcePath },
      { cause: err },
    );
  }
}

/* -------------------------------------------------------------------------- */
/* jest-json (Jest and Vitest native --json output)                            */
/* -------------------------------------------------------------------------- */

function mapJestStatus(status: unknown): NormalizedTestStatus {
  const value = typeof status === 'string' ? status.trim().toLowerCase() : '';
  switch (value) {
    case 'passed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'pending':
    case 'skipped':
    case 'disabled':
      return 'skipped';
    case 'todo':
      return 'todo';
    default:
      // Unknown statuses never count as a pass.
      return 'skipped';
  }
}

function toDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseJestJson(raw: string, sourcePath: string): NormalizedTestCase[] {
  const parsed = parseJson(raw, sourcePath, 'jest-json unit test report');
  if (!isRecord(parsed)) {
    return [];
  }

  const testResults = Array.isArray(parsed.testResults) ? parsed.testResults : [];
  const cases: NormalizedTestCase[] = [];

  for (const testResult of testResults) {
    if (!isRecord(testResult)) {
      continue;
    }
    const rawFile = typeof testResult.name === 'string' ? testResult.name : undefined;
    const file = rawFile === undefined ? undefined : normalizeCoverageFilePath(rawFile);
    const assertions = Array.isArray(testResult.assertionResults)
      ? testResult.assertionResults
      : [];

    for (const assertion of assertions) {
      if (!isRecord(assertion)) {
        continue;
      }
      const ancestorTitles = Array.isArray(assertion.ancestorTitles)
        ? assertion.ancestorTitles.filter((title): title is string => typeof title === 'string')
        : [];
      const title = typeof assertion.title === 'string' ? assertion.title.trim() : '';
      const fullName =
        typeof assertion.fullName === 'string' && assertion.fullName.trim().length > 0
          ? assertion.fullName.trim()
          : [...ancestorTitles, title].join(' ').trim();

      const testCase: NormalizedTestCase = {
        fullName,
        status: mapJestStatus(assertion.status),
      };
      if (file !== undefined && file.length > 0) {
        testCase.file = file;
      }
      const duration = toDuration(assertion.duration);
      if (duration !== undefined) {
        testCase.durationMs = duration;
      }
      cases.push(testCase);
    }
  }

  return cases;
}

/* -------------------------------------------------------------------------- */
/* junit (JUnit XML)                                                            */
/* -------------------------------------------------------------------------- */

const TEST_CASE_PATTERN = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase\s*>)/gi;
const SUITE_TOKEN_PATTERN = /<testsuite\b([^>]*?)(?:\/>|>)|<\/testsuite\s*>/gi;
// A report path is only inferred from a name that ends in a source extension: a suite title that
// merely contains a slash (for example "checkout/cart") must not be mistaken for a file.
const TEST_FILE_PATTERN = /\.(?:[cm]?[jt]sx?)$/i;
const ATTRIBUTE_PATTERN = /([A-Za-z_:][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttributes(raw: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  ATTRIBUTE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTRIBUTE_PATTERN.exec(raw)) !== null) {
    const name = (match[1] ?? '').toLowerCase();
    const value = match[2] ?? match[3] ?? '';
    attributes[name] = decodeXmlEntities(value);
  }
  return attributes;
}

function suiteFileOf(attributes: Record<string, string>): string | undefined {
  const explicit = (attributes.file ?? attributes.filepath ?? '').trim();
  if (explicit.length > 0) {
    return explicit;
  }
  const name = (attributes.name ?? '').trim();
  // Only a suite name that looks like a path identifies a file (jest-junit uses a human name).
  return TEST_FILE_PATTERN.test(name) ? name : undefined;
}

function parseJunit(raw: string): NormalizedTestCase[] {
  const cases: NormalizedTestCase[] = [];
  // Walk suite open/close tags and test cases in document order so every test case can be
  // attributed to the file of its enclosing <testsuite> (Vitest and node put the path there).
  const tokenPattern = new RegExp(
    `${SUITE_TOKEN_PATTERN.source}|${TEST_CASE_PATTERN.source}`,
    'gi',
  );
  const suiteFiles: Array<string | undefined> = [];
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(raw)) !== null) {
    const token = match[0];
    if (/^<\/testsuite/i.test(token)) {
      suiteFiles.pop();
      continue;
    }
    if (/^<testsuite/i.test(token)) {
      suiteFiles.push(suiteFileOf(parseAttributes(match[1] ?? '')));
      continue;
    }

    const attributes = parseAttributes(match[2] ?? '');
    const body = match[3] ?? '';
    const name = (attributes.name ?? '').trim();
    const classname = (attributes.classname ?? '').trim();
    const fullName = classname.length > 0 ? `${classname} ${name}`.trim() : name;

    let status: NormalizedTestStatus = 'passed';
    if (/<\s*(failure|error)\b/i.test(body)) {
      status = 'failed';
    } else if (/<\s*skipped\b/i.test(body)) {
      status = 'skipped';
    }

    const testCase: NormalizedTestCase = { fullName, status };
    const file = (attributes.file ?? suiteFiles[suiteFiles.length - 1] ?? '').trim();
    if (file.length > 0) {
      testCase.file = file;
    }
    const time = attributes.time;
    if (time !== undefined) {
      const seconds = Number.parseFloat(time);
      if (Number.isFinite(seconds)) {
        testCase.durationMs = Math.round(seconds * 1000);
      }
    }
    cases.push(testCase);
  }

  return cases;
}

/* -------------------------------------------------------------------------- */
/* tap                                                                          */
/* -------------------------------------------------------------------------- */

const TAP_RESULT_PATTERN = /^(not\s+ok|ok)\s+(\d+)\s*(?:-\s*)?(.*)$/i;
const TAP_SUBTEST_PATTERN = /^#\s*Subtest:\s*(.*)$/i;
const TAP_DIRECTIVE_PATTERN = /^#\s*(skip|todo)\b/i;
const TAP_INLINE_DIRECTIVE_PATTERN = /#\s*(skip|todo)\b/i;

function tapStatus(isOk: boolean, directive: 'skip' | 'todo' | null): NormalizedTestStatus {
  if (directive === 'skip') {
    return 'skipped';
  }
  if (directive === 'todo') {
    return 'todo';
  }
  return isOk ? 'passed' : 'failed';
}

interface TapSubtest {
  /** Bare name as declared by the "# Subtest:" directive. */
  name: string;
  indent: number;
  /** Index of the test case in the result list. */
  caseIndex: number;
  /** True once a nested result or nested subtest was seen inside this subtest block. */
  hasChildren: boolean;
  /** File this subtest belongs to, when the subtest name is a path (node:test file subtests). */
  file?: string;
}

/** Enclosing subtest names, skipping file subtests (a path is not part of a test title). */
function namePrefix(stack: readonly TapSubtest[]): string {
  return stack
    .filter((entry) => entry.file === undefined)
    .map((entry) => entry.name)
    .join(' ')
    .trim();
}

/** File of the innermost enclosing subtest that declared a path-like name. */
function nearestFile(stack: readonly TapSubtest[]): string | undefined {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const file = stack[index]?.file;
    if (file !== undefined) {
      return file;
    }
  }
  return undefined;
}

function parseTap(raw: string): NormalizedTestCase[] {
  const lines = raw.split(/\r?\n/);
  const cases: NormalizedTestCase[] = [];
  const stack: TapSubtest[] = [];
  /** Indices of subtest entries that only group nested results (containers, not tests). */
  const containerIndices = new Set<number>();
  const closeEntry = (entry: TapSubtest): void => {
    if (entry.hasChildren) {
      containerIndices.add(entry.caseIndex);
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;

    const subtestMatch = TAP_SUBTEST_PATTERN.exec(trimmed);
    if (subtestMatch) {
      const name = (subtestMatch[1] ?? '').trim();
      const prefix = namePrefix(stack);
      const fullName = prefix.length > 0 ? `${prefix} ${name}` : name;
      const caseIndex = cases.length;
      // node:test declares every nested test and suite with a "# Subtest:" directive, so a nested
      // directive already proves that its parent is a container.
      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        parent.hasChildren = true;
      }
      const ownFile = TEST_FILE_PATTERN.test(name) ? name : undefined;
      const file = ownFile ?? nearestFile(stack);
      cases.push({ fullName, status: 'skipped', ...(file !== undefined ? { file } : {}) });
      stack.push({
        name,
        indent,
        caseIndex,
        hasChildren: false,
        ...(ownFile !== undefined ? { file: ownFile } : {}),
      });
      continue;
    }

    const resultMatch = TAP_RESULT_PATTERN.exec(trimmed);
    if (!resultMatch) {
      continue;
    }

    const isOk = (resultMatch[1] ?? '').toLowerCase() === 'ok';
    let name = (resultMatch[3] ?? '').trim();
    let directive: 'skip' | 'todo' | null = null;

    const inlineDirective = TAP_INLINE_DIRECTIVE_PATTERN.exec(name);
    if (inlineDirective) {
      directive = inlineDirective[1]?.toLowerCase() === 'skip' ? 'skip' : 'todo';
      name = name.slice(0, inlineDirective.index).trim();
    }

    let nextIndex = index + 1;
    if (directive === null) {
      const nextDirective = TAP_DIRECTIVE_PATTERN.exec((lines[nextIndex] ?? '').trim());
      if (nextDirective) {
        directive = nextDirective[1]?.toLowerCase() === 'skip' ? 'skip' : 'todo';
        nextIndex += 1;
      }
    }
    index = nextIndex - 1;

    // Subtests whose block ended (their content was less indented) are closed.
    while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? 0) > indent) {
      const closed = stack.pop();
      if (closed !== undefined) {
        closeEntry(closed);
      }
    }

    let isSubtestSummary = false;
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined || top.indent < indent) {
        break;
      }
      if (top.name === name) {
        // The summary line describes the subtest itself, it is not an extra test.
        const existing = cases[top.caseIndex];
        if (existing) {
          existing.status = tapStatus(isOk, directive);
        }
        isSubtestSummary = true;
        stack.pop();
        closeEntry(top);
        break;
      }
      stack.pop();
      closeEntry(top);
    }

    if (isSubtestSummary) {
      continue;
    }

    const parent = stack[stack.length - 1];
    if (parent !== undefined) {
      parent.hasChildren = true;
    }

    const prefix = namePrefix(stack);
    const fullName = prefix.length > 0 ? `${prefix} ${name}` : name;
    const file = nearestFile(stack);
    cases.push({
      fullName,
      status: tapStatus(isOk, directive),
      ...(file !== undefined ? { file } : {}),
    });
  }

  // A subtest that only groups nested results is a container, not a test of its own: counting it
  // would inflate the bound test numbers of an acceptance criterion.
  for (const entry of stack) {
    closeEntry(entry);
  }
  return cases.filter((_testCase, index) => !containerIndices.has(index));
}

/* -------------------------------------------------------------------------- */
/* coverage                                                                     */
/* -------------------------------------------------------------------------- */

interface CoverageCounts {
  covered: number;
  total: number;
}

function toCounts(value: unknown): CoverageCounts {
  if (!isRecord(value)) {
    return { covered: 0, total: 0 };
  }
  return { covered: toNumber(value.covered), total: toNumber(value.total) };
}

function toPercentage(counts: CoverageCounts, reported?: unknown): number {
  if (typeof reported === 'number' && Number.isFinite(reported)) {
    return reported;
  }
  if (counts.total <= 0) {
    return 0;
  }
  return round2((100 * counts.covered) / counts.total);
}

function toFileCoverage(value: unknown): NormalizedFileCoverage {
  const source = isRecord(value) ? value : {};
  const lines = toCounts(source.lines);
  const branches = toCounts(source.branches);
  const linePct = isRecord(source.lines) ? source.lines.pct : undefined;
  const branchPct = isRecord(source.branches) ? source.branches.pct : undefined;

  return {
    lines: { covered: lines.covered, total: lines.total, pct: toPercentage(lines, linePct) },
    branches: {
      covered: branches.covered,
      total: branches.total,
      pct: toPercentage(branches, branchPct),
    },
  };
}

function aggregateCoverage(files: NormalizedFileCoverage[]): NormalizedFileCoverage {
  const lines = { covered: 0, total: 0 };
  const branches = { covered: 0, total: 0 };
  for (const file of files) {
    lines.covered += file.lines.covered;
    lines.total += file.lines.total;
    branches.covered += file.branches.covered;
    branches.total += file.branches.total;
  }
  return {
    lines: { covered: lines.covered, total: lines.total, pct: toPercentage(lines) },
    branches: {
      covered: branches.covered,
      total: branches.total,
      pct: toPercentage(branches),
    },
  };
}

function parseIstanbulSummary(raw: string, sourcePath: string): NormalizedCoverage | null {
  const parsed = parseJson(raw, sourcePath, 'istanbul-json-summary coverage report');
  if (!isRecord(parsed)) {
    return null;
  }

  const byFile: Record<string, NormalizedFileCoverage> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'total') {
      continue;
    }
    if (!isRecord(value)) {
      continue;
    }
    const fileCoverage = toFileCoverage(value);
    const fileKey = normalizeCoverageFilePath(key);
    if (fileKey.length === 0) {
      continue;
    }
    byFile[fileKey] = fileCoverage;
  }

  const total = parsed.total === undefined
    ? aggregateCoverage(Object.values(byFile))
    : toFileCoverage(parsed.total);

  return { total, byFile };
}

function parseLcov(raw: string): NormalizedCoverage | null {
  const byFile: Record<string, NormalizedFileCoverage> = {};
  let current: { file: string; lines: CoverageCounts; branches: CoverageCounts } | null = null;

  const flush = (): void => {
    if (!current) {
      return;
    }
    const fileKey = normalizeCoverageFilePath(current.file);
    if (fileKey.length > 0) {
      byFile[fileKey] = {
        lines: {
          covered: current.lines.covered,
          total: current.lines.total,
          pct: toPercentage(current.lines),
        },
        branches: {
          covered: current.branches.covered,
          total: current.branches.total,
          pct: toPercentage(current.branches),
        },
      };
    }
    current = null;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const separator = line.indexOf(':');
    if (separator < 0) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();

    switch (key) {
      case 'SF':
        flush();
        current = {
          file: value,
          lines: { covered: 0, total: 0 },
          branches: { covered: 0, total: 0 },
        };
        break;
      case 'LF':
        if (current) {
          current.lines.total = toNumber(value);
        }
        break;
      case 'LH':
        if (current) {
          current.lines.covered = toNumber(value);
        }
        break;
      case 'BRF':
        if (current) {
          current.branches.total = toNumber(value);
        }
        break;
      case 'BRH':
        if (current) {
          current.branches.covered = toNumber(value);
        }
        break;
      case 'end_of_record':
        flush();
        break;
      default:
        break;
    }
  }
  flush();

  return { total: aggregateCoverage(Object.values(byFile)), byFile };
}

/* -------------------------------------------------------------------------- */
/* adapters                                                                     */
/* -------------------------------------------------------------------------- */

const jestJsonAdapter: UnitTestReportAdapter = {
  format: 'jest-json',
  parseTests: parseJestJson,
};

const junitAdapter: UnitTestReportAdapter = {
  format: 'junit',
  parseTests: (_raw: string, _sourcePath: string) => parseJunit(_raw),
};

const tapAdapter: UnitTestReportAdapter = {
  format: 'tap',
  parseTests: (_raw: string, _sourcePath: string) => parseTap(_raw),
};

const customReportAdapter: UnitTestReportAdapter = {
  format: 'custom',
  parseTests: (_raw: string, sourcePath: string) => {
    throw new ConfigError(
      `The unit test report format "custom" ${NOT_MACHINE_PARSEABLE_MESSAGE} (report: ${sourcePath}).`,
      { format: 'custom', sourcePath },
    );
  },
};

const istanbulAdapter: UnitCoverageAdapter = {
  format: 'istanbul-json-summary',
  parseCoverage: parseIstanbulSummary,
};

const lcovAdapter: UnitCoverageAdapter = {
  format: 'lcov',
  parseCoverage: (raw: string) => parseLcov(raw),
};

const noneCoverageAdapter: UnitCoverageAdapter = {
  format: 'none',
  parseCoverage: () => null,
};

const customCoverageAdapter: UnitCoverageAdapter = {
  format: 'custom',
  parseCoverage: (_raw: string, sourcePath: string) => {
    throw new ConfigError(
      `The unit coverage format "custom" ${NOT_MACHINE_PARSEABLE_MESSAGE} (report: ${sourcePath}).`,
      { format: 'custom', sourcePath },
    );
  },
};

export function getUnitTestReportAdapter(format: UnitReportFormat): UnitTestReportAdapter {
  switch (format) {
    case 'jest-json':
      return jestJsonAdapter;
    case 'junit':
      return junitAdapter;
    case 'tap':
      return tapAdapter;
    case 'custom':
      return customReportAdapter;
    default:
      throw new ConfigError(`Unsupported unit test report format: ${String(format)}`, {
        format,
      });
  }
}

export function getUnitCoverageAdapter(format: UnitCoverageFormat): UnitCoverageAdapter {
  switch (format) {
    case 'istanbul-json-summary':
      return istanbulAdapter;
    case 'lcov':
      return lcovAdapter;
    case 'none':
      return noneCoverageAdapter;
    case 'custom':
      return customCoverageAdapter;
    default:
      throw new ConfigError(`Unsupported unit coverage format: ${String(format)}`, { format });
  }
}
