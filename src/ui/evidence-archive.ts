import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import { isContainedWithinRoot } from '../evidence/helpers.js';

/** Pre-execution isolation of stale evidence artifacts (T08). */
export interface EvidenceArchivePaths {
  outputDir: string;
  roundDir: string;
  rawReportPath: string;
  attachmentsDir: string;
  archiveDir: string;
}

export interface ArchivedOldArtifact {
  from: string;
  to: string;
  kind: 'file' | 'directory';
  sha256?: string;
}

export interface EvidenceIsolationResult {
  paths: EvidenceArchivePaths;
  archived: ArchivedOldArtifact[];
  createdAt: string;
}

export interface IsolateEvidenceInputs {
  cwd: string;
  outputDir?: string;
  scope?: string;
  runId: string;
  round: number;
  now?: Date;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SCOPE_PATTERN = /^(?:default|s-[0-9a-f]{16})$/;
const OLD_EVIDENCE_FILES = [
  'playwright-raw.json',
  'evidence.json',
  'pr-evidence-table.md',
  'unit-results.json',
  'coverage-summary.json',
] as const;

function fail(message: string): never {
  throw new ConfigError(message);
}

function assertSafeIdentifier(value: string, label: string, pattern: RegExp): void {
  if (!pattern.test(value)) {
    fail(`${label} "${value}" is not a safe bounded identifier`);
  }
}

async function realRootOf(cwd: string): Promise<string> {
  return realpath(path.resolve(cwd)).catch(() => path.resolve(cwd));
}

async function containedPath(realRoot: string, candidate: string, label: string): Promise<string> {
  if (!isContainedWithinRoot(realRoot, candidate)) {
    fail(`${label} escapes the repository root: ${candidate}`);
  }
  return candidate;
}

async function safeLstat(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') return null;
    throw err;
  }
}

export function deriveRoundDir(input: {
  cwd: string;
  outputDir?: string;
  scope?: string;
  runId: string;
  round: number;
  realRoot?: string;
}): string {
  assertSafeIdentifier(input.runId, 'runId', RUN_ID_PATTERN);
  if (!Number.isInteger(input.round) || input.round < 0) {
    fail('round must be a non-negative integer');
  }
  const scope = input.scope ?? 'default';
  assertSafeIdentifier(scope, 'scope', SCOPE_PATTERN);
  const outputDir = path.resolve(input.cwd, input.outputDir ?? path.join('.copilot-deliver', 'evidence'));
  return path.join(outputDir, 'ui-v1', scope, input.runId, `round-${input.round}`);
}

/**
 * Archives stale fixed-path reports, unit artifacts, default Playwright `test-results`, and any
 * pre-existing round directory before a new evidence execution. Old artifacts are moved (never
 * deleted) under `<outputDir>/archive/` and a fresh round directory is created.
 */
export async function isolateEvidenceArtifacts(
  input: IsolateEvidenceInputs,
): Promise<EvidenceIsolationResult> {
  const cwd = path.resolve(input.cwd);
  const realRoot = await realRootOf(cwd);
  const outputDir = await containedPath(
    realRoot,
    path.resolve(realRoot, input.outputDir ?? path.join('.copilot-deliver', 'evidence')),
    'evidence outputDir',
  );
  const roundDir = await containedPath(
    realRoot,
    deriveRoundDir({ ...input, cwd: realRoot, outputDir, realRoot }),
    'round directory',
  );
  const createdAt = (input.now ?? new Date()).toISOString();
  const stamp = createdAt.replace(/[:.]/g, '-');
  const archiveDir = await containedPath(
    realRoot,
    path.join(outputDir, 'archive', `${input.runId}-round-${input.round}-${stamp}-${randomUUID().slice(0, 8)}`),
    'archive directory',
  );
  if ((await safeLstat(archiveDir)) !== null) {
    fail(`Archive directory already exists: ${archiveDir}`);
  }

  const candidates: Array<{ source: string; name: string }> = OLD_EVIDENCE_FILES.map((name) => ({
    source: path.join(outputDir, name),
    name,
  }));
  candidates.push({ source: path.join(realRoot, 'test-results'), name: 'test-results' });
  candidates.push({ source: roundDir, name: 'round' });

  const archived: ArchivedOldArtifact[] = [];
  await mkdir(archiveDir, { recursive: true });
  for (const candidate of candidates) {
    const info = await safeLstat(candidate.source);
    if (info === null) {
      continue;
    }
    if (info.isSymbolicLink()) {
      fail(`Refusing to archive a symlink artifact: ${candidate.source}`);
    }
    if (!info.isFile() && !info.isDirectory()) {
      fail(`Unsupported old artifact type at ${candidate.source}`);
    }
    const to = path.join(archiveDir, candidate.name);
    if ((await safeLstat(to)) !== null) {
      fail(`Archive destination already exists: ${to}`);
    }
    await rename(candidate.source, to);
    const entry: ArchivedOldArtifact = {
      from: candidate.source,
      to,
      kind: info.isDirectory() ? 'directory' : 'file',
    };
    if (info.isFile()) {
      entry.sha256 = createHash('sha256').update(await readFile(to)).digest('hex');
    }
    archived.push(entry);
  }

  const attachmentsDir = path.join(roundDir, 'attachments');
  await mkdir(attachmentsDir, { recursive: true });
  return {
    paths: {
      outputDir,
      roundDir,
      rawReportPath: path.join(roundDir, 'playwright-raw.json'),
      attachmentsDir,
      archiveDir,
    },
    archived,
    createdAt,
  };
}

/** Rejects a report that lives under an archived stale-artifacts directory. */
export function assertFreshReportPath(reportPath: string, outputDir: string, realRoot: string): void {
  const resolved = path.resolve(reportPath);
  const normalizedOutput = path.resolve(outputDir);
  const rel = path.relative(normalizedOutput, resolved);
  if (
    !rel.startsWith('..') &&
    !path.isAbsolute(rel) &&
    rel.split(path.sep)[0] === 'archive'
  ) {
    fail(`Refusing archived stale evidence report: ${resolved}`);
  }
  if (!isContainedWithinRoot(realRoot, resolved)) {
    fail(`Evidence report escapes the repository root: ${resolved}`);
  }
}

export interface ArchivedArtifact {
  relPath: string;
  sha256: string;
  bytes: Buffer;
}

/** Copies one current-round artifact into `<roundDir>/attachments` and records its real SHA-256. */
export async function copyArchivedArtifact(input: {
  sourcePath: string;
  roundDir: string;
  realRoot: string;
  fileName: string;
}): Promise<ArchivedArtifact> {
  const resolved = await containedPath(input.realRoot, path.resolve(input.sourcePath), 'attachment');
  const info = await safeLstat(resolved);
  if (info === null || !info.isFile() || info.isSymbolicLink()) {
    fail(`Attachment is not a regular file: ${resolved}`);
  }
  const realTarget = await realpath(resolved);
  if (!isContainedWithinRoot(input.realRoot, realTarget)) {
    fail(`Attachment escapes the repository root: ${resolved}`);
  }
  const safeName = path.basename(input.fileName).replace(/[^A-Za-z0-9._-]/g, '_');
  if (safeName.length === 0 || safeName === '.' || safeName === '..') {
    fail(`Invalid archived attachment name: ${input.fileName}`);
  }
  const bytes = await readFile(realTarget);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const relPath = path.posix.join('attachments', sha256.slice(0, 16) + '-' + safeName);
  const dest = path.join(input.roundDir, relPath);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, bytes);
  return { relPath, sha256, bytes };
}
