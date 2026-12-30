import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extractAcIds } from '../core/spec-parser.js';

export type PlaywrightTestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';

export interface PlaywrightAnnotationLike {
  type: string;
  description?: string;
}

export interface PlaywrightAttachmentLike {
  name: string;
  contentType: string;
  path?: string;
  body?: Buffer | Uint8Array | string;
}

export interface PlaywrightSuiteLike {
  title?: string;
}

export interface PlaywrightTestCaseLike {
  title: string;
  titlePath?: () => string[];
  annotations?: PlaywrightAnnotationLike[];
}

export interface PlaywrightTestResultLike {
  status: string;
  duration?: number;
  attachments?: PlaywrightAttachmentLike[];
}

export interface PlaywrightFullResultLike {
  status?: string;
}

export interface PlaywrightReporterOptions {
  outputFile?: string;
  screenshotsDir?: string;
}

export interface PlaywrightReporterImageAttachment {
  path: string;
  name: string;
  contentType: string;
}

export interface PlaywrightReporterAxeAttachment {
  name: string;
  path?: string;
  violations?: unknown[];
  violationCount?: number;
}

export interface PlaywrightReporterTestEntry {
  title: string;
  fullTitle: string;
  status: PlaywrightTestStatus;
  durationMs: number;
  acIds: string[];
  state?: string;
  route?: string;
  viewport?: string;
  images: PlaywrightReporterImageAttachment[];
  axe: PlaywrightReporterAxeAttachment[];
}

export interface PlaywrightRawReport {
  version: 1;
  generatedAt: string;
  tests: PlaywrightReporterTestEntry[];
}

const DEFAULT_OUTPUT_FILE = '.copilot-deliver/evidence/playwright-raw.json';
const IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp)$/i;
const VALID_STATUSES = new Set<PlaywrightTestStatus>([
  'passed',
  'failed',
  'timedOut',
  'skipped',
  'interrupted',
]);

function normalizeStatus(raw: string): PlaywrightTestStatus {
  if (VALID_STATUSES.has(raw as PlaywrightTestStatus)) {
    return raw as PlaywrightTestStatus;
  }
  if (raw === 'unexpected') {
    return 'failed';
  }
  if (raw === 'expected' || raw === 'flaky') {
    return 'passed';
  }
  return 'failed';
}

function isImageAttachment(attachment: PlaywrightAttachmentLike): boolean {
  if (!attachment.path) {
    return false;
  }
  return (
    attachment.contentType.toLowerCase().startsWith('image/') ||
    IMAGE_EXT_PATTERN.test(attachment.path)
  );
}

function parseJsonString(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      return JSON.parse(decoded);
    } catch {
      return undefined;
    }
  }
}

export function parseAxeAttachmentBody(
  body: Buffer | Uint8Array | string | Record<string, unknown>,
): { violations?: unknown[]; violationCount?: number } | undefined {
  let parsed: unknown;
  if (Buffer.isBuffer(body)) {
    parsed = parseJsonString(body.toString('utf8'));
  } else if (body instanceof Uint8Array) {
    parsed = parseJsonString(Buffer.from(body).toString('utf8'));
  } else if (typeof body === 'string') {
    parsed = parseJsonString(body);
  } else if (typeof body === 'object' && body !== null) {
    parsed = body;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }

  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.violations)) {
    return {
      violations: record.violations,
      violationCount: record.violations.length,
    };
  }
  if (typeof record.violationCount === 'number' && Number.isFinite(record.violationCount)) {
    return {
      violationCount: record.violationCount,
    };
  }
  return undefined;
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

export class CopilotDeliverPlaywrightReporter {
  readonly options: PlaywrightReporterOptions;
  private entries: PlaywrightReporterTestEntry[] = [];

  constructor(options: PlaywrightReporterOptions = {}) {
    this.options = options;
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(_config?: unknown, _suite?: PlaywrightSuiteLike): void {
    this.entries = [];
  }

  onTestEnd(test: PlaywrightTestCaseLike, result: PlaywrightTestResultLike): void {
    const annotations = test.annotations ?? [];
    const titleParts = test.titlePath?.().filter((part) => part.length > 0) ?? [];
    const fullTitle = titleParts.length > 0 ? titleParts.join(' > ') : test.title;
    const attachments = result.attachments ?? [];

    const images: PlaywrightReporterImageAttachment[] = [];
    const axe: PlaywrightReporterAxeAttachment[] = [];

    for (const attachment of attachments) {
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

    const entry: PlaywrightReporterTestEntry = {
      title: test.title,
      fullTitle,
      status: normalizeStatus(result.status),
      durationMs: Math.round(result.duration ?? 0),
      acIds: collectAcIds(test.title, annotations),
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
    const viewport = extractAnnotationValue(annotations, 'viewport');
    if (viewport !== undefined) {
      entry.viewport = viewport;
    }

    this.entries.push(entry);
  }

  async onEnd(_result?: PlaywrightFullResultLike): Promise<void> {
    const outputFile = this.options.outputFile ?? DEFAULT_OUTPUT_FILE;
    await mkdir(path.dirname(outputFile), { recursive: true });

    const report: PlaywrightRawReport = {
      version: 1,
      generatedAt: new Date().toISOString(),
      tests: [...this.entries],
    };

    await writeFile(outputFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
}

export default CopilotDeliverPlaywrightReporter;
