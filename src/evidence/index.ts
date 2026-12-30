import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  createDefaultConfig,
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_COVERAGE_THRESHOLDS,
  type DeliverConfig,
  loadConfig,
  parseConfigJson,
  type UnitCoverageFormat,
  type UnitEvidenceConfig,
  type UnitReportFormat,
  UnitCoverageFormatSchema,
  UnitReportFormatSchema,
} from '../core/config.js';
import { ConfigError } from '../core/errors.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import {
  type AcceptanceCriterion,
  type EvidenceMode,
  extractAcIds,
  type ParsedSpec,
  parseSpecMarkdown,
} from '../core/spec-parser.js';
import {
  getUnitCoverageAdapter,
  getUnitTestReportAdapter,
  type NormalizedCoverage,
  type NormalizedFileCoverage,
  type NormalizedTestCase,
} from './unit-adapters.js';
import {
  computeBoundTestStats,
  computeScopeCoverage,
  evaluateLogicAc,
  type UnitAcEvaluation,
} from './unit-evidence.js';
import {
  parseAxeAttachmentBody,
  type PlaywrightAnnotationLike,
  type PlaywrightReporterAxeAttachment,
  type PlaywrightReporterImageAttachment,
  type PlaywrightReporterTestEntry,
  type PlaywrightTestStatus,
} from './playwright-reporter.js';

export type EvidenceAcStatus = 'verified' | 'failed' | 'unverified';

export const EvidenceAcStatusSchema = z.enum(['verified', 'failed', 'unverified']);

export const EvidenceScreenshotSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  viewport: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
});

export const EvidenceModeSchema = z.enum(['ui', 'logic']);

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Per-AC unit test evidence. Every field is optional on old manifests. */
export const EvidenceUnitEvidenceSchema = z.object({
  runner: z.string().min(1),
  reportFormat: z.string().min(1),
  boundTests: z.array(z.string()),
  passed: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
  todo: z.number().int().min(0),
  reportPath: z.string().min(1),
  reportSha256: z.string().regex(SHA256_PATTERN),
});

/** Per-AC coverage evidence derived from the archived coverage report. */
export const EvidenceCoverageSchema = z.object({
  coverageFormat: z.string().min(1),
  reportPath: z.string().min(1),
  reportSha256: z.string().regex(SHA256_PATTERN),
  sourceFiles: z.array(z.string()),
  matchedFiles: z.array(z.string()),
  linesPct: z.number(),
  branchesPct: z.number(),
  thresholds: z.object({
    lines: z.number(),
    branches: z.number(),
  }),
});

export const EvidenceManifestUnitEvidenceSchema = z.object({
  runner: z.string().min(1),
  reportFormat: z.string().min(1),
  reportCommand: z.string().min(1).optional(),
  coverageFormat: z.string().min(1),
  reportPath: z.string().min(1),
  reportSha256: z.string().regex(SHA256_PATTERN),
  coverageReportPath: z.string().min(1).optional(),
  coverageSha256: z.string().regex(SHA256_PATTERN).optional(),
});

export const EvidenceAcEntrySchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  status: EvidenceAcStatusSchema,
  tests: z.array(z.string()),
  screenshots: z.array(EvidenceScreenshotSchema),
  axeViolations: z.number().int().min(0).optional(),
  notes: z.string().optional(),
  evidenceMode: EvidenceModeSchema.optional(),
  unitEvidence: EvidenceUnitEvidenceSchema.optional(),
  coverage: EvidenceCoverageSchema.optional(),
});

export const EvidenceManifestSchema = z.object({
  version: z.literal(1),
  specPath: z.string().min(1),
  specSlug: z.string().min(1),
  commitSha: z.string().min(1),
  generatedAt: z.string().min(1),
  entries: z.array(EvidenceAcEntrySchema),
  summary: z.object({
    total: z.number().int().min(0),
    verified: z.number().int().min(0),
    failed: z.number().int().min(0),
    unverified: z.number().int().min(0),
  }),
  unitEvidence: EvidenceManifestUnitEvidenceSchema.optional(),
  /** SHA-256 of the specification file the manifest was generated from (optional, additive). */
  specSha256: z.string().regex(SHA256_PATTERN).optional(),
});

export interface EvidenceOptions {
  cwd?: string;
  specPath: string;
  playwrightReportPath?: string;
  axeReportPath?: string;
  /** Machine-readable unit test report (CLI flag > config > auto-discovered default). */
  unitReportPath?: string;
  /** Unit coverage report (CLI flag > config > auto-discovered default). */
  coverageReportPath?: string;
  outputDir?: string;
  commitSha?: string;
  configPath?: string;
  git?: GitClient;
}

export interface EvidenceAcEntry {
  id: string;
  description: string;
  status: EvidenceAcStatus;
  tests: string[];
  screenshots: Array<{
    path: string;
    sha256: string;
    viewport?: string;
    state?: string;
  }>;
  axeViolations?: number;
  notes?: string;
  evidenceMode?: EvidenceMode;
  unitEvidence?: {
    runner: string;
    reportFormat: string;
    boundTests: string[];
    passed: number;
    failed: number;
    skipped: number;
    todo: number;
    reportPath: string;
    reportSha256: string;
  };
  coverage?: {
    coverageFormat: string;
    reportPath: string;
    reportSha256: string;
    sourceFiles: string[];
    matchedFiles: string[];
    linesPct: number;
    branchesPct: number;
    thresholds: { lines: number; branches: number };
  };
}

export interface EvidenceManifest {
  version: 1;
  specPath: string;
  specSlug: string;
  specSha256?: string;
  commitSha: string;
  generatedAt: string;
  entries: EvidenceAcEntry[];
  summary: {
    total: number;
    verified: number;
    failed: number;
    unverified: number;
  };
  unitEvidence?: {
    runner: string;
    reportFormat: string;
    reportCommand?: string;
    coverageFormat: string;
    reportPath: string;
    reportSha256: string;
    coverageReportPath?: string;
    coverageSha256?: string;
  };
}

export interface EvidenceResult {
  ok: boolean;
  manifestPath: string;
  markdownTable: string;
  manifest: EvidenceManifest;
}

export interface EvidenceIntegrityResult {
  ok: boolean;
  commitMatches: boolean;
  expectedCommitSha: string;
  actualCommitSha?: string;
  missingFiles: string[];
  hashMismatches: Array<{
    path: string;
    expected: string;
    actual: string;
  }>;
  /** Problems found in the archived unit-test / coverage artifacts (empty for ui-only manifests). */
  unitEvidenceMismatches: string[];
}

interface ParsedAxeReport {
  globalViolations?: number;
  byAc: Map<string, number>;
  reports: Array<{
    acId?: string;
    route?: string;
    violations: number;
  }>;
}

const IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp|gif)$/i;
const DEFAULT_OUTPUT_SUBDIR = path.join('.copilot-deliver', 'evidence');
const AUTO_PLAYWRIGHT_REPORT_CANDIDATES: readonly string[] = [
  path.join('.copilot-deliver', 'evidence', 'playwright-raw.json'),
  path.join('playwright-report', 'results.json'),
  path.join('test-results', 'results.json'),
];
const PROJECT_ROOT_MARKERS: readonly string[] = ['.git', '.copilot-deliver.json', 'package.json'];

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function isContainedWithinRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function loadOptionalEvidenceConfig(
  cwd: string,
  configPath?: string,
): Promise<DeliverConfig | null> {
  if (configPath) {
    return loadConfig(cwd, configPath);
  }
  const defaultPath = path.resolve(cwd, DEFAULT_CONFIG_FILENAME);
  if (!(await isRegularFile(defaultPath))) {
    return null;
  }
  return loadConfig(cwd);
}

function formatRelativeOrAbsolute(cwd: string, targetPath: string): string {
  const rel = path.relative(cwd, targetPath);
  if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return targetPath;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(filePath: string, label: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Unable to read ${label} at ${filePath}: ${message}`, {
      path: filePath,
    }, { cause: err });
  }

  try {
    return JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid JSON in ${label} at ${filePath}: ${message}`, {
      path: filePath,
    }, { cause: err });
  }
}

function computeSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeStatus(raw: unknown): PlaywrightTestStatus {
  if (
    raw === 'passed' ||
    raw === 'failed' ||
    raw === 'timedOut' ||
    raw === 'skipped' ||
    raw === 'interrupted'
  ) {
    return raw;
  }
  if (raw === 'expected' || raw === 'flaky') {
    return 'passed';
  }
  return 'failed';
}

function asAnnotationArray(value: unknown): PlaywrightAnnotationLike[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: PlaywrightAnnotationLike[] = [];
  for (const item of value) {
    if (typeof item === 'object' && item !== null && 'type' in item) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.type === 'string') {
        result.push({
          type: rec.type,
          description: typeof rec.description === 'string' ? rec.description : undefined,
        });
      }
    }
  }
  return result;
}

function extractAnnotationValue(
  annotations: readonly PlaywrightAnnotationLike[],
  typeName: string,
): string | undefined {
  const target = typeName.toLowerCase();
  for (const annotation of annotations) {
    if (annotation.type.trim().toLowerCase() === target) {
      const value = annotation.description?.trim();
      if (value && value.length > 0) {
        return value;
      }
    }
  }
  return undefined;
}

function collectAcIds(
  title: string,
  annotations: readonly PlaywrightAnnotationLike[],
): string[] {
  const parts: string[] = [title];
  for (const annotation of annotations) {
    if (annotation.type.trim().toLowerCase() === 'ac' && annotation.description) {
      for (const token of annotation.description.split(',')) {
        const trimmed = token.trim();
        if (trimmed.length > 0) {
          parts.push(trimmed);
        }
      }
    }
  }
  return extractAcIds(parts.join(' '));
}

function normalizeFormatAEntry(raw: unknown): PlaywrightReporterTestEntry | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const title = typeof rec.title === 'string' ? rec.title : '';
  const fullTitle = typeof rec.fullTitle === 'string' && rec.fullTitle.length > 0 ? rec.fullTitle : title;
  const acIdsRaw = Array.isArray(rec.acIds)
    ? rec.acIds.filter((id): id is string => typeof id === 'string')
    : [];
  const acIds = extractAcIds([...acIdsRaw, title].join(' '));

  const images: PlaywrightReporterImageAttachment[] = [];
  if (Array.isArray(rec.images)) {
    for (const item of rec.images) {
      if (typeof item === 'object' && item !== null) {
        const img = item as Record<string, unknown>;
        if (typeof img.path === 'string' && img.path.length > 0) {
          images.push({
            path: img.path,
            name: typeof img.name === 'string' ? img.name : path.basename(img.path),
            contentType: typeof img.contentType === 'string' ? img.contentType : 'image/png',
          });
        }
      }
    }
  }

  const axe: PlaywrightReporterAxeAttachment[] = [];
  if (Array.isArray(rec.axe)) {
    for (const item of rec.axe) {
      if (typeof item === 'object' && item !== null) {
        const a = item as Record<string, unknown>;
        const axeEntry: PlaywrightReporterAxeAttachment = {
          name: typeof a.name === 'string' ? a.name : 'axe',
        };
        if (typeof a.path === 'string') {
          axeEntry.path = a.path;
        }
        if (Array.isArray(a.violations)) {
          axeEntry.violations = a.violations;
        }
        if (typeof a.violationCount === 'number' && Number.isFinite(a.violationCount)) {
          axeEntry.violationCount = a.violationCount;
        }
        axe.push(axeEntry);
      }
    }
  }

  const entry: PlaywrightReporterTestEntry = {
    title,
    fullTitle,
    status: normalizeStatus(rec.status),
    durationMs: typeof rec.durationMs === 'number' ? Math.round(rec.durationMs) : 0,
    acIds,
    images,
    axe,
  };
  if (typeof rec.state === 'string' && rec.state.length > 0) {
    entry.state = rec.state;
  }
  if (typeof rec.route === 'string' && rec.route.length > 0) {
    entry.route = rec.route;
  }
  if (typeof rec.viewport === 'string' && rec.viewport.length > 0) {
    entry.viewport = rec.viewport;
  }
  return entry;
}

function collectBuiltInSuiteTests(
  suites: unknown[],
  parentTitles: string[],
  out: PlaywrightReporterTestEntry[],
): void {
  for (const rawSuite of suites) {
    if (typeof rawSuite !== 'object' || rawSuite === null) {
      continue;
    }
    const suite = rawSuite as Record<string, unknown>;
    const suiteTitle = typeof suite.title === 'string' ? suite.title : '';
    const nextTitles = suiteTitle.length > 0 ? [...parentTitles, suiteTitle] : parentTitles;

    if (Array.isArray(suite.specs)) {
      for (const rawSpec of suite.specs) {
        if (typeof rawSpec !== 'object' || rawSpec === null) {
          continue;
        }
        const spec = rawSpec as Record<string, unknown>;
        const specTitle = typeof spec.title === 'string' ? spec.title : '';
        const specAnnotations = asAnnotationArray(spec.annotations);
        const fullTitle = [...nextTitles, specTitle].filter((part) => part.length > 0).join(' > ');
        const specTests = Array.isArray(spec.tests) ? spec.tests : [];

        for (const rawTest of specTests) {
          if (typeof rawTest !== 'object' || rawTest === null) {
            continue;
          }
          const testRec = rawTest as Record<string, unknown>;
          const testAnnotations = [
            ...specAnnotations,
            ...asAnnotationArray(testRec.annotations),
          ];
          const results = Array.isArray(testRec.results) ? testRec.results : [];
          const lastResult =
            results.length > 0 && typeof results[results.length - 1] === 'object'
              ? (results[results.length - 1] as Record<string, unknown>)
              : undefined;

          const attachments = Array.isArray(lastResult?.attachments)
            ? lastResult.attachments
            : [];
          const images: PlaywrightReporterImageAttachment[] = [];
          const axe: PlaywrightReporterAxeAttachment[] = [];

          for (const rawAtt of attachments) {
            if (typeof rawAtt !== 'object' || rawAtt === null) {
              continue;
            }
            const att = rawAtt as Record<string, unknown>;
            const attName = typeof att.name === 'string' ? att.name : '';
            const contentType = typeof att.contentType === 'string' ? att.contentType : '';
            const attPath = typeof att.path === 'string' && att.path.length > 0 ? att.path : undefined;

            if (
              attPath &&
              (contentType.toLowerCase().startsWith('image/') || IMAGE_EXT_PATTERN.test(attPath))
            ) {
              images.push({
                path: attPath,
                name: attName || path.basename(attPath),
                contentType: contentType || 'image/png',
              });
            }

            if (/axe/i.test(attName) && (attPath !== undefined || att.body !== undefined)) {
              const rawBody = att.body;
              const parsedBody =
                typeof rawBody === 'string' ||
                Buffer.isBuffer(rawBody) ||
                rawBody instanceof Uint8Array ||
                (typeof rawBody === 'object' && rawBody !== null)
                  ? parseAxeAttachmentBody(
                      rawBody as Buffer | Uint8Array | string | Record<string, unknown>,
                    )
                  : undefined;

              const axeEntry: PlaywrightReporterAxeAttachment = { name: attName };
              if (attPath !== undefined) {
                axeEntry.path = attPath;
              }
              if (parsedBody?.violations !== undefined) {
                axeEntry.violations = parsedBody.violations;
              }
              if (parsedBody?.violationCount !== undefined) {
                axeEntry.violationCount = parsedBody.violationCount;
              }
              axe.push(axeEntry);
            }
          }

          const entry: PlaywrightReporterTestEntry = {
            title: specTitle,
            fullTitle,
            status: normalizeStatus(lastResult?.status ?? testRec.status),
            durationMs:
              typeof lastResult?.duration === 'number' ? Math.round(lastResult.duration) : 0,
            acIds: collectAcIds(specTitle, testAnnotations),
            images,
            axe,
          };

          const state = extractAnnotationValue(testAnnotations, 'state');
          if (state !== undefined) {
            entry.state = state;
          }
          const route = extractAnnotationValue(testAnnotations, 'route');
          if (route !== undefined) {
            entry.route = route;
          }
          const viewport = extractAnnotationValue(testAnnotations, 'viewport');
          if (viewport !== undefined) {
            entry.viewport = viewport;
          }
          out.push(entry);
        }
      }
    }

    if (Array.isArray(suite.suites)) {
      collectBuiltInSuiteTests(suite.suites, nextTitles, out);
    }
  }
}

