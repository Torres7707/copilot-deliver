import { createHash } from 'node:crypto';
import { link, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CopilotDeliverPlaywrightReporter, serializeUiExecutionContext, type UiExecutionContext } from '../../src/evidence/playwright-reporter.js';
import { copyArchivedArtifact, isolateEvidenceArtifacts } from '../../src/ui/evidence-archive.js';
import { archiveStrictEvidenceRound, verifyStrictEvidenceRound, type StrictEvidenceExpectation } from '../../src/ui/evidence.js';
import { cleanupTempDirs, copyFixturePng, createTempDir, realGit, realRunner } from '../evidence/evidence-test-helpers.js';

afterEach(cleanupTempDirs);

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function makeRound() {
  const dir = await createTempDir('copilot-deliver-t08-sealed-');
  await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.name', 'T08 Test'], { cwd: dir });
  await realRunner.run('git', ['config', 'user.email', 't08@example.com'], { cwd: dir });
  await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  const spec = '# Order Export\n\n## Contract\n\nFresh export.\n\n## Acceptance Criteria\n\n| AC | Requirement |\n| --- | --- |\n| AC-1 | Export control downloads rows.csv. |\n\n## Out of Scope\n\n- None.\n';
  await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
  await writeFile(path.join(dir, 'docs', 'specs', 'order-export.md'), spec, 'utf8');
  await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');
  const commitSha = await realGit.addAllAndCommit(dir, 'round baseline');
  const tree = await realRunner.run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir });
  const shot = path.join(dir, 'shots', 'ac1.png');
  await copyFixturePng(shot);
  await writeFile(path.join(dir, '.copilot-deliver.json'), await readFile(path.join(dir, '.copilot-deliver.json'), 'utf8'), 'utf8');
  const specSha256 = sha256(await readFile(path.join(dir, 'docs', 'specs', 'order-export.md')));
  const expectation: StrictEvidenceExpectation = {
    cwd: dir,
    configSha256: sha256(await readFile(path.join(dir, '.copilot-deliver.json'))),
    specPath: 'docs/specs/order-export.md',
    specSha256,
    runId: 'run-sealed-1',
    round: 1,
    commitSha,
    treeSha: tree.stdout.trim(),
    roundStartedAt: '2027-01-01T10:00:00.000Z',
  };
  const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-sealed-1', round: 1 });
  const previous = process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
  process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = serializeUiExecutionContext({
    runId: 'run-sealed-1',
    round: 1,
    commitSha,
    specPath: 'docs/specs/order-export.md',
    specSha256,
    treeSha: tree.stdout.trim(),
    configSha256: expectation.configSha256,
    mode: 'ui',
  } satisfies UiExecutionContext);
  try {
    const reporter = new CopilotDeliverPlaywrightReporter({ outputFile: isolation.paths.rawReportPath, rootDir: dir });
    reporter.onBegin({ rootDir: dir, projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }] });
    reporter.onTestEnd(
      {
        id: 'case-ac1',
        title: 'AC-1 downloads rows.csv',
        titlePath: () => ['Order Export', 'AC-1 downloads rows.csv'],
        location: { file: path.join(dir, 'tests', 'e2e', 'order-export.spec.ts'), line: 10, column: 2 },
        parent: { project: () => ({ name: 'desktop' }) },
        annotations: [{ type: 'ac', description: 'AC-1' }, { type: 'spec', description: 'docs/specs/order-export.md' }, { type: 'spec-sha256', description: specSha256 }, { type: 'state', description: 'loaded' }],
      },
      { status: 'passed', duration: 10, attachments: [{ name: 'desktop-shot', contentType: 'image/png', path: path.relative(dir, shot) }] },
    );
    await reporter.onEnd({ status: 'passed' });
  } finally {
    if (previous === undefined) delete process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
    else process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = previous;
  }
  return { dir, expectation, isolation, shot };
}

