import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  createDefaultConfig,
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_COVERAGE_THRESHOLDS,
  type DeliverConfig,
  parseConfigJson,
  UnitCoverageFormatSchema,
  UnitReportFormatSchema,
} from '../core/config.js';
import { ConfigError } from '../core/errors.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { type ParsedSpec, parseSpecMarkdown } from '../core/spec-parser.js';
import {
  computeSha256,
  isContainedWithinRoot,
  isRegularFile,
  loadOptionalEvidenceConfig,
  pathExists,
  readJsonFile,
  toPosixPath,
} from './helpers.js';
import {
  DEFAULT_OUTPUT_SUBDIR,
  type EvidenceIntegrityResult,
  type EvidenceManifest,
  EvidenceManifestSchema,
  IMAGE_EXT_PATTERN,
  PROJECT_ROOT_MARKERS,
} from './schema.js';
import {
  getUnitCoverageAdapter,
  getUnitTestReportAdapter,
  type NormalizedCoverage,
  type NormalizedTestCase,
} from './unit-adapters.js';
import {
  computeBoundTestStats,
  computeScopeCoverage,
  evaluateLogicAc,
} from './unit-evidence.js';
import { detectOnlyTestFiles, relativizeCoverageKeys } from './unit.js';

async function collectAncestorCandidates(manifestDir: string): Promise<string[]> {
  const candidates: string[] = [];
  const normalizedParts = manifestDir.split(path.sep);
  const cdIndex = normalizedParts.lastIndexOf('.copilot-deliver');
  if (cdIndex > 0) {
    candidates.push(normalizedParts.slice(0, cdIndex).join(path.sep) || path.sep);
  }

  let current = manifestDir;
  for (let depth = 0; depth < 3; depth += 1) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    candidates.push(parent);
    let foundMarker = false;
    for (const marker of PROJECT_ROOT_MARKERS) {
      if (await pathExists(path.join(parent, marker))) {
        foundMarker = true;
        break;
      }
    }
    if (foundMarker) {
      break;
    }
    current = parent;
  }

  return [...new Set(candidates)];
}

async function resolveIntegrityScreenshotPath(
  shotPath: string,
  manifestDir: string,
  ancestorCandidates: readonly string[],
  realRoot: string,
  baseDir?: string,
): Promise<string | null> {
  if (path.isAbsolute(shotPath)) {
    return null;
  }

  const candidates = baseDir
    ? [path.resolve(baseDir, shotPath), path.resolve(manifestDir, shotPath)]
    : [
        path.resolve(manifestDir, shotPath),
        ...ancestorCandidates.map((dir) => path.resolve(dir, shotPath)),
      ];

  for (const candidate of candidates) {
    if (!(await isRegularFile(candidate))) {
      continue;
    }
    const realTarget = await realpath(candidate).catch(() => candidate);
    if (!isContainedWithinRoot(realRoot, realTarget)) {
      return null;
    }
    if (!IMAGE_EXT_PATTERN.test(realTarget)) {
      return null;
    }
    return realTarget;
  }
  return null;
}

async function resolveArchivedArtifact(
  artifactPath: string,
  manifestDir: string,
  realRoot: string,
): Promise<string | null> {
  if (path.isAbsolute(artifactPath)) {
    return null;
  }
  const candidate = path.resolve(manifestDir, artifactPath);
  if (!(await isRegularFile(candidate))) {
    return null;
  }
  const realTarget = await realpath(candidate).catch(() => candidate);
  if (!isContainedWithinRoot(realRoot, realTarget)) {
    return null;
  }
  return realTarget;
}

interface ArchivedArtifactRef {
  path: string;
  sha256: string;
  format: string;
}

