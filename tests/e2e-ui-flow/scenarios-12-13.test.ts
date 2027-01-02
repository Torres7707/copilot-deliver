import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyStrictEvidenceRound } from '../../src/ui/evidence.js';
import { finalizeUiRun } from '../../src/ui/finalize.js';
import { runUiGates } from '../../src/ui/gates.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  buildRepairInputFromOpinion,
  buildRepairReverifyReport,
} from '../../src/ui/review-report.js';
import {
  NO_RECEIPT_REVIEW_DIMENSIONS,
  classifyChatOpinion,
} from '../../src/ui/review-policy.js';
import { saveUiRunState, loadUiRunState } from '../../src/ui/store.js';
import { runUiCommand } from '../../src/ui/transition.js';
import {
  DEFAULT_UI_CONFIG,
  EVIDENCE_DIR,
  SPEC_PATH,
  STATE_DIR,
  cleanupTempDirs,
  commitAll,
  expectUiError,
  git,
  gitHead,
  makeTempDir,
  makeUiRepo,
  pathExists,
  readFileAt,
  readJsonAt,
  readyPreflight,
  runCliProcess,
  sha256,
  writeFileAt,
} from './helpers.js';
import {
  STRICT_EXPORT_BROKEN_SOURCE,
  STRICT_EXPORT_SOURCE,
  createStrictProject,
  loadStrictState,
  sealStrictProject,
  seedStrictRun,
} from './strict-fixture.js';
import {
  BASELINE_CSV,
  GREEN_CSV,
  LOGIC_TEST,
  PURE_LOGIC_SPEC,
  openLogicRun,
  stateC,
} from './logic-fixture.js';

afterEach(cleanupTempDirs);

