import { z } from 'zod';
import { ClarificationQuestionSchema } from '../core/checkpoint-schema.js';
import {
  UI_EXIT_CODES,
  UiProtocolError,
  UiReasonCodeSchema,
  type UiExitCode,
  type UiReasonCode,
} from './protocol-reasons.js';

export * from './protocol-reasons.js';

export const UI_PROTOCOL_VERSION = 'ui-v1' as const;

export const UI_PHASES = [
  'draft',
  'awaiting_approval',
  'approved',
  'stage0',
  'awaiting_clarification',
  'stage1',
  'stage2',
  'repair',
  'pending_commit',
  'stage3',
  'pending_verifier',
  'reviewing',
  'reviewed_unverified',
  'succeeded',
  'blocked',
  'stale',
] as const;
export type UiPhase = (typeof UI_PHASES)[number];
export const UiPhaseSchema = z.enum(UI_PHASES);

export const UI_STEP_ACTIONS = [
  'stage0_verdict',
  'answer_clarification',
  'prepare_tests',
  'record_red',
  'implement_slice',
  'run_gates',
  'request_repair',
  'retry',
  'commit',
  'finalize',
  'prepare_handoff',
  'recheck',
] as const;
export type UiStepAction = (typeof UI_STEP_ACTIONS)[number];
export const UiStepActionSchema = z.enum(UI_STEP_ACTIONS);
export const UiNextActionSchema = UiStepActionSchema.nullable();

export const UI_RESULT_KINDS = [
  'draft_saved',
  'awaiting_approval',
  'awaiting_clarification',
  'in_progress',
  'pending_verifier',
  'reviewed_unverified',
  'legacy_unverified',
  'blocked',
  'stale',
  'error',
  'policy_refused',
  'independent_pass',
] as const;
export type UiResultKind = (typeof UI_RESULT_KINDS)[number];
export const UiResultKindSchema = z.enum(UI_RESULT_KINDS);

export function uiExitCodeForResultKind(kind: UiResultKind): UiExitCode {
  if (kind === 'policy_refused') {
    return UI_EXIT_CODES.policyRefusal;
  }
  if (kind === 'blocked') {
    return UI_EXIT_CODES.blocked;
  }
  if (kind === 'error') {
    return UI_EXIT_CODES.error;
  }
  return UI_EXIT_CODES.handled;
}

export const UI_FORBIDDEN_FIELDS = [
  'approved',
  'success',
  'verdict',
  'model',
  'commitSha',
  'head',
  'path',
  'waive',
  'config',
  'shell',
  'autoApprove',
] as const;

const FORBIDDEN_FIELD_SET = new Set<string>(
  UI_FORBIDDEN_FIELDS.map((field) => field.toLowerCase()),
);

function collectForbiddenFields(value: unknown, prefix: string[], hits: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectForbiddenFields(item, [...prefix, String(index)], hits);
    });
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const nextPrefix = [...prefix, key];
    if (FORBIDDEN_FIELD_SET.has(key.toLowerCase())) {
      hits.push(nextPrefix.join('.'));
    }
    collectForbiddenFields(nested, nextPrefix, hits);
  }
}

export function findForbiddenUiFields(input: unknown): string[] {
  const hits: string[] = [];
  collectForbiddenFields(input, [], hits);
  return hits;
}

export function assertNoForbiddenUiFields(input: unknown): void {
  const fields = findForbiddenUiFields(input);
  if (fields.length > 0) {
    throw new UiProtocolError(`Forbidden field(s) in ui payload: ${fields.join(', ')}`, {
      reasonCode: 'POLICY_FORBIDDEN_FIELD',
      exitCode: UI_EXIT_CODES.policyRefusal,
      details: { fields },
    });
  }
}

export function assertUiStepAction(action: unknown): UiStepAction {
  const parsed = UiStepActionSchema.safeParse(action);
  if (!parsed.success) {
    throw new UiProtocolError(`Forbidden or unknown ui step action: ${String(action)}`, {
      reasonCode: 'POLICY_FORBIDDEN_ACTION',
      exitCode: UI_EXIT_CODES.policyRefusal,
      details: { action },
    });
  }
  return parsed.data;
}

export const UI_APPROVAL_SOURCES = ['none', 'trusted_registry', 'trusted_event'] as const;
export type UiApprovalSource = (typeof UI_APPROVAL_SOURCES)[number];
export const UI_PROVENANCES = [
  'unverified_draft',
  'verified_registry',
  'verified_event',
  'legacy_unverified',
] as const;
export type UiProvenance = (typeof UI_PROVENANCES)[number];
export const UI_WRITE_MODES = ['none', 'draft_only', 'write'] as const;
export type UiWriteMode = (typeof UI_WRITE_MODES)[number];
export const UI_INDEPENDENT_PASS_ENABLED = false as const;

