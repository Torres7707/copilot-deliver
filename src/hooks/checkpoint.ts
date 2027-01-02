import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CIRCUIT_BREAKER_EXIT_CODE as KERNEL_CIRCUIT_BREAKER_EXIT_CODE,
  evaluateFailureBreaker,
  fingerprintError,
  loadRunnerCheckpointDefaults,
  resolveCheckpointBranchName,
  writeCheckpointBlockedReport,
  writeCheckpointJsonAtomically,
} from '../core/checkpoint-kernel.js';
import {
  type ClarificationQuestion,
  DEFAULT_STAGES_DIR,
  type StageCheckpointPayload,
  StageCheckpointSchema,
  type StageCheckpointStatus,
  StageCheckpointStatusSchema,
  type StageNumber,
  StageNumberSchema,
  assertSafeRunId,
  getStageCheckpointPath,
} from '../core/checkpoint-schema.js';
import { recordDiagnosticEvent } from '../core/diagnostics.js';
import { ConfigError } from '../core/errors.js';
import {
  type RunStage,
  type RunState,
  loadRunState,
  saveRunState,
} from '../core/run-state.js';

export const CIRCUIT_BREAKER_EXIT_CODE = KERNEL_CIRCUIT_BREAKER_EXIT_CODE;

export {
  DEFAULT_STAGES_DIR,
  StageCheckpointSchema,
  StageCheckpointStatusSchema,
  StageNumberSchema,
  getStageCheckpointPath,
  type StageCheckpointPayload,
  type StageCheckpointStatus,
  type StageNumber,
};

export interface CheckpointOptions {
  cwd?: string;
  runId: string;
  stage: StageNumber;
  status: StageCheckpointStatus;
  summary?: string;
  questions?: ClarificationQuestion[];
  blindspots?: string[];
  risks?: string[];
  reason?: string;
  verifierSummary?: string;
  error?: string;
  errorFile?: string;
  specPath?: string;
  branch?: string;
  maxRounds?: number;
  createdAt?: string;
}

export interface CheckpointResult {
  ok: boolean;
  exitCode: number;
  path: string;
  checkpoint: StageCheckpointPayload;
  blockedFilePath?: string;
  errorFingerprint?: string;
  sameErrorCount?: number;
  circuitBreakerTripped?: boolean;
}

const STAGE_NUMBER_TO_RUN_STAGE: Readonly<Record<StageNumber, RunStage>> = {
  0: 'stage-0-disambiguate',
  1: 'stage-1-contract-tests',
  2: 'stage-2-implement',
  3: 'stage-3-verify',
};

