import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG_FILENAME, createDefaultConfig, parseConfigJson } from '../core/config.js';
import { readFileIfExists } from './store-atomic.js';
import { UiProtocolError, type UiEnvelope, type UiPhase, type UiReasonCode, type UiResultKind, type UiStepAction, type UiTrust } from './protocol.js';
import { buildUiEnvelope, makeUiResult } from './protocol.js';
import { buildNoReceiptReview, buildRevokedReview, type ReviewDimensions } from './review-policy.js';
import { assertReportEnvelopeReadOnly } from './review-report.js';
import { runSpecPath, runSpecSha, uiNextActionForPhase } from './resolve.js';
import { uiTrustForOrigin } from './resolve-trust.js';
import { resolveWorktreeScope, uiReportPath, type WorktreeScope } from './scope.js';
import { listUiRunStates, type UiRunState } from './store.js';
import type { CommandRunner } from '../core/exec.js';
import {
  candidateRank,
  collectOwnedBranchRuns,
  listExistingGenerationScopes,
  listOtherLocalBranchRefs,
} from './transition-guards.js';

export interface ResolveUiScopeForCwdOptions {
  cwd: string;
  projectRoot?: string;
  generation?: number;
  commandRunner?: CommandRunner;
}

/** Resolves the project-scoped worktree scope, inferring projectRoot from `cwd` when omitted. */
export async function resolveUiScopeForCwd(
  options: ResolveUiScopeForCwdOptions,
): Promise<WorktreeScope> {
  const base = await resolveWorktreeScope({
    cwd: options.cwd,
    commandRunner: options.commandRunner,
  });
  let effectiveProjectRoot = options.projectRoot;
  if (effectiveProjectRoot === undefined) {
    let canonicalCwd: string;
    try {
      canonicalCwd = await realpath(options.cwd);
    } catch {
      canonicalCwd = path.resolve(options.cwd);
    }
    const relative = path.relative(base.identity.worktreeRoot, canonicalCwd);
    if (
      relative.length > 0 &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      effectiveProjectRoot = relative;
    }
  }
  return resolveWorktreeScope({
    cwd: options.cwd,
    ...(effectiveProjectRoot !== undefined ? { projectRoot: effectiveProjectRoot } : {}),
    ...(options.generation !== undefined ? { generation: options.generation } : {}),
    commandRunner: options.commandRunner,
  });
}

export interface LocatedUiRun {
  run: UiRunState;
  scopeId: string;
  /** Current worktree scope with `scope` pointing at the run record's actual scope. */
  scope: WorktreeScope;
}

/**
 * Locates a run strictly within owned scopes derived from `currentScope.worktreeKey`, probing
 * existing generations per branch and preferring active copies over sealed stale migrations.
 */
