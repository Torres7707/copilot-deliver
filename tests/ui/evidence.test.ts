import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CopilotDeliverPlaywrightReporter,
  serializeUiExecutionContext,
  type UiExecutionContext,
} from '../../src/evidence/playwright-reporter.js';
import { isolateEvidenceArtifacts } from '../../src/ui/evidence-archive.js';
import {
  archiveStrictEvidenceRound,
  verifyStrictEvidenceRound,
  type StrictEvidenceExpectation,
} from '../../src/ui/evidence.js';
import {
  cleanupTempDirs,
  copyFixturePng,
  createTempDir,
  realGit,
  realRunner,
} from '../evidence/evidence-test-helpers.js';

afterEach(cleanupTempDirs);

const SPEC_PATH = 'docs/specs/order-export.md';
const RUN_ID = 'run-orders-1';
const ROUND = 2;
const FIXTURE_LEGACY_REPORT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/ui-orders/reports/legacy-orders-console.json',
);

interface ProjectFixture {
  dir: string;
  specSha256: string;
  commitSha: string;
  treeSha: string;
  configSha256: string;
  expectation: StrictEvidenceExpectation;
  shotDesktop: string;
  shotMobile: string;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function createProject(): Promise<ProjectFixture> {
  const dir = await createTempDir('copilot-deliver-t08-');
  await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.name', 'T08 Test'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.email', 't08@example.com'], { cwd: dir });
  await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

  const spec = [
    '# Order Export',
    '',
    '## Contract',
    '',
    'Deterministic visible-row export.',
    '',
    '## Acceptance Criteria',
    '',
    '- **AC-1** [logic] [sources: src/export.ts]: Summary bar shows visible row count and total amount.',
    '- **AC-2**: Export control downloads rows.csv in visible row order.',
    '',
    '## Out of Scope',
    '',
    '- Server-side export scheduling.',
    '',
  ].join('\n');
  await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
  await writeFile(path.join(dir, SPEC_PATH), spec, 'utf8');
  await writeFile(
    path.join(dir, '.copilot-deliver.json'),
    JSON.stringify({
      version: 1,
      evidence: {
        viewports: ['1440x900', '390x844'],
        requireAxe: true,
        unit: {
          runner: 'vitest',
          reportFormat: 'jest-json',
          coverageFormat: 'istanbul-json-summary',
          reportPath: 'reports/unit-results.json',
          coverageReportPath: 'reports/coverage-summary.json',
          coverageThresholds: { lines: 80, branches: 75 },
        },
      },
    }),
    'utf8',
  );
  await mkdir(path.join(dir, 'reports'), { recursive: true });
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'export.ts'), 'export const ok = true;\n', 'utf8');
  await writeFile(
    path.join(dir, 'reports', 'unit-results.json'),
    JSON.stringify({
      testResults: [
        {
          name: 'tests/export.test.ts',
          assertionResults: [{ fullName: 'summary renders count AC-1', status: 'passed' }],
        },
      ],
    }),
    'utf8',
  );
  await writeFile(
    path.join(dir, 'reports', 'coverage-summary.json'),
    JSON.stringify({
      total: {
        lines: { total: 10, covered: 10, pct: 100 },
        branches: { total: 4, covered: 4, pct: 100 },
      },
      'src/export.ts': {
        lines: { total: 10, covered: 10, pct: 100 },
        branches: { total: 4, covered: 4, pct: 100 },
      },
    }),
    'utf8',
  );

  const commitSha = await realGit.addAllAndCommit(dir, 'strict evidence baseline');
  const treeResult = await realRunner.run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir });
  const specBytes = await readFile(path.join(dir, SPEC_PATH));
  const configBytes = await readFile(path.join(dir, '.copilot-deliver.json'));
  const specSha256 = sha256(specBytes);
  const configSha256 = sha256(configBytes);
  const expectation: StrictEvidenceExpectation = {
    cwd: dir,
    specPath: SPEC_PATH,
    specSha256,
    runId: RUN_ID,
    round: ROUND,
    commitSha,
    treeSha: treeResult.stdout.trim(),
    configSha256,
    roundStartedAt: '2027-01-01T10:00:00.000Z',
    unitReportPath: 'reports/unit-results.json',
    coverageReportPath: 'reports/coverage-summary.json',
  };
  const shotDesktop = path.join(dir, 'shots', 'ac2-desktop.png');
  const shotMobile = path.join(dir, 'shots', 'ac2-mobile.png');
  await copyFixturePng(shotDesktop);
  await copyFixturePng(shotMobile);
  return {
    dir,
    specSha256,
    commitSha,
    treeSha: expectation.treeSha as string,
    configSha256,
    expectation,
    shotDesktop,
    shotMobile,
  };
}

