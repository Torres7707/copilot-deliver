import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import { extractAcIds, type EvidenceMode } from '../core/spec-parser.js';
import { isContainedWithinRoot, isRegularFile, toPosixPath } from './helpers.js';
import { normalizeFormatAEntry } from './playwright-parser-format-a.js';
import { collectBuiltInSuiteTests } from './playwright-parser-format-b.js';
import { buildProjectViewportMap } from './playwright-reporter-viewport.js';
import type {
  PlaywrightProjectLike,
  PlaywrightReporterTestEntry,
} from './playwright-reporter-types.js';
import { IMAGE_EXT_PATTERN } from './schema.js';

export interface ParsedAxeReport {
  globalViolations?: number;
  byAc: Map<string, number>;
  reports: Array<{
    acId?: string;
    route?: string;
    violations: number;
  }>;
}

export interface PlaywrightReportMetadata {
  schemaVersion?: number;
  runId?: string;
  round?: number;
  generatedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  commitSha?: string;
  baseSha?: string;
  treeSha?: string;
  specPath?: string;
  specSha256?: string;
  mode?: EvidenceMode;
  configSha256?: string;
}

export interface ParsedPlaywrightReport {
  format: 'copilot-reporter' | 'builtin-playwright';
  schemaVersion?: number;
  /** True when the report is not a v2 binding-capable document. */
  legacy: boolean;
  metadata: PlaywrightReportMetadata;
  tests: PlaywrightReporterTestEntry[];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeMode(value: unknown): EvidenceMode | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const token = value.trim().toLowerCase();
  if (token === 'ui' || token === '界面') return 'ui';
  if (token === 'logic' || token === '逻辑') return 'logic';
  return undefined;
}

function extractReportMetadata(rec: Record<string, unknown>): PlaywrightReportMetadata {
  const metadata: PlaywrightReportMetadata = {};
  const schemaVersion = nonNegativeInt(rec.schemaVersion);
  if (schemaVersion !== undefined) metadata.schemaVersion = schemaVersion;
  const runId = nonEmptyString(rec.runId);
  if (runId !== undefined) metadata.runId = runId;
  const round = nonNegativeInt(rec.round);
  if (round !== undefined) metadata.round = round;
  const stringKeys = [
    'generatedAt',
    'startedAt',
    'finishedAt',
    'commitSha',
    'baseSha',
    'treeSha',
    'specPath',
    'specSha256',
    'configSha256',
  ] as const;
  for (const key of stringKeys) {
    const value = nonEmptyString(rec[key]);
    if (value !== undefined) metadata[key] = value;
  }
  const mode = normalizeMode(rec.mode);
  if (mode !== undefined) metadata.mode = mode;
  return metadata;
}

export function parsePlaywrightReportDocument(
  payload: unknown,
  sourcePath: string,
): ParsedPlaywrightReport {
  if (typeof payload !== 'object' || payload === null) {
    throw new ConfigError(`Unrecognized Playwright report format at ${sourcePath}`);
  }
  const rec = payload as Record<string, unknown>;
  const metadata = extractReportMetadata(rec);
  const schemaVersion = metadata.schemaVersion;
  const legacy = schemaVersion !== 2;

  // Format A: CopilotDeliverPlaywrightReporter output
  if (Array.isArray(rec.tests)) {
    const tests: PlaywrightReporterTestEntry[] = [];
    for (const item of rec.tests) {
      const normalized = normalizeFormatAEntry(item);
      if (normalized !== null) {
        tests.push(normalized);
      }
    }
    return { format: 'copilot-reporter', schemaVersion, legacy, metadata, tests };
  }

  // Format B: Built-in Playwright --reporter=json nested suites
  if (Array.isArray(rec.suites)) {
    const configRec =
      typeof rec.config === 'object' && rec.config !== null
        ? (rec.config as Record<string, unknown>)
        : undefined;
    const rootDir =
      typeof configRec?.rootDir === 'string' && configRec.rootDir.length > 0
        ? configRec.rootDir
        : process.cwd();
    const projectsRaw: unknown[] = Array.isArray(configRec?.projects)
      ? configRec.projects
      : [];
    const projectViewports = buildProjectViewportMap({
      rootDir,
      projects: projectsRaw as PlaywrightProjectLike[],
    });
    const tests: PlaywrightReporterTestEntry[] = [];
    collectBuiltInSuiteTests(rec.suites, [], undefined, tests, {
      rootDir,
      projectViewports,
      useProjectViewport: !legacy,
      ...(metadata.mode !== undefined ? { defaultMode: metadata.mode } : {}),
    });
    return { format: 'builtin-playwright', schemaVersion, legacy, metadata, tests };
  }

  throw new ConfigError(
    `Unrecognized Playwright report format at ${sourcePath}: expected "tests" or "suites" array`,
  );
}

export function parsePlaywrightReportPayload(
  payload: unknown,
  sourcePath: string,
): PlaywrightReporterTestEntry[] {
  return parsePlaywrightReportDocument(payload, sourcePath).tests;
}

export function parseAxeReportPayload(payload: unknown, sourcePath: string): ParsedAxeReport {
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

export async function resolveArtifactPath(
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
