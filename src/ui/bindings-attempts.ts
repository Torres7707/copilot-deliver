import { hasAmbiguousBindingAnnotations } from '../evidence/playwright-reporter-provenance.js';
import type { PlaywrightReporterTestEntry } from '../evidence/playwright-reporter.js';
import { keyOf, normalizeRepoPath } from './bindings-mapping.js';
import type { AttemptGrouping, MappingIndex } from './bindings-types.js';

export { keyOf, normalizeRepoPath };

function normalizedIdentityKey(
  file: string | undefined,
  testId: string | undefined,
  projectName: string | undefined,
): string | undefined {
  const normalizedFile = normalizeRepoPath(file);
  const normalizedTestId = testId?.trim();
  const normalizedProject = projectName?.trim();
  return keyOf(
    normalizedFile,
    normalizedTestId !== undefined && normalizedTestId.length > 0
      ? normalizedTestId
      : undefined,
    normalizedProject !== undefined && normalizedProject.length > 0
      ? normalizedProject
      : undefined,
  );
}

function isAmbiguousTest(test: PlaywrightReporterTestEntry): boolean {
  return (
    test.bindingAmbiguous === true || hasAmbiguousBindingAnnotations(test.annotations)
  );
}

/**
 * Groups every attempt for one case identity before AC association. Legacy
 * tests without an identity stay isolated by singleton key.
 */
export function groupCaseAttempts(
  tests: readonly PlaywrightReporterTestEntry[],
  mappingIndex: MappingIndex,
): AttemptGrouping {
  const byKey = new Map<string, PlaywrightReporterTestEntry[]>();
  const ambiguousKeys = new Set<string>();
  let singletonIndex = 0;
  for (const test of tests) {
    const identityKey = normalizedIdentityKey(test.file, test.testId, test.projectName);
    const key = identityKey ?? `singleton:${singletonIndex++}`;
    const group = byKey.get(key) ?? [];
    group.push(test);
    byKey.set(key, group);
    if (identityKey !== undefined && isAmbiguousTest(test)) {
      ambiguousKeys.add(identityKey);
    }
  }
  const groups: AttemptGrouping['groups'] = [];
  for (const [key, entries] of byKey.entries()) {
    const mapping = mappingIndex.byKey.get(key);
    const conflicts = mappingIndex.conflicts.get(key);
    groups.push({
      key,
      entries,
      ...(key.startsWith('singleton:') ? {} : { identityKey: key }),
      ...(mapping !== undefined ? { mapping } : {}),
      ...(conflicts !== undefined ? { mappingConflictAcIds: [...conflicts] } : {}),
    });
  }
  return { groups, mappingConflicts: mappingIndex.conflicts, ambiguousKeys };
}
