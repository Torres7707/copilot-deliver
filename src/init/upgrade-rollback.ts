/** Rollback manifest loading, validation and restore helpers for the upgrade flow (T16). */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { managedRegistryFiles, neutralDetection } from './flow-copy.js';
import {
  normalizeManagedRelPath,
  removeSafeFile,
  resolveSafeTarget,
  sha256Text,
  writeSafeFile,
} from './flow-safety.js';
import { UPGRADE_SOURCES_VERSION, VSCODE_RECOMMENDED_SETTINGS_PATH } from './templates.js';

export interface RollbackEntry {
  path: string;
  action: 'create' | 'update';
  reason: string;
  beforeContent?: string;
  afterContent?: string;
  afterSha256?: string;
}

export interface RollbackOutcome {
  ok: boolean;
  rolledBack: boolean;
  reason: string;
  changedFiles: string[];
}

/** POSIX relative manifest path so `normalizeManagedRelPath` accepts it on Windows too. */
export const ROLLBACK_MANIFEST_REL = '.copilot-deliver/upgrade-rollback.json';

const rawRollbackEntrySchema = z.object({
  path: z.string(),
  action: z.enum(['create', 'update']),
  reason: z.string().optional(),
  beforeContent: z.string().optional(),
  content: z.string().optional(),
  afterContent: z.string().optional(),
  afterSha256: z.string().optional(),
});

const rawManifestSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]).optional(),
  entries: z.array(z.unknown()),
});

function allowedRollbackPaths(): Set<string> {
  const allowed = new Set<string>(
    managedRegistryFiles(neutralDetection()).map((file) => file.path),
  );
  allowed.add(VSCODE_RECOMMENDED_SETTINGS_PATH);
  return allowed;
}

/** Validates one manifest entry fail-closed; only managed paths are accepted. */
function normalizeRollbackEntry(raw: unknown): RollbackEntry | null {
  const parsed = rawRollbackEntrySchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const relPath = parsed.data.path;
  if (normalizeManagedRelPath(relPath) === null || !allowedRollbackPaths().has(relPath)) {
    return null;
  }
  const action = parsed.data.action;
  const beforeContent =
    parsed.data.beforeContent ?? (action === 'update' ? parsed.data.content : undefined);
  const afterContent = parsed.data.afterContent;
  const afterSha256 = parsed.data.afterSha256;
  if (action === 'update' && beforeContent === undefined) {
    return null;
  }
  if (afterSha256 !== undefined && (afterContent === undefined || sha256Text(afterContent) !== afterSha256)) {
    return null;
  }
  if (
    action === 'create' &&
    (afterContent === undefined || afterSha256 === undefined || sha256Text(afterContent) !== afterSha256)
  ) {
    return null;
  }
  return {
    path: relPath,
    action,
    reason: parsed.data.reason ?? '',
    ...(beforeContent !== undefined ? { beforeContent } : {}),
    ...(afterContent !== undefined ? { afterContent } : {}),
    ...(afterSha256 !== undefined ? { afterSha256 } : {}),
  };
}

/** Reads the manifest the previous upgrade wrote; corrupt or forged manifests are ignored. */
export async function loadRollbackManifest(cwd: string): Promise<RollbackEntry[] | null> {
  const base = path.resolve(cwd);
  const target = await resolveSafeTarget(base, ROLLBACK_MANIFEST_REL);
  if (!target.ok || !target.exists) {
    return null;
  }
  let raw: string;
  try {
    raw = await readFile(target.absolutePath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = rawManifestSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return null;
    }
    const entries: RollbackEntry[] = [];
    for (const candidate of parsed.data.entries) {
      const normalized = normalizeRollbackEntry(candidate);
      if (normalized === null) {
        return null;
      }
      entries.push(normalized);
    }
    return entries.length > 0 ? entries : null;
  } catch {
    return null;
  }
}

/**
 * Public rollback entry point. Restores only managed files that still match the upgraded bytes;
 * files missing, modified after the upgrade, or reachable through a symlink are preserved.
 */
