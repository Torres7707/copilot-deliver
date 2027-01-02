import path from 'node:path';
import { NodeCommandRunner } from '../core/exec.js';
import {
  runUiFinalizeChecks,
  type UiFinalizeChecksDependencies,
} from './finalize-gates.js';
import {
  detectUiFinalizeDrift,
  type UiFinalizeDriftInput,
  type UiFinalizeDriftResult,
} from './finalize-drift.js';
import {
  buildFinalizeEnvelope,
  buildFinalizeReplayOutcome,
  persistFinalizePendingVerifier,
  persistFinalizeStale,
  type UiFinalizeOutcome,
  type UiFinalizeStoreOptions,
} from './finalize-state.js';
import {
  readSealedUiPacket,
  sealUiPacket,
  verifyUiPacketAttachments,
  writeUiCurrentPointer,
  writeUiRoundReport,
  type UiPacketDocument,
} from './packet.js';
import { UiProtocolError } from './protocol.js';
import { applyRepairRequest } from './repair.js';
import { runSpecPath, runSpecSha } from './resolve.js';
import type { ReviewDimensions } from './review-policy.js';
import { resolveWorktreeScope } from './scope.js';
import { loadUiRunState, saveUiRunState, type UiRunState } from './store.js';

export { commitUiRun } from './commit.js';
export type { UiCommitOutcome, UiCommitRequest } from './commit.js';
export { readSealedUiPacket, sealUiPacket } from './packet.js';
export type { SealedUiPacket } from './packet.js';

export const FINALIZE_ALLOWED_PHASES = [
  'stage3',
  'pending_verifier',
  'repair',
] as const;

export interface UiFinalizeRequest {
  repoRoot: string;
  cwd?: string;
  runId: string;
  scope: string;
  stateDir: string;
  evidenceOutputDir?: string;
  /** The delivery commit H; defaults to the commit recorded by the commit step. */
  commitSha?: string;
  round?: number;
  specPath?: string;
  specSha256?: string;
  worktreeKey?: string;
  /** Fresh report archived into this round. */
  reportPath?: string;
  /** Existing sealed manifest that is re-verified instead of a fresh archive. */
  manifestPath?: string;
  roundStartedAt?: string;
  now?: string;
}

export type { UiFinalizeOutcome, UiHandoffTarget } from './finalize-state.js';

export interface UiFinalizeDependencies extends UiFinalizeChecksDependencies {
  detectDrift?: (input: UiFinalizeDriftInput) => Promise<UiFinalizeDriftResult>;
  sealPacket?: typeof sealUiPacket;
  writeReport?: typeof writeUiRoundReport;
  writePointer?: typeof writeUiCurrentPointer;
  commandRunner?: NodeCommandRunner;
  /**
   * Assets the fixtures commit before the delivery commit H so the frozen delivery surface
   * contains the trusted commands; production leaves this undefined. The same hook runs for
   * the provided-evidence path, before the round starts.
   */
  prepare?: () => Promise<void>;
}

interface PacketRef {
  path: string;
  sha256: string;
  round: number;
}

function findPacketRef(
  receiptRefs: readonly unknown[],
  round: number,
): PacketRef | undefined {
  let matched: PacketRef | undefined;
  for (const entry of receiptRefs) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    if (!('kind' in entry) || entry.kind !== 'ui_packet') {
      continue;
    }
    if (
      'path' in entry &&
      typeof entry.path === 'string' &&
      'sha256' in entry &&
      typeof entry.sha256 === 'string' &&
      'round' in entry &&
      typeof entry.round === 'number' &&
      entry.round === round
    ) {
      matched = { path: entry.path, sha256: entry.sha256, round: entry.round };
    }
  }
  return matched;
}

