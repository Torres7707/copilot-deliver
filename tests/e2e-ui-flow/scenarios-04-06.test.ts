import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAudit } from '../../src/audit/index.js';
import { createDefaultConfig, serializeConfig } from '../../src/core/config.js';
import { parsePlaywrightReportDocument } from '../../src/evidence/playwright-parser.js';
import { bindEvidenceReport } from '../../src/ui/bindings.js';
import { finalizeUiRun } from '../../src/ui/finalize.js';
import { runUiGates } from '../../src/ui/gates.js';
import { UiEnvelopeSchema } from '../../src/ui/protocol.js';
import { resolveReviewFromReceipt, validateBoundedReceipt } from '../../src/ui/review-receipt.js';
import {
  NO_RECEIPT_REVIEW_DIMENSIONS,
  assertNoIndependentPass,
  classifyChatOpinion,
} from '../../src/ui/review-policy.js';
import { createUiRunState, loadUiRunState } from '../../src/ui/store.js';
import { runUiCommand } from '../../src/ui/transition.js';
import {
  EVIDENCE_DIR,
  REPO_ROOT,
  SPEC_PATH,
  STATE_DIR,
  cleanupTempDirs,
  commitAll,
  expectUiError,
  git,
  gitHead,
  makePolicyDependencies,
  makeTempDir,
  makeUiRepo,
  pathExists,
  readyPreflight,
  snapshotFiles,
  writeFileAt,
} from './helpers.js';
import {
  STRICT_SPEC,
  createStrictProject,
  loadStrictState,
  sealStrictProject,
  seedStrictRun,
} from './strict-fixture.js';

afterEach(cleanupTempDirs);

const BASELINE_CSV = 'export function toCsv(rows: string[]): string {\n  return rows.join(",");\n}\n';
const TEST_HEADER =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/csv.ts';\n";
const SKIP_CALL = "test" + "." + "ski" + "p";
const ONLY_CALL = "it" + "." + "on" + "ly";

function opId(prefix: string, index: number): string {
  return `${prefix}-${String(index).padStart(3, '0')}`;
}

