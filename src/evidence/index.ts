import { NotImplementedError } from '../core/errors.js';
import type { GitClient } from '../core/git.js';

export type EvidenceAcStatus = 'verified' | 'failed' | 'unverified';

export interface EvidenceOptions {
  cwd?: string;
  specPath: string;
  playwrightReportPath?: string;
  axeReportPath?: string;
  outputDir?: string;
  commitSha?: string;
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
}

export interface EvidenceManifest {
  version: 1;
  specPath: string;
  specSlug: string;
  commitSha: string;
  generatedAt: string;
  entries: EvidenceAcEntry[];
  summary: {
    total: number;
    verified: number;
    failed: number;
    unverified: number;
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
}

export function runEvidence(_options: EvidenceOptions): Promise<EvidenceResult> {
  return Promise.reject(
    new NotImplementedError('evidence is scheduled for Wave 2 implementation'),
  );
}

export function verifyEvidenceIntegrity(
  _manifestPath: string,
  _expectedCommitSha: string,
): Promise<EvidenceIntegrityResult> {
  return Promise.reject(
    new NotImplementedError('evidence is scheduled for Wave 2 implementation'),
  );
}
