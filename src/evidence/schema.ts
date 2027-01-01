import path from 'node:path';
import { z } from 'zod';
import type { GitClient } from '../core/git.js';
import type { EvidenceMode } from '../core/spec-parser.js';

export type EvidenceAcStatus = 'verified' | 'failed' | 'unverified';

export const EvidenceAcStatusSchema = z.enum(['verified', 'failed', 'unverified']);

export const EvidenceScreenshotSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  viewport: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
});

export const EvidenceModeSchema = z.enum(['ui', 'logic']);

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Per-AC unit test evidence. Every field is optional on old manifests. */
export const EvidenceUnitEvidenceSchema = z.object({
  runner: z.string().min(1),
  reportFormat: z.string().min(1),
  boundTests: z.array(z.string()),
  passed: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
  todo: z.number().int().min(0),
  reportPath: z.string().min(1),
  reportSha256: z.string().regex(SHA256_PATTERN),
});

/** Per-AC coverage evidence derived from the archived coverage report. */
export const EvidenceCoverageSchema = z.object({
  coverageFormat: z.string().min(1),
  reportPath: z.string().min(1),
  reportSha256: z.string().regex(SHA256_PATTERN),
  sourceFiles: z.array(z.string()),
  matchedFiles: z.array(z.string()),
  linesPct: z.number(),
  branchesPct: z.number(),
  thresholds: z.object({
    lines: z.number(),
    branches: z.number(),
  }),
});

export const EvidenceBindingReasonCodeSchema = z.enum([
  'LEGACY_REPORT_SCHEMA',
  'MISSING_EXECUTION_IDENTITY',
  'STALE_RUN',
  'MISSING_ROUND',
  'STALE_ROUND',
  'STALE_COMMIT',
  'STALE_BASE',
  'MISSING_TREE',
  'STALE_TREE',
  'STALE_REPORT_TIME',
  'MISSING_REPORT_TIME',
  'INVALID_REPORT_TIME',
  'MISSING_REPORT_STARTED_AT',
  'INVALID_REPORT_STARTED_AT',
  'STALE_REPORT_STARTED_AT',
  'REPORT_TIME_ORDER_INVALID',
  'INVALID_ROUND_STARTED_AT',
  'MISSING_SPEC_BINDING',
  'SPEC_DIGEST_MISSING',
  'SPEC_MISMATCH',
  'CONFIG_DIGEST_MISSING',
  'CONFIG_MISMATCH',
  'MODE_MISMATCH',
  'MISSING_FILE',
  'INVALID_FILE',
  'MISSING_LOCATION',
  'MISSING_CASE_ID',
  'MISSING_PROJECT',
  'MISSING_MODE',
  'MISSING_VIEWPORT',
  'VIEWPORT_SOURCE_ANNOTATION',
  'VIEWPORT_SOURCE_UNVERIFIED',
  'VIEWPORT_NOT_ALLOWED',
  'MISSING_STATE',
  'TITLE_ONLY_AC',
  'NO_EXPLICIT_AC',
  'BINDING_CONFLICT',
  'DUPLICATE_CASE',
  'LATEST_ATTEMPT_INVALID',
  'NO_BOUND_TEST',
  'FAILURE_LOCATION_MISSING',
]);
export type EvidenceBindingReasonCode = z.infer<typeof EvidenceBindingReasonCodeSchema>;

export const EvidenceTestFailureLocationSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().min(1),
  column: z.number().int().min(1).optional(),
});

export const EvidenceTestFailureSchema = z.object({
  message: z.string().min(1),
  location: EvidenceTestFailureLocationSchema.optional(),
  expected: z.string().optional(),
  actual: z.string().optional(),
});
export type EvidenceTestFailure = z.infer<typeof EvidenceTestFailureSchema>;

export const EvidenceBoundTestSchema = z.object({
  acId: z.string().min(1),
  specPath: z.string().min(1),
  specSha256: z.string().regex(SHA256_PATTERN),
  testId: z.string().min(1),
  file: z.string().min(1),
  location: z
    .object({
      line: z.number().int().min(1),
      column: z.number().int().min(1).optional(),
    })
    .optional(),
  projectName: z.string().min(1),
  viewport: z.string().min(1).optional(),
  viewportSource: z.enum(['project_config', 'annotation', 'option_fallback']).optional(),
  state: z.string().min(1).optional(),
  mode: EvidenceModeSchema,
  status: z.enum(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']),
  title: z.string(),
  fullTitle: z.string(),
  failures: z.array(EvidenceTestFailureSchema),
  reasonCodes: z.array(EvidenceBindingReasonCodeSchema),
  owned: z.boolean(),
  retry: z.number().int().min(0).optional(),
  attempt: z.number().int().min(1).optional(),
});
export type EvidenceBoundTest = z.infer<typeof EvidenceBoundTestSchema>;

export const EvidenceManifestBindingSchema = z.object({
  schemaVersion: z.literal(2),
  runId: z.string().min(1).optional(),
  round: z.number().int().min(0).optional(),
  specSha256: z.string().regex(SHA256_PATTERN).optional(),
  configSha256: z.string().regex(SHA256_PATTERN).optional(),
  commitSha: z.string().min(1).optional(),
  baseSha: z.string().min(1).optional(),
  treeSha: z.string().min(1).optional(),
  owned: z.boolean(),
  degraded: z.boolean(),
  reasonCodes: z.array(EvidenceBindingReasonCodeSchema),
});
export type EvidenceManifestBinding = z.infer<typeof EvidenceManifestBindingSchema>;

export const EvidenceManifestUnitEvidenceSchema = z.object({
  runner: z.string().min(1),
  reportFormat: z.string().min(1),
  reportCommand: z.string().min(1).optional(),
  coverageFormat: z.string().min(1),
  reportPath: z.string().min(1),
  reportSha256: z.string().regex(SHA256_PATTERN),
  coverageReportPath: z.string().min(1).optional(),
  coverageSha256: z.string().regex(SHA256_PATTERN).optional(),
});

export const EvidenceAcEntrySchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  status: EvidenceAcStatusSchema,
  tests: z.array(z.string()),
  screenshots: z.array(EvidenceScreenshotSchema),
  axeViolations: z.number().int().min(0).optional(),
  notes: z.string().optional(),
  evidenceMode: EvidenceModeSchema.optional(),
  unitEvidence: EvidenceUnitEvidenceSchema.optional(),
  coverage: EvidenceCoverageSchema.optional(),
  bindingStatus: z.enum(['bound', 'unverified']).optional(),
  bindingReasons: z.array(EvidenceBindingReasonCodeSchema).optional(),
  testBindings: z.array(EvidenceBoundTestSchema).optional(),
});

