import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DeliverConfig } from '../core/config.js';
import { type AcceptanceCriterion, type ParsedSpec } from '../core/spec-parser.js';
import { computeSha256 } from '../evidence/helpers.js';
import {
  addStrictReason,
  type StrictEvidenceAcEntry,
  type StrictEvidenceReasonCode,
  type StrictEvidenceScreenshot,
} from './evidence-manifest.js';
import {
  parseAxeAttachmentBody,
  type PlaywrightReporterTestEntry,
} from '../evidence/playwright-reporter.js';
import {
  parseAxeReportPayload,
  resolveArtifactPath,
  type ParsedAxeReport,
  type ParsedPlaywrightReport,
} from '../evidence/playwright-parser.js';
import { evaluateStrictLogicAc, loadLogicInputs } from './evidence-logic.js';
import { assertFreshReportPath, copyArchivedArtifact } from './evidence-archive.js';
import type { EvidenceBindingResult } from './bindings.js';
import type { EvidenceBoundTest } from '../evidence/schema.js';
import { normalizeRepoPath } from './bindings-mapping.js';

export interface StrictEvaluateInput {
  cwd: string;
  realRoot: string;
  roundDir: string;
  outputDir: string;
  specPath: string;
  spec: ParsedSpec;
  report: ParsedPlaywrightReport;
  reportPath: string;
  reportDir: string;
  binding: EvidenceBindingResult;
  roundStartedAt?: string;
  config: DeliverConfig;
  viewports: readonly string[];
  requireAxe: boolean;
  unitReportPath?: string;
  coverageReportPath?: string;
  axeReportPath?: string;
  /** true while sealing a new round; false while re-verifying an existing sealed round. */
  archiveAttachments: boolean;
}

interface AttachmentResult {
  relPath: string;
  sha256: string;
  bytes: Buffer;
}

function rawTestKey(test: {
  file?: string;
  testId?: string;
  projectName?: string;
  attempt?: number;
  retry?: number;
}): string {
  const attempt = test.attempt ?? (typeof test.retry === 'number' ? test.retry + 1 : undefined);
  return [
    normalizeRepoPath(test.file) ?? '',
    test.testId ?? '',
    test.projectName ?? '',
    attempt === undefined ? '' : String(attempt),
  ].join('|');
}

function boundTestKey(test: EvidenceBoundTest): string {
  return [
    normalizeRepoPath(test.file) ?? '',
    test.testId,
    test.projectName,
    test.attempt === undefined ? '' : String(test.attempt),
  ].join('|');
}

async function attachment(input: {
  sourcePath: string;
  fileName: string;
  requireImageExtension: boolean;
  ctx: StrictEvaluateInput;
}): Promise<AttachmentResult> {
  const { ctx } = input;
  const resolved = await resolveArtifactPath(
    input.sourcePath,
    ctx.cwd,
    ctx.realRoot,
    ctx.reportDir,
    input.requireImageExtension,
  );
  if (!resolved.ok) {
    throw new Error(resolved.reason);
  }
  const safeName = path.basename(input.fileName).replace(/[^A-Za-z0-9._-]/g, '_');
  const bytes = await readFile(resolved.realPath);
  const sha256 = computeSha256(bytes);
  const relPath = path.posix.join('attachments', sha256.slice(0, 16) + '-' + safeName);
  if (ctx.archiveAttachments) {
    return copyArchivedArtifact({
      sourcePath: resolved.realPath,
      roundDir: ctx.roundDir,
      realRoot: ctx.realRoot,
      fileName: input.fileName,
    });
  }
  const archivedBytes = await readFile(path.join(ctx.roundDir, relPath));
  if (computeSha256(archivedBytes) !== sha256) {
    throw new Error(`Archived attachment sha256 mismatch: ${relPath}`);
  }
  return { relPath, sha256, bytes: archivedBytes };
}

interface AxeSnapshot {
  sawSource: boolean;
  violations: number;
  notes: string[];
  failed: boolean;
}

