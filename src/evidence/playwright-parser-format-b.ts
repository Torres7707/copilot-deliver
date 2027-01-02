import type { EvidenceMode } from '../core/spec-parser.js';
import { readLocationLineColumn } from './playwright-parser-entry.js';
import { extractFailures } from './playwright-reporter-failures.js';
import { sanitizeAnnotations, sanitizeFailures } from './playwright-reporter-sanitize.js';
import {
  collectExplicitAcIds,
  collectLegacyAcIds,
  extractAnnotationValue,
  extractSpecBindingFromAnnotations,
  normalizeStatus,
  parseAnnotationArray,
  parseAxeAttachmentBody,
  resolveEntryMode,
  toRepoRelativePath,
} from './playwright-reporter-provenance.js';
import type {
  PlaywrightReporterAxeAttachment,
  PlaywrightReporterImageAttachment,
  PlaywrightReporterTestEntry,
  PlaywrightTestErrorLike,
} from './playwright-reporter-types.js';
import { IMAGE_EXT_PATTERN } from './schema.js';

export interface BuiltInParseContext {
  rootDir: string;
  projectViewports: ReadonlyMap<string, string>;
  useProjectViewport: boolean;
  defaultMode?: EvidenceMode;
}

function looksLikeTestFile(value: unknown): value is string {
  return typeof value === 'string' && /\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(value);
}

function pathBasename(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] ?? filePath;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function collectBuiltInSuiteTests(
  suites: unknown[],
  parentTitles: string[],
  parentFile: string | undefined,
  out: PlaywrightReporterTestEntry[],
  ctx: BuiltInParseContext,
): void {
  for (const rawSuite of suites) {
    if (typeof rawSuite !== 'object' || rawSuite === null) {
      continue;
    }
    const suite = rawSuite as Record<string, unknown>;
    const suiteTitle = typeof suite.title === 'string' ? suite.title : '';
    const nextTitles = suiteTitle.length > 0 ? [...parentTitles, suiteTitle] : parentTitles;
    const suiteFile =
      typeof suite.file === 'string' && suite.file.length > 0
        ? suite.file
        : looksLikeTestFile(suite.title)
          ? suite.title
          : parentFile;

    if (Array.isArray(suite.specs)) {
      for (const rawSpec of suite.specs) {
        if (typeof rawSpec !== 'object' || rawSpec === null) {
          continue;
        }
        const spec = rawSpec as Record<string, unknown>;
        const specTitle = typeof spec.title === 'string' ? spec.title : '';
        const specAnnotations = parseAnnotationArray(spec.annotations);
        const fullTitle = [...nextTitles, specTitle].filter((part) => part.length > 0).join(' > ');
        const specTests = Array.isArray(spec.tests) ? spec.tests : [];
        const rawFile =
          typeof spec.file === 'string' && spec.file.length > 0 ? spec.file : suiteFile;
        const file = rawFile !== undefined ? toRepoRelativePath(rawFile, ctx.rootDir) : undefined;
        const location = readLocationLineColumn({ line: spec.line, column: spec.column });

        for (const rawTest of specTests) {
          if (typeof rawTest !== 'object' || rawTest === null) {
            continue;
          }
          const testRec = rawTest as Record<string, unknown>;
          const testAnnotations = [
            ...specAnnotations,
            ...parseAnnotationArray(testRec.annotations),
          ];
          const results = Array.isArray(testRec.results) ? testRec.results : [];
          const lastResultIndex = results.length - 1;
          const lastResult =
            lastResultIndex >= 0 && typeof results[lastResultIndex] === 'object'
              ? (results[lastResultIndex] as Record<string, unknown>)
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
            const attPath =
              typeof att.path === 'string' && att.path.length > 0 ? att.path : undefined;

            if (
              attPath &&
              (contentType.toLowerCase().startsWith('image/') || IMAGE_EXT_PATTERN.test(attPath))
            ) {
              images.push({
                path: attPath,
                name: attName || pathBasename(attPath),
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

          const rawStatus = lastResult?.status ?? testRec.status;
          const entry: PlaywrightReporterTestEntry = {
            title: specTitle,
            fullTitle,
            status: normalizeStatus(typeof rawStatus === 'string' ? rawStatus : 'failed'),
            durationMs:
              typeof lastResult?.duration === 'number' ? Math.round(lastResult.duration) : 0,
            acIds: collectLegacyAcIds(specTitle, testAnnotations),
            images,
            axe,
          };

          const state = extractAnnotationValue(testAnnotations, 'state');
          if (state !== undefined) entry.state = state;
          const route = extractAnnotationValue(testAnnotations, 'route');
          if (route !== undefined) entry.route = route;

          const projectName = optionalString(testRec.projectName) ?? optionalString(testRec.projectId);
          const annotationViewport = extractAnnotationValue(testAnnotations, 'viewport');
          const projectViewport =
            ctx.useProjectViewport && projectName !== undefined
              ? ctx.projectViewports.get(projectName)
              : undefined;
          const resolvedViewport = ctx.useProjectViewport
            ? (projectViewport ?? annotationViewport)
            : annotationViewport;
          const viewportSource = ctx.useProjectViewport
            ? projectViewport !== undefined
              ? 'project_config'
              : annotationViewport !== undefined
                ? 'annotation'
                : undefined
            : annotationViewport !== undefined
              ? 'annotation'
              : undefined;
          if (resolvedViewport !== undefined) {
            entry.viewport = resolvedViewport;
            if (viewportSource !== undefined) {
              entry.viewportSource = viewportSource;
            }
          }

          const rawCaseId =
            optionalString(spec.id) ?? optionalString(testRec.testId) ?? optionalString(testRec.id);
          const caseId =
            rawCaseId ??
            (file !== undefined && location !== undefined
              ? `${file}#L${location.line}:${location.column ?? 1}`
              : undefined);

          entry.mode = resolveEntryMode(testAnnotations, ctx.defaultMode);
          entry.explicitAcIds = collectExplicitAcIds(testAnnotations);
          const specBinding = extractSpecBindingFromAnnotations(testAnnotations);
          if (specBinding.ambiguous) {
            entry.bindingAmbiguous = true;
          }
          // A unique path or digest survives a mode-only conflict, so a foreign
          // spec keeps its attribution instead of silently joining this spec.
          if (!specBinding.pathAmbiguous && !specBinding.shaAmbiguous) {
            if (specBinding.specPath !== undefined) entry.specPath = specBinding.specPath;
            if (specBinding.specSha256 !== undefined) entry.specSha256 = specBinding.specSha256;
          }
          entry.annotations = sanitizeAnnotations(testAnnotations);
          entry.failures = sanitizeFailures(
            extractFailures(
              Array.isArray(lastResult?.errors)
                ? (lastResult.errors as PlaywrightTestErrorLike[])
                : undefined,
              ctx.rootDir,
            ),
          );
          if (caseId !== undefined) entry.testId = caseId;
          if (file !== undefined) entry.file = file;
          if (location !== undefined) entry.location = location;
          if (projectName !== undefined) entry.projectName = projectName;
          if (lastResultIndex >= 0) {
            entry.retry = lastResultIndex;
            entry.attempt = lastResultIndex + 1;
          }
          const startedAt = optionalString(lastResult?.startTime);
          if (startedAt !== undefined) entry.startedAt = startedAt;

          out.push(entry);
        }
      }
    }

    if (Array.isArray(suite.suites)) {
      collectBuiltInSuiteTests(suite.suites, nextTitles, suiteFile, out, ctx);
    }
  }
}