describe('Scenario 12 — repair and re-verify', { timeout: 120_000 }, () => {
  it('routes chat opinions only to request_repair, traces repair -> prepare_tests -> red -> green, and rejects stale-round opinions', async () => {
    const { repo, runId, step } = await openLogicRun();
    await step('stage0_verdict', { status: 'clear', summary: 'clear' });
    await step('prepare_tests', { acIds: ['AC-2'] });

    const opinion =
      'CHANGES_REQUESTED: AC-2 CSV quoting is incomplete; add the embedded newline case.';
    const disposition = classifyChatOpinion(opinion);
    expect(disposition.kind).toBe('repair_input');
    expect(disposition.allowedStepAction).toBe('request_repair');
    expect(disposition.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(disposition.review.overall).toBe('pending');

    const previous = {
      round: 1,
      commitSha: 'a'.repeat(40),
      packet: {
        path: `.copilot-deliver/evidence/ui-v1/${repo.scope}/${runId}/round-1/packet.json`,
        sha256: 'c'.repeat(64),
      },
    };
    const repairInput = buildRepairInputFromOpinion({
      worktreeKey: repo.worktreeKey,
      runId,
      scope: repo.scope,
      round: 1,
      previous,
      opinion,
      issues: [
        {
          acId: 'AC-2',
          location: 'tests/csv.test.mjs:4',
          summary: 'embedded newline assertion is missing',
        },
      ],
    });
    expect(repairInput.kind).toBe('repair_input');
    expect(repairInput.repairInputOnly).toBe(true);
    expect(repairInput.recommendedStepAction).toBe('request_repair');
    expect(repairInput.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    expect(repairInput).not.toHaveProperty('verdict');

    const repair = await step('request_repair', {
      error: opinion,
      advice: 'Add the embedded newline assertion, then re-implement quoting.',
      issues: ['tests/csv.test.mjs:4: embedded newline assertion is missing'],
      testChange: true,
    });
    expect(repair.phase).toBe('repair');
    expect(repair.nextAction).toBe('prepare_tests');
    expect(repair.facts).toMatchObject({ status: 'repair', targetStage: 1 });

    const prepared = await step('prepare_tests', { acIds: ['AC-2'] });
    expect(prepared.phase).toBe('stage1');
    expect(prepared.nextAction).toBe('record_red');
    const testFile = 'tests/csv.test.mjs';
    const redSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { toCsv } from '../src/csv.ts';",
      "test('AC-2 escapes commas and newlines', () => { assert.equal(toCsv(['a,b', 'x\\ny']), '\"a,b\",\"x\\ny\"'); });",
      '',
    ].join('\n');
    await writeFileAt(repo.root, testFile, redSource);
    const red = await step('record_red', {
      cases: [
        {
          acId: 'AC-2',
          testFile,
          caseName: 'AC-2 escapes commas and newlines',
          expectedFailure: 'CSV quoting of comma/newline',
        },
      ],
    });
    expect(red.phase).toBe('stage2');
    expect(red.nextAction).toBe('implement_slice');
    expect(red.facts.status).toBe('real_red');

    await writeFileAt(repo.root, 'src/csv.ts', GREEN_CSV);
    const green = await step('implement_slice', {});
    expect(green.phase).toBe('stage2');
    expect(green.nextAction).toBe('run_gates');
    expect(green.facts.status).toBe('slice_implemented');

    const state = await loadUiRunState({
      repoRoot: repo.root,
      stateDir: STATE_DIR,
      scope: repo.scope,
      runId,
    });
    const slice = state?.receiptRefs.find(
      (entry) => typeof entry === 'object' && entry !== null && 'kind' in entry && entry.kind === 'stage1_slice',
    ) as { bindings?: Array<{ acId: string; assertion?: { file: string; line: number }; green?: boolean; commandExitCode?: number }> } | undefined;
    expect(slice?.bindings).toHaveLength(1);
    expect(slice?.bindings?.[0]).toMatchObject({
      acId: 'AC-2',
      green: true,
      commandExitCode: 1,
      assertion: { file: testFile, line: expect.any(Number) },
    });
    expect(state?.repairRound).toBe(1);
    expect(state?.attemptedRepairs?.length).toBe(1);
    expect(state?.lastErrorFingerprint).toMatch(/^[0-9a-f]{16}$/);

    // Stale-round opinions cannot drive a new re-verify conclusion.
    const reverify = {
      worktreeKey: repo.worktreeKey,
      runId,
      scope: repo.scope,
      round: 2,
      old: previous,
      fixed: { round: 2, commitSha: 'b'.repeat(40), packet: previous.packet },
      repair: repairInput,
      reruns: [{ gate: 'verify', status: 'pass' as const, commitSha: 'b'.repeat(40) }],
      changedAssertions: [{ acId: 'AC-2', change: 'added embedded newline assertion' }],
      changedEvidence: [],
      acs: [
        {
          id: 'AC-2',
          mode: 'logic' as const,
          status: 'verified' as const,
          red: 'recorded' as const,
          green: 'pass' as const,
          evidenceRefs: ['reports/unit-results.json'],
          risks: ['none identified'],
          rollback: 'revert H2',
          unverified: [],
        },
      ],
      deterministic: 'pass' as const,
      residualRisk: ['manual review remains pending_verifier (P2 BLOCKED)'],
    };
    const validReport = buildRepairReverifyReport(reverify);
    expect(validReport.oldCommitSha).toBe('a'.repeat(40));
    expect(validReport.fixedCommitSha).toBe('b'.repeat(40));
    expect(validReport.review).toEqual(NO_RECEIPT_REVIEW_DIMENSIONS);
    let staleError: unknown;
    try {
      buildRepairReverifyReport({ ...reverify, round: 1 });
    } catch (error) {
      staleError = error;
    }
    expect(staleError).toBeInstanceOf(UiProtocolError);
    expect(staleError).toMatchObject({ reasonCode: 'INVALID_INPUT', exitCode: 1 });
    let mismatchedRound: unknown;
    try {
      buildRepairReverifyReport({
        ...reverify,
        repair: { ...repairInput, previous: { ...previous, round: 0 } },
      });
    } catch (error) {
      mismatchedRound = error;
    }
    expect(mismatchedRound).toMatchObject({ reasonCode: 'INVALID_INPUT', exitCode: 1 });
  });

  it('reruns all gates on H2 and seals round 2; streak and total-budget breakers block scope escape', async () => {
    const fixture = await createStrictProject();
    await seedStrictRun(fixture);
    let gateRuns = 0;
    const gateDeps = {
      runGates: async (options: Parameters<typeof runUiGates>[0], deps?: Parameters<typeof runUiGates>[1]) => {
        gateRuns += 1;
        return runUiGates(options, deps);
      },
      gatesDependencies: { policyReader: async () => null },
    };
    const roundOne = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: fixture.runId,
      scope: fixture.scope,
      stateDir: STATE_DIR,
      commitSha: fixture.commitSha,
      round: 1,
    }, gateDeps);
    expect(roundOne.phase).toBe('pending_verifier');
    expect(gateRuns).toBeGreaterThan(0);
    const roundOneDir = path.join(fixture.dir, EVIDENCE_DIR, 'ui-v1', fixture.scope, fixture.runId, 'round-1');
    const packetOne = await readFile(path.join(roundOneDir, 'packet.json'), 'utf8');
    const gatesAfterRoundOne = gateRuns;

    // Pre-fix commit: break src/export.mjs and prove strict gates and finalizeUiRun actually fail.
    await writeFileAt(fixture.dir, 'src/export.mjs', STRICT_EXPORT_BROKEN_SOURCE);
    const preFix = await commitAll(fixture.dir, 'break export implementation before real fix');
    expect(preFix).not.toBe(fixture.commitSha);
    expect((await git(fixture.dir, ['rev-parse', `${preFix}^`])).trim()).toBe(fixture.commitSha);
    const brokenGates = await runUiGates(
      {
        cwd: fixture.dir,
        worktreeKey: fixture.worktreeKey,
        specPath: fixture.specPath,
        finalCommit: preFix,
      },
      { policyReader: async () => null },
    );
    expect(brokenGates.ok).toBe(false);
    expect(brokenGates.findings.some((finding) => finding.rule === 'verify-test')).toBe(true);
    expect(STRICT_EXPORT_BROKEN_SOURCE).toContain('total: 0,');
    const brokenUnit = await readJsonAt<{
      testResults: Array<{ assertionResults: Array<{ fullName: string; status: string }> }>;
    }>(fixture.dir, 'reports/unit-results.json');
    expect(
      brokenUnit.testResults
        .flatMap((entry) => entry.assertionResults)
        .some((result) => result.fullName.includes('AC-1') && result.status === 'failed'),
    ).toBe(true);
    const stateAfterRoundOne = await loadStrictState(fixture);
    if (!stateAfterRoundOne) throw new Error('expected sealed state');
    await saveUiRunState({
      repoRoot: fixture.dir,
      stateDir: STATE_DIR,
      scope: fixture.scope,
      runId: fixture.runId,
      expectedRev: stateAfterRoundOne.rev,
      state: {
        ...stateAfterRoundOne,
        phase: 'stage3',
        status: 'running',
        stage: 'stage-3-verify',
        expectedHead: preFix,
        tree: await gitHead(fixture.dir, 'HEAD^{tree}'),
        round: 2,
        updatedAt: '2027-01-01T01:00:00.000Z',
      },
    });
    const roundTwoDir = path.join(fixture.dir, EVIDENCE_DIR, 'ui-v1', fixture.scope, fixture.runId, 'round-2');
    const roundTwoBroken = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: fixture.runId,
      scope: fixture.scope,
      stateDir: STATE_DIR,
      commitSha: preFix,
      round: 2,
      now: '2027-01-01T01:00:30.000Z',
    }, gateDeps);
    expect(roundTwoBroken.phase).toBe('repair');
    expect(roundTwoBroken.phase).not.toBe('pending_verifier');
    expect(roundTwoBroken.packet).toBeUndefined();
    expect(roundTwoBroken.reasonCode).toBe('REPAIR_REQUIRED');
    expect(roundTwoBroken.findings.some((finding) => finding.rule === 'verify-test')).toBe(true);
    expect(await pathExists(path.join(roundTwoDir, 'packet.json'))).toBe(false);
    const brokenState = await loadStrictState(fixture);
    expect(brokenState?.phase).toBe('repair');
    if (!brokenState) throw new Error('expected repair state after failed finalize');

    // Real fix in src/export.mjs as H2: all 5 gates and both ACs genuinely pass and seal round 2.
    await writeFileAt(fixture.dir, 'src/export.mjs', STRICT_EXPORT_SOURCE);
    const h2 = await commitAll(fixture.dir, 'fix export implementation H2');
    expect(h2).not.toBe(preFix);
    expect((await git(fixture.dir, ['rev-parse', `${h2}^`])).trim()).toBe(preFix);
    const tree2 = await gitHead(fixture.dir, 'HEAD^{tree}');
    await saveUiRunState({
      repoRoot: fixture.dir,
      stateDir: STATE_DIR,
      scope: fixture.scope,
      runId: fixture.runId,
      expectedRev: brokenState.rev,
      state: {
        ...brokenState,
        phase: 'stage3',
        status: 'running',
        stage: 'stage-3-verify',
        expectedHead: h2,
        tree: tree2,
        round: 2,
        updatedAt: '2027-01-01T01:01:00.000Z',
      },
    });
    const roundTwo = await finalizeUiRun({
      repoRoot: fixture.dir,
      runId: fixture.runId,
      scope: fixture.scope,
      stateDir: STATE_DIR,
      commitSha: h2,
      round: 2,
      now: '2027-01-01T01:02:00.000Z',
    }, gateDeps);
    expect(roundTwo.phase).toBe('pending_verifier');
    expect(gateRuns).toBeGreaterThan(gatesAfterRoundOne);
    const fixedUnit = await readJsonAt<{
      testResults: Array<{ assertionResults: Array<{ fullName: string; status: string }> }>;
    }>(fixture.dir, 'reports/unit-results.json');
    expect(
      fixedUnit.testResults
        .flatMap((entry) => entry.assertionResults)
        .some((result) => result.fullName.includes('AC-1') && result.status === 'passed'),
    ).toBe(true);
    const packetTwoText = await readFile(path.join(roundTwoDir, 'packet.json'), 'utf8');
    const packetTwo = JSON.parse(packetTwoText) as {
      round: number;
      commitSha: string;
      gates: Array<{ ok: boolean }>;
      acs: Array<{ status: string }>;
    };
    expect(packetTwo.round).toBe(2);
    expect(packetTwo.commitSha).toBe(h2);
    expect(packetTwo.gates).toHaveLength(5);
    expect(packetTwo.gates.every((gate) => gate.ok)).toBe(true);
    expect(packetTwo.acs.every((ac) => ac.status === 'verified')).toBe(true);
    expect(await readFile(path.join(roundTwoDir, 'report.md'), 'utf8')).toContain(sha256(packetTwoText));
    expect((await loadStrictState(fixture))?.round).toBe(2);
    expect(await readFile(path.join(roundOneDir, 'packet.json'), 'utf8')).toBe(packetOne);
    const manifestTwo = await readJsonAt<{ round: number; commitSha: string }>(
      fixture.dir,
      path.relative(fixture.dir, path.join(roundTwoDir, 'evidence.json')).split(path.sep).join('/'),
    );
    expect(manifestTwo).toMatchObject({ round: 2, commitSha: h2 });
    expect(await pathExists(path.join(roundTwoDir, 'attachments'))).toBe(true);

    const runBreaker = async (errors: string[]) => {
      const repo = await makeUiRepo({ initialFiles: { 'src/csv.ts': BASELINE_CSV } });
      const deps = stateC();
      const next = await runUiCommand('next', {
        cwd: repo.root,
        spec: SPEC_PATH,
        preflight: readyPreflight(),
        approvalDependencies: deps,
      });
      if (next.runId === null) throw new Error('expected run');
      let rev = next.rev;
      let count = 0;
      const step = async (action: string, payload: unknown) => {
        count += 1;
        const envelope = await runUiCommand('step', {
          cwd: repo.root,
          run: next.runId as string,
          rev,
          action,
          op: `op-brk-${count}`,
          input: JSON.stringify(payload),
          preflight: readyPreflight(),
          approvalDependencies: deps,
        });
        rev = envelope.rev;
        return envelope;
      };
      await step('stage0_verdict', { status: 'clear', summary: 'clear' });
      let last = await step('request_repair', { error: errors[0] });
      for (const error of errors.slice(1)) {
        last = await step('request_repair', { error });
      }
      return { repo, deps, last };
    };

    const streak = await runBreaker([
      'TypeError: same failure',
      'TypeError: same failure',
      'TypeError: same failure',
    ]);
    expect(streak.last.phase).toBe('blocked');
    expect(streak.last.reasonCode).toBe('CIRCUIT_BREAKER_TRIPPED');
    expect(streak.last.facts.tripKind).toBe('same_fingerprint');
    expect(await readFileAt(streak.repo.root, 'BLOCKED.md')).toContain('max-repair-rounds');
    for (const args of [{}, { spec: SPEC_PATH }, { spec: SPEC_PATH, redeliver: true }]) {
      await expectUiError(
        runUiCommand('next', {
          cwd: streak.repo.root,
          preflight: readyPreflight(),
          approvalDependencies: streak.deps,
          ...args,
        }),
        'REPAIR_BUDGET_EXHAUSTED',
        3,
      );
    }

    const total = await runBreaker([
      'Error: alpha failure',
      'Error: beta failure',
      'Error: gamma failure',
    ]);
    expect(total.last.phase).toBe('blocked');
    expect(total.last.reasonCode).toBe('REPAIR_BUDGET_EXHAUSTED');
    expect(total.last.facts.tripKind).toBe('total_budget');
    expect(await readFileAt(total.repo.root, 'BLOCKED.md')).toContain('max-repair-rounds');
    for (const args of [{ spec: SPEC_PATH }, { spec: SPEC_PATH, redeliver: true }]) {
      await expectUiError(
        runUiCommand('next', {
          cwd: total.repo.root,
          preflight: readyPreflight(),
          approvalDependencies: total.deps,
          ...args,
        }),
        'REPAIR_BUDGET_EXHAUSTED',
        3,
      );
    }
  });
});

