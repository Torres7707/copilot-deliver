import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  readUiExecutionContextEnv,
  type UiExecutionContext,
} from './playwright-reporter-execution.js';
import { extractFailures } from './playwright-reporter-failures.js';
import {
  collectExplicitAcIds,
  collectLegacyAcIds,
  deriveTestId,
  extractAnnotationValue,
  extractSpecBindingFromAnnotations,
  isImageAttachment,
  normalizeStatus,
  parseAxeAttachmentBody,
  resolveEntryMode,
  resolveProjectName,
  resolveTestFile,
  resolveTestLocation,
} from './playwright-reporter-provenance.js';
import {
  buildOptionViewportMap,
  buildProjectViewportMap,
} from './playwright-reporter-viewport.js';
import {
  MAX_ROUTE_LENGTH,
  MAX_STATE_LENGTH,
  sanitizeAnnotations,
  sanitizeFailures,
  sanitizeText,
} from './playwright-reporter-sanitize.js';
import type {
  PlaywrightAnnotationLike,
  PlaywrightAttachmentLike,
  PlaywrightFullResultLike,
  PlaywrightRawReport,
  PlaywrightReporterAxeAttachment,
  PlaywrightReporterConfigLike,
  PlaywrightReporterImageAttachment,
  PlaywrightReporterOptions,
  PlaywrightReporterTestEntry,
  PlaywrightSuiteLike,
  PlaywrightTestCaseLike,
  PlaywrightTestResultLike,
} from './playwright-reporter-types.js';

export type {
  PlaywrightAnnotationLike,
  PlaywrightAttachmentLike,
  PlaywrightFullResultLike,
  PlaywrightProjectHandleLike,
  PlaywrightProjectLike,
  PlaywrightRawReport,
  PlaywrightReporterAxeAttachment,
  PlaywrightReporterConfigLike,
  PlaywrightReporterFailure,
  PlaywrightReporterFailureLocation,
  PlaywrightReporterImageAttachment,
  PlaywrightReporterOptions,
  PlaywrightReporterTestEntry,
  PlaywrightReporterTestLocation,
  PlaywrightSuiteLike,
  PlaywrightTestCaseLike,
  PlaywrightTestCaseLocationLike,
  PlaywrightTestErrorLike,
  PlaywrightTestResultLike,
  PlaywrightTestStatus,
  PlaywrightViewportSource,
} from './playwright-reporter-types.js';
export { parseAxeAttachmentBody } from './playwright-reporter-provenance.js';
export {
  UI_EXECUTION_ENV,
  parseUiExecutionContextJson,
  readUiExecutionContextEnv,
  serializeUiExecutionContext,
} from './playwright-reporter-execution.js';
export type { UiExecutionContext } from './playwright-reporter-execution.js';
export {
  MAX_ANNOTATION_COUNT,
  MAX_ANNOTATION_DESCRIPTION_LENGTH,
  MAX_FAILURE_COUNT,
  MAX_FAILURE_MESSAGE_LENGTH,
  MAX_FAILURE_VALUE_LENGTH,
  MAX_ROUTE_LENGTH,
  MAX_STATE_LENGTH,
} from './playwright-reporter-sanitize.js';

const DEFAULT_OUTPUT_FILE = '.copilot-deliver/evidence/playwright-raw.json';

const V2_METADATA_OPTION_KEYS: ReadonlyArray<keyof PlaywrightReporterOptions> = [
  'runId',
  'round',
  'commitSha',
  'baseSha',
  'treeSha',
  'specPath',
  'specSha256',
  'mode',
  'configSha256',
];

function hasV2Options(options: PlaywrightReporterOptions): boolean {
  return V2_METADATA_OPTION_KEYS.some((key) => options[key] !== undefined);
}

function optionsExecutionContext(options: PlaywrightReporterOptions): Partial<UiExecutionContext> {
  const context: Partial<UiExecutionContext> = {};
  if (options.runId !== undefined) context.runId = options.runId;
  if (options.round !== undefined) context.round = options.round;
  if (options.commitSha !== undefined) context.commitSha = options.commitSha;
  if (options.baseSha !== undefined) context.baseSha = options.baseSha;
  if (options.treeSha !== undefined) context.treeSha = options.treeSha;
  if (options.specPath !== undefined) context.specPath = options.specPath;
  if (options.specSha256 !== undefined) context.specSha256 = options.specSha256;
  if (options.configSha256 !== undefined) context.configSha256 = options.configSha256;
  if (options.mode !== undefined) context.mode = options.mode;
  return context;
}

