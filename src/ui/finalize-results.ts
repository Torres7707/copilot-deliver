import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { parseSpecMarkdown } from '../core/spec-parser.js';
import {
  StrictEvidenceManifestSchema,
  type StrictEvidenceManifest,
} from './evidence-manifest.js';
import type { UiGatesResult } from './gates.js';
import {
  verifyUiPacketAttachments,
  type UiPacketAc,
  type UiPacketAttachment,
  type UiPacketGate,
} from './packet.js';

export interface UiFinalizeFinding {
  rule: string;
  message: string;
  path?: string;
}

/** The frozen gate results the packet records. */
export function uiGateEntries(result: UiGatesResult): UiPacketGate[] {
  const worktree = result.scopes?.worktree;
  const committed = result.scopes?.committed;
  const worktreeVerifyOk = worktree?.verify?.ok === true;
  const committedVerifyOk = committed?.verify?.ok === true;
  const worktreeAuditOk = worktree?.audit?.ok === true;
  const committedAuditOk = committed?.audit?.ok === true;
  const specAuditOk = result.specAudit?.ok === true;
  return [
    {
      name: 'verify-worktree',
      ok: worktreeVerifyOk,
      ...(worktreeVerifyOk ? {} : { detail: 'frozen verify failed on the worktree' }),
    },
    {
      name: 'verify-committed',
      ok: committedVerifyOk,
      ...(committedVerifyOk ? {} : { detail: 'frozen verify failed on B..H' }),
    },
    { name: 'audit-worktree', ok: worktreeAuditOk },
    { name: 'audit-committed', ok: committedAuditOk },
    {
      name: 'spec-audit',
      ok: specAuditOk,
      ...(specAuditOk ? {} : { detail: 'the specification changed outside the approval' }),
    },
  ];
}

function acEntryFromManifest(
  entry: StrictEvidenceManifest['entries'][number],
): UiPacketAc {
  const binding = entry.testBindings?.[0];
  const coverage = entry.coverage;
  return {
    id: entry.id,
    mode: entry.evidenceMode ?? 'ui',
    description: entry.description,
    status: entry.status,
    ...(binding !== undefined ? { testFile: binding.file } : {}),
    ...(binding !== undefined ? { testCase: binding.testId } : {}),
    ...(binding !== undefined ? { assertion: binding.fullTitle } : {}),
    ...(entry.viewports.length > 0 ? { viewport: entry.viewports[0] } : {}),
    ...(binding?.state !== undefined ? { state: binding.state } : {}),
    ...(coverage !== undefined ? { sources: coverage.sourceFiles } : {}),
    ...(coverage !== undefined
      ? { coverage: 'lines ' + coverage.linesPct + '% / branches ' + coverage.branchesPct + '%' }
      : {}),
    ...(entry.reasonCodes.length > 0 ? { reasons: [...entry.reasonCodes] } : {}),
  };
}

interface AcAttachment {
  acId: string;
  path: string;
  sha256: string;
  kind: UiPacketAttachment['kind'];
}

function attachmentsByAc(manifest: StrictEvidenceManifest): AcAttachment[] {
  const attachments: AcAttachment[] = [];
  for (const entry of manifest.entries) {
    for (const shot of entry.screenshots) {
      attachments.push({ acId: entry.id, path: shot.path, sha256: shot.sha256, kind: 'screenshot' });
    }
    for (const axe of entry.axeAttachments ?? []) {
      attachments.push({ acId: entry.id, path: axe.path, sha256: axe.sha256, kind: 'axe' });
    }
    if (entry.unitEvidence !== undefined) {
      attachments.push({
        acId: entry.id,
        path: entry.unitEvidence.reportPath,
        sha256: entry.unitEvidence.reportSha256,
        kind: 'unit',
      });
    }
    if (entry.coverage !== undefined) {
      attachments.push({
        acId: entry.id,
        path: entry.coverage.reportPath,
        sha256: entry.coverage.reportSha256,
        kind: 'coverage',
      });
    }
  }
  return attachments;
}