describe('T08 sealed round independence and artifact integrity', () => {
  it('re-verifies after deleting and moving raw test-results and still fails when archived attachments are replaced', async () => {
    const { dir, expectation, isolation } = await makeRound();
    const built = await archiveStrictEvidenceRound({ ...expectation, reportPath: isolation.paths.rawReportPath, roundDir: isolation.paths.roundDir });
    expect(built.ok).toBe(true);
    await rm(path.join(dir, 'shots'), { recursive: true, force: true });
    await rm(path.join(dir, 'test-results'), { recursive: true, force: true });
    const independent = await verifyStrictEvidenceRound({ cwd: dir, manifestPath: built.manifestPath, expectedCommitSha: expectation.commitSha, expectedRunId: expectation.runId, expectedRound: expectation.round });
    expect(independent.ok).toBe(true);
    expect(independent.rawReportMatches).toBe(true);
    const shot = built.manifest.entries[0]?.screenshots[0];
    expect(shot).toBeDefined();
    await writeFile(path.join(isolation.paths.roundDir, shot?.path as string), Buffer.from('tampered archived attachment'));
    const tampered = await verifyStrictEvidenceRound({ cwd: dir, manifestPath: built.manifestPath, expectedCommitSha: expectation.commitSha });
    expect(tampered.ok).toBe(false);
    expect(tampered.reasonCodes).toEqual(expect.arrayContaining(['MANIFEST_ENTRY_MISMATCH']));
  });

  it('rejects attachment symlinks, hard links, fake images, directory escapes and pre-existing destinations', async () => {
    const { dir, isolation, shot } = await makeRound();
    const attachmentsDir = path.join(isolation.paths.roundDir, 'attachments');
    const victim = path.join(dir, 'victim.txt');
    await writeFile(victim, 'victim', 'utf8');
    await expect(copyArchivedArtifact({ sourcePath: shot, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'ok.png', requireImageExtension: true })).resolves.toMatchObject({ sha256: sha256(await readFile(shot)) });
    const hardSource = path.join(dir, 'hard-source.png');
    await link(shot, hardSource);
    await expect(copyArchivedArtifact({ sourcePath: hardSource, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'hard.png', requireImageExtension: true })).rejects.toThrow(/hard|link|attachment/i);
    const fakePng = path.join(dir, 'fake.png');
    await writeFile(fakePng, 'not a real image', 'utf8');
    await expect(copyArchivedArtifact({ sourcePath: fakePng, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'fake.png', requireImageExtension: true })).rejects.toThrow(/image|png|signature/i);
    await expect(copyArchivedArtifact({ sourcePath: fakePng, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'plain.png', requireImageExtension: true })).rejects.toThrow(/image|png|signature/i);
    const linkDest = path.join(attachmentsDir, 'escape-link.png');
    await symlink(victim, linkDest);
    await expect(copyArchivedArtifact({ sourcePath: shot, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'escape-link.png', requireImageExtension: true })).rejects.toThrow(/exists|symlink|attachment|destination/i);
    await expect(copyArchivedArtifact({ sourcePath: shot, roundDir: path.join(dir, 'not-a-round'), realRoot: dir, fileName: 'escape.png', requireImageExtension: true })).rejects.toThrow(/roundDir|round|attachment/i);
  });

  it('deduplicates identical archived attachments and rejects linked or differing destinations', async () => {
    const { dir, isolation, shot } = await makeRound();
    const first = await copyArchivedArtifact({ sourcePath: shot, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'dup.png', requireImageExtension: true });
    const second = await copyArchivedArtifact({ sourcePath: shot, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'dup.png', requireImageExtension: true });
    expect(second.relPath).toBe(first.relPath);
    expect(second.sha256).toBe(first.sha256);
    const dest = path.join(isolation.paths.roundDir, first.relPath);

    const extraLink = path.join(dir, 'dest-extra-link.png');
    await link(dest, extraLink);
    await expect(copyArchivedArtifact({ sourcePath: shot, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'dup.png', requireImageExtension: true })).rejects.toThrow(/hard|link|regular|single-link/i);
    await rm(extraLink, { force: true });

    const sameBytes = await readFile(dest);
    const victim = path.join(dir, 'same-bytes.png');
    await writeFile(victim, sameBytes);
    await rm(dest, { force: true });
    await symlink(victim, dest);
    await expect(copyArchivedArtifact({ sourcePath: shot, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'dup.png', requireImageExtension: true })).rejects.toThrow(/symlink|regular|single-link/i);

    await rm(dest, { force: true });
    await writeFile(dest, 'different bytes', 'utf8');
    await expect(copyArchivedArtifact({ sourcePath: shot, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'dup.png', requireImageExtension: true })).rejects.toThrow(/stale|differ|mismatch/i);
  });
  it('rejects forged unit/coverage and axe payloads even when source files look valid', async () => {
    const { dir, expectation, isolation } = await makeRound();
    const goodAxe = path.join(dir, 'axe-good.json');
    await writeFile(goodAxe, '{"violations":[]}', 'utf8');
    await expect(copyArchivedArtifact({ sourcePath: goodAxe, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'axe.json', kind: 'axe' })).resolves.toMatchObject({ sha256: sha256(await readFile(goodAxe)) });
    const badAxe = path.join(dir, 'axe-bad.json');
    await writeFile(badAxe, '{"not":"axe"}', 'utf8');
    await expect(copyArchivedArtifact({ sourcePath: badAxe, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'axe.json', kind: 'axe' })).rejects.toThrow(/axe/i);
    const badCoverage = path.join(dir, 'coverage-bad.json');
    await writeFile(badCoverage, '{"not":"istanbul"}', 'utf8');
    await expect(copyArchivedArtifact({ sourcePath: badCoverage, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'coverage-summary.json', kind: 'coverage', coverageFormat: 'istanbul-json-summary' })).rejects.toThrow(/coverage/i);
    const badUnit = path.join(dir, 'unit-bad.json');
    await writeFile(badUnit, '{"not":"jest"}', 'utf8');
    await expect(copyArchivedArtifact({ sourcePath: badUnit, roundDir: isolation.paths.roundDir, realRoot: dir, fileName: 'unit-results.json', kind: 'unit', reportFormat: 'jest-json' })).rejects.toThrow(/unit/i);
    expect(expectation.runId).toBe('run-sealed-1');
  });
});