function summarizeText(raw: string, fallback: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const text = firstLine ?? fallback;
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export async function writeStageCheckpoint(
  cwd: string,
  payload: StageCheckpointPayload,
): Promise<string> {
  const validated = StageCheckpointSchema.safeParse(payload);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid stage checkpoint payload: ${summary}`, {
      issues: validated.error.issues,
    });
  }

  const filePath = getStageCheckpointPath(cwd, validated.data.runId, validated.data.stage);
  await writeCheckpointJsonAtomically(filePath, `${JSON.stringify(validated.data, null, 2)}\n`);
  return filePath;
}

export async function readStageCheckpoint(
  cwd: string,
  runId: string,
  stage: StageNumber,
): Promise<StageCheckpointPayload | null> {
  const filePath = getStageCheckpointPath(cwd, runId, stage);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }

  const parsed = StageCheckpointSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function runCheckpoint(options: CheckpointOptions): Promise<CheckpointResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const runId = assertSafeRunId(options.runId);
  const createdAt = options.createdAt ?? new Date().toISOString();
  const runStage = STAGE_NUMBER_TO_RUN_STAGE[options.stage];

  const defaults = await loadRunnerCheckpointDefaults(cwd);
  const effectiveMaxRounds = options.maxRounds ?? defaults.maxRepairRounds;
  if (!Number.isInteger(effectiveMaxRounds) || effectiveMaxRounds < 1) {
    throw new ConfigError(`Invalid maxRounds value: ${String(options.maxRounds)}`);
  }

  let errorFromFile: string | undefined;
  if (options.errorFile) {
    const resolvedErrorFile = path.resolve(cwd, options.errorFile);
    try {
      errorFromFile = await readFile(resolvedErrorFile, 'utf8');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ConfigError(
        `Unable to read --error-file at ${resolvedErrorFile}: ${message}`,
        { path: resolvedErrorFile },
        { cause: err },
      );
    }
  }

  const existingState = await loadRunState(cwd, defaults.stateDir, runId);
  const effectiveSpecPath = options.specPath ?? existingState?.specPath;
  let resolvedBranchForLog: string | undefined = options.branch ?? existingState?.branch;

  let errorText: string | undefined;
  let errorFingerprint: string | undefined;
  let sameErrorCount: number | undefined;
  let blockedFilePath: string | undefined;
  let circuitBreakerTripped = false;
  let exitCode = 0;

  if (options.status === 'failed') {
    const rawError =
      errorFromFile ??
      options.error ??
      options.reason ??
      options.summary ??
      `Stage ${options.stage} failed`;
    errorText = rawError.trim().length > 0 ? rawError.trim() : `Stage ${options.stage} failed`;
    const decision = evaluateFailureBreaker({
      errorText,
      lastErrorFingerprint: existingState?.lastErrorFingerprint,
      sameErrorCount: existingState?.sameErrorCount,
      repairRound: existingState?.repairRound ?? 0,
      maxRepairRounds: effectiveMaxRounds,
      attemptedRepairs: existingState?.attemptedRepairs,
    });
    errorFingerprint = decision.fingerprint;
    sameErrorCount = decision.sameErrorCount;
    const resolvedBranch = await resolveCheckpointBranchName(cwd, options.branch, existingState?.branch);
    resolvedBranchForLog = resolvedBranch;
    const shouldTrip = decision.tripped;

    const nextState: RunState = existingState
      ? {
          ...existingState,
          stage: runStage,
          status: shouldTrip ? 'blocked' : 'running',
          repairRound: decision.repairRound,
          maxRepairRounds: effectiveMaxRounds,
          lastErrorFingerprint: errorFingerprint,
          sameErrorCount,
          attemptedRepairs: decision.attemptedRepairs,
          ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
          ...(resolvedBranch !== 'unknown' ? { branch: resolvedBranch } : {}),
          updatedAt: createdAt,
        }
      : {
          runId,
          slug: runId,
          input: effectiveSpecPath ?? runId,
          status: shouldTrip ? 'blocked' : 'running',
          stage: runStage,
          repairRound: decision.repairRound,
          maxRepairRounds: effectiveMaxRounds,
          lastErrorFingerprint: errorFingerprint,
          sameErrorCount,
          attemptedRepairs: decision.attemptedRepairs,
          ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
          ...(resolvedBranch !== 'unknown' ? { branch: resolvedBranch } : {}),
          createdAt,
          updatedAt: createdAt,
        };

    if (shouldTrip) {
      const blocked = await writeCheckpointBlockedReport({
        cwd,
        runId,
        slug: nextState.slug,
        branch: resolvedBranch,
        stage: runStage,
        problemType: 'max-repair-rounds',
        errorOutput: errorText,
        errorFingerprint,
        attemptedFixes: decision.attemptedRepairs,
        specPath: effectiveSpecPath,
      });
      blockedFilePath = blocked.blockedFilePath;
      nextState.blockedFilePath = blockedFilePath;
      nextState.blockerReason = options.reason ?? decision.reason;
      circuitBreakerTripped = true;
      exitCode = CIRCUIT_BREAKER_EXIT_CODE;
    }

    await saveRunState(cwd, defaults.stateDir, nextState);
  } else if (options.status === 'contract_conflict') {
    const rawReason =
      options.reason ??
      errorFromFile ??
      options.error ??
      options.summary ??
      'Frozen contract conflict';
    const trimmedReason =
      rawReason.trim().length > 0 ? rawReason.trim() : 'Frozen contract conflict';
    errorText = trimmedReason;
    errorFingerprint = fingerprintError(trimmedReason);
    const resolvedBranch = await resolveCheckpointBranchName(cwd, options.branch, existingState?.branch);
    resolvedBranchForLog = resolvedBranch;
    const attemptedRepairs = existingState?.attemptedRepairs ?? [];
    const blocked = await writeCheckpointBlockedReport({
      cwd,
      runId,
      slug: existingState?.slug ?? runId,
      branch: resolvedBranch,
      stage: runStage,
      problemType: 'contract-conflict',
      errorOutput: trimmedReason,
      errorFingerprint,
      attemptedFixes: attemptedRepairs,
      specPath: effectiveSpecPath,
    });
    blockedFilePath = blocked.blockedFilePath;

    const nextState: RunState = existingState
      ? {
          ...existingState,
          stage: runStage,
          status: 'blocked',
          blockerReason: trimmedReason,
          blockedFilePath,
          lastErrorFingerprint: errorFingerprint,
          ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
          ...(resolvedBranch !== 'unknown' ? { branch: resolvedBranch } : {}),
          updatedAt: createdAt,
        }
      : {
          runId,
          slug: blocked.report.slug,
          input: effectiveSpecPath ?? runId,
          status: 'blocked',
          stage: runStage,
          repairRound: 0,
          maxRepairRounds: effectiveMaxRounds,
          blockerReason: trimmedReason,
          blockedFilePath,
          lastErrorFingerprint: errorFingerprint,
          attemptedRepairs: [],
          ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
          ...(resolvedBranch !== 'unknown' ? { branch: resolvedBranch } : {}),
          createdAt,
          updatedAt: createdAt,
        };

    await saveRunState(cwd, defaults.stateDir, nextState);
    circuitBreakerTripped = true;
    exitCode = CIRCUIT_BREAKER_EXIT_CODE;
  } else if (options.status === 'clear' || options.status === 'done') {
    if (existingState) {
      const updatedState: RunState = {
        ...existingState,
        stage: runStage,
        status: existingState.status === 'awaiting_clarification' ? 'running' : existingState.status,
        lastErrorFingerprint: undefined,
        sameErrorCount: 0,
        ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
        updatedAt: createdAt,
      };
      await saveRunState(cwd, defaults.stateDir, updatedState);
    }
  } else if (existingState) {
    const updatedState: RunState = {
      ...existingState,
      stage: runStage,
      status: options.status === 'needs_clarification' ? 'awaiting_clarification' : 'blocked',
      ...(options.questions ? { questions: options.questions } : {}),
      ...(options.reason ? { blockerReason: options.reason } : {}),
      ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
      updatedAt: createdAt,
    };
    await saveRunState(cwd, defaults.stateDir, updatedState);
  }

  const defaultSummary =
    options.status === 'failed' && errorText
      ? summarizeText(errorText, `Stage ${options.stage} failed`)
      : options.status === 'contract_conflict' && errorText
        ? summarizeText(errorText, 'Frozen contract conflict')
        : `Stage ${options.stage} ${options.status}`;
  const summary =
    options.summary && options.summary.trim().length > 0
      ? options.summary.trim()
      : defaultSummary;

  const checkpointCandidate: StageCheckpointPayload = {
    version: 1,
    runId,
    stage: options.stage,
    status: options.status,
    summary,
    ...(options.questions && options.questions.length > 0 ? { questions: options.questions } : {}),
    ...(options.blindspots && options.blindspots.length > 0
      ? { blindspots: options.blindspots }
      : {}),
    ...(options.risks && options.risks.length > 0 ? { risks: options.risks } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
    ...(options.verifierSummary ? { verifierSummary: options.verifierSummary } : {}),
    ...(errorText ? { error: errorText } : {}),
    ...(errorFingerprint ? { errorFingerprint } : {}),
    ...(sameErrorCount !== undefined ? { sameErrorCount } : {}),
    ...(blockedFilePath ? { blockedFilePath } : {}),
    ...(options.status === 'failed' || options.status === 'contract_conflict'
      ? { circuitBreakerTripped }
      : {}),
    createdAt,
  };

  const checkpointPath = await writeStageCheckpoint(cwd, checkpointCandidate);
  const checkpoint = StageCheckpointSchema.parse(checkpointCandidate);

  if (options.status === 'failed') {
    await recordDiagnosticEvent({
      cwd,
      level: 'error',
      event: 'checkpoint.failed',
      command: 'checkpoint',
      argv: ['checkpoint'],
      runId,
      stage: runStage,
      ...(resolvedBranchForLog !== undefined && resolvedBranchForLog.length > 0
        ? { branch: resolvedBranchForLog }
        : {}),
      ...(errorFingerprint !== undefined ? { errorFingerprint } : {}),
      ...(sameErrorCount !== undefined ? { sameErrorCount } : {}),
      summary,
    });
  }
  if (circuitBreakerTripped) {
    await recordDiagnosticEvent({
      cwd,
      level: 'error',
      event: 'breaker.tripped',
      command: 'checkpoint',
      argv: ['checkpoint'],
      runId,
      stage: runStage,
      ...(resolvedBranchForLog !== undefined && resolvedBranchForLog.length > 0
        ? { branch: resolvedBranchForLog }
        : {}),
      ...(errorFingerprint !== undefined ? { errorFingerprint } : {}),
      ...(sameErrorCount !== undefined ? { sameErrorCount } : {}),
      summary,
    });
  }

  return {
    ok: !circuitBreakerTripped,
    exitCode,
    path: checkpointPath,
    checkpoint,
    ...(blockedFilePath ? { blockedFilePath } : {}),
    ...(errorFingerprint ? { errorFingerprint } : {}),
    ...(sameErrorCount !== undefined ? { sameErrorCount } : {}),
    ...(options.status === 'failed' || options.status === 'contract_conflict'
      ? { circuitBreakerTripped }
      : {}),
  };
}