export async function locateUiRun(
  root: string,
  stateDir: string,
  runId: string,
  currentScope: WorktreeScope,
  commandRunner?: CommandRunner,
): Promise<LocatedUiRun> {
  const currentBranchCandidates = await collectOwnedBranchRuns(
    root,
    stateDir,
    currentScope.worktreeKey,
    currentScope.branchRef,
    runId,
  );
  let candidates = currentBranchCandidates;
  if (!currentBranchCandidates.some((candidate) => candidate.run.phase !== 'stale')) {
    const otherBranchRefs = await listOtherLocalBranchRefs(
      root,
      currentScope.branchRef,
      commandRunner,
    );
    for (const branchRef of otherBranchRefs) {
      candidates = [
        ...candidates,
        ...(await collectOwnedBranchRuns(
          root,
          stateDir,
          currentScope.worktreeKey,
          branchRef,
          runId,
        )),
      ];
    }
  }
  if (candidates.length === 0) {
    throw new UiProtocolError(`Unknown ui run: ${runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
      details: { runId },
    });
  }
  const sorted = [...candidates].sort((left, right) => {
    const rank = candidateRank(left, currentScope) - candidateRank(right, currentScope);
    if (rank !== 0) return rank;
    if (left.generation !== right.generation) return right.generation - left.generation;
    return left.branchRef.localeCompare(right.branchRef);
  });
  const best = sorted[0];
  if (best === undefined) {
    throw new UiProtocolError(`Unknown ui run: ${runId}`, {
      reasonCode: 'UNKNOWN_RUN',
      exitCode: 1,
      details: { runId },
    });
  }
  return {
    run: best.run,
    scopeId: best.scopeId,
    scope: {
      ...currentScope,
      branchRef: best.branchRef,
      generation: best.generation,
      scope: best.scopeId,
    },
  };
}

export interface PacketRefInfo {
  path: string;
  sha256: string;
  round?: number;
}

export function readPacketRef(receiptRefs: readonly unknown[]): PacketRefInfo | undefined {
  let latest: PacketRefInfo | undefined;
  for (const entry of receiptRefs) {
    if (typeof entry !== 'object' || entry === null) continue;
    const candidate = entry as { kind?: unknown; path?: unknown; sha256?: unknown; round?: unknown };
    if (
      candidate.kind === 'ui_packet' &&
      typeof candidate.path === 'string' &&
      typeof candidate.sha256 === 'string'
    ) {
      latest = {
        path: candidate.path,
        sha256: candidate.sha256,
        ...(typeof candidate.round === 'number' ? { round: candidate.round } : {}),
      };
    }
  }
  return latest;
}

export function resultKindForPhase(phase: UiPhase): UiResultKind {
  switch (phase) {
    case 'awaiting_approval':
      return 'awaiting_approval';
    case 'awaiting_clarification':
      return 'awaiting_clarification';
    case 'pending_verifier':
      return 'pending_verifier';
    case 'blocked':
      return 'blocked';
    case 'stale':
      return 'stale';
    default:
      return 'in_progress';
  }
}

export function trustForRun(run: UiRunState): UiTrust {
  return uiTrustForOrigin(run.origin);
}

export function envelopeForTransition(input: {
  run: UiRunState;
  savedRev: number;
  scopeId: string;
  opId: string | null;
  phase: UiPhase;
  nextAction: UiStepAction | null;
  reasonCode: UiReasonCode;
  resultKind: UiResultKind;
  facts: Record<string, unknown>;
  artifacts: Record<string, unknown>;
  userMessage: string;
  choices?: Array<{ id: string; label: string }>;
}): UiEnvelope {
  return buildUiEnvelope({
    runId: input.run.runId,
    rev: input.savedRev,
    scope: input.scopeId,
    phase: input.phase,
    nextAction: input.nextAction,
    opId: input.opId,
    reasonCode: input.reasonCode,
    ...(input.choices !== undefined ? { choices: input.choices } : {}),
    facts: input.facts,
    artifacts: input.artifacts,
    trust: trustForRun(input.run),
    result: makeUiResult(input.resultKind),
    userMessage: input.userMessage,
  });
}

export function recoveredEnvelope(input: {
  run: UiRunState;
  scopeId: string;
  opId: string;
}): UiEnvelope {
  const packet = readPacketRef(input.run.receiptRefs);
  const phase = input.run.phase;
  return buildUiEnvelope({
    runId: input.run.runId,
    rev: input.run.rev,
    scope: input.scopeId,
    phase,
    nextAction: uiNextActionForPhase(phase),
    opId: input.opId,
    reasonCode: 'IDEMPOTENT_REPLAY',
    facts: {
      ...(input.run.questions !== undefined ? { questions: input.run.questions } : {}),
      ...(input.run.expectedHead !== undefined ? { commitSha: input.run.expectedHead } : {}),
      ...(input.run.tree !== undefined ? { treeSha: input.run.tree } : {}),
      ...(packet !== undefined ? { packet: { path: packet.path, sha256: packet.sha256 } } : {}),
    },
    artifacts: {},
    trust: trustForRun(input.run),
    result: makeUiResult(resultKindForPhase(phase)),
    userMessage: 'Recovered completed step after interruption; no side effect was repeated.',
  });
}

export async function readOutputDir(root: string): Promise<string> {
  const raw = await readFileIfExists(path.join(root, DEFAULT_CONFIG_FILENAME), {
    rootDir: root,
    label: 'ui config',
  }).catch(() => null);
  if (raw !== null) {
    try {
      return parseConfigJson(raw, DEFAULT_CONFIG_FILENAME).evidence.outputDir;
    } catch {
      // A broken config must not turn the pure report into a writer or crash.
    }
  }
  return createDefaultConfig().evidence.outputDir;
}

function reviewForReport(run: UiRunState): ReviewDimensions {
  if (run.phase === 'stale' || run.phase === 'blocked') {
    return buildRevokedReview();
  }
  if (run.review !== undefined) {
    return {
      deterministic: run.review.deterministic ?? 'unknown',
      reviewOpinion: run.review.reviewOpinion ?? 'missing',
      modelIdentity: run.review.modelIdentity ?? 'unknown',
      context: run.review.context ?? 'unknown',
      readOnly: run.review.readOnly ?? 'unknown',
      receipt: run.review.receipt ?? 'missing',
      overall: run.review.overall ?? 'pending',
    } as ReviewDimensions;
  }
  return run.phase === 'pending_verifier' ? buildNoReceiptReview() : buildNoReceiptReview('unknown');
}

function reportUserMessage(phase: UiPhase): string {
  if (phase === 'stale') {
    return 'Read-only report: the run is stale with revoked eligibility/evidence/review; this report writes nothing and cannot remember restored drift.';
  }
  if (phase === 'blocked') {
    return 'Read-only report: the run is blocked; this report writes nothing and never claims a pass.';
  }
  if (phase === 'pending_verifier') {
    return 'Read-only report: persisted state remains pending_verifier with no verifiable review receipt; chat opinions are repair input only, not a recorded review.';
  }
  return `Read-only report for phase ${phase}; no files, state, receipts or invalidations were written.`;
}

function reportReason(phase: UiPhase): UiReasonCode {
  if (phase === 'stale') return 'STALE';
  if (phase === 'blocked') return 'BLOCKED';
  if (phase === 'pending_verifier') return 'WAITING_VERIFIER';
  return 'OK';
}

/** Pure read-only `ui report`: reads persisted facts and never writes files/state/locks. */
export async function buildUiReportEnvelope(
  options: { cwd: string; run?: string; stateDir?: string; projectRoot?: string },
  commandRunner: CommandRunner,
): Promise<UiEnvelope> {
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const currentScope = await resolveUiScopeForCwd({
    cwd: options.cwd,
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    commandRunner,
  });
  const root = currentScope.identity.worktreeRoot;
  let located: LocatedUiRun;
  if (options.run !== undefined) {
    located = await locateUiRun(root, stateDir, options.run, currentScope, commandRunner);
  } else {
    const generations = await listExistingGenerationScopes(
      root,
      stateDir,
      currentScope.worktreeKey,
      currentScope.branchRef,
    );
    const entries: Array<{ run: UiRunState; generation: number; scopeId: string }> = [];
    for (const { scopeId, generation } of generations) {
      const runs = await listUiRunStates({ repoRoot: root, stateDir, scope: scopeId });
      for (const run of runs) entries.push({ run, generation, scopeId });
    }
    if (entries.length === 0) {
      throw new UiProtocolError('No ui run exists in this scope; pass --run <id>', {
        reasonCode: 'NO_CANDIDATE',
        exitCode: 2,
      });
    }
    const nonStale = entries.filter((entry) => entry.run.phase !== 'stale');
    const pool = nonStale.length > 0 ? nonStale : entries;
    const highestGeneration = Math.max(...pool.map((entry) => entry.generation));
    const atHighest = pool.filter((entry) => entry.generation === highestGeneration);
    if (atHighest.length > 1) {
      throw new UiProtocolError('Multiple ui runs exist; pass --run <id>', {
        reasonCode: 'ACTIVE_RUN',
        exitCode: 0,
        details: { runIds: atHighest.map((entry) => entry.run.runId) },
      });
    }
    const chosen = atHighest[0];
    if (chosen === undefined) {
      throw new UiProtocolError('No ui run exists in this scope; pass --run <id>', {
        reasonCode: 'NO_CANDIDATE',
        exitCode: 2,
      });
    }
    located = {
      run: chosen.run,
      scopeId: chosen.scopeId,
      scope: {
        ...currentScope,
        generation: chosen.generation,
        scope: chosen.scopeId,
      },
    };
  }
  const run = located.run;
  const outputDir = await readOutputDir(root);
  const packet = readPacketRef(run.receiptRefs);
  const specPath = runSpecPath(run) ?? '';
  const specSha256 = runSpecSha(run) ?? '';
  const reportPath =
    packet !== undefined
      ? path
          .relative(
            root,
            uiReportPath(root, outputDir, located.scopeId, run.runId, packet.round ?? run.round),
          )
          .split(path.sep)
          .join('/')
      : undefined;
  const envelope = buildUiEnvelope({
    runId: run.runId,
    rev: run.rev,
    scope: located.scopeId,
    phase: run.phase,
    nextAction: uiNextActionForPhase(run.phase),
    opId: null,
    reasonCode: reportReason(run.phase),
    choices: [],
    facts: {
      round: run.round,
      commitSha: run.expectedHead ?? '',
      baseSha: run.baseSha ?? '',
      specPath,
      specSha256,
      packet: packet !== undefined ? { path: packet.path, sha256: packet.sha256 } : { path: '', sha256: '' },
      review: reviewForReport(run),
      invalidation: run.invalidation,
    },
    artifacts: reportPath !== undefined ? { reportPath } : {},
    trust: trustForRun(run),
    result: makeUiResult(resultKindForPhase(run.phase)),
    userMessage: reportUserMessage(run.phase),
  });
  assertReportEnvelopeReadOnly(envelope);
  return envelope;
}
