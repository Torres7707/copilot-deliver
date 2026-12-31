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
