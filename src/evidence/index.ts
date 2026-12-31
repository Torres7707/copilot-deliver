import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type UnitEvidenceConfig,
} from '../core/config.js';
import { ConfigError } from '../core/errors.js';
import { ExecGitClient } from '../core/git.js';
import {
  type AcceptanceCriterion,
  extractAcIds,
  parseSpecMarkdown,
} from '../core/spec-parser.js';
import {
  computeSha256,
  formatRelativeOrAbsolute,
  isRegularFile,
  loadOptionalEvidenceConfig,
  readJsonFile,
} from './helpers.js';
import { renderEvidenceMarkdownTable } from './markdown.js';
import {
  type ParsedAxeReport,
  parseAxeReportPayload,
  parsePlaywrightReportPayload,
  resolveArtifactPath,
} from './playwright-parser.js';
import {
  parseAxeAttachmentBody,
  type PlaywrightReporterTestEntry,
} from './playwright-reporter.js';
import {
  AUTO_PLAYWRIGHT_REPORT_CANDIDATES,
  DEFAULT_OUTPUT_SUBDIR,
  type EvidenceAcEntry,
  type EvidenceAcStatus,
  type EvidenceManifest,
  EvidenceManifestSchema,
  type EvidenceOptions,
  type EvidenceResult,
} from './schema.js';
import {
  archiveArtifact,
  archivedCoverageReportName,
  archivedUnitReportName,
  collectWorkingTreeChanges,
  defaultCoverageReportCandidates,
  defaultUnitConfig,
  defaultUnitReportCandidates,
  detectOnlyTestFiles,
  relativizeCoverageKeys,
  resolveOptionalReportPath,
  testFileCandidates,
} from './unit.js';
import {
  getUnitCoverageAdapter,
  getUnitTestReportAdapter,
  type NormalizedCoverage,
  type NormalizedTestCase,
} from './unit-adapters.js';
import { evaluateLogicAc, type UnitAcEvaluation } from './unit-evidence.js';

interface LogicEntryContext {
  unitConfig: UnitEvidenceConfig;
  unitNotes: readonly string[];
  archivedUnitReport?: { fileName: string; sha256: string };
  archivedCoverage?: { fileName: string; sha256: string };
  /** Bound test files that were not modified in the current working tree (stale-test warning). */
  staleTestFiles?: readonly string[];
}

function buildLogicEntry(
  ac: AcceptanceCriterion,
  evaluation: UnitAcEvaluation | undefined,
  context: LogicEntryContext,
): EvidenceAcEntry {
  const notes = [...context.unitNotes];
  const entry: EvidenceAcEntry = {
    id: ac.id,
    description: ac.description,
    status: evaluation?.status ?? 'unverified',
    tests: evaluation?.boundTests ?? [],
    screenshots: [],
    evidenceMode: 'logic',
  };

  if (evaluation) {
    notes.push(...evaluation.notes);
  } else {
    notes.push('No unit evidence could be evaluated for this logic acceptance criterion');
  }

  const staleFiles = context.staleTestFiles ?? [];
  if (staleFiles.length > 0) {
    notes.push(
      `Stale test warning: the bound test file(s) ${staleFiles.join(', ')} were not modified in the current working tree; the recorded result may come from an older test run - verify that the assertions really cover this criterion`,
    );
  }

  if (notes.length > 0) {
    entry.notes = notes.join('; ');
  }

  if (evaluation && context.archivedUnitReport) {
    entry.unitEvidence = {
      runner: context.unitConfig.runner,
      reportFormat: context.unitConfig.reportFormat,
      boundTests: evaluation.boundTests,
      passed: evaluation.passed,
      failed: evaluation.failed,
      skipped: evaluation.skipped,
      todo: evaluation.todo,
      reportPath: context.archivedUnitReport.fileName,
      reportSha256: context.archivedUnitReport.sha256,
    };
  }

  const coverage = evaluation?.coverage;
  if (coverage && context.archivedCoverage) {
    entry.coverage = {
      coverageFormat: context.unitConfig.coverageFormat,
      reportPath: context.archivedCoverage.fileName,
      reportSha256: context.archivedCoverage.sha256,
      sourceFiles: coverage.sourceFiles,
      matchedFiles: coverage.matchedFiles,
      linesPct: coverage.linesPct,
      branchesPct: coverage.branchesPct,
      thresholds: coverage.thresholds,
    };
  }

  return entry;
}

