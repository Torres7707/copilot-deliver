import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_COVERAGE_THRESHOLDS,
  type UnitCoverageFormat,
  type UnitEvidenceConfig,
  type UnitReportFormat,
} from '../core/config.js';
import type { GitClient } from '../core/git.js';
import { computeSha256, isContainedWithinRoot, isRegularFile, toPosixPath } from './helpers.js';
import type {
  NormalizedCoverage,
  NormalizedFileCoverage,
  NormalizedTestCase,
} from './unit-adapters.js';

// Matches `it.only(`, `test.only.each(`, `describe.only`, ... (any chained form).
const ONLY_CALL_PATTERN = /\b(?:it|test|describe|suite|context)\s*\.\s*only\b/;

export function defaultUnitConfig(): UnitEvidenceConfig {
  return {
    runner: 'custom',
    reportFormat: 'jest-json',
    coverageFormat: 'istanbul-json-summary',
    coverageThresholds: {
      lines: DEFAULT_COVERAGE_THRESHOLDS.lines,
      branches: DEFAULT_COVERAGE_THRESHOLDS.branches,
    },
    defaultSourceFiles: [],
  };
}

/** Canonical archive file name for a unit report format (undefined when not archivable). */
export function archivedUnitReportName(format: UnitReportFormat): string | undefined {
  switch (format) {
    case 'jest-json':
      return 'unit-results.json';
    case 'junit':
      return 'unit-results.xml';
    case 'tap':
      return 'unit-results.tap';
    default:
      return undefined;
  }
}

/** Canonical archive file name for a coverage format (undefined when not archivable). */
export function archivedCoverageReportName(format: UnitCoverageFormat): string | undefined {
  switch (format) {
    case 'istanbul-json-summary':
      return 'coverage-summary.json';
    case 'lcov':
      return 'coverage.lcov';
    default:
      return undefined;
  }
}

export function defaultUnitReportCandidates(format: UnitReportFormat): string[] {
  switch (format) {
    case 'jest-json':
      return [path.join('.copilot-deliver', 'unit-results.json')];
    case 'junit':
      return [path.join('.copilot-deliver', 'unit-results.xml')];
    case 'tap':
      return [path.join('.copilot-deliver', 'unit-results.tap')];
    default:
      return [];
  }
}

export function defaultCoverageReportCandidates(format: UnitCoverageFormat): string[] {
  switch (format) {
    case 'istanbul-json-summary':
      return [path.join('.copilot-deliver', 'coverage', 'coverage-summary.json')];
    case 'lcov':
      return [path.join('.copilot-deliver', 'coverage', 'lcov.info')];
    default:
      return [];
  }
}

/** CLI flag > config path > auto-discovered default (only when the file exists). */
export async function resolveOptionalReportPath(
  cwd: string,
  explicitPath: string | undefined,
  configuredPath: string | undefined,
  candidates: readonly string[],
): Promise<string | undefined> {
  if (explicitPath && explicitPath.trim().length > 0) {
    return path.resolve(cwd, explicitPath);
  }
  if (configuredPath && configuredPath.trim().length > 0) {
    return path.resolve(cwd, configuredPath);
  }
  for (const candidate of candidates) {
    const full = path.resolve(cwd, candidate);
    if (await isRegularFile(full)) {
      return full;
    }
  }
  return undefined;
}

/**
 * Relativizes a coverage report file key against the repository root and normalizes it to a
 * posix repo-relative path (istanbul writes absolute paths when it cannot relativize them).
 */
function toRepoRelativeCoverageKey(rawKey: string, root: string): string {
  const posix = rawKey.trim().replaceAll('\\', '/');
  const looksAbsolute = posix.startsWith('/') || /^[A-Za-z]:\//.test(posix);
  let relative = posix;
  if (looksAbsolute) {
    const computed = path.relative(root, posix);
    if (computed.length > 0 && !computed.startsWith('..') && !path.isAbsolute(computed)) {
      relative = computed;
    }
  }
  const normalized = path.posix.normalize(relative.replace(/^\.\//, ''));
  return normalized === '.' ? '' : normalized;
}

export function relativizeCoverageKeys(coverage: NormalizedCoverage, root: string): NormalizedCoverage {
  const byFile: Record<string, NormalizedFileCoverage> = {};
  for (const [key, value] of Object.entries(coverage.byFile)) {
    const normalized = toRepoRelativeCoverageKey(key, root);
    if (normalized.length === 0) {
      continue;
    }
    byFile[normalized] = value;
  }
  return { total: coverage.total, byFile };
}

/** Detects bound test files that contain `.only(`; those ACs can never be verified. */
export async function detectOnlyTestFiles(
  testCases: readonly NormalizedTestCase[],
  root: string,
): Promise<string[]> {
  const files = [
    ...new Set(
      testCases
        .map((testCase) => testCase.file)
        .filter((file): file is string => typeof file === 'string' && file.length > 0),
    ),
  ];
  const onlyFiles: string[] = [];

  for (const file of files) {
    const candidate = path.isAbsolute(file) ? file : path.resolve(root, file);
    if (!(await isRegularFile(candidate))) {
      continue;
    }
    const realTarget = await realpath(candidate).catch(() => candidate);
    if (!isContainedWithinRoot(root, realTarget)) {
      continue;
    }
    const raw = await readFile(realTarget, 'utf8').catch(() => null);
    if (raw !== null && ONLY_CALL_PATTERN.test(raw)) {
      onlyFiles.push(file);
    }
  }

  return onlyFiles;
}

/**
 * Files changed in the current working tree (undefined when the tree is clean or not a repository).
 * Used for the stale-test warning: a bound test file that was not touched by the current change may
 * still carry an `AC-n` token from an older requirement.
 */
export async function collectWorkingTreeChanges(
  git: GitClient,
  cwd: string,
): Promise<Set<string> | undefined> {
  if (!(await git.isGitRepo(cwd).catch(() => false))) {
    return undefined;
  }
  const status = await git.getStatusPorcelain(cwd).catch(() => [] as string[]);
  if (status.length === 0) {
    return undefined;
  }
  const changed = new Set<string>();
  for (const line of status) {
    const raw = line.slice(3).trim();
    const target = raw.includes(' -> ') ? (raw.split(' -> ').pop() ?? raw) : raw;
    const cleaned = target.replace(/^"|"$/g, '');
    changed.add(toPosixPath(cleaned));
  }
  return changed;
}

/** Repo-relative candidates for a test file path recorded by a report. */
export function testFileCandidates(file: string, realRoot: string): string[] {
  const posix = toPosixPath(file.trim());
  const candidates = new Set<string>();
  candidates.add(posix.replace(/^\.\//, ''));
  if (path.isAbsolute(file)) {
    const relative = path.relative(realRoot, file);
    if (relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      candidates.add(toPosixPath(relative));
    }
  }
  return [...candidates];
}

export async function archiveArtifact(
  sourcePath: string,
  outputDir: string,
  fileName: string,
): Promise<{ fileName: string; sha256: string }> {
  const bytes = await readFile(sourcePath);
  await writeFile(path.join(outputDir, fileName), bytes);
  return { fileName, sha256: computeSha256(bytes) };
}
