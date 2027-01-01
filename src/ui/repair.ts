import { z } from 'zod';
import {
  evaluateFailureBreaker,
  writeCheckpointBlockedReport,
} from '../core/checkpoint-kernel.js';
import { ConfigError } from '../core/errors.js';
import {
  UiProtocolError,
  assertNoForbiddenUiFields,
  type UiPhase,
} from './protocol.js';
import type { UiStageTransitionResult } from './stage0.js';
import { listUiRunStates, type UiRunState, type UiRunStoreOptions } from './store-run.js';

export const REPAIR_ELIGIBLE_PHASES: readonly UiPhase[] = [
  'stage1',
  'stage2',
  'pending_commit',
  'stage3',
  'repair',
  'pending_verifier',
];

const NonEmptyString = z.string().min(1);

export const RepairRequestPayloadSchema = z
  .object({
    error: NonEmptyString.optional(),
    reason: NonEmptyString.optional(),
    summary: NonEmptyString.optional(),
    advice: NonEmptyString.optional(),
    failedGates: z.array(NonEmptyString).min(1).optional(),
    issues: z.array(NonEmptyString).min(1).optional(),
    testChange: z.boolean().optional(),
    scopeChange: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasErrorText =
      value.error !== undefined ||
      value.reason !== undefined ||
      value.summary !== undefined ||
      (value.issues !== undefined && value.issues.length > 0);
    if (!hasErrorText) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: 'At least one of error, reason, summary or issues is required',
      });
    }
  });
export type RepairRequestPayload = z.infer<typeof RepairRequestPayloadSchema>;

export const RepairRetryPayloadSchema = z
  .object({
    testChange: z.boolean().optional(),
    scopeChange: z.boolean().optional(),
    summary: NonEmptyString.optional(),
  })
  .strict();
export type RepairRetryPayload = z.infer<typeof RepairRetryPayloadSchema>;

