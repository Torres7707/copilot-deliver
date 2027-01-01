import path from 'node:path';
import { extractAcIds, type EvidenceMode } from '../core/spec-parser.js';
import type {
  PlaywrightAnnotationLike,
  PlaywrightAttachmentLike,
  PlaywrightProjectLike,
  PlaywrightReporterConfigLike,
  PlaywrightReporterTestLocation,
  PlaywrightTestCaseLike,
  PlaywrightTestStatus,
} from './playwright-reporter-types.js';

const IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp)$/i;
const VALID_STATUSES = new Set<PlaywrightTestStatus>([
  'passed',
  'failed',
  'timedOut',
  'skipped',
  'interrupted',
]);
const AC_ANNOTATION_TYPES = new Set(['ac', 'ac-id', 'acid', 'acids']);
const SPEC_PATH_ANNOTATION_TYPES = new Set(['spec', 'spec-path', 'specpath']);
const SPEC_SHA_ANNOTATION_TYPES = new Set([
  'spec-sha256',
  'specsha256',
  'spec-digest',
  'specdigest',
]);
const MODE_ANNOTATION_TYPES = new Set(['mode', 'evidence-mode', 'evidence']);

export function normalizeStatus(raw: string): PlaywrightTestStatus {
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

export function isImageAttachment(attachment: PlaywrightAttachmentLike): boolean {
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

export function parseAnnotationArray(value: unknown): PlaywrightAnnotationLike[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const annotations: PlaywrightAnnotationLike[] = [];
  for (const item of value) {
    if (typeof item === 'object' && item !== null) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.type === 'string') {
        annotations.push({
          type: rec.type,
          ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
        });
      }
    }
  }
  return annotations;
}