function uniqueAttachments(perAc: readonly AcAttachment[]): UiPacketAttachment[] {
  const seen = new Set<string>();
  const attachments: UiPacketAttachment[] = [];
  for (const item of perAc) {
    const key = item.path + ':' + item.sha256;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    attachments.push({ path: item.path, sha256: item.sha256, kind: item.kind });
  }
  return attachments;
}

/** Reads an already sealed strict manifest from disk. */
export async function loadSealedManifest(
  manifestPath: string,
): Promise<StrictEvidenceManifest | null> {
  try {
    const raw = await readFile(manifestPath, 'utf8');
    const parsed = StrictEvidenceManifestSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function readCommittedSpec(
  git: GitClient,
  cwd: string,
  commit: string,
  specPath: string,
): Promise<string | null> {
  return git.getFileAtRef(cwd, commit, specPath);
}

export interface UiDerivedResults {
  acs: UiPacketAc[];
  attachments: UiPacketAttachment[];
  unverified: string[];
  findings: UiFinalizeFinding[];
}

/**
 * Derives the per-AC results and the attachments of the packet. A missing or tampered
 * attachment leaves the affected AC unverified.
 */
export async function deriveUiCheckResults(input: {
  cwd: string;
  runId: string;
  scope: string;
  round: number;
  outputDir?: string;
  finalCommit: string;
  specPath?: string;
  manifest?: StrictEvidenceManifest;
  git?: GitClient;
}): Promise<UiDerivedResults> {
  const cwd = path.resolve(input.cwd);
  const findings: UiFinalizeFinding[] = [];
  const manifest = input.manifest;
  const acs: UiPacketAc[] = manifest
    ? manifest.entries.map((entry) => acEntryFromManifest(entry))
    : [];
  if (manifest === undefined && input.specPath !== undefined) {
    const git = input.git ?? new ExecGitClient();
    const committed = await readCommittedSpec(git, cwd, input.finalCommit, input.specPath);
    if (committed !== null) {
      const spec = parseSpecMarkdown(committed, input.specPath);
      for (const ac of spec.acceptanceCriteria) {
        acs.push({
          id: ac.id,
          mode: ac.evidenceMode,
          description: ac.description,
          status: 'unverified',
          reasons: ['NO_EVIDENCE_MANIFEST'],
        });
      }
    }
  }

  const perAcAttachments = manifest ? attachmentsByAc(manifest) : [];
  const attachments = uniqueAttachments(perAcAttachments);
  if (attachments.length > 0) {
    const check = await verifyUiPacketAttachments({
      repoRoot: cwd,
      evidenceOutputDir: input.outputDir ?? '.copilot-deliver/evidence',
      scope: input.scope,
      runId: input.runId,
      round: input.round,
      attachments,
    });
    for (const broken of [...check.missing, ...check.mismatched]) {
      const affected = perAcAttachments
        .filter((item) => item.path === broken)
        .map((item) => item.acId);
      for (const acId of affected) {
        const ac = acs.find((entry) => entry.id === acId);
        if (ac !== undefined && ac.status === 'verified') {
          ac.status = 'unverified';
          ac.reasons = [...(ac.reasons ?? []), 'MISSING_ATTACHMENT'];
        }
      }
      findings.push({
        rule: check.missing.includes(broken) ? 'attachment-missing' : 'attachment-mismatch',
        message: 'attachment ' + broken + ' is missing or does not match its recorded digest',
        path: broken,
      });
    }
  }

  const unverified = acs
    .filter((ac) => ac.status !== 'verified')
    .map((ac) => ac.id + ': ' + ac.status);
  for (const ac of acs) {
    if (ac.status !== 'verified') {
      findings.push({
        rule: 'ac-' + ac.status,
        message:
          ac.id +
          ' is ' +
          ac.status +
          (ac.reasons && ac.reasons.length > 0 ? ': ' + ac.reasons.join(', ') : ''),
      });
    }
  }

  return { acs, attachments, unverified, findings };
}
