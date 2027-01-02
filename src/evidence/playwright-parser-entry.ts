import { extractAcIds, type EvidenceMode } from '../core/spec-parser.js';
import {
  collectAnnotationModes,
  collectExplicitAcIds,
  extractSpecBindingFromAnnotations,
  mergeSpecAttribution,
  modeAmbiguousInAnnotations,
  parseAnnotationArray,
  resolveAttributionAxis,
  sameAcIdSet,
  type SpecBindingFromAnnotations,
} from './playwright-reporter-provenance.js';
import {
  sanitizeAnnotations,
  sanitizeFailures,
} from './playwright-reporter-sanitize.js';
import type {
  PlaywrightAnnotationLike,
  PlaywrightReporterFailure,
  PlaywrightReporterFailureLocation,
  PlaywrightReporterTestEntry,
  PlaywrightReporterTestLocation,
  PlaywrightViewportSource,
} from './playwright-reporter-types.js';

const EMPTY_SPEC_BINDING: SpecBindingFromAnnotations = {
  ambiguous: false,
  pathAmbiguous: false,
  shaAmbiguous: false,
  modeAmbiguous: false,
};

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : undefined;
}

function optionalNonEmptyString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function singleAnnotationMode(
  annotations: readonly PlaywrightAnnotationLike[] | undefined,
): EvidenceMode | undefined {
  if (annotations === undefined) {
    return undefined;
  }
  const modes = collectAnnotationModes(annotations);
  return modes.length === 1 ? modes[0] : undefined;
}

function nonEmptyAcIds(ids: readonly string[] | undefined): string[] | undefined {
  return ids !== undefined && ids.length > 0 ? [...ids] : undefined;
}

function optionalNonNegativeInt(rec: Record<string, unknown>, key: string): number | undefined {
  const value = rec[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseEntryLocation(raw: unknown): PlaywrightReporterTestLocation | undefined {
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  const line = rec.line;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
    return undefined;
  }
  const result: PlaywrightReporterTestLocation = { line };
  const column = rec.column;
  if (typeof column === 'number' && Number.isInteger(column) && column >= 1) {
    result.column = column;
  }
  return result;
}

function parseFailureLocation(raw: unknown): PlaywrightReporterFailureLocation | undefined {
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  const file = typeof rec.file === 'string' ? rec.file.trim().replace(/\\/g, '/') : '';
  const line = rec.line;
  if (file.length === 0 || typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
    return undefined;
  }
  const result: PlaywrightReporterFailureLocation = { file, line };
  const column = rec.column;
  if (typeof column === 'number' && Number.isInteger(column) && column >= 1) {
    result.column = column;
  }
  return result;
}

function parseFailure(raw: unknown): PlaywrightReporterFailure | undefined {
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  const message = typeof rec.message === 'string' ? rec.message.trim() : '';
  if (message.length === 0) {
    return undefined;
  }
  const failure: PlaywrightReporterFailure = { message };
  const location = parseFailureLocation(rec.location);
  if (location !== undefined) {
    failure.location = location;
  }
  if (typeof rec.expected === 'string' && rec.expected.length > 0) {
    failure.expected = rec.expected;
  }
  if (typeof rec.actual === 'string' && rec.actual.length > 0) {
    failure.actual = rec.actual;
  }
  return failure;
}

function parseFailures(raw: unknown): PlaywrightReporterFailure[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const failures: PlaywrightReporterFailure[] = [];
  for (const item of raw) {
    const failure = parseFailure(item);
    if (failure !== undefined) {
      failures.push(failure);
    }
  }
  return failures;
}

function parseExplicitAcIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const ids = raw.filter((id): id is string => typeof id === 'string');
  return extractAcIds(ids.join(' '));
}

function normalizeModeValue(raw: unknown): EvidenceMode | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const token = raw.trim().toLowerCase();
  if (token === 'ui' || token === '界面') {
    return 'ui';
  }
  if (token === 'logic' || token === '逻辑') {
    return 'logic';
  }
  return undefined;
}

