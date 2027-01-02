import type { StrictEvidenceAcEntry } from './evidence-manifest.js';

export interface SealedAttachmentIndex {
  screenshots: Map<string, { path: string; sha256: string }>;
  axe: Map<string, { path: string; sha256: string; sourcePath?: string }>;
  logic: Map<'unitEvidence' | 'coverage', { path: string; sha256: string }>;
}

export function firstLogicArchive(
  sealed: SealedAttachmentIndex | undefined,
  field: 'unitEvidence' | 'coverage',
): { relPath: string; sha256: string } | undefined {
  const item = sealed?.logic.get(field);
  return item === undefined ? undefined : { relPath: item.path, sha256: item.sha256 };
}

export function sealedAttachmentIndex(entries: readonly StrictEvidenceAcEntry[]): SealedAttachmentIndex {
  const screenshots = new Map<string, { path: string; sha256: string }>();
  const axe = new Map<string, { path: string; sha256: string; sourcePath?: string }>();
  const logic = new Map<'unitEvidence' | 'coverage', { path: string; sha256: string }>();
  for (const entry of entries) {
    for (const shot of entry.screenshots) {
      screenshots.set(shot.testId, { path: shot.path, sha256: shot.sha256 });
    }
    for (const item of entry.axeAttachments ?? []) {
      axe.set(item.testId, { path: item.path, sha256: item.sha256, ...(item.sourcePath !== undefined ? { sourcePath: item.sourcePath } : {}) });
    }
    if (entry.unitEvidence !== undefined && !logic.has('unitEvidence')) {
      logic.set('unitEvidence', { path: entry.unitEvidence.reportPath, sha256: entry.unitEvidence.reportSha256 });
    }
    if (entry.coverage !== undefined && !logic.has('coverage')) {
      logic.set('coverage', { path: entry.coverage.reportPath, sha256: entry.coverage.reportSha256 });
    }
  }
  return { screenshots, axe, logic };
}

