import type { EvidenceMode } from '../core/spec-parser.js';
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

export interface EvidenceSpecAc {
  id: string;
  mode: EvidenceMode;
}

export interface EvidenceTestBindingMetadata {
  file: string;
  testId: string;
  projectName: string;
  specPath: string;
  specSha256: string;
  acIds: readonly string[];
}

export interface EvidenceBindingExpectation {
  specPath: string;
  specSha256: string;
  acs: readonly EvidenceSpecAc[];
  runId: string;
  round: number;
  commitSha: string;
  baseSha?: string;
  treeSha?: string;
  configSha256?: string;
  roundStartedAt?: string;
  mode?: EvidenceMode;
  requiredViewports?: readonly string[];
  bindings?: readonly EvidenceTestBindingMetadata[];
}

export interface BindEvidenceReportInput {
  report: ParsedPlaywrightReport | readonly PlaywrightReporterTestEntry[];
  expectation: EvidenceBindingExpectation;
}

export interface EvidenceFailureAssertion {
  testId: string;
  file: string;
  title: string;
  message: string;
  location?: EvidenceTestFailure['location'];
  expected?: string;
  actual?: string;
}

export interface EvidenceAcBinding {
  acId: string;
  mode: EvidenceMode;
  status: 'bound' | 'unverified';
  reasonCodes: EvidenceBindingReasonCode[];
  tests: EvidenceBoundTest[];
  failureAssertions: EvidenceFailureAssertion[];
  allPassed: boolean;
}

export interface EvidenceUnboundTest {
  title: string;
  fullTitle: string;
  file?: string;
  testId?: string;
  projectName?: string;
  status: PlaywrightTestStatus;
  relatedAcIds: string[];
  reasonCodes: EvidenceBindingReasonCode[];
}

export interface EvidenceBindingResult {
  schemaVersion: 2;
  specPath: string;
  specSha256: string;
  reportFormat: ParsedPlaywrightReport['format'];
  reportSchema: 'bindings_v2' | 'legacy';
  owned: boolean;
  degraded: boolean;
  reasonCodes: EvidenceBindingReasonCode[];
  report: {
    runId?: string;
    round?: number;
    commitSha?: string;
    baseSha?: string;
    treeSha?: string;
    specPath?: string;
    specSha256?: string;
    configSha256?: string;
    generatedAt?: string;
  };
  acs: Record<string, EvidenceAcBinding>;
  unboundTests: EvidenceUnboundTest[];
}

export interface CandidateContext {
  expectation: EvidenceBindingExpectation;
  expectedSpecPath: string | undefined;
  mappingIndex: MappingIndex;
  ac: EvidenceSpecAc;
  groupDeclaresAc?: boolean;
}

export interface AttemptIdentityGroup {
  key: string;
  identityKey?: string;
  entries: PlaywrightReporterTestEntry[];
  mapping?: EvidenceTestBindingMetadata;
  mappingConflictAcIds?: string[];
}

export interface AttemptGrouping {
  groups: AttemptIdentityGroup[];
  mappingConflicts: Map<string, Set<string>>;
  ambiguousKeys: Set<string>;
}

export interface MappingIndex {
  byKey: Map<string, EvidenceTestBindingMetadata>;
  conflicts: Map<string, Set<string>>;
}

export interface CandidateEvaluation {
  boundTest?: EvidenceBoundTest;
  reasons: EvidenceBindingReasonCode[];
  test: PlaywrightReporterTestEntry;
  identityKey?: string;
  attempt?: number;
}