export function extractAnnotationValue(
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

function extractAnnotationValueBySet(
  annotations: readonly PlaywrightAnnotationLike[],
  types: ReadonlySet<string>,
): string | undefined {
  for (const annotation of annotations) {
    if (types.has(annotation.type.trim().toLowerCase())) {
      const value = annotation.description?.trim();
      if (value && value.length > 0) {
        return value;
      }
    }
  }
  return undefined;
}

export function collectLegacyAcIds(
  title: string,
  annotations: readonly PlaywrightAnnotationLike[],
): string[] {
  const parts: string[] = [title];
  for (const annotation of annotations) {
    if (AC_ANNOTATION_TYPES.has(annotation.type.trim().toLowerCase()) && annotation.description) {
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

export function collectExplicitAcIds(
  annotations: readonly PlaywrightAnnotationLike[],
): string[] {
  const parts: string[] = [];
  for (const annotation of annotations) {
    if (AC_ANNOTATION_TYPES.has(annotation.type.trim().toLowerCase()) && annotation.description) {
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

export function extractSpecBindingFromAnnotations(
  annotations: readonly PlaywrightAnnotationLike[],
): { specPath?: string; specSha256?: string } {
  const specPath = extractAnnotationValueBySet(annotations, SPEC_PATH_ANNOTATION_TYPES);
  const specSha256 = extractAnnotationValueBySet(annotations, SPEC_SHA_ANNOTATION_TYPES);
  return {
    ...(specPath !== undefined ? { specPath } : {}),
    ...(specSha256 !== undefined ? { specSha256 } : {}),
  };
}

export function extractModeFromAnnotations(
  annotations: readonly PlaywrightAnnotationLike[],
): EvidenceMode | undefined {
  const raw = extractAnnotationValueBySet(annotations, MODE_ANNOTATION_TYPES);
  if (raw === undefined) {
    return undefined;
  }
  const token = raw.toLowerCase();
  if (token === 'ui' || token === '界面') {
    return 'ui';
  }
  if (token === 'logic' || token === '逻辑') {
    return 'logic';
  }
  return undefined;
}

export function toRepoRelativePath(rawPath: string, rootDir: string): string | undefined {
  const raw = rawPath.trim();
  if (raw.length === 0) {
    return undefined;
  }
  const normalizedInput = raw.replace(/\\/g, '/');
  const isAbsolutePath =
    path.isAbsolute(raw) || /^[A-Za-z]:\//.test(normalizedInput) || normalizedInput.startsWith('/');
  if (isAbsolutePath) {
    const absolute = path.isAbsolute(raw) ? raw : path.resolve(raw);
    const rel = path.relative(path.resolve(rootDir), absolute).replace(/\\/g, '/');
    if (rel.length === 0 || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      return undefined;
    }
    return rel;
  }
  const normalized = path.posix.normalize(normalizedInput);
  if (
    normalized.length === 0 ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

export function resolveViewportString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return /^\d+x\d+$/i.test(trimmed) ? trimmed.toLowerCase() : undefined;
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    const width = rec.width;
    const height = rec.height;
    if (
      typeof width === 'number' &&
      typeof height === 'number' &&
      Number.isInteger(width) &&
      Number.isInteger(height) &&
      width > 0 &&
      height > 0
    ) {
      return `${width}x${height}`;
    }
  }
  return undefined;
}

export function buildProjectViewportMap(
  config: PlaywrightReporterConfigLike | undefined,
  overrides?: Record<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  const projects: PlaywrightProjectLike[] = Array.isArray(config?.projects)
    ? config.projects
    : [];
  for (const project of projects) {
    const name = typeof project.name === 'string' ? project.name.trim() : '';
    if (name.length === 0) {
      continue;
    }
    const viewport =
      resolveViewportString(project.use?.viewport) ?? resolveViewportString(project.viewport);
    if (viewport !== undefined) {
      map.set(name, viewport);
    }
  }
  if (overrides) {
    for (const [name, raw] of Object.entries(overrides)) {
      const viewport = resolveViewportString(raw);
      if (name.trim().length > 0 && viewport !== undefined) {
        map.set(name.trim(), viewport);
      }
    }
  }
  return map;
}

export function resolveProjectName(
  test: PlaywrightTestCaseLike,
  viewportMap?: ReadonlyMap<string, string>,
): string | undefined {
  if (typeof test.projectName === 'string' && test.projectName.trim().length > 0) {
    return test.projectName.trim();
  }
  const parentProject = test.parent?.project?.();
  if (typeof parentProject?.name === 'string' && parentProject.name.trim().length > 0) {
    return parentProject.name.trim();
  }
  const firstTitle = test.titlePath?.().find((part) => part.trim().length > 0)?.trim();
  if (firstTitle !== undefined && viewportMap?.has(firstTitle)) {
    return firstTitle;
  }
  return undefined;
}

export function resolveTestLocation(
  test: PlaywrightTestCaseLike,
): PlaywrightReporterTestLocation | undefined {
  const loc = test.location;
  if (typeof loc !== 'object' || loc === null) {
    return undefined;
  }
  if (typeof loc.line !== 'number' || !Number.isInteger(loc.line) || loc.line < 1) {
    return undefined;
  }
  const result: PlaywrightReporterTestLocation = { line: loc.line };
  if (typeof loc.column === 'number' && Number.isInteger(loc.column) && loc.column >= 1) {
    result.column = loc.column;
  }
  return result;
}

export function resolveTestFile(
  test: PlaywrightTestCaseLike,
  rootDir: string,
): string | undefined {
  const raw = typeof test.location?.file === 'string' ? test.location.file : test.file;
  if (typeof raw !== 'string') {
    return undefined;
  }
  return toRepoRelativePath(raw, rootDir);
}

export function deriveTestId(
  test: PlaywrightTestCaseLike,
  file: string | undefined,
  location: PlaywrightReporterTestLocation | undefined,
): string | undefined {
  const explicit = typeof test.id === 'string' ? test.id.trim() : typeof test.testId === 'string' ? test.testId.trim() : '';
  if (explicit.length > 0) {
    return explicit;
  }
  if (file !== undefined && location !== undefined) {
    return `${file}#L${location.line}:${location.column ?? 1}`;
  }
  return undefined;
}

export function resolveEntryMode(
  annotations: readonly PlaywrightAnnotationLike[],
  fallbackMode: EvidenceMode | undefined,
): EvidenceMode {
  return extractModeFromAnnotations(annotations) ?? fallbackMode ?? 'ui';
}