function parsePlaywrightReportPayload(
  payload: unknown,
  sourcePath: string,
): PlaywrightReporterTestEntry[] {
  if (typeof payload !== 'object' || payload === null) {
    throw new ConfigError(`Unrecognized Playwright report format at ${sourcePath}`);
  }
  const rec = payload as Record<string, unknown>;

  // Format A: CopilotDeliverPlaywrightReporter output
  if (Array.isArray(rec.tests)) {
    const entries: PlaywrightReporterTestEntry[] = [];
    for (const item of rec.tests) {
      const normalized = normalizeFormatAEntry(item);
      if (normalized !== null) {
        entries.push(normalized);
      }
    }
    return entries;
  }

  // Format B: Built-in Playwright --reporter=json nested suites
  if (Array.isArray(rec.suites)) {
    const entries: PlaywrightReporterTestEntry[] = [];
    collectBuiltInSuiteTests(rec.suites, [], entries);
    return entries;
  }

  throw new ConfigError(
    `Unrecognized Playwright report format at ${sourcePath}: expected "tests" or "suites" array`,
  );
}

function parseAxeReportPayload(payload: unknown, sourcePath: string): ParsedAxeReport {
  if (typeof payload !== 'object' || payload === null) {
    throw new ConfigError(`Invalid axe report format at ${sourcePath}`);
  }
  const rec = payload as Record<string, unknown>;
  const parsed: ParsedAxeReport = {
    byAc: new Map<string, number>(),
    reports: [],
  };

  if (Array.isArray(rec.violations)) {
    parsed.globalViolations = rec.violations.length;
  }

  if (typeof rec.byAc === 'object' && rec.byAc !== null && !Array.isArray(rec.byAc)) {
    for (const [rawKey, rawVal] of Object.entries(rec.byAc as Record<string, unknown>)) {
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) {
        continue;
      }
      const normalizedIds = extractAcIds(rawKey);
      const key = normalizedIds[0] ?? rawKey.toUpperCase();
      parsed.byAc.set(key, (parsed.byAc.get(key) ?? 0) + Math.round(rawVal));
    }
  }

  if (Array.isArray(rec.reports)) {
    for (const rawItem of rec.reports) {
      if (typeof rawItem !== 'object' || rawItem === null) {
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const violations = Array.isArray(item.violations) ? item.violations.length : 0;
      const acRaw = typeof item.ac === 'string' ? extractAcIds(item.ac)[0] : undefined;
      const route = typeof item.route === 'string' && item.route.length > 0 ? item.route : undefined;
      parsed.reports.push({
        acId: acRaw,
        route,
        violations,
      });
    }
  }

  return parsed;
}

async function resolveArtifactPath(
  rawPath: string,
  cwd: string,
  realRoot: string,
  reportDir?: string,
  requireImageExtension = false,
): Promise<{ ok: true; realPath: string; relPath: string } | { ok: false; reason: string }> {
  const candidates: string[] = [];
  if (path.isAbsolute(rawPath)) {
    candidates.push(rawPath);
  } else {
    candidates.push(path.resolve(cwd, rawPath));
    if (reportDir) {
      candidates.push(path.resolve(reportDir, rawPath));
    }
  }

  for (const candidate of candidates) {
    if (!(await isRegularFile(candidate))) {
      continue;
    }
    const realTarget = await realpath(candidate).catch(() => candidate);
    if (!isContainedWithinRoot(realRoot, realTarget)) {
      return {
        ok: false,
        reason: `Artifact path escapes repository root: ${rawPath}`,
      };
    }
    if (requireImageExtension && !IMAGE_EXT_PATTERN.test(realTarget)) {
      return {
        ok: false,
        reason: `Screenshot path does not have an allowed image extension (.png, .jpg, .jpeg, .webp, .gif): ${rawPath}`,
      };
    }
    return {
      ok: true,
      realPath: realTarget,
      relPath: toPosixPath(path.relative(realRoot, realTarget)),
    };
  }

  return { ok: false, reason: `Missing artifact: ${rawPath}` };
}

// Matches `it.only(`, `test.only.each(`, `describe.only`, ... (any chained form).
const ONLY_CALL_PATTERN = /\b(?:it|test|describe|suite|context)\s*\.\s*only\b/;

