import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeBlockedFile } from '../core/blocked.js';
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
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_RUNNER_CONFIG,
  loadConfig,
} from '../core/config.js';
import { recordDiagnosticEvent } from '../core/diagnostics.js';
import { ConfigError } from '../core/errors.js';
import { fingerprintError } from '../core/fingerprint.js';
import { ExecGitClient } from '../core/git.js';
import {
  type RunStage,
  type RunState,
  loadRunState,
  saveRunState,
} from '../core/run-state.js';
import { type AcceptanceCriterion, parseSpecMarkdown } from '../core/spec-parser.js';

export const CIRCUIT_BREAKER_EXIT_CODE = 3;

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

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function summarizeText(raw: string, fallback: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const text = firstLine ?? fallback;
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

async function loadRunnerDefaults(cwd: string): Promise<{
  stateDir: string;
  maxRepairRounds: number;
}> {
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  try {
    await access(configPath);
  } catch (err) {
    if (isEnoent(err)) {
      return {
        stateDir: DEFAULT_RUNNER_CONFIG.stateDir,
        maxRepairRounds: DEFAULT_RUNNER_CONFIG.maxRepairRounds,
      };
    }
    throw err;
  }

  try {
    const config = await loadConfig(cwd);
    return {
      stateDir: config.runner.stateDir,
      maxRepairRounds: config.runner.maxRepairRounds,
    };
  } catch {
    return {
      stateDir: DEFAULT_RUNNER_CONFIG.stateDir,
      maxRepairRounds: DEFAULT_RUNNER_CONFIG.maxRepairRounds,
    };
  }
}

async function resolveBranchName(
  cwd: string,
  explicitBranch: string | undefined,
  stateBranch: string | undefined,
): Promise<string> {
  if (explicitBranch && explicitBranch.trim().length > 0) {
    return explicitBranch.trim();
  }
  if (stateBranch && stateBranch.trim().length > 0) {
    return stateBranch.trim();
  }
  try {
    const git = new ExecGitClient();
    if (await git.isGitRepo(cwd)) {
      return await git.getCurrentBranch(cwd);
    }
  } catch {
    // Fallback below when git metadata is unavailable.
  }
  return 'unknown';
}

async function resolveSpecMetadata(
  cwd: string,
  specPath: string | undefined,
  fallbackSlug: string,
): Promise<{
  featureName: string;
  slug: string;
  impactedAcs: AcceptanceCriterion[];
}> {
  if (!specPath) {
    return {
      featureName: fallbackSlug,
      slug: fallbackSlug,
      impactedAcs: [],
    };
  }

  const resolved = path.resolve(cwd, specPath);
  try {
    const raw = await readFile(resolved, 'utf8');
    const parsed = parseSpecMarkdown(raw, resolved);
    return {
      featureName: parsed.title || fallbackSlug,
      slug: parsed.slug || fallbackSlug,
      impactedAcs: parsed.acceptanceCriteria,
    };
  } catch {
    return {
      featureName: fallbackSlug,
      slug: fallbackSlug,
      impactedAcs: [],
    };
  }
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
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
  await writeFileAtomically(filePath, `${JSON.stringify(validated.data, null, 2)}\n`);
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
    if (isEnoent(err)) {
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

  const defaults = await loadRunnerDefaults(cwd);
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
    errorFingerprint = fingerprintError(errorText);

    const nextSameErrorCount =
      existingState?.lastErrorFingerprint === errorFingerprint
        ? (existingState.sameErrorCount ?? 0) + 1
        : 1;
    const nextRepairRound = (existingState?.repairRound ?? 0) + 1;
    const attemptedRepairs = [
      ...(existingState?.attemptedRepairs ?? []),
      {
        round: nextRepairRound,
        fingerprint: errorFingerprint,
        summary: summarizeText(errorText, `Stage ${options.stage} failed`),
      },
    ];

    sameErrorCount = nextSameErrorCount;
    const resolvedBranch = await resolveBranchName(cwd, options.branch, existingState?.branch);
    resolvedBranchForLog = resolvedBranch;
    const shouldTrip = nextSameErrorCount >= effectiveMaxRounds;

    const nextState: RunState = existingState
      ? {
          ...existingState,
          stage: runStage,
          status: shouldTrip ? 'blocked' : 'running',
          repairRound: nextRepairRound,
          maxRepairRounds: effectiveMaxRounds,
          lastErrorFingerprint: errorFingerprint,
          sameErrorCount: nextSameErrorCount,
          attemptedRepairs,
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
          repairRound: nextRepairRound,
          maxRepairRounds: effectiveMaxRounds,
          lastErrorFingerprint: errorFingerprint,
          sameErrorCount: nextSameErrorCount,
          attemptedRepairs,
          ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
          ...(resolvedBranch !== 'unknown' ? { branch: resolvedBranch } : {}),
          createdAt,
          updatedAt: createdAt,
        };

    if (shouldTrip) {
      const specMeta = await resolveSpecMetadata(cwd, effectiveSpecPath, nextState.slug);
      blockedFilePath = await writeBlockedFile(cwd, {
        featureName: specMeta.featureName,
        slug: specMeta.slug,
        branch: resolvedBranch,
        stage: runStage,
        problemType: 'max-repair-rounds',
        errorOutput: errorText,
        errorFingerprint,
        attemptedFixes: attemptedRepairs,
        impactedAcs: specMeta.impactedAcs,
      });
      nextState.blockedFilePath = blockedFilePath;
      nextState.blockerReason =
        options.reason ??
        `Circuit breaker tripped after ${nextSameErrorCount} consecutive identical errors (${errorFingerprint}).`;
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
    const resolvedBranch = await resolveBranchName(cwd, options.branch, existingState?.branch);
    resolvedBranchForLog = resolvedBranch;
    const attemptedRepairs = existingState?.attemptedRepairs ?? [];
    const specMeta = await resolveSpecMetadata(cwd, effectiveSpecPath, existingState?.slug ?? runId);

    blockedFilePath = await writeBlockedFile(cwd, {
      featureName: specMeta.featureName,
      slug: specMeta.slug,
      branch: resolvedBranch,
      stage: runStage,
      problemType: 'contract-conflict',
      errorOutput: trimmedReason,
      errorFingerprint,
      attemptedFixes: attemptedRepairs,
      impactedAcs: specMeta.impactedAcs,
    });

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
          slug: specMeta.slug,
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
