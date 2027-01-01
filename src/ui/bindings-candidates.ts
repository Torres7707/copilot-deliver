import path from 'node:path';
import { extractAcIds } from '../core/spec-parser.js';
import type { ParsedPlaywrightReport } from '../evidence/playwright-parser.js';
import type {
  PlaywrightReporterTestEntry,
  PlaywrightTestStatus,
} from '../evidence/playwright-reporter.js';
import type {
  EvidenceBindingReasonCode,
  EvidenceBoundTest,
  EvidenceTestFailure,
} from '../evidence/schema.js';
import type {
  CandidateContext,
  CandidateEvaluation,
  EvidenceBindingExpectation,
  EvidenceFailureAssertion,
  EvidenceTestBindingMetadata,
  MappingIndex,
} from './bindings-types.js';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function addReason(
  list: EvidenceBindingReasonCode[],
  code: EvidenceBindingReasonCode,
): void {
  if (!list.includes(code)) {
    list.push(code);
  }
}

export function normalizeRepoPath(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (trimmed.length === 0 || path.posix.isAbsolute(trimmed) || /^[A-Za-z]:\//.test(trimmed)) {
    return undefined;
  }
  const normalized = path.posix.normalize(trimmed);
  if (
    normalized.length === 0 ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function normalizeAcIds(ids: readonly string[]): string[] {
  return extractAcIds(ids.join(' '));
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value) => b.includes(value));
}

export function toDocument(
  report: ParsedPlaywrightReport | readonly PlaywrightReporterTestEntry[],
): ParsedPlaywrightReport {
  if (Array.isArray(report)) {
    return {
      format: 'copilot-reporter',
      legacy: true,
      metadata: {},
      tests: [...report],
    };
  }
  return report as ParsedPlaywrightReport;
}

export function checkReportOwnership(
  doc: ParsedPlaywrightReport,
  expectation: EvidenceBindingExpectation,
): EvidenceBindingReasonCode[] {
  const reasons: EvidenceBindingReasonCode[] = [];
  const meta = doc.metadata;
  if (doc.legacy) {
    addReason(reasons, 'LEGACY_REPORT_SCHEMA');
  }
  if (meta.runId === undefined) {
    addReason(reasons, 'MISSING_EXECUTION_IDENTITY');
  } else if (meta.runId !== expectation.runId) {
    addReason(reasons, 'STALE_RUN');
  }
  if (meta.round === undefined) {
    addReason(reasons, 'MISSING_ROUND');
  } else if (meta.round !== expectation.round) {
    addReason(reasons, 'STALE_ROUND');
  }
  if (meta.commitSha === undefined) {
    addReason(reasons, 'MISSING_EXECUTION_IDENTITY');
  } else if (meta.commitSha !== expectation.commitSha) {
    addReason(reasons, 'STALE_COMMIT');
  }
  if (expectation.baseSha !== undefined) {
    if (meta.baseSha === undefined) {
      addReason(reasons, 'MISSING_EXECUTION_IDENTITY');
    } else if (meta.baseSha !== expectation.baseSha) {
      addReason(reasons, 'STALE_BASE');
    }
  }
  if (expectation.treeSha !== undefined) {
    if (meta.treeSha === undefined) {
      addReason(reasons, 'MISSING_TREE');
    } else if (meta.treeSha !== expectation.treeSha) {
      addReason(reasons, 'STALE_TREE');
    }
  }
  const expectedReportSpecPath = normalizeRepoPath(expectation.specPath);
  if (meta.specPath === undefined) {
    addReason(reasons, 'MISSING_SPEC_BINDING');
  } else {
    const reportSpecPath = normalizeRepoPath(meta.specPath);
    if (reportSpecPath === undefined || reportSpecPath !== expectedReportSpecPath) {
      addReason(reasons, 'SPEC_MISMATCH');
    }
  }
  if (meta.specSha256 === undefined) {
    addReason(reasons, 'SPEC_DIGEST_MISSING');
  } else if (meta.specSha256 !== expectation.specSha256) {
    addReason(reasons, 'SPEC_MISMATCH');
  }
  if (expectation.configSha256 !== undefined) {
    if (meta.configSha256 === undefined) {
      addReason(reasons, 'CONFIG_DIGEST_MISSING');
    } else if (
      !SHA256_PATTERN.test(meta.configSha256) ||
      meta.configSha256 !== expectation.configSha256
    ) {
      addReason(reasons, 'CONFIG_MISMATCH');
    }
  }
  if (expectation.mode !== undefined && meta.mode !== undefined && meta.mode !== expectation.mode) {
    addReason(reasons, 'MODE_MISMATCH');
  }
  if (expectation.roundStartedAt !== undefined) {
    if (meta.generatedAt === undefined) {
      addReason(reasons, 'MISSING_REPORT_TIME');
    } else {
      const generated = Date.parse(meta.generatedAt);
      const started = Date.parse(expectation.roundStartedAt);
      if (!Number.isFinite(generated) || !Number.isFinite(started)) {
        addReason(reasons, 'INVALID_REPORT_TIME');
      } else if (generated < started) {
        addReason(reasons, 'STALE_REPORT_TIME');
      }
    }
  }
  return reasons;
}

