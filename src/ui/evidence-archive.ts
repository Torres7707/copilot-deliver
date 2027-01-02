import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import type { DeliverConfig } from '../core/config.js';
import { parseAxeAttachmentBody } from '../evidence/playwright-reporter-provenance.js';
import { getUnitCoverageAdapter, getUnitTestReportAdapter } from '../evidence/unit-adapters.js';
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
  config?: DeliverConfig;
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

async function assertSafeDirectory(
  realRoot: string,
  targetDir: string,
  label: string,
  options: { allowMissing: boolean },
): Promise<void> {
  const resolved = path.resolve(targetDir);

  // Allow the root itself to be validated
  if (path.normalize(resolved) === path.normalize(realRoot)) {
    const info = await safeLstat(resolved);
    if (info === null || !info.isDirectory()) {
      fail(`${label} root is not a valid directory: ${resolved}`);
    }
    if (info.isSymbolicLink()) {
      fail(`${label} root is a symlink: ${resolved}`);
    }
    return;
  }

  // For non-root paths, validate containment
  if (!isContainedWithinRoot(realRoot, resolved)) {
    fail(`${label} escapes the repository root: ${resolved}`);
  }

  const parts = path.relative(realRoot, resolved).split(path.sep).filter((part) => part.length > 0);
  let current = realRoot;
  for (const part of parts) {
    current = path.join(current, part);
    const info = await safeLstat(current);
    if (info === null) {
      if (!options.allowMissing) {
        fail(`${label} does not exist: ${current}`);
      }
      continue;
    }
    if (info.isSymbolicLink()) {
      fail(`${label} traverses a symlink: ${current}`);
    }
    if (!info.isDirectory()) {
      fail(`${label} is not a directory: ${current}`);
    }
  }
}

async function ensureSafeDirectory(realRoot: string, targetDir: string, label: string): Promise<void> {
  const resolved = await containedPath(realRoot, path.resolve(targetDir), label);
  const parts = path.relative(realRoot, resolved).split(path.sep).filter((part) => part.length > 0);
  let current = realRoot;
  for (const part of parts) {
    current = path.join(current, part);
    const info = await safeLstat(current);
    if (info === null) {
      await mkdir(current, { mode: 0o755 });
      continue;
    }
    if (info.isSymbolicLink()) {
      fail(`${label} traverses a symlink: ${current}`);
    }
    if (!info.isDirectory()) {
      fail(`${label} is not a directory: ${current}`);
    }
  }
}

function isRoundDir(realRoot: string, roundDir: string): boolean {
  const resolved = path.resolve(roundDir);
  if (!isContainedWithinRoot(realRoot, resolved)) return false;
  if (path.basename(resolved).startsWith('round') === false) return false;
  const relative = path.relative(realRoot, resolved).split(path.sep);
  return relative.includes('ui-v1');
}

export function assertRoundDirPath(realRoot: string, roundDir: string): string {
  const resolved = path.resolve(roundDir);
  if (!isContainedWithinRoot(realRoot, resolved) || !isRoundDir(realRoot, resolved)) {
    fail(`roundDir is not a managed round directory: ${resolved}`);
  }
  return resolved;
}

function validateImageBytes(bytes: Buffer, ext: string): void {
  const png =
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const gif =
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      bytes.subarray(0, 6).toString('ascii') === 'GIF89a');
  const webp =
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  const lower = ext.toLowerCase();
  if ((lower === '.png' && png) || ((lower === '.jpg' || lower === '.jpeg') && jpeg) || (lower === '.gif' && gif) || (lower === '.webp' && webp)) {
    return;
  }
  // Fall back to any recognized image signature when the extension is not conclusive.
  if (png || jpeg || gif || webp) return;
  fail('Screenshot attachment does not have a valid image signature');
}

