import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { parseSpecMarkdown } from '../core/spec-parser.js';
import {
  archiveStrictEvidenceRound,
  verifyStrictEvidenceRound,
  type StrictEvidenceBuildResult,
} from './evidence.js';
import {
  StrictEvidenceManifestSchema,
  type StrictEvidenceCheckResult,
  type StrictEvidenceManifest,
} from './evidence-manifest.js';
import {
  runUiGates,
  type UiGatesDependencies,
  type UiGatesOptions,
  type UiGatesResult,
} from './gates.js';
import {
  verifyUiPacketAttachments,
  type UiPacketAc,
  type UiPacketAttachment,
  type UiPacketGate,
} from './packet.js';
import type { UiReasonCode } from './protocol.js';

export interface UiFinalizeChecksInput {
  cwd: string;
  worktreeKey: string;
  runId: string;
  scope: string;
  round: number;
  /** The delivery commit H that must be clean and re-verified. */
  finalCommit: string;
  specPath?: string;
  specSha256?: string;
  baseSha?: string;
  treeSha?: string;
  /** Fresh report archived into this round. */
  reportPath?: string;
  /** Existing sealed manifest that is re-verified instead of a fresh archive. */
  manifestPath?: string;
  outputDir?: string;
  roundStartedAt?: string;
  now?: string;
}

export interface UiFinalizeFinding {
  rule: string;
  message: string;
  path?: string;
}

export interface UiFinalizeChecksResult {
  ok: boolean;
  reasonCode: UiReasonCode;
  gatesOk: boolean;
  evidenceOk: boolean;
  gates: UiPacketGate[];
  acs: UiPacketAc[];
  attachments: UiPacketAttachment[];
  unverified: string[];
  findings: UiFinalizeFinding[];
  evidenceDetail: string;
  manifest?: StrictEvidenceManifest;
}

export interface UiFinalizeChecksDependencies {
  runGates?: (options: UiGatesOptions, deps: UiGatesDependencies) => Promise<UiGatesResult>;
  archiveEvidence?: (
    input: Parameters<typeof archiveStrictEvidenceRound>[0],
  ) => Promise<StrictEvidenceBuildResult>;
  verifyEvidence?: (
    input: Parameters<typeof verifyStrictEvidenceRound>[0],
  ) => Promise<StrictEvidenceCheckResult>;
  gatesDependencies?: UiGatesDependencies;
  git?: GitClient;
}