function keyOf(
  file: string | undefined,
  testId: string | undefined,
  projectName: string | undefined,
): string | undefined {
  if (file === undefined || testId === undefined || projectName === undefined) {
    return undefined;
  }
  return `${file}|${testId}|${projectName}`;
}

export function buildMappingIndex(expectation: EvidenceBindingExpectation): MappingIndex {
  const byKey = new Map<string, EvidenceTestBindingMetadata>();
  for (const mapping of expectation.bindings ?? []) {
    const file = normalizeRepoPath(mapping.file);
    const key = keyOf(file, mapping.testId.trim(), mapping.projectName.trim());
    if (key !== undefined) {
      byKey.set(key, mapping);
    }
  }
  return { byKey };
}

function attemptOf(test: PlaywrightReporterTestEntry): number | undefined {
  if (typeof test.attempt === 'number' && Number.isInteger(test.attempt) && test.attempt >= 1) {
    return test.attempt;
  }
  if (typeof test.retry === 'number' && Number.isInteger(test.retry) && test.retry >= 0) {
    return test.retry + 1;
  }
  return undefined;
}

export function evaluateCandidate(
  test: PlaywrightReporterTestEntry,
  context: CandidateContext,
): CandidateEvaluation | undefined {
  const { expectation, expectedSpecPath, mappingIndex, ac } = context;
  const file = normalizeRepoPath(test.file);
  const testId = typeof test.testId === 'string' ? test.testId.trim() : '';
  const projectName = typeof test.projectName === 'string' ? test.projectName.trim() : '';
  const identityKey = keyOf(
    file,
    testId.length > 0 ? testId : undefined,
    projectName.length > 0 ? projectName : undefined,
  );
  const mapping = identityKey !== undefined ? mappingIndex.byKey.get(identityKey) : undefined;

  const inlineAcIds = Array.isArray(test.explicitAcIds) ? normalizeAcIds(test.explicitAcIds) : [];
  let effectiveAcIds = inlineAcIds;
  const reasons: EvidenceBindingReasonCode[] = [];
  let effectiveSpecPath: string | undefined;
  let effectiveSpecSha = test.specSha256;

  if (mapping !== undefined) {
    const mappingAcIds = normalizeAcIds(mapping.acIds);
    const mappingSpecPath = normalizeRepoPath(mapping.specPath);
    const mappingSha = mapping.specSha256;
    const inlineSpecPath =
      test.specPath !== undefined ? normalizeRepoPath(test.specPath) : undefined;
    const conflict =
      (inlineAcIds.length > 0 && !sameStringSet(inlineAcIds, mappingAcIds)) ||
      (test.specPath !== undefined && inlineSpecPath !== mappingSpecPath) ||
      (test.specSha256 !== undefined && test.specSha256 !== mappingSha);
    if (conflict) {
      addReason(reasons, 'BINDING_CONFLICT');
    }
    effectiveAcIds = mappingAcIds;
    effectiveSpecPath = mappingSpecPath;
    effectiveSpecSha = mappingSha;
  } else {
    effectiveSpecPath =
      test.specPath !== undefined ? normalizeRepoPath(test.specPath) : undefined;
  }

  const declaredForAc = effectiveAcIds.includes(ac.id);
  const legacyHit = test.acIds.includes(ac.id);
  if (!declaredForAc) {
    if (legacyHit) {
      addReason(reasons, 'TITLE_ONLY_AC');
      return {
        reasons,
        test,
        ...(identityKey !== undefined ? { identityKey } : {}),
      };
    }
    return undefined;
  }

  if (test.file === undefined) {
    addReason(reasons, 'MISSING_FILE');
  } else if (file === undefined) {
    addReason(reasons, 'INVALID_FILE');
  }
  if (test.location === undefined) {
    addReason(reasons, 'MISSING_LOCATION');
  }
  if (testId.length === 0) {
    addReason(reasons, 'MISSING_CASE_ID');
  }
  if (projectName.length === 0) {
    addReason(reasons, 'MISSING_PROJECT');
  }
  if (test.mode === undefined) {
    addReason(reasons, 'MISSING_MODE');
  } else if (test.mode !== ac.mode) {
    addReason(reasons, 'MODE_MISMATCH');
  }
  if (effectiveSpecPath === undefined) {
    addReason(
      reasons,
      test.specPath === undefined && mapping === undefined
        ? 'MISSING_SPEC_BINDING'
        : 'SPEC_MISMATCH',
    );
  } else if (expectedSpecPath === undefined || effectiveSpecPath !== expectedSpecPath) {
    addReason(reasons, 'SPEC_MISMATCH');
  }
  if (effectiveSpecSha === undefined || effectiveSpecSha.length === 0) {
    addReason(reasons, 'SPEC_DIGEST_MISSING');
  } else if (!SHA256_PATTERN.test(effectiveSpecSha) || effectiveSpecSha !== expectation.specSha256) {
    addReason(reasons, 'SPEC_MISMATCH');
  }

  if (ac.mode === 'ui') {
    if (test.viewport === undefined || test.viewport.length === 0) {
      addReason(reasons, 'MISSING_VIEWPORT');
    } else {
      if (test.viewportSource !== 'project_config') {
        addReason(reasons, 'VIEWPORT_SOURCE_ANNOTATION');
      }
      if (
        expectation.requiredViewports !== undefined &&
        expectation.requiredViewports.length > 0 &&
        !expectation.requiredViewports.includes(test.viewport)
      ) {
        addReason(reasons, 'VIEWPORT_NOT_ALLOWED');
      }
    }
    if (test.state === undefined || test.state.length === 0) {
      addReason(reasons, 'MISSING_STATE');
    }
  }

  const attempt = attemptOf(test);
  if (reasons.length > 0) {
    return {
      reasons,
      test,
      ...(identityKey !== undefined ? { identityKey } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
    };
  }

  const failures: EvidenceTestFailure[] = (test.failures ?? []).map((failure) => ({
    message: failure.message,
    ...(failure.location !== undefined ? { location: failure.location } : {}),
    ...(failure.expected !== undefined ? { expected: failure.expected } : {}),
    ...(failure.actual !== undefined ? { actual: failure.actual } : {}),
  }));
  const testWarnings: EvidenceBindingReasonCode[] = [];
  if (
    (test.status === 'failed' || test.status === 'timedOut') &&
    (failures.length === 0 || failures.some((failure) => failure.location === undefined))
  ) {
    addReason(testWarnings, 'FAILURE_LOCATION_MISSING');
  }

  const boundTest: EvidenceBoundTest = {
    acId: ac.id,
    specPath: expectation.specPath,
    specSha256: expectation.specSha256,
    testId,
    file: file as string,
    ...(test.location !== undefined ? { location: test.location } : {}),
    projectName,
    ...(test.viewport !== undefined ? { viewport: test.viewport } : {}),
    ...(test.viewportSource !== undefined ? { viewportSource: test.viewportSource } : {}),
    ...(test.state !== undefined ? { state: test.state } : {}),
    mode: ac.mode,
    status: test.status,
    title: test.title,
    fullTitle: test.fullTitle,
    failures,
    reasonCodes: testWarnings,
    owned: true,
    ...(test.retry !== undefined ? { retry: test.retry } : {}),
    ...(test.attempt !== undefined ? { attempt: test.attempt } : {}),
  };
  return {
    boundTest,
    reasons: [],
    test,
    ...(identityKey !== undefined ? { identityKey } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
  };
}

export function buildFailureAssertions(
  tests: readonly EvidenceBoundTest[],
): EvidenceFailureAssertion[] {
  const assertions: EvidenceFailureAssertion[] = [];
  for (const test of tests) {
    for (const failure of test.failures) {
      assertions.push({
        testId: test.testId,
        file: test.file,
        title: test.title,
        message: failure.message,
        ...(failure.location !== undefined ? { location: failure.location } : {}),
        ...(failure.expected !== undefined ? { expected: failure.expected } : {}),
        ...(failure.actual !== undefined ? { actual: failure.actual } : {}),
      });
    }
  }
  return assertions;
}

export type { PlaywrightTestStatus };