function resolveUnitReportRef(manifest: EvidenceManifest): ArchivedArtifactRef | undefined {
  if (manifest.unitEvidence) {
    return {
      path: manifest.unitEvidence.reportPath,
      sha256: manifest.unitEvidence.reportSha256,
      format: manifest.unitEvidence.reportFormat,
    };
  }
  const entry = manifest.entries.find((item) => item.unitEvidence !== undefined);
  if (!entry?.unitEvidence) {
    return undefined;
  }
  return {
    path: entry.unitEvidence.reportPath,
    sha256: entry.unitEvidence.reportSha256,
    format: entry.unitEvidence.reportFormat,
  };
}

function resolveCoverageRef(manifest: EvidenceManifest): ArchivedArtifactRef | undefined {
  if (manifest.unitEvidence?.coverageReportPath) {
    return {
      path: manifest.unitEvidence.coverageReportPath,
      sha256: manifest.unitEvidence.coverageSha256 ?? '',
      format: manifest.unitEvidence.coverageFormat,
    };
  }
  const entry = manifest.entries.find((item) => item.coverage !== undefined);
  if (!entry?.coverage) {
    return undefined;
  }
  return {
    path: entry.coverage.reportPath,
    sha256: entry.coverage.reportSha256,
    format: entry.coverage.coverageFormat,
  };
}

