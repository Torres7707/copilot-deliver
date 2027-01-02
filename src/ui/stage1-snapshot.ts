import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { NodeCommandRunner } from '../core/exec.js';
import { assertSafeUiToken } from './scope-ids.js';
import { uiStateRoot } from './scope-paths.js';

const execFileAsync = promisify(execFile);

export const MISSING_HASH = '__missing__';

export interface SnapshotState {
  headSha: string;
  statusHash: string;
  indexHash: string;
  tracked: Array<{ path: string; hash: string }>;
}

/** One production file at the Stage 1 baseline, plus where its bytes can be recovered. */
export interface ProductionFile {
  path: string;
  hash: string;
  /** `head` = identical to the baseline commit, `snapshot` = captured bytes. */
  origin: 'head' | 'snapshot';
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function isTestPath(rel: string): boolean {
  const normalized = rel.replaceAll('\\', '/');
  return (
    /(?:^|\/)(?:tests?|__tests__|e2e)\//i.test(normalized) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized)
  );
}

export async function runGit(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; exitCode: number }> {
  try {
    const result = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    return { stdout: result.stdout, exitCode: 0 };
  } catch (err) {
    const error = err as NodeJS.ErrnoException & { code?: number | string; stdout?: string };
    return {
      stdout: error.stdout ?? '',
      exitCode: typeof error.code === 'number' ? error.code : 1,
    };
  }
}

/** Test files that differ from the baseline commit, with their current content hash. */
export async function changedTestFiles(
  repoRoot: string,
): Promise<Array<{ path: string; hash: string }>> {
  const files = await collectRepoFiles(repoRoot);
  return files
    .filter((file) => file.changed && isTestPath(file.path))
    .map((file) => ({ path: file.path, hash: file.hash }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Current content hash of the given repo-relative paths. */
export async function readFileHashes(
  repoRoot: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const rel of [...new Set(paths)]) {
    try {
      hashes.set(rel, sha256(await readFile(path.join(repoRoot, rel))));
    } catch {
      hashes.set(rel, MISSING_HASH);
    }
  }
  return hashes;
}

export async function resolveHeadSha(repoRoot: string): Promise<string> {
  return (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
}

export async function captureSnapshot(repoRoot: string): Promise<SnapshotState> {
  const head = await resolveHeadSha(repoRoot);
  const status = await runGit(repoRoot, [
    '-c',
    'core.quotepath=false',
    'status',
    '--porcelain',
    '-uall',
  ]);
  const tracked = parsePorcelainPaths(status.stdout)
    .filter((entry) => entry.length > 0 && !entry.startsWith('.copilot-deliver/'))
    .sort();
  const index = (await runGit(repoRoot, ['ls-files', '-s'])).stdout;
  return {
    headSha: head,
    statusHash: sha256(status.stdout),
    indexHash: sha256(index),
    tracked: tracked.map((entry) => ({ path: entry, hash: '' })),
  };
}

export function parsePorcelainPaths(porcelain: string): string[] {
  const paths: string[] = [];
  for (const line of porcelain.split('\n')) {
    if (line.trim().length === 0) continue;
    const entry = line.length > 3 ? line.slice(3) : '';
    if (entry.length === 0) continue;
    const arrow = entry.indexOf(' -> ');
    paths.push(arrow >= 0 ? entry.slice(arrow + 4) : entry);
  }
  return paths;
}

export function productionDigest(files: readonly ProductionFile[]): string {
  return sha256(
    JSON.stringify(
      files
        .map((entry) => [entry.path, entry.hash])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ),
  );
}

/** Managed directory holding the Stage 1 baseline production bytes for the run. */
export function stage1BaselineDir(
  repoRoot: string,
  stateDir: string,
  runId: string,
): string {
  return path.join(
    uiStateRoot(repoRoot, stateDir),
    'stage1',
    assertSafeUiToken(runId, 'runId'),
    'production',
  );
}

interface RepoFile {
  path: string;
  hash: string;
  blob: string | undefined;
  changed: boolean;
}

function gitBlobHash(bytes: Buffer, format: 'sha1' | 'sha256'): string {
  return createHash(format)
    .update(Buffer.from(`blob ${bytes.length}\0`))
    .update(bytes)
    .digest('hex');
}

async function listHeadBlobs(repoRoot: string): Promise<Map<string, string>> {
  const raw = (await runGit(repoRoot, ['ls-tree', '-r', '-z', 'HEAD'])).stdout;
  const map = new Map<string, string>();
  for (const entry of raw.split('\0')) {
    if (entry.trim().length === 0) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(/\s+/);
    const blob = meta[2];
    const filePath = entry.slice(tab + 1);
    if (blob !== undefined && filePath.length > 0) {
      map.set(filePath, blob);
    }
  }
  return map;
}

async function listRepoPaths(repoRoot: string, args: string[]): Promise<string[]> {
  const raw = (await runGit(repoRoot, args)).stdout;
  return raw
    .split('\0')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !entry.startsWith('.copilot-deliver/'));
}

/**
 * Collects every tracked and untracked file with a content hash. Change detection compares the
 * file bytes with the baseline commit instead of trusting the git stat cache, which can hide a
 * file that was rewritten within the same filesystem timestamp tick.
 */
async function collectRepoFiles(repoRoot: string): Promise<RepoFile[]> {
  const headBlobs = await listHeadBlobs(repoRoot);
  const format = headBlobs.size > 0 && [...headBlobs.values()][0]?.length === 64 ? 'sha256' : 'sha1';
  const paths = await listRepoPaths(repoRoot, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ]);
  const files: RepoFile[] = [];
  for (const rel of [...new Set(paths)].sort()) {
    let bytes: Buffer | undefined;
    try {
      bytes = await readFile(path.join(repoRoot, rel));
    } catch {
      bytes = undefined;
    }
    const blob = bytes !== undefined ? gitBlobHash(bytes, format) : undefined;
    const headBlob = headBlobs.get(rel);
    files.push({
      path: rel,
      hash: bytes !== undefined ? sha256(bytes) : MISSING_HASH,
      blob,
      changed: headBlob === undefined ? blob !== undefined : blob !== headBlob,
    });
  }
  return files;
}

export async function captureProductionTree(repoRoot: string): Promise<ProductionFile[]> {
  const files = await collectRepoFiles(repoRoot);
  return files
    .filter((file) => !isTestPath(file.path))
    .map((file) => ({
      path: file.path,
      hash: file.hash,
      origin: file.changed ? ('snapshot' as const) : ('head' as const),
    }));
}

/**
 * Captures the full production tree at the Stage 1 baseline. Files identical to the baseline
 * commit are recovered from git; every other production file is copied into `snapshotDir` so a
 * later red replay can restore the original production bytes exactly.
 */
export async function captureBaselineProduction(
  repoRoot: string,
  snapshotDir: string,
): Promise<ProductionFile[]> {
  const files = await collectRepoFiles(repoRoot);
  const result: ProductionFile[] = [];
  await rm(snapshotDir, { recursive: true, force: true });
  await mkdir(snapshotDir, { recursive: true });
  for (const file of files) {
    if (isTestPath(file.path)) continue;
    if (!file.changed) {
      result.push({ path: file.path, hash: file.hash, origin: 'head' });
      continue;
    }
    if (file.hash === MISSING_HASH) {
      result.push({ path: file.path, hash: MISSING_HASH, origin: 'head' });
      continue;
    }
    const target = path.join(snapshotDir, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(repoRoot, file.path), target);
    result.push({ path: file.path, hash: file.hash, origin: 'snapshot' });
  }
  return result;
}

/**
 * Materializes an isolated copy of the repository holding the original production snapshot plus
 * the current test files, so a modified test can be replayed against the pre-implementation
 * production without touching the working tree.
 */
export async function materializeBaselineTree(input: {
  repoRoot: string;
  replayDir: string;
  productionFiles: readonly ProductionFile[];
  snapshotDir: string;
  testFiles: readonly string[];
}): Promise<void> {
  const runner = new NodeCommandRunner();
  await mkdir(input.replayDir, { recursive: true });
  const archive = await runner.runShell(
    `git -C ${JSON.stringify(input.repoRoot)} archive --format=tar HEAD | tar -x -C ${JSON.stringify(input.replayDir)}`,
  );
  if (archive.exitCode !== 0) {
    throw new Error(`Failed to materialize the baseline tree: ${archive.stderr.trim()}`);
  }
  for (const file of input.productionFiles) {
    const target = path.join(input.replayDir, file.path);
    if (file.hash === MISSING_HASH) {
      await rm(target, { force: true });
      continue;
    }
    if (file.origin !== 'snapshot') continue;
    const source = path.join(input.snapshotDir, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
  }
  for (const rel of input.testFiles) {
    const source = path.join(input.repoRoot, rel);
    const target = path.join(input.replayDir, rel);
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target);
    } catch {
      continue;
    }
  }
  const modules = path.join(input.repoRoot, 'node_modules');
  const replayModules = path.join(input.replayDir, 'node_modules');
  try {
    await symlink(modules, replayModules, 'dir');
  } catch {
    // A missing or already linked node_modules is not fatal for the replay.
  }
}
