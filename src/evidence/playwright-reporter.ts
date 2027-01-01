import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extractFailures } from './playwright-reporter-failures.js';
import {
  buildProjectViewportMap,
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

const DEFAULT_OUTPUT_FILE = '.copilot-deliver/evidence/playwright-raw.json';

const EXTENDED_OPTION_KEYS: ReadonlyArray<keyof PlaywrightReporterOptions> = [
  'rootDir',
  'runId',
  'round',
  'commitSha',
  'baseSha',
  'treeSha',
  'specPath',
  'specSha256',
  'mode',
  'configSha256',
  'projectViewports',
];

function hasExtendedOptions(options: PlaywrightReporterOptions): boolean {
  return EXTENDED_OPTION_KEYS.some((key) => options[key] !== undefined);
}

export class CopilotDeliverPlaywrightReporter {
  readonly options: PlaywrightReporterOptions;
  private entries: PlaywrightReporterTestEntry[] = [];
  private extended = false;
  private rootDir = process.cwd();
  private viewportMap = new Map<string, string>();
  private startedAt: string | undefined;

  constructor(options: PlaywrightReporterOptions = {}) {
    this.options = options;
    if (hasExtendedOptions(options)) {
      this.extended = true;
      if (options.rootDir !== undefined) {
        this.rootDir = options.rootDir;
      }
      this.viewportMap = buildProjectViewportMap(undefined, options.projectViewports);
    }
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config?: unknown, _suite?: PlaywrightSuiteLike): void {
    this.entries = [];
    if (config !== undefined) {
      this.extended = true;
    }
    if (this.extended) {
      const configLike =
        typeof config === 'object' && config !== null
          ? (config as PlaywrightReporterConfigLike)
          : undefined;
      if (this.options.rootDir !== undefined) {
        this.rootDir = this.options.rootDir;
      } else if (typeof configLike?.rootDir === 'string' && configLike.rootDir.length > 0) {
        this.rootDir = configLike.rootDir;
      }
      this.viewportMap = buildProjectViewportMap(configLike, this.options.projectViewports);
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
    const location = resolveTestLocation(test);
    const file = resolveTestFile(test, this.rootDir);
    const testId = deriveTestId(test, file, location);
    const projectName = resolveProjectName(test, this.viewportMap);
    const annotationViewport = extractAnnotationValue(annotations, 'viewport');
    const projectViewport =
      projectName !== undefined ? this.viewportMap.get(projectName) : undefined;
    const resolvedViewport = projectViewport ?? annotationViewport;

    entry.mode = resolveEntryMode(annotations, this.options.mode);
    entry.explicitAcIds = collectExplicitAcIds(annotations);
    const specBinding = extractSpecBindingFromAnnotations(annotations);
    if (specBinding.specPath !== undefined) {
      entry.specPath = specBinding.specPath;
    }
    if (specBinding.specSha256 !== undefined) {
      entry.specSha256 = specBinding.specSha256;
    }
    entry.annotations = annotations.map((annotation) => ({ ...annotation }));
    entry.failures = extractFailures(result.errors, this.rootDir);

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
      entry.viewportSource = projectViewport !== undefined ? 'project_config' : 'annotation';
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
    const o = this.options;
    const report: PlaywrightRawReport = {
      version: 1,
      schemaVersion: 2,
      generatedAt: now,
      startedAt: this.startedAt ?? now,
      finishedAt: now,
      tests: [...this.entries],
    };
    if (o.runId !== undefined) report.runId = o.runId;
    if (o.round !== undefined) report.round = o.round;
    if (o.commitSha !== undefined) report.commitSha = o.commitSha;
    if (o.baseSha !== undefined) report.baseSha = o.baseSha;
    if (o.treeSha !== undefined) report.treeSha = o.treeSha;
    if (o.specPath !== undefined) report.specPath = o.specPath;
    if (o.specSha256 !== undefined) report.specSha256 = o.specSha256;
    if (o.mode !== undefined) report.mode = o.mode;
    if (o.configSha256 !== undefined) report.configSha256 = o.configSha256;
    return report;
  }
}

export default CopilotDeliverPlaywrightReporter;
