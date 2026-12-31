import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import type { GitClient } from '../core/git.js';

export interface WorktreeSnapshot {
  status: string[];
  ignored: string[];
  hashes: Map<string, string>;
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function extractPorcelainPath(entry: string): string | null {
  if (entry.length < 4) {
    return null;
  }
  const raw = entry.slice(3).trim();
  const arrowIndex = raw.indexOf(' -> ');
  const candidate = arrowIndex >= 0 ? raw.slice(arrowIndex + 4) : raw;
  const unquoted =
    candidate.startsWith('"') && candidate.endsWith('"')
      ? candidate.slice(1, -1)
      : candidate;
  return unquoted.length > 0 ? unquoted : null;
}

async function hashPathRecursive(
  baseDir: string,
  relPath: string,
  hashes: Map<string, string>,
): Promise<void> {
  const fullPath = path.join(baseDir, relPath);
  let stats;
  try {
    stats = await lstat(fullPath);
  } catch (err) {
    if (isEnoent(err)) {
      hashes.set(relPath, '__missing__');
      return;
    }
    throw err;
  }

  if (stats.isDirectory()) {
    const entries = await readdir(fullPath);
    entries.sort((a, b) => a.localeCompare(b));
    if (entries.length === 0) {
      hashes.set(relPath, '__empty_dir__');
      return;
    }
    for (const entry of entries) {
      const childRel = path.posix.join(relPath.replaceAll('\\', '/'), entry);
      await hashPathRecursive(baseDir, childRel, hashes);
    }
    return;
  }

  if (stats.isSymbolicLink()) {
    const target = await readlink(fullPath);
    hashes.set(relPath, `symlink:${target}`);
    return;
  }

  if (stats.isFile()) {
    const content = await readFile(fullPath);
    hashes.set(relPath, createHash('sha256').update(content).digest('hex'));
  }
}

function isHandshakeIpcPath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.?\//, '');
  return (
    normalized === '.copilot-deliver/stages' ||
    normalized.startsWith('.copilot-deliver/stages/') ||
    normalized === '.copilot-deliver/signals' ||
    normalized.startsWith('.copilot-deliver/signals/') ||
    normalized === '.copilot-deliver/state' ||
    normalized.startsWith('.copilot-deliver/state/') ||
    normalized === '.copilot-deliver/logs' ||
    normalized.startsWith('.copilot-deliver/logs/') ||
    normalized === '.copilot-deliver/hooks' ||
    normalized.startsWith('.copilot-deliver/hooks/')
  );
}

export async function snapshotWorktreeState(
  git: GitClient,
  worktreePath: string,
): Promise<WorktreeSnapshot> {
  const rawStatus = await git.getStatusPorcelain(worktreePath);
  const status: string[] = [];
  const hashes = new Map<string, string>();
  for (const entry of rawStatus) {
    const relPath = extractPorcelainPath(entry);
    if (!relPath || isHandshakeIpcPath(relPath)) {
      continue;
    }
    status.push(entry);
    await hashPathRecursive(worktreePath, relPath, hashes);
  }

  const rawIgnored = await git.listIgnoredFiles(worktreePath);
  const ignored = rawIgnored
    .map((entry) => entry.replaceAll('\\', '/'))
    .filter((entry) => entry.length > 0 && !isHandshakeIpcPath(entry))
    .sort((a, b) => a.localeCompare(b));
  for (const relPath of ignored) {
    if (!hashes.has(relPath)) {
      await hashPathRecursive(worktreePath, relPath, hashes);
    }
  }

  return { status, ignored, hashes };
}

export function snapshotsMatch(before: WorktreeSnapshot, after: WorktreeSnapshot): boolean {
  if (JSON.stringify(before.status) !== JSON.stringify(after.status)) {
    return false;
  }
  if (JSON.stringify(before.ignored) !== JSON.stringify(after.ignored)) {
    return false;
  }
  if (before.hashes.size !== after.hashes.size) {
    return false;
  }
  for (const [relPath, hash] of before.hashes.entries()) {
    if (after.hashes.get(relPath) !== hash) {
      return false;
    }
  }
  return true;
}