function defaultUnitConfig(): UnitEvidenceConfig {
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
function archivedUnitReportName(format: UnitReportFormat): string | undefined {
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
function archivedCoverageReportName(format: UnitCoverageFormat): string | undefined {
  switch (format) {
    case 'istanbul-json-summary':
      return 'coverage-summary.json';
    case 'lcov':
      return 'coverage.lcov';
    default:
      return undefined;
  }
}

function defaultUnitReportCandidates(format: UnitReportFormat): string[] {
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

function defaultCoverageReportCandidates(format: UnitCoverageFormat): string[] {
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
async function resolveOptionalReportPath(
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

function relativizeCoverageKeys(coverage: NormalizedCoverage, root: string): NormalizedCoverage {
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
async function detectOnlyTestFiles(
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
async function collectWorkingTreeChanges(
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
function testFileCandidates(file: string, realRoot: string): string[] {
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

async function archiveArtifact(
  sourcePath: string,
  outputDir: string,
  fileName: string,
): Promise<{ fileName: string; sha256: string }> {
  const bytes = await readFile(sourcePath);
  await writeFile(path.join(outputDir, fileName), bytes);
  return { fileName, sha256: computeSha256(bytes) };
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replaceAll('|', '\\|');
}

function formatScreenshotsCell(screenshots: EvidenceAcEntry['screenshots']): string {
  if (screenshots.length === 0) {
    return '_None_';
  }
  return screenshots
    .map((shot) => {
      const meta: string[] = [];
      if (shot.viewport) {
        meta.push(escapeMarkdownCell(shot.viewport));
      }
      if (shot.state) {
        meta.push(escapeMarkdownCell(shot.state));
      }
      meta.push(`\`sha256:${shot.sha256}\``);
      return `\`${escapeMarkdownCell(shot.path)}\` (${meta.join(', ')})`;
    })
    .join('<br>');
}

interface LogicEntryContext {
  unitConfig: UnitEvidenceConfig;
  unitNotes: readonly string[];
  archivedUnitReport?: { fileName: string; sha256: string };
  archivedCoverage?: { fileName: string; sha256: string };
  /** Bound test files that were not modified in the current working tree (stale-test warning). */
  staleTestFiles?: readonly string[];
}

function buildLogicEntry(
  ac: AcceptanceCriterion,
  evaluation: UnitAcEvaluation | undefined,
  context: LogicEntryContext,
): EvidenceAcEntry {
  const notes = [...context.unitNotes];
  const entry: EvidenceAcEntry = {
    id: ac.id,
    description: ac.description,
    status: evaluation?.status ?? 'unverified',
    tests: evaluation?.boundTests ?? [],
    screenshots: [],
    evidenceMode: 'logic',
  };

  if (evaluation) {
    notes.push(...evaluation.notes);
  } else {
    notes.push('No unit evidence could be evaluated for this logic acceptance criterion');
  }

  const staleFiles = context.staleTestFiles ?? [];
  if (staleFiles.length > 0) {
    notes.push(
      `Stale test warning: the bound test file(s) ${staleFiles.join(', ')} were not modified in the current working tree; the recorded result may come from an older test run - verify that the assertions really cover this criterion`,
    );
  }

  if (notes.length > 0) {
    entry.notes = notes.join('; ');
  }

  if (evaluation && context.archivedUnitReport) {
    entry.unitEvidence = {
      runner: context.unitConfig.runner,
      reportFormat: context.unitConfig.reportFormat,
      boundTests: evaluation.boundTests,
      passed: evaluation.passed,
      failed: evaluation.failed,
      skipped: evaluation.skipped,
      todo: evaluation.todo,
      reportPath: context.archivedUnitReport.fileName,
      reportSha256: context.archivedUnitReport.sha256,
    };
  }

  const coverage = evaluation?.coverage;
  if (coverage && context.archivedCoverage) {
    entry.coverage = {
      coverageFormat: context.unitConfig.coverageFormat,
      reportPath: context.archivedCoverage.fileName,
      reportSha256: context.archivedCoverage.sha256,
      sourceFiles: coverage.sourceFiles,
      matchedFiles: coverage.matchedFiles,
      linesPct: coverage.linesPct,
      branchesPct: coverage.branchesPct,
      thresholds: coverage.thresholds,
    };
  }

  return entry;
}

const UI_TABLE_HEADER =
  '| AC | Requirement | Tests | Screenshots (Viewport & SHA-256) | Axe | Status | Verifier Visual Check |';
const UI_TABLE_SEPARATOR = '| --- | --- | --- | --- | --- | --- | --- |';
const LOGIC_TABLE_HEADER =
  '| AC | Requirement | Unit Tests | Coverage | Evidence Artifact | Axe | Status |';
const LOGIC_TABLE_SEPARATOR = '| --- | --- | --- | --- | --- | --- | --- |';

function buildMechanicalNote(entries: readonly EvidenceAcEntry[]): string {
  if (entries.length === 0) {
    return '> **Note:** No acceptance criteria entries were found in the specification. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.';
  }
  if (entries.every((entry) => entry.status === 'verified')) {
    return '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is verified. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.';
  }
  return '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is incomplete or failed for one or more acceptance criteria. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.';
}

function renderUiRow(entry: EvidenceAcEntry): string {
  const testsCell =
    entry.tests.length > 0
      ? entry.tests.map((testName) => escapeMarkdownCell(testName)).join('<br>')
      : '_None_';
  const axeCell =
    entry.axeViolations === undefined
      ? 'N/A'
      : entry.axeViolations === 0
        ? '0 violations'
        : `${entry.axeViolations} violation(s)`;
  return `| ${escapeMarkdownCell(entry.id)} | ${escapeMarkdownCell(entry.description || '_No description_')} | ${testsCell} | ${formatScreenshotsCell(entry.screenshots)} | ${axeCell} | ${entry.status.toUpperCase()} | _Pending read-only verifier_ |`;
}

function formatSha256Prefix(sha256: string): string {
  return `sha256:${sha256.slice(0, 8)}...`;
}

function renderLogicRow(entry: EvidenceAcEntry): string {
  const unit = entry.unitEvidence;
  const boundTests = unit?.boundTests ?? entry.tests;
  const passed = unit?.passed ?? 0;
  const unitCell = [
    `${passed} passed / ${boundTests.length} bound`,
    ...boundTests.map((name) => escapeMarkdownCell(name)),
  ].join('<br>');

  const coverage = entry.coverage;
  const coverageCell = coverage
    ? [
        `lines ${coverage.linesPct}% (>= ${coverage.thresholds.lines}%)`,
        `branches ${coverage.branchesPct}% (>= ${coverage.thresholds.branches}%)`,
        ...coverage.matchedFiles.map((file) => escapeMarkdownCell(file)),
      ].join('<br>')
    : 'N/A (no coverage scope recorded for this logic AC)';

  const artifacts: string[] = [];
  if (unit) {
    artifacts.push(
      `${escapeMarkdownCell(unit.reportPath)} (${formatSha256Prefix(unit.reportSha256)})`,
    );
  }
  if (coverage) {
    artifacts.push(
      `${escapeMarkdownCell(coverage.reportPath)} (${formatSha256Prefix(coverage.reportSha256)})`,
    );
  }
  const artifactCell = artifacts.length > 0 ? artifacts.join('<br>') : '_None_';

  return `| ${escapeMarkdownCell(entry.id)} | ${escapeMarkdownCell(entry.description || '_No description_')} | ${unitCell} | ${coverageCell} | ${artifactCell} | N/A | ${entry.status.toUpperCase()} |`;
}

export function renderEvidenceMarkdownTable(entries: readonly EvidenceAcEntry[]): string {
  const note = buildMechanicalNote(entries);
  const logicEntries = entries.filter((entry) => entry.evidenceMode === 'logic');

  if (logicEntries.length === 0) {
    const lines: string[] = [
      note,
      '',
      UI_TABLE_HEADER,
      UI_TABLE_SEPARATOR,
      ...entries.map((entry) => renderUiRow(entry)),
    ];
    return `${lines.join('\n')}\n`;
  }

  const uiEntries = entries.filter((entry) => entry.evidenceMode !== 'logic');
  const lines: string[] = [
    note,
    '',
    '## UI Acceptance Criteria',
    '',
    UI_TABLE_HEADER,
    UI_TABLE_SEPARATOR,
    ...uiEntries.map((entry) => renderUiRow(entry)),
    '',
    '## Logic Acceptance Criteria',
    '',
    LOGIC_TABLE_HEADER,
    LOGIC_TABLE_SEPARATOR,
    ...logicEntries.map((entry) => renderLogicRow(entry)),
  ];

  return `${lines.join('\n')}\n`;
}

async function resolveCommitSha(cwd: string, options: EvidenceOptions): Promise<string> {
  const explicit = options.commitSha?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const git = options.git ?? new ExecGitClient();
  if (!(await git.isGitRepo(cwd))) {
    throw new ConfigError(
      'Unable to resolve commitSha outside a git repository; pass --commit-sha explicitly.',
    );
  }
  return git.getHeadSha(cwd);
}

export async function runEvidence(options: EvidenceOptions): Promise<EvidenceResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const git = options.git ?? new ExecGitClient();
  const realCwd = await realpath(cwd).catch(() => cwd);
  const inGitRepo = await git.isGitRepo(cwd).catch(() => false);
  const realRoot = inGitRepo
    ? await realpath(await git.getRepoRoot(cwd).catch(() => realCwd)).catch(() => realCwd)
    : realCwd;

  const config = await loadOptionalEvidenceConfig(cwd, options.configPath);
  const absSpecPath = path.resolve(cwd, options.specPath);

  let specRaw: string;
  try {
    specRaw = await readFile(absSpecPath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Unable to read spec file at ${absSpecPath}: ${message}`,
      { path: absSpecPath },
      { cause: err },
    );
  }

  const parsedSpec = parseSpecMarkdown(specRaw, absSpecPath);
  const commitSha = await resolveCommitSha(cwd, { ...options, git });

  let effectivePlaywrightPath: string | undefined;
  if (options.playwrightReportPath) {
    effectivePlaywrightPath = path.resolve(cwd, options.playwrightReportPath);
  } else if (config?.evidence.playwrightReportPath) {
    effectivePlaywrightPath = path.resolve(cwd, config.evidence.playwrightReportPath);
  } else {
    for (const candidate of AUTO_PLAYWRIGHT_REPORT_CANDIDATES) {
      const full = path.resolve(cwd, candidate);
      if (await isRegularFile(full)) {
        effectivePlaywrightPath = full;
        break;
      }
    }
  }

  let playwrightReportDir: string | undefined;
  let normalizedTests: PlaywrightReporterTestEntry[] = [];
  if (effectivePlaywrightPath) {
    playwrightReportDir = path.dirname(effectivePlaywrightPath);
    const payload = await readJsonFile(effectivePlaywrightPath, 'Playwright report');
    normalizedTests = parsePlaywrightReportPayload(payload, effectivePlaywrightPath);
  }

  let effectiveAxePath: string | undefined;
  if (options.axeReportPath) {
    effectiveAxePath = path.resolve(cwd, options.axeReportPath);
  } else if (config?.evidence.axeReportPath) {
    const candidate = path.resolve(cwd, config.evidence.axeReportPath);
    if (await isRegularFile(candidate)) {
      effectiveAxePath = candidate;
    }
  }

  let axeReport: ParsedAxeReport | undefined;
  if (effectiveAxePath) {
    const payload = await readJsonFile(effectiveAxePath, 'axe report');
    axeReport = parseAxeReportPayload(payload, effectiveAxePath);
  }

  const configuredOutputDir = options.outputDir ?? config?.evidence.outputDir;
  const outputDir = configuredOutputDir
    ? path.resolve(cwd, configuredOutputDir)
    : path.resolve(cwd, DEFAULT_OUTPUT_SUBDIR);
  await mkdir(outputDir, { recursive: true });

  const unitConfig: UnitEvidenceConfig = config?.evidence.unit ?? defaultUnitConfig();
  const logicAcs = parsedSpec.acceptanceCriteria.filter((ac) => ac.evidenceMode === 'logic');
  const unitNotes: string[] = [];
  let unitTestCases: NormalizedTestCase[] = [];
  let unitCoverage: NormalizedCoverage | undefined;
  let archivedUnitReport: { fileName: string; sha256: string } | undefined;
  let archivedCoverage: { fileName: string; sha256: string } | undefined;
  const logicEvaluations = new Map<string, UnitAcEvaluation>();

  if (logicAcs.length > 0) {
    const unitReportPath = await resolveOptionalReportPath(
      cwd,
      options.unitReportPath,
      unitConfig.reportPath,
      defaultUnitReportCandidates(unitConfig.reportFormat),
    );
    const unitArchiveName = archivedUnitReportName(unitConfig.reportFormat);

    if (unitConfig.reportFormat === 'custom') {
      unitNotes.push(
        'evidence.unit.reportFormat is "custom", which is not machine-parseable by copilot-deliver',
      );
    } else if (!unitReportPath) {
      unitNotes.push('No unit test report was found for the logic acceptance criteria');
    } else {
      const rawUnitReport = await readFile(unitReportPath, 'utf8').catch(() => null);
      if (rawUnitReport === null) {
        unitNotes.push(`Unable to read the unit test report at ${unitReportPath}`);
      } else {
        try {
          unitTestCases = getUnitTestReportAdapter(unitConfig.reportFormat).parseTests(
            rawUnitReport,
            unitReportPath,
          );
          if (unitArchiveName) {
            archivedUnitReport = await archiveArtifact(unitReportPath, outputDir, unitArchiveName);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          unitNotes.push(`Unable to parse the unit test report at ${unitReportPath}: ${message}`);
        }
      }
    }

    if (unitConfig.coverageFormat === 'none') {
      unitNotes.push('evidence.unit.coverageFormat is "none"; no coverage evidence is available');
    } else {
      const coverageReportPath = await resolveOptionalReportPath(
        cwd,
        options.coverageReportPath,
        unitConfig.coverageReportPath,
        defaultCoverageReportCandidates(unitConfig.coverageFormat),
      );
      if (!coverageReportPath) {
        unitNotes.push('No coverage report was found for the logic acceptance criteria');
      } else {
        const rawCoverage = await readFile(coverageReportPath, 'utf8').catch(() => null);
        if (rawCoverage === null) {
          unitNotes.push(`Unable to read the coverage report at ${coverageReportPath}`);
        } else {
          const coverageArchiveName = archivedCoverageReportName(unitConfig.coverageFormat);
          if (coverageArchiveName) {
            archivedCoverage = await archiveArtifact(
              coverageReportPath,
              outputDir,
              coverageArchiveName,
            );
          }
          try {
            const parsedCoverage = getUnitCoverageAdapter(unitConfig.coverageFormat).parseCoverage(
              rawCoverage,
              coverageReportPath,
            );
            if (parsedCoverage) {
              unitCoverage = relativizeCoverageKeys(parsedCoverage, realRoot);
            } else {
              unitNotes.push(
                `The coverage report at ${coverageReportPath} contains no usable data`,
              );
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            unitNotes.push(`Unable to parse the coverage report at ${coverageReportPath}: ${message}`);
          }
        }
      }
    }

    const onlyFiles = await detectOnlyTestFiles(unitTestCases, realRoot);
    for (const evaluation of evaluateLogicAc({
      acs: logicAcs,
      testCases: unitTestCases,
      coverage: unitCoverage,
      coverageThresholds: unitConfig.coverageThresholds,
      defaultSourceFiles: unitConfig.defaultSourceFiles,
      onlyFiles,
    })) {
      logicEvaluations.set(evaluation.id, evaluation);
    }
  }

  const workingTreeChanges = await collectWorkingTreeChanges(git, cwd);

  const entries: EvidenceAcEntry[] = [];
  for (const ac of parsedSpec.acceptanceCriteria) {
    if (ac.evidenceMode === 'logic') {
      const boundFiles = [
        ...new Set(
          unitTestCases
            .filter((testCase) => extractAcIds(testCase.fullName).includes(ac.id))
            .map((testCase) => testCase.file)
            .filter((file): file is string => typeof file === 'string' && file.length > 0),
        ),
      ];
      const staleTestFiles =
        workingTreeChanges !== undefined && boundFiles.length > 0
          ? boundFiles.filter(
              (file) =>
                !testFileCandidates(file, realRoot).some((candidate) =>
                  workingTreeChanges.has(candidate),
                ),
            )
          : [];
      entries.push(
        buildLogicEntry(ac, logicEvaluations.get(ac.id), {
          unitConfig,
          unitNotes,
          archivedUnitReport,
          archivedCoverage,
          staleTestFiles,
        }),
      );
      continue;
    }
    const mappedTests = normalizedTests.filter((test) => test.acIds.includes(ac.id));
    const uniqueTestNames = [...new Set(mappedTests.map((t) => t.fullTitle || t.title))];
    const screenshots: EvidenceAcEntry['screenshots'] = [];
    const notes: string[] = [];

    let hasTestFailure = false;
    let hasMissingScreenshot = false;
    let hasAxeReadError = false;
    let axeCount = 0;
    let sawAxeSource = false;

    const mappedRoutes = new Set<string>();
    for (const test of mappedTests) {
      if (test.status !== 'passed') {
        hasTestFailure = true;
        notes.push(`Test "${test.fullTitle || test.title}" ended with status "${test.status}"`);
      }
      if (test.route) {
        mappedRoutes.add(test.route);
      }

      for (const image of test.images) {
        const resolved = await resolveArtifactPath(
          image.path,
          cwd,
          realRoot,
          playwrightReportDir,
          true,
        );
        if (!resolved.ok) {
          hasMissingScreenshot = true;
          notes.push(
            resolved.reason.startsWith('Missing artifact:')
              ? `Missing screenshot: ${image.path}`
              : resolved.reason,
          );
          continue;
        }
        const bytes = await readFile(resolved.realPath);
        const shot: EvidenceAcEntry['screenshots'][number] = {
          path: resolved.relPath,
          sha256: computeSha256(bytes),
        };
        if (test.viewport) {
          shot.viewport = test.viewport;
        }
        if (test.state) {
          shot.state = test.state;
        }
        screenshots.push(shot);
      }

      for (const axeAttachment of test.axe) {
        if (axeAttachment.violationCount !== undefined) {
          sawAxeSource = true;
          axeCount += axeAttachment.violationCount;
        } else if (Array.isArray(axeAttachment.violations)) {
          sawAxeSource = true;
          axeCount += axeAttachment.violations.length;
        } else if (axeAttachment.path) {
          const resolvedAxe = await resolveArtifactPath(
            axeAttachment.path,
            cwd,
            realRoot,
            playwrightReportDir,
            false,
          );
          if (!resolvedAxe.ok) {
            hasAxeReadError = true;
            notes.push(
              resolvedAxe.reason.startsWith('Missing artifact:')
                ? `Missing axe attachment: ${axeAttachment.path}`
                : resolvedAxe.reason,
            );
            continue;
          }
          const axePayload = await readJsonFile(resolvedAxe.realPath, 'axe attachment');
          const parsedBody =
            typeof axePayload === 'object' && axePayload !== null
              ? parseAxeAttachmentBody(axePayload as Record<string, unknown>)
              : undefined;
          if (parsedBody?.violationCount !== undefined) {
            sawAxeSource = true;
            axeCount += parsedBody.violationCount;
          } else {
            hasAxeReadError = true;
            notes.push(`Invalid axe attachment format: ${axeAttachment.path}`);
          }
        }
      }
    }

    if (axeReport) {
      const byAcCount = axeReport.byAc.get(ac.id);
      if (byAcCount !== undefined) {
        sawAxeSource = true;
        axeCount += byAcCount;
      }

      for (const item of axeReport.reports) {
        if (item.acId === ac.id || (item.route !== undefined && mappedRoutes.has(item.route))) {
          sawAxeSource = true;
          axeCount += item.violations;
        }
      }

      if (axeReport.globalViolations !== undefined && mappedTests.length > 0) {
        sawAxeSource = true;
        axeCount += axeReport.globalViolations;
      }
    }

    if (sawAxeSource && axeCount > 0) {
      notes.push(`Axe reported ${axeCount} violation(s)`);
    }

    let status: EvidenceAcStatus;
    if (mappedTests.length === 0) {
      status = 'unverified';
      notes.push('No mapped test found for acceptance criterion');
    } else if (hasTestFailure || hasMissingScreenshot || hasAxeReadError || (sawAxeSource && axeCount > 0)) {
      status = 'failed';
    } else {
      status = 'verified';
    }

    const entry: EvidenceAcEntry = {
      id: ac.id,
      description: ac.description,
      status,
      tests: uniqueTestNames,
      screenshots,
      evidenceMode: 'ui',
    };
    if (sawAxeSource) {
      entry.axeViolations = axeCount;
    }
    if (notes.length > 0) {
      entry.notes = notes.join('; ');
    }
    entries.push(entry);
  }

  const summary = {
    total: entries.length,
    verified: entries.filter((e) => e.status === 'verified').length,
    failed: entries.filter((e) => e.status === 'failed').length,
    unverified: entries.filter((e) => e.status === 'unverified').length,
  };

  const manifestUnitEvidence = archivedUnitReport
    ? {
        runner: unitConfig.runner,
        reportFormat: unitConfig.reportFormat,
        ...(unitConfig.reportCommand ? { reportCommand: unitConfig.reportCommand } : {}),
        coverageFormat: unitConfig.coverageFormat,
        reportPath: archivedUnitReport.fileName,
        reportSha256: archivedUnitReport.sha256,
        ...(archivedCoverage
          ? {
              coverageReportPath: archivedCoverage.fileName,
              coverageSha256: archivedCoverage.sha256,
            }
          : {}),
      }
    : undefined;

  const manifest: EvidenceManifest = EvidenceManifestSchema.parse({
    version: 1,
    specPath: formatRelativeOrAbsolute(cwd, absSpecPath),
    specSlug: parsedSpec.slug,
    specSha256: computeSha256(Buffer.from(specRaw, 'utf8')),
    commitSha,
    generatedAt: new Date().toISOString(),
    entries,
    summary,
    ...(manifestUnitEvidence ? { unitEvidence: manifestUnitEvidence } : {}),
  });

  const markdownTable = renderEvidenceMarkdownTable(manifest.entries);

  const manifestPath = path.join(outputDir, 'evidence.json');
  const markdownPath = path.join(outputDir, 'pr-evidence-table.md');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(markdownPath, markdownTable, 'utf8');

  return {
    ok: manifest.summary.failed === 0 && manifest.summary.unverified === 0,
    manifestPath,
    markdownTable,
    manifest,
  };
}

async function collectAncestorCandidates(manifestDir: string): Promise<string[]> {
  const candidates: string[] = [];
  const normalizedParts = manifestDir.split(path.sep);
  const cdIndex = normalizedParts.lastIndexOf('.copilot-deliver');
  if (cdIndex > 0) {
    candidates.push(normalizedParts.slice(0, cdIndex).join(path.sep) || path.sep);
  }

  let current = manifestDir;
  for (let depth = 0; depth < 3; depth += 1) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    candidates.push(parent);
    let foundMarker = false;
    for (const marker of PROJECT_ROOT_MARKERS) {
      if (await pathExists(path.join(parent, marker))) {
        foundMarker = true;
        break;
      }
    }
    if (foundMarker) {
      break;
    }
    current = parent;
  }

  return [...new Set(candidates)];
}

async function resolveIntegrityScreenshotPath(
  shotPath: string,
  manifestDir: string,
  ancestorCandidates: readonly string[],
  realRoot: string,
  baseDir?: string,
): Promise<string | null> {
  if (path.isAbsolute(shotPath)) {
    return null;
  }

  const candidates = baseDir
    ? [path.resolve(baseDir, shotPath), path.resolve(manifestDir, shotPath)]
    : [
        path.resolve(manifestDir, shotPath),
        ...ancestorCandidates.map((dir) => path.resolve(dir, shotPath)),
      ];

  for (const candidate of candidates) {
    if (!(await isRegularFile(candidate))) {
      continue;
    }
    const realTarget = await realpath(candidate).catch(() => candidate);
    if (!isContainedWithinRoot(realRoot, realTarget)) {
      return null;
    }
    if (!IMAGE_EXT_PATTERN.test(realTarget)) {
      return null;
    }
    return realTarget;
  }
  return null;
}

async function resolveArchivedArtifact(
  artifactPath: string,
  manifestDir: string,
  realRoot: string,
): Promise<string | null> {
  if (path.isAbsolute(artifactPath)) {
    return null;
  }
  const candidate = path.resolve(manifestDir, artifactPath);
  if (!(await isRegularFile(candidate))) {
    return null;
  }
  const realTarget = await realpath(candidate).catch(() => candidate);
  if (!isContainedWithinRoot(realRoot, realTarget)) {
    return null;
  }
  return realTarget;
}

interface ArchivedArtifactRef {
  path: string;
  sha256: string;
  format: string;
}

function resolveUnitReportRef(manifest: EvidenceManifest): ArchivedArtifactRef | undefined {
  if (manifest.unitEvidence) {
    return {
      path: manifest.unitEvidence.reportPath,
      sha256: manifest.unitEvidence.reportSha256,
      format: manifest.unitEvidence.reportFormat,
    };
  }
  const entry = manifest.entries.find((item) => item.unitEvidence !== undefined);
  if (!entry?.unitEvidence) {
    return undefined;
  }
  return {
    path: entry.unitEvidence.reportPath,
    sha256: entry.unitEvidence.reportSha256,
    format: entry.unitEvidence.reportFormat,
  };
}

function resolveCoverageRef(manifest: EvidenceManifest): ArchivedArtifactRef | undefined {
  if (manifest.unitEvidence?.coverageReportPath) {
    return {
      path: manifest.unitEvidence.coverageReportPath,
      sha256: manifest.unitEvidence.coverageSha256 ?? '',
      format: manifest.unitEvidence.coverageFormat,
    };
  }
  const entry = manifest.entries.find((item) => item.coverage !== undefined);
  if (!entry?.coverage) {
    return undefined;
  }
  return {
    path: entry.coverage.reportPath,
    sha256: entry.coverage.reportSha256,
    format: entry.coverage.coverageFormat,
  };
}

async function loadCheckConfig(
  root: string,
): Promise<{ config?: DeliverConfig; error?: string }> {
  const configPath = path.join(root, DEFAULT_CONFIG_FILENAME);
  try {
    const raw = await readFile(configPath, 'utf8');
    return { config: parseConfigJson(raw, configPath) };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') {
      return { config: createDefaultConfig() };
    }
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function readSpecForCheck(
  manifest: EvidenceManifest,
  manifestDir: string,
  realRoot: string,
  specPathOverride?: string,
): Promise<{ spec?: ParsedSpec; sha256?: string; resolvedPath?: string; error?: string }> {
  // An explicitly pinned specification is used exclusively: falling back to the path recorded in
  // the manifest would let a manifest point the check at a different specification.
  const candidates =
    specPathOverride !== undefined && specPathOverride.length > 0
      ? [path.resolve(realRoot, specPathOverride)]
      : [path.resolve(realRoot, manifest.specPath), path.resolve(manifestDir, manifest.specPath)];
  for (const candidate of candidates) {
    if (await isRegularFile(candidate)) {
      try {
        const bytes = await readFile(candidate);
        return {
          spec: parseSpecMarkdown(bytes.toString('utf8'), candidate),
          sha256: computeSha256(bytes),
          resolvedPath: candidate,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
  return { error: `spec "${specPathOverride ?? manifest.specPath}" is not readable from the repository root` };
}

/**
 * Re-verifies the archived unit artifacts: file SHA-256, per-AC test counts and bound test names,
 * and per-AC coverage percentages recomputed from the archived coverage report.
 *
 * The inputs that decide whether an acceptance criterion may be verified (its evidence mode, its
 * coverage scope and the coverage thresholds) are re-read from the specification and from
 * `.copilot-deliver.json`, never from the manifest: a manifest that flips a mode, lowers a threshold
 * or drops an entry must fail the check.
 */
async function verifyUnitEvidence(
  manifest: EvidenceManifest,
  manifestDir: string,
  realRoot: string,
  specPathOverride?: string,
): Promise<string[]> {
  const mismatches: string[] = [];
  const reportRef = resolveUnitReportRef(manifest);
  const coverageRef = resolveCoverageRef(manifest);
  const logicEntries = manifest.entries.filter(
    (entry) => entry.evidenceMode === 'logic' || entry.unitEvidence !== undefined,
  );
  const hasUnitEvidence = reportRef !== undefined || coverageRef !== undefined || logicEntries.length > 0;

  let testCases: NormalizedTestCase[] | undefined;
  if (reportRef) {
    const resolved = await resolveArchivedArtifact(reportRef.path, manifestDir, realRoot);
    if (!resolved) {
      mismatches.push(`Missing archived unit test report: ${reportRef.path}`);
    } else {
      const bytes = await readFile(resolved);
      const actual = computeSha256(bytes);
      if (actual !== reportRef.sha256) {
        mismatches.push(
          `Archived unit test report ${reportRef.path} sha256 mismatch (expected ${reportRef.sha256}, actual ${actual})`,
        );
      }
      const format = UnitReportFormatSchema.safeParse(reportRef.format);
      if (!format.success) {
        mismatches.push(`Unsupported unit test report format in manifest: ${reportRef.format}`);
      } else {
        try {
          testCases = getUnitTestReportAdapter(format.data).parseTests(bytes.toString('utf8'), resolved);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          mismatches.push(`Unable to re-parse archived unit test report ${reportRef.path}: ${message}`);
        }
      }
    }
  }

  for (const entry of manifest.entries) {
    const unit = entry.unitEvidence;
    if (!unit) {
      continue;
    }
    if (testCases === undefined) {
      mismatches.push(
        `${entry.id}: recorded unit test counts cannot be recomputed because the archived report is unavailable`,
      );
      continue;
    }
    const stats = computeBoundTestStats(entry.id, testCases);
    for (const key of ['passed', 'failed', 'skipped', 'todo'] as const) {
      if (stats[key] !== unit[key]) {
        mismatches.push(
          `${entry.id}: ${key} test count mismatch (manifest ${unit[key]}, report ${stats[key]})`,
        );
      }
    }
    const sameNames =
      stats.boundTests.length === unit.boundTests.length &&
      stats.boundTests.every((name, index) => name === unit.boundTests[index]);
    if (!sameNames) {
      mismatches.push(
        `${entry.id}: bound test names mismatch (manifest [${unit.boundTests.join(', ')}], report [${stats.boundTests.join(', ')}])`,
      );
    }
  }

  let coverage: NormalizedCoverage | undefined;
  if (coverageRef) {
    const resolved = await resolveArchivedArtifact(coverageRef.path, manifestDir, realRoot);
    if (!resolved) {
      mismatches.push(`Missing archived coverage report: ${coverageRef.path}`);
    } else {
      const bytes = await readFile(resolved);
      const actual = computeSha256(bytes);
      if (coverageRef.sha256.length === 0) {
        // A manifest that records a coverage report without its hash must never pass: the hash is
        // what binds the archived file to the manifest.
        mismatches.push(
          `Archived coverage report ${coverageRef.path} has no sha256 recorded in the manifest`,
        );
      } else if (actual !== coverageRef.sha256) {
        mismatches.push(
          `Archived coverage report ${coverageRef.path} sha256 mismatch (expected ${coverageRef.sha256}, actual ${actual})`,
        );
      }
      const format = UnitCoverageFormatSchema.safeParse(coverageRef.format);
      if (!format.success) {
        mismatches.push(`Unsupported coverage format in manifest: ${coverageRef.format}`);
      } else {
        try {
          const parsed = getUnitCoverageAdapter(format.data).parseCoverage(
            bytes.toString('utf8'),
            resolved,
          );
          if (parsed) {
            coverage = relativizeCoverageKeys(parsed, realRoot);
          } else {
            mismatches.push(`Archived coverage report ${coverageRef.path} contains no usable data`);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          mismatches.push(`Unable to re-parse archived coverage report ${coverageRef.path}: ${message}`);
        }
      }
    }
  }

  // The specification and the configuration decide the evidence contract; the manifest only records
  // what the generator produced.
  if (hasUnitEvidence && (specPathOverride === undefined || specPathOverride.length === 0)) {
    // Unit evidence is only verifiable against a pinned specification: the path recorded in the
    // manifest is attacker-controlled and could point at a different (decoy) specification.
    mismatches.push(
      'Unit evidence must be verified against an explicitly pinned specification; pass --spec <path>',
    );
  }
  const specResult = await readSpecForCheck(manifest, manifestDir, realRoot, specPathOverride);
  const configResult = await loadCheckConfig(realRoot);
  if (specResult.error !== undefined) {
    if (!hasUnitEvidence) {
      // A legacy ui-only manifest is checked exactly as before: without unit evidence there is
      // nothing to re-derive, and an unreadable spec must not turn a v0.1.1 manifest into a failure.
      return mismatches;
    }
    mismatches.push(
      `Cannot re-read the specification (${specResult.error}); acceptance criteria cannot be re-derived`,
    );
  } else if (
    manifest.specSha256 !== undefined &&
    specResult.sha256 !== undefined &&
    manifest.specSha256 !== specResult.sha256
  ) {
    mismatches.push(
      `Specification sha256 mismatch (manifest ${manifest.specSha256}, file ${specResult.sha256})`,
    );
  }
  if (configResult.error !== undefined) {
    mismatches.push(`Cannot read ${DEFAULT_CONFIG_FILENAME} (${configResult.error})`);
  }
  const specAcs = new Map(
    (specResult.spec?.acceptanceCriteria ?? []).map((criterion) => [criterion.id, criterion]),
  );
  const unitConfig = configResult.config?.evidence.unit;
  const configuredThresholds = unitConfig?.coverageThresholds ?? DEFAULT_COVERAGE_THRESHOLDS;
  const configuredDefaults = unitConfig?.defaultSourceFiles ?? [];

  for (const entry of manifest.entries) {
    if (!specAcs.has(entry.id)) {
      mismatches.push(`${entry.id}: manifest entry is not declared in the specification`);
    }
  }
  for (const criterion of specAcs.values()) {
    const matches = manifest.entries.filter((entry) => entry.id === criterion.id);
    if (matches.length === 0) {
      mismatches.push(`${criterion.id}: acceptance criterion from the specification is missing in the manifest`);
    } else if (matches.length > 1) {
      mismatches.push(
        `${criterion.id}: acceptance criterion appears ${matches.length} times in the manifest`,
      );
    }
  }

  const onlyFiles = testCases ? await detectOnlyTestFiles(testCases, realRoot) : [];

  for (const entry of manifest.entries) {
    const criterion = specAcs.get(entry.id);
    const recordedMode = entry.evidenceMode ?? 'ui';
    if (criterion !== undefined && recordedMode !== criterion.evidenceMode) {
      mismatches.push(
        `${entry.id}: evidence mode mismatch (manifest ${recordedMode}, spec ${criterion.evidenceMode})`,
      );
    }
    if (
      criterion !== undefined &&
      criterion.description.length > 0 &&
      entry.description !== criterion.description
    ) {
      mismatches.push(`${entry.id}: recorded description does not match the specification`);
    }

    // The specification decides the mode: a manifest that claims "ui" for a criterion the spec
    // declares as logic must still be held to the logic contract.
    const effectiveMode = criterion?.evidenceMode ?? recordedMode;
    const isLogic = effectiveMode === 'logic' || entry.unitEvidence !== undefined;
    if (!isLogic) {
      if (entry.status === 'verified' && entry.tests.length === 0) {
        mismatches.push(`${entry.id}: verified ui entry without any recorded test`);
      }
      continue;
    }

    if (!entry.unitEvidence) {
      mismatches.push(`${entry.id}: logic entry without a unitEvidence record`);
    }

    const sourceFiles =
      criterion !== undefined && criterion.sourceFiles.length > 0
        ? criterion.sourceFiles
        : configuredDefaults;
    const thresholds = configuredThresholds;

    const recorded = entry.coverage;
    if (recorded) {
      if (
        recorded.thresholds.lines < thresholds.lines ||
        recorded.thresholds.branches < thresholds.branches
      ) {
        mismatches.push(
          `${entry.id}: manifest coverage thresholds (lines ${recorded.thresholds.lines}, branches ${recorded.thresholds.branches}) are below the configured thresholds (lines ${thresholds.lines}, branches ${thresholds.branches})`,
        );
      }
      const sameScope =
        recorded.sourceFiles.length === sourceFiles.length &&
        recorded.sourceFiles.every((value, index) => value === sourceFiles[index]);
      if (!sameScope) {
        mismatches.push(
          `${entry.id}: coverage scope mismatch (manifest [${recorded.sourceFiles.join(', ')}], spec/config [${sourceFiles.join(', ')}])`,
        );
      }
      if (!coverage) {
        mismatches.push(
          `${entry.id}: recorded coverage cannot be recomputed because the archived coverage report is unavailable`,
        );
      } else {
        const scope = computeScopeCoverage(sourceFiles, coverage, thresholds);
        if (scope.linesPct !== recorded.linesPct) {
          mismatches.push(
            `${entry.id}: line coverage mismatch (manifest ${recorded.linesPct}%, report ${scope.linesPct}%)`,
          );
        }
        if (scope.branchesPct !== recorded.branchesPct) {
          mismatches.push(
            `${entry.id}: branch coverage mismatch (manifest ${recorded.branchesPct}%, report ${scope.branchesPct}%)`,
          );
        }
      }
    }

    // Re-derive the status from the recomputed evidence, so editing a status (for example
    // UNVERIFIED -> VERIFIED) in a hand-written manifest fails the check.
    const [recomputed] = evaluateLogicAc({
      acs: [
        {
          id: entry.id,
          description: entry.description,
          evidenceMode: 'logic',
          sourceFiles,
        },
      ],
      testCases: testCases ?? [],
      ...(coverage ? { coverage } : {}),
      coverageThresholds: thresholds,
      defaultSourceFiles: [],
      onlyFiles,
    });
    if (recomputed !== undefined && recomputed.status !== entry.status) {
      mismatches.push(
        `${entry.id}: status mismatch (manifest ${entry.status}, recomputed ${recomputed.status})`,
      );
    }
  }

  return mismatches;
}
export async function verifyEvidenceIntegrity(
  manifestPath: string,
  expectedCommitSha: string,
  baseDir?: string,
  specPathOverride?: string,
): Promise<EvidenceIntegrityResult> {
  const absManifestPath = path.resolve(manifestPath);
  const raw = await readJsonFile(absManifestPath, 'evidence manifest');
  const parsed = EvidenceManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid evidence manifest at ${absManifestPath}: ${summary}`, {
      path: absManifestPath,
      issues: parsed.error.issues,
    });
  }

  const manifest = parsed.data;
  const manifestDir = path.dirname(absManifestPath);
  const ancestorCandidates = baseDir ? [] : await collectAncestorCandidates(manifestDir);
  const inferredRoot = baseDir
    ? baseDir
    : (ancestorCandidates[0] ?? manifestDir);
  const realRoot = await realpath(inferredRoot).catch(() => path.resolve(inferredRoot));
  const commitMatches = manifest.commitSha === expectedCommitSha;
  const missingFiles: string[] = [];
  const hashMismatches: EvidenceIntegrityResult['hashMismatches'] = [];

  for (const entry of manifest.entries) {
    for (const screenshot of entry.screenshots) {
      const resolved = await resolveIntegrityScreenshotPath(
        screenshot.path,
        manifestDir,
        ancestorCandidates,
        realRoot,
        baseDir,
      );
      if (!resolved) {
        missingFiles.push(screenshot.path);
        continue;
      }
      const bytes = await readFile(resolved);
      const actualHash = computeSha256(bytes);
      if (actualHash !== screenshot.sha256) {
        hashMismatches.push({
          path: screenshot.path,
          expected: screenshot.sha256,
          actual: actualHash,
        });
      }
    }
  }

  const unitEvidenceMismatches = await verifyUnitEvidence(
    manifest,
    manifestDir,
    realRoot,
    specPathOverride,
  );

  return {
    ok:
      commitMatches &&
      missingFiles.length === 0 &&
      hashMismatches.length === 0 &&
      unitEvidenceMismatches.length === 0,
    commitMatches,
    expectedCommitSha,
    actualCommitSha: manifest.commitSha,
    missingFiles,
    hashMismatches,
    unitEvidenceMismatches,
  };
}

/**
 * Resolves the evidence manifest path: explicit path > `--output` > config `evidence.outputDir` >
 * the default `.copilot-deliver/evidence/evidence.json`.
 */
export async function resolveEvidenceManifestPath(options: {
  cwd?: string;
  manifestPath?: string;
  outputDir?: string;
  configPath?: string;
}): Promise<string> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  if (options.manifestPath && options.manifestPath.trim().length > 0) {
    return path.resolve(cwd, options.manifestPath);
  }
  const config = await loadOptionalEvidenceConfig(cwd, options.configPath);
  const configuredOutputDir = options.outputDir ?? config?.evidence.outputDir;
  const outputDir = configuredOutputDir
    ? path.resolve(cwd, configuredOutputDir)
    : path.resolve(cwd, DEFAULT_OUTPUT_SUBDIR);
  return path.join(outputDir, 'evidence.json');
}

/**
 * Loads an evidence manifest and runs the full integrity check against `HEAD`
 * (or an explicitly expected commit SHA).
 */
export async function checkEvidenceManifest(options: {
  manifestPath: string;
  cwd?: string;
  expectedCommitSha?: string;
  /** Explicit specification to verify against (never taken from the manifest). */
  specPath?: string;
  git?: GitClient;
}): Promise<EvidenceIntegrityResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const manifestPath = path.resolve(cwd, options.manifestPath);
  const explicit = options.expectedCommitSha?.trim();
  const git = options.git ?? new ExecGitClient();

  const integrity = explicit && explicit.length > 0
    ? await verifyEvidenceIntegrity(manifestPath, explicit, undefined, options.specPath)
    : await (async (): Promise<EvidenceIntegrityResult> => {
        if (!(await git.isGitRepo(cwd))) {
          throw new ConfigError(
            'Unable to resolve HEAD outside a git repository; pass --commit-sha explicitly.',
          );
        }
        const headSha = await git.getHeadSha(cwd);
        return verifyEvidenceIntegrity(manifestPath, headSha, undefined, options.specPath);
      })();

  const specIssue = await verifyPinnedSpecIsCommitted(cwd, options.specPath, git);
  if (specIssue !== undefined) {
    integrity.unitEvidenceMismatches.push(specIssue);
    integrity.ok = false;
  }

  return integrity;
}

/**
 * A pinned specification must be the version committed at HEAD: a specification that only exists in
 * the working tree (or differs from the committed one) is not part of the delivered change and must
 * not be used to verify evidence.
 */
async function verifyPinnedSpecIsCommitted(
  cwd: string,
  specPath: string | undefined,
  git: GitClient,
): Promise<string | undefined> {
  if (specPath === undefined || specPath.length === 0) {
    return undefined;
  }
  if (!(await git.isGitRepo(cwd))) {
    return undefined;
  }

  const repoRoot = await git.getRepoRoot(cwd).catch(() => cwd);
  const absolute = path.resolve(cwd, specPath);
  const relative = toPosixPath(path.relative(repoRoot, absolute));
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    return `The pinned specification "${specPath}" is outside the repository root`;
  }

  const committed = await git.getFileAtRef(cwd, 'HEAD', relative).catch(() => null);
  if (committed === null) {
    return `The pinned specification "${relative}" is not committed at HEAD`;
  }

  const working = await readFile(absolute, 'utf8').catch(() => null);
  if (working === null) {
    return `The pinned specification "${relative}" is not readable`;
  }
  if (working !== committed) {
    return `The pinned specification "${relative}" differs from the version committed at HEAD`;
  }

  return undefined;
}