export const EvidenceManifestSchema = z.object({
  version: z.literal(1),
  specPath: z.string().min(1),
  specSlug: z.string().min(1),
  commitSha: z.string().min(1),
  generatedAt: z.string().min(1),
  entries: z.array(EvidenceAcEntrySchema),
  summary: z.object({
    total: z.number().int().min(0),
    verified: z.number().int().min(0),
    failed: z.number().int().min(0),
    unverified: z.number().int().min(0),
  }),
  unitEvidence: EvidenceManifestUnitEvidenceSchema.optional(),
  /** SHA-256 of the specification file the manifest was generated from (optional, additive). */
  specSha256: z.string().regex(SHA256_PATTERN).optional(),
  binding: EvidenceManifestBindingSchema.optional(),
});

export interface EvidenceOptions {
  cwd?: string;
  specPath: string;
  playwrightReportPath?: string;
  axeReportPath?: string;
  /** Machine-readable unit test report (CLI flag > config > auto-discovered default). */
  unitReportPath?: string;
  /** Unit coverage report (CLI flag > config > auto-discovered default). */
  coverageReportPath?: string;
  outputDir?: string;
  commitSha?: string;
  configPath?: string;
  git?: GitClient;
}

export interface EvidenceAcEntry {
  id: string;
  description: string;
  status: EvidenceAcStatus;
  tests: string[];
  screenshots: Array<{
    path: string;
    sha256: string;
    viewport?: string;
    state?: string;
  }>;
  axeViolations?: number;
  notes?: string;
  evidenceMode?: EvidenceMode;
  unitEvidence?: {
    runner: string;
    reportFormat: string;
    boundTests: string[];
    passed: number;
    failed: number;
    skipped: number;
    todo: number;
    reportPath: string;
    reportSha256: string;
  };
  coverage?: {
    coverageFormat: string;
    reportPath: string;
    reportSha256: string;
    sourceFiles: string[];
    matchedFiles: string[];
    linesPct: number;
    branchesPct: number;
    thresholds: { lines: number; branches: number };
  };
  bindingStatus?: 'bound' | 'unverified';
  bindingReasons?: EvidenceBindingReasonCode[];
  testBindings?: EvidenceBoundTest[];
}

export interface EvidenceManifest {
  version: 1;
  specPath: string;
  specSlug: string;
  specSha256?: string;
  commitSha: string;
  generatedAt: string;
  entries: EvidenceAcEntry[];
  summary: {
    total: number;
    verified: number;
    failed: number;
    unverified: number;
  };
  unitEvidence?: {
    runner: string;
    reportFormat: string;
    reportCommand?: string;
    coverageFormat: string;
    reportPath: string;
    reportSha256: string;
    coverageReportPath?: string;
    coverageSha256?: string;
  };
  binding?: EvidenceManifestBinding;
}

export interface EvidenceResult {
  ok: boolean;
  manifestPath: string;
  markdownTable: string;
  manifest: EvidenceManifest;
}

export interface EvidenceIntegrityResult {
  ok: boolean;
  commitMatches: boolean;
  expectedCommitSha: string;
  actualCommitSha?: string;
  missingFiles: string[];
  hashMismatches: Array<{
    path: string;
    expected: string;
    actual: string;
  }>;
  /** Problems found in the archived unit-test / coverage artifacts (empty for ui-only manifests). */
  unitEvidenceMismatches: string[];
}

export const IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp|gif)$/i;
export const DEFAULT_OUTPUT_SUBDIR = path.join('.copilot-deliver', 'evidence');
export const AUTO_PLAYWRIGHT_REPORT_CANDIDATES: readonly string[] = [
  path.join('.copilot-deliver', 'evidence', 'playwright-raw.json'),
  path.join('playwright-report', 'results.json'),
  path.join('test-results', 'results.json'),
];
export const PROJECT_ROOT_MARKERS: readonly string[] = ['.git', '.copilot-deliver.json', 'package.json'];
