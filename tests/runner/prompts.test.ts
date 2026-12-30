import { describe, expect, it } from 'vitest';
import type { AuditReport } from '../../src/audit/index.js';
import { parseSpecMarkdown } from '../../src/core/spec-parser.js';
import type { EvidenceResult } from '../../src/evidence/index.js';
import {
  buildStage1Prompt,
  buildStage2Prompt,
  buildStage3VerifierPrompt,
} from '../../src/runner/prompts.js';
import type { VerifyReport } from '../../src/verify/index.js';

const SPEC_PATH = 'docs/specs/checkout-rounding.md';

const SPEC_MARKDOWN = [
  '# Checkout Rounding',
  '',
  '## Acceptance Criteria',
  '',
  '- **AC-1**: The dashboard renders the summary table.',
  '- **AC-2** [logic] [sources: src/money.ts]: Currency amounts are rounded half-up.',
  '',
  '## Out of Scope',
  '',
  '- Live payment provider integration.',
  '',
  '## Frozen Contract',
  '',
  '- `GET /api/summary` returns `{ total: string }`.',
  '',
].join('\n');

function makeSpec() {
  return parseSpecMarkdown(SPEC_MARKDOWN, SPEC_PATH);
}

const evidence = {
  ok: true,
  manifestPath: '.copilot-deliver/evidence/evidence.json',
  markdownTable: '| AC | Mode | Status |\n| --- | --- | --- |\n| AC-1 | ui | VERIFIED |\n| AC-2 | logic | VERIFIED |',
  manifest: {
    version: 1,
    specPath: SPEC_PATH,
    specSlug: 'checkout-rounding',
    commitSha: '0'.repeat(40),
    generatedAt: '2026-12-30T00:00:00.000Z',
    entries: [],
    summary: { total: 2, verified: 2, failed: 0, unverified: 0 },
  },
} as unknown as EvidenceResult;

const verifyReport = {
  ok: true,
  cwd: '/repo',
  stages: [],
} as unknown as VerifyReport;

const auditReport = {
  ok: true,
  antiCheatOk: true,
  governanceOk: true,
  bootstrap: false,
  mode: 'enforce',
  baseRef: 'origin/main',
  headRef: 'HEAD',
  mergeBase: '0'.repeat(40),
  configSource: 'base-ref',
  activeWaivers: [],
  expiredWaivers: [],
  findings: [],
  findingsByClass: { antiCheat: [], governance: [] },
} as unknown as AuditReport;

describe('acceptance criteria evidence modes in parsed specs', () => {
  it('exposes the evidence mode of every acceptance criterion', () => {
    const spec = makeSpec();
    expect(spec.acceptanceCriteria.map((ac) => [ac.id, ac.evidenceMode])).toEqual([
      ['AC-1', 'ui'],
      ['AC-2', 'logic'],
    ]);
  });
});

describe('buildStage1Prompt', () => {
  const prompt = buildStage1Prompt({ spec: makeSpec(), specPath: SPEC_PATH, runId: 'run-1' });

  it('lists every acceptance criterion together with its evidence mode', () => {
    expect(prompt).toContain('- AC-1 [evidence mode: ui]: The dashboard renders the summary table.');
    expect(prompt).toContain('- AC-2 [evidence mode: logic]: Currency amounts are rounded half-up.');
  });

  it('states what a ui acceptance criterion requires', () => {
    expect(prompt).toMatch(/Playwright test/);
    expect(prompt).toMatch(/screenshot/i);
    expect(prompt).toMatch(/axe/i);
  });

  it('states what a logic acceptance criterion requires', () => {
    expect(prompt).toMatch(/unit\/component test/);
    expect(prompt).toMatch(/full test title/i);
    expect(prompt).toContain('AC-n');
    expect(prompt).toContain('.copilot-deliver.json');
    expect(prompt).toContain('evidence.unit');
    expect(prompt).toContain('reportCommand');
    expect(prompt).toMatch(/machine-readable report/);
    expect(prompt).toMatch(/coverage report/);
  });

  it('tells the agent to generate the evidence with the report paths', () => {
    expect(prompt).toContain('copilot-deliver evidence --spec');
    expect(prompt).toContain('--test-report');
    expect(prompt).toContain('--coverage-report');
  });

  it('never hard-codes a unit-test framework', () => {
    expect(prompt).not.toMatch(/vitest/i);
  });
});

describe('buildStage2Prompt', () => {
  const prompt = buildStage2Prompt({ spec: makeSpec(), specPath: SPEC_PATH, round: 0, runId: 'run-1' });

  it('lists every acceptance criterion together with its evidence mode', () => {
    expect(prompt).toContain('- AC-1 [evidence mode: ui]: The dashboard renders the summary table.');
    expect(prompt).toContain('- AC-2 [evidence mode: logic]: Currency amounts are rounded half-up.');
  });

  it('states what a ui acceptance criterion requires', () => {
    expect(prompt).toMatch(/Playwright test/);
    expect(prompt).toMatch(/screenshot/i);
    expect(prompt).toMatch(/axe/i);
  });

  it('states what a logic acceptance criterion requires', () => {
    expect(prompt).toMatch(/unit\/component test/);
    expect(prompt).toMatch(/full test title/i);
    expect(prompt).toContain('AC-n');
    expect(prompt).toContain('.copilot-deliver.json');
    expect(prompt).toContain('evidence.unit');
    expect(prompt).toContain('reportCommand');
    expect(prompt).toMatch(/machine-readable report/);
    expect(prompt).toMatch(/coverage report/);
  });

  it('tells the agent to generate the evidence with the report paths', () => {
    expect(prompt).toContain('copilot-deliver evidence --spec');
    expect(prompt).toContain('--test-report');
    expect(prompt).toContain('--coverage-report');
  });

  it('never hard-codes a unit-test framework', () => {
    expect(prompt).not.toMatch(/vitest/i);
  });
});

describe('buildStage3VerifierPrompt', () => {
  const prompt = buildStage3VerifierPrompt({
    spec: makeSpec(),
    runId: 'run-1',
    evidence,
    verifyReport,
    auditReport,
    changedFiles: ['src/money.ts'],
  });

  it('states that logic acceptance criteria are backed by unit tests and a coverage report', () => {
    expect(prompt).toMatch(/logic/i);
    expect(prompt).toMatch(/unit\/component test/);
    expect(prompt).toMatch(/coverage report/);
  });

  it('rejects a logic acceptance criterion that has no coverage evidence', () => {
    expect(prompt).toMatch(/without coverage evidence/i);
    expect(prompt).toMatch(/not verified/i);
  });

  it('never hard-codes a unit-test framework', () => {
    expect(prompt).not.toMatch(/vitest/i);
  });
});