export function parseRepairRequestPayload(input: unknown): RepairRequestPayload {
  assertNoForbiddenUiFields(input);
  const parsed = RepairRequestPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid request_repair payload: ${summary}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

export function parseRepairRetryPayload(input: unknown): RepairRetryPayload {
  assertNoForbiddenUiFields(input);
  const parsed = RepairRetryPayloadSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid retry payload: ${summary}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

function specPathFromRun(run: UiRunState): string | undefined {
  const digest = run.specDigest;
  if (run.specPath) {
    return run.specPath;
  }
  if (typeof digest === 'object' && digest.path) {
    return digest.path;
  }
  const input = run.input.trim();
  return input.endsWith('.md') ? input : undefined;
}

export interface RepairApplyOptions {
  repoRoot: string;
  now?: string;
}

export async function applyRepairRequest(
  run: UiRunState,
  input: unknown,
  options: RepairApplyOptions,
): Promise<UiStageTransitionResult> {
  const payload = parseRepairRequestPayload(input);
  if (!REPAIR_ELIGIBLE_PHASES.includes(run.phase)) {
    throw new UiProtocolError(`request_repair is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'request_repair', phase: run.phase },
    });
  }
  const now = options.now ?? new Date().toISOString();
  const errorText =
    payload.error ??
    payload.reason ??
    payload.summary ??
    (payload.issues ? payload.issues.join('\n') : '');
  const totalBudget = run.maxRepairRounds;
  const decision = evaluateFailureBreaker({
    errorText,
    lastErrorFingerprint: run.lastErrorFingerprint,
    sameErrorCount: run.sameErrorCount,
    repairRound: run.repairRound,
    maxRepairRounds: totalBudget,
    totalBudget,
    attemptedRepairs: run.attemptedRepairs,
  });
  const invalidation = {
    reason: decision.tripped
      ? decision.tripKind === 'total_budget'
        ? 'REPAIR_BUDGET_EXHAUSTED'
        : 'CIRCUIT_BREAKER_TRIPPED'
      : 'REPAIR_REQUIRED',
    fingerprint: decision.fingerprint,
    summary: decision.summary,
    ...(decision.tripped
      ? { repairBudgetExhausted: true, ...(decision.tripKind ? { tripKind: decision.tripKind } : {}) }
      : {}),
    ...(payload.advice ? { advice: payload.advice } : {}),
    ...(payload.failedGates ? { failedGates: payload.failedGates } : {}),
    ...(payload.issues ? { issues: payload.issues } : {}),
    createdAt: now,
  };
  const baseState: UiRunState = {
    ...run,
    repairRound: decision.repairRound,
    lastErrorFingerprint: decision.fingerprint,
    sameErrorCount: decision.sameErrorCount,
    attemptedRepairs: decision.attemptedRepairs,
    invalidation: [...run.invalidation, invalidation],
    review: undefined,
    updatedAt: now,
  };
  const commonFacts = {
    fingerprint: decision.fingerprint,
    sameErrorCount: decision.sameErrorCount,
    repairRound: decision.repairRound,
    maxRepairRounds: totalBudget,
    totalBudget,
    ...(payload.advice ? { advice: payload.advice } : {}),
    ...(payload.failedGates ? { failedGates: payload.failedGates } : {}),
    ...(payload.issues ? { issues: payload.issues } : {}),
  };

  if (decision.tripped) {
    const reason = decision.reason ?? 'UI repair budget exhausted';
    try {
      await writeCheckpointBlockedReport({
        cwd: options.repoRoot,
        runId: run.runId,
        slug: run.slug,
        branch: run.branch,
        stage: run.stage,
        problemType: 'max-repair-rounds',
        errorOutput: errorText,
        errorFingerprint: decision.fingerprint,
        attemptedFixes: decision.attemptedRepairs,
        specPath: specPathFromRun(run),
      });
    } catch (err) {
      if (err instanceof ConfigError) {
        throw new UiProtocolError(err.message, {
          reasonCode: 'UNSAFE_PATH',
          exitCode: 2,
          cause: err,
        });
      }
      throw err;
    }
    const state: UiRunState = {
      ...baseState,
      phase: 'blocked',
      status: 'blocked',
      blockerReason: reason,
      blockedFilePath: 'BLOCKED.md',
    };
    return {
      state,
      phase: 'blocked',
      nextAction: null,
      reasonCode:
        decision.tripKind === 'total_budget' ? 'REPAIR_BUDGET_EXHAUSTED' : 'CIRCUIT_BREAKER_TRIPPED',
      resultKind: 'blocked',
      exitCode: 3,
      facts: {
        ...commonFacts,
        status: 'blocked',
        tripKind: decision.tripKind,
        blockedFilePath: 'BLOCKED.md',
      },
      artifacts: { blockedPath: 'BLOCKED.md' },
      userMessage: `Repair circuit breaker tripped: ${reason} BLOCKED.md written.`,
      blockedFilePath: 'BLOCKED.md',
    };
  }

  const testOrScope = payload.testChange === true || payload.scopeChange === true;
  const state: UiRunState = {
    ...baseState,
    phase: 'repair',
    status: 'running',
    stage: testOrScope ? 'stage-1-contract-tests' : 'stage-2-implement',
  };
  return {
    state,
    phase: 'repair',
    nextAction: testOrScope ? 'prepare_tests' : 'implement_slice',
    reasonCode: 'REPAIR_REQUIRED',
    resultKind: 'in_progress',
    exitCode: 0,
    facts: {
      ...commonFacts,
      status: 'repair',
      targetStage: testOrScope ? 1 : 2,
    },
    artifacts: {},
    userMessage: `Failure recorded (${decision.fingerprint}). Repair round ${decision.repairRound}/${totalBudget}; continue with the indicated stage.`,
  };
}

export async function applyRepairRetry(
  run: UiRunState,
  input?: unknown,
  options?: { now?: string },
): Promise<UiStageTransitionResult> {
  const payload = parseRepairRetryPayload(input);
  if (run.phase !== 'repair') {
    throw new UiProtocolError(`retry is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'retry', phase: run.phase },
    });
  }
  const now = options?.now ?? new Date().toISOString();
  const testOrScope =
    payload.testChange === true ||
    payload.scopeChange === true ||
    (payload.testChange === undefined &&
      payload.scopeChange === undefined &&
      run.stage === 'stage-1-contract-tests');
  const phase: UiPhase = testOrScope ? 'stage1' : 'stage2';
  const state: UiRunState = {
    ...run,
    phase,
    status: 'running',
    stage: testOrScope ? 'stage-1-contract-tests' : 'stage-2-implement',
    updatedAt: now,
  };
  return {
    state,
    phase,
    nextAction: testOrScope ? 'prepare_tests' : 'implement_slice',
    reasonCode: 'OK',
    resultKind: 'in_progress',
    exitCode: 0,
    facts: {
      status: 'retry',
      stage: testOrScope ? 1 : 2,
      repairRound: run.repairRound,
      sameErrorCount: run.sameErrorCount,
      ...(payload.summary ? { summary: payload.summary } : {}),
    },
    artifacts: {},
    userMessage: 'Repair retry resumed without incrementing the repair count.',
  };
}

function hasRepairBudgetTripInvalidation(state: UiRunState): boolean {
  return state.invalidation.some((entry) => {
    if (typeof entry === 'string') {
      return false;
    }
    return (
      entry.reason === 'REPAIR_BUDGET_EXHAUSTED' ||
      entry.reason === 'CIRCUIT_BREAKER_TRIPPED' ||
      entry.repairBudgetExhausted === true
    );
  });
}

export async function findScopeRepairBlocker(
  options: UiRunStoreOptions,
): Promise<UiRunState | null> {
  const states = await listUiRunStates(options);
  return (
    states.find(
      (state) =>
        state.phase === 'blocked' &&
        state.status === 'blocked' &&
        hasRepairBudgetTripInvalidation(state),
    ) ?? null
  );
}

export async function assertScopeRepairBudget(options: UiRunStoreOptions): Promise<void> {
  const blocker = await findScopeRepairBlocker(options);
  if (blocker) {
    throw new UiProtocolError(
      `Repair budget exhausted for run ${blocker.runId}; a new run ID in this scope cannot escape it`,
      {
        reasonCode: 'REPAIR_BUDGET_EXHAUSTED',
        exitCode: 3,
        details: { runId: blocker.runId, blockerReason: blocker.blockerReason },
      },
    );
  }
}