export class CopilotDeliverPlaywrightReporter {
  readonly options: PlaywrightReporterOptions;
  private entries: PlaywrightReporterTestEntry[] = [];
  private extended = false;
  private executionContext: Partial<UiExecutionContext> = {};
  private rootDir: string;
  private viewportMap = new Map<string, string>();
  private optionViewportMap = new Map<string, string>();
  private startedAt: string | undefined;

  constructor(options: PlaywrightReporterOptions = {}) {
    this.options = options;
    const envContext = readUiExecutionContextEnv(process.env);
    const optionContext = optionsExecutionContext(options);
    this.executionContext = { ...(envContext ?? {}), ...optionContext };
    this.extended = envContext !== undefined || hasV2Options(options);
    this.rootDir = options.rootDir ?? process.cwd();
    this.optionViewportMap = buildOptionViewportMap(options.projectViewports);
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config?: unknown, _suite?: PlaywrightSuiteLike): void {
    this.entries = [];
    if (this.extended) {
      const configLike =
        typeof config === 'object' && config !== null
          ? (config as PlaywrightReporterConfigLike)
          : undefined;
      // The execution cwd (or explicit project-root option) is the relative file root;
      // Playwright config.rootDir is often tests/e2e and must not drop path prefixes.
      this.rootDir = this.options.rootDir ?? process.cwd();
      this.viewportMap = buildProjectViewportMap(configLike);
      this.startedAt = new Date().toISOString();
    }
  }

  onTestEnd(test: PlaywrightTestCaseLike, result: PlaywrightTestResultLike): void {
    const annotations = test.annotations ?? [];
    const titleParts = test.titlePath?.().filter((part) => part.length > 0) ?? [];
    const fullTitle = titleParts.length > 0 ? titleParts.join(' > ') : test.title;
    const attachments = result.attachments ?? [];

    const images: PlaywrightReporterImageAttachment[] = [];
    const axe: PlaywrightReporterAxeAttachment[] = [];

    for (const attachment of attachments) {
      this.collectAttachments(attachment, images, axe);
    }

    const entry: PlaywrightReporterTestEntry = {
      title: test.title,
      fullTitle,
      status: normalizeStatus(result.status),
      durationMs: Math.round(result.duration ?? 0),
      acIds: collectLegacyAcIds(test.title, annotations),
      images,
      axe,
    };

    const state = extractAnnotationValue(annotations, 'state');
    if (state !== undefined) {
      entry.state = state;
    }
    const route = extractAnnotationValue(annotations, 'route');
    if (route !== undefined) {
      entry.route = route;
    }

    if (!this.extended) {
      const viewport = extractAnnotationValue(annotations, 'viewport');
      if (viewport !== undefined) {
        entry.viewport = viewport;
      }
      this.entries.push(entry);
      return;
    }

    this.applyProvenance(entry, test, result, annotations);
    this.entries.push(entry);
  }

