import type { ParsedPlaywrightReport } from '../evidence/playwright-parser.js';
import { extractAcIds } from '../core/spec-parser.js';
import type {
  PlaywrightReporterTestEntry,
  PlaywrightTestStatus,
} from '../evidence/playwright-reporter.js';
import { hasAmbiguousBindingAnnotations } from '../evidence/playwright-reporter-provenance.js';
import type {
  EvidenceBindingReasonCode,
  EvidenceBoundTest,
  EvidenceTestFailure,
} from '../evidence/schema.js';
import {
  keyOf,
  normalizeAcIds,
  normalizeRepoPath,
  sameStringSet,
} from './bindings-mapping.js';
import type {
  AttemptIdentityGroup,
  CandidateContext,
  CandidateEvaluation,
  EvidenceBindingExpectation,
  EvidenceFailureAssertion,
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
    const roundStarted = Date.parse(expectation.roundStartedAt);
    if (!Number.isFinite(roundStarted)) {
      addReason(reasons, 'INVALID_ROUND_STARTED_AT');
    } else {
      let reportStarted: number | undefined;
      if (meta.startedAt === undefined) {
        addReason(reasons, 'MISSING_REPORT_STARTED_AT');
      } else {
        reportStarted = Date.parse(meta.startedAt);
        if (!Number.isFinite(reportStarted)) {
          addReason(reasons, 'INVALID_REPORT_STARTED_AT');
        } else if (reportStarted < roundStarted) {
          addReason(reasons, 'STALE_REPORT_STARTED_AT');
        }
      }
      if (meta.generatedAt === undefined) {
        addReason(reasons, 'MISSING_REPORT_TIME');
      } else {
        const generated = Date.parse(meta.generatedAt);
        if (!Number.isFinite(generated)) {
          addReason(reasons, 'INVALID_REPORT_TIME');
        } else {
          if (generated < roundStarted) {
            addReason(reasons, 'STALE_REPORT_TIME');
          }
          if (reportStarted !== undefined && generated < reportStarted) {
            addReason(reasons, 'REPORT_TIME_ORDER_INVALID');
          }
        }
      }
    }
  }
  return reasons;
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

function explicitAcIdsDeclared(test: PlaywrightReporterTestEntry, acId: string): boolean {
  const inlineAcIds = Array.isArray(test.explicitAcIds) ? normalizeAcIds(test.explicitAcIds) : [];
  return inlineAcIds.includes(acId);
}

export function groupDeclaresAc(group: AttemptIdentityGroup, acId: string): boolean {
  if (group.entries.some((entry) => explicitAcIdsDeclared(entry, acId))) {
    return true;
  }
  return false;
}

export function groupDeclaresAcOrExplicitMissing(group: AttemptIdentityGroup, acId: string): boolean {
  if (group.entries.some((entry) => explicitAcIdsDeclared(entry, acId))) {
    return true;
  }
  return group.entries.some(
    (entry) =>
      !explicitAcIdsDeclared(entry, acId) &&
      entry.acIds.includes(acId) &&
      !extractAcIds(entry.title).includes(acId),
  );
}

export function groupDeclaresAcBySpec(
  group: AttemptIdentityGroup,
  acId: string,
  expectedSpecPath: string | undefined,
): boolean {
  return group.entries.some((entry) => {
    if (entry.specPath === undefined || normalizeRepoPath(entry.specPath) !== expectedSpecPath) {
      return false;
    }
    if (explicitAcIdsDeclared(entry, acId)) {
      return true;
    }
    return (
      entry.acIds.includes(acId) &&
      !extractAcIds(entry.title).includes(acId)
    );
  });
}

export function groupHasMappingDeclaration(group: AttemptIdentityGroup, acId: string): boolean {
  if (group.mapping !== undefined && normalizeAcIds(group.mapping.acIds).includes(acId)) {
    return true;
  }
  return (group.mappingConflictAcIds ?? []).includes(acId);
}

export function groupDeclaresTitleOnly(group: AttemptIdentityGroup, acId: string): boolean {
  return group.entries.some((entry) => {
    const titleHit = extractAcIds(entry.title).includes(acId);
    const legacyHit = entry.acIds.includes(acId);
    const noExplicit = entry.explicitAcIds === undefined || entry.explicitAcIds.length === 0;
    if (!titleHit || !noExplicit) {
      return false;
    }
    return legacyHit || entry.explicitAcIds === undefined;
  });
}