export const UiTrustSchema = z
  .object({
    approvalSource: z.enum(UI_APPROVAL_SOURCES),
    provenance: z.enum(UI_PROVENANCES),
    writeMode: z.enum(UI_WRITE_MODES),
    // P2 is unproven on this machine; the success branch stays closed.
    independentPassEnabled: z.literal(false),
  })
  .strict();
export type UiTrust = z.infer<typeof UiTrustSchema>;

export const UiChoiceSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
  })
  .strict();
export type UiChoice = z.infer<typeof UiChoiceSchema>;

export const UiResultSchema = z
  .object({
    kind: UiResultKindSchema,
    success: z.boolean(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const shouldSucceed = value.kind === 'independent_pass';
    if (value.success !== shouldSucceed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['success'],
        message: 'result.success is true only for independent_pass',
      });
    }
  });
export type UiResult = z.infer<typeof UiResultSchema>;

export const UiScopeIdSchema = z.string().regex(/^s-[0-9a-f]{16}$/);

export const UiEnvelopeSchema = z
  .object({
    protocolVersion: z.literal(UI_PROTOCOL_VERSION),
    runId: z.string().min(1).nullable(),
    rev: z.number().int().min(0),
    scope: UiScopeIdSchema,
    phase: UiPhaseSchema,
    nextAction: UiNextActionSchema,
    opId: z.string().min(1).nullable(),
    reasonCode: UiReasonCodeSchema,
    choices: z.array(UiChoiceSchema),
    facts: z.record(z.string(), z.unknown()),
    artifacts: z.record(z.string(), z.unknown()),
    trust: UiTrustSchema,
    result: UiResultSchema,
    userMessage: z.string(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.result.kind === 'independent_pass') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result', 'kind'],
        message: 'independent_pass is disabled until P1/P2 are proven',
      });
    }
  });
export type UiEnvelope = z.infer<typeof UiEnvelopeSchema>;

export function makeUiResult(kind: UiResultKind): UiResult {
  return { kind, success: kind === 'independent_pass' };
}

export function isUiEnvelopeSuccess(envelope: UiEnvelope): boolean {
  return envelope.result.kind === 'independent_pass' && envelope.result.success === true;
}

export interface BuildUiEnvelopeInput {
  runId: string | null;
  rev: number;
  scope: string;
  phase: UiPhase;
  nextAction: UiStepAction | null;
  reasonCode: UiReasonCode;
  opId?: string | null;
  choices?: UiChoice[];
  facts?: Record<string, unknown>;
  artifacts?: Record<string, unknown>;
  trust: UiTrust;
  result: UiResult;
  userMessage: string;
}

export function buildUiEnvelope(input: BuildUiEnvelopeInput): UiEnvelope {
  const parsed = UiEnvelopeSchema.safeParse({
    protocolVersion: UI_PROTOCOL_VERSION,
    ...input,
    opId: input.opId ?? null,
    choices: input.choices ?? [],
    facts: input.facts ?? {},
    artifacts: input.artifacts ?? {},
  });
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid ui envelope: ${summary}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: UI_EXIT_CODES.error,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

export function uiExitCodeForEnvelope(envelope: UiEnvelope): UiExitCode {
  const byKind = uiExitCodeForResultKind(envelope.result.kind);
  if (byKind !== UI_EXIT_CODES.handled) {
    return byKind;
  }
  return envelope.phase === 'blocked' ? UI_EXIT_CODES.blocked : UI_EXIT_CODES.handled;
}

export const STAGE0_VERDICT_STATUSES = [
  'clear',
  'needs_clarification',
  'contract_conflict',
] as const;
export type Stage0VerdictStatus = (typeof STAGE0_VERDICT_STATUSES)[number];

export const Stage0VerdictPayloadSchema = z
  .object({
    status: z.enum(STAGE0_VERDICT_STATUSES),
    summary: z.string().min(1).optional(),
    questions: z.array(ClarificationQuestionSchema).optional(),
    blindspots: z.array(z.string().min(1)).optional(),
    risks: z.array(z.string().min(1)).optional(),
  })
  .strict()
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
export type Stage0VerdictPayload = z.infer<typeof Stage0VerdictPayloadSchema>;

export function parseStage0VerdictPayload(input: unknown): Stage0VerdictPayload {
  assertNoForbiddenUiFields(input);
  const parsed = Stage0VerdictPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid stage0_verdict payload: ${summary}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: UI_EXIT_CODES.error,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}
