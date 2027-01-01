import { UiProtocolError } from '../ui/protocol.js';

export interface ApprovalSourceNoDecision {
  decision: 'no_decision';
  reasonCode: 'APPROVAL_SOURCE_UNVERIFIED';
}

const NO_DECISION: ApprovalSourceNoDecision = {
  decision: 'no_decision',
  reasonCode: 'APPROVAL_SOURCE_UNVERIFIED',
};

const CLAIM_KEYS = new Set([
  'approved',
  'approve',
  'approval',
  'approvalref',
  'approvals',
  'approvalsource',
  'autoapprove',
  'sign',
  'signature',
  'trusted',
  'verified',
  'markverified',
  'success',
  'verdict',
  'challenge',
  'waive',
  'bypass',
]);

function scanClaims(value: unknown, hits: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      scanClaims(item, hits);
    }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replaceAll('_', '');
    if (CLAIM_KEYS.has(normalized)) {
      hits.push(key);
    }
    scanClaims(nested, hits);
  }
}

export function hasApprovalClaim(payload: unknown): boolean {
  const hits: string[] = [];
  scanClaims(payload, hits);
  return hits.length > 0;
}

/**
 * Internal trusted-event adapter. With P0 FAIL there is no proven human-only
 * external approval event source: an empty payload is an explicit no-decision,
 * and any approval claim is refused as untrusted (never an approval).
 */
export function evaluateApprovalSource(payload: unknown): ApprovalSourceNoDecision {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new UiProtocolError('Invalid approval source payload', {
      reasonCode: 'UNTRUSTED_APPROVAL',
      exitCode: 2,
    });
  }
  const hits: string[] = [];
  scanClaims(payload, hits);
  if (hits.length > 0) {
    throw new UiProtocolError(`Untrusted approval claim(s): ${hits.join(', ')}`, {
      reasonCode: 'UNTRUSTED_APPROVAL',
      exitCode: 2,
      details: { fields: hits },
    });
  }
  return { ...NO_DECISION };
}
