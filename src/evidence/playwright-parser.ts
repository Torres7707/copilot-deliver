import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import { extractAcIds } from '../core/spec-parser.js';
import { isContainedWithinRoot, isRegularFile, toPosixPath } from './helpers.js';
import {
  parseAxeAttachmentBody,
  type PlaywrightAnnotationLike,
  type PlaywrightReporterAxeAttachment,
  type PlaywrightReporterImageAttachment,
  type PlaywrightReporterTestEntry,
  type PlaywrightTestStatus,
} from './playwright-reporter.js';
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

export function parsePlaywrightReportPayload(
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