  async onEnd(_result?: PlaywrightFullResultLike): Promise<void> {
    const outputFile = this.options.outputFile ?? DEFAULT_OUTPUT_FILE;
    await mkdir(path.dirname(outputFile), { recursive: true });

    const now = new Date().toISOString();
    const report: PlaywrightRawReport = this.extended
      ? this.buildExtendedReport(now)
      : { version: 1, generatedAt: now, tests: [...this.entries] };

    await writeFile(outputFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  private collectAttachments(
    attachment: PlaywrightAttachmentLike,
    images: PlaywrightReporterImageAttachment[],
    axe: PlaywrightReporterAxeAttachment[],
  ): void {
    if (attachment.path && isImageAttachment(attachment)) {
      images.push({
        path: attachment.path,
        name: attachment.name,
        contentType: attachment.contentType,
      });
    }

    if (/axe/i.test(attachment.name) && (attachment.path !== undefined || attachment.body !== undefined)) {
      const parsedBody =
        attachment.body !== undefined ? parseAxeAttachmentBody(attachment.body) : undefined;
      const axeEntry: PlaywrightReporterAxeAttachment = {
        name: attachment.name,
      };
      if (attachment.path !== undefined) {
        axeEntry.path = attachment.path;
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

  private applyProvenance(
    entry: PlaywrightReporterTestEntry,
    test: PlaywrightTestCaseLike,
    result: PlaywrightTestResultLike,
    annotations: PlaywrightAnnotationLike[],
  ): void {
    const sanitizedAnnotations = sanitizeAnnotations(annotations);
    const sanitizedState = extractAnnotationValue(sanitizedAnnotations, 'state');
    if (sanitizedState !== undefined) {
      entry.state = sanitizeText(sanitizedState, MAX_STATE_LENGTH);
    } else {
      delete entry.state;
    }
    const sanitizedRoute = extractAnnotationValue(sanitizedAnnotations, 'route');
    if (sanitizedRoute !== undefined) {
      entry.route = sanitizeText(sanitizedRoute, MAX_ROUTE_LENGTH);
    } else {
      delete entry.route;
    }

    const location = resolveTestLocation(test);
    const file = resolveTestFile(test, this.rootDir);
    const testId = deriveTestId(test, file, location);
    const projectName = resolveProjectName(test, this.viewportMap);
    const annotationViewport = extractAnnotationValue(sanitizedAnnotations, 'viewport');
    const configViewport =
      projectName !== undefined ? this.viewportMap.get(projectName) : undefined;
    const optionViewport =
      projectName !== undefined ? this.optionViewportMap.get(projectName) : undefined;
    const resolvedViewport = configViewport ?? optionViewport ?? annotationViewport;
    const viewportSource =
      configViewport !== undefined
        ? 'project_config'
        : optionViewport !== undefined
          ? 'option_fallback'
          : annotationViewport !== undefined
            ? 'annotation'
            : undefined;

    entry.mode = resolveEntryMode(annotations, this.options.mode ?? this.executionContext.mode);
    entry.explicitAcIds = collectExplicitAcIds(annotations);
    const specBinding = extractSpecBindingFromAnnotations(annotations);
    if (specBinding.ambiguous) {
      entry.bindingAmbiguous = true;
    }
    // A unique path or digest survives a mode-only conflict, so a foreign spec
    // keeps its attribution instead of silently joining this spec.
    if (!specBinding.pathAmbiguous && !specBinding.shaAmbiguous) {
      if (specBinding.specPath !== undefined) {
        entry.specPath = specBinding.specPath;
      }
      if (specBinding.specSha256 !== undefined) {
        entry.specSha256 = specBinding.specSha256;
      }
    }
    entry.annotations = sanitizedAnnotations;
    entry.failures = sanitizeFailures(extractFailures(result.errors, this.rootDir));

    if (testId !== undefined) {
      entry.testId = testId;
    }
    if (file !== undefined) {
      entry.file = file;
    }
    if (location !== undefined) {
      entry.location = location;
    }
    if (projectName !== undefined) {
      entry.projectName = projectName;
    }
    if (resolvedViewport !== undefined) {
      entry.viewport = resolvedViewport;
      if (viewportSource !== undefined) {
        entry.viewportSource = viewportSource;
      }
    }
    if (typeof result.retry === 'number' && Number.isInteger(result.retry) && result.retry >= 0) {
      entry.retry = result.retry;
      entry.attempt = result.retry + 1;
    }
    if (typeof result.startedAt === 'string' && result.startedAt.length > 0) {
      entry.startedAt = result.startedAt;
    }
  }

  private buildExtendedReport(now: string): PlaywrightRawReport {
    const context = this.executionContext;
    const report: PlaywrightRawReport = {
      version: 1,
      schemaVersion: 2,
      generatedAt: now,
      startedAt: this.startedAt ?? now,
      finishedAt: now,
      tests: [...this.entries],
    };
    if (context.runId !== undefined) report.runId = context.runId;
    if (context.round !== undefined) report.round = context.round;
    if (context.commitSha !== undefined) report.commitSha = context.commitSha;
    if (context.baseSha !== undefined) report.baseSha = context.baseSha;
    if (context.treeSha !== undefined) report.treeSha = context.treeSha;
    if (context.specPath !== undefined) report.specPath = context.specPath;
    if (context.specSha256 !== undefined) report.specSha256 = context.specSha256;
    if (context.mode !== undefined) report.mode = context.mode;
    if (context.configSha256 !== undefined) report.configSha256 = context.configSha256;
    return report;
  }
}

export default CopilotDeliverPlaywrightReporter;