/** Applies optional v2 provenance fields onto an already-built legacy entry. */
export function applyExtendedEntryFields(
  entry: PlaywrightReporterTestEntry,
  raw: unknown,
): void {
  const rec = asRecord(raw);
  if (!rec) {
    return;
  }

  const testId =
    optionalNonEmptyString(rec, 'testId') ?? optionalNonEmptyString(rec, 'caseId');
  if (testId !== undefined) entry.testId = testId;

  const file = optionalNonEmptyString(rec, 'file');
  if (file !== undefined) entry.file = file.replace(/\\/g, '/');

  const location = parseEntryLocation(rec.location);
  if (location !== undefined) entry.location = location;

  const projectName = optionalNonEmptyString(rec, 'projectName');
  if (projectName !== undefined) entry.projectName = projectName;

  const annotations = Array.isArray(rec.annotations)
    ? sanitizeAnnotations(parseAnnotationArray(rec.annotations))
    : undefined;
  if (annotations !== undefined) entry.annotations = annotations;

  const specFromAnnotations: SpecBindingFromAnnotations =
    annotations !== undefined
      ? extractSpecBindingFromAnnotations(annotations)
      : EMPTY_SPEC_BINDING;
  const flatSpecPath = optionalNonEmptyString(rec, 'specPath');
  const flatSpecSha256 = optionalNonEmptyString(rec, 'specSha256');
  const specAttribution = mergeSpecAttribution(
    {
      ...(flatSpecPath !== undefined ? { specPath: flatSpecPath } : {}),
      ...(flatSpecSha256 !== undefined ? { specSha256: flatSpecSha256 } : {}),
    },
    specFromAnnotations,
  );

  // Every attribution axis uses the same conflict rule: a flat field that
  // disagrees with the annotations is rejected instead of silently winning.
  const modeAttribution = resolveAttributionAxis(
    normalizeModeValue(rec.mode),
    singleAnnotationMode(annotations),
    (left, right) => left === right,
    annotations !== undefined && modeAmbiguousInAnnotations(annotations),
  );
  const acAttribution = resolveAttributionAxis(
    nonEmptyAcIds(parseExplicitAcIds(rec.explicitAcIds)),
    nonEmptyAcIds(
      annotations !== undefined ? collectExplicitAcIds(annotations) : undefined,
    ),
    sameAcIdSet,
  );

  const conflict =
    specAttribution.conflict || modeAttribution.conflict || acAttribution.conflict;
  const ambiguous =
    specAttribution.ambiguous || modeAttribution.ambiguous || acAttribution.ambiguous;
  if (rec.bindingAmbiguous === true || conflict || ambiguous) {
    entry.bindingAmbiguous = true;
  }
  if (specAttribution.specPath !== undefined) entry.specPath = specAttribution.specPath;
  if (specAttribution.specSha256 !== undefined) {
    entry.specSha256 = specAttribution.specSha256;
  }
  if (modeAttribution.value !== undefined) entry.mode = modeAttribution.value;
  if (acAttribution.value !== undefined) entry.explicitAcIds = acAttribution.value;

  const viewportSource = rec.viewportSource;
  if (
    viewportSource === 'project_config' ||
    viewportSource === 'annotation' ||
    viewportSource === 'option_fallback'
  ) {
    entry.viewportSource = viewportSource satisfies PlaywrightViewportSource;
  }

  const failures = parseFailures(rec.failures);
  if (failures !== undefined) entry.failures = sanitizeFailures(failures);

  if (rec.state === undefined) {
    delete entry.state;
  }
  if (rec.route === undefined) {
    delete entry.route;
  }

  const retry = optionalNonNegativeInt(rec, 'retry');
  if (retry !== undefined) entry.retry = retry;
  const attempt = optionalNonNegativeInt(rec, 'attempt');
  if (attempt !== undefined) entry.attempt = attempt;

  const startedAt = optionalNonEmptyString(rec, 'startedAt');
  if (startedAt !== undefined) entry.startedAt = startedAt;
  const finishedAt = optionalNonEmptyString(rec, 'finishedAt');
  if (finishedAt !== undefined) entry.finishedAt = finishedAt;
}

export function readLocationLineColumn(raw: unknown): PlaywrightReporterTestLocation | undefined {
  return parseEntryLocation(raw);
}
