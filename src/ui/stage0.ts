import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { fingerprintError } from '../core/fingerprint.js';
import { ConfigError } from '../core/errors.js';
import { writeCheckpointBlockedReport } from '../core/checkpoint-kernel.js';
import {
  assertNoForbiddenUiFields,
  UiProtocolError,
  type UiExitCode,
  type UiPhase,
  type UiReasonCode,
  type UiResultKind,
  type UiStepAction,
  type UiTrust,
  parseStage0VerdictPayload,
} from './protocol.js';
import { readFileIfExists } from './store-atomic.js';
import type { UiRunState } from './store-run.js';

export interface UiStageTransitionResult {
  state: UiRunState;
  phase: UiPhase;
  nextAction: UiStepAction | null;
  reasonCode: UiReasonCode;
  resultKind: UiResultKind;
  exitCode: UiExitCode;
  facts: Record<string, unknown>;
  artifacts: Record<string, unknown>;
  userMessage: string;
  blockedFilePath?: string;
}

export const Stage0ClearReceiptSchema = z
  .object({
    kind: z.literal('stage0_clear'),
    stage: z.literal(0),
    status: z.literal('clear'),
    summary: z.string().min(1),
    blindspots: z.array(z.string().min(1)).optional(),
    risks: z.array(z.string().min(1)).optional(),
    specSha256: z.string().min(1).optional(),
    createdAt: z.string().min(1),
  })
  .strict();
export type Stage0ClearReceipt = z.infer<typeof Stage0ClearReceiptSchema>;

const AnswerItemSchema = z
  .object({
    questionId: z.string().min(1).optional(),
    answer: z.string().min(1),
  })
  .strict();

export const AnswerClarificationPayloadSchema = z
  .object({
    answer: z.string().min(1).optional(),
    answers: z.array(z.union([z.string().min(1), AnswerItemSchema])).min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const count = (value.answer !== undefined ? 1 : 0) + (value.answers !== undefined ? 1 : 0);
    if (count !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['answer'],
        message: 'Provide exactly one of answer or answers',
      });
    }
  });
export type AnswerClarificationPayload = z.infer<typeof AnswerClarificationPayloadSchema>;

export function deriveUiTrust(run: UiRunState): UiTrust {
  if (run.origin === 'ui_trusted') {
    return {
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    };
  }
  return {
    approvalSource: 'none',
    provenance: 'legacy_unverified',
    writeMode: 'none',
    independentPassEnabled: false,
  };
}

export function parseAnswerClarificationPayload(input: unknown): AnswerClarificationPayload {
  assertNoForbiddenUiFields(input);
  const parsed = AnswerClarificationPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid answer_clarification payload: ${summary}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

function specDigestInfo(run: UiRunState): { sha256?: string; path?: string } {
  const digest = run.specDigest;
  if (typeof digest === 'string') {
    return { sha256: digest, path: run.specPath };
  }
  return {
    sha256: digest.sha256,
    path: run.specPath ?? digest.path,
  };
}

function resolveClaimedSpecPath(run: UiRunState, claimed?: string): string | undefined {
  if (claimed) {
    return claimed;
  }
  const input = run.input.trim();
  if (input.endsWith('.md') && !input.includes('://') && !input.startsWith('#') && !/^\d+$/.test(input)) {
    return input;
  }
  return undefined;
}

export interface UiSpecDriftResult {
  drifted: boolean;
  specPath?: string;
  expectedSha256?: string;
  actualSha256?: string;
}

export async function detectUiSpecDrift(
  repoRoot: string,
  run: UiRunState,
): Promise<UiSpecDriftResult> {
  const info = specDigestInfo(run);
  const specPath = resolveClaimedSpecPath(run, info.path);
  const expectedSha256 = info.sha256;
  if (!specPath || !expectedSha256) {
    return { drifted: true, specPath, expectedSha256 };
  }
  const root = path.resolve(repoRoot);
  const target = path.resolve(root, specPath);
  const relative = path.relative(root, target);
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { drifted: true, specPath, expectedSha256 };
  }
  let raw: string | null;
  try {
    raw = await readFileIfExists(target, { rootDir: root, label: 'spec' });
  } catch {
    return { drifted: true, specPath, expectedSha256 };
  }
  if (raw === null) {
    return { drifted: true, specPath, expectedSha256 };
  }
  const actualSha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
  return {
    drifted: actualSha256.toLowerCase() !== expectedSha256.toLowerCase(),
    specPath,
    expectedSha256,
    actualSha256,
  };
}

