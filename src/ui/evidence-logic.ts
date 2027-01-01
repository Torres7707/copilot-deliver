import { readFile } from 'node:fs/promises';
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
  notes: string[];
}

export async function loadLogicInputs(ctx: LogicEvidenceContext): Promise<LoadedLogicInputs> {
  const notes: string[] = [];
  const unitConfig = ctx.config.evidence.unit;
  let testCases: NormalizedTestCase[] = [];
  let coverage: NormalizedCoverage | undefined;
  let hasUnitReport = false;
  let hasCoverageReport = false;

  if (ctx.unitReportPath !== undefined) {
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
  if (ctx.coverageReportPath !== undefined && unitConfig.coverageFormat !== 'none') {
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
  return { testCases, coverage, hasUnitReport, hasCoverageReport, notes };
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

  return {
    id: ac.id,
    description: ac.description,
    evidenceMode: 'logic',
    status:
      reasons.includes('MIXED_MODE_EVIDENCE') || !logic.hasCoverageReport || sourceFiles.length === 0
        ? 'unverified'
        : (evaluation?.status ?? 'unverified'),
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
