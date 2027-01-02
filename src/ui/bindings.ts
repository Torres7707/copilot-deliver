import type { PlaywrightReporterTestEntry } from '../evidence/playwright-reporter.js';
import type {
  EvidenceBindingReasonCode,
  EvidenceBoundTest,
} from '../evidence/schema.js';
import { groupCaseAttempts } from './bindings-attempts.js';
import {
  addReason,
  buildFailureAssertions,
  checkReportOwnership,
  evaluateCandidateForAc,
  groupDeclaresAcBySpec,
  groupDeclaresAcOrExplicitMissing,
  groupDeclaresTitleOnly,
  groupHasMappingDeclaration,
  toDocument,
} from './bindings-candidates.js';
import { buildMappingIndex, normalizeRepoPath } from './bindings-mapping.js';
import type {
  BindEvidenceReportInput,
  CandidateEvaluation,
  EvidenceAcBinding,
  EvidenceBindingResult,
  EvidenceFailureAssertion,
  EvidenceUnboundTest,
} from './bindings-types.js';

function attemptFromEntry(test: PlaywrightReporterTestEntry): number | undefined {
  if (typeof test.attempt === 'number' && Number.isInteger(test.attempt) && test.attempt >= 1) {
    return test.attempt;
  }
  if (typeof test.retry === 'number' && Number.isInteger(test.retry) && test.retry >= 0) {
    return test.retry + 1;
  }
  return undefined;
}

function failureAssertionsFromRawTest(
  test: PlaywrightReporterTestEntry,
): EvidenceFailureAssertion[] {
  if (test.status !== 'failed' && test.status !== 'timedOut') {
    return [];
  }
  return (test.failures ?? []).map((failure) => ({
    testId: typeof test.testId === 'string' ? test.testId : '',
    file: typeof test.file === 'string' ? test.file : '',
    title: test.title,
    message: failure.message,
    ...(failure.location !== undefined ? { location: failure.location } : {}),
    ...(failure.expected !== undefined ? { expected: failure.expected } : {}),
    ...(failure.actual !== undefined ? { actual: failure.actual } : {}),
  }));
}

export type {
  BindEvidenceReportInput,
  EvidenceAcBinding,
  EvidenceBindingExpectation,
  EvidenceBindingResult,
  EvidenceFailureAssertion,
  EvidenceSpecAc,
  EvidenceTestBindingMetadata,
  EvidenceUnboundTest,
} from './bindings-types.js';

