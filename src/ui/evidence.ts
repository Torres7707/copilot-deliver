import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import { createDefaultConfig, DEFAULT_CONFIG_FILENAME, parseConfigJson } from '../core/config.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { parseSpecMarkdown } from '../core/spec-parser.js';
import { NodeCommandRunner } from '../core/exec.js';
import { computeSha256, isContainedWithinRoot } from '../evidence/helpers.js';
import {
  addStrictReason,
  computeStrictSummary,
  STRICT_EVIDENCE_SCHEMA_VERSION,
  StrictEvidenceManifestSchema,
  type StrictEvidenceCheckResult,
  type StrictEvidenceManifest,
  type StrictEvidenceReasonCode,
} from './evidence-manifest.js';
import { parsePlaywrightReportDocument } from '../evidence/playwright-parser.js';
import { assertFreshReportPath, deriveRoundDir } from './evidence-archive.js';
import { bindEvidenceReport, type EvidenceTestBindingMetadata } from './bindings.js';
import { evaluateStrictEntries } from './evidence-evaluate.js';

export interface StrictEvidenceExpectation {
  cwd?: string;
  specPath: string;
  specSha256: string;
  runId: string;
  round: number;
  /** Actual delivery commit H: strict archiving refuses a mismatched HEAD. */
  commitSha: string;
  baseSha?: string;
  treeSha?: string;
  configSha256?: string;
  /** Required by the strict path: the report startedAt must be >= roundStartedAt. */
  roundStartedAt: string;
  viewports?: readonly string[];
  requireAxe?: boolean;
  bindings?: readonly EvidenceTestBindingMetadata[];
  outputDir?: string;
  scope?: string;
  roundDir?: string;
  unitReportPath?: string;
  coverageReportPath?: string;
  axeReportPath?: string;
  git?: GitClient;
}

export interface StrictEvidenceBuildResult {
  ok: boolean;
  degraded: boolean;
  reasonCodes: StrictEvidenceReasonCode[];
  manifestPath: string;
  manifest: StrictEvidenceManifest;
  rawReportSha256: string;
  roundDir: string;
}

