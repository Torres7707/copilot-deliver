import { describe, expect, it } from 'vitest';
import {
  STAGE0_VERDICT_STATUSES,
  UI_FORBIDDEN_FIELDS,
  UI_PHASES,
  UI_PROTOCOL_VERSION,
  UI_REASON_CODES,
  UI_RESULT_KINDS,
  UI_STEP_ACTIONS,
  UiEnvelopeSchema,
  UiProtocolError,
  UiResultSchema,
  UiStepActionSchema,
  UiTrustSchema,
  assertNoForbiddenUiFields,
  assertUiStepAction,
  buildUiEnvelope,
  findForbiddenUiFields,
  isUiEnvelopeSuccess,
  makeUiResult,
  parseStage0VerdictPayload,
  uiExitCodeForEnvelope,
  uiExitCodeForReason,
  uiExitCodeForResultKind,
} from '../../src/ui/protocol.js';

const SCOPE = 's-0123456789abcdef';

function trust(overrides?: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    approvalSource: 'trusted_registry',
    provenance: 'verified_registry',
    writeMode: 'none',
    independentPassEnabled: false,
    ...(overrides ?? {}),
  };
}

function baseEnvelopeInput() {
  return {
    runId: 'run-01J',
    rev: 1,
    scope: SCOPE,
    phase: 'stage0' as const,
    nextAction: 'stage0_verdict' as const,
    reasonCode: 'TRUSTED_SPEC_REGISTERED' as const,
    opId: 'op-next-1',
    facts: { specPath: 'docs/specs/order-export.md' },
    artifacts: {},
    trust: {
      approvalSource: 'trusted_registry' as const,
      provenance: 'verified_registry' as const,
      writeMode: 'none' as const,
      independentPassEnabled: false as const,
    },
    result: makeUiResult('in_progress'),
    userMessage: 'Verifying contract and running Stage 0.',
  };
}

describe('ui protocol enums', () => {
  it('pins the frozen protocol version, phases, actions, and result kinds', () => {
    expect(UI_PROTOCOL_VERSION).toBe('ui-v1');
    expect([...UI_PHASES]).toEqual([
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
    ]);
    expect([...UI_STEP_ACTIONS]).toEqual([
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
    ]);
    expect([...UI_RESULT_KINDS]).toEqual([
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
    ]);
    expect([...STAGE0_VERDICT_STATUSES]).toEqual([
      'clear',
      'needs_clarification',
      'contract_conflict',
    ]);
    expect(UI_REASON_CODES).toContain('OK');
    expect(UI_REASON_CODES).toContain('APPROVAL_SOURCE_UNVERIFIED');
    expect(UI_REASON_CODES).toContain('TRUSTED_SPEC_REGISTERED');
    expect(UI_REASON_CODES).toContain('WAITING_VERIFIER');
    expect(UI_REASON_CODES).toContain('IDEMPOTENT_REPLAY');
    expect(UI_REASON_CODES).toContain('POLICY_FORBIDDEN_FIELD');
  });

  it('rejects nextAction synonyms and unknown actions', () => {
    expect(UiStepActionSchema.safeParse('run_stage0').success).toBe(false);
    expect(UiStepActionSchema.safeParse('await_verifier').success).toBe(false);
    expect(UiStepActionSchema.safeParse('prepare_handoff').success).toBe(true);
    expect(UiStepActionSchema.safeParse(null).success).toBe(false);
    expect(() => assertUiStepAction('run_stage0')).toThrow(UiProtocolError);
    try {
      assertUiStepAction('await_verifier');
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      const uiErr = err as UiProtocolError;
      expect(uiErr.reasonCode).toBe('POLICY_FORBIDDEN_ACTION');
      expect(uiErr.exitCode).toBe(2);
    }
    for (const action of UI_STEP_ACTIONS) {
      expect(assertUiStepAction(action)).toBe(action);
    }
  });

  it('maps exit codes for handled, error, policy refusal, and blocked', () => {
    expect(uiExitCodeForResultKind('in_progress')).toBe(0);
    expect(uiExitCodeForResultKind('awaiting_approval')).toBe(0);
    expect(uiExitCodeForResultKind('reviewed_unverified')).toBe(0);
    expect(uiExitCodeForResultKind('stale')).toBe(0);
    expect(uiExitCodeForResultKind('error')).toBe(1);
    expect(uiExitCodeForResultKind('policy_refused')).toBe(2);
    expect(uiExitCodeForResultKind('blocked')).toBe(3);

    expect(uiExitCodeForReason('POLICY_FORBIDDEN_FIELD')).toBe(2);
    expect(uiExitCodeForReason('STALE_REV')).toBe(2);
    expect(uiExitCodeForReason('LOCK_CONFLICT')).toBe(2);
    expect(uiExitCodeForReason('CONTRACT_CONFLICT')).toBe(3);
    expect(uiExitCodeForReason('CORRUPT_RECORD')).toBe(1);
  });
});