async function loadCheckConfig(
  root: string,
): Promise<{ config?: DeliverConfig; error?: string }> {
  const configPath = path.join(root, DEFAULT_CONFIG_FILENAME);
  try {
    const raw = await readFile(configPath, 'utf8');
    return { config: parseConfigJson(raw, configPath) };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') {
      return { config: createDefaultConfig() };
    }
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function readSpecForCheck(
  manifest: EvidenceManifest,
  manifestDir: string,
  realRoot: string,
  specPathOverride?: string,
): Promise<{ spec?: ParsedSpec; sha256?: string; resolvedPath?: string; error?: string }> {
  // An explicitly pinned specification is used exclusively: falling back to the path recorded in
  // the manifest would let a manifest point the check at a different specification.
  const candidates =
    specPathOverride !== undefined && specPathOverride.length > 0
      ? [path.resolve(realRoot, specPathOverride)]
      : [path.resolve(realRoot, manifest.specPath), path.resolve(manifestDir, manifest.specPath)];
  for (const candidate of candidates) {
    if (await isRegularFile(candidate)) {
      try {
        const bytes = await readFile(candidate);
        return {
          spec: parseSpecMarkdown(bytes.toString('utf8'), candidate),
          sha256: computeSha256(bytes),
          resolvedPath: candidate,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
  return { error: `spec "${specPathOverride ?? manifest.specPath}" is not readable from the repository root` };
}

/**
 * Re-verifies the archived unit artifacts: file SHA-256, per-AC test counts and bound test names,
 * and per-AC coverage percentages recomputed from the archived coverage report.
 *
 * The inputs that decide whether an acceptance criterion may be verified (its evidence mode, its
 * coverage scope and the coverage thresholds) are re-read from the specification and from
 * `.copilot-deliver.json`, never from the manifest: a manifest that flips a mode, lowers a threshold
 * or drops an entry must fail the check.
 */
async function verifyUnitEvidence(
  manifest: EvidenceManifest,
  manifestDir: string,
  realRoot: string,
  specPathOverride?: string,
): Promise<string[]> {
  const mismatches: string[] = [];
  const reportRef = resolveUnitReportRef(manifest);
  const coverageRef = resolveCoverageRef(manifest);
  const logicEntries = manifest.entries.filter(
    (entry) => entry.evidenceMode === 'logic' || entry.unitEvidence !== undefined,
  );
  const hasUnitEvidence = reportRef !== undefined || coverageRef !== undefined || logicEntries.length > 0;

  let testCases: NormalizedTestCase[] | undefined;
  if (reportRef) {
    const resolved = await resolveArchivedArtifact(reportRef.path, manifestDir, realRoot);
    if (!resolved) {
      mismatches.push(`Missing archived unit test report: ${reportRef.path}`);
    } else {
      const bytes = await readFile(resolved);
      const actual = computeSha256(bytes);
      if (actual !== reportRef.sha256) {
        mismatches.push(
          `Archived unit test report ${reportRef.path} sha256 mismatch (expected ${reportRef.sha256}, actual ${actual})`,
        );
      }
      const format = UnitReportFormatSchema.safeParse(reportRef.format);
      if (!format.success) {
        mismatches.push(`Unsupported unit test report format in manifest: ${reportRef.format}`);
      } else {
        try {
          testCases = getUnitTestReportAdapter(format.data).parseTests(bytes.toString('utf8'), resolved);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          mismatches.push(`Unable to re-parse archived unit test report ${reportRef.path}: ${message}`);
        }
      }
    }
  }

  for (const entry of manifest.entries) {
    const unit = entry.unitEvidence;
    if (!unit) {
      continue;
    }
    if (testCases === undefined) {
      mismatches.push(
        `${entry.id}: recorded unit test counts cannot be recomputed because the archived report is unavailable`,
      );
      continue;
    }
    const stats = computeBoundTestStats(entry.id, testCases);
    for (const key of ['passed', 'failed', 'skipped', 'todo'] as const) {
      if (stats[key] !== unit[key]) {
        mismatches.push(
          `${entry.id}: ${key} test count mismatch (manifest ${unit[key]}, report ${stats[key]})`,
        );
      }
    }
    const sameNames =
      stats.boundTests.length === unit.boundTests.length &&
      stats.boundTests.every((name, index) => name === unit.boundTests[index]);
    if (!sameNames) {
      mismatches.push(
        `${entry.id}: bound test names mismatch (manifest [${unit.boundTests.join(', ')}], report [${stats.boundTests.join(', ')}])`,
      );
    }
  }

  let coverage: NormalizedCoverage | undefined;
  if (coverageRef) {
    const resolved = await resolveArchivedArtifact(coverageRef.path, manifestDir, realRoot);
    if (!resolved) {
      mismatches.push(`Missing archived coverage report: ${coverageRef.path}`);
    } else {
      const bytes = await readFile(resolved);
      const actual = computeSha256(bytes);
      if (coverageRef.sha256.length === 0) {
        // A manifest that records a coverage report without its hash must never pass: the hash is
        // what binds the archived file to the manifest.
        mismatches.push(
          `Archived coverage report ${coverageRef.path} has no sha256 recorded in the manifest`,
        );
      } else if (actual !== coverageRef.sha256) {
        mismatches.push(
          `Archived coverage report ${coverageRef.path} sha256 mismatch (expected ${coverageRef.sha256}, actual ${actual})`,
        );
      }
      const format = UnitCoverageFormatSchema.safeParse(coverageRef.format);
      if (!format.success) {
        mismatches.push(`Unsupported coverage format in manifest: ${coverageRef.format}`);
      } else {
        try {
          const parsed = getUnitCoverageAdapter(format.data).parseCoverage(
            bytes.toString('utf8'),
            resolved,
          );
          if (parsed) {
            coverage = relativizeCoverageKeys(parsed, realRoot);
          } else {
            mismatches.push(`Archived coverage report ${coverageRef.path} contains no usable data`);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          mismatches.push(`Unable to re-parse archived coverage report ${coverageRef.path}: ${message}`);
        }
      }
    }
  }

  // The specification and the configuration decide the evidence contract; the manifest only records
  // what the generator produced.
  if (hasUnitEvidence && (specPathOverride === undefined || specPathOverride.length === 0)) {
    // Unit evidence is only verifiable against a pinned specification: the path recorded in the
    // manifest is attacker-controlled and could point at a different (decoy) specification.
    mismatches.push(
      'Unit evidence must be verified against an explicitly pinned specification; pass --spec <path>',
    );
  }
  const specResult = await readSpecForCheck(manifest, manifestDir, realRoot, specPathOverride);
  const configResult = await loadCheckConfig(realRoot);
  if (specResult.error !== undefined) {
    if (!hasUnitEvidence) {
      // A legacy ui-only manifest is checked exactly as before: without unit evidence there is
      // nothing to re-derive, and an unreadable spec must not turn a v0.1.1 manifest into a failure.
      return mismatches;
    }
    mismatches.push(
      `Cannot re-read the specification (${specResult.error}); acceptance criteria cannot be re-derived`,
    );
  } else if (
    manifest.specSha256 !== undefined &&
    specResult.sha256 !== undefined &&
    manifest.specSha256 !== specResult.sha256
  ) {
    mismatches.push(
      `Specification sha256 mismatch (manifest ${manifest.specSha256}, file ${specResult.sha256})`,
    );
  }
  if (configResult.error !== undefined) {
    mismatches.push(`Cannot read ${DEFAULT_CONFIG_FILENAME} (${configResult.error})`);
  }
  const specAcs = new Map(
    (specResult.spec?.acceptanceCriteria ?? []).map((criterion) => [criterion.id, criterion]),
  );
  const unitConfig = configResult.config?.evidence.unit;
  const configuredThresholds = unitConfig?.coverageThresholds ?? DEFAULT_COVERAGE_THRESHOLDS;
  const configuredDefaults = unitConfig?.defaultSourceFiles ?? [];

  for (const entry of manifest.entries) {
    if (!specAcs.has(entry.id)) {
      mismatches.push(`${entry.id}: manifest entry is not declared in the specification`);
    }
  }
  for (const criterion of specAcs.values()) {
    const matches = manifest.entries.filter((entry) => entry.id === criterion.id);
    if (matches.length === 0) {
      mismatches.push(`${criterion.id}: acceptance criterion from the specification is missing in the manifest`);
    } else if (matches.length > 1) {
      mismatches.push(
        `${criterion.id}: acceptance criterion appears ${matches.length} times in the manifest`,
      );
    }
  }

  const onlyFiles = testCases ? await detectOnlyTestFiles(testCases, realRoot) : [];

  for (const entry of manifest.entries) {
    const criterion = specAcs.get(entry.id);
    const recordedMode = entry.evidenceMode ?? 'ui';
    if (criterion !== undefined && recordedMode !== criterion.evidenceMode) {
      mismatches.push(
        `${entry.id}: evidence mode mismatch (manifest ${recordedMode}, spec ${criterion.evidenceMode})`,
      );
    }
    if (
      criterion !== undefined &&
      criterion.description.length > 0 &&
      entry.description !== criterion.description
    ) {
      mismatches.push(`${entry.id}: recorded description does not match the specification`);
    }

    // The specification decides the mode: a manifest that claims "ui" for a criterion the spec
    // declares as logic must still be held to the logic contract.
    const effectiveMode = criterion?.evidenceMode ?? recordedMode;
    const isLogic = effectiveMode === 'logic' || entry.unitEvidence !== undefined;
    if (!isLogic) {
      if (entry.status === 'verified' && entry.tests.length === 0) {
        mismatches.push(`${entry.id}: verified ui entry without any recorded test`);
      }
      continue;
    }

    if (!entry.unitEvidence) {
      mismatches.push(`${entry.id}: logic entry without a unitEvidence record`);
    }

    const sourceFiles =
      criterion !== undefined && criterion.sourceFiles.length > 0
        ? criterion.sourceFiles
        : configuredDefaults;
    const thresholds = configuredThresholds;

    const recorded = entry.coverage;
    if (recorded) {
      if (
        recorded.thresholds.lines < thresholds.lines ||
        recorded.thresholds.branches < thresholds.branches
      ) {
        mismatches.push(
          `${entry.id}: manifest coverage thresholds (lines ${recorded.thresholds.lines}, branches ${recorded.thresholds.branches}) are below the configured thresholds (lines ${thresholds.lines}, branches ${thresholds.branches})`,
        );
      }
      const sameScope =
        recorded.sourceFiles.length === sourceFiles.length &&
        recorded.sourceFiles.every((value, index) => value === sourceFiles[index]);
      if (!sameScope) {
        mismatches.push(
          `${entry.id}: coverage scope mismatch (manifest [${recorded.sourceFiles.join(', ')}], spec/config [${sourceFiles.join(', ')}])`,
        );
      }
      if (!coverage) {
        mismatches.push(
          `${entry.id}: recorded coverage cannot be recomputed because the archived coverage report is unavailable`,
        );
      } else {
        const scope = computeScopeCoverage(sourceFiles, coverage, thresholds);
        if (scope.linesPct !== recorded.linesPct) {
          mismatches.push(
            `${entry.id}: line coverage mismatch (manifest ${recorded.linesPct}%, report ${scope.linesPct}%)`,
          );
        }
        if (scope.branchesPct !== recorded.branchesPct) {
          mismatches.push(
            `${entry.id}: branch coverage mismatch (manifest ${recorded.branchesPct}%, report ${scope.branchesPct}%)`,
          );
        }
      }
    }

    // Re-derive the status from the recomputed evidence, so editing a status (for example
    // UNVERIFIED -> VERIFIED) in a hand-written manifest fails the check.
    const [recomputed] = evaluateLogicAc({
      acs: [
        {
          id: entry.id,
          description: entry.description,
          evidenceMode: 'logic',
          sourceFiles,
        },
      ],
      testCases: testCases ?? [],
      ...(coverage ? { coverage } : {}),
      coverageThresholds: thresholds,
      defaultSourceFiles: [],
      onlyFiles,
    });
    if (recomputed !== undefined && recomputed.status !== entry.status) {
      mismatches.push(
        `${entry.id}: status mismatch (manifest ${entry.status}, recomputed ${recomputed.status})`,
      );
    }
  }

  return mismatches;
}

export async function verifyEvidenceIntegrity(
  manifestPath: string,
  expectedCommitSha: string,
  baseDir?: string,
  specPathOverride?: string,
): Promise<EvidenceIntegrityResult> {
  const absManifestPath = path.resolve(manifestPath);
  const raw = await readJsonFile(absManifestPath, 'evidence manifest');
  const parsed = EvidenceManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid evidence manifest at ${absManifestPath}: ${summary}`, {
      path: absManifestPath,
      issues: parsed.error.issues,
    });
  }

  const manifest = parsed.data;
  const manifestDir = path.dirname(absManifestPath);
  const ancestorCandidates = baseDir ? [] : await collectAncestorCandidates(manifestDir);
  const inferredRoot = baseDir
    ? baseDir
    : (ancestorCandidates[0] ?? manifestDir);
  const realRoot = await realpath(inferredRoot).catch(() => path.resolve(inferredRoot));
  const commitMatches = manifest.commitSha === expectedCommitSha;
  const missingFiles: string[] = [];
  const hashMismatches: EvidenceIntegrityResult['hashMismatches'] = [];

  for (const entry of manifest.entries) {
    for (const screenshot of entry.screenshots) {
      const resolved = await resolveIntegrityScreenshotPath(
        screenshot.path,
        manifestDir,
        ancestorCandidates,
        realRoot,
        baseDir,
      );
      if (!resolved) {
        missingFiles.push(screenshot.path);
        continue;
      }
      const bytes = await readFile(resolved);
      const actualHash = computeSha256(bytes);
      if (actualHash !== screenshot.sha256) {
        hashMismatches.push({
          path: screenshot.path,
          expected: screenshot.sha256,
          actual: actualHash,
        });
      }
    }
  }

  const unitEvidenceMismatches = await verifyUnitEvidence(
    manifest,
    manifestDir,
    realRoot,
    specPathOverride,
  );

  return {
    ok:
      commitMatches &&
      missingFiles.length === 0 &&
      hashMismatches.length === 0 &&
      unitEvidenceMismatches.length === 0,
    commitMatches,
    expectedCommitSha,
    actualCommitSha: manifest.commitSha,
    missingFiles,
    hashMismatches,
    unitEvidenceMismatches,
  };
}

/**
 * Resolves the evidence manifest path: explicit path > `--output` > config `evidence.outputDir` >
 * the default `.copilot-deliver/evidence/evidence.json`.
 */
export async function resolveEvidenceManifestPath(options: {
  cwd?: string;
  manifestPath?: string;
  outputDir?: string;
  configPath?: string;
}): Promise<string> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  if (options.manifestPath && options.manifestPath.trim().length > 0) {
    return path.resolve(cwd, options.manifestPath);
  }
  const config = await loadOptionalEvidenceConfig(cwd, options.configPath);
  const configuredOutputDir = options.outputDir ?? config?.evidence.outputDir;
  const outputDir = configuredOutputDir
    ? path.resolve(cwd, configuredOutputDir)
    : path.resolve(cwd, DEFAULT_OUTPUT_SUBDIR);
  return path.join(outputDir, 'evidence.json');
}

/**
 * Loads an evidence manifest and runs the full integrity check against `HEAD`
 * (or an explicitly expected commit SHA).
 */
export async function checkEvidenceManifest(options: {
  manifestPath: string;
  cwd?: string;
  expectedCommitSha?: string;
  /** Explicit specification to verify against (never taken from the manifest). */
  specPath?: string;
  git?: GitClient;
}): Promise<EvidenceIntegrityResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const manifestPath = path.resolve(cwd, options.manifestPath);
  const explicit = options.expectedCommitSha?.trim();
  const git = options.git ?? new ExecGitClient();

  const integrity = explicit && explicit.length > 0
    ? await verifyEvidenceIntegrity(manifestPath, explicit, undefined, options.specPath)
    : await (async (): Promise<EvidenceIntegrityResult> => {
        if (!(await git.isGitRepo(cwd))) {
          throw new ConfigError(
            'Unable to resolve HEAD outside a git repository; pass --commit-sha explicitly.',
          );
        }
        const headSha = await git.getHeadSha(cwd);
        return verifyEvidenceIntegrity(manifestPath, headSha, undefined, options.specPath);
      })();

  const specIssue = await verifyPinnedSpecIsCommitted(cwd, options.specPath, git);
  if (specIssue !== undefined) {
    integrity.unitEvidenceMismatches.push(specIssue);
    integrity.ok = false;
  }

  return integrity;
}

/**
 * A pinned specification must be the version committed at HEAD: a specification that only exists in
 * the working tree (or differs from the committed one) is not part of the delivered change and must
 * not be used to verify evidence.
 */
async function verifyPinnedSpecIsCommitted(
  cwd: string,
  specPath: string | undefined,
  git: GitClient,
): Promise<string | undefined> {
  if (specPath === undefined || specPath.length === 0) {
    return undefined;
  }
  if (!(await git.isGitRepo(cwd))) {
    return undefined;
  }

  const repoRoot = await git.getRepoRoot(cwd).catch(() => cwd);
  const absolute = path.resolve(cwd, specPath);
  const relative = toPosixPath(path.relative(repoRoot, absolute));
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    return `The pinned specification "${specPath}" is outside the repository root`;
  }

  const committed = await git.getFileAtRef(cwd, 'HEAD', relative).catch(() => null);
  if (committed === null) {
    return `The pinned specification "${relative}" is not committed at HEAD`;
  }

  const working = await readFile(absolute, 'utf8').catch(() => null);
  if (working === null) {
    return `The pinned specification "${relative}" is not readable`;
  }
  if (working !== committed) {
    return `The pinned specification "${relative}" differs from the version committed at HEAD`;
  }

  return undefined;
}