function specPathForReport(run: UiRunState): string | undefined {
  return resolveClaimedSpecPath(run, specDigestInfo(run).path);
}

export interface Stage0ApplyOptions {
  repoRoot: string;
  now?: string;
}

export async function applyStage0Verdict(
  run: UiRunState,
  input: unknown,
  options: Stage0ApplyOptions,
): Promise<UiStageTransitionResult> {
  const payload = parseStage0VerdictPayload(input);
  if (run.phase !== 'stage0') {
    throw new UiProtocolError(`stage0_verdict is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'stage0_verdict', phase: run.phase },
    });
  }
  const now = options.now ?? new Date().toISOString();

  if (payload.status === 'clear') {
    const summary = payload.summary?.trim() || 'Stage 0 clear';
    const receipt = Stage0ClearReceiptSchema.parse({
      kind: 'stage0_clear',
      stage: 0,
      status: 'clear',
      summary,
      ...(payload.blindspots && payload.blindspots.length > 0
        ? { blindspots: payload.blindspots }
        : {}),
      ...(payload.risks && payload.risks.length > 0 ? { risks: payload.risks } : {}),
      ...(specDigestInfo(run).sha256 ? { specSha256: specDigestInfo(run).sha256 } : {}),
      createdAt: now,
    });
    const state: UiRunState = {
      ...run,
      phase: 'stage1',
      status: 'running',
      stage: 'stage-1-contract-tests',
      questions: undefined,
      lastErrorFingerprint: undefined,
      sameErrorCount: 0,
      receiptRefs: [...run.receiptRefs, receipt],
      updatedAt: now,
    };
    return {
      state,
      phase: 'stage1',
      nextAction: 'prepare_tests',
      reasonCode: 'OK',
      resultKind: 'in_progress',
      exitCode: 0,
      facts: { status: 'clear', stage: 1, summary, receipt },
      artifacts: {},
      userMessage: 'Stage 0 clear. Preparing failing AC tests.',
    };
  }

  if (payload.status === 'needs_clarification') {
    const summary = payload.summary?.trim() || 'Stage 0 requires clarification';
    const state: UiRunState = {
      ...run,
      phase: 'awaiting_clarification',
      status: 'awaiting_clarification',
      stage: 'stage-0-disambiguate',
      questions: payload.questions,
      updatedAt: now,
    };
    return {
      state,
      phase: 'awaiting_clarification',
      nextAction: 'answer_clarification',
      reasonCode: 'NEEDS_CLARIFICATION',
      resultKind: 'awaiting_clarification',
      exitCode: 0,
      facts: {
        status: 'needs_clarification',
        stage: 0,
        summary,
        questions: payload.questions,
        ...(payload.blindspots ? { blindspots: payload.blindspots } : {}),
        ...(payload.risks ? { risks: payload.risks } : {}),
      },
      artifacts: {},
      userMessage: 'Stage 0 needs clarification. Answer the persisted questions to continue.',
    };
  }

  const reason = payload.summary?.trim() || 'Frozen contract conflict';
  const errorFingerprint = fingerprintError(reason);
  try {
    await writeCheckpointBlockedReport({
      cwd: options.repoRoot,
      runId: run.runId,
      slug: run.slug,
      branch: run.branch,
      stage: run.stage,
      problemType: 'contract-conflict',
      errorOutput: reason,
      errorFingerprint,
      attemptedFixes: run.attemptedRepairs ?? [],
      specPath: specPathForReport(run),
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
    ...run,
    phase: 'blocked',
    status: 'blocked',
    stage: 'stage-0-disambiguate',
    blockerReason: reason,
    blockedFilePath: 'BLOCKED.md',
    lastErrorFingerprint: errorFingerprint,
    updatedAt: now,
  };
  return {
    state,
    phase: 'blocked',
    nextAction: null,
    reasonCode: 'CONTRACT_CONFLICT',
    resultKind: 'blocked',
    exitCode: 3,
    facts: {
      status: 'contract_conflict',
      stage: 0,
      summary: reason,
      errorFingerprint,
      blockedFilePath: 'BLOCKED.md',
    },
    artifacts: { blockedPath: 'BLOCKED.md' },
    userMessage: 'Frozen contract conflict. BLOCKED.md was written; delivery is blocked.',
    blockedFilePath: 'BLOCKED.md',
  };
}

export async function applyClarificationAnswer(
  run: UiRunState,
  input: unknown,
  options: Stage0ApplyOptions,
): Promise<UiStageTransitionResult> {
  const payload = parseAnswerClarificationPayload(input);
  if (run.phase !== 'awaiting_clarification') {
    throw new UiProtocolError(`answer_clarification is not allowed in phase ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { action: 'answer_clarification', phase: run.phase },
    });
  }
  const now = options.now ?? new Date().toISOString();
  const items = payload.answers
    ? payload.answers.map((item) =>
        typeof item === 'string' ? { answer: item } : item,
      )
    : [{ answer: payload.answer as string }];
  const resolvedAnswers = [
    ...(run.resolvedAnswers ?? []),
    ...items.map((item) => ({
      answer: item.answer,
      answeredAt: now,
      ...(run.questions && run.questions.length > 0 ? { questions: run.questions } : {}),
    })),
  ];
  const drift = await detectUiSpecDrift(options.repoRoot, run);
  if (drift.drifted) {
    const state: UiRunState = {
      ...run,
      phase: 'awaiting_approval',
      status: 'pending',
      stage: 'stage-0-disambiguate',
      questions: undefined,
      resolvedAnswers,
      approvalRef: undefined,
      autoSelectable: false,
      invalidation: [
        ...run.invalidation,
        {
          reason: 'SPEC_DRIFT',
          ...(drift.specPath ? { specPath: drift.specPath } : {}),
          ...(drift.expectedSha256 ? { expectedSha256: drift.expectedSha256 } : {}),
          ...(drift.actualSha256 ? { actualSha256: drift.actualSha256 } : {}),
          createdAt: now,
        },
      ],
      updatedAt: now,
    };
    return {
      state,
      phase: 'awaiting_approval',
      nextAction: null,
      reasonCode: 'SPEC_DRIFT',
      resultKind: 'awaiting_approval',
      exitCode: 0,
      facts: {
        status: 'awaiting_approval',
        reason: 'SPEC_DRIFT',
        specPath: drift.specPath,
        expectedSha256: drift.expectedSha256,
        actualSha256: drift.actualSha256,
        resolvedAnswersCount: resolvedAnswers.length,
      },
      artifacts: {},
      userMessage:
        'Clarification answers were recorded, but spec bytes changed; approval is invalidated and delivery awaits approval.',
    };
  }
  const state: UiRunState = {
    ...run,
    phase: 'stage0',
    status: 'running',
    stage: 'stage-0-disambiguate',
    resolvedAnswers,
    updatedAt: now,
  };
  return {
    state,
    phase: 'stage0',
    nextAction: 'stage0_verdict',
    reasonCode: 'OK',
    resultKind: 'in_progress',
    exitCode: 0,
    facts: {
      status: 'clarification_answered',
      stage: 0,
      answerCount: items.length,
      resolvedAnswersCount: resolvedAnswers.length,
    },
    artifacts: {},
    userMessage: 'Clarification answers recorded. Continue with the Stage 0 verdict.',
  };
}
