import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isContainedWithinRoot } from '../evidence/helpers.js';
import { type DeliverConfig, DEFAULT_COVERAGE_THRESHOLDS } from '../core/config.js';
import type { AcceptanceCriterion } from '../core/spec-parser.js';
import type { StrictEvidenceAcEntry, StrictEvidenceReasonCode } from './evidence-manifest.js';
import {
  getUnitCoverageAdapter,
  getUnitTestReportAdapter,
  type NormalizedCoverage,
  type NormalizedTestCase,
} from '../evidence/unit-adapters.js';
import { detectOnlyTestFiles, relativizeCoverageKeys } from '../evidence/unit.js';
import { evaluateLogicAc } from '../evidence/unit-evidence.js';
import { addStrictReason } from './evidence-manifest.js';
import type { ParsedPlaywrightReport } from '../evidence/playwright-parser.js';

export interface LogicEvidenceContext {
  realRoot: string;
  config: DeliverConfig;
  report: ParsedPlaywrightReport;
  unitReportPath?: string;
  coverageReportPath?: string;
  /** Sealed-round mode: read archived unit/coverage files, never live paths. */
  sealedArchives?: { unit?: ArchivedLogicArtifact; coverage?: ArchivedLogicArtifact };
  roundDir?: string;
  /** ISO 8601 timestamp when the round started; used to verify report freshness. */
  roundStartedAt?: string;
}

export interface ArchivedLogicArtifact {
  relPath: string;
  sha256: string;
}

