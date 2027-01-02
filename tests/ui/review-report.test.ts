import { describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { NO_RECEIPT_REVIEW_DIMENSIONS } from '../../src/ui/review-policy.js';
import {
  assertReportEnvelopeReadOnly,
  buildHandoffReviewReport,
  buildReportEnvelope,
  buildRepairInputFromOpinion,
  buildRepairReverifyReport,
  classifyRepairOpinion,
  findForbiddenReviewReportFields,
  reportHasIncompleteAcEvidence,
  reportReviewDimensions,
  type RepairInputRequest,
  type ReviewReportAcInput,
  type ReviewReportInput,
} from '../../src/ui/review-report.js';

const SCOPE = 's-3f2a9c1d8e7b6a50';
const RUN_ID = 'run-01JABCDEFGH';
const WORKTREE_KEY = 'w-cf5df045f23884b9';
const PACKET_REL = `.copilot-deliver/evidence/ui-v1/${SCOPE}/${RUN_ID}/round-2/packet.json`;
const REPORT_REL = `.copilot-deliver/evidence/ui-v1/${SCOPE}/${RUN_ID}/round-2/report.md`;
const H1 = 'h'.repeat(40);
const H2 = 'i'.repeat(40);
const BASE = 'b'.repeat(40);
const PACKET_SHA = 'p'.repeat(64);

function ac(overrides?: Partial<ReviewReportAcInput>): ReviewReportAcInput {
  return {
    id: 'AC-1',
    mode: 'ui',
    status: 'verified',
    red: 'recorded',
    green: 'pass',
    evidenceRefs: ['attachments/ac-1.png', 'attachments/ac-1-axe.json'],
    risks: ['none identified'],
    rollback: 'revert commit H1',
    unverified: [],
    ...(overrides ?? {}),
  };
}

function reportInput(overrides?: Partial<ReviewReportInput>): ReviewReportInput {
  return {
    worktreeKey: WORKTREE_KEY,
    runId: RUN_ID,
    scope: SCOPE,
    phase: 'pending_verifier',
    round: 2,
    commitSha: H1,
    baseSha: BASE,
    spec: { path: 'docs/specs/order-export.md', sha256: 'd'.repeat(64), action: 'create' },
    packet: { path: PACKET_REL, sha256: PACKET_SHA },
    reportPath: REPORT_REL,
    acs: [ac()],
    gates: [{ id: 'verify', status: 'pass' }, { id: 'audit', status: 'pass' }],
    deterministic: 'pass',
    invalidation: [],
    implementerModels: ['Vendor-A/Model-1'],
    trust: {
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    },
    rev: 7,
    ...(overrides ?? {}),
  };
}

function repairInput(overrides?: Partial<RepairInputRequest>): RepairInputRequest {
  return {
    worktreeKey: WORKTREE_KEY,
    runId: RUN_ID,
    scope: SCOPE,
    round: 2,
    previous: { round: 1, commitSha: H1, packet: { path: PACKET_REL, sha256: PACKET_SHA } },
    opinion: 'CHANGES_REQUESTED: AC-2 CSV quoting fails for embedded newlines (src/csv.ts:42).',
    issues: [
      { acId: 'AC-2', location: 'src/csv.ts:42', summary: 'embedded newline in quoted field not parsed' },
      { acId: 'AC-1', location: 'tests/e2e/order.spec.ts:12', summary: 'assertion only checks header' },
    ],
    ...(overrides ?? {}),
  };
}

function reverifyInput(overrides?: Partial<Parameters<typeof buildRepairReverifyReport>[0]>): Parameters<
  typeof buildRepairReverifyReport
>[0] {
  return {
    worktreeKey: WORKTREE_KEY,
    runId: RUN_ID,
    scope: SCOPE,
    round: 3,
    old: { round: 1, commitSha: H1, packet: { path: PACKET_REL, sha256: PACKET_SHA } },
    fixed: { round: 3, commitSha: H2, packet: { path: PACKET_REL, sha256: PACKET_SHA } },
    repair: buildRepairInputFromOpinion(repairInput()),
    reruns: [
      { gate: 'verify', status: 'pass', commitSha: H2 },
      { gate: 'audit', status: 'pass', commitSha: H2 },
      { gate: 'evidence', status: 'pass', commitSha: H2 },
    ],
    changedAssertions: [
      { acId: 'AC-1', change: 'added order/row assertions to tests/e2e/order.spec.ts:12' },
      { acId: 'AC-2', change: 'added embedded newline case to tests/e2e/csv.spec.ts:8' },
    ],
    changedEvidence: [{ acId: 'AC-2', evidenceRef: 'attachments/ac-2-green.txt', digest: 'e'.repeat(64) }],
    acs: [
      ac(),
      ac({ id: 'AC-2', evidenceRefs: ['attachments/ac-2-csv.txt'], risks: ['locale-specific newline handling'] }),
    ],
    deterministic: 'pass',
    residualRisk: ['manual review still pending; no verifiable receipt exists while P2 is BLOCKED'],
    ...(overrides ?? {}),
  };
}

function expectProtocolError(fn: () => unknown, reasonCode: string, exitCode = 2): UiProtocolError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const protocolError = err as UiProtocolError;
    expect(protocolError.reasonCode).toBe(reasonCode);
    expect(protocolError.exitCode).toBe(exitCode);
    return protocolError;
  }
  throw new Error(`Expected UiProtocolError(${reasonCode}) but no error was thrown`);
}