async function persistStaleAndThrow(
  storeOptions: UiFinalizeStoreOptions,
  run: UiRunState,
  request: UiFinalizeRequest,
  reasons: readonly string[],
): Promise<never> {
  const persisted = await persistFinalizeStale(storeOptions, run, reasons);
  throw new UiProtocolError(`Finalize refused: ${reasons.join('; ')}`, {
    reasonCode: 'STALE',
    exitCode: 2,
    details: {
      runId: request.runId,
      phase: 'stale',
      persisted: true,
      rev: persisted.rev,
      invalidation: [...reasons],
    },
  });
}

function specActionOf(run: UiRunState): 'create' | 'adopt' {
  if (typeof run.specDigest === 'object' && run.specDigest !== null) {
    return run.specDigest.action === 'create' ? 'create' : 'adopt';
  }
  return 'adopt';
}

/**
 * Finalizes a delivery: re-runs the frozen gates on the clean commit H, archives and
 * re-verifies this round's evidence, seals the immutable packet with its digest written
 * outside the packet, and permanently records `pending_verifier` (or `stale` on drift).
 */
export async function finalizeUiRun(
  request: UiFinalizeRequest,
  deps: UiFinalizeDependencies = {},
): Promise<UiFinalizeOutcome> {
  const cwd = path.resolve(request.cwd ?? request.repoRoot);
  const runner = deps.commandRunner ?? new NodeCommandRunner();
  const scope = request.scope;
  const stateDir = request.stateDir;

  const run = await loadUiRunState({
    repoRoot: request.repoRoot,
    stateDir,
    scope,
    runId: request.runId,
  });
  if (!run) {
    throw new UiProtocolError(`Unknown ui run: ${request.runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
      details: { runId: request.runId, scope },
    });
  }
  if (!(FINALIZE_ALLOWED_PHASES as readonly string[]).includes(run.phase)) {
    throw new UiProtocolError(`finalize is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'finalize', phase: run.phase },
    });
  }

  const commitSha = request.commitSha ?? run.expectedHead;
  if (commitSha === undefined) {
    throw new UiProtocolError('finalize requires the delivery commit H', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
      details: { runId: request.runId },
    });
  }
  const round = request.round ?? run.round ?? 1;
  const specPath = request.specPath ?? runSpecPath(run);
  const specSha256 = request.specSha256 ?? runSpecSha(run);
  const worktreeKey =
    request.worktreeKey ?? (await resolveWorktreeScope({ cwd, commandRunner: runner })).worktreeKey;
  const evidenceOutputDir = request.evidenceOutputDir ?? '.copilot-deliver/evidence';
  const storeOptions: UiFinalizeStoreOptions = {
    repoRoot: request.repoRoot,
    stateDir,
    scope,
    runId: request.runId,
    ...(request.now !== undefined ? { now: request.now } : {}),
  };

  // Assets the fixture workflow commits before the delivery commit H so the frozen delivery
  // surface contains the trusted commands; production leaves this undefined.
  if (deps.prepare !== undefined) {
    await deps.prepare();
  }

  // Drift is permanently recorded by finalize (the locked writer) before any replay is considered.
  const drift = await (deps.detectDrift ?? detectUiFinalizeDrift)({
    cwd,
    expectedCommit: commitSha,
    ...(run.tree !== undefined ? { expectedTree: run.tree } : {}),
    ...(specSha256 !== undefined ? { expectedSpecSha256: specSha256 } : {}),
    ...(specPath !== undefined ? { specPath } : {}),
    commandRunner: runner,
  });
  if (!drift.fresh) {
    return persistStaleAndThrow(storeOptions, run, request, drift.reasons);
  }

  // Replay: the packet is already sealed and its external digest still matches, and the
  // sealed round still matches the recorded commit, spec and attachment bytes.
  if (run.phase === 'pending_verifier') {
    const ref = findPacketRef(run.receiptRefs, round);
    if (ref !== undefined) {
      const sealed = await readSealedUiPacket({
        repoRoot: request.repoRoot,
        evidenceOutputDir,
        scope,
        runId: request.runId,
        round: ref.round,
        expectedSha256: ref.sha256,
      });
      if (sealed !== null) {
        const replayReasons: string[] = [];
        if (sealed.document.commitSha !== commitSha) {
          replayReasons.push(
            `commit drift: the sealed packet records ${sealed.document.commitSha}, not ${commitSha}`,
          );
        }
        if (specSha256 !== undefined && sealed.document.spec.sha256 !== specSha256) {
          replayReasons.push(
            'spec drift: the sealed packet does not match the recorded specification digest',
          );
        }
        const attachments = await verifyUiPacketAttachments({
          repoRoot: request.repoRoot,
          evidenceOutputDir,
          scope,
          runId: request.runId,
          round: ref.round,
          attachments: sealed.document.attachments,
        });
        if (attachments.missing.length > 0) {
          replayReasons.push(`attachment drift: missing ${attachments.missing.join(', ')}`);
        }
        if (attachments.mismatched.length > 0) {
          replayReasons.push(
            `attachment drift: mismatched ${attachments.mismatched.join(', ')}`,
          );
        }
        if (replayReasons.length > 0) {
          return persistStaleAndThrow(storeOptions, run, request, replayReasons);
        }
        return buildFinalizeReplayOutcome({
          run,
          scope,
          commitSha,
          sealed,
          round: ref.round,
        });
      }
    }
  }

  const checks = await runUiFinalizeChecks(
    {
      cwd,
      worktreeKey,
      runId: request.runId,
      scope,
      round,
      finalCommit: commitSha,
      ...(specPath !== undefined ? { specPath } : {}),
      ...(specSha256 !== undefined ? { specSha256 } : {}),
      ...(run.baseSha !== undefined ? { baseSha: run.baseSha } : {}),
      ...(run.tree !== undefined ? { treeSha: run.tree } : {}),
      ...(request.reportPath !== undefined ? { reportPath: request.reportPath } : {}),
      ...(request.manifestPath !== undefined ? { manifestPath: request.manifestPath } : {}),
      outputDir: evidenceOutputDir,
      ...(request.roundStartedAt !== undefined ? { roundStartedAt: request.roundStartedAt } : {}),
      ...(request.now !== undefined ? { now: request.now } : {}),
    },
    {
      ...(deps.runGates !== undefined ? { runGates: deps.runGates } : {}),
      ...(deps.gatesDependencies !== undefined ? { gatesDependencies: deps.gatesDependencies } : {}),
      ...(deps.archiveEvidence !== undefined ? { archiveEvidence: deps.archiveEvidence } : {}),
      ...(deps.verifyEvidence !== undefined ? { verifyEvidence: deps.verifyEvidence } : {}),
      ...(deps.git !== undefined ? { git: deps.git } : {}),
    },
  );

  if (!checks.ok) {
    const errorText = [
      ...checks.findings.map((finding) => finding.message),
      checks.evidenceDetail,
    ]
      .filter((entry) => entry.length > 0)
      .join('; ');
    const issues = checks.findings
      .map((finding) => finding.message)
      .filter((message) => message.length > 0);
    const transition = await applyRepairRequest(
      run,
      { error: errorText, ...(issues.length > 0 ? { issues } : {}) },
      { repoRoot: request.repoRoot, ...(request.now !== undefined ? { now: request.now } : {}) },
    );
    const state = await saveUiRunState({
      repoRoot: request.repoRoot,
      stateDir,
      scope,
      runId: request.runId,
      state: transition.state,
      expectedRev: run.rev,
      ...(request.now !== undefined ? { now: request.now } : {}),
    });
    return {
      phase: transition.phase,
      reasonCode: transition.reasonCode,
      resultKind: transition.resultKind,
      exitCode: transition.exitCode,
      commitSha,
      review: (state.review ?? {}) as ReviewDimensions,
      invalidation: state.invalidation.map((entry) =>
        typeof entry === 'string' ? entry : entry.reason,
      ),
      findings: checks.findings,
      state,
      envelope: buildFinalizeEnvelope({
        run: state,
        scope,
        phase: transition.phase,
        nextAction: transition.nextAction,
        reasonCode: transition.reasonCode,
        resultKind: transition.resultKind,
        facts: transition.facts,
        artifacts: transition.artifacts,
        userMessage: transition.userMessage,
      }),
      replayed: false,
    };
  }

  const now = request.now ?? new Date().toISOString();
  const document: UiPacketDocument = {
    schemaVersion: 'ui-packet-v1',
    runId: request.runId,
    scope,
    round,
    commitSha,
    ...(run.tree !== undefined ? { treeSha: run.tree } : {}),
    ...(run.baseSha !== undefined ? { baseSha: run.baseSha } : {}),
    ...(run.startHead !== undefined ? { startHead: run.startHead } : {}),
    spec: {
      path: specPath ?? 'docs/specs/unknown.md',
      sha256: specSha256 ?? '0'.repeat(64),
      action: specActionOf(run),
    },
    links: { report: 'report.md', attachments: 'attachments/', evidence: 'evidence.json' },
    acs: checks.acs,
    attachments: checks.attachments,
    gates: checks.gates,
    exceptions: checks.findings.map((finding) => finding.message),
    risks: ['The delivery commit is local only; no push or PR was created.'],
    rollback: `Revert the delivery commit ${commitSha} with a maintainer-confirmed reverse revert and rerun the frozen gates; no automatic reset or push is performed.`,
    unverified: checks.unverified,
    generatedAt: now,
  };
  const seal = deps.sealPacket ?? sealUiPacket;
  const sealed = await seal({
    repoRoot: request.repoRoot,
    evidenceOutputDir,
    scope,
    runId: request.runId,
    round,
    document,
  });
  const writeReport = deps.writeReport ?? writeUiRoundReport;
  const reportPath = await writeReport({
    repoRoot: request.repoRoot,
    evidenceOutputDir,
    scope,
    runId: request.runId,
    round,
    document: sealed.document,
    packetSha256: sealed.sha256,
    packetRelativePath: sealed.relativePath,
  });
  const writePointer = deps.writePointer ?? writeUiCurrentPointer;
  await writePointer({
    repoRoot: request.repoRoot,
    evidenceOutputDir,
    scope,
    runId: request.runId,
    round,
    packet: { path: sealed.relativePath, sha256: sealed.sha256 },
    now,
  });

  const state = await persistFinalizePendingVerifier(storeOptions, run, {
    commitSha,
    ...(run.tree !== undefined ? { treeSha: run.tree } : {}),
    packet: { path: sealed.relativePath, sha256: sealed.sha256 },
    round,
  });
  const envelope = buildFinalizeEnvelope({
    run: state,
    scope,
    phase: 'pending_verifier',
    nextAction: 'prepare_handoff',
    reasonCode: 'PENDING_VERIFIER',
    resultKind: 'pending_verifier',
    facts: {
      round,
      commitSha,
      ...(specSha256 !== undefined ? { specSha256 } : {}),
      packet: { path: sealed.relativePath, sha256: sealed.sha256 },
      review: state.review ?? {},
      invalidation: [],
    },
    artifacts: { reportPath, packetPath: sealed.relativePath },
    userMessage:
      'Delivery sealed: packet and deterministic report are written; persisted state stays pending_verifier because no verifiable review receipt exists.',
  });
  return {
    phase: 'pending_verifier',
    reasonCode: 'PENDING_VERIFIER',
    resultKind: 'pending_verifier',
    exitCode: 0,
    commitSha,
    packet: sealed,
    target: {
      runId: request.runId,
      scope,
      round,
      commitSha,
      packet: { path: sealed.relativePath, sha256: sealed.sha256 },
    },
    review: (state.review ?? {}) as ReviewDimensions,
    invalidation: [],
    findings: checks.findings,
    state,
    envelope,
    replayed: false,
  };
}