interface ReportOptions {
  reportPath: string;
  expectation: StrictEvidenceExpectation;
  desktopShot?: string | null;
  mobileShot?: string | null;
  includeAxe?: boolean;
  includeState?: boolean;
  titleOnlyAc2?: boolean;
  includeLogicImpersonation?: boolean;
  metadataOverrides?: Record<string, unknown>;
}

async function writeV2Report(options: ReportOptions): Promise<void> {
  const { configSha256, specSha256, commitSha, treeSha } = options.expectation;
  const cwd = options.expectation.cwd as string;
  const context: UiExecutionContext = {
    runId: options.expectation.runId,
    round: options.expectation.round,
    commitSha,
    specPath: SPEC_PATH,
    specSha256,
    ...(treeSha ? { treeSha } : {}),
    configSha256,
    mode: 'ui',
  };
  const previousEnv = process.env[ 'COPILOT_DELIVER_UI_EXECUTION_JSON' ];
  process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = serializeUiExecutionContext(context);
  try {
    const reporter = new CopilotDeliverPlaywrightReporter({
      outputFile: options.reportPath,
      rootDir: cwd,
      ...(options.metadataOverrides ?? {}),
    });
    reporter.onBegin({
      rootDir: cwd,
      projects: [
        { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
        { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },
      ],
    });
    await mkdir(path.join(cwd, 'axe'), { recursive: true });
    await writeFile(path.join(cwd, 'axe', 'case-ac2-desktop.json'), '{"violations":[]}', 'utf8');
    await writeFile(path.join(cwd, 'axe', 'case-ac2-mobile.json'), '{"violations":[]}', 'utf8');
    const specs: Array<{
      projectName: string;
      viewport: string;
      shot?: string | null;
      title: string;
      ac: string;
      caseId: string;
      line: number;
    }> = [
      {
        projectName: 'desktop',
        viewport: '1440x900',
        shot: options.desktopShot,
        title: options.titleOnlyAc2 ? 'AC-2 summary bar desktop' : 'AC-2 summary bar desktop',
        ac: 'AC-2',
        caseId: 'case-ac2-desktop',
        line: 12,
      },
      {
        projectName: 'mobile',
        viewport: '390x844',
        shot: options.mobileShot,
        title: 'AC-2 summary bar mobile',
        ac: 'AC-2',
        caseId: 'case-ac2-mobile',
        line: 24,
      },
    ];
    for (const spec of specs) {
      const annotations = [
        { type: 'ac', description: spec.ac },
        { type: 'spec', description: SPEC_PATH },
        { type: 'spec-sha256', description: specSha256 },
        ...(options.includeState === false ? [] : [{ type: 'state', description: 'loaded' }]),
      ];
      const attachments = [
        ...(spec.shot
          ? [
              {
                name: `${spec.projectName}-shot`,
                contentType: 'image/png',
                path: path.relative(cwd, spec.shot),
              },
            ]
          : []),
        ...(options.includeAxe === false
          ? []
          : [
              (() => {
                const axePath = path.join(cwd, 'axe', `${spec.caseId}.json`);
                return {
                  name: `${spec.projectName}-axe`,
                  contentType: 'application/json',
                  path: path.relative(cwd, axePath),
                  body: Buffer.from(JSON.stringify({ violations: [] }), 'utf8'),
                };
              })(),
            ]),
      ];
      reporter.onTestEnd(
        {
          id: spec.caseId,
          title: spec.title,
          titlePath: () => ['Order Export', spec.title],
          location: { file: path.join(cwd, 'tests', 'e2e', 'order-export.spec.ts'), line: spec.line, column: 3 },
          parent: { project: () => ({ name: spec.projectName }) },
          annotations,
        },
        { status: 'passed', duration: 20, startedAt: '2027-01-01T10:01:00.000Z', attachments },
      );
    }
    if (options.includeLogicImpersonation) {
      reporter.onTestEnd(
        {
          id: 'case-logic-impersonation',
          title: 'AC-1 ui test pretending to cover logic',
          titlePath: () => ['Order Export', 'AC-1 ui test pretending to cover logic'],
          location: { file: path.join(cwd, 'tests', 'e2e', 'order-export.spec.ts'), line: 40, column: 3 },
          parent: { project: () => ({ name: 'desktop' }) },
          annotations: [
            { type: 'ac', description: 'AC-1' },
            { type: 'spec', description: SPEC_PATH },
            { type: 'spec-sha256', description: specSha256 },
            { type: 'state', description: 'loaded' },
          ],
        },
        {
          status: 'passed',
          duration: 10,
          attachments: [
            { name: 'axe', contentType: 'application/json', body: Buffer.from('{"violations":[]}', 'utf8') },
          ],
        },
      );
    }
    await reporter.onEnd({ status: 'passed' });
  } finally {
    if (previousEnv === undefined) delete process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
    else process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = previousEnv;
  }
}

async function isolateAndWrite(
  fixture: ProjectFixture,
  options: {
    reportOverrides?: (report: Record<string, unknown>) => void;
    reportOptions?: Partial<Omit<ReportOptions, 'reportPath' | 'expectation'>>;
    preIsolation?: (paths: Awaited<ReturnType<typeof isolateEvidenceArtifacts>>) => Promise<void>;
  } = {},
): Promise<{ reportPath: string; isolation: Awaited<ReturnType<typeof isolateEvidenceArtifacts>> }> {
  const isolation = await isolateEvidenceArtifacts({
    cwd: fixture.dir,
    runId: RUN_ID,
    round: ROUND,
  });
  if (options.preIsolation) await options.preIsolation(isolation);
  await writeV2Report({
    reportPath: isolation.paths.rawReportPath,
    expectation: fixture.expectation,
    desktopShot: fixture.shotDesktop,
    mobileShot: fixture.shotMobile,
    includeAxe: true,
    includeState: true,
    ...(options.reportOptions ?? {}),
  });
  if (options.reportOverrides) {
    const raw = JSON.parse(await readFile(isolation.paths.rawReportPath, 'utf8')) as Record<string, unknown>;
    options.reportOverrides(raw);
    await writeFile(isolation.paths.rawReportPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  }
  return { reportPath: isolation.paths.rawReportPath, isolation };
}

describe('T08 strict UI evidence and pre-execution isolation', () => {
  it('archives old fixed-path artifacts before execution and verifies a fresh v2 round against H', async () => {
    const fixture = await createProject();
    const oldReportPath = path.join(fixture.dir, '.copilot-deliver', 'evidence', 'playwright-raw.json');
    await mkdir(path.dirname(oldReportPath), { recursive: true });
    await writeFile(oldReportPath, JSON.stringify({ version: 1, generatedAt: '2026-01-01T00:00:00Z', tests: [] }), 'utf8');
    const oldResults = path.join(fixture.dir, 'test-results', 'old.png');
    await mkdir(path.dirname(oldResults), { recursive: true });
    await copyFixturePng(oldResults);

    const { reportPath, isolation } = await isolateAndWrite(fixture);
    expect(isolation.archived.some((item) => item.from.endsWith('playwright-raw.json'))).toBe(true);
    expect(isolation.archived.some((item) => item.from.endsWith('test-results'))).toBe(true);
    expect(isolation.paths.rawReportPath).not.toBe(oldReportPath);
    await expect(readFile(oldReportPath, 'utf8')).rejects.toThrow();

    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      reportPath,
      roundDir: isolation.paths.roundDir,
    });
    expect(built.ok).toBe(true);
    expect(built.degraded).toBe(false);
    expect(built.manifest.summary).toEqual({ total: 2, verified: 2, failed: 0, unverified: 0 });
    expect(built.manifest.rawReport.sha256).toBe(sha256(await readFile(reportPath)));
    expect(JSON.parse(await readFile(reportPath, 'utf8')).rawReportSha256).toBeUndefined();
    expect(built.manifest.entries[0]).toMatchObject({
      id: 'AC-1',
      evidenceMode: 'logic',
      status: 'verified',
      coverage: { sourceFiles: ['src/export.ts'], linesPct: 100 },
    });
    expect(built.manifest.entries[1]).toMatchObject({
      id: 'AC-2',
      evidenceMode: 'ui',
      status: 'verified',
      axeViolations: 0,
      axeVerified: true,
      viewports: ['1440x900', '390x844'],
    });
    expect(built.manifest.entries[1]?.screenshots).toHaveLength(2);
    for (const shot of built.manifest.entries[1]?.screenshots ?? []) {
      const archived = path.join(isolation.paths.roundDir, shot.path);
      expect(sha256(await readFile(archived))).toBe(shot.sha256);
      expect(shot.viewport).toMatch(/^\d+x\d+$/);
      expect(shot.state).toBe('loaded');
    }

    const checked = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: built.manifestPath,
      expectedCommitSha: fixture.commitSha,
      expectedRunId: RUN_ID,
      expectedRound: ROUND,
    });
    expect(checked.ok).toBe(true);
    expect(checked.degraded).toBe(false);
    expect(checked.commitMatches).toBe(true);
    expect(checked.specMatches).toBe(true);
    expect(checked.rawReportMatches).toBe(true);
  });

  it('rejects a missing screenshot or a missing required axe attachment', async () => {
    const noShot = await createProject();
    const shotless = await isolateAndWrite(noShot, { reportOptions: { desktopShot: null } });
    const builtShotless = await archiveStrictEvidenceRound({
      ...noShot.expectation,
      reportPath: shotless.reportPath,
      roundDir: shotless.isolation.paths.roundDir,
    });
    expect(builtShotless.ok).toBe(false);
    expect(builtShotless.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['MISSING_SCREENSHOT']),
    );

    const noAxe = await createProject();
    const axeless = await isolateAndWrite(noAxe, { reportOptions: { includeAxe: false } });
    const builtAxeless = await archiveStrictEvidenceRound({
      ...noAxe.expectation,
      reportPath: axeless.reportPath,
      roundDir: axeless.isolation.paths.roundDir,
    });
    expect(builtAxeless.ok).toBe(false);
    expect(builtAxeless.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['MISSING_REQUIRED_AXE']),
    );
  });

  it('rejects a single viewport and a missing state annotation', async () => {
    const single = await createProject();
    const singleRound = await isolateAndWrite(single, { reportOptions: { mobileShot: null } });
    const builtSingle = await archiveStrictEvidenceRound({
      ...single.expectation,
      reportPath: singleRound.reportPath,
      roundDir: singleRound.isolation.paths.roundDir,
    });
    expect(builtSingle.ok).toBe(false);
    expect(builtSingle.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['MISSING_VIEWPORT_COVERAGE']),
    );

    const noState = await createProject();
    const stateless = await isolateAndWrite(noState, { reportOptions: { includeState: false } });
    const builtStateless = await archiveStrictEvidenceRound({
      ...noState.expectation,
      reportPath: stateless.reportPath,
      roundDir: stateless.isolation.paths.roundDir,
    });
    expect(builtStateless.ok).toBe(false);
    expect(builtStateless.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['MISSING_STATE']),
    );
  });

  it('rejects an old legacy report relabeled as v2 and an empty report', async () => {
    const fixture = await createProject();
    const legacy = JSON.parse(await readFile(FIXTURE_LEGACY_REPORT, 'utf8')) as Record<string, unknown>;
    const relabeled = await isolateAndWrite(fixture, {
      reportOverrides: (raw) => {
        Object.assign(raw, {
          schemaVersion: 2,
          runId: RUN_ID,
          round: ROUND,
          commitSha: fixture.commitSha,
          specPath: SPEC_PATH,
          specSha256: fixture.specSha256,
        });
        raw.tests = legacy.tests;
      },
    });
    const builtRelabeled = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      reportPath: relabeled.reportPath,
      roundDir: relabeled.isolation.paths.roundDir,
    });
    expect(builtRelabeled.ok).toBe(false);
    expect(builtRelabeled.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['TITLE_ONLY_AC', 'NO_BOUND_TEST']),
    );

    const empty = await createProject();
    const emptyRound = await isolateAndWrite(empty, {
      reportOverrides: (raw) => {
        raw.tests = [];
      },
    });
    const builtEmpty = await archiveStrictEvidenceRound({
      ...empty.expectation,
      reportPath: emptyRound.reportPath,
      roundDir: emptyRound.isolation.paths.roundDir,
    });
    expect(builtEmpty.ok).toBe(false);
    expect(builtEmpty.manifest.summary).toEqual({ total: 2, verified: 1, failed: 0, unverified: 1 });
    expect(builtEmpty.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['NO_BOUND_TEST']),
    );
  });

  it('rejects duplicate AC ids from an old spec and mixed UI/logic mode impersonation', async () => {
    const fixture = await createProject();
    const duplicate = await isolateAndWrite(fixture, {
      reportOverrides: (raw) => {
        raw.tests = (raw.tests as Array<Record<string, unknown>>).map((test) => ({
          ...test,
          explicitAcIds: ['AC-1'],
          acIds: ['AC-1'],
          annotations: [{ type: 'ac', description: 'AC-1' }, { type: 'spec', description: 'docs/specs/orders-console.md' }],
          specPath: 'docs/specs/orders-console.md',
        }));
      },
    });
    const builtDuplicate = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      reportPath: duplicate.reportPath,
      roundDir: duplicate.isolation.paths.roundDir,
    });
    expect(builtDuplicate.ok).toBe(false);
    expect(builtDuplicate.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['NO_BOUND_TEST']),
    );

    const mixed = await createProject();
    const mixedRound = await isolateAndWrite(mixed, { reportOptions: { includeLogicImpersonation: true } });
    const builtMixed = await archiveStrictEvidenceRound({
      ...mixed.expectation,
      reportPath: mixedRound.reportPath,
      roundDir: mixedRound.isolation.paths.roundDir,
    });
    expect(builtMixed.ok).toBe(false);
  });

  it('rejects logic ACs without coverage and detects tampered spec, report, attachment or raw digest', async () => {
    const fixture = await createProject();
    const noCoverage = await isolateAndWrite(fixture);
    await rm(path.join(fixture.dir, 'reports', 'coverage-summary.json'));
    const builtNoCoverage = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      reportPath: noCoverage.reportPath,
      roundDir: noCoverage.isolation.paths.roundDir,
    });
    expect(builtNoCoverage.ok).toBe(false);
    expect(builtNoCoverage.manifest.entries.find((e) => e.id === 'AC-1')?.reasonCodes).toEqual(
      expect.arrayContaining(['MISSING_COVERAGE']),
    );

    const clean = await createProject();
    const cleanRound = await isolateAndWrite(clean);
    const built = await archiveStrictEvidenceRound({
      ...clean.expectation,
      reportPath: cleanRound.reportPath,
      roundDir: cleanRound.isolation.paths.roundDir,
    });
    expect(built.ok).toBe(true);
    const manifestPath = built.manifestPath;
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;

    const forgedSpec = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
    forgedSpec.specSha256 = 'f'.repeat(64);
    await writeFile(manifestPath, JSON.stringify(forgedSpec, null, 2), 'utf8');
    expect((await verifyStrictEvidenceRound({ cwd: clean.dir, manifestPath })).ok).toBe(false);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const forgedReport = JSON.parse(JSON.stringify(manifest)) as {
      rawReport: { sha256: string };
    };
    forgedReport.rawReport.sha256 = '0'.repeat(64);
    await writeFile(manifestPath, JSON.stringify(forgedReport, null, 2), 'utf8');
    expect(
      (await verifyStrictEvidenceRound({ cwd: clean.dir, manifestPath, expectedCommitSha: clean.commitSha })).rawReportMatches,
    ).toBe(false);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const shot = (manifest.entries as Array<Record<string, unknown>>).find((e) => e.id === 'AC-2')
      ?.screenshots as Array<{ path: string; sha256: string }>;
    const firstShot = shot[0] as { path: string; sha256: string };
    const archivedShot = path.join(cleanRound.isolation.paths.roundDir, firstShot.path);
    await writeFile(archivedShot, Buffer.from('tampered-screenshot-bytes'));
    expect((await verifyStrictEvidenceRound({ cwd: clean.dir, manifestPath })).ok).toBe(false);
  });

  it('degrades old standalone v1 manifests and refuses stale H or foreign report identity', async () => {
    const fixture = await createProject();
    const legacyManifestPath = path.join(fixture.dir, '.copilot-deliver', 'evidence', 'evidence.json');
    await mkdir(path.dirname(legacyManifestPath), { recursive: true });
    await writeFile(
      legacyManifestPath,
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
      'utf8',
    );
    const degraded = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: legacyManifestPath,
    });
    expect(degraded.ok).toBe(false);
    expect(degraded.reasonCodes).toEqual(expect.arrayContaining(['LEGACY_MANIFEST']));

    const stale = await isolateAndWrite(fixture);
    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      reportPath: stale.reportPath,
      roundDir: stale.isolation.paths.roundDir,
    });
    expect(built.ok).toBe(true);
    const staleHead = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: built.manifestPath,
      expectedCommitSha: '0'.repeat(40),
    });
    expect(staleHead.ok).toBe(false);
    expect(staleHead.commitMatches).toBe(false);

    const wrongRun = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: built.manifestPath,
      expectedRunId: 'run-other',
    });
    expect(wrongRun.ok).toBe(false);
  });

  it('does not pick up an archived old raw report as a current round input', async () => {
    const fixture = await createProject();
    const oldDefault = path.join(fixture.dir, '.copilot-deliver', 'evidence', 'playwright-raw.json');
    await mkdir(path.dirname(oldDefault), { recursive: true });
    await writeFile(oldDefault, JSON.stringify({ version: 1, generatedAt: '2026-01-01T00:00:00Z', tests: [] }), 'utf8');
    const { isolation } = await isolateAndWrite(fixture);
    const archivedReport = isolation.archived.find((item) => item.from === oldDefault);
    expect(archivedReport).toBeDefined();
    await expect(
      archiveStrictEvidenceRound({
        ...fixture.expectation,
        reportPath: archivedReport?.to as string,
        roundDir: isolation.paths.roundDir,
      }),
    ).rejects.toThrow(/archived|stale/i);
  });

  it('rejects stale/forged report metadata, axe violations and tampered manifest entries', async () => {
    const staleFixture = await createProject();
    const staleRound = await isolateAndWrite(staleFixture, {
      reportOverrides: (raw) => {
        raw.startedAt = '2027-01-01T09:00:00.000Z';
        raw.generatedAt = '2027-01-01T09:30:00.000Z';
      },
    });
    await expect(
      archiveStrictEvidenceRound({
        ...staleFixture.expectation,
        reportPath: staleRound.reportPath,
        roundDir: staleRound.isolation.paths.roundDir,
      }),
    ).rejects.toThrow(/startedAt >= roundStartedAt/i);

    const forgedFixture = await createProject();
    const forgedRound = await isolateAndWrite(forgedFixture, {
      reportOverrides: (raw) => {
        raw.specSha256 = 'a'.repeat(64);
        raw.commitSha = 'b'.repeat(40);
      },
    });
    const forgedBuilt = await archiveStrictEvidenceRound({
      ...forgedFixture.expectation,
      reportPath: forgedRound.reportPath,
      roundDir: forgedRound.isolation.paths.roundDir,
    });
    expect(forgedBuilt.degraded).toBe(true);
    expect(forgedBuilt.manifest.entries.find((e) => e.id === 'AC-2')?.status).not.toBe('verified');

    const axeFixture = await createProject();
    const axeRound = await isolateAndWrite(axeFixture, {
      preIsolation: async () => {
        // Axe violations are injected after the v2 report is produced, before sealing.
      },
    });
    await writeFile(
      path.join(axeFixture.dir, 'axe', 'case-ac2-desktop.json'),
      JSON.stringify({ violations: [{ id: 'color-contrast' }] }),
      'utf8',
    );
    await writeFile(
      path.join(axeFixture.dir, 'axe', 'case-ac2-mobile.json'),
      JSON.stringify({ violations: [] }),
      'utf8',
    );
    const axeBuilt = await archiveStrictEvidenceRound({
      ...axeFixture.expectation,
      reportPath: axeRound.reportPath,
      roundDir: axeRound.isolation.paths.roundDir,
    });
    expect(axeBuilt.ok).toBe(false);
    expect(axeBuilt.manifest.entries.find((e) => e.id === 'AC-2')?.reasonCodes).toEqual(
      expect.arrayContaining(['AXE_VIOLATIONS']),
    );

    const tamperedFixture = await createProject();
    const tamperedRound = await isolateAndWrite(tamperedFixture);
    const cleanBuilt = await archiveStrictEvidenceRound({
      ...tamperedFixture.expectation,
      reportPath: tamperedRound.reportPath,
      roundDir: tamperedRound.isolation.paths.roundDir,
    });
    expect(cleanBuilt.ok).toBe(true);
    const manifestRaw = JSON.parse(await readFile(cleanBuilt.manifestPath, 'utf8')) as {
      entries: Array<{ id: string; status: string; screenshots: Array<{ sha256: string }> }>;
    };
    const uiEntry = manifestRaw.entries.find((e) => e.id === 'AC-2');
    if (uiEntry?.screenshots[0]) {
      uiEntry.screenshots[0].sha256 = '0'.repeat(64);
    }
    await writeFile(cleanBuilt.manifestPath, `${JSON.stringify(manifestRaw, null, 2)}\n`, 'utf8');
    const tamperedCheck = await verifyStrictEvidenceRound({
      cwd: tamperedFixture.dir,
      manifestPath: cleanBuilt.manifestPath,
    });
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.reasonCodes).toEqual(expect.arrayContaining(['MANIFEST_ENTRY_MISMATCH']));
  });
});
