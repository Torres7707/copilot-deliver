import path from 'node:path';
import { ExecGitClient, type GitClient } from '../core/git.js';
import {
  archiveStrictEvidenceRound,
  verifyStrictEvidenceRound,
  type StrictEvidenceBuildResult,
} from './evidence.js';
import type { StrictEvidenceCheckResult, StrictEvidenceManifest } from './evidence-manifest.js';
import {
  runUiGates,
  type UiGatesDependencies,
  type UiGatesOptions,
  type UiGatesResult,
} from './gates.js';
import type { UiPacketAc, UiPacketAttachment, UiPacketGate } from './packet.js';
import type { UiReasonCode } from './protocol.js';
import {
  deriveUiCheckResults,
  loadSealedManifest,
  uiGateEntries,
  type UiFinalizeFinding,
} from './finalize-results.js';
import {
  buildUiExecutionEnv,
  readUiFrozenFacts,
  runUiProductionRound,
} from './finalize-round.js';

export type { UiFinalizeFinding } from './finalize-results.js';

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
  /**
   * Assets the fixtures commit before the delivery commit H so the frozen
   * delivery surface contains the trusted commands. Production leaves this undefined.
   */
  prepare?: () => Promise<void>;
}

function failure(input: {
  reasonCode: UiReasonCode;
  message: string;
  rule: string;
}): UiFinalizeChecksResult {
  return {
    ok: false,
    reasonCode: input.reasonCode,
    gatesOk: false,
    evidenceOk: false,
    gates: [{ name: 'gates', ok: false, detail: input.message }],
    acs: [],
    attachments: [],
    unverified: [],
    findings: [{ rule: input.rule, message: input.message }],
    evidenceDetail: input.message,
  };
}

/**
 * The production default path: the round obtains the frozen configuration and the git facts,
 * isolates the stale artifacts, runs the trusted command on the clean H with the round
 * execution context, and archives and re-verifies the report it produced.
 */
async function runProductionChecks(
  input: UiFinalizeChecksInput,
  deps: UiFinalizeChecksDependencies,
): Promise<UiFinalizeChecksResult> {
  const cwd = path.resolve(input.cwd);
  if (input.baseSha === undefined || input.specPath === undefined) {
    return failure({
      reasonCode: 'PRECONDITION_FAILED',
      rule: 'production-facts-missing',
      message: 'The production round requires the frozen baseline B and the specification path',
    });
  }
  const round = await runUiProductionRound(
    {
      cwd,
      worktreeKey: input.worktreeKey,
      runId: input.runId,
      scope: input.scope,
      round: input.round,
      finalCommit: input.finalCommit,
      baseSha: input.baseSha,
      specPath: input.specPath,
      ...(input.specSha256 !== undefined ? { specSha256: input.specSha256 } : {}),
      ...(input.treeSha !== undefined ? { treeSha: input.treeSha } : {}),
      ...(input.outputDir !== undefined ? { outputDir: input.outputDir } : {}),
    },
    {
      ...(deps.runGates !== undefined ? { runGates: deps.runGates } : {}),
      ...(deps.gatesDependencies !== undefined ? { gatesDependencies: deps.gatesDependencies } : {}),
      ...(deps.archiveEvidence !== undefined ? { archiveEvidence: deps.archiveEvidence } : {}),
      ...(deps.verifyEvidence !== undefined ? { verifyEvidence: deps.verifyEvidence } : {}),
      ...(deps.git !== undefined ? { git: deps.git } : {}),
    },
  );
  const derived = await deriveUiCheckResults({
    cwd,
    runId: input.runId,
    scope: input.scope,
    round: input.round,
    finalCommit: input.finalCommit,
    ...(input.outputDir !== undefined ? { outputDir: input.outputDir } : {}),
    ...(input.specPath !== undefined ? { specPath: input.specPath } : {}),
    ...(round.manifest !== undefined ? { manifest: round.manifest } : {}),
    ...(deps.git !== undefined ? { git: deps.git } : {}),
  });
  const gatesOk = round.gates?.ok === true;
  const findings = [...round.findings, ...derived.findings];
  const ok = round.ok && gatesOk && derived.unverified.length === 0;
  const reasonCode: UiReasonCode = ok
    ? 'OK'
    : !gatesOk
      ? 'GATES_FAILED'
      : derived.unverified.length > 0 || round.reasonCode === 'OK'
        ? 'EVIDENCE_STALE'
        : round.reasonCode;
  return {
    ok,
    reasonCode,
    gatesOk,
    evidenceOk: round.ok,
    gates: round.gates !== undefined ? uiGateEntries(round.gates) : [],
    acs: derived.acs,
    attachments: derived.attachments,
    unverified: derived.unverified,
    findings,
    evidenceDetail: round.evidenceDetail,
    ...(round.manifest !== undefined ? { manifest: round.manifest } : {}),
  };
}

