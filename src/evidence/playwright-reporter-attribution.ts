import path from 'node:path';
import type { EvidenceMode } from '../core/spec-parser.js';
import { isTruncatedSanitizedText } from './playwright-reporter-sanitize.js';
import type { PlaywrightAnnotationLike } from './playwright-reporter-types.js';

export const SPEC_PATH_ANNOTATION_TYPES = new Set(['spec', 'spec-path', 'specpath']);
export const SPEC_SHA_ANNOTATION_TYPES = new Set([
  'spec-sha256',
  'specsha256',
  'spec-digest',
  'specdigest',
]);
export const MODE_ANNOTATION_TYPES = new Set(['mode', 'evidence-mode', 'evidence']);

export function collectDistinctAnnotationValues(
  annotations: readonly PlaywrightAnnotationLike[],
  types: ReadonlySet<string>,
): string[] {
  const values: string[] = [];
  for (const annotation of annotations) {
    if (types.has(annotation.type.trim().toLowerCase())) {
      const value = annotation.description?.trim();
      if (value && value.length > 0 && !values.includes(value)) {
        values.push(value);
      }
    }
  }
  return values;
}

export function modeAmbiguousInAnnotations(
  annotations: readonly PlaywrightAnnotationLike[],
): boolean {
  const values = new Set<string>();
  for (const annotation of annotations) {
    if (!MODE_ANNOTATION_TYPES.has(annotation.type.trim().toLowerCase())) {
      continue;
    }
    const raw = annotation.description?.trim();
    if (!raw) {
      continue;
    }
    const token = raw.toLowerCase();
    const normalized = token === 'ui' || token === '界面'
      ? 'ui'
      : token === 'logic' || token === '逻辑'
        ? 'logic'
        : `invalid:${token}`;
    values.add(normalized);
  }
  return values.size > 1;
}

/** Distinct evidence modes declared by the annotations. */
export function collectAnnotationModes(
  annotations: readonly PlaywrightAnnotationLike[],
): EvidenceMode[] {
  const modes: EvidenceMode[] = [];
  for (const annotation of annotations) {
    if (!MODE_ANNOTATION_TYPES.has(annotation.type.trim().toLowerCase())) {
      continue;
    }
    const raw = annotation.description?.trim();
    if (!raw) {
      continue;
    }
    const token = raw.toLowerCase();
    const mode: EvidenceMode | undefined =
      token === 'ui' || token === '界面'
        ? 'ui'
        : token === 'logic' || token === '逻辑'
          ? 'logic'
          : undefined;
    if (mode !== undefined && !modes.includes(mode)) {
      modes.push(mode);
    }
  }
  return modes;
}

export interface SpecBindingFromAnnotations {
  specPath?: string;
  specSha256?: string;
  /** Any attribution axis (path, digest, evidence mode) is inconsistent. */
  ambiguous: boolean;
  /** The path axis is inconsistent, so no path can be trusted. */
  pathAmbiguous: boolean;
  /** The digest axis is inconsistent, so no digest can be trusted. */
  shaAmbiguous: boolean;
  /** Only the evidence mode axis is inconsistent; path and digest stay usable. */
  modeAmbiguous: boolean;
}

export function extractSpecBindingFromAnnotations(
  annotations: readonly PlaywrightAnnotationLike[],
): SpecBindingFromAnnotations {
  const paths = collectDistinctAnnotationValues(annotations, SPEC_PATH_ANNOTATION_TYPES).filter(
    (value) => !isTruncatedSanitizedText(value),
  );
  const shas = collectDistinctAnnotationValues(annotations, SPEC_SHA_ANNOTATION_TYPES);
  const pathAmbiguous = paths.length > 1;
  const shaAmbiguous = shas.length > 1;
  const modeAmbiguous = modeAmbiguousInAnnotations(annotations);
  return {
    ...(pathAmbiguous ? {} : paths[0] !== undefined ? { specPath: paths[0] } : {}),
    ...(shaAmbiguous ? {} : shas[0] !== undefined ? { specSha256: shas[0] } : {}),
    ambiguous: pathAmbiguous || shaAmbiguous || modeAmbiguous,
    pathAmbiguous,
    shaAmbiguous,
    modeAmbiguous,
  };
}

export interface AttributionResolution<T> {
  value?: T;
  /** The flat report field and the annotations disagree. */
  conflict: boolean;
  /** The axis is internally inconsistent, so no value can be trusted. */
  ambiguous: boolean;
}

/**
 * Resolves one attribution axis from a flat report field and an annotation value.
 * A disagreement is a conflict and an inconsistent annotation axis is ambiguous;
 * both cases drop the axis value so it can never be trusted silently.
 */
export function resolveAttributionAxis<T>(
  flat: T | undefined,
  annotated: T | undefined,
  same: (left: T, right: T) => boolean,
  annotatedAmbiguous = false,
): AttributionResolution<T> {
  if (annotatedAmbiguous) {
    return { conflict: false, ambiguous: true };
  }
  if (flat === undefined || annotated === undefined) {
    const value = flat ?? annotated;
    return { value, conflict: false, ambiguous: false };
  }
  if (same(flat, annotated)) {
    return { value: flat, conflict: false, ambiguous: false };
  }
  return { conflict: true, ambiguous: true };
}

/** True when both id lists hold the same acceptance criteria. */
export function sameAcIdSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

/** Normalizes a repo-relative spec path for comparison; unsafe paths yield undefined. */
export function normalizeComparableSpecPath(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:\//.test(trimmed)) {
    return undefined;
  }
  const normalized = path.posix.normalize(trimmed);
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

/** True when both paths denote the same repo-relative spec file. */
export function sameSpecPath(left: string, right: string): boolean {
  const leftKey = normalizeComparableSpecPath(left);
  const rightKey = normalizeComparableSpecPath(right);
  return leftKey !== undefined && rightKey !== undefined && leftKey === rightKey;
}

export interface SpecAttribution {
  specPath?: string;
  specSha256?: string;
  /** Flat fields and annotations disagree, so the attribution must be rejected. */
  conflict: boolean;
  /** Any axis (path, digest, evidence mode) is inconsistent. */
  ambiguous: boolean;
}

/**
 * Merges the flat Format A spec fields with the annotation-derived binding.
 * Every axis is resolved on its own: a digest conflict never discards an
 * agreed path, so a foreign spec keeps the attribution that proves it foreign.
 */
export function mergeSpecAttribution(
  flat: { specPath?: string; specSha256?: string },
  annotated: SpecBindingFromAnnotations,
): SpecAttribution {
  const pathAxis = resolveAttributionAxis(
    flat.specPath,
    annotated.specPath,
    sameSpecPath,
    annotated.pathAmbiguous,
  );
  const digestAxis = resolveAttributionAxis(
    flat.specSha256,
    annotated.specSha256,
    (left, right) => left === right,
    annotated.shaAmbiguous,
  );
  return {
    ...(pathAxis.value !== undefined ? { specPath: pathAxis.value } : {}),
    ...(digestAxis.value !== undefined ? { specSha256: digestAxis.value } : {}),
    conflict: pathAxis.conflict || digestAxis.conflict,
    ambiguous: pathAxis.ambiguous || digestAxis.ambiguous || annotated.modeAmbiguous,
  };
}