export interface LoadedLogicInputs {
  testCases: NormalizedTestCase[];
  coverage?: NormalizedCoverage;
  hasUnitReport: boolean;
  hasCoverageReport: boolean;
  staleReport: boolean;
  notes: string[];
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function reportIsFresh(reportPath: string, roundStartedMs: number): Promise<boolean> {
  try {
    const info = await stat(reportPath);
    return info.mtimeMs >= roundStartedMs;
  } catch (err) {
    // A missing report is reported by the read/parse paths; any other stat failure fails closed.
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function readArchivedText(roundDir: string, artifact: ArchivedLogicArtifact): Promise<string> {
  const resolved = path.resolve(roundDir, artifact.relPath);
  if (!isContainedWithinRoot(path.resolve(roundDir), resolved)) {
    throw new Error(`Archived artifact escapes the sealed round: ${artifact.relPath}`);
  }
  const bytes = await readFile(resolved);
  if (sha256Hex(bytes) !== artifact.sha256) {
    throw new Error(`Archived artifact sha256 mismatch: ${artifact.relPath}`);
  }
  return bytes.toString('utf8');
}

export async function loadLogicInputs(ctx: LogicEvidenceContext): Promise<LoadedLogicInputs> {
  const notes: string[] = [];
  const unitConfig = ctx.config.evidence.unit;
  let testCases: NormalizedTestCase[] = [];
  let coverage: NormalizedCoverage | undefined;
  let hasUnitReport = false;
  let hasCoverageReport = false;
  const roundStartedMs = ctx.roundStartedAt === undefined ? Number.NaN : Date.parse(ctx.roundStartedAt);
  const checkFreshness = ctx.sealedArchives === undefined && Number.isFinite(roundStartedMs);
  let staleReport = false;

  const unitSource = ctx.sealedArchives?.unit;
  const coverageSource = ctx.sealedArchives?.coverage;
  if (ctx.sealedArchives !== undefined && unitSource === undefined && ctx.unitReportPath !== undefined) {
    notes.push('MISSING_ARCHIVED_ATTACHMENT: unit report');
  } else if (unitSource !== undefined && ctx.roundDir !== undefined) {
    try {
      const archived = await readArchivedText(ctx.roundDir, unitSource);
      testCases = getUnitTestReportAdapter(unitConfig.reportFormat).parseTests(archived, unitSource.relPath);
      hasUnitReport = true;
    } catch (err) {
      notes.push(`Unable to parse archived unit report: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (ctx.unitReportPath !== undefined) {
    if (checkFreshness && !(await reportIsFresh(ctx.unitReportPath, roundStartedMs))) {
      staleReport = true;
      notes.push('Unit test report is older than roundStartedAt');
    }
    try {
      testCases = getUnitTestReportAdapter(unitConfig.reportFormat).parseTests(
        await readFile(ctx.unitReportPath, 'utf8'),
        ctx.unitReportPath,
      );
      hasUnitReport = true;
    } catch (err) {
      notes.push(`Unable to parse unit report: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (unitConfig.coverageFormat !== 'none') {
    if (ctx.sealedArchives !== undefined && coverageSource === undefined && ctx.coverageReportPath !== undefined) {
      notes.push('MISSING_ARCHIVED_ATTACHMENT: coverage report');
    } else if (coverageSource !== undefined && ctx.roundDir !== undefined) {
      try {
        const raw = await readArchivedText(ctx.roundDir, coverageSource);
        const parsed = getUnitCoverageAdapter(unitConfig.coverageFormat).parseCoverage(raw, coverageSource.relPath);
        if (parsed) {
          coverage = relativizeCoverageKeys(parsed, ctx.realRoot);
          hasCoverageReport = true;
        } else {
          notes.push('Coverage report contains no usable data');
        }
      } catch (err) {
        notes.push(`Unable to parse archived coverage report: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (ctx.coverageReportPath !== undefined) {
      if (checkFreshness && !(await reportIsFresh(ctx.coverageReportPath, roundStartedMs))) {
        staleReport = true;
        notes.push('Coverage report is older than roundStartedAt');
      }
      try {
        const parsed = getUnitCoverageAdapter(unitConfig.coverageFormat).parseCoverage(
          await readFile(ctx.coverageReportPath, 'utf8'),
          ctx.coverageReportPath,
        );
        if (parsed) {
          coverage = relativizeCoverageKeys(parsed, ctx.realRoot);
          hasCoverageReport = true;
        } else {
          notes.push('Coverage report contains no usable data');
        }
      } catch (err) {
        notes.push(`Unable to parse coverage report: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { testCases, coverage, hasUnitReport, hasCoverageReport, staleReport, notes };
}

export async function evaluateStrictLogicAc(
  ac: AcceptanceCriterion,
  ctx: LogicEvidenceContext,
  logic: LoadedLogicInputs,
  unitArchive?: ArchivedLogicArtifact,
  coverageArchive?: ArchivedLogicArtifact,
): Promise<StrictEvidenceAcEntry> {
  const reasons: StrictEvidenceReasonCode[] = [];
  const notes = [...logic.notes];
  const unitConfig = ctx.config.evidence.unit;
  const sourceFiles = ac.sourceFiles.length > 0 ? ac.sourceFiles : unitConfig.defaultSourceFiles;
  const thresholds = unitConfig.coverageThresholds ?? DEFAULT_COVERAGE_THRESHOLDS;

  if (!logic.hasUnitReport) {
    addStrictReason(reasons, 'NO_BOUND_TEST');
    notes.push('No current-round unit test report for logic acceptance criterion');
  }
  if (!logic.hasCoverageReport || sourceFiles.length === 0 || Object.keys(logic.coverage?.byFile ?? {}).length === 0) {
    addStrictReason(reasons, 'MISSING_COVERAGE');
    notes.push('Logic acceptance criterion requires declared sources and current-round coverage');
  }
  const onlyFiles = await detectOnlyTestFiles(logic.testCases, ctx.realRoot);
  const [evaluation] = evaluateLogicAc({
    acs: [ac],
    testCases: logic.testCases,
    coverage: logic.coverage,
    coverageThresholds: thresholds,
    defaultSourceFiles: unitConfig.defaultSourceFiles,
    onlyFiles,
  });
  notes.push(...(evaluation?.notes ?? []));

  if (
    ctx.report.tests.some(
      (test) => test.mode !== 'logic' && (test.explicitAcIds ?? []).includes(ac.id),
    )
  ) {
    addStrictReason(reasons, 'MIXED_MODE_EVIDENCE');
    notes.push('UI report test attempted to cover a logic acceptance criterion');
  }

  if (logic.staleReport) {
    addStrictReason(reasons, 'STALE_REPORT');
  }

  // Failed tests stay failed even when coverage or report freshness leaves the AC unverified.
  const evalStatus = evaluation?.status ?? 'unverified';
  const hasBlockingIssue =
    reasons.includes('MIXED_MODE_EVIDENCE') ||
    !logic.hasCoverageReport ||
    sourceFiles.length === 0 ||
    logic.staleReport;
  const finalStatus = evalStatus === 'failed' ? 'failed' : hasBlockingIssue ? 'unverified' : evalStatus;

  return {
    id: ac.id,
    description: ac.description,
    evidenceMode: 'logic',
    status: finalStatus,
    reasonCodes: reasons,
    notes,
    screenshots: [],
    viewports: [],
    axeViolations: 0,
    axeVerified: false,
    ...(unitArchive && evaluation
      ? {
          unitEvidence: {
            runner: unitConfig.runner,
            reportFormat: unitConfig.reportFormat,
            boundTests: evaluation.boundTests,
            passed: evaluation.passed,
            failed: evaluation.failed,
            skipped: evaluation.skipped,
            todo: evaluation.todo,
            reportPath: unitArchive.relPath,
            reportSha256: unitArchive.sha256,
          },
        }
      : {}),
    ...(coverageArchive && evaluation?.coverage
      ? {
          coverage: {
            coverageFormat: unitConfig.coverageFormat,
            reportPath: coverageArchive.relPath,
            reportSha256: coverageArchive.sha256,
            sourceFiles: evaluation.coverage.sourceFiles,
            matchedFiles: evaluation.coverage.matchedFiles,
            linesPct: evaluation.coverage.linesPct,
            branchesPct: evaluation.coverage.branchesPct,
            thresholds: evaluation.coverage.thresholds,
          },
        }
      : {}),
  };
}
