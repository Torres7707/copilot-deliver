import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../../src/core/config.js';
import { parsePlaywrightReportDocument } from '../../src/evidence/playwright-parser.js';
import {
  loadControlledRunnerFixture,
  readUiSuiteCases,
  runUiSuite,
  writeControlledUiReport,
  type Stage1RunnerRequest,
} from '../../src/ui/stage1-runner.js';
import {
  mapBoundUiCases,
  type Stage1AcBindingSummary,
} from '../../src/ui/stage1-binding.js';

const SPEC_PATH = 'docs/specs/order-export.md';

describe('T09 offline UI runner', () => {
  it('refuses title-only binding, cross-spec titles, and AC-1/AC-10 confusion', async () => {
    const specSha = 'a'.repeat(64);
    const commitSha = 'b'.repeat(40);
    const request = (
      tests: unknown[],
      overrides: Partial<Stage1RunnerRequest> = {},
    ): Stage1RunnerRequest => ({
      repoRoot: '/repo',
      runId: 'run-01J-t09',
      round: 1,
      acIds: ['AC-1', 'AC-2'],
      acModes: { 'AC-1': 'ui', 'AC-2': 'logic' },
      specPath: SPEC_PATH,
      specSha,
      commitSha,
      config: createDefaultConfig({}),
      ...overrides,
    });
    const bound = (tests: unknown[]): Stage1AcBindingSummary[] =>
      mapBoundUiCases(
        parsePlaywrightReportDocument(
          {
            schemaVersion: 2,
            runId: 'run-01J-t09',
            round: 1,
            commitSha,
            specPath: SPEC_PATH,
            specSha256: specSha,
            mode: 'ui',
            startedAt: new Date().toISOString(),
            generatedAt: new Date().toISOString(),
            tests,
          },
          SPEC_PATH,
        ),
        request(tests),
        Date.parse(new Date().toISOString()) - 10_000,
      ).bindings;

    expect(
      bound([
        {
          title: 'AC-1 summary shows count',
          fullTitle: 'AC-1 summary shows count',
          status: 'failed',
          durationMs: 5,
          acIds: ['AC-1'],
          images: [],
          axe: [],
        },
      ]),
    ).toEqual([
      { acId: 'AC-1', status: 'unverified', reasonCodes: ['TITLE_ONLY_AC', 'NO_BOUND_TEST'] },
      { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
    ]);

    expect(
      bound([
        {
          title: 'AC-1 summary shows count',
          fullTitle: 'AC-1 summary shows count',
          status: 'passed',
          durationMs: 5,
          acIds: [],
          images: [],
          axe: [],
          testId: 'e2e-1',
          file: 'tests/e2e/ac1.spec.ts',
          location: { line: 3 },
          projectName: 'desktop',
          explicitAcIds: ['AC-10'],
          specPath: SPEC_PATH,
          specSha256: specSha,
          mode: 'ui',
          viewport: '1440x900',
          viewportSource: 'project_config',
          state: 'loaded',
        },
      ]),
    ).toEqual([
      { acId: 'AC-1', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
      { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
    ]);

    expect(
      bound([
        {
          title: 'AC-1 summary shows count',
          fullTitle: 'AC-1 summary shows count',
          status: 'passed',
          durationMs: 5,
          acIds: [],
          images: [],
          axe: [],
          testId: 'e2e-1',
          file: 'tests/e2e/ac1.spec.ts',
          location: { line: 3 },
          projectName: 'desktop',
          explicitAcIds: ['AC-1'],
          specPath: 'docs/specs/other.md',
          specSha256: specSha,
          mode: 'ui',
          viewport: '1440x900',
          viewportSource: 'project_config',
          state: 'loaded',
        },
      ]),
    ).toEqual([
      { acId: 'AC-1', status: 'unverified', reasonCodes: ['SPEC_MISMATCH', 'NO_BOUND_TEST'] },
      { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
    ]);

    expect(
      bound([
        {
          title: 'AC-1 summary shows count',
          fullTitle: 'AC-1 summary shows count',
          status: 'passed',
          durationMs: 5,
          acIds: [],
          images: [],
          axe: [],
          testId: 'e2e-2',
          file: 'tests/e2e/ac1.spec.ts',
          location: { line: 3 },
          projectName: 'desktop',
          explicitAcIds: ['AC-1'],
          specPath: SPEC_PATH,
          specSha256: specSha,
          mode: 'ui',
          viewport: '1440x900',
          viewportSource: 'project_config',
          state: 'loaded',
          failures: [{ message: 'AssertionError' }],
        },
        {
          title: 'AC-1 summary shows count',
          fullTitle: 'AC-1 summary shows count',
          status: 'passed',
          durationMs: 5,
          acIds: [],
          images: [],
          axe: [],
          testId: 'e2e-2',
          file: 'tests/e2e/ac1.spec.ts',
          location: { line: 3 },
          projectName: 'desktop',
          explicitAcIds: ['AC-1'],
          specPath: SPEC_PATH,
          specSha256: specSha,
          mode: 'ui',
          viewport: '1440x900',
          viewportSource: 'project_config',
          state: 'loaded',
          failures: [{ message: 'Different failure' }],
        },
      ]),
    ).toEqual([
      { acId: 'AC-1', status: 'unverified', reasonCodes: ['DUPLICATE_CASE'] },
      { acId: 'AC-2', status: 'unverified', reasonCodes: ['NO_BOUND_TEST'] },
    ]);
  });

  it('runs a controlled offline UI fixture without a browser or a network install', async () => {
    const fixture = loadControlledRunnerFixture();
    const request: Stage1RunnerRequest = {
      repoRoot: fixture.root,
      runId: 'run-01J-t09',
      round: 1,
      acIds: ['AC-1'],
      acModes: { 'AC-1': 'ui' },
      specPath: 'docs/specs/order-export.md',
      specSha: fixture.specSha,
      commitSha: 'b'.repeat(40),
      config: fixture.config,
      frozenConfig: fixture.config,
      reportPath: fixture.reportPath,
      commandRunner: {
        async run() {
          return { command: '', args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 0 };
        },
        async runShell() {
          writeControlledUiReport(fixture.reportPath, []);
          return { command: '', args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 0 };
        },
      },
    };
    const result = await runUiSuite(request);
    expect(result.reportPath).toBe(fixture.reportPath);
    expect(result.cases).toEqual([]);
    expect(result.commands).toEqual(['node -e "process.exit(0)"']);
  });

  it('rejects a report finished even one second before the suite started', async () => {
    const fixture = loadControlledRunnerFixture();
    const startedAtMs = Date.now();
    const report = {
      schemaVersion: 2,
      runId: 'run-01J-t09',
      round: 1,
      commitSha: 'b'.repeat(40),
      specPath: SPEC_PATH,
      specSha256: fixture.specSha,
      startedAt: new Date(startedAtMs + 1000).toISOString(),
      generatedAt: new Date(startedAtMs + 1000).toISOString(),
      finishedAt: new Date(startedAtMs - 1000).toISOString(),
      tests: [],
    };
    const request: Stage1RunnerRequest = {
      repoRoot: fixture.root,
      runId: 'run-01J-t09',
      round: 1,
      acIds: ['AC-1'],
      acModes: { 'AC-1': 'ui' },
      specPath: SPEC_PATH,
      specSha: fixture.specSha,
      commitSha: 'b'.repeat(40),
      config: fixture.config,
      frozenConfig: fixture.config,
      reportPath: fixture.reportPath,
    };
    await writeFile(fixture.reportPath, JSON.stringify(report), 'utf8');
    await expect(readUiSuiteCases(request, fixture.reportPath, startedAtMs)).rejects.toMatchObject({
      reasonCode: 'PRECONDITION_FAILED',
      details: { status: 'REPORT_STALE' },
    });
    const atStart = { ...report, finishedAt: new Date(startedAtMs).toISOString() };
    await writeFile(fixture.reportPath, JSON.stringify(atStart), 'utf8');
    await expect(readUiSuiteCases(request, fixture.reportPath, startedAtMs)).resolves.toEqual([]);
  });

  it('validates AC-1 binding from a controlled offline v2 report', async () => {
    const specSha = 'a'.repeat(64);
    const commitSha = 'b'.repeat(40);
    const request: Stage1RunnerRequest = {
      repoRoot: '/repo',
      runId: 'run-01J-t09',
      round: 1,
      acIds: ['AC-1'],
      acModes: { 'AC-1': 'ui' },
      specPath: 'docs/specs/order-export.md',
      specSha,
      commitSha,
      baseSha: commitSha,
      config: createDefaultConfig({}),
    };
    const testPayload = {
      title: 'AC-1 binding offline test',
      fullTitle: 'AC-1 binding offline test',
      acIds: [],
      status: 'passed',
      durationMs: 150,
      state: 'loaded',
      route: '/',
      viewport: '1440x900',
      explicitAcIds: ['AC-1'],
      specPath: 'docs/specs/order-export.md',
      specSha256: specSha,
      mode: 'ui',
      testId: 'ac1-offline-test',
      file: 'tests/e2e/ac1.spec.ts',
      location: { line: 1 },
      projectName: 'desktop',
      viewportSource: 'project_config',
    };
    const report = parsePlaywrightReportDocument(
      {
        schemaVersion: 2,
        runId: 'run-01J-t09',
        round: 1,
        commitSha,
        baseSha: commitSha,
        specPath: 'docs/specs/order-export.md',
        specSha256: specSha,
        mode: 'ui',
        startedAt: new Date().toISOString(),
        generatedAt: new Date().toISOString(),
        tests: [testPayload],
      },
      'docs/specs/order-export.md',
    );
    const result = mapBoundUiCases(report, request, Date.parse(new Date().toISOString()) - 10_000);
    expect(result.bindings).toContainEqual(
      expect.objectContaining({ acId: 'AC-1', status: 'bound' }),
    );
    expect(result.cases).toHaveLength(1);
    const [case0] = result.cases;
    if (!case0) throw new Error('missing bound case');
    expect(case0.acId).toBe('AC-1');
    expect(case0.mode).toBe('ui');
    expect(case0.testId).toBe('ac1-offline-test');
    expect(case0.status).toBe('passed');
  });
});
