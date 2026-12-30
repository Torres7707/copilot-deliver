import path from 'node:path';
import { z } from 'zod';
import { ConfigError } from './errors.js';

export const DEFAULT_STAGES_DIR = '.copilot-deliver/stages';
export const DEFAULT_SIGNALS_DIR = '.copilot-deliver/signals';

export const ClarificationOptionSchema = z.object({
  label: z.string().min(1),
  value: z.string().min(1),
  recommended: z.boolean().optional(),
});
export type ClarificationOption = z.infer<typeof ClarificationOptionSchema>;

export const ClarificationQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(ClarificationOptionSchema).min(1),
  reason: z.string().min(1).optional(),
});
export type ClarificationQuestion = z.infer<typeof ClarificationQuestionSchema>;

export const Stage0VerdictSchema = z
  .object({
    status: z.enum(['clear', 'needs_clarification']),
    summary: z.string().min(1),
    questions: z.array(ClarificationQuestionSchema).optional(),
    blindspots: z.array(z.string().min(1)).optional(),
    risks: z.array(z.string().min(1)).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.status === 'needs_clarification' &&
      (!value.questions || value.questions.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['questions'],
        message: 'At least one question is required when status is needs_clarification',
      });
    }
  });
export type Stage0Verdict = z.infer<typeof Stage0VerdictSchema>;

export const StageNumberSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
]);
export type StageNumber = z.infer<typeof StageNumberSchema>;

export const StageCheckpointStatusSchema = z.enum([
  'clear',
  'needs_clarification',
  'done',
  'blocked',
  'contract_conflict',
  'failed',
]);
export type StageCheckpointStatus = z.infer<typeof StageCheckpointStatusSchema>;

export const StageCheckpointSchema = z
  .object({
    version: z.literal(1).default(1),
    runId: z.string().min(1),
    stage: StageNumberSchema,
    status: StageCheckpointStatusSchema,
    summary: z.string().min(1),
    questions: z.array(ClarificationQuestionSchema).optional(),
    blindspots: z.array(z.string().min(1)).optional(),
    risks: z.array(z.string().min(1)).optional(),
    reason: z.string().min(1).optional(),
    verifierSummary: z.string().min(1).optional(),
    error: z.string().min(1).optional(),
    errorFingerprint: z.string().min(1).optional(),
    sameErrorCount: z.number().int().min(0).optional(),
    blockedFilePath: z.string().min(1).optional(),
    circuitBreakerTripped: z.boolean().optional(),
    createdAt: z.string().min(1),
  })
  .superRefine((value, ctx) => {
    if (
      value.status === 'needs_clarification' &&
      (!value.questions || value.questions.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['questions'],
        message: 'At least one question is required when status is needs_clarification',
      });
    }
  });
export type StageCheckpointPayload = z.infer<typeof StageCheckpointSchema>;

export const StopSignalSchema = z.object({
  version: z.literal(1).default(1),
  runId: z.string().min(1),
  stage: StageNumberSchema.optional(),
  reason: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  hookPayload: z.unknown().optional(),
});
export type StopSignalPayload = z.infer<typeof StopSignalSchema>;

export function assertSafeRunId(runId: string): string {
  const trimmed = runId.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    throw new ConfigError(`Invalid runId: "${runId}"`, { runId });
  }
  return trimmed;
}

export function getStageCheckpointPath(cwd: string, runId: string, stage: StageNumber): string {
  const safeRunId = assertSafeRunId(runId);
  return path.join(path.resolve(cwd), DEFAULT_STAGES_DIR, `${safeRunId}-stage-${stage}.json`);
}

export function getStopSignalPath(cwd: string, runId: string): string {
  const safeRunId = assertSafeRunId(runId);
  return path.join(path.resolve(cwd), DEFAULT_SIGNALS_DIR, `${safeRunId}.stop.json`);
}
