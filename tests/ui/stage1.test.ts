import { writeFile } from 'node:fs/promises';
import { git as runGit } from './stage1-helpers.js';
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
  writeRepoFile,
} from './stage1-helpers.js';
import { loadUiRunState } from '../../src/ui/store.js';
import type { Stage1Fixture } from './stage1-helpers.js';

afterEach(cleanupStage1Dirs);

async function load(f: Stage1Fixture) {
  const state = await loadUiRunState({ repoRoot: f.root, stateDir: f.stateDir, scope: f.scope, runId: f.runId });
  if (!state) throw new Error('missing run');
  return state;
}

describe('T09 Stage 1 orchestration (real git + node:test)', () => {
  it('rejects prepare_tests before a persisted stage0_clear receipt', async () => {
    const f = await createStage1Fixture({ skipStage0Clear: true });
    const run = await load(f);
    await expect(
      applyPrepareTests(run, { acIds: ['AC-1'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha }),
    ).rejects.toMatchObject({ reasonCode: 'INVALID_TRANSITION', exitCode: 2 });
  });

  it('prepare_tests captures clean snapshot and records real red with binding; implementation moves to run_gates', async () => {
    const f = await createStage1Fixture();
    const stage0 = await load(f);
    const prepared = await applyPrepareTests(stage0, { acIds: ['AC-1', 'AC-2'] }, {
      repoRoot: f.root,
      config: f.config,
      baseSha: f.baseSha,
    });
    expect(prepared.phase).toBe('stage1');
    expect(prepared.nextAction).toBe('record_red');
    expect(prepared.facts.acIds).toEqual(['AC-1', 'AC-2']);
    expect(prepared.facts).toMatchObject({
      modes: { 'AC-1': 'ui', 'AC-2': 'logic' },
      sources: { 'AC-1': [], 'AC-2': ['src/csv.ts'] },
    });

    await writeRepoFile(f.root, 'tests/e2e/order-export.spec.ts', `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { toCsv } from '../../src/csv.ts';
      test('AC-1 summary bar', () => assert.equal(0, 3));
      test('AC-2 export rows', () => assert.deepEqual(['a'], []));
    `);
    const recorded = await applyRecordRed(prepared.state, {
      cases: [
        { acId: 'AC-1', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'AC-1 summary bar', expectedFailure: 'summary must show count' },
        { acId: 'AC-2', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'AC-2 export rows', expectedFailure: 'csv rows' },
      ],
    }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    expect(recorded.phase).toBe('stage2');
    expect(recorded.nextAction).toBe('implement_slice');
    expect(recorded.facts.status).toBe('real_red');

    await writeFile(path.join(f.root, 'src/csv.ts'), 'export function toCsv(rows: string[]): string {\n  return rows.map((row) => (row.includes(",") ? `"${row}"` : row)).join(",");\n}\n');
    const implemented = await applyImplementSlice(recorded.state, {}, {
      repoRoot: f.root, config: f.config, baseSha: f.baseSha,
    });
    expect(implemented.phase).toBe('stage2');
    expect(implemented.nextAction).toBe('run_gates');
  });

  it('rejects production edits before red', async () => {
    const f = await createStage1Fixture();
    const stage0 = await load(f);
    const prepared = await applyPrepareTests(stage0, { acIds: ['AC-1'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    await writeFile(path.join(f.root, 'src/csv.ts'), 'export function toCsv(): string { return "hacked"; }\n');
    await expect(applyRecordRed(prepared.state, {
      cases: [{ acId: 'AC-1', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'x', expectedFailure: 'y' }],
    }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha })).rejects.toMatchObject({ reasonCode: 'PRECONDITION_FAILED' });
  });

  it('rejects fake red, no assertion, skipped test, and environment errors', async () => {
    for (const [name, body] of [
      ['passed', "test('AC-1 summary bar', () => assert.equal(1, 1));"],
      ['skipped', "test.skip('AC-1 summary bar', () => {});"],
      ['env', "test('AC-1 summary bar', () => { throw new Error('ENOENT: browser launch'); });"],
      ['noassert', "test('AC-1 summary bar', () => { const x = 1; if (x) return; });"],
    ] as const) {
      const f = await createStage1Fixture();
      const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
      await writeRepoFile(f.root, 'tests/e2e/order-export.spec.ts', `import test from 'node:test';\nimport assert from 'node:assert/strict';\n${body}\n`);
      const result = await applyRecordRed(prepared.state, {
        cases: [{ acId: 'AC-1', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'AC-1 summary bar', expectedFailure: 'summary' }],
      }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
      expect(result.phase, name).toBe('repair');
      expect(result.nextAction).toBe('prepare_tests');
    }
  });


  it('replays modified tests on original production snapshot and rejects weakened green test', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    await writeRepoFile(f.root, 'tests/e2e/order-export.spec.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-1 summary bar', () => assert.equal(0, 3));\n");
    const recorded = await applyRecordRed(prepared.state, { cases: [{ acId: 'AC-1', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'AC-1 summary bar', expectedFailure: 'summary' }] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    expect(recorded.phase).toBe('stage2');
    await writeRepoFile(f.root, 'tests/e2e/order-export.spec.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-1 summary bar', () => assert.equal(3, 3));\n");
    const result = await applyImplementSlice(recorded.state, {}, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    expect(result.phase).toBe('repair');
    expect(result.nextAction).toBe('prepare_tests');
  });

  it('UI mode keeps viewport/state/mode in bindings and requires all requested ACs', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    await writeRepoFile(f.root, 'tests/e2e/order-export.spec.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-1 summary bar', () => assert.equal(0, 3));\n");
    const recorded = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-1', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'AC-1 summary bar', expectedFailure: 'summary count' }] },
      {
        repoRoot: f.root,
        config: f.config,
        baseSha: f.baseSha,
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            {
              acId: 'AC-1',
              mode: 'ui',
              file: 'tests/e2e/order-export.spec.ts',
              caseName: 'AC-1 summary bar',
              testId: 'e2e-1',
              projectName: 'desktop',
              viewport: '1440x900',
              state: 'loaded',
              status: 'failed',
              failures: [
                {
                  message: 'Expected: 3 Received: 0',
                  location: { file: 'tests/e2e/order-export.spec.ts', line: 3, column: 5 },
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
    const record = recorded.state.receiptRefs.map((ref) => ref as Record<string, unknown>).find((ref) => ref.kind === 'stage1_slice');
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
    expect(binding?.assertion).toMatchObject({ file: 'tests/e2e/order-export.spec.ts', line: 3, column: 5 });
  });

  it('rejects logic coverage already satisfied on red', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-2'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    await writeRepoFile(f.root, 'tests/csv.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-2 escapes commas', () => assert.equal(1, 2));\n");
    const result = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-2', testFile: 'tests/csv.test.mjs', caseName: 'AC-2 escapes commas', expectedFailure: 'comma quoting' }] },
      {
        repoRoot: f.root,
        config: f.config,
        baseSha: f.baseSha,
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            {
              acId: 'AC-2',
              mode: 'logic',
              file: 'tests/csv.test.mjs',
              caseName: 'AC-2 escapes commas',
              status: 'failed',
              sources: ['src/csv.ts'],
              coverage: { linesPct: 100, branchesPct: 100 },
              failures: [{ message: 'Expected 2 Received 1', location: { file: 'tests/csv.test.mjs', line: 3 } }],
            },
          ],
        }),
      },
    );
    expect(result.phase).toBe('repair');
    expect(result.facts).toMatchObject({ status: 'logic_sources_present' });
  });

  it('rejects unbound or extra AC cases and accepts gate handoff from implement_slice', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    await writeRepoFile(f.root, 'tests/e2e/order-export.spec.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-1 summary bar', () => assert.equal(0, 3));\n");
    const bad = await applyRecordRed(
      prepared.state,
      { cases: [{ acId: 'AC-1', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'AC-1 summary bar', expectedFailure: 'summary' }] },
      {
        repoRoot: f.root,
        config: f.config,
        baseSha: f.baseSha,
        runTests: async () => ({
          commandExitCode: 1,
          cases: [
            {
              acId: 'AC-2',
              mode: 'logic',
              file: 'tests/e2e/order-export.spec.ts',
              caseName: 'AC-1 summary bar',
              status: 'failed',
              failures: [{ message: '0 !== 3', location: { file: 'tests/e2e/order-export.spec.ts', line: 3 } }],
            },
          ],
        }),
      },
    );
    expect(bad.phase).toBe('repair');
    expect(bad.facts).toMatchObject({ status: 'MISSING_CASE' });
  });

  it('production edits during implement_slice do not fake red; real suite red allows slice green', async () => {
    const f = await createStage1Fixture();
    const prepared = await applyPrepareTests(await load(f), { acIds: ['AC-1'] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    await writeRepoFile(f.root, 'tests/e2e/order-export.spec.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-1 summary bar', () => assert.equal(0, 3));\n");
    const recorded = await applyRecordRed(prepared.state, { cases: [{ acId: 'AC-1', testFile: 'tests/e2e/order-export.spec.ts', caseName: 'AC-1 summary bar', expectedFailure: 'summary' }] }, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    const headBefore = (await runGit(f.root, ['rev-parse', 'HEAD'])).trim();
    await writeFile(path.join(f.root, 'src/csv.ts'), 'export function toCsv(rows: string[]): string { return rows.join(","); }\n');
    const result = await applyImplementSlice(recorded.state, {}, { repoRoot: f.root, config: f.config, baseSha: f.baseSha });
    expect(result.phase).toBe('stage2');
    expect(result.nextAction).toBe('run_gates');
    expect(result.facts.changedFiles).toContain('src/csv.ts');
    expect((await runGit(f.root, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
  });
});