export function evaluateCandidateForAc(
  test: PlaywrightReporterTestEntry,
  context: CandidateContext,
  identityOverride?: string,
  groupDeclaresAc = false,
): CandidateEvaluation | undefined {
  const evaluation = evaluateCandidateForAcInternal(test, context, identityOverride, groupDeclaresAc);
  if (evaluation === undefined) {
    return undefined;
  }
  const ownSpecPath =
    test.specPath !== undefined ? normalizeRepoPath(test.specPath) : undefined;
  if (test.specPath !== undefined && (context.expectedSpecPath === undefined || ownSpecPath !== context.expectedSpecPath)) {
    addReason(evaluation.reasons, 'SPEC_MISMATCH');
  }
  if (
    test.specSha256 !== undefined &&
    (test.specSha256.length === 0 || test.specSha256 !== context.expectation.specSha256)
  ) {
    addReason(evaluation.reasons, 'SPEC_MISMATCH');
  }
  if (evaluation.reasons.length > 0) {
    delete evaluation.boundTest;
  }
  return evaluation;
}

function evaluateCandidateForAcInternal(
  test: PlaywrightReporterTestEntry,
  context: CandidateContext,
  identityOverride?: string,
  groupDeclaresAc = false,
): CandidateEvaluation | undefined {
  const { expectation, expectedSpecPath, mappingIndex, ac } = context;
  const file = normalizeRepoPath(test.file);
  const testId = typeof test.testId === 'string' ? test.testId.trim() : '';
  const projectName = typeof test.projectName === 'string' ? test.projectName.trim() : '';
  const identityKey =
    identityOverride ??
    keyOf(
      file,
      testId.length > 0 ? testId : undefined,
      projectName.length > 0 ? projectName : undefined,
    );
  const mapping = identityKey !== undefined ? mappingIndex.byKey.get(identityKey) : undefined;
  const mappingConflictAcIds =
    identityKey !== undefined ? mappingIndex.conflicts.get(identityKey) : undefined;
  const inlineAcIds = Array.isArray(test.explicitAcIds) ? normalizeAcIds(test.explicitAcIds) : [];
  const legacyHit = test.acIds.includes(ac.id);
  const attempt = attemptOf(test);
  const reasons: EvidenceBindingReasonCode[] = [];
  const ambiguousAnnotations =
    test.bindingAmbiguous === true || hasAmbiguousBindingAnnotations(test.annotations);

  if (ambiguousAnnotations || mappingConflictAcIds !== undefined) {
    return {
      reasons: ['BINDING_CONFLICT'],
      test,
      ...(identityKey !== undefined ? { identityKey } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
    };
  }

  let effectiveAcIds = inlineAcIds;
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

  const declaredForAc = effectiveAcIds.includes(ac.id) || groupDeclaresAc;
  if (!effectiveAcIds.includes(ac.id) && groupDeclaresAc) {
    addReason(reasons, legacyHit && extractAcIds(test.title).includes(ac.id) ? 'TITLE_ONLY_AC' : 'NO_EXPLICIT_AC');
    if (test.state === undefined || test.state.length === 0) {
      addReason(reasons, 'MISSING_STATE');
    }
    return {
      reasons,
      test,
      ...(identityKey !== undefined ? { identityKey } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
    };
  }
  if (!declaredForAc) {
    if (reasons.includes('NO_EXPLICIT_AC')) {
      return {
        reasons,
        test,
        ...(identityKey !== undefined ? { identityKey } : {}),
        ...(attempt !== undefined ? { attempt } : {}),
      };
    }
    if (legacyHit) {
      addReason(reasons, 'TITLE_ONLY_AC');
      return {
        reasons,
        test,
        ...(identityKey !== undefined ? { identityKey } : {}),
        ...(attempt !== undefined ? { attempt } : {}),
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
        addReason(
          reasons,
          test.viewportSource === 'annotation'
            ? 'VIEWPORT_SOURCE_ANNOTATION'
            : 'VIEWPORT_SOURCE_UNVERIFIED',
        );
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