/**
 * The provided-evidence path: the caller hands over a fresh report or a sealed manifest that is
 * re-verified against the clean commit H. The report is still archived and re-checked; an old
 * manifest never passes the integrity check.
 */
async function runProvidedChecks(
  input: UiFinalizeChecksInput,
  deps: UiFinalizeChecksDependencies,
): Promise<UiFinalizeChecksResult> {
  const cwd = path.resolve(input.cwd);
  const git = deps.git ?? new ExecGitClient();
  const findings: UiFinalizeFinding[] = [];
  const gates = deps.runGates ?? runUiGates;

  let env: NodeJS.ProcessEnv | undefined;
  if (input.baseSha !== undefined && input.specPath !== undefined) {
    try {
      const frozen = await readUiFrozenFacts({
        cwd,
        baseSha: input.baseSha,
        finalCommit: input.finalCommit,
        specPath: input.specPath,
        git,
      });
      env = buildUiExecutionEnv({
        runId: input.runId,
        round: input.round,
        commitSha: input.finalCommit,
        baseSha: input.baseSha,
        treeSha: input.treeSha ?? frozen.treeSha,
        specPath: input.specPath,
        specSha256: input.specSha256 ?? frozen.specSha256,
        configSha256: frozen.configSha256,
      });
    } catch {
      env = undefined;
    }
  }

  let gatesResult: UiGatesResult;
  try {
    gatesResult = await gates(
      {
        cwd,
        worktreeKey: input.worktreeKey,
        ...(input.specPath !== undefined ? { specPath: input.specPath } : {}),
        finalCommit: input.finalCommit,
        ...(env !== undefined ? { env } : {}),
      },
      deps.gatesDependencies ?? {},
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failure({ reasonCode: 'GATES_FAILED', rule: 'gates-error', message });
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
      evidenceDetail = built.ok
        ? 'evidence archived for this round'
        : 'evidence is not fully verified';
    } catch (err) {
      evidenceDetail = err instanceof Error ? err.message : String(err);
      findings.push({ rule: 'evidence-archive-failed', message: evidenceDetail });
    }
  }
  if (manifest === undefined && manifestPath !== undefined) {
    const loaded = await loadSealedManifest(manifestPath);
    if (loaded === null) {
      evidenceDetail = 'the sealed manifest at ' + manifestPath + ' could not be read';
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

  const derived = await deriveUiCheckResults({
    cwd,
    runId: input.runId,
    scope: input.scope,
    round: input.round,
    finalCommit: input.finalCommit,
    ...(input.outputDir !== undefined ? { outputDir: input.outputDir } : {}),
    ...(input.specPath !== undefined ? { specPath: input.specPath } : {}),
    ...(manifest !== undefined ? { manifest } : {}),
    git,
  });
  const allFindings = [...findings, ...derived.findings];
  const ok = gatesOk && evidenceOk && derived.unverified.length === 0;
  return {
    ok,
    reasonCode: ok ? 'OK' : !gatesOk ? 'GATES_FAILED' : 'EVIDENCE_STALE',
    gatesOk,
    evidenceOk,
    gates: uiGateEntries(gatesResult),
    acs: derived.acs,
    attachments: derived.attachments,
    unverified: derived.unverified,
    findings: allFindings,
    evidenceDetail,
    ...(manifest !== undefined ? { manifest } : {}),
  };
}

/**
 * Re-runs the frozen gates on the clean commit H, archives/verifies this round's evidence
 * and derives the per-AC results the packet carries. Without a provided report or manifest the
 * production round produces and verifies its own report.
 */
export async function runUiFinalizeChecks(
  input: UiFinalizeChecksInput,
  deps: UiFinalizeChecksDependencies = {},
): Promise<UiFinalizeChecksResult> {
  if (input.reportPath === undefined && input.manifestPath === undefined) {
    return runProductionChecks(input, deps);
  }
  return runProvidedChecks(input, deps);
}
