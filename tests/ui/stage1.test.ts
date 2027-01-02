import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyImplementSlice,
  applyPrepareTests,
  applyRecordRed,
} from '../../src/ui/stage1.js';
import {
  cleanupStage1Dirs,
  createStage1Fixture,
  GREEN_CSV_SOURCE,
  RED_CSV_TEST,
  WEAKENED_CSV_TEST,
  writeRepoFile,
} from './stage1-helpers.js';
import type { RedCaseObservation } from '../../src/ui/red.js';
import { readStage1SliceRecord } from '../../src/ui/slices.js';
import { loadUiRunState } from '../../src/ui/store.js';
import type { Stage1Fixture } from './stage1-helpers.js';

afterEach(cleanupStage1Dirs);

async function load(f: Stage1Fixture) {
  const state = await loadUiRunState({ repoRoot: f.root, stateDir: f.stateDir, scope: f.scope, runId: f.runId });
  if (!state) throw new Error('missing run');
  return state;
}

function ctxOf(f: Stage1Fixture) {
  return {
    repoRoot: f.root,
    config: f.config,
    frozenConfig: f.frozenConfig,
    baseSha: f.baseSha,
  };
}

const CSV_TEST = 'tests/csv.test.mjs';
const UI_TEST = 'tests/ui/ac1.spec.mjs';

function uiCase(
  project: string,
  viewport: string | undefined,
  status: 'passed' | 'failed',
  overrides: Partial<RedCaseObservation> = {},
): RedCaseObservation {
  return {
    acId: 'AC-1',
    mode: 'ui',
    file: UI_TEST,
    caseName: `AC-1 summary bar ${project}`,
    testId: `e2e-${project}`,
    projectName: project,
    ...(viewport !== undefined ? { viewport } : {}),
    state: 'loaded',
    status,
    failures:
      status === 'failed'
        ? [{ message: 'Expected: 3 Received: 0', location: { file: UI_TEST, line: 3, column: 5 }, expected: '3', actual: '0' }]
        : [],
    ...overrides,
  };
}

async function recordDualViewportRed() {
  const f = await createStage1Fixture();
  const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, ctxOf(f));
  await writeRepoFile(f.root, UI_TEST, "import test from 'node:test';\n");
  const recorded = await applyRecordRed(
    prepared.state,
    { cases: [{ acId: 'AC-1', testFile: UI_TEST, caseName: 'AC-1 summary bar', expectedFailure: 'summary count' }] },
    {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 1,
        cases: [uiCase('desktop', '1440x900', 'failed'), uiCase('mobile', '390x844', 'failed')],
      }),
    },
  );
  expect(recorded.phase).toBe('stage2');
  const record = readStage1SliceRecord(recorded.state.receiptRefs);
  expect(record?.bindings).toHaveLength(2);
  return { f, state: recorded.state };
}

