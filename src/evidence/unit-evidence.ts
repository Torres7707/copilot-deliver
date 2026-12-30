import { type AcceptanceCriterion, extractAcIds } from '../core/spec-parser.js';
import type {
  NormalizedCoverage,
  NormalizedFileCoverage,
  NormalizedTestCase,
} from './unit-adapters.js';

export type UnitAcStatus = 'verified' | 'failed' | 'unverified';

export interface UnitAcCoverageEvaluation {
  sourceFiles: string[];
  matchedFiles: string[];
  missingPatterns: string[];
  linesPct: number;
  branchesPct: number;
  thresholds: { lines: number; branches: number };
}

export interface UnitAcEvaluation {
  id: string;
  status: UnitAcStatus;
  boundTests: string[];
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  notes: string[];
  coverage?: UnitAcCoverageEvaluation;
  onlyViolation: boolean;
}

export interface EvaluateLogicAcInput {
  acs: readonly AcceptanceCriterion[];
  testCases: readonly NormalizedTestCase[];
  coverage?: NormalizedCoverage;
  coverageThresholds: { lines: number; branches: number };
  defaultSourceFiles: readonly string[];
  /** Test files that contain `.only(`; every AC bound through them stays unverified. */
  onlyFiles?: readonly string[];
}

const GLOB_CHAR_PATTERN = /[*?]/;
const STATUS_RANK: Record<UnitAcStatus, number> = {
  verified: 0,
  unverified: 1,
  failed: 2,
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Normalizes a pattern or coverage key to a comparable posix path. */
function normalizePathToken(value: string): string {
  const posix = value.trim().replaceAll('\\', '/');
  const withoutPrefix = posix.replace(/^\.\//, '');
  return withoutPrefix.replace(/\/+$/, '');
}

function globToRegExp(pattern: string): RegExp {
  let source = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] ?? '';
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        while (pattern[index + 1] === '*') {
          index += 1;
        }
        if (pattern[index + 1] === '/') {
          index += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += escapeRegExp(char);
  }
  return new RegExp(`${source}$`);
}

function matchesPattern(pattern: string, fileKey: string): boolean {
  if (GLOB_CHAR_PATTERN.test(pattern)) {
    return globToRegExp(pattern).test(fileKey);
  }
  return fileKey === pattern || fileKey.startsWith(`${pattern}/`);
}

/**
 * Matches declared coverage scope patterns against coverage report file keys.
 *
 * A pattern containing `*`, `**` or `?` is treated as a glob; any other pattern matches the
 * exact file **and** every file underneath it as a directory prefix. A pattern that matches no
 * file is reported in `missingPatterns`.
 */
export function matchSourceFiles(
  patterns: readonly string[],
  fileKeys: readonly string[],
): { matched: string[]; missingPatterns: string[] } {
  const normalizedKeys = fileKeys.map((key) => normalizePathToken(key)).filter((key) => key.length > 0);
  const matchedSet = new Set<string>();
  const missingPatterns: string[] = [];

  for (const rawPattern of patterns) {
    const pattern = normalizePathToken(rawPattern);
    if (pattern.length === 0) {
      continue;
    }
    let patternMatched = false;
    for (const key of normalizedKeys) {
      if (matchesPattern(pattern, key)) {
        matchedSet.add(key);
        patternMatched = true;
      }
    }
    if (!patternMatched) {
      missingPatterns.push(pattern);
    }
  }

  const matched = normalizedKeys.filter((key) => matchedSet.has(key));
  return { matched: [...new Set(matched)], missingPatterns };
}

function aggregateCoverage(files: readonly NormalizedFileCoverage[]): {
  linesPct: number;
  branchesPct: number;
} {
  let linesCovered = 0;
  let linesTotal = 0;
  let branchesCovered = 0;
  let branchesTotal = 0;

  for (const file of files) {
    linesCovered += file.lines.covered;
    linesTotal += file.lines.total;
    branchesCovered += file.branches.covered;
    branchesTotal += file.branches.total;
  }

  // A metric with nothing to cover (for example a file without branches) counts as fully covered;
  // reporting 0% would fail the threshold for a scope that cannot be improved.
  return {
    linesPct: linesTotal > 0 ? round2((100 * linesCovered) / linesTotal) : 100,
    branchesPct: branchesTotal > 0 ? round2((100 * branchesCovered) / branchesTotal) : 100,
  };
}

function normalizeAcId(id: string): string {
  return extractAcIds(id)[0] ?? id.trim();
}

function demote(current: UnitAcStatus, next: UnitAcStatus): UnitAcStatus {
  return STATUS_RANK[next] > STATUS_RANK[current] ? next : current;
}

export interface BoundTestStats {
  boundTests: string[];
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
}

/**
 * Binds normalized test cases to an acceptance criterion and counts their statuses.
 * A test case binds when its full title contains the `AC-n` token.
 */
export function computeBoundTestStats(
  acId: string,
  testCases: readonly NormalizedTestCase[],
): BoundTestStats {
  const normalizedId = normalizeAcId(acId);
  const counts: Record<NormalizedTestCase['status'], number> = {
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
  };
  const boundTests: string[] = [];

  for (const testCase of testCases) {
    if (!extractAcIds(testCase.fullName).includes(normalizedId)) {
      continue;
    }
    counts[testCase.status] += 1;
    if (!boundTests.includes(testCase.fullName)) {
      boundTests.push(testCase.fullName);
    }
  }

  return {
    boundTests,
    passed: counts.passed,
    failed: counts.failed,
    skipped: counts.skipped,
    todo: counts.todo,
  };
}

/**
 * Resolves a declared coverage scope against a coverage report and aggregates the percentages
 * over the union of matched files.
 */
export function computeScopeCoverage(
  sourceFiles: readonly string[],
  coverage: NormalizedCoverage,
  thresholds: { lines: number; branches: number },
): UnitAcCoverageEvaluation {
  const { matched, missingPatterns } = matchSourceFiles(sourceFiles, Object.keys(coverage.byFile));
  const matchedCoverage = matched
    .map((key) => coverage.byFile[key])
    .filter((entry): entry is NormalizedFileCoverage => entry !== undefined);
  const { linesPct, branchesPct } = aggregateCoverage(matchedCoverage);

  return {
    sourceFiles: [...sourceFiles],
    matchedFiles: matched,
    missingPatterns,
    linesPct,
    branchesPct,
    thresholds: { lines: thresholds.lines, branches: thresholds.branches },
  };
}

/**
 * Evaluates acceptance criteria against normalized unit-test cases and an optional coverage report.
 *
 * The caller passes the criteria it wants evaluated (normally the `logic` ones). Status rules:
 * a failed bound test -> `failed`; a skipped/todo bound test, no bound test, or a bound test file
 * using `.only(` -> `unverified`; an unmatched coverage pattern or coverage below a threshold ->
 * `failed`; an unresolved coverage scope or a missing coverage report -> `unverified`.
 */
export function evaluateLogicAc(input: EvaluateLogicAcInput): UnitAcEvaluation[] {
  const thresholds = {
    lines: input.coverageThresholds.lines,
    branches: input.coverageThresholds.branches,
  };
  const onlyFiles = new Set(
    (input.onlyFiles ?? []).map((file) => normalizePathToken(file)).filter((file) => file.length > 0),
  );

  return input.acs.map((ac) => {
    const acId = normalizeAcId(ac.id);
    const notes: string[] = [];
    let status: UnitAcStatus = 'verified';

    const stats = computeBoundTestStats(acId, input.testCases);
    const boundTests = stats.boundTests;
    const passed = stats.passed;
    const failed = stats.failed;
    const skipped = stats.skipped;
    const todo = stats.todo;
    const bound = input.testCases.filter((testCase) =>
      extractAcIds(testCase.fullName).includes(acId),
    );
    let onlyViolation = false;

    for (const testCase of bound) {
      if (testCase.status !== 'passed') {
        notes.push(`Bound test "${testCase.fullName}" ended with status "${testCase.status}"`);
      }

      const file = testCase.file === undefined ? '' : normalizePathToken(testCase.file);
      if (file.length > 0 && onlyFiles.has(file)) {
        onlyViolation = true;
      }
    }

    if (bound.length === 0) {
      status = demote(status, 'unverified');
      notes.push(
        `No bound unit test found for ${acId}; a test binds only when its full title contains "${acId}"`,
      );
    }
    if (failed > 0) {
      status = demote(status, 'failed');
    }
    if (skipped > 0 || todo > 0) {
      status = demote(status, 'unverified');
      notes.push('Skipped or todo bound tests never count as a pass');
    }
    if (onlyViolation) {
      status = demote(status, 'unverified');
      notes.push('A bound test file uses .only(); other tests were not executed');
    }

    const declaredSources = ac.sourceFiles.length > 0 ? ac.sourceFiles : input.defaultSourceFiles;
    const sourceFiles = [...declaredSources];

    if (sourceFiles.length === 0) {
      status = demote(status, 'unverified');
      notes.push('No source files declared for this logic AC');
      return {
        id: ac.id,
        status,
        boundTests,
        passed,
        failed,
        skipped,
        todo,
        notes,
        onlyViolation,
      };
    }

    const coverageReport = input.coverage;
    if (!coverageReport) {
      status = demote(status, 'unverified');
      notes.push('No coverage report is available for this logic AC');
      return {
        id: ac.id,
        status,
        boundTests,
        passed,
        failed,
        skipped,
        todo,
        notes,
        onlyViolation,
        coverage: {
          sourceFiles,
          matchedFiles: [],
          missingPatterns: [],
          linesPct: 0,
          branchesPct: 0,
          thresholds,
        },
      };
    }

    const scope = computeScopeCoverage(sourceFiles, coverageReport, thresholds);
    const { missingPatterns, linesPct, branchesPct } = scope;

    if (missingPatterns.length > 0) {
      status = demote(status, 'failed');
      for (const pattern of missingPatterns) {
        notes.push(`Coverage scope pattern "${pattern}" matched no file in the coverage report`);
      }
    }

    if (linesPct < thresholds.lines) {
      status = demote(status, 'failed');
      notes.push(`Line coverage ${linesPct}% is below the configured threshold ${thresholds.lines}%`);
    }
    if (branchesPct < thresholds.branches) {
      status = demote(status, 'failed');
      notes.push(
        `Branch coverage ${branchesPct}% is below the configured threshold ${thresholds.branches}%`,
      );
    }

    return {
      id: ac.id,
      status,
      boundTests,
      passed,
      failed,
      skipped,
      todo,
      notes,
      onlyViolation,
      coverage: scope,
    };
  });
}