describe('ui envelope', () => {
  it('builds a draft-only awaiting_approval envelope with defaults', () => {
    const envelope = buildUiEnvelope({
      runId: null,
      rev: 0,
      scope: SCOPE,
      phase: 'awaiting_approval',
      nextAction: null,
      opId: 'op-draft-1',
      reasonCode: 'APPROVAL_SOURCE_UNVERIFIED',
      choices: [{ id: 'c1', label: 'approve spec K7Q4 (only via trusted channel if enabled)' }],
      facts: {
        action: 'create',
        targetPath: 'docs/specs/order-export.md',
        specSha256: 'a'.repeat(64),
        draftId: 'draft-1',
        challenge: 'K7Q4',
        challengeExpiresAt: '2027-01-01T12:15:00Z',
      },
      artifacts: {
        draftPath: '.copilot-deliver/state/ui-v1/drafts/draft-1/spec.md',
        fullText: '# Order Export\n',
      },
      trust: {
        approvalSource: 'none',
        provenance: 'unverified_draft',
        writeMode: 'draft_only',
        independentPassEnabled: false,
      },
      result: makeUiResult('awaiting_approval'),
      userMessage: 'Draft saved. Not written to docs/specs; awaiting a trusted approval channel.',
    });

    expect(envelope.protocolVersion).toBe('ui-v1');
    expect(envelope.result).toEqual({ kind: 'awaiting_approval', success: false });
    expect(envelope.trust.independentPassEnabled).toBe(false);
    expect(uiExitCodeForEnvelope(envelope)).toBe(0);
    expect(isUiEnvelopeSuccess(envelope)).toBe(false);
    expect(UiEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it('fills optional collections and nullable opId defaults', () => {
    const input = baseEnvelopeInput();
    const envelope = buildUiEnvelope({
      ...input,
      opId: undefined,
      choices: undefined,
      facts: undefined,
      artifacts: undefined,
    });
    expect(envelope.opId).toBeNull();
    expect(envelope.choices).toEqual([]);
    expect(envelope.facts).toEqual({});
    expect(envelope.artifacts).toEqual({});
  });

  it('requires result.success only for independent_pass', () => {
    expect(makeUiResult('independent_pass')).toEqual({ kind: 'independent_pass', success: true });
    expect(makeUiResult('reviewed_unverified')).toEqual({
      kind: 'reviewed_unverified',
      success: false,
    });
    expect(UiResultSchema.safeParse({ kind: 'reviewed_unverified', success: true }).success).toBe(
      false,
    );
    expect(UiResultSchema.safeParse({ kind: 'blocked', success: false }).success).toBe(true);
  });

  it('fails closed for independent_pass because P2 is unproven', () => {
    expect(UiTrustSchema.safeParse(trust()).success).toBe(true);
    expect(UiTrustSchema.safeParse(trust({ independentPassEnabled: true })).success).toBe(false);

    const input = baseEnvelopeInput();
    const parsed = UiEnvelopeSchema.safeParse({
      protocolVersion: 'ui-v1',
      ...input,
      result: { kind: 'independent_pass', success: true },
    });
    expect(parsed.success).toBe(false);
    expect(() =>
      buildUiEnvelope({
        ...input,
        result: makeUiResult('independent_pass'),
      }),
    ).toThrow(UiProtocolError);
  });

  it('rejects unknown envelope fields, wrong version, invalid scope, and bad nextAction', () => {
    const input = baseEnvelopeInput();
    const base = {
      protocolVersion: 'ui-v1',
      ...input,
      choices: [],
    };
    expect(UiEnvelopeSchema.safeParse(base).success).toBe(true);
    expect(UiEnvelopeSchema.safeParse({ ...base, protocolVersion: 'ui-v2' }).success).toBe(false);
    expect(UiEnvelopeSchema.safeParse({ ...base, scope: 'main' }).success).toBe(false);
    expect(UiEnvelopeSchema.safeParse({ ...base, phase: 'running' }).success).toBe(false);
    expect(UiEnvelopeSchema.safeParse({ ...base, nextAction: 'run_stage0' }).success).toBe(false);
    expect(UiEnvelopeSchema.safeParse({ ...base, nextAction: 'await_verifier' }).success).toBe(
      false,
    );
    expect(UiEnvelopeSchema.safeParse({ ...base, extra: true }).success).toBe(false);
  });

  it('maps envelope exit codes', () => {
    const input = baseEnvelopeInput();
    expect(
      uiExitCodeForEnvelope(
        buildUiEnvelope({ ...input, result: makeUiResult('policy_refused'), phase: 'blocked' }),
      ),
    ).toBe(2);
    expect(
      uiExitCodeForEnvelope(
        buildUiEnvelope({ ...input, result: makeUiResult('blocked'), phase: 'blocked' }),
      ),
    ).toBe(3);
    expect(
      uiExitCodeForEnvelope(
        buildUiEnvelope({ ...input, result: makeUiResult('error'), phase: 'stage0' }),
      ),
    ).toBe(1);
  });
});

describe('forbidden fields and stage0 verdict payload', () => {
  it('rejects every forbidden ui step field with exit 2 POLICY_FORBIDDEN_FIELD', () => {
    expect([...UI_FORBIDDEN_FIELDS]).toEqual([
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
    ]);
    for (const field of UI_FORBIDDEN_FIELDS) {
      expect(() => assertNoForbiddenUiFields({ [field]: 'x' })).toThrow(UiProtocolError);
      try {
        assertNoForbiddenUiFields({ nested: [{ [field]: 'x' }] });
        throw new Error('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(UiProtocolError);
        const uiErr = err as UiProtocolError;
        expect(uiErr.reasonCode).toBe('POLICY_FORBIDDEN_FIELD');
        expect(uiErr.exitCode).toBe(2);
      }
    }
    expect(findForbiddenUiFields({ status: 'clear', summary: 'ok' })).toEqual([]);
    expect(findForbiddenUiFields({ status: 'clear', verdict: 'APPROVE' })).toEqual(['verdict']);
    expect(findForbiddenUiFields({ nested: { verdict: 'APPROVE' } })).toEqual(['nested.verdict']);
    expect(() => assertNoForbiddenUiFields({ status: 'clear', summary: 'ok' })).not.toThrow();
  });

  it('parses stage0_verdict status payload and rejects verdict field', () => {
    const clear = parseStage0VerdictPayload({ status: 'clear', summary: 'No ambiguity.' });
    expect(clear.status).toBe('clear');
    expect(parseStage0VerdictPayload({ status: 'contract_conflict' }).status).toBe(
      'contract_conflict',
    );
    expect(
      parseStage0VerdictPayload({
        status: 'needs_clarification',
        questions: [
          {
            id: 'q1',
            question: 'Which currency?',
            options: [{ label: 'USD', value: 'usd' }],
          },
        ],
      }).status,
    ).toBe('needs_clarification');

    expect(() => parseStage0VerdictPayload({ status: 'needs_clarification' })).toThrow(
      UiProtocolError,
    );
    expect(() => parseStage0VerdictPayload({ status: 'approved' })).toThrow(UiProtocolError);
    expect(() => parseStage0VerdictPayload({ summary: 'missing status' })).toThrow(UiProtocolError);
    expect(() => parseStage0VerdictPayload({ status: 'clear', extra: true })).toThrow(
      UiProtocolError,
    );

    try {
      parseStage0VerdictPayload({ status: 'clear', verdict: 'clear' });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(UiProtocolError);
      const uiErr = err as UiProtocolError;
      expect(uiErr.reasonCode).toBe('POLICY_FORBIDDEN_FIELD');
      expect(uiErr.exitCode).toBe(2);
    }
  });
});
