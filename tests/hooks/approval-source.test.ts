import { describe, expect, it } from 'vitest';
import {
  evaluateApprovalSource,
  hasApprovalClaim,
} from '../../src/hooks/approval-source.js';
import { UiProtocolError } from '../../src/ui/protocol.js';

describe('internal approval source adapter (P0 FAIL)', () => {
  it('returns explicit no-decision for an empty object', () => {
    expect(evaluateApprovalSource({})).toEqual({
      decision: 'no_decision',
      reasonCode: 'APPROVAL_SOURCE_UNVERIFIED',
    });
  });

  it('never issues an approval for any self-reported or forged event', () => {
    const payloads = [
      { approved: true, approvalRef: 'trusted:docs/specs/order-export.md@' + 'a'.repeat(64) },
      { verdict: 'APPROVE', success: true },
      { autoApprove: true, challenge: 'K7Q4' },
      { approvalSource: 'trusted_event', sign: true },
      { approved: true, replay: false },
    ];
    for (const payload of payloads) {
      expect(() => evaluateApprovalSource(payload)).toThrow(UiProtocolError);
      try {
        evaluateApprovalSource(payload);
      } catch (error) {
        expect((error as UiProtocolError).exitCode).toBe(2);
      }
    }
  });

  it('detects approval claims including camel/Pascal casing', () => {
    expect(hasApprovalClaim({ Approved: true })).toBe(true);
    expect(hasApprovalClaim({ APPROVAL_REF: 'trusted:x' })).toBe(true);
    expect(hasApprovalClaim({ status: 'clear' })).toBe(false);
  });
});