function gateEntries(result: UiGatesResult): UiPacketGate[] {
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
    {
      name: 'audit-worktree',
      ok: worktreeAuditOk,
    },
    {
      name: 'audit-committed',
      ok: committedAuditOk,
    },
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
      ? { coverage: `lines ${coverage.linesPct}% / branches ${coverage.branchesPct}%` }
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
    const key = `${item.path}:${item.sha256}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    attachments.push({ path: item.path, sha256: item.sha256, kind: item.kind });
  }
  return attachments;
}

/** Reads an already sealed strict manifest from disk. */
async function loadSealedManifest(manifestPath: string): Promise<StrictEvidenceManifest | null> {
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

/**
 * Re-runs the frozen gates on the clean commit H, archives/verifies this round's evidence
 * and derives the per-AC results the packet carries.
 */
export async function runUiFinalizeChecks(
  input: UiFinalizeChecksInput,
  deps: UiFinalizeChecksDependencies = {},
): Promise<UiFinalizeChecksResult> {
  const cwd = path.resolve(input.cwd);
  const git = deps.git ?? new ExecGitClient();
  const findings: UiFinalizeFinding[] = [];
  const gates = deps.runGates ?? runUiGates;

  let gatesResult: UiGatesResult;
  try {
    gatesResult = await gates(
      {
        cwd,
        worktreeKey: input.worktreeKey,
        ...(input.specPath !== undefined ? { specPath: input.specPath } : {}),
        finalCommit: input.finalCommit,
      },
      deps.gatesDependencies ?? {},
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reasonCode: 'GATES_FAILED',
      gatesOk: false,
      evidenceOk: false,
      gates: [{ name: 'gates', ok: false, detail: message }],
      acs: [],
      attachments: [],
      unverified: [],
      findings: [{ rule: 'gates-error', message }],
      evidenceDetail: message,
    };
  }
  const gatesOk = gatesResult.ok;
  for (const finding of gatesResult.findings) {
    findings.push({
      rule: finding.rule,
      message: finding.message,
      ...('path' in finding && typeof finding.path === 'string' ? { path: finding.path } : {}),
    });
  }

  let manifest: StrictEvidenceManifest | undefined;
  let manifestPath = input.manifestPath;
  let evidenceOk = false;
  let evidenceDetail = 'no evidence manifest was produced for this round';
  const archive = deps.archiveEvidence ?? archiveStrictEvidenceRound;
  const verify = deps.verifyEvidence ?? verifyStrictEvidenceRound;
  if (input.reportPath !== undefined && input.specPath !== undefined) {
    try {
      const built = await archive({
        cwd,
        specPath: input.specPath,
        specSha256: input.specSha256 ?? '',
        runId: input.runId,
        round: input.round,
        commitSha: input.finalCommit,
        ...(input.baseSha !== undefined ? { baseSha: input.baseSha } : {}),
        ...(input.treeSha !== undefined ? { treeSha: input.treeSha } : {}),
        roundStartedAt: input.roundStartedAt ?? input.now ?? new Date().toISOString(),
        reportPath: input.reportPath,
        ...(input.outputDir !== undefined ? { outputDir: input.outputDir } : {}),
        scope: input.scope,
      });
      manifest = built.manifest;
      manifestPath = built.manifestPath;
      evidenceDetail = built.ok ? 'evidence archived for this round' : 'evidence is not fully verified';
    } catch (err) {
      evidenceDetail = err instanceof Error ? err.message : String(err);
      findings.push({ rule: 'evidence-archive-failed', message: evidenceDetail });
    }
  }
  if (manifest === undefined && manifestPath !== undefined) {
    const loaded = await loadSealedManifest(manifestPath);
    if (loaded === null) {
      evidenceDetail = `the sealed manifest at ${manifestPath} could not be read`;
      findings.push({ rule: 'evidence-manifest-invalid', message: evidenceDetail });
    } else {
      manifest = loaded;
    }
  }
  if (manifestPath !== undefined) {
    try {
      const check = await verify({
        cwd,
        manifestPath,
        expectedCommitSha: input.finalCommit,
        expectedRunId: input.runId,
        expectedRound: input.round,
        ...(input.specSha256 !== undefined ? { expectedSpecSha256: input.specSha256 } : {}),
      });
      evidenceOk = check.ok;
      if (!check.ok) {
        evidenceDetail = check.mismatches.join('; ') || check.reasonCodes.join(', ');
        findings.push({ rule: 'evidence-integrity', message: evidenceDetail });
      }
    } catch (err) {
      evidenceDetail = err instanceof Error ? err.message : String(err);
      findings.push({ rule: 'evidence-verify-failed', message: evidenceDetail });
    }
  }

  const acs: UiPacketAc[] = manifest
    ? manifest.entries.map((entry) => acEntryFromManifest(entry))
    : [];
  if (manifest === undefined && input.specPath !== undefined) {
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

  // A missing or tampered attachment leaves the affected AC unverified.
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
        message: `attachment ${broken} is missing or does not match its recorded digest`,
        path: broken,
      });
    }
  }

  const unverified = acs
    .filter((ac) => ac.status !== 'verified')
    .map((ac) => `${ac.id}: ${ac.status}`);
  for (const ac of acs) {
    if (ac.status !== 'verified') {
      findings.push({
        rule: `ac-${ac.status}`,
        message: `${ac.id} is ${ac.status}${ac.reasons && ac.reasons.length > 0 ? `: ${ac.reasons.join(', ')}` : ''}`,
      });
    }
  }

  const ok = gatesOk && evidenceOk && unverified.length === 0;
  return {
    ok,
    reasonCode: ok ? 'OK' : !gatesOk ? 'GATES_FAILED' : 'EVIDENCE_STALE',
    gatesOk,
    evidenceOk,
    gates: gateEntries(gatesResult),
    acs,
    attachments,
    unverified,
    findings,
    evidenceDetail,
    ...(manifest !== undefined ? { manifest } : {}),
  };
}