describe('Scenario 13 — compatibility and other projects', { timeout: 120_000 }, () => {
  it('supports explicit legacy, pure logic delivery and mixed UI+logic evidence', async () => {
    // Explicit legacy --spec under State C: legacy_unverified with approvalSource none.
    const legacyRepo = await makeUiRepo();
    const legacy = await runUiCommand('next', {
      cwd: legacyRepo.root,
      spec: SPEC_PATH,
      preflight: readyPreflight(),
      approvalDependencies: stateC(),
    });
    expect(legacy.phase).toBe('stage0');
    expect(legacy.result).toEqual({ kind: 'legacy_unverified', success: false });
    expect(legacy.trust).toEqual({
      approvalSource: 'none',
      provenance: 'legacy_unverified',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    expect(legacy.facts).toMatchObject({ origin: 'legacy_explicit', specPath: SPEC_PATH });

    // Pure logic project: Stage 1 logic red->green reaches pending_commit through gates.
    const { repo, step } = await openLogicRun(PURE_LOGIC_SPEC);
    await step('stage0_verdict', { status: 'clear', summary: 'pure logic clear' });
    await step('prepare_tests', { acIds: ['AC-1'] });
    await writeFileAt(repo.root, 'tests/csv.test.mjs', LOGIC_TEST.replaceAll('AC-2', 'AC-1'));
    const red = await step('record_red', {
      cases: [
        {
          acId: 'AC-1',
          testFile: 'tests/csv.test.mjs',
          caseName: 'AC-1 escapes commas',
          expectedFailure: 'comma quoting',
        },
      ],
    });
    expect(red.phase).toBe('stage2');
    expect(red.facts.status).toBe('real_red');
    await writeFileAt(repo.root, 'src/csv.ts', GREEN_CSV);
    const green = await step('implement_slice', {});
    expect(green.nextAction).toBe('run_gates');
    const gates = await step('run_gates', {});
    expect(gates.phase).toBe('pending_commit');
    expect(gates.nextAction).toBe('commit');
    expect(gates.facts.status).toBe('gates_passed');

    // Mixed UI+logic acceptance fixture: both evidence modes verify with provenance.
    const sealed = await sealStrictProject();
    const manifestRel = path
      .relative(
        sealed.fixture.dir,
        path.join(path.dirname(sealed.packetPath), 'evidence.json'),
      )
      .split(path.sep)
      .join('/');
    const manifest = await readJsonAt<{
      entries: Array<{
        id: string;
        evidenceMode: string;
        status: string;
        coverage?: { sourceFiles?: string[]; linesPct?: number };
        viewports?: string[];
      }>;
    }>(sealed.fixture.dir, manifestRel);
    const ac1 = manifest.entries.find((entry) => entry.id === 'AC-1');
    const ac2 = manifest.entries.find((entry) => entry.id === 'AC-2');
    expect(ac1).toMatchObject({ evidenceMode: 'logic', status: 'verified' });
    expect(ac1?.coverage?.sourceFiles).toEqual(expect.arrayContaining(['src/export.mjs']));
    expect(ac1?.coverage?.linesPct).toBe(100);
    expect(ac2).toMatchObject({ evidenceMode: 'ui', status: 'verified' });
    expect(ac2?.viewports).toEqual(expect.arrayContaining(['1440x900', '390x844']));
    const packet = JSON.parse(sealed.packetText) as {
      acs: Array<{ id: string; mode: string; status: string }>;
    };
    expect(packet.acs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'AC-1', mode: 'logic', status: 'verified' }),
        expect.objectContaining({ id: 'AC-2', mode: 'ui', status: 'verified' }),
      ]),
    );
  });

  it('degrades old manifests without digest/binding to unverified instead of pass', async () => {
    const fixture = await createStrictProject();
    const legacyManifestPath = path.join(fixture.dir, '.copilot-deliver', 'evidence', 'evidence.json');
    await writeFileAt(
      fixture.dir,
      '.copilot-deliver/evidence/evidence.json',
      JSON.stringify({
        version: 1,
        specPath: SPEC_PATH,
        specSlug: 'order-export',
        commitSha: fixture.commitSha,
        generatedAt: '2027-01-01T10:05:00.000Z',
        entries: [
          {
            id: 'AC-2',
            description: 'Export control downloads rows.csv in visible row order.',
            status: 'verified',
            tests: ['AC-2 legacy list remembers selection'],
            screenshots: [],
          },
        ],
        summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
      }),
    );
    const degraded = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: legacyManifestPath,
    });
    expect(degraded.ok).toBe(false);
    expect(degraded.reasonCodes).toContain('LEGACY_MANIFEST');
    expect(degraded.degraded).toBe(true);
  });

  it('preserves legacy CLI commands, hook semantics, logs/checkpoint, --resume/--answer and mock driver', async () => {
    const repo = await makeUiRepo({
      config: {
        ...DEFAULT_UI_CONFIG,
        runner: {
          implementerModel: 'test-implementer-model',
          verifierModel: 'test-verifier-model',
          maxRepairRounds: 3,
        },
      },
      initialFiles: { 'README.md': '# Fixture\n' },
    });
    const emptyDir = await makeTempDir('copilot-deliver-e2e-empty-specs-');
    const cliEnv = { ...process.env, COPILOT_DELIVER_LOG: '1' };

    const doctor = await runCliProcess(['doctor', '--cwd', repo.root, '--json'], { env: cliEnv });
    const doctorPayload = JSON.parse(doctor.stdout) as {
      checks: unknown[];
      modes: Array<{ id: string }>;
    };
    expect([0, 1]).toContain(doctor.code);
    expect(Array.isArray(doctorPayload.checks)).toBe(true);
    expect(doctorPayload.modes.map((mode) => mode.id)).toEqual([
      'vscode-ui',
      'vscode-agent',
      'copilot-cli',
    ]);

    const audit = await runCliProcess(['audit', '--cwd', repo.root, '--json'], { env: cliEnv });
    expect(audit.code, audit.stderr).toBe(0);
    expect(JSON.parse(audit.stdout)).toMatchObject({ ok: true, mode: 'enforce' });

    const verify = await runCliProcess(['verify', '--cwd', repo.root, '--json'], { env: cliEnv });
    expect(verify.code, verify.stderr).toBe(0);
    expect(JSON.parse(verify.stdout)).toMatchObject({ ok: true });

    await writeFileAt(
      repo.root,
      '.copilot-deliver/evidence/playwright-raw.json',
      JSON.stringify({ version: 1, generatedAt: '2027-01-01T00:00:00.000Z', tests: [] }),
    );
    const evidence = await runCliProcess(
      ['evidence', '--cwd', repo.root, '--spec', SPEC_PATH, '--json'],
      { env: cliEnv },
    );
    const evidencePayload = JSON.parse(evidence.stdout) as {
      ok: boolean;
      manifest: { specPath: string };
      markdownTable: string;
    };
    expect(evidencePayload.manifest).toMatchObject({ specPath: SPEC_PATH });
    expect(typeof evidencePayload.markdownTable).toBe('string');
    expect(evidence.code).toBe(evidencePayload.ok ? 0 : 1);

    const logs = await runCliProcess(['logs', '--cwd', repo.root, '--json'], { env: cliEnv });
    expect(logs.code, logs.stderr).toBe(0);
    expect(typeof JSON.parse(logs.stdout)).toBe('object');

    const checkpoint = await runCliProcess(
      [
        'checkpoint',
        '--cwd',
        repo.root,
        '--run',
        'run-legacy-checkpoint',
        '--stage',
        '0',
        '--status',
        'clear',
        '--summary',
        'legacy checkpoint',
        '--json',
      ],
      { env: cliEnv },
    );
    expect(checkpoint.code, checkpoint.stderr).toBe(0);
    const checkpointPayload = JSON.parse(checkpoint.stdout) as {
      ok: boolean;
      path: string;
      checkpoint: { status: string };
    };
    expect(checkpointPayload.ok).toBe(true);
    expect(checkpointPayload.checkpoint.status).toBe('clear');
    expect(
      await pathExists(
        path.isAbsolute(checkpointPayload.path)
          ? checkpointPayload.path
          : path.join(repo.root, checkpointPayload.path),
      ),
    ).toBe(true);

    const hookStop = await runCliProcess(['hook-stop', '--cwd', repo.root, '--json'], {
      env: cliEnv,
    });
    expect(hookStop.code).toBe(0);
    expect(JSON.parse(hookStop.stdout)).toMatchObject({ ok: true });

    const allowed = await runCliProcess(
      ['hook-pre-tool', '--cwd', repo.root, '--tool', 'read_file', '--path', 'README.md'],
      { env: cliEnv },
    );
    expect(allowed.code).toBe(0);
    expect(JSON.parse(allowed.stdout)).toMatchObject({ permissionDecision: 'allow' });
    const denied = await runCliProcess(
      [
        'hook-pre-tool',
        '--cwd',
        repo.root,
        '--tool',
        'bash',
        '--command',
        'echo x > docs/specs/order-export.md',
      ],
      { env: cliEnv },
    );
    expect(denied.code).toBe(2);
    expect(JSON.parse(denied.stdout)).toMatchObject({ permissionDecision: 'deny' });

    const watch = await runCliProcess(
      [
        'watch',
        '--cwd',
        repo.root,
        '--once',
        '--specs-dir',
        emptyDir,
        '--driver',
        'mock',
        '--json',
      ],
      { env: cliEnv },
    );
    expect(watch.code, watch.stderr).toBe(0);
    expect(JSON.parse(watch.stdout)).toMatchObject({ ok: true, processed: [] });

    const dryRun = await runCliProcess(
      [
        'run',
        '--cwd',
        repo.root,
        SPEC_PATH,
        '--driver',
        'mock',
        '--dry-run',
        '--json',
      ],
      { env: cliEnv },
    );
    expect(dryRun.code, dryRun.stderr).toBe(0);
    const dryRunPayload = JSON.parse(dryRun.stdout) as { ok: boolean; status: string };
    expect(dryRunPayload.ok).toBe(true);
    expect(dryRunPayload.status).toBe('succeeded');

    await writeFileAt(
      repo.root,
      '.copilot-deliver/state/run-legacy-resume.json',
      `${JSON.stringify(
        {
          runId: 'run-legacy-resume',
          slug: 'order-export',
          input: SPEC_PATH,
          status: 'awaiting_clarification',
          stage: 'stage-0-disambiguate',
          repairRound: 0,
          maxRepairRounds: 3,
          questions: [
            {
              id: 'q-1',
              question: 'Which format?',
              options: [{ label: 'CSV', value: 'csv' }],
            },
          ],
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T00:00:00.000Z',
        },
        null,
        2,
      )}\n`,
    );
    const resumed = await runCliProcess(
      [
        'run',
        '--cwd',
        repo.root,
        SPEC_PATH,
        '--resume',
        'run-legacy-resume',
        '--answer',
        'Use CSV',
        '--driver',
        'mock',
        '--dry-run',
        '--json',
      ],
      { env: cliEnv },
    );
    expect(resumed.code, resumed.stderr).toBe(0);
    const resumedPayload = JSON.parse(resumed.stdout) as {
      ok: boolean;
      state: {
        runId: string;
        resolvedAnswers?: Array<{ answer: string }>;
      };
    };
    expect(resumedPayload.ok).toBe(true);
    expect(resumedPayload.state.runId).toBe('run-legacy-resume');
    expect(resumedPayload.state.resolvedAnswers?.[0]?.answer).toBe('Use CSV');

    const missingResume = await runCliProcess(
      [
        'run',
        '--cwd',
        repo.root,
        SPEC_PATH,
        '--resume',
        'run-missing',
        '--answer',
        'x',
        '--driver',
        'mock',
        '--json',
      ],
      { env: cliEnv },
    );
    expect(missingResume.code).toBe(1);
    expect(`${missingResume.stdout}${missingResume.stderr}`).toMatch(/Run state not found/i);

    const version = await runCliProcess(['--version'], { env: cliEnv });
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