describe('T14 review report: per-AC risk, rollback and unverified items', () => {
  it('renders every AC with risk, rollback, unverified items and its evidence', () => {
    const report = buildHandoffReviewReport(reportInput({ acs: [ac(), ac({ id: 'AC-2', mode: 'logic', evidenceRefs: ['coverage/ac-2.json'] })] }));
    expect(report.markdown).toContain('## AC-1');
    expect(report.markdown).toContain('## AC-2');
    expect(report.markdown).toContain('Risk: none identified');
    expect(report.markdown).toContain('Rollback: revert commit H1');
    expect(report.markdown).toContain('Unverified: none');
    expect(report.markdown).toContain('attachments/ac-1.png');
    expect(report.markdown).toContain('coverage/ac-2.json');
    expect(report.markdown).not.toContain('## Model');
    expect(report.markdown).not.toContain('Vendor-A/Model-1');
    expect(report.acks).toEqual([
      expect.objectContaining({ id: 'AC-1', status: 'verified', risk: 'none identified' }),
      expect.objectContaining({ id: 'AC-2', status: 'verified' }),
    ]);
  });

  it('marks ACs with missing or failed evidence unverified and keeps them visible', () => {
    const report = buildHandoffReviewReport(
      reportInput({
        acs: [
          ac({ id: 'AC-3', status: 'verified', evidenceRefs: [] }),
          ac({ id: 'AC-4', green: 'fail' }),
          ac({ id: 'AC-5', red: 'missing', unverified: ['red not recorded for H1'] }),
        ],
      }),
    );
    expect(report.incompleteEvidence).toBe(true);
    for (const id of ['AC-3', 'AC-4', 'AC-5']) {
      const row = report.acks.find((item) => item.id === id);
      expect(row?.status).toBe('unverified');
    }
    expect(report.markdown).toContain('AC-3');
    expect(report.markdown).toContain('- Unverified: no evidence attached');
    expect(report.markdown).toContain('green check did not pass');
    expect(report.markdown).toContain('red not recorded for H1');
    expect(report.unverifiedItems.length).toBeGreaterThanOrEqual(3);
    expect(reportReviewDimensions(report)).toEqual({ ...NO_RECEIPT_REVIEW_DIMENSIONS, deterministic: 'unknown' });
  });

  it('reports no ACs as incomplete and rejects duplicate or empty AC ids', () => {
    expect(reportHasIncompleteAcEvidence([])).toBe(true);
    expect(buildHandoffReviewReport(reportInput({ acs: [] })).incompleteEvidence).toBe(true);
    expectProtocolError(
      () => buildHandoffReviewReport(reportInput({ acs: [ac(), ac()] })),
      'INVALID_INPUT',
      1,
    );
    expectProtocolError(() => buildHandoffReviewReport(reportInput({ acs: [ac({ id: '' })] })), 'INVALID_INPUT', 1);
  });

  it('keeps deterministic failures out of pass while review stays pending, never independent_pass', () => {
    const report = buildHandoffReviewReport(
      reportInput({ deterministic: 'fail', gates: [{ id: 'verify', status: 'fail' }] }),
    );
    expect(report.review).toEqual({ ...NO_RECEIPT_REVIEW_DIMENSIONS, deterministic: 'fail', overall: 'blocked' });
    expect(report.review.overall).toBe('blocked');
    expect(report.review.reviewOpinion).toBe('missing');
    expect(report.review.receipt).toBe('missing');
    expect(report.markdown).toMatch(/overall blocked/);
  });

  it('records the external packet digest outside packet.json and cites it', () => {
    const report = buildHandoffReviewReport(reportInput());
    expect(report.packetDigest).toEqual({ path: PACKET_REL, sha256: PACKET_SHA, external: true });
    expect(report.markdown).toContain(`packet: ${PACKET_REL}`);
    expect(report.markdown).toContain(`packet sha256: ${PACKET_SHA}`);
    expect(report.markdown).not.toMatch(/packetSha256|"handoff"/);
    const envelope = buildReportEnvelope(reportInput());
    expect(envelope.facts.packet).toEqual({ path: PACKET_REL, sha256: PACKET_SHA });
    expect(envelope.phase).toBe('pending_verifier');
    expect(envelope.nextAction).toBe('prepare_handoff');
    expect(envelope.reasonCode).toBe('WAITING_VERIFIER');
    expect(envelope.result).toEqual({ kind: 'pending_verifier', success: false });
  });

  it('is deterministic for identical facts', () => {
    const a = buildHandoffReviewReport(reportInput());
    const b = buildHandoffReviewReport(reportInput());
    expect(a.markdown).toBe(b.markdown);
    expect(a.acks).toEqual(b.acks);
  });

  it('rejects forbidden fields anywhere in the report facts (approved/verdict/model/commitSha/path/shell)', () => {
    for (const forbidden of [
      { approved: true },
      { verdict: 'APPROVE' },
      { model: 'Vendor-B/Model-2' },
      { handoff: { label: 'x', agent: 'deliver-verifier', model: 'Vendor-B/Model-2', prompt: 'y' } },
      { shell: 'rm -rf' },
    ]) {
      const input = { ...reportInput(), ...forbidden } as unknown as ReviewReportInput;
      expect(findForbiddenReviewReportFields(input).length).toBeGreaterThan(0);
      expectProtocolError(() => buildHandoffReviewReport(input), 'POLICY_FORBIDDEN_FIELD');
    }
    // `commitSha`/`path` are report-owned contract fields, not user-supplied overrides: the
    // builder only accepts them through the typed top-level fields.
    expect(findForbiddenReviewReportFields({ nested: { acs: [{ shell: 'rm -rf /' }] } })).toContain('nested.acs.0.shell');
    expect(findForbiddenReviewReportFields(reportInput())).toEqual([]);
  });

  it('refuses to claim a review opinion or reviewed pass from chat text', () => {
    for (const opinion of ['APPROVE', 'Looks good - LGTM', 'CHANGES_REQUESTED: fix AC-2']) {
      const disposition = classifyRepairOpinion(opinion);
      expect(disposition.kind).toBe('repair_input');
      expect(disposition.review.reviewOpinion).toBe('missing');
      expect(disposition.allowedStepAction).toBe('request_repair');
    }
  });
});