export async function runRollback(
  cwd: string,
  record: { entries: RollbackEntry[] },
): Promise<RollbackOutcome> {
  const base = path.resolve(cwd);
  if (!Array.isArray(record.entries) || record.entries.length === 0) {
    return { ok: true, rolledBack: false, reason: 'No rollback entries to restore', changedFiles: [] };
  }
  const normalized: RollbackEntry[] = [];
  for (const raw of record.entries) {
    const entry = normalizeRollbackEntry(raw);
    if (entry === null) {
      return { ok: false, rolledBack: false, reason: 'Refusing invalid rollback manifest entry', changedFiles: [] };
    }
    normalized.push(entry);
  }

  let changed = false;
  const changedFiles: string[] = [];
  const conflicts: string[] = [];
  for (const entry of normalized) {
    const target = await resolveSafeTarget(base, entry.path);
    if (!target.ok) {
      conflicts.push(`${entry.path} (${target.reason})`);
      continue;
    }
    if (!target.exists) {
      if (entry.action === 'create') {
        continue;
      }
      conflicts.push(`${entry.path} (missing)`);
      continue;
    }
    let currentBytes: Buffer;
    try {
      currentBytes = await readFile(target.absolutePath);
    } catch {
      conflicts.push(`${entry.path} (unreadable)`);
      continue;
    }
    const current = currentBytes.toString('utf8');
    if (entry.action === 'create') {
      if (
        entry.afterContent === undefined ||
        entry.afterSha256 === undefined ||
        sha256Text(entry.afterContent) !== entry.afterSha256
      ) {
        conflicts.push(`${entry.path} (unverified create entry)`);
        continue;
      }
      if (
        !currentBytes.equals(Buffer.from(entry.afterContent, 'utf8')) ||
        createHash('sha256').update(currentBytes).digest('hex') !== entry.afterSha256
      ) {
        conflicts.push(`${entry.path} (modified after upgrade)`);
        continue;
      }
      const removed = await removeSafeFile(base, entry.path);
      if (removed.removed) {
        changed = true;
        changedFiles.push(entry.path);
      } else if (removed.reason !== undefined) {
        conflicts.push(`${entry.path} (${removed.reason})`);
      }
      continue;
    }
    if (current === entry.beforeContent) {
      continue;
    }
    if (entry.afterContent === undefined) {
      conflicts.push(`${entry.path} (cannot verify unmodified)`);
      continue;
    }
    if (current !== entry.afterContent) {
      conflicts.push(`${entry.path} (modified after upgrade)`);
      continue;
    }
    try {
      await writeSafeFile(base, entry.path, entry.beforeContent as string);
      changed = true;
      changedFiles.push(entry.path);
    } catch (err) {
      conflicts.push(`${entry.path} (${err instanceof Error ? err.message : 'write refused'})`);
    }
  }

  if (conflicts.length === 0) {
    const manifest = await loadRollbackManifest(base);
    if (manifest !== null) {
      const covered = new Set(normalized.map((entry) => entry.path));
      if (manifest.every((entry) => covered.has(entry.path))) {
        await removeSafeFile(base, ROLLBACK_MANIFEST_REL);
      }
    }
  }
  if (conflicts.length > 0) {
    return {
      ok: false,
      rolledBack: changed,
      reason: `Preserved ${conflicts.length} file(s): ${conflicts.join('; ')}`,
      changedFiles,
    };
  }
  return {
    ok: true,
    rolledBack: changed,
    reason: changed
      ? `Rolled back ${normalized.length} file(s) to their previous state`
      : 'No files needed rollback',
    changedFiles,
  };
}

/** Rollback backups are written before any target file so an interrupted upgrade is recoverable. */
export async function writeRollbackManifest(cwd: string, entries: RollbackEntry[]): Promise<void> {
  const manifest = {
    version: 2,
    sourcesVersion: UPGRADE_SOURCES_VERSION,
    createdAt: new Date().toISOString(),
    entries,
  };
  await writeSafeFile(cwd, ROLLBACK_MANIFEST_REL, `${JSON.stringify(manifest, null, 2)}\n`);
}

export function mergeRollbackEntries(
  previous: RollbackEntry[] | null,
  planned: RollbackEntry[],
): RollbackEntry[] {
  const merged = new Map<string, RollbackEntry>();
  for (const entry of previous ?? []) {
    merged.set(entry.path, entry);
  }
  for (const entry of planned) {
    const existing = merged.get(entry.path);
    if (existing === undefined) {
      merged.set(entry.path, entry);
      continue;
    }
    merged.set(entry.path, {
      path: entry.path,
      action: existing.action,
      reason: entry.reason,
      ...(existing.beforeContent !== undefined ? { beforeContent: existing.beforeContent } : {}),
      ...(entry.afterContent !== undefined ? { afterContent: entry.afterContent } : {}),
      ...(entry.afterSha256 !== undefined ? { afterSha256: entry.afterSha256 } : {}),
    });
  }
  return [...merged.values()];
}
