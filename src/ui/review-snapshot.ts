import type {
  ReviewSnapshot,
  SnapshotCategory,
  SnapshotEntry,
  SnapshotExclusion,
} from './review-snapshot-scan.js';

export * from './review-snapshot-scan.js';

export interface SnapshotEntryChange {
  path: string;
  category: SnapshotCategory;
  change: 'added' | 'removed' | 'modified';
}

export interface ReviewSnapshotComparison {
  /** True only when the observed before/after net state is unchanged. */
  equal: boolean;
  headChanged: boolean;
  indexChanged: boolean;
  worktreeChanges: SnapshotEntryChange[];
  ignoredChanges: SnapshotEntryChange[];
  protectedChanges: SnapshotEntryChange[];
  exclusionChanges: SnapshotExclusion[];
  /**
   * Always `unknown` while P2 is BLOCKED: observing equal before/after
   * snapshots proves only net state, never that the verifier stayed read-only
   * throughout. Use `equal`/change fields as the independent comparison signal.
   */
  readOnly: 'unknown';
}

function diffCategory(
  before: SnapshotEntry[],
  after: SnapshotEntry[],
  category: SnapshotCategory,
): SnapshotEntryChange[] {
  const beforeMap = new Map(before.map((entry) => [entry.path, entry]));
  const afterMap = new Map(after.map((entry) => [entry.path, entry]));
  const changes: SnapshotEntryChange[] = [];
  for (const [entryPath, entry] of beforeMap) {
    const next = afterMap.get(entryPath);
    if (next === undefined) {
      changes.push({ path: entryPath, category, change: 'removed' });
    } else if (
      next.kind !== entry.kind ||
      next.size !== entry.size ||
      next.sha256 !== entry.sha256
    ) {
      changes.push({ path: entryPath, category, change: 'modified' });
    }
  }
  for (const entryPath of afterMap.keys()) {
    if (!beforeMap.has(entryPath)) {
      changes.push({ path: entryPath, category, change: 'added' });
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function diffExclusions(
  before: readonly SnapshotExclusion[],
  after: readonly SnapshotExclusion[],
): SnapshotExclusion[] {
  const key = (entry: SnapshotExclusion): string => `${entry.reason}:${entry.path}`;
  const beforeSet = new Set(before.map(key));
  const afterSet = new Set(after.map(key));
  return [...before, ...after]
    .filter((entry) => beforeSet.has(key(entry)) !== afterSet.has(key(entry)))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function compareReviewSnapshots(
  before: ReviewSnapshot,
  after: ReviewSnapshot,
): ReviewSnapshotComparison {
  const headChanged = before.head !== after.head;
  const indexChanged = before.indexDigest !== after.indexDigest;
  const worktreeChanges = diffCategory(before.worktree, after.worktree, 'worktree');
  const ignoredChanges = diffCategory(before.ignored, after.ignored, 'ignored');
  const protectedChanges = diffCategory(before.protected, after.protected, 'protected');
  const exclusionChanges = diffExclusions(before.exclusions, after.exclusions);
  const equal =
    !headChanged &&
    !indexChanged &&
    worktreeChanges.length === 0 &&
    ignoredChanges.length === 0 &&
    protectedChanges.length === 0 &&
    exclusionChanges.length === 0;
  return {
    equal,
    headChanged,
    indexChanged,
    worktreeChanges,
    ignoredChanges,
    protectedChanges,
    exclusionChanges,
    readOnly: 'unknown',
  };
}

/**
 * P2 BLOCKED: no snapshot observation can prove the verifier stayed read-only.
 * There is intentionally no option or switch that can turn this into `verified`.
 */
export function resolveReadOnlyFromSnapshots(
  _before: ReviewSnapshot,
  _after: ReviewSnapshot,
  ..._ignored: unknown[]
): 'unknown' {
  return 'unknown';
}