export function bindEvidenceReport(input: BindEvidenceReportInput): EvidenceBindingResult {
  const doc = toDocument(input.report);
  const expectation = input.expectation;
  const reportReasons = checkReportOwnership(doc, expectation);
  const owned = reportReasons.length === 0;
  const expectedSpecPath = normalizeRepoPath(expectation.specPath);
  const mappingIndex = buildMappingIndex(expectation);
  const attemptGrouping = groupCaseAttempts(doc.tests, mappingIndex);

  const unboundMap = new Map<
    PlaywrightReporterTestEntry,
    { relatedAcIds: Set<string>; reasonCodes: EvidenceBindingReasonCode[] }
  >();
  const recordUnbound = (
    test: PlaywrightReporterTestEntry,
    acId: string,
    codes: readonly EvidenceBindingReasonCode[],
  ): void => {
    let entry = unboundMap.get(test);
    if (entry === undefined) {
      entry = { relatedAcIds: new Set<string>(), reasonCodes: [] };
      unboundMap.set(test, entry);
    }
    entry.relatedAcIds.add(acId);
    for (const code of codes) {
      addReason(entry.reasonCodes, code);
    }
  };

  const acs: Record<string, EvidenceAcBinding> = {};
  for (const ac of expectation.acs) {
    const acReasons: EvidenceBindingReasonCode[] = [];
    if (!owned) {
      for (const code of reportReasons) {
        addReason(acReasons, code);
      }
      addReason(acReasons, 'NO_BOUND_TEST');
      acs[ac.id] = {
        acId: ac.id,
        mode: ac.mode,
        status: 'unverified',
        reasonCodes: acReasons,
        tests: [],
        failureAssertions: [],
        allPassed: false,
      };
      continue;
    }

    const boundTests: EvidenceBoundTest[] = [];
    const latestInvalidAssertions: EvidenceFailureAssertion[] = [];
    let duplicateConflict = false;
    let latestConflict = false;
    for (const identityGroup of attemptGrouping.groups) {
      const groupedDeclaration =
        groupDeclaresAcOrExplicitMissing(identityGroup, ac.id) ||
        groupDeclaresAcBySpec(identityGroup, ac.id, expectedSpecPath);
      if (
        !groupedDeclaration &&
        !groupHasMappingDeclaration(identityGroup, ac.id) &&
        !groupDeclaresTitleOnly(identityGroup, ac.id)
      ) {
        continue;
      }
      const context = { expectation, expectedSpecPath, mappingIndex, ac };
      const evaluated: CandidateEvaluation[] = [];
      for (const entry of identityGroup.entries) {
        const evaluation = evaluateCandidateForAc(
          entry,
          context,
          identityGroup.identityKey,
          groupedDeclaration,
        );
        if (evaluation !== undefined) {
          evaluated.push(evaluation);
        }
      }
      if (evaluated.length === 0) {
        continue;
      }
      const attempts = evaluated.map((item) => item.attempt ?? attemptFromEntry(item.test));
      const distinctAttempts = new Set(attempts);
      let latest: CandidateEvaluation | undefined;
      if (attempts.every((value) => value !== undefined) && distinctAttempts.size === evaluated.length) {
        latest = [...evaluated].sort((a, b) => (b.attempt ?? 0) - (a.attempt ?? 0))[0];
      } else if (evaluated.length === 1) {
        latest = evaluated[0];
      } else {
        duplicateConflict = true;
        addReason(acReasons, 'DUPLICATE_CASE');
        for (const item of evaluated) {
          recordUnbound(item.test, ac.id, ['DUPLICATE_CASE']);
        }
        continue;
      }
      if (latest === undefined) {
        continue;
      }
      if (latest.boundTest !== undefined) {
        boundTests.push(latest.boundTest);
        continue;
      }
      for (const code of latest.reasons) {
        addReason(acReasons, code);
      }
      const hadEarlierSuccess = evaluated.some(
        (item) => item !== latest && item.boundTest !== undefined,
      );
      const codes: EvidenceBindingReasonCode[] = [...latest.reasons];
      if (hadEarlierSuccess) {
        addReason(acReasons, 'LATEST_ATTEMPT_INVALID');
        addReason(codes, 'LATEST_ATTEMPT_INVALID');
        latestConflict = true;
      }
      recordUnbound(latest.test, ac.id, codes);
      // Foreign or undetermined attribution must not contribute failure
      // assertions to the target AC; only proven target retries keep them.
      const attributableFailure =
        !latest.reasons.includes('SPEC_MISMATCH') &&
        (!latest.reasons.includes('BINDING_CONFLICT') || hadEarlierSuccess);
      if (attributableFailure) {
        latestInvalidAssertions.push(...failureAssertionsFromRawTest(latest.test));
      }
    }

    const failureAssertions = [
      ...buildFailureAssertions(boundTests),
      ...latestInvalidAssertions,
    ];
    if (duplicateConflict) {
      acs[ac.id] = {
        acId: ac.id,
        mode: ac.mode,
        status: 'unverified',
        reasonCodes: acReasons,
        tests: [],
        failureAssertions: [],
        allPassed: false,
      };
      continue;
    }
    if (boundTests.length === 0) {
      addReason(acReasons, 'NO_BOUND_TEST');
      acs[ac.id] = {
        acId: ac.id,
        mode: ac.mode,
        status: 'unverified',
        reasonCodes: acReasons,
        tests: [],
        failureAssertions,
        allPassed: false,
      };
      continue;
    }

    acs[ac.id] = {
      acId: ac.id,
      mode: ac.mode,
      status: latestConflict ? 'unverified' : 'bound',
      reasonCodes: acReasons,
      tests: boundTests,
      failureAssertions,
      allPassed: !latestConflict && boundTests.every((test) => test.status === 'passed'),
    };
  }

  const unboundTests: EvidenceUnboundTest[] = doc.tests
    .filter((test) => unboundMap.has(test))
    .map((test) => {
      const entry = unboundMap.get(test) as {
        relatedAcIds: Set<string>;
        reasonCodes: EvidenceBindingReasonCode[];
      };
      return {
        title: test.title,
        fullTitle: test.fullTitle,
        ...(test.file !== undefined ? { file: test.file } : {}),
        ...(test.testId !== undefined ? { testId: test.testId } : {}),
        ...(test.projectName !== undefined ? { projectName: test.projectName } : {}),
        status: test.status,
        relatedAcIds: [...entry.relatedAcIds],
        reasonCodes: entry.reasonCodes,
      };
    });

  return {
    schemaVersion: 2,
    specPath: expectedSpecPath ?? expectation.specPath,
    specSha256: expectation.specSha256,
    reportFormat: doc.format,
    reportSchema: doc.legacy ? 'legacy' : 'bindings_v2',
    owned,
    degraded: !owned,
    reasonCodes: reportReasons,
    report: {
      ...(doc.metadata.runId !== undefined ? { runId: doc.metadata.runId } : {}),
      ...(doc.metadata.round !== undefined ? { round: doc.metadata.round } : {}),
      ...(doc.metadata.commitSha !== undefined ? { commitSha: doc.metadata.commitSha } : {}),
      ...(doc.metadata.baseSha !== undefined ? { baseSha: doc.metadata.baseSha } : {}),
      ...(doc.metadata.treeSha !== undefined ? { treeSha: doc.metadata.treeSha } : {}),
      ...(doc.metadata.specPath !== undefined ? { specPath: doc.metadata.specPath } : {}),
      ...(doc.metadata.specSha256 !== undefined ? { specSha256: doc.metadata.specSha256 } : {}),
      ...(doc.metadata.configSha256 !== undefined
        ? { configSha256: doc.metadata.configSha256 }
        : {}),
      ...(doc.metadata.generatedAt !== undefined ? { generatedAt: doc.metadata.generatedAt } : {}),
    },
    acs,
    unboundTests,
  };
}