async function resolveCommitSha(cwd: string, options: EvidenceOptions): Promise<string> {
  const explicit = options.commitSha?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const git = options.git ?? new ExecGitClient();
  if (!(await git.isGitRepo(cwd))) {
    throw new ConfigError(
      'Unable to resolve commitSha outside a git repository; pass --commit-sha explicitly.',
    );
  }
  return git.getHeadSha(cwd);
}

export async function runEvidence(options: EvidenceOptions): Promise<EvidenceResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const git = options.git ?? new ExecGitClient();
  const realCwd = await realpath(cwd).catch(() => cwd);
  const inGitRepo = await git.isGitRepo(cwd).catch(() => false);
  const realRoot = inGitRepo
    ? await realpath(await git.getRepoRoot(cwd).catch(() => realCwd)).catch(() => realCwd)
    : realCwd;

  const config = await loadOptionalEvidenceConfig(cwd, options.configPath);
  const absSpecPath = path.resolve(cwd, options.specPath);

  let specRaw: string;
  try {
    specRaw = await readFile(absSpecPath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Unable to read spec file at ${absSpecPath}: ${message}`,
      { path: absSpecPath },
      { cause: err },
    );
  }

  const parsedSpec = parseSpecMarkdown(specRaw, absSpecPath);
  const commitSha = await resolveCommitSha(cwd, { ...options, git });

  let effectivePlaywrightPath: string | undefined;
  if (options.playwrightReportPath) {
    effectivePlaywrightPath = path.resolve(cwd, options.playwrightReportPath);
  } else if (config?.evidence.playwrightReportPath) {
    effectivePlaywrightPath = path.resolve(cwd, config.evidence.playwrightReportPath);
  } else {
    for (const candidate of AUTO_PLAYWRIGHT_REPORT_CANDIDATES) {
      const full = path.resolve(cwd, candidate);
      if (await isRegularFile(full)) {
        effectivePlaywrightPath = full;
        break;
      }
    }
  }

  let playwrightReportDir: string | undefined;
  let normalizedTests: PlaywrightReporterTestEntry[] = [];
  if (effectivePlaywrightPath) {
    playwrightReportDir = path.dirname(effectivePlaywrightPath);
    const payload = await readJsonFile(effectivePlaywrightPath, 'Playwright report');
    normalizedTests = parsePlaywrightReportPayload(payload, effectivePlaywrightPath);
  }

  let effectiveAxePath: string | undefined;
  if (options.axeReportPath) {
    effectiveAxePath = path.resolve(cwd, options.axeReportPath);
  } else if (config?.evidence.axeReportPath) {
    const candidate = path.resolve(cwd, config.evidence.axeReportPath);
    if (await isRegularFile(candidate)) {
      effectiveAxePath = candidate;
    }
  }

  let axeReport: ParsedAxeReport | undefined;
  if (effectiveAxePath) {
    const payload = await readJsonFile(effectiveAxePath, 'axe report');
    axeReport = parseAxeReportPayload(payload, effectiveAxePath);
  }

  const configuredOutputDir = options.outputDir ?? config?.evidence.outputDir;
  const outputDir = configuredOutputDir
    ? path.resolve(cwd, configuredOutputDir)
    : path.resolve(cwd, DEFAULT_OUTPUT_SUBDIR);
  await mkdir(outputDir, { recursive: true });

  const unitConfig: UnitEvidenceConfig = config?.evidence.unit ?? defaultUnitConfig();
  const logicAcs = parsedSpec.acceptanceCriteria.filter((ac) => ac.evidenceMode === 'logic');
  const unitNotes: string[] = [];
  let unitTestCases: NormalizedTestCase[] = [];
  let unitCoverage: NormalizedCoverage | undefined;
  let archivedUnitReport: { fileName: string; sha256: string } | undefined;
  let archivedCoverage: { fileName: string; sha256: string } | undefined;
  const logicEvaluations = new Map<string, UnitAcEvaluation>();

  if (logicAcs.length > 0) {
    const unitReportPath = await resolveOptionalReportPath(
      cwd,
      options.unitReportPath,
      unitConfig.reportPath,
      defaultUnitReportCandidates(unitConfig.reportFormat),
    );
    const unitArchiveName = archivedUnitReportName(unitConfig.reportFormat);

    if (unitConfig.reportFormat === 'custom') {
      unitNotes.push(
        'evidence.unit.reportFormat is "custom", which is not machine-parseable by copilot-deliver',
      );
    } else if (!unitReportPath) {
      unitNotes.push('No unit test report was found for the logic acceptance criteria');
    } else {
      const rawUnitReport = await readFile(unitReportPath, 'utf8').catch(() => null);
      if (rawUnitReport === null) {
        unitNotes.push(`Unable to read the unit test report at ${unitReportPath}`);
      } else {
        try {
          unitTestCases = getUnitTestReportAdapter(unitConfig.reportFormat).parseTests(
            rawUnitReport,
            unitReportPath,
          );
          if (unitArchiveName) {
            archivedUnitReport = await archiveArtifact(unitReportPath, outputDir, unitArchiveName);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          unitNotes.push(`Unable to parse the unit test report at ${unitReportPath}: ${message}`);
        }
      }
    }

    if (unitConfig.coverageFormat === 'none') {
      unitNotes.push('evidence.unit.coverageFormat is "none"; no coverage evidence is available');
    } else {
      const coverageReportPath = await resolveOptionalReportPath(
        cwd,
        options.coverageReportPath,
        unitConfig.coverageReportPath,
        defaultCoverageReportCandidates(unitConfig.coverageFormat),
      );
      if (!coverageReportPath) {
        unitNotes.push('No coverage report was found for the logic acceptance criteria');
      } else {
        const rawCoverage = await readFile(coverageReportPath, 'utf8').catch(() => null);
        if (rawCoverage === null) {
          unitNotes.push(`Unable to read the coverage report at ${coverageReportPath}`);
        } else {
          const coverageArchiveName = archivedCoverageReportName(unitConfig.coverageFormat);
          if (coverageArchiveName) {
            archivedCoverage = await archiveArtifact(
              coverageReportPath,
              outputDir,
              coverageArchiveName,
            );
          }
          try {
            const parsedCoverage = getUnitCoverageAdapter(unitConfig.coverageFormat).parseCoverage(
              rawCoverage,
              coverageReportPath,
            );
            if (parsedCoverage) {
              unitCoverage = relativizeCoverageKeys(parsedCoverage, realRoot);
            } else {
              unitNotes.push(
                `The coverage report at ${coverageReportPath} contains no usable data`,
              );
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            unitNotes.push(`Unable to parse the coverage report at ${coverageReportPath}: ${message}`);
          }
        }
      }
    }

    const onlyFiles = await detectOnlyTestFiles(unitTestCases, realRoot);
    for (const evaluation of evaluateLogicAc({
      acs: logicAcs,
      testCases: unitTestCases,
      coverage: unitCoverage,
      coverageThresholds: unitConfig.coverageThresholds,
      defaultSourceFiles: unitConfig.defaultSourceFiles,
      onlyFiles,
    })) {
      logicEvaluations.set(evaluation.id, evaluation);
    }
  }

  const workingTreeChanges = await collectWorkingTreeChanges(git, cwd);

  const entries: EvidenceAcEntry[] = [];
  for (const ac of parsedSpec.acceptanceCriteria) {
    if (ac.evidenceMode === 'logic') {
      const boundFiles = [
        ...new Set(
          unitTestCases
            .filter((testCase) => extractAcIds(testCase.fullName).includes(ac.id))
            .map((testCase) => testCase.file)
            .filter((file): file is string => typeof file === 'string' && file.length > 0),
        ),
      ];
      const staleTestFiles =
        workingTreeChanges !== undefined && boundFiles.length > 0
          ? boundFiles.filter(
              (file) =>
                !testFileCandidates(file, realRoot).some((candidate) =>
                  workingTreeChanges.has(candidate),
                ),
            )
          : [];
      entries.push(
        buildLogicEntry(ac, logicEvaluations.get(ac.id), {
          unitConfig,
          unitNotes,
          archivedUnitReport,
          archivedCoverage,
          staleTestFiles,
        }),
      );
      continue;
    }
    const mappedTests = normalizedTests.filter((test) => test.acIds.includes(ac.id));
    const uniqueTestNames = [...new Set(mappedTests.map((t) => t.fullTitle || t.title))];
    const screenshots: EvidenceAcEntry['screenshots'] = [];
    const notes: string[] = [];

    let hasTestFailure = false;
    let hasMissingScreenshot = false;
    let hasAxeReadError = false;
    let axeCount = 0;
    let sawAxeSource = false;

    const mappedRoutes = new Set<string>();
    for (const test of mappedTests) {
      if (test.status !== 'passed') {
        hasTestFailure = true;
        notes.push(`Test "${test.fullTitle || test.title}" ended with status "${test.status}"`);
      }
      if (test.route) {
        mappedRoutes.add(test.route);
      }

      for (const image of test.images) {
        const resolved = await resolveArtifactPath(
          image.path,
          cwd,
          realRoot,
          playwrightReportDir,
          true,
        );
        if (!resolved.ok) {
          hasMissingScreenshot = true;
          notes.push(
            resolved.reason.startsWith('Missing artifact:')
              ? `Missing screenshot: ${image.path}`
              : resolved.reason,
          );
          continue;
        }
        const bytes = await readFile(resolved.realPath);
        const shot: EvidenceAcEntry['screenshots'][number] = {
          path: resolved.relPath,
          sha256: computeSha256(bytes),
        };
        if (test.viewport) {
          shot.viewport = test.viewport;
        }
        if (test.state) {
          shot.state = test.state;
        }
        screenshots.push(shot);
      }

      for (const axeAttachment of test.axe) {
        if (axeAttachment.violationCount !== undefined) {
          sawAxeSource = true;
          axeCount += axeAttachment.violationCount;
        } else if (Array.isArray(axeAttachment.violations)) {
          sawAxeSource = true;
          axeCount += axeAttachment.violations.length;
        } else if (axeAttachment.path) {
          const resolvedAxe = await resolveArtifactPath(
            axeAttachment.path,
            cwd,
            realRoot,
            playwrightReportDir,
            false,
          );
          if (!resolvedAxe.ok) {
            hasAxeReadError = true;
            notes.push(
              resolvedAxe.reason.startsWith('Missing artifact:')
                ? `Missing axe attachment: ${axeAttachment.path}`
                : resolvedAxe.reason,
            );
            continue;
          }
          const axePayload = await readJsonFile(resolvedAxe.realPath, 'axe attachment');
          const parsedBody =
            typeof axePayload === 'object' && axePayload !== null
              ? parseAxeAttachmentBody(axePayload as Record<string, unknown>)
              : undefined;
          if (parsedBody?.violationCount !== undefined) {
            sawAxeSource = true;
            axeCount += parsedBody.violationCount;
          } else {
            hasAxeReadError = true;
            notes.push(`Invalid axe attachment format: ${axeAttachment.path}`);
          }
        }
      }
    }

    if (axeReport) {
      const byAcCount = axeReport.byAc.get(ac.id);
      if (byAcCount !== undefined) {
        sawAxeSource = true;
        axeCount += byAcCount;
      }

      for (const item of axeReport.reports) {
        if (item.acId === ac.id || (item.route !== undefined && mappedRoutes.has(item.route))) {
          sawAxeSource = true;
          axeCount += item.violations;
        }
      }

      if (axeReport.globalViolations !== undefined && mappedTests.length > 0) {
        sawAxeSource = true;
        axeCount += axeReport.globalViolations;
      }
    }

    if (sawAxeSource && axeCount > 0) {
      notes.push(`Axe reported ${axeCount} violation(s)`);
    }

    let status: EvidenceAcStatus;
    if (mappedTests.length === 0) {
      status = 'unverified';
      notes.push('No mapped test found for acceptance criterion');
    } else if (hasTestFailure || hasMissingScreenshot || hasAxeReadError || (sawAxeSource && axeCount > 0)) {
      status = 'failed';
    } else {
      status = 'verified';
    }

    const entry: EvidenceAcEntry = {
      id: ac.id,
      description: ac.description,
      status,
      tests: uniqueTestNames,
      screenshots,
      evidenceMode: 'ui',
    };
    if (sawAxeSource) {
      entry.axeViolations = axeCount;
    }
    if (notes.length > 0) {
      entry.notes = notes.join('; ');
    }
    entries.push(entry);
  }

  const summary = {
    total: entries.length,
    verified: entries.filter((e) => e.status === 'verified').length,
    failed: entries.filter((e) => e.status === 'failed').length,
    unverified: entries.filter((e) => e.status === 'unverified').length,
  };

  const manifestUnitEvidence = archivedUnitReport
    ? {
        runner: unitConfig.runner,
        reportFormat: unitConfig.reportFormat,
        ...(unitConfig.reportCommand ? { reportCommand: unitConfig.reportCommand } : {}),
        coverageFormat: unitConfig.coverageFormat,
        reportPath: archivedUnitReport.fileName,
        reportSha256: archivedUnitReport.sha256,
        ...(archivedCoverage
          ? {
              coverageReportPath: archivedCoverage.fileName,
              coverageSha256: archivedCoverage.sha256,
            }
          : {}),
      }
    : undefined;

  const manifest: EvidenceManifest = EvidenceManifestSchema.parse({
    version: 1,
    specPath: formatRelativeOrAbsolute(cwd, absSpecPath),
    specSlug: parsedSpec.slug,
    specSha256: computeSha256(Buffer.from(specRaw, 'utf8')),
    commitSha,
    generatedAt: new Date().toISOString(),
    entries,
    summary,
    ...(manifestUnitEvidence ? { unitEvidence: manifestUnitEvidence } : {}),
  });

  const markdownTable = renderEvidenceMarkdownTable(manifest.entries);

  const manifestPath = path.join(outputDir, 'evidence.json');
  const markdownPath = path.join(outputDir, 'pr-evidence-table.md');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(markdownPath, markdownTable, 'utf8');

  return {
    ok: manifest.summary.failed === 0 && manifest.summary.unverified === 0,
    manifestPath,
    markdownTable,
    manifest,
  };
}

export type {
  EvidenceAcEntry,
  EvidenceAcStatus,
  EvidenceIntegrityResult,
  EvidenceManifest,
  EvidenceOptions,
  EvidenceResult,
} from './schema.js';
export {
  EvidenceAcEntrySchema,
  EvidenceAcStatusSchema,
  EvidenceCoverageSchema,
  EvidenceManifestSchema,
  EvidenceManifestUnitEvidenceSchema,
  EvidenceModeSchema,
  EvidenceScreenshotSchema,
  EvidenceUnitEvidenceSchema,
} from './schema.js';
export { renderEvidenceMarkdownTable } from './markdown.js';
export {
  checkEvidenceManifest,
  resolveEvidenceManifestPath,
  verifyEvidenceIntegrity,
} from './integrity.js';