describe('T14 review report: repair input from chat opinions', () => {
  it('turns a chat opinion into repair input without recording a verdict', () => {
    const input = buildRepairInputFromOpinion(repairInput());
    expect(input.opinionKind).toBe('changes_requested');
    expect(input.repairInputOnly).toBe(true);
    expect(input.issues.map((issue) => issue.acId)).toEqual(['AC-2', 'AC-1']);
    expect(input.issues[0]).toMatchObject({ acId: 'AC-2', location: 'src/csv.ts:42', summary: expect.stringContaining('newline') });
    expect(input.recommendedStepAction).toBe('request_repair');
    expect(input.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(input).not.toHaveProperty('verdict');
    expect(input).not.toHaveProperty('approved');
    expect(input.review.reviewOpinion).toBe('missing');
    expect(input.review.overall).toBe('pending');
  });

  it('normalizes issues, drops duplicates and requires an AC id or file:line location', () => {
    const input = buildRepairInputFromOpinion(
      repairInput({
        opinion: 'please fix',
        issues: [
          { acId: 'AC-1', location: 'src/a.ts:1 ', summary: '  same  ' },
          { acId: 'AC-1', location: 'src/a.ts:1', summary: 'same' },
          { acId: 'AC-9', summary: 'missing evidence for AC-9' },
        ],
      }),
    );
    expect(input.issues).toHaveLength(2);
    expect(input.opinionKind).toBe('plain_opinion');
    expect(input.issues[0]?.summary).toBe('same');
    expectProtocolError(
      () => buildRepairInputFromOpinion(repairInput({ issues: [{ summary: 'no anchor' }] })),
      'INVALID_INPUT',
      1,
    );
    expectProtocolError(
      () => buildRepairInputFromOpinion(repairInput({ issues: [{ acId: 'AC-1', summary: 'x', approved: true } as unknown as RepairInputRequest['issues'][number]] })),
      'POLICY_FORBIDDEN_FIELD',
    );
  });

  it('rejects an empty opinion', () => {
    expectProtocolError(() => buildRepairInputFromOpinion(repairInput({ opinion: '   ' })), 'INVALID_INPUT', 1);
  });

  it('keeps stale-round opinions rejected so old chat conclusions cannot drive repair', () => {
    const input = buildRepairInputFromOpinion(repairInput());
    expectProtocolError(
      () =>
        buildRepairReverifyReport(
          reverifyInput({ repair: { ...input, previous: { ...input.previous, round: 0 } } }),
        ),
      'INVALID_INPUT',
      1,
    );
    expectProtocolError(
      () => buildRepairReverifyReport(reverifyInput({ fixed: { round: 3, commitSha: H1, packet: { path: PACKET_REL, sha256: PACKET_SHA } } })),
      'INVALID_INPUT',
      1,
    );
  });
});

describe('T14 review report: repair re-verification diff', () => {
  it('lists old H, issues, fix H2, rerun gates, changed evidence and new conclusion', () => {
    const report = buildRepairReverifyReport(reverifyInput());
    expect(report.oldCommitSha).toBe(H1);
    expect(report.fixedCommitSha).toBe(H2);
    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ acId: 'AC-2', location: 'src/csv.ts:42' }),
        expect.objectContaining({ acId: 'AC-1', location: 'tests/e2e/order.spec.ts:12' }),
      ]),
    );
    expect(report.issues[0]?.handling).toBe('fixed');
    expect(report.reruns.map((item) => item.gate)).toEqual(['verify', 'audit', 'evidence']);
    expect(report.reruns.every((item) => item.commitSha === H2)).toBe(true);
    expect(report.changedAssertions.map((item) => item.acId)).toEqual(['AC-1', 'AC-2']);
    expect(report.changedEvidence).toHaveLength(1);
    expect(report.residualRisk).toEqual(['manual review still pending; no verifiable receipt exists while P2 is BLOCKED']);
    expect(report.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(report.review.overall).toBe('pending');
    expect(report.markdown).toContain(`old H: ${H1}`);
    expect(report.markdown).toContain(`fixed H: ${H2}`);
    expect(report.markdown).toContain('src/csv.ts:42');
    expect(report.markdown).toContain('fixed: additive fix on H2 (no history rewrite, round 3)');
    expect(report.markdown).toContain('## Changed assertions');
    expect(report.markdown).toContain('## Residual risk');
    expect(report.markdown).toMatch(/New conclusion: pending_verifier/);
  });

  it('requires every rerun gate to be on the fixed H2 and all to pass', () => {
    expectProtocolError(
      () =>
        buildRepairReverifyReport(
          reverifyInput({ reruns: [{ gate: 'verify', status: 'pass', commitSha: H1 }] }),
        ),
      'INVALID_INPUT',
      1,
    );
    const failing = buildRepairReverifyReport(
      reverifyInput({
        reruns: [
          { gate: 'verify', status: 'pass', commitSha: H2 },
          { gate: 'audit', status: 'fail', commitSha: H2 },
        ],
      }),
    );
    expect(failing.review.deterministic).toBe('fail');
    expect(failing.review.overall).toBe('blocked');
    expect(failing.markdown).toContain('audit: fail');
    expectProtocolError(() => buildRepairReverifyReport(reverifyInput({ reruns: [] })), 'INVALID_INPUT', 1);
  });

  it('requires a round newer than the opinion and unique issue locations', () => {
    expectProtocolError(
      () => buildRepairReverifyReport(reverifyInput({ round: 1 })),
      'INVALID_INPUT',
      1,
    );
    const repair = buildRepairInputFromOpinion(repairInput());
    expectProtocolError(
      () =>
        buildRepairReverifyReport(
          reverifyInput({
            repair: { ...repair, issues: [...repair.issues, ...repair.issues.slice(0, 1)] },
          }),
        ),
      'INVALID_INPUT',
      1,
    );
  });

  it('refuses to advance the conclusion when AC evidence is incomplete', () => {
    const report = buildRepairReverifyReport(
      reverifyInput({ acs: [ac({ id: 'AC-2', evidenceRefs: [] })] }),
    );
    expect(report.incompleteEvidence).toBe(true);
    expect(report.review.overall).toBe('pending');
    expect(report.review.deterministic).toBe('unknown');
    expect(report.unverifiedItems.some((item) => item.acId === 'AC-2')).toBe(true);
  });
});