async function collectAxeForTest(
  test: PlaywrightReporterTestEntry,
  ctx: StrictEvaluateInput,
): Promise<AxeSnapshot> {
  const snapshot: AxeSnapshot = { sawSource: false, violations: 0, notes: [], failed: false };
  for (const item of test.axe) {
    if (item.violationCount !== undefined) {
      snapshot.sawSource = true;
      snapshot.violations += item.violationCount;
    } else if (Array.isArray(item.violations)) {
      snapshot.sawSource = true;
      snapshot.violations += item.violations.length;
    } else if (item.path) {
      try {
        const file = await attachment({
          sourcePath: item.path,
          fileName: path.basename(item.path),
          requireImageExtension: false,
          ctx,
        });
        const payload = JSON.parse(file.bytes.toString('utf8')) as unknown;
        const parsed =
          typeof payload === 'object' && payload !== null
            ? parseAxeAttachmentBody(payload as Record<string, unknown>)
            : undefined;
        if (parsed?.violationCount === undefined) {
          snapshot.failed = true;
          snapshot.notes.push(`Invalid axe attachment format: ${item.path}`);
        } else {
          snapshot.sawSource = true;
          snapshot.violations += parsed.violationCount;
        }
      } catch (err) {
        snapshot.failed = true;
        snapshot.notes.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  return snapshot;
}

function emptyEntry(
  ac: AcceptanceCriterion,
  reasonCodes: StrictEvidenceReasonCode[],
  notes: string[],
): StrictEvidenceAcEntry {
  return {
    id: ac.id,
    description: ac.description,
    evidenceMode: ac.evidenceMode,
    status: 'unverified',
    reasonCodes,
    notes,
    screenshots: [],
    viewports: [],
    axeViolations: 0,
    axeVerified: false,
  };
}

async function evaluateStrictUiAc(
  ac: AcceptanceCriterion,
  ctx: StrictEvaluateInput,
  rawTests: Map<string, PlaywrightReporterTestEntry>,
  externalAxe?: ParsedAxeReport,
): Promise<StrictEvidenceAcEntry> {
  const reasons: StrictEvidenceReasonCode[] = [];
  const notes: string[] = [];
  const binding = ctx.binding.acs[ac.id];
  if (!ctx.binding.owned) {
    for (const code of ctx.binding.reasonCodes) addStrictReason(reasons, code);
  }
  if (binding === undefined) {
    addStrictReason(reasons, 'NO_BOUND_TEST');
    return emptyEntry(ac, reasons, ['No strict binding result for this acceptance criterion']);
  }
  for (const code of binding.reasonCodes) addStrictReason(reasons, code);

  const screenshots: StrictEvidenceScreenshot[] = [];
  const viewports = new Set<string>();
  let axeViolations = 0;
  let sawAxeSource = false;
  let failed = false;
  let incomplete = reasons.length > 0;

  if (binding.status !== 'bound' || binding.tests.length === 0) {
    return { ...emptyEntry(ac, reasons, notes), testBindings: binding.tests, screenshots };
  }
  if (!binding.allPassed) {
    failed = true;
    notes.push('One or more bound tests did not pass');
  }

  for (const bound of binding.tests) {
    const raw = rawTests.get(boundTestKey(bound));
    if (raw === undefined) {
      failed = true;
      addStrictReason(reasons, 'UNABLE_TO_READ_ARTIFACT');
      notes.push(`Missing raw test entry for case ${bound.testId}`);
      continue;
    }
    if (bound.status !== 'passed') failed = true;
    if (bound.viewport === undefined) {
      incomplete = true;
      addStrictReason(reasons, 'MISSING_VIEWPORT');
    }
    if (bound.state === undefined) {
      incomplete = true;
      addStrictReason(reasons, 'MISSING_STATE');
    }
    if (raw.images.length === 0) {
      incomplete = true;
      addStrictReason(reasons, 'MISSING_SCREENSHOT');
      notes.push(`No screenshot attachment for case ${bound.testId}`);
    }
    for (const image of raw.images) {
      try {
        const file = await attachment({
          sourcePath: image.path,
          fileName: path.basename(image.path),
          requireImageExtension: true,
          ctx,
        });
        screenshots.push({
          path: file.relPath,
          sha256: file.sha256,
          viewport: bound.viewport ?? '',
          state: bound.state ?? '',
          testId: bound.testId,
          sourcePath: image.path,
        });
        if (bound.viewport !== undefined) viewports.add(bound.viewport);
      } catch (err) {
        failed = true;
        addStrictReason(reasons, 'UNABLE_TO_READ_ARTIFACT');
        notes.push(err instanceof Error ? err.message : String(err));
      }
    }
    const axe = await collectAxeForTest(raw, ctx);
    if (axe.sawSource) sawAxeSource = true;
    axeViolations += axe.violations;
    notes.push(...axe.notes);
    if (axe.failed || axe.violations > 0) failed = true;
  }

  if (externalAxe !== undefined) {
    const byAc = externalAxe.byAc.get(ac.id);
    if (byAc !== undefined || externalAxe.globalViolations !== undefined) {
      sawAxeSource = true;
      axeViolations += byAc ?? 0;
    }
    if (externalAxe.globalViolations !== undefined) {
      axeViolations += externalAxe.globalViolations;
    }
  }
  for (const required of ctx.viewports) {
    if (!viewports.has(required)) {
      incomplete = true;
      addStrictReason(reasons, 'MISSING_VIEWPORT_COVERAGE');
      notes.push(`No screenshot for required viewport ${required}`);
    }
  }
  if (ctx.requireAxe && !sawAxeSource) {
    incomplete = true;
    addStrictReason(reasons, 'MISSING_REQUIRED_AXE');
  }
  if (sawAxeSource && axeViolations > 0) {
    failed = true;
    addStrictReason(reasons, 'AXE_VIOLATIONS');
  }
  if (binding.tests.some((test) => test.mode !== ac.evidenceMode)) {
    addStrictReason(reasons, 'MIXED_MODE_EVIDENCE');
    failed = true;
  }

  return {
    id: ac.id,
    description: ac.description,
    evidenceMode: ac.evidenceMode,
    status: failed ? 'failed' : incomplete ? 'unverified' : 'verified',
    reasonCodes: reasons,
    notes,
    testBindings: binding.tests,
    screenshots,
    viewports: [...viewports],
    axeViolations,
    axeVerified: sawAxeSource,
  };
}

/** Re-derives every strict AC entry from the v2 report, archived attachments, spec and frozen config. */
export async function evaluateStrictEntries(
  ctx: StrictEvaluateInput,
): Promise<StrictEvidenceAcEntry[]> {
  assertFreshReportPath(ctx.reportPath, ctx.outputDir, ctx.realRoot);
  const rawTests = new Map<string, PlaywrightReporterTestEntry>();
  for (const test of ctx.report.tests) {
    rawTests.set(rawTestKey(test), test);
  }
  const logicContext = {
    realRoot: ctx.realRoot,
    config: ctx.config,
    report: ctx.report,
    ...(ctx.unitReportPath !== undefined ? { unitReportPath: ctx.unitReportPath } : {}),
    ...(ctx.coverageReportPath !== undefined ? { coverageReportPath: ctx.coverageReportPath } : {}),
  };
  const logic = await loadLogicInputs(logicContext);
  let timingProblem = false;
  if (ctx.roundStartedAt !== undefined) {
    const reportStarted = Date.parse(ctx.report.metadata.startedAt ?? '');
    const reportGenerated = Date.parse(ctx.report.metadata.generatedAt ?? '');
    const roundStarted = Date.parse(ctx.roundStartedAt);
    timingProblem = reportStarted < roundStarted || reportGenerated < reportStarted;
  }
  let externalAxe: ParsedAxeReport | undefined;
  if (ctx.axeReportPath !== undefined) {
    externalAxe = parseAxeReportPayload(
      JSON.parse(await readFile(ctx.axeReportPath, 'utf8')) as unknown,
      ctx.axeReportPath,
    );
  }
  const unitConfig = ctx.config.evidence.unit;
  let unitArchive: AttachmentResult | undefined;
  if (ctx.unitReportPath !== undefined) {
    try {
      unitArchive = await attachment({
        sourcePath: ctx.unitReportPath,
        fileName: `unit-results.${unitConfig.reportFormat === 'junit' ? 'xml' : 'json'}`,
        requireImageExtension: false,
        ctx,
      });
    } catch {
      unitArchive = undefined;
    }
  }
  let coverageArchive: AttachmentResult | undefined;
  if (ctx.coverageReportPath !== undefined) {
    try {
      coverageArchive = await attachment({
        sourcePath: ctx.coverageReportPath,
        fileName: 'coverage-summary.json',
        requireImageExtension: false,
        ctx,
      });
    } catch {
      coverageArchive = undefined;
    }
  }

  const entries: StrictEvidenceAcEntry[] = [];
  for (const ac of ctx.spec.acceptanceCriteria) {
    const entry =
      ac.evidenceMode === 'logic'
        ? await evaluateStrictLogicAc(ac, logicContext, logic, unitArchive, coverageArchive)
        : await evaluateStrictUiAc(ac, ctx, rawTests, externalAxe);
    if (timingProblem) {
      addStrictReason(entry.reasonCodes, 'STALE_REPORT_STARTED_AT');
      entry.status = 'unverified';
    }
    entries.push(entry);
  }
  return entries;
}
