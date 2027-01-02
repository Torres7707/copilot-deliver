import type { AcceptanceCriterion } from '../core/spec-parser.js';
import type { DeliverConfig } from '../core/config.js';
import {
  type UiExitCode,
  type UiPhase,
  type UiReasonCode,
  type UiResultKind,
  type UiStepAction,
} from './protocol.js';
import type { RedCaseObservation } from './red.js';
import { invalidateStage1SliceRecord } from './slices.js';
import type { Stage1EvidenceMode, Stage1RunnerRequest } from './stage1-runner.js';
import type { UiRunState } from './store-run.js';

export interface UiStage1TransitionResult {
  state: UiRunState;
  phase: UiPhase;
  nextAction: UiStepAction | null;
  reasonCode: UiReasonCode;
  resultKind: UiResultKind;
  exitCode: UiExitCode;
  facts: Record<string, unknown>;
  artifacts: Record<string, unknown>;
  userMessage: string;
}

export interface Stage1RedObservationInput {
  cases: RedCaseObservation[];
  commandExitCode: number;
}

/** The Stage 1 suite runner; the default is the real UI runner over the frozen config. */
export type Stage1TestRunner = (
  request: Stage1RunnerRequest,
) => Promise<Stage1RedObservationInput>;

export interface Stage1Context {
  repoRoot: string;
  config: DeliverConfig;
  baseSha: string;
  now?: string;
  runTests?: Stage1TestRunner;
  /** Config frozen at the baseline commit; its controlled commands win over the worktree. */
  frozenConfig?: DeliverConfig;
}

export function acMode(
  acs: AcceptanceCriterion[],
  acId: string,
): Stage1EvidenceMode | undefined {
  return acs.find((ac) => ac.id === acId)?.evidenceMode;
}

export function acModesOf(
  acs: AcceptanceCriterion[],
  acIds: string[],
): Record<string, Stage1EvidenceMode> {
  const modes: Record<string, Stage1EvidenceMode> = {};
  for (const acId of acIds) {
    modes[acId] = acMode(acs, acId) ?? 'ui';
  }
  return modes;
}

export function normalizeCaseFile(file: string): string {
  return file.replace(/^\.?\/+/, '').replaceAll('\\', '/');
}

export function specShaOf(run: UiRunState): string {
  return typeof run.specDigest === 'object' ? run.specDigest.sha256 : (run.specDigest ?? '');
}

/** Moves the run back into repair and invalidates the recorded slice bindings. */
export async function stage1RepairResult(
  run: UiRunState,
  reason: UiReasonCode,
  facts: Record<string, unknown>,
  message: string,
  now: string,
): Promise<UiStage1TransitionResult> {
  const state: UiRunState = {
    ...run,
    phase: 'repair',
    status: 'running',
    stage: 'stage-1-contract-tests',
    receiptRefs: invalidateStage1SliceRecord(run.receiptRefs, reason, now),
    updatedAt: now,
  };
  return {
    state,
    phase: 'repair',
    nextAction: 'prepare_tests',
    reasonCode: reason,
    resultKind: 'in_progress',
    exitCode: 0,
    facts,
    artifacts: {},
    userMessage: message,
  };
}