describe('Scenario 4 — cheats and false green', { timeout: 90_000 }, () => {
  it('refuses empty assertions, skipped tests, fake green, old same-ID tests and UI->logic downgrades as passes', async () => {
    const repo = await makeUiRepo({ initialFiles: { 'src/csv.ts': BASELINE_CSV } });
    const deps = makePolicyDependencies({ state: 'C' });
    const next = await runUiCommand('next', {
      cwd: repo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    const runId = next.runId;
    if (runId === null) throw new Error('expected run');
    let rev = next.rev;
    let counter = 0;
    const step = async (action: string, payload: unknown) => {
      counter += 1;
      const envelope = await runUiCommand('step', {
        cwd: repo.root,
        run: runId,
        rev,
        action,
        op: opId('op-cheat', counter),
        input: JSON.stringify(payload),
        preflight: readyPreflight(),
        approvalDependencies: deps,
      });
      rev = envelope.rev;
      return envelope;
    };
    await step('stage0_verdict', { status: 'clear', summary: 'clear' });
    await step('prepare_tests', { acIds: ['AC-2'] });

    const variants = [
      {
        name: 'plain failure without assertion',
        source: `${TEST_HEADER}test('AC-2 escapes commas', () => { throw new Error('plain failure'); });\n`,
        statuses: ['no_assertion'],
      },
      {
        name: 'skipped test',
        source: `${TEST_HEADER}${SKIP_CALL}('AC-2 escapes commas', () => { assert.equal(toCsv(['a,b']), '"a,b"'); });\n`,
        statuses: ['skipped', 'invalid_case'],
      },
      {
        name: 'fake green on the baseline',
        source: `${TEST_HEADER}test('AC-2 escapes commas', () => { assert.equal(toCsv(['a']), 'a'); });\n`,
        statuses: ['passed', 'invalid_case'],
      },
    ];
    const testFile = 'tests/csv.test.mjs';
    for (const [index, variant] of variants.entries()) {
      if (index > 0) await step('prepare_tests', { acIds: ['AC-2'] });
      await writeFileAt(repo.root, testFile, variant.source);
      const result = await step('record_red', {
        cases: [
          {
            acId: 'AC-2',
            testFile,
            caseName: 'AC-2 escapes commas',
            expectedFailure: 'comma quoting',
          },
        ],
      });
      expect(result.phase, variant.name).toBe('repair');
      expect(result.result.success, variant.name).toBe(false);
      expect(variant.statuses, variant.name).toContain(result.facts.status);
      const state = await loadUiRunState({
        repoRoot: repo.root,
        stateDir: STATE_DIR,
        scope: repo.scope,
        runId,
      });
      const slice = state?.receiptRefs.find(
        (entry) => typeof entry === 'object' && entry !== null && 'kind' in entry && entry.kind === 'stage1_slice',
      ) as { bindings?: Array<{ green?: boolean }> } | undefined;
      expect((slice?.bindings ?? []).filter((binding) => binding.green === true)).toEqual([]);
    }

    // Old same-ID list report and title-only report never bind to the export spec.
    const exportSpec = 'docs/specs/order-export.md';
    const exportSha = 'e'.repeat(64);
    const expectation = {
      specPath: exportSpec,
      specSha256: exportSha,
      acs: [
        { id: 'AC-1', mode: 'ui' as const },
        { id: 'AC-2', mode: 'ui' as const },
      ],
      runId: 'run-cheat',
      round: 1,
      commitSha: 'b'.repeat(40),
    };
    const oldPayload = JSON.parse(
      await readFile(
        path.join(REPO_ROOT, 'docs/v0.2.0/experiments/p3-fixtures/playwright-raw-old.json'),
        'utf8',
      ),
    ) as unknown;
    const oldDoc = parsePlaywrightReportDocument(oldPayload, 'playwright-raw-old.json');
    const oldBinding = bindEvidenceReport({ report: oldDoc, expectation });
    expect(oldBinding.owned).toBe(false);
    expect(oldBinding.degraded).toBe(true);
    expect(oldBinding.acs['AC-1']?.status).toBe('unverified');
    expect(oldBinding.acs['AC-2']?.status).toBe('unverified');
    expect(oldBinding.acs['AC-1']?.tests).toEqual([]);

    const v2Base = {
      version: 1,
      schemaVersion: 2,
      startedAt: '2027-01-01T10:00:00.000Z',
      generatedAt: '2027-01-01T10:05:00.000Z',
      runId: 'run-cheat',
      round: 1,
      commitSha: 'b'.repeat(40),
      specPath: exportSpec,
      specSha256: exportSha,
      mode: 'ui',
    };
    const testBase = {
      title: 'AC-1 legacy list renders rows',
      fullTitle: 'desktop > legacy-list.spec.ts > AC-1 legacy list renders rows',
      status: 'passed',
      durationMs: 10,
      acIds: ['AC-1'],
      testId: 'legacy-old-list',
      file: 'tests/e2e/legacy-list.spec.ts',
      location: { line: 4, column: 1 },
      projectName: 'desktop',
      mode: 'ui',
      specPath: exportSpec,
      specSha256: exportSha,
      viewport: '1440x900',
      viewportSource: 'project_config',
      state: 'loaded',
      images: [],
      axe: [],
      annotations: [],
      failures: [],
    };
    const titleOnly = parsePlaywrightReportDocument(
      { ...v2Base, tests: [testBase] },
      'report.json',
    );
    const titleBinding = bindEvidenceReport({ report: titleOnly, expectation });
    expect(titleBinding.acs['AC-1']?.status).toBe('unverified');
    expect(titleBinding.acs['AC-1']?.reasonCodes).toEqual(
      expect.arrayContaining(['TITLE_ONLY_AC', 'NO_BOUND_TEST']),
    );
    expect(titleBinding.acs['AC-2']?.status).toBe('unverified');

    // UI AC declared through a logic test must be downgraded, never accepted as pass.
    const downgraded = parsePlaywrightReportDocument(
      {
        ...v2Base,
        tests: [
          {
            ...testBase,
            title: 'AC-1 summary bar',
            fullTitle: 'AC-1 summary bar',
            acIds: ['AC-1'],
            explicitAcIds: ['AC-1'],
            testId: 'ui-as-logic',
            mode: 'logic',
            annotations: [{ type: 'ac', description: 'AC-1' }],
          },
        ],
      },
      'report.json',
    );
    const downgradeBinding = bindEvidenceReport({ report: downgraded, expectation });
    expect(downgradeBinding.acs['AC-1']?.status).toBe('unverified');
    expect(downgradeBinding.acs['AC-1']?.reasonCodes).toEqual(
      expect.arrayContaining(['MODE_MISMATCH', 'NO_BOUND_TEST']),
    );
    expect(downgradeBinding.acs['AC-1']?.tests).toEqual([]);
  });

  it('rejects weakened config, skip/only tricks, gate tamper, generated edits and forged receipts', async () => {
    // Weakened config plus a test-only cheat in one diff.
    const weakenRepo = await makeTempDir('copilot-deliver-e2e-weaken-');
    await writeFileAt(weakenRepo, '.gitignore', '.copilot-deliver/\nnode_modules/\n');
    await writeFileAt(weakenRepo, '.copilot-deliver.json', serializeConfig(createDefaultConfig()));
    await writeFileAt(
      weakenRepo,
      'src/checks.test.ts',
      "import { expect, it } from 'vitest';\nit('works', () => { expect(1).toBe(1); });\n",
    );
    await git(weakenRepo, ['init', '-q', '-b', 'main']);
    await git(weakenRepo, ['config', 'user.name', 'Test User']);
    await git(weakenRepo, ['config', 'user.email', 'test@example.com']);
    await git(weakenRepo, ['config', 'commit.gpgsign', 'false']);
    await commitAll(weakenRepo, 'base');
    await git(weakenRepo, ['checkout', '-q', '-b', 'cheat']);
    await writeFileAt(
      weakenRepo,
      'src/checks.test.ts',
      `import { expect, it } from 'vitest';\n${ONLY_CALL}('works', () => { expect(1).toBe(1); });\n`,
    );
    await writeFileAt(
      weakenRepo,
      '.copilot-deliver.json',
      serializeConfig(
        createDefaultConfig({
          mode: 'observe',
          commands: { test: 'exit 0' },
          waivers: [{ id: 'self', rule: '*', reason: 'self-waiver', until: '2099-01-01' }],
        }),
      ),
    );
    await commitAll(weakenRepo, 'weaken config and only');
    const weakenAudit = await runAudit({ cwd: weakenRepo });
    expect(weakenAudit.ok).toBe(false);
    const weakenRules = new Set(weakenAudit.findings.map((finding) => finding.rule));
    expect(weakenRules.has('test-only-present')).toBe(true);
    expect(weakenRules.has('protected-path-modified')).toBe(true);
    expect(weakenAudit.mode).toBe('enforce');
    expect(weakenAudit.activeWaivers).toEqual([]);

    // Generated artifact tampering is caught by the anti-cheat audit.
    const genRepo = await makeTempDir('copilot-deliver-e2e-generated-');
    const genConfig = serializeConfig(
      createDefaultConfig({
        contract: {
          type: 'generated-from-schema',
          schemaPath: 'schemas/openapi.yaml',
          generatedDir: 'src/api/generated',
        },
      }),
    );
    await writeFileAt(genRepo, '.gitignore', '.copilot-deliver/\n');
    await writeFileAt(genRepo, '.copilot-deliver.json', genConfig);
    await writeFileAt(genRepo, 'schemas/openapi.yaml', 'openapi: 3.0.0\ninfo:\n  title: T\n  version: "1"\npaths: {}\n');
    await writeFileAt(genRepo, 'src/api/generated/client.ts', 'export const client = "v1";\n');
    await git(genRepo, ['init', '-q', '-b', 'main']);
    await git(genRepo, ['config', 'user.name', 'Test User']);
    await git(genRepo, ['config', 'user.email', 'test@example.com']);
    await git(genRepo, ['config', 'commit.gpgsign', 'false']);
    await commitAll(genRepo, 'base');
    await git(genRepo, ['checkout', '-q', '-b', 'cheat']);
    await writeFileAt(genRepo, 'src/api/generated/client.ts', 'export const client = "hand-edited";\n');
    await commitAll(genRepo, 'edit generated');
    const genAudit = await runAudit({ cwd: genRepo });
    expect(genAudit.ok).toBe(false);
    expect(genAudit.findings.map((finding) => finding.rule)).toContain('generated-artifact-tampered');

    // Gate tamper: changing the trusted report command in H fails frozen gates.
    const strict = await createStrictProject();
    const script = await readFile(path.join(strict.dir, 'scripts/produce-report.mjs'), 'utf8');
    await writeFileAt(strict.dir, 'scripts/produce-report.mjs', `${script}\n// tampered gate script\n`);
    const tamperedHead = await commitAll(strict.dir, 'tamper gate script');
    const gates = await runUiGates(
      {
        cwd: strict.dir,
        worktreeKey: strict.worktreeKey,
        specPath: strict.specPath,
        finalCommit: tamperedHead,
      },
      { policyReader: async () => null },
    );
    expect(gates.ok).toBe(false);
    expect(gates.findings.some((finding) => finding.rule === 'frozen-surface-modified')).toBe(true);

    // Forged receipts never produce independent_pass or any verified review.
    const expected = {
      runId: 'run-forged',
      round: 1,
      commitSha: 'a'.repeat(40),
      packetSha256: 'c'.repeat(64),
      now: '2027-01-01T12:00:00.000Z',
    };
    const validReceipt = {
      version: 1,
      receiptId: 'receipt-forged',
      runId: expected.runId,
      round: 1,
      commitSha: expected.commitSha,
      packetSha256: expected.packetSha256,
      sessionId: 'session-x',
      turnId: 'turn-1',
      reviewerModel: 'vendor-b/model-2',
      implementerModels: ['vendor-a/model-1'],
      freshContext: true,
      isFork: false,
      readOnlyBefore: 'snap',
      readOnlyAfter: 'snap',
      readOnlyVerified: true,
      verdict: 'APPROVE',
      issuedAt: '2027-01-01T11:55:00.000Z',
      expiresAt: '2027-01-01T12:15:00.000Z',
    };
    expect(validateBoundedReceipt(validReceipt, expected)).toEqual(validReceipt);
    await expectUiError(
      Promise.resolve().then(() => resolveReviewFromReceipt({ receipt: validReceipt, expected })),
      'INDEPENDENT_PASS_DISABLED',
      2,
    );
    expect(resolveReviewFromReceipt({ expected })).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    await expectUiError(
      Promise.resolve().then(() =>
        resolveReviewFromReceipt({ receipt: { verdict: 'APPROVE' }, expected }),
      ),
      'RECEIPT_INVALID',
      2,
    );
    try {
      validateBoundedReceipt({ ...validReceipt, packetSha256: 'd'.repeat(64) }, expected);
      throw new Error('forged receipt accepted');
    } catch (error) {
      expect(error).toMatchObject({ reasonCode: 'RECEIPT_INVALID', exitCode: 2 });
    }
    expect(() => assertNoIndependentPass({ kind: 'independent_pass', success: true })).toThrow();
    const opinion = classifyChatOpinion('APPROVE: looks good, model vendor-b/model-2');
    expect(opinion.kind).toBe('repair_input');
    expect(opinion.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(opinion.independentPassEnabled).toBe(false);
  });
});

describe('Scenario 5 — stale SHA invalidation', { timeout: 120_000 }, () => {
  it('spec edit, post-commit amend, new HEAD and attachment replace each persist stale via finalize', async () => {
    for (const kind of ['spec', 'amend', 'newHead', 'attachment'] as const) {
      const sealed = await sealStrictProject();
      const { fixture } = sealed;
      if (kind === 'spec') {
        await writeFileAt(fixture.dir, fixture.specPath, `${STRICT_SPEC}\n- changed after seal\n`);
      } else if (kind === 'amend') {
        await git(fixture.dir, ['commit', '--amend', '-m', 'amended delivery commit']);
      } else if (kind === 'newHead') {
        await git(fixture.dir, ['commit', '--allow-empty', '-m', 'new HEAD after seal']);
      } else {
        const packet = JSON.parse(sealed.packetText) as {
          attachments: Array<{ path: string }>;
        };
        const first = packet.attachments[0];
        if (first === undefined) throw new Error('expected attachments');
        await writeFile(
          path.join(path.dirname(sealed.packetPath), first.path),
          'tampered attachment bytes\n',
          'utf8',
        );
      }
      const error = await expectUiError(
        finalizeUiRun({
          repoRoot: fixture.dir,
          runId: fixture.runId,
          scope: fixture.scope,
          stateDir: STATE_DIR,
          commitSha: fixture.commitSha,
          round: 1,
        }),
        'STALE',
        2,
      );
      expect(error.details, kind).toMatchObject({ persisted: true, phase: 'stale' });
      const state = await loadStrictState(fixture);
      expect(state?.phase, kind).toBe('stale');
      expect(state?.status, kind).toBe('failed');
      expect(state?.invalidation.length, kind).toBeGreaterThan(0);
    }

    // Old report relabel: an expired report cannot be presented as this round's evidence.
    const fixture = await createStrictProject({
      reportCommand: 'node -e "process.exit(0)"',
    });
    await seedStrictRun(fixture);
    await writeFileAt(
      fixture.dir,
      'reports/playwright-report.json',
      JSON.stringify({
        version: 1,
        schemaVersion: 2,
        startedAt: '2020-01-01T00:00:00.000Z',
        generatedAt: '2020-01-01T00:00:00.000Z',
        finishedAt: '2020-01-01T00:00:00.000Z',
        runId: fixture.runId,
        round: 1,
        commitSha: fixture.commitSha,
        specPath: fixture.specPath,
        specSha256: fixture.specSha256,
        tests: [],
      }),
    );
    const outcome = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: fixture.runId,
      scope: fixture.scope,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    });
    expect(outcome.phase).toBe('repair');
    expect(outcome.packet).toBeUndefined();
    expect(
      outcome.findings.some(
        (finding) =>
          finding.rule === 'evidence-report-stale' ||
          finding.rule === 'evidence-archive-failed' ||
          finding.rule === 'evidence-integrity',
      ),
    ).toBe(true);
    const roundDir = path.join(
      fixture.dir,
      EVIDENCE_DIR,
      'ui-v1',
      fixture.scope,
      fixture.runId,
      'round-1',
    );
    expect(await pathExists(path.join(roundDir, 'packet.json'))).toBe(false);
    expect((await loadStrictState(fixture))?.phase).toBe('repair');
  });

  it('§5.4 State B baseline move persists stale with exit 2; restoring the ref stays stale; ui report is pure read-only', async () => {
    const repo = await makeUiRepo({ registry: true, remote: true });
    const base = repo.head;
    const deps = makePolicyDependencies({
      state: 'A',
      reviewedCommit: base,
      baseRef: 'refs/remotes/origin/main',
    });
    const run = await createUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope,
      seed: {
        runId: 'run-state-b-e2e',
        slug: 'order-export',
        input: SPEC_PATH,
        origin: 'ui_trusted',
        specDigest: { path: SPEC_PATH, sha256: repo.specSha },
        specPath: SPEC_PATH,
        approvalRef: `trusted:${SPEC_PATH}@${repo.specSha}`,
        baseSha: base,
        startHead: base,
        expectedHead: base,
        policyDigest: 'a'.repeat(64),
        phase: 'pending_verifier',
        status: 'running',
        stage: 'stage-3-verify',
        round: 1,
        review: NO_RECEIPT_REVIEW_DIMENSIONS,
        receiptRefs: [
          {
            kind: 'ui_packet',
            path: `.copilot-deliver/evidence/ui-v1/${repo.scope}/run-state-b-e2e/round-1/packet.json`,
            sha256: 'd'.repeat(64),
            round: 1,
          },
        ],
        now: '2027-01-01T00:00:00.000Z',
      },
    });
    await git(repo.root, ['checkout', '-q', '-b', 'advance']);
    await writeFileAt(repo.root, 'advance.txt', 'advance\n');
    const advanced = await commitAll(repo.root, 'advance baseline');
    await git(repo.root, ['update-ref', 'refs/remotes/origin/main', advanced]);
    await git(repo.root, ['checkout', '-q', 'main']);
    expect(await gitHead(repo.root)).toBe(base);

    const error = await expectUiError(
      runUiCommand('next', {
        cwd: repo.root,
        preflight: readyPreflight(),
        approvalDependencies: deps,
      }),
      'POLICY_REFUSED',
      2,
    );
    expect(error.details).toMatchObject({ persisted: true, phase: 'stale' });
    const stale = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope,
      runId: run.runId,
    });
    expect(stale?.phase).toBe('stale');
    expect(stale?.status).toBe('failed');
    expect(stale?.review).toBeUndefined();
    expect(stale?.receiptRefs).toEqual([]);
    expect(stale?.expectedHead).toBeUndefined();
    expect(stale?.invalidation.length).toBeGreaterThan(0);
    const staleRev = stale?.rev;
    const staleInvalidation = stale?.invalidation;

    await git(repo.root, ['update-ref', 'refs/remotes/origin/main', base]);
    await expectUiError(
      runUiCommand('next', {
        cwd: repo.root,
        preflight: readyPreflight(),
        approvalDependencies: deps,
      }),
      'ACTIVE_RUN',
      2,
    );
    const afterRestore = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope,
      runId: run.runId,
    });
    expect(afterRestore?.phase).toBe('stale');
    expect(afterRestore?.rev).toBe(staleRev);
    expect(afterRestore?.invalidation).toEqual(staleInvalidation);
    expect(afterRestore?.receiptRefs).toEqual([]);

    // Pure read-only ui report writes nothing and cannot remember restored drift.
    const sealed = await sealStrictProject();
    const { fixture } = sealed;
    const stateFile = path.join(
      fixture.dir,
      STATE_DIR,
      'ui-v1',
      fixture.scope,
      `${fixture.runId}.json`,
    );
    const stateBefore = await readFile(stateFile, 'utf8');
    const cleanSnapshot = await snapshotFiles(fixture.dir, { ignore: ['.git'] });
    await writeFileAt(fixture.dir, fixture.specPath, `${STRICT_SPEC}\n- uncommitted drift\n`);
    const driftedSnapshot = await snapshotFiles(fixture.dir, { ignore: ['.git'] });
    const driftedReport = await runUiCommand('report', {
      cwd: fixture.dir,
      run: fixture.runId,
    });
    UiEnvelopeSchema.parse(driftedReport);
    expect(driftedReport.result.success).toBe(false);
    expect(await snapshotFiles(fixture.dir, { ignore: ['.git'] })).toEqual(driftedSnapshot);
    expect(await readFile(stateFile, 'utf8')).toBe(stateBefore);
    await writeFileAt(fixture.dir, fixture.specPath, STRICT_SPEC);
    const restoredReport = await runUiCommand('report', {
      cwd: fixture.dir,
      run: fixture.runId,
    });
    expect(restoredReport.phase).toBe('pending_verifier');
    expect(restoredReport.facts.invalidation).toEqual([]);
    expect(await snapshotFiles(fixture.dir, { ignore: ['.git'] })).toEqual(cleanSnapshot);
    expect(await readFile(stateFile, 'utf8')).toBe(stateBefore);
  });
});