describe('T09 Stage 1 orchestration (real git + node:test)', () => {
  it('rejects prepare_tests before a persisted stage0_clear receipt', async () => {
    const f = await createStage1Fixture({ skipStage0Clear: true });
    const run = await load(f);
    await expect(
      applyPrepareTests(run, { acIds: ['AC-2'] }, ctxOf(f)),
    ).rejects.toMatchObject({ reasonCode: 'INVALID_TRANSITION', exitCode: 2 });
  });

  it('captures the production baseline and refuses production edits before red', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    expect(prepared.phase).toBe('stage1');
    expect(prepared.nextAction).toBe('record_red');
    expect(prepared.facts.baselineTreeDigest).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(path.join(f.root, 'src/csv.ts'), 'export function toCsv(): string { return "hacked"; }\n');
    await expect(
      applyRecordRed(
        prepared.state,
        { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'quoting' }] },
        ctxOf(f),
      ),
    ).rejects.toMatchObject({ reasonCode: 'PRECONDITION_FAILED' });
  });

  it('records a real red through the default runner and binds the test file and assertion', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    await writeRepoFile(f.root, CSV_TEST, RED_CSV_TEST);
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'commas must be quoted' }] },
      ctxOf(f),
    );
    expect(recorded.phase).toBe('stage2');
    expect(recorded.nextAction).toBe('implement_slice');
    expect(recorded.facts.status).toBe('real_red');
    const record = recorded.state.receiptRefs
      .map((ref) => ref as Record<string, unknown>)
      .find((ref) => ref.kind === 'stage1_slice');
    const binding = ((record?.bindings as Array<Record<string, unknown>>) ?? [])[0];
    expect(binding).toMatchObject({
      acId: 'AC-2',
      mode: 'logic',
      testFile: CSV_TEST,
      caseName: 'AC-2 escapes commas',
      testContentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      productionTreeDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      commandExitCode: 1,
      green: false,
    });
    expect(binding?.assertion).toMatchObject({ file: CSV_TEST, line: 4 });
  });

  it('logic evidence matches exact AC tokens, never substrings', async () => {
    for (const [name, body, expectedPhase] of [
      ['substring AC-20', "test('AC-20 must not match AC-2', () => assert.equal(toCsv(['a,b']), 'a,b'));", 'repair'],
      ['substring AC-21', "test('AC-21 must not match AC-2', () => assert.equal(toCsv(['a,b']), 'a,b'));", 'repair'],
    ] as const) {
      const f = await createStage1Fixture();
      const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
      await writeRepoFile(
        f.root,
        CSV_TEST,
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/csv.ts';\n" + body + '\n',
      );
      const result = await applyRecordRed(
        prepared.state,
        { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: body.slice(6), expectedFailure: 'summary' }] },
        ctxOf(f),
      );
      expect(result.phase, name).toBe(expectedPhase);
    }
  });

  it('rejects fake red, no assertion, skipped test, and environment errors', async () => {
    for (const [name, body] of [
      ['passed', "test('AC-2 escapes commas', () => assert.equal(toCsv(['a']), 'a'));"],
      ['skipped', "test.skip('AC-2 escapes commas', () => {});"],
      ['env', "test('AC-2 escapes commas', () => { throw new Error('ENOENT: browser launch'); });"],
      ['noassert', "test('AC-2 escapes commas', () => { throw new Error('plain failure'); });"],
    ] as const) {
      const f = await createStage1Fixture();
      const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
      await writeRepoFile(
        f.root,
        CSV_TEST,
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/csv.ts';\n" + body + '\n',
      );
      const result = await applyRecordRed(
        prepared.state,
        { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'summary' }] },
        ctxOf(f),
      );
      expect(result.phase, name).toBe('repair');
      expect(result.nextAction, name).toBe('prepare_tests');
    }
  });

  it('replays modified tests on the original production snapshot and rejects a weakened green test', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    await writeRepoFile(f.root, CSV_TEST, RED_CSV_TEST);
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'quoting' }] },
      ctxOf(f),
    );
    expect(recorded.phase).toBe('stage2');
    await writeRepoFile(f.root, CSV_TEST, WEAKENED_CSV_TEST);
    const result = await applyImplementSlice(recorded.state, {}, ctxOf(f));
    expect(result.phase).toBe('repair');
    expect(result.nextAction).toBe('prepare_tests');
    expect(result.facts).toMatchObject({ status: 'RED_REPLAY_FAILED' });
  });

  it('refuses a slice that is not truly green', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    await writeRepoFile(f.root, CSV_TEST, RED_CSV_TEST);
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'quoting' }] },
      ctxOf(f),
    );
    const result = await applyImplementSlice(recorded.state, {}, ctxOf(f));
    expect(result.phase).toBe('repair');
    expect(result.facts.status).toBe('GREEN_CASE_NOT_PASSED');
  });

  it('accepts a green slice after the production implementation and hands off to the gates', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    await writeRepoFile(f.root, CSV_TEST, RED_CSV_TEST);
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'quoting' }] },
      ctxOf(f),
    );
    await writeFile(path.join(f.root, 'src/csv.ts'), GREEN_CSV_SOURCE);
    const result = await applyImplementSlice(recorded.state, {}, ctxOf(f));
    expect(result.phase).toBe('stage2');
    expect(result.nextAction).toBe('run_gates');
    expect(result.facts.status).toBe('slice_implemented');
    const record = result.state.receiptRefs
      .map((ref) => ref as Record<string, unknown>)
      .find((ref) => ref.kind === 'stage1_slice');
    const binding = ((record?.bindings as Array<Record<string, unknown>>) ?? [])[0];
    expect(binding).toMatchObject({ green: true, greenCommandExitCode: 0 });
  });

  it('UI mode keeps viewport/state/mode in bindings and requires all requested ACs', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, ctxOf(f));
    await writeRepoFile(f.root, 'tests/ui/ac1.spec.mjs', "import test from 'node:test';\n");
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-1', testFile: 'tests/ui/ac1.spec.mjs', caseName: 'AC-1 summary bar', expectedFailure: 'summary count' }] },
      {
        ...ctxOf(f),
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            {
              acId: 'AC-1',
              mode: 'ui',
              file: 'tests/ui/ac1.spec.mjs',
              caseName: 'AC-1 summary bar',
              testId: 'e2e-1',
              projectName: 'desktop',
              viewport: '1440x900',
              state: 'loaded',
              status: 'failed',
              failures: [
                {
                  message: 'Expected: 3 Received: 0',
                  location: { file: 'tests/ui/ac1.spec.mjs', line: 3, column: 5 },
                  expected: '3',
                  actual: '0',
                },
              ],
            },
          ],
        }),
      },
    );
    expect(recorded.phase).toBe('stage2');
    const record = recorded.state.receiptRefs
      .map((ref) => ref as Record<string, unknown>)
      .find((ref) => ref.kind === 'stage1_slice');
    const binding = ((record?.bindings as Array<Record<string, unknown>>) ?? [])[0];
    expect(binding).toMatchObject({
      acId: 'AC-1',
      mode: 'ui',
      viewport: '1440x900',
      state: 'loaded',
      projectName: 'desktop',
      testContentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      productionTreeDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      commandExitCode: 1,
    });
    expect(binding?.assertion).toMatchObject({ file: 'tests/ui/ac1.spec.mjs', line: 3, column: 5 });
  });

  it('rejects a UI criterion without viewport and state binding', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, ctxOf(f));
    await writeRepoFile(f.root, 'tests/ui/ac1.spec.mjs', "import test from 'node:test';\n");
    const result = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-1', testFile: 'tests/ui/ac1.spec.mjs', caseName: 'AC-1 summary bar', expectedFailure: 'summary' }] },
      {
        ...ctxOf(f),
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            {
              acId: 'AC-1',
              mode: 'ui',
              file: 'tests/ui/ac1.spec.mjs',
              caseName: 'AC-1 summary bar',
              status: 'failed',
              failures: [{ message: 'Expected: 3 Received: 0', location: { file: 'tests/ui/ac1.spec.mjs', line: 3 } }],
            },
          ],
        }),
      },
    );
    expect(result.phase).toBe('repair');
    expect(result.facts.status).toBe('missing_viewport_state');
  });

  it('rejects logic coverage already satisfied on red', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    await writeRepoFile(f.root, CSV_TEST, RED_CSV_TEST);
    const result = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'comma quoting' }] },
      {
        ...ctxOf(f),
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            {
              acId: 'AC-2',
              mode: 'logic',
              file: CSV_TEST,
              caseName: 'AC-2 escapes commas',
              status: 'failed',
              sources: ['src/csv.ts'],
              coverage: { linesPct: 100, branchesPct: 100 },
              failures: [{ message: 'Expected 2 Received 1', location: { file: CSV_TEST, line: 4 } }],
            },
          ],
        }),
      },
    );
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'logic_sources_present' });
  });

  it('rejects unbound or extra AC cases', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    await writeRepoFile(f.root, CSV_TEST, RED_CSV_TEST);
    const bad = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'summary' }] },
      {
        ...ctxOf(f),
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            {
              acId: 'AC-1',
              mode: 'logic',
              file: CSV_TEST,
              caseName: 'AC-2 escapes commas',
              status: 'failed',
              failures: [
                {
                  message: 'Expected: 3 Received: 0',
                  location: { file: CSV_TEST, line: 4 },
                  expected: '3',
                  actual: '0',
                },
              ],
            },
          ],
        }),
      },
    );
    expect(bad.phase).toBe('repair');
    expect(bad.facts).toMatchObject({ status: 'MISSING_CASE' });
  });

  it('allows repair to re-enter prepare_tests after a rejected red observation', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    await writeRepoFile(
      f.root,
      CSV_TEST,
      "import test from 'node:test';\nimport { toCsv } from '../src/csv.ts';\ntest.skip('AC-2 escapes commas', () => { toCsv(['a,b']); });\n",
    );
    const repaired = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'quoting' }] },
      ctxOf(f),
    );
    expect(repaired.phase).toBe('repair');
    expect(repaired.nextAction).toBe('prepare_tests');
    const reentered = await applyPrepareTests(repaired.state, { acIds: ['AC-2'] }, ctxOf(f));
    expect(reentered.phase).toBe('stage1');
    expect(reentered.nextAction).toBe('record_red');
    expect(reentered.facts.status).toBe('tests_prepared');
  });

  it('requires every bound viewport to pass for a dual-viewport AC', async () => {
    const { f, state } = await recordDualViewportRed();
    const result = await applyImplementSlice(state, {}, {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 0,
        cases: [uiCase('desktop', '1440x900', 'passed'), uiCase('mobile', '390x844', 'passed')],
      }),
    });
    expect(result.phase).toBe('stage2');
    expect(result.facts).toMatchObject({ status: 'slice_implemented', allGreen: true });
  });

  it('rejects a dual-viewport AC when one bound viewport fails', async () => {
    const { f, state } = await recordDualViewportRed();
    const result = await applyImplementSlice(state, {}, {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 0,
        cases: [uiCase('desktop', '1440x900', 'passed'), uiCase('mobile', '390x844', 'failed')],
      }),
    });
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'GREEN_CASE_NOT_PASSED', acId: 'AC-1' });
  });

  it('rejects a green observation whose passing case is not the bound case or file', async () => {
    const { f, state } = await recordDualViewportRed();
    const result = await applyImplementSlice(state, {}, {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 0,
        cases: [
          uiCase('desktop', '1440x900', 'passed', {
            file: 'tests/ui/other.spec.mjs',
            caseName: 'AC-1 other summary',
            testId: 'e2e-other',
          }),
        ],
      }),
    });
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'GREEN_CASE_MISMATCH', acId: 'AC-1' });
  });

  it('does not let a viewport-less passed case mask a mismatched viewport binding', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, ctxOf(f));
    await writeRepoFile(f.root, UI_TEST, "import test from 'node:test';\n");
    const caseName = 'AC-1 summary bar';
    const redCase = { acId: 'AC-1', mode: 'ui' as const, file: UI_TEST, caseName, testId: 'e2e-shared', state: 'loaded', status: 'failed' as const, failures: [{ message: 'Expected: 3 Received: 0', location: { file: UI_TEST, line: 3 }, expected: '3', actual: '0' }] };
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-1', testFile: UI_TEST, caseName, expectedFailure: 'summary count' }] },
      {
        ...ctxOf(f),
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            { ...redCase, projectName: 'desktop', viewport: '1440x900' },
            { ...redCase, projectName: 'mobile', viewport: '390x844' },
          ],
        }),
      },
    );
    expect(recorded.phase).toBe('stage2');
    const result = await applyImplementSlice(recorded.state, {}, {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 0,
        cases: [
          { ...redCase, status: 'passed', failures: [], projectName: 'desktop' },
          { ...redCase, status: 'passed', failures: [], projectName: 'mobile', viewport: '390x844' },
        ],
      }),
    });
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'GREEN_CASE_MISMATCH', acId: 'AC-1' });
  });

  it('rejects a dual-viewport AC when all passing observations omit viewport', async () => {
    const { f, state } = await recordDualViewportRed();
    const result = await applyImplementSlice(state, {}, {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 0,
        cases: [uiCase('desktop', undefined, 'passed'), uiCase('mobile', undefined, 'passed')],
      }),
    });
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'GREEN_CASE_MISMATCH', acId: 'AC-1' });
  });

  it('rejects a passing observation without a project name for a project-bound binding', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, ctxOf(f));
    await writeRepoFile(f.root, UI_TEST, "import test from 'node:test';\n");
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-1', testFile: UI_TEST, caseName: 'AC-1 summary bar', expectedFailure: 'summary count' }] },
      {
        ...ctxOf(f),
        runTests: async () => ({
          commandExitCode: 1,
          cases: [uiCase('desktop', '1440x900', 'failed')],
        }),
      },
    );
    expect(recorded.phase).toBe('stage2');
    const result = await applyImplementSlice(recorded.state, {}, {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 0,
        cases: [uiCase('desktop', '1440x900', 'passed', { projectName: undefined })],
      }),
    });
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'GREEN_CASE_MISMATCH', acId: 'AC-1' });
  });

  it('reports the bound non-passing case when the command also exits nonzero', async () => {
    const { f, state } = await recordDualViewportRed();
    const result = await applyImplementSlice(state, {}, {
      ...ctxOf(f),
      runTests: async () => ({
        commandExitCode: 1,
        cases: [uiCase('desktop', '1440x900', 'passed'), uiCase('mobile', '390x844', 'failed')],
      }),
    });
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'GREEN_CASE_NOT_PASSED', acId: 'AC-1', exitCode: 1 });
  });

  it('falls back to command failure when a nonzero exit has no failing bound case', async () => {
    const { f, state } = await recordDualViewportRed();
    const result = await applyImplementSlice(state, {}, {
      ...ctxOf(f),
      runTests: async () => ({ commandExitCode: 1, cases: [] }),
    });
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'GREEN_COMMAND_FAILED', exitCode: 1 });
  });

  it('replays red on baseline when a shared test helper changes, not only the bound test', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, ctxOf(f));
    const helper = 'tests/helpers/expected.mjs';
    const quotedHelper = "export function expectedCsv() { return '\"a,b\"'; }\n";
    const weakenedHelper = "export function expectedCsv() { return 'a,b'; }\n";
    const redTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { toCsv } from '../src/csv.ts';",
      "import { expectedCsv } from './helpers/expected.mjs';",
      "test('AC-2 escapes commas', () => { assert.equal(toCsv(['a,b']), expectedCsv()); });",
      '',
    ].join('\n');
    await writeRepoFile(f.root, helper, quotedHelper);
    await writeRepoFile(f.root, CSV_TEST, redTest);
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: CSV_TEST, caseName: 'AC-2 escapes commas', expectedFailure: 'quoting' }] },
      ctxOf(f),
    );
    expect(recorded.phase, JSON.stringify(recorded.facts)).toBe('stage2');
    const record = readStage1SliceRecord(recorded.state.receiptRefs);
    expect(record?.snapshot.testContentHashes).toHaveProperty(helper);
    await writeRepoFile(f.root, helper, weakenedHelper);
    const result = await applyImplementSlice(recorded.state, {}, ctxOf(f));
    expect(result.phase).toBe('repair');
    expect(result.nextAction).toBe('prepare_tests');
    expect(result.facts).toMatchObject({ status: 'RED_REPLAY_FAILED' });
  });
});