describe('T14 review report: read-only report envelope', () => {
  it('builds a read-only envelope that writes nothing and has no handoff params', () => {
    const envelope = buildReportEnvelope(reportInput());
    expect(envelope.phase).toBe('pending_verifier');
    expect(envelope.nextAction).toBe('prepare_handoff');
    expect(envelope.reasonCode).toBe('WAITING_VERIFIER');
    expect(envelope.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(envelope.trust.independentPassEnabled).toBe(false);
    expect(envelope.facts.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(envelope.facts.invalidation).toEqual([]);
    expect(envelope.facts.packet).toEqual({ path: PACKET_REL, sha256: PACKET_SHA });
    expect(envelope.artifacts).toEqual({ reportPath: REPORT_REL });
    expect(envelope.userMessage).toMatch(/pending_verifier/);
    expect(envelope.userMessage).toMatch(/read-only report/i);
    expect(envelope).not.toHaveProperty('handoff');
    expect(envelope.facts).not.toHaveProperty('handoff');
    expect(JSON.stringify(envelope)).not.toContain('"prompt"');
    assertReportEnvelopeReadOnly(envelope);
  });

  it('reflects persisted stale/blocked invalidation and maps protected phases', () => {
    const stale = buildReportEnvelope(
      reportInput({ phase: 'stale', invalidation: [{ reason: 'SPEC_DRIFT', detail: 'spec bytes changed' }] }),
    );
    expect(stale.phase).toBe('stale');
    expect(stale.result.kind).toBe('stale');
    expect(stale.facts.review).toEqual({
      ...NO_RECEIPT_REVIEW_DIMENSIONS,
      deterministic: 'unknown',
      overall: 'blocked',
    });
    expect(stale.facts.invalidation).toEqual([{ reason: 'SPEC_DRIFT', detail: 'spec bytes changed' }]);
    const blocked = buildReportEnvelope(reportInput({ phase: 'blocked', deterministic: 'fail' }));
    expect(blocked.result.kind).toBe('blocked');
    expect(blocked.userMessage).toMatch(/blocked/);
  });

  it('refuses reserved phases and any result that claims a pass', () => {
    for (const phase of ['reviewing', 'reviewed_unverified', 'succeeded'] as const) {
      expectProtocolError(() => buildReportEnvelope(reportInput({ phase })), 'INDEPENDENT_PASS_DISABLED', 2);
    }
    expectProtocolError(
      () => assertReportEnvelopeReadOnly({ ...buildReportEnvelope(reportInput()), result: { kind: 'independent_pass', success: true } }),
      'INDEPENDENT_PASS_DISABLED',
    );
    expectProtocolError(
      () => assertReportEnvelopeReadOnly({ ...buildReportEnvelope(reportInput()), phase: 'succeeded' }),
      'INDEPENDENT_PASS_DISABLED',
    );
  });

  it('rejects forbidden fields smuggled into report facts', () => {
    const envelope = buildReportEnvelope(reportInput());
    expectProtocolError(
      () => assertReportEnvelopeReadOnly({ ...envelope, facts: { ...envelope.facts, approved: true } }),
      'POLICY_FORBIDDEN_FIELD',
    );
    expectProtocolError(
      () => assertReportEnvelopeReadOnly({ ...envelope, facts: { ...envelope.facts, model: 'Vendor-B/Model-2' } }),
      'POLICY_FORBIDDEN_FIELD',
    );
  });
});
