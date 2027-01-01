import path from 'node:path';
import { extractAcIds } from '../core/spec-parser.js';
import type {
  EvidenceBindingExpectation,
  EvidenceTestBindingMetadata,
  MappingIndex,
} from './bindings-types.js';

export function normalizeRepoPath(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (trimmed.length === 0 || path.posix.isAbsolute(trimmed) || /^[A-Za-z]:\//.test(trimmed)) {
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

export function normalizeAcIds(ids: readonly string[]): string[] {
  return extractAcIds(ids.join(' '));
}

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value) => b.includes(value));
}

export function keyOf(
  file: string | undefined,
  testId: string | undefined,
  projectName: string | undefined,
): string | undefined {
  if (file === undefined || testId === undefined || projectName === undefined) {
    return undefined;
  }
  return `${file}|${testId}|${projectName}`;
}

export function buildMappingIndex(expectation: EvidenceBindingExpectation): MappingIndex {
  const byKey = new Map<string, EvidenceTestBindingMetadata>();
  const conflicts = new Map<string, Set<string>>();
  for (const mapping of expectation.bindings ?? []) {
    const file = normalizeRepoPath(mapping.file);
    const key = keyOf(file, mapping.testId.trim(), mapping.projectName.trim());
    if (key === undefined) {
      continue;
    }
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, mapping);
      continue;
    }
    const same =
      normalizeRepoPath(existing.specPath) === normalizeRepoPath(mapping.specPath) &&
      existing.specSha256 === mapping.specSha256 &&
      sameStringSet(normalizeAcIds(existing.acIds), normalizeAcIds(mapping.acIds));
    if (!same) {
      const union = conflicts.get(key) ?? new Set<string>();
      for (const id of normalizeAcIds(existing.acIds)) union.add(id);
      for (const id of normalizeAcIds(mapping.acIds)) union.add(id);
      conflicts.set(key, union);
    }
  }
  return { byKey, conflicts };
}
