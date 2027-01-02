import { z } from 'zod';
import {
  EvidenceBindingReasonCodeSchema,
  EvidenceBoundTestSchema,
  EvidenceCoverageSchema,
  EvidenceUnitEvidenceSchema,
} from '../evidence/schema.js';

/** Strict UI evidence contract for the v0.2.0 locked delivery round (T08). */
export const STRICT_EVIDENCE_SCHEMA_VERSION = 2 as const;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export const StrictEvidenceReasonCodeSchema = z.enum([
  ...EvidenceBindingReasonCodeSchema.options,
  'LEGACY_MANIFEST',
  'INVALID_MANIFEST',
  'HEAD_MISMATCH',
  'STALE_REPORT',
  'RAW_REPORT_HASH_MISMATCH',
  'ARCHIVED_STALE_ARTIFACT',
  'MISSING_SCREENSHOT',
  'MISSING_VIEWPORT_COVERAGE',
  'MISSING_REQUIRED_AXE',
  'AXE_VIOLATIONS',
  'MISSING_COVERAGE',
  'LOGIC_COVERAGE_REQUIRED',
  'MIXED_MODE_EVIDENCE',
  'AC_SET_MISMATCH',
  'MANIFEST_ENTRY_MISMATCH',
  'CONFIG_MISMATCH',
  'CONFIG_DIGEST_MISSING',
  'UNABLE_TO_READ_ARTIFACT',
  'MISSING_ARCHIVED_ATTACHMENT',
  'ATTACHMENT_HASH_MISMATCH',
  'MISSING_AXE_ATTACHMENT',
  'INVALID_AXE_ATTACHMENT',
  'MISSING_COVERAGE_ATTACHMENT',
  'MISSING_UNIT_ATTACHMENT',
  'FORGED_ARCHIVED_CHECK',
  'MANIFEST_ARCHIVE_MISMATCH',
]);
export type StrictEvidenceReasonCode = z.infer<typeof StrictEvidenceReasonCodeSchema>;

export const StrictEvidenceScreenshotSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(SHA256_PATTERN),
  viewport: z.string().min(1),
  state: z.string().min(1),
  testId: z.string().min(1),
  sourcePath: z.string().min(1).optional(),
});
export type StrictEvidenceScreenshot = z.infer<typeof StrictEvidenceScreenshotSchema>;

export const StrictEvidenceAcEntrySchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  evidenceMode: z.enum(['ui', 'logic']),
  status: z.enum(['verified', 'failed', 'unverified']),
  reasonCodes: z.array(StrictEvidenceReasonCodeSchema),
  notes: z.array(z.string()),
  testBindings: z.array(EvidenceBoundTestSchema).optional(),
  screenshots: z.array(StrictEvidenceScreenshotSchema),
  viewports: z.array(z.string().min(1)),
  axeViolations: z.number().int().min(0),
  axeVerified: z.boolean(),
  axeAttachments: z.array(z.object({
    path: z.string().min(1),
    sha256: z.string().regex(SHA256_PATTERN),
    testId: z.string().min(1),
    sourcePath: z.string().min(1).optional(),
  })).optional(),
  unitEvidence: EvidenceUnitEvidenceSchema.optional(),
  coverage: EvidenceCoverageSchema.optional(),
});
export type StrictEvidenceAcEntry = z.infer<typeof StrictEvidenceAcEntrySchema>;

export const StrictEvidenceManifestSchema = z.object({
  schemaVersion: z.literal(2),
  specPath: z.string().min(1),
  specSha256: z.string().regex(SHA256_PATTERN),
  runId: z.string().min(1),
  round: z.number().int().min(0),
  commitSha: z.string().min(1),
  baseSha: z.string().min(1).optional(),
  treeSha: z.string().min(1).optional(),
  configSha256: z.string().regex(SHA256_PATTERN).optional(),
  roundStartedAt: z.string().min(1).optional(),
  generatedAt: z.string().min(1),
  viewports: z.array(z.string().min(1)).min(1),
  requireAxe: z.boolean(),
  rawReport: z.object({
    path: z.string().min(1),
    sha256: z.string().regex(SHA256_PATTERN),
    format: z.enum(['copilot-reporter', 'builtin-playwright']),
    schemaVersion: z.literal(2),
  }),
  binding: z.object({
    owned: z.boolean(),
    degraded: z.boolean(),
    reasonCodes: z.array(EvidenceBindingReasonCodeSchema),
  }),
  entries: z.array(StrictEvidenceAcEntrySchema),
  summary: z.object({
    total: z.number().int().min(0),
    verified: z.number().int().min(0),
    failed: z.number().int().min(0),
    unverified: z.number().int().min(0),
  }),
});
export type StrictEvidenceManifest = z.infer<typeof StrictEvidenceManifestSchema>;

export interface StrictEvidenceCheckResult {
  ok: boolean;
  degraded: boolean;
  reasonCodes: StrictEvidenceReasonCode[];
  mismatches: string[];
  manifestPath: string;
  commitMatches: boolean;
  specMatches: boolean;
  rawReportMatches: boolean;
}

export function addStrictReason(
  reasons: StrictEvidenceReasonCode[],
  code: StrictEvidenceReasonCode,
): void {
  if (!reasons.includes(code)) {
    reasons.push(code);
  }
}

export function computeStrictSummary(
  entries: readonly Pick<StrictEvidenceAcEntry, 'status'>[],
): StrictEvidenceManifest['summary'] {
  return {
    total: entries.length,
    verified: entries.filter((entry) => entry.status === 'verified').length,
    failed: entries.filter((entry) => entry.status === 'failed').length,
    unverified: entries.filter((entry) => entry.status === 'unverified').length,
  };
}