function validateAxeBytes(bytes: Buffer): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('Axe attachment is not valid JSON');
  }
  const parsedBody =
    typeof parsed === 'object' && parsed !== null
      ? parseAxeAttachmentBody(parsed as Record<string, unknown>)
      : undefined;
  if (parsedBody === undefined || parsedBody.violationCount === undefined) {
    fail('Axe attachment has an invalid format');
  }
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
    path.resolve(realRoot, input.config?.evidence.outputDir ?? input.outputDir ?? path.join('.copilot-deliver', 'evidence')),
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
  // Validate archiveDir parent components BEFORE lstat/mkdir to reject symlinks in path
  await assertSafeDirectory(realRoot, path.dirname(archiveDir), 'archive parent directory', { allowMissing: true });
  if ((await safeLstat(archiveDir)) !== null) {
    fail(`Archive directory already exists: ${archiveDir}`);
  }

  const candidates: Array<{ source: string; name: string }> = [];
  const seenSources = new Set<string>();
  const addCandidate = (source: string, name: string): void => {
    const resolvedSource = path.resolve(source);
    if (seenSources.has(resolvedSource)) return;
    seenSources.add(resolvedSource);
    candidates.push({ source: resolvedSource, name });
  };
  for (const name of OLD_EVIDENCE_FILES) {
    addCandidate(path.join(outputDir, name), name);
  }
  if (input.config?.evidence.unit.reportPath) {
    addCandidate(path.resolve(realRoot, input.config.evidence.unit.reportPath), 'unit-report-configured');
  }
  if (input.config?.evidence.unit.coverageReportPath && input.config.evidence.unit.coverageFormat !== 'none') {
    addCandidate(path.resolve(realRoot, input.config.evidence.unit.coverageReportPath), 'coverage-report-configured');
  }
  if (input.config?.evidence.playwrightReportPath) {
    addCandidate(path.resolve(realRoot, input.config.evidence.playwrightReportPath), 'playwright-report-configured');
  }
  if (input.config?.evidence.axeReportPath) {
    addCandidate(path.resolve(realRoot, input.config.evidence.axeReportPath), 'axe-report-configured');
  }
  addCandidate(path.join(realRoot, 'test-results'), 'test-results');
  addCandidate(roundDir, 'round');

  // Phase 1: validate every candidate with zero filesystem mutations.
  const prepared: Array<{ from: string; to: string; kind: 'file' | 'directory' }> = [];
  for (const candidate of candidates) {
    const candidatePath = path.resolve(candidate.source);
    if (candidatePath === path.resolve(realRoot)) {
      fail(`Refusing to archive the repository root: ${candidatePath}`);
    }
    if (!isContainedWithinRoot(realRoot, candidatePath)) {
      fail(`Candidate archive path escapes the repository root: ${candidatePath}`);
    }
    // Validate all path components BEFORE lstat to catch symlinks in parent directories
    await assertSafeDirectory(realRoot, path.dirname(candidatePath), 'candidate parent directory', { allowMissing: true });

    const info = await safeLstat(candidatePath);
    if (info === null) {
      continue;
    }
    if (info.isSymbolicLink()) {
      fail(`Refusing to archive a symlink artifact: ${candidatePath}`);
    }
    if (!info.isFile() && !info.isDirectory()) {
      fail(`Unsupported old artifact type at ${candidatePath}`);
    }
    const to = path.join(archiveDir, candidate.name);
    if ((await safeLstat(to)) !== null) {
      fail(`Archive destination already exists: ${to}`);
    }
    prepared.push({ from: candidatePath, to, kind: info.isDirectory() ? 'directory' : 'file' });
  }

  // Phase 2: every candidate and archiveDir passed validation; perform mutations.
  const archived: ArchivedOldArtifact[] = [];
  await mkdir(archiveDir, { recursive: true });
  for (const item of prepared) {
    await rename(item.from, item.to);
    const entry: ArchivedOldArtifact = {
      from: item.from,
      to: item.to,
      kind: item.kind,
    };
    if (item.kind === 'file') {
      entry.sha256 = createHash('sha256').update(await readFile(item.to)).digest('hex');
    }
    archived.push(entry);
  }

  await ensureSafeDirectory(realRoot, roundDir, 'round directory');
  const attachmentsDir = path.join(roundDir, 'attachments');
  await ensureSafeDirectory(realRoot, attachmentsDir, 'attachments directory');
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
  requireImageExtension?: boolean;
  kind?: 'image' | 'axe' | 'unit' | 'coverage';
  reportFormat?: string;
  coverageFormat?: string;
}): Promise<ArchivedArtifact> {
  const realRoot = await realpath(input.realRoot).catch(() => path.resolve(input.realRoot));
  const roundDir = assertRoundDirPath(realRoot, input.roundDir);
  await assertSafeDirectory(realRoot, roundDir, 'round directory', { allowMissing: false });
  const attachmentsDir = path.join(roundDir, 'attachments');
  await ensureSafeDirectory(realRoot, attachmentsDir, 'attachments directory');

  const resolved = await containedPath(realRoot, path.resolve(input.sourcePath), 'attachment');
  const info = await safeLstat(resolved);
  if (info === null || !info.isFile() || info.isSymbolicLink()) {
    fail(`Attachment is not a regular file: ${resolved}`);
  }
  if (info.nlink !== 1) {
    fail(`Attachment is a hard link and is not accepted: ${resolved}`);
  }
  const realTarget = await realpath(resolved);
  if (!isContainedWithinRoot(realRoot, realTarget)) {
    fail(`Attachment escapes the repository root: ${resolved}`);
  }
  const relSource = path.relative(realRoot, realTarget).split(path.sep);
  if (relSource.includes('.copilot-deliver') || relSource[0] === 'playwright-report') {
    fail(`Attachment source is not an evidence artifact path: ${resolved}`);
  }
  const bytes = await readFile(realTarget);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const safeName = path.basename(input.fileName).replace(/[^A-Za-z0-9._-]/g, '_');
  if (safeName.length === 0 || safeName === '.' || safeName === '..') {
    fail(`Invalid archived attachment name: ${input.fileName}`);
  }
  const kind = input.kind;
  const requireImage =
    input.requireImageExtension === true ||
    kind === 'image' ||
    /\.(?:png|jpe?g|gif|webp)$/i.test(safeName);
  if (requireImage) {
    validateImageBytes(bytes, path.extname(safeName));
  }
  if (kind === 'axe') validateAxeBytes(bytes);
  if (kind === 'unit') {
    if (input.reportFormat === undefined) fail('Unit report format is required');
    try {
      const parsed = getUnitTestReportAdapter(input.reportFormat as never).parseTests(bytes.toString('utf8'), safeName);
      if (parsed.length === 0) fail('Unit report contains no test results');
    } catch {
      fail('Unit report does not match the configured format');
    }
  }
  if (kind === 'coverage') {
    if (input.coverageFormat === undefined) fail('Coverage format is required');
    try {
      const parsed = getUnitCoverageAdapter(input.coverageFormat as never).parseCoverage(bytes.toString('utf8'), safeName);
      if (!parsed || Object.keys(parsed.byFile).length === 0 || (parsed.total.lines.total === 0 && parsed.total.branches.total === 0)) {
        fail('Coverage report contains no usable data');
      }
    } catch {
      fail('Coverage report does not match the configured format');
    }
  }

  const relPath = path.posix.join('attachments', sha256.slice(0, 16) + '-' + safeName);
  const dest = path.join(roundDir, relPath);
  const destDir = path.dirname(dest);
  await assertSafeDirectory(realRoot, destDir, 'attachments directory', { allowMissing: true });
  await ensureSafeDirectory(realRoot, destDir, 'attachments directory');
  const prior = await safeLstat(dest);
  if (prior !== null) {
    if (prior.isSymbolicLink() || !prior.isFile() || prior.nlink !== 1) {
      fail(`Archived attachment destination is not a regular single-link file: ${dest}`);
    }
    const existing = await readFile(dest);
    if (computeSha256Bytes(existing) !== sha256) {
      fail(`Archived attachment destination is stale: ${dest}`);
    }
    return { relPath, sha256, bytes };
  }
  await writeFile(dest, bytes, { flag: 'wx' });
  return { relPath, sha256, bytes };
}

function computeSha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