export interface VerifyStrictEvidenceInput {
  cwd?: string;
  manifestPath: string;
  expectedCommitSha?: string;
  expectedRunId?: string;
  expectedRound?: number;
  expectedSpecSha256?: string;
  git?: GitClient;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function readCommittedBytes(
  git: GitClient,
  cwd: string,
  commitSha: string,
  relPath: string,
): Promise<string | null> {
  return git.getFileAtRef(cwd, commitSha, relPath);
}

async function readHeadTreeSha(cwd: string): Promise<string | undefined> {
  const result = await new NodeCommandRunner().run('git', ['rev-parse', 'HEAD^{tree}'], { cwd });
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
}

/**
 * Seals a strict v2 evidence round after isolated execution. Reuses T04 `bindEvidenceReport`,
 * requires the actual Git HEAD to equal `H`, and stores the raw report SHA-256 outside the raw
 * report (in the strict manifest) to prevent self-reference and stale-report reuse.
 */
export async function archiveStrictEvidenceRound(
  input: StrictEvidenceExpectation & { reportPath: string },
): Promise<StrictEvidenceBuildResult> {
  const cwd = path.resolve(input.cwd ?? process.cwd());
  const realRoot = await realpath(cwd).catch(() => cwd);
  const git = input.git ?? new ExecGitClient();
  const headSha = await git.getHeadSha(cwd);
  if (headSha !== input.commitSha) {
    throw new ConfigError(
      `Strict evidence requires actual HEAD ${input.commitSha}; found ${headSha}`,
    );
  }
  if (input.treeSha !== undefined) {
    const treeSha = await readHeadTreeSha(cwd);
    if (treeSha !== undefined && treeSha !== input.treeSha) {
      throw new ConfigError(`Strict evidence tree SHA mismatch: expected ${input.treeSha}, found ${treeSha}`);
    }
  }

  const committedSpec = await readCommittedBytes(git, cwd, headSha, input.specPath);
  if (committedSpec === null) {
    throw new ConfigError(`Specification ${input.specPath} is not committed at H ${headSha}`);
  }
  const specSha256 = computeSha256(Buffer.from(committedSpec, 'utf8'));
  if (specSha256 !== input.specSha256) {
    throw new ConfigError(
      `Specification SHA mismatch at H: expected ${input.specSha256}, found ${specSha256}`,
    );
  }
  const spec = parseSpecMarkdown(committedSpec, path.join(realRoot, input.specPath));

  const committedConfig = await readCommittedBytes(git, cwd, headSha, DEFAULT_CONFIG_FILENAME);
  const configSha256 =
    committedConfig === null ? undefined : computeSha256(Buffer.from(committedConfig, 'utf8'));
  if (input.configSha256 !== undefined && input.configSha256 !== configSha256) {
    throw new ConfigError(`Config SHA mismatch at H: expected ${input.configSha256}, found ${configSha256 ?? 'none'}`);
  }
  const config =
    committedConfig === null
      ? createDefaultConfig()
      : parseConfigJson(committedConfig, DEFAULT_CONFIG_FILENAME);

  const outputDir = path.resolve(cwd, input.outputDir ?? config.evidence.outputDir);
  const roundDir = path.resolve(
    input.roundDir ?? deriveRoundDir({ cwd: realRoot, outputDir, scope: input.scope, runId: input.runId, round: input.round, realRoot }),
  );
  if (!isContainedWithinRoot(realRoot, roundDir)) {
    throw new ConfigError(`Round directory escapes repository root: ${roundDir}`);
  }
  await mkdir(roundDir, { recursive: true });

  const reportPath = path.resolve(cwd, input.reportPath);
  assertFreshReportPath(reportPath, outputDir, realRoot);
  const rawBytes = await readFile(reportPath);
  const rawReportSha256 = computeSha256(rawBytes);
  const roundReportPath = path.join(roundDir, 'playwright-raw.json');
  const existingReport = await readFile(roundReportPath).catch(() => null);
  if (existingReport === null) {
    await writeFile(roundReportPath, rawBytes);
  } else if (computeSha256(existingReport) !== rawReportSha256) {
    throw new ConfigError(`Fresh raw report changed after isolation: ${roundReportPath}`);
  }

  const report = parsePlaywrightReportDocument(
    JSON.parse(rawBytes.toString('utf8')) as unknown,
    reportPath,
  );
  if (
    typeof input.roundStartedAt !== 'string' ||
    !Number.isFinite(Date.parse(input.roundStartedAt))
  ) {
    throw new ConfigError('Strict evidence requires a valid roundStartedAt timestamp');
  }
  const reportStarted = report.metadata.startedAt;
  const reportGenerated = report.metadata.generatedAt;
  if (
    reportStarted === undefined ||
    reportGenerated === undefined ||
    !Number.isFinite(Date.parse(reportStarted)) ||
    !Number.isFinite(Date.parse(reportGenerated)) ||
    Date.parse(reportStarted) < Date.parse(input.roundStartedAt) ||
    Date.parse(reportGenerated) < Date.parse(reportStarted)
  ) {
    throw new ConfigError(
      'Strict evidence requires a fresh report with startedAt >= roundStartedAt and generatedAt >= startedAt',
    );
  }
  const viewports = [...(input.viewports ?? config.evidence.viewports)];
  const requireAxe = input.requireAxe ?? config.evidence.requireAxe;
  const binding = bindEvidenceReport({
    report,
    expectation: {
      specPath: input.specPath,
      specSha256,
      acs: spec.acceptanceCriteria.map((ac) => ({ id: ac.id, mode: ac.evidenceMode })),
      runId: input.runId,
      round: input.round,
      commitSha: headSha,
      ...(input.baseSha !== undefined ? { baseSha: input.baseSha } : {}),
      ...(input.treeSha !== undefined ? { treeSha: input.treeSha } : {}),
      ...(configSha256 !== undefined ? { configSha256 } : {}),
      roundStartedAt: input.roundStartedAt,
      requiredViewports: viewports,
      ...(input.bindings !== undefined ? { bindings: input.bindings } : {}),
    },
  });

  const unitReportPath = input.unitReportPath ?? config.evidence.unit.reportPath;
  const coverageReportPath = input.coverageReportPath ?? config.evidence.unit.coverageReportPath;
  const entries = await evaluateStrictEntries({
    cwd: realRoot,
    realRoot,
    roundDir,
    outputDir,
    specPath: input.specPath,
    spec,
    report,
    reportPath: roundReportPath,
    reportDir: path.dirname(roundReportPath),
    binding,
    config,
    viewports,
    requireAxe,
    ...(unitReportPath !== undefined ? { unitReportPath: path.resolve(cwd, unitReportPath) } : {}),
    ...(coverageReportPath !== undefined ? { coverageReportPath: path.resolve(cwd, coverageReportPath) } : {}),
    ...(input.axeReportPath !== undefined ? { axeReportPath: path.resolve(cwd, input.axeReportPath) } : {}),
    archiveAttachments: true,
  });

  const manifest: StrictEvidenceManifest = StrictEvidenceManifestSchema.parse({
    schemaVersion: STRICT_EVIDENCE_SCHEMA_VERSION,
    specPath: input.specPath,
    specSha256,
    runId: input.runId,
    round: input.round,
    commitSha: headSha,
    ...(input.baseSha !== undefined ? { baseSha: input.baseSha } : {}),
    ...(input.treeSha !== undefined ? { treeSha: input.treeSha } : {}),
    ...(configSha256 !== undefined ? { configSha256 } : {}),
    roundStartedAt: input.roundStartedAt,
    generatedAt: reportGenerated,
    viewports,
    requireAxe,
    rawReport: {
      path: 'playwright-raw.json',
      sha256: rawReportSha256,
      format: report.format,
      schemaVersion: 2,
    },
    binding: {
      owned: binding.owned,
      degraded: binding.degraded,
      reasonCodes: binding.reasonCodes,
    },
    entries,
    summary: computeStrictSummary(entries),
  });

  const manifestPath = path.join(roundDir, 'evidence.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const reasonCodes: StrictEvidenceReasonCode[] = [...binding.reasonCodes];
  for (const entry of entries) {
    for (const code of entry.reasonCodes) addStrictReason(reasonCodes, code);
  }
  return {
    ok: manifest.summary.failed === 0 && manifest.summary.unverified === 0,
    degraded: !binding.owned || binding.degraded,
    reasonCodes,
    manifestPath,
    manifest,
    rawReportSha256,
    roundDir,
  };
}

function failedCheck(
  manifestPath: string,
  reasonCodes: StrictEvidenceReasonCode[],
  mismatches: string[],
): StrictEvidenceCheckResult {
  return {
    ok: false,
    degraded: reasonCodes.includes('LEGACY_MANIFEST'),
    reasonCodes,
    mismatches,
    manifestPath,
    commitMatches: false,
    specMatches: false,
    rawReportMatches: false,
  };
}

/**
 * Re-verifies a sealed strict round against the actual Git H, committed specification/config,
 * archived raw report digest, T04 exact bindings and every attachment hash. Legacy v1 manifests
 * are explicitly degraded and never pass.
 */
export async function verifyStrictEvidenceRound(
  input: VerifyStrictEvidenceInput,
): Promise<StrictEvidenceCheckResult> {
  const cwd = path.resolve(input.cwd ?? process.cwd());
  const realRoot = await realpath(cwd).catch(() => cwd);
  const manifestPath = path.resolve(cwd, input.manifestPath);
  const git = input.git ?? new ExecGitClient();
  const reasonCodes: StrictEvidenceReasonCode[] = [];
  const mismatches: string[] = [];
  let degraded = false;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown;
  } catch (err) {
    return failedCheck(manifestPath, ['INVALID_MANIFEST'], [
      `Unable to read strict manifest: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  if (typeof raw === 'object' && raw !== null && 'version' in raw && !('schemaVersion' in raw)) {
    degraded = true;
    addStrictReason(reasonCodes, 'LEGACY_MANIFEST');
    mismatches.push('Old standalone manifest has no v2 binding or spec digest; degraded to unverified');
    return failedCheck(manifestPath, reasonCodes, mismatches);
  }
  const parsed = StrictEvidenceManifestSchema.safeParse(raw);
  if (!parsed.success) {
    addStrictReason(reasonCodes, 'INVALID_MANIFEST');
    for (const issue of parsed.error.issues) {
      mismatches.push(`${issue.path.join('.') || '<root>'}: ${issue.message}`);
    }
    return failedCheck(manifestPath, reasonCodes, mismatches);
  }
  const manifest = parsed.data;
  const roundDir = path.dirname(manifestPath);
  const headSha = await git.getHeadSha(cwd);
  const commitMatches =
    headSha === manifest.commitSha &&
    (input.expectedCommitSha === undefined || input.expectedCommitSha === manifest.commitSha);
  if (!commitMatches) {
    addStrictReason(reasonCodes, 'HEAD_MISMATCH');
    mismatches.push(`Commit mismatch: actual HEAD ${headSha}, manifest ${manifest.commitSha}`);
  }
  if (input.expectedRunId !== undefined && input.expectedRunId !== manifest.runId) {
    addStrictReason(reasonCodes, 'STALE_RUN');
    mismatches.push(`Expected run ${input.expectedRunId}, manifest ${manifest.runId}`);
  }
  if (input.expectedRound !== undefined && input.expectedRound !== manifest.round) {
    addStrictReason(reasonCodes, 'STALE_ROUND');
    mismatches.push(`Expected round ${input.expectedRound}, manifest ${manifest.round}`);
  }
  if (input.expectedSpecSha256 !== undefined && input.expectedSpecSha256 !== manifest.specSha256) {
    addStrictReason(reasonCodes, 'SPEC_MISMATCH');
    mismatches.push('Expected spec digest differs from manifest');
  }

  const committedSpec = await readCommittedBytes(git, cwd, manifest.commitSha, manifest.specPath);
  const specMatches =
    committedSpec !== null &&
    computeSha256(Buffer.from(committedSpec, 'utf8')) === manifest.specSha256;
  if (!specMatches) {
    addStrictReason(reasonCodes, 'SPEC_MISMATCH');
    mismatches.push(`Spec ${manifest.specPath} at H does not match manifest digest`);
  }
  const spec =
    committedSpec === null
      ? null
      : parseSpecMarkdown(committedSpec, path.join(realRoot, manifest.specPath));
  if (spec !== null) {
    const expectedAcs = spec.acceptanceCriteria.map((ac) => `${ac.id}:${ac.evidenceMode}:${ac.description}`);
    const actualAcs = manifest.entries.map((entry) => `${entry.id}:${entry.evidenceMode}:${entry.description}`);
    if (stableStringify(expectedAcs) !== stableStringify(actualAcs)) {
      addStrictReason(reasonCodes, 'AC_SET_MISMATCH');
      mismatches.push('Manifest AC set, mode or description differs from the committed specification');
    }
  }

  const committedConfig = await readCommittedBytes(git, cwd, manifest.commitSha, DEFAULT_CONFIG_FILENAME);
  const configSha256 =
    committedConfig === null ? undefined : computeSha256(Buffer.from(committedConfig, 'utf8'));
  if (manifest.configSha256 !== undefined && manifest.configSha256 !== configSha256) {
    addStrictReason(reasonCodes, 'CONFIG_MISMATCH');
    mismatches.push('Config digest at H differs from manifest');
  }
  const config =
    committedConfig === null
      ? createDefaultConfig()
      : parseConfigJson(committedConfig, DEFAULT_CONFIG_FILENAME);
  if (
    stableStringify(manifest.viewports) !== stableStringify([...config.evidence.viewports]) ||
    manifest.requireAxe !== config.evidence.requireAxe
  ) {
    addStrictReason(reasonCodes, 'CONFIG_MISMATCH');
    mismatches.push('Manifest viewports/requireAxe differ from the frozen config at H');
  }

  const reportPath = path.resolve(roundDir, manifest.rawReport.path);
  let rawReportMatches =
    isContainedWithinRoot(realRoot, reportPath) &&
    !path.relative(path.resolve(cwd, config.evidence.outputDir), reportPath).startsWith('archive');
  let rawBytes: Buffer | null = null;
  try {
    assertFreshReportPath(reportPath, path.resolve(cwd, config.evidence.outputDir), realRoot);
    rawBytes = await readFile(reportPath);
    rawReportMatches = rawReportMatches && computeSha256(rawBytes) === manifest.rawReport.sha256;
  } catch {
    rawReportMatches = false;
  }
  if (!rawReportMatches) {
    addStrictReason(reasonCodes, 'RAW_REPORT_HASH_MISMATCH');
    mismatches.push('Archived raw report is missing or its SHA-256 differs from external manifest digest');
  }

  if (rawBytes === null || spec === null) {
    return {
      ok: false,
      degraded,
      reasonCodes,
      mismatches,
      manifestPath,
      commitMatches,
      specMatches,
      rawReportMatches,
    };
  }
  const report = parsePlaywrightReportDocument(
    JSON.parse(rawBytes.toString('utf8')) as unknown,
    reportPath,
  );
  const meta = report.metadata;
  if (
    report.legacy ||
    meta.runId !== manifest.runId ||
    meta.round !== manifest.round ||
    meta.commitSha !== manifest.commitSha ||
    meta.specPath !== manifest.specPath ||
    meta.specSha256 !== manifest.specSha256
  ) {
    addStrictReason(reasonCodes, 'STALE_REPORT');
    mismatches.push('Archived raw report identity does not match the sealed manifest');
  }

  const binding = bindEvidenceReport({
    report,
    expectation: {
      specPath: manifest.specPath,
      specSha256: manifest.specSha256,
      acs: spec.acceptanceCriteria.map((ac) => ({ id: ac.id, mode: ac.evidenceMode })),
      runId: manifest.runId,
      round: manifest.round,
      commitSha: manifest.commitSha,
      ...(manifest.baseSha !== undefined ? { baseSha: manifest.baseSha } : {}),
      ...(manifest.treeSha !== undefined ? { treeSha: manifest.treeSha } : {}),
      ...(manifest.configSha256 !== undefined ? { configSha256: manifest.configSha256 } : {}),
      ...(manifest.roundStartedAt !== undefined ? { roundStartedAt: manifest.roundStartedAt } : {}),
      requiredViewports: config.evidence.viewports,
    },
  });
  if (binding.owned !== manifest.binding.owned || stableStringify(binding.reasonCodes) !== stableStringify(manifest.binding.reasonCodes)) {
    addStrictReason(reasonCodes, 'STALE_REPORT');
    mismatches.push('Re-derived T04 binding ownership or reasons differ from the sealed manifest');
  }

  const resolvedUnit = config.evidence.unit.reportPath
    ? path.resolve(cwd, config.evidence.unit.reportPath)
    : undefined;
  const resolvedCoverage = config.evidence.unit.coverageReportPath
    ? path.resolve(cwd, config.evidence.unit.coverageReportPath)
    : undefined;
  const entries = await evaluateStrictEntries({
    cwd: realRoot,
    realRoot,
    roundDir,
    outputDir: path.resolve(cwd, config.evidence.outputDir),
    specPath: manifest.specPath,
    spec,
    report,
    reportPath,
    reportDir: path.dirname(reportPath),
    binding,
    ...(manifest.roundStartedAt !== undefined
      ? { roundStartedAt: manifest.roundStartedAt }
      : {}),
    config,
    viewports: config.evidence.viewports,
    requireAxe: config.evidence.requireAxe,
    ...(resolvedUnit !== undefined ? { unitReportPath: resolvedUnit } : {}),
    ...(resolvedCoverage !== undefined ? { coverageReportPath: resolvedCoverage } : {}),
    archiveAttachments: false,
  });
  if (stableStringify(entries) !== stableStringify(manifest.entries)) {
    addStrictReason(reasonCodes, 'MANIFEST_ENTRY_MISMATCH');
    mismatches.push('Re-derived strict AC entries differ from the sealed manifest');
  }
  for (const entry of entries) {
    for (const code of entry.reasonCodes) addStrictReason(reasonCodes, code);
  }
  return {
    ok:
      commitMatches &&
      specMatches &&
      rawReportMatches &&
      reasonCodes.length === 0 &&
      mismatches.length === 0,
    degraded,
    reasonCodes,
    mismatches,
    manifestPath,
    commitMatches,
    specMatches,
    rawReportMatches,
  };
}
