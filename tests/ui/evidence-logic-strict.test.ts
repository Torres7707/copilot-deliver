import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
const RUN_ID = 'run-orders-strict';
const ROUND = 2;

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
  const dir = await createTempDir('copilot-deliver-t08-strict-');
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
  await writeUnitResults(dir, 'passed');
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
  const specSha256 = sha256(await readFile(path.join(dir, SPEC_PATH)));
  const configSha256 = sha256(await readFile(path.join(dir, '.copilot-deliver.json')));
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

async function writeUnitResults(dir: string, status: 'passed' | 'failed'): Promise<void> {
  await writeFile(
    path.join(dir, 'reports', 'unit-results.json'),
    JSON.stringify({
      testResults: [
        {
          name: 'tests/export.test.ts',
          assertionResults: [{ fullName: 'summary renders count AC-1', status }],
        },
      ],
    }),
    'utf8',
  );
}

async function writeV2Report(
  reportPath: string,
  expectation: StrictEvidenceExpectation,
  shots: { desktop: string; mobile: string },
): Promise<void> {
  const { configSha256, specSha256, commitSha, treeSha } = expectation;
  const cwd = expectation.cwd as string;
  const context: UiExecutionContext = {
    runId: expectation.runId,
    round: expectation.round,
    commitSha,
    specPath: SPEC_PATH,
    specSha256,
    ...(treeSha ? { treeSha } : {}),
    configSha256,
    mode: 'ui',
  };
  const previousEnv = process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
  process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = serializeUiExecutionContext(context);
  try {
    const reporter = new CopilotDeliverPlaywrightReporter({
      outputFile: reportPath,
      rootDir: cwd,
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
    const specs = [
      {
        projectName: 'desktop',
        viewport: '1440x900',
        shot: shots.desktop,
        title: 'AC-2 summary bar desktop',
        ac: 'AC-2',
        caseId: 'case-ac2-desktop',
        line: 12,
      },
      {
        projectName: 'mobile',
        viewport: '390x844',
        shot: shots.mobile,
        title: 'AC-2 summary bar mobile',
        ac: 'AC-2',
        caseId: 'case-ac2-mobile',
        line: 24,
      },
    ];
    for (const spec of specs) {
      const axePath = path.join(cwd, 'axe', `${spec.caseId}.json`);
      reporter.onTestEnd(
        {
          id: spec.caseId,
          title: spec.title,
          titlePath: () => ['Order Export', spec.title],
          location: {
            file: path.join(cwd, 'tests', 'e2e', 'order-export.spec.ts'),
            line: spec.line,
            column: 3,
          },
          parent: { project: () => ({ name: spec.projectName }) },
          annotations: [
            { type: 'ac', description: spec.ac },
            { type: 'spec', description: SPEC_PATH },
            { type: 'spec-sha256', description: specSha256 },
            { type: 'state', description: 'loaded' },
          ],
        },
        {
          status: 'passed',
          duration: 20,
          startedAt: '2027-01-01T10:01:00.000Z',
          attachments: [
            {
              name: `${spec.projectName}-shot`,
              contentType: 'image/png',
              path: path.relative(cwd, spec.shot),
            },
            {
              name: `${spec.projectName}-axe`,
              contentType: 'application/json',
              path: path.relative(cwd, axePath),
              body: Buffer.from(JSON.stringify({ violations: [] }), 'utf8'),
            },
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
): Promise<{ reportPath: string; roundDir: string }> {
  const isolation = await isolateEvidenceArtifacts({
    cwd: fixture.dir,
    runId: RUN_ID,
    round: ROUND,
  });
  await writeV2Report(isolation.paths.rawReportPath, fixture.expectation, {
    desktop: fixture.shotDesktop,
    mobile: fixture.shotMobile,
  });
  return { reportPath: isolation.paths.rawReportPath, roundDir: isolation.paths.roundDir };
}

function roundStartedNow(): string {
  return new Date(Date.now() - 60_000).toISOString();
}

async function ageFile(filePath: string, iso: string): Promise<void> {
  const stamp = new Date(iso);
  await utimes(filePath, stamp, stamp);
}

function staleTimestamp(roundStartedAt: string): string {
  return new Date(Date.parse(roundStartedAt) - 60_000).toISOString();
}

describe('T08 strict logic evidence freshness and failed-AC re-verification', () => {
  it('never verifies ok when the sealed manifest contains a failed logic AC', async () => {
    const fixture = await createProject();
    await writeUnitResults(fixture.dir, 'failed');
    const roundStartedAt = roundStartedNow();
    const { reportPath, roundDir } = await isolateAndWrite(fixture);
    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      roundStartedAt,
      reportPath,
      roundDir,
    });
    expect(built.ok).toBe(false);
    expect(built.manifest.entries.find((entry) => entry.id === 'AC-1')?.status).toBe('failed');

    const checked = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: built.manifestPath,
    });
    expect(checked.ok).toBe(false);
    expect(checked.reasonCodes).toEqual(expect.arrayContaining(['MANIFEST_ENTRY_MISMATCH']));
    expect(checked.mismatches.some((item) => /non-verified|failed/i.test(item))).toBe(true);
  });

  it('never verifies ok when the sealed manifest contains an unverified logic AC', async () => {
    const fixture = await createProject();
    await rm(path.join(fixture.dir, 'reports', 'coverage-summary.json'));
    const roundStartedAt = roundStartedNow();
    const { reportPath, roundDir } = await isolateAndWrite(fixture);
    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      roundStartedAt,
      reportPath,
      roundDir,
    });
    expect(built.ok).toBe(false);
    expect(built.manifest.entries.find((entry) => entry.id === 'AC-1')?.status).toBe('unverified');

    const checked = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: built.manifestPath,
    });
    expect(checked.ok).toBe(false);
  });

  it('rejects a stale unit test report older than roundStartedAt with STALE_REPORT', async () => {
    const fixture = await createProject();
    const roundStartedAt = roundStartedNow();
    await ageFile(
      path.join(fixture.dir, 'reports', 'unit-results.json'),
      staleTimestamp(roundStartedAt),
    );
    const { reportPath, roundDir } = await isolateAndWrite(fixture);
    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      roundStartedAt,
      reportPath,
      roundDir,
    });
    const logicAc = built.manifest.entries.find((entry) => entry.id === 'AC-1');
    expect(logicAc?.reasonCodes).toContain('STALE_REPORT');
    expect(logicAc?.status).not.toBe('verified');
    expect(built.ok).toBe(false);

    const checked = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: built.manifestPath,
    });
    expect(checked.ok).toBe(false);
    expect(checked.reasonCodes).toContain('STALE_REPORT');
  });

  it('rejects a stale coverage report older than roundStartedAt with STALE_REPORT', async () => {
    const fixture = await createProject();
    const roundStartedAt = roundStartedNow();
    await ageFile(
      path.join(fixture.dir, 'reports', 'coverage-summary.json'),
      staleTimestamp(roundStartedAt),
    );
    const { reportPath, roundDir } = await isolateAndWrite(fixture);
    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      roundStartedAt,
      reportPath,
      roundDir,
    });
    const logicAc = built.manifest.entries.find((entry) => entry.id === 'AC-1');
    expect(logicAc?.reasonCodes).toContain('STALE_REPORT');
    expect(logicAc?.status).not.toBe('verified');
    expect(built.ok).toBe(false);
  });

  it('keeps failed unit tests failed when coverage is missing', async () => {
    const fixture = await createProject();
    await writeUnitResults(fixture.dir, 'failed');
    await rm(path.join(fixture.dir, 'reports', 'coverage-summary.json'));
    const roundStartedAt = roundStartedNow();
    const { reportPath, roundDir } = await isolateAndWrite(fixture);
    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      roundStartedAt,
      reportPath,
      roundDir,
    });
    const logicAc = built.manifest.entries.find((entry) => entry.id === 'AC-1');
    expect(logicAc?.status).toBe('failed');
    expect(logicAc?.reasonCodes).toContain('MISSING_COVERAGE');
    expect(built.ok).toBe(false);
  });

  it('seals and re-verifies ok for a fresh passing logic AC with fresh coverage', async () => {
    const fixture = await createProject();
    const roundStartedAt = roundStartedNow();
    const { reportPath, roundDir } = await isolateAndWrite(fixture);
    const built = await archiveStrictEvidenceRound({
      ...fixture.expectation,
      roundStartedAt,
      reportPath,
      roundDir,
    });
    expect(built.ok).toBe(true);
    expect(built.manifest.entries.map((entry) => entry.status)).toEqual(['verified', 'verified']);

    const checked = await verifyStrictEvidenceRound({
      cwd: fixture.dir,
      manifestPath: built.manifestPath,
      expectedCommitSha: fixture.commitSha,
      expectedRunId: RUN_ID,
      expectedRound: ROUND,
    });
    expect(checked.ok).toBe(true);
  });
});
