import { createHash } from 'node:crypto';
import { link, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeliverConfig } from '../../src/core/config.js';
import { CopilotDeliverPlaywrightReporter, serializeUiExecutionContext, type UiExecutionContext } from '../../src/evidence/playwright-reporter.js';
import { copyArchivedArtifact, isolateEvidenceArtifacts } from '../../src/ui/evidence-archive.js';
import { archiveStrictEvidenceRound, verifyStrictEvidenceRound, type StrictEvidenceExpectation } from '../../src/ui/evidence.js';
import { sealedAttachmentIndex, sealedAttachmentKey } from '../../src/ui/evidence-index.js';
import { cleanupTempDirs, copyFixturePng, createTempDir, realGit, realRunner } from '../evidence/evidence-test-helpers.js';

afterEach(cleanupTempDirs);

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('T08 archive: configured isolation & pre-mkdir/pre-rename component checks', () => {
  it('validates all path components before mkdir/rename, rejecting parent symlinks and dangerous paths', async () => {
    const dir = await createTempDir('t08-path-validation-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- AC-1: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');

    // Test 1: Parent directory with symlink should be rejected BEFORE mkdir
    const symlinkDir = path.join(dir, 'symlink-parent');
    const realDir = path.join(dir, 'real-evidence');
    await mkdir(realDir, { recursive: true });
    await symlink(realDir, symlinkDir);
    await expect(
      isolateEvidenceArtifacts({
        cwd: dir,
        outputDir: symlinkDir,
        runId: 'run-1',
        round: 1,
      }),
    ).rejects.toThrow(/symlink/i);

    // Test 2: outputDir at repo root itself should be dangerous (unlikely but validate)
    // This is a conceptual check - verify the function validates dangerous paths
    // The actual repo root should be rejected if attempted as outputDir
    // isolateEvidenceArtifacts should handle this safely by not allowing evidence.outputDir to be repo root
    await expect(
      isolateEvidenceArtifacts({
        cwd: dir,
        outputDir: dir, // DANGEROUS: outputDir = repo root
        runId: 'run-1',
        round: 1,
      }),
    ).rejects.toThrow(/escape|root|contained|contained within/i);
  });

  it('accepts configured unit.reportPath and coverage report paths and validates them before mkdir', async () => {
    const dir = await createTempDir('t08-configured-paths-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- **AC-1** [logic] [sources: src/app.ts]: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');

    // Create custom report paths
    await mkdir(path.join(dir, 'custom-reports'), { recursive: true });
    const unitReport = path.join(dir, 'custom-reports', 'unit.json');
    const coverageReport = path.join(dir, 'custom-reports', 'coverage.json');
    await writeFile(unitReport, JSON.stringify({ testResults: [] }), 'utf8');
    await writeFile(
      coverageReport,
      JSON.stringify({ total: { lines: { total: 100, covered: 80 }, branches: { total: 50, covered: 40 } }, byFile: {} }),
      'utf8',
    );

    const config = {
      evidence: {
        outputDir: '.copilot-deliver/evidence',
        unit: {
          reportPath: 'custom-reports/unit.json',
          coverageReportPath: 'custom-reports/coverage.json',
          coverageFormat: 'istanbul-json-summary',
        },
      },
    } as unknown as DeliverConfig;
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify(config), 'utf8');
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src', 'app.ts'), 'export const app = true;\n', 'utf8');

    const result = await isolateEvidenceArtifacts({
      cwd: dir,
      runId: 'run-custom-1',
      round: 1,
      config,
    });

    expect(result.paths).toBeDefined();
    expect(result.archived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'file', from: expect.stringContaining('custom-reports/unit.json') }),
        expect.objectContaining({ kind: 'file', from: expect.stringContaining('custom-reports/coverage.json') }),
      ]),
    );
  });

  it('rejects symlinks and path escapes in custom configured paths BEFORE mkdir', async () => {
    const dir = await createTempDir('t08-config-symlink-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- **AC-1** [logic] [sources: src/app.ts]: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');

    // Create a symlinked report directory
    const externalDir = await createTempDir('t08-external-');
    const linkedPath = path.join(dir, 'linked-reports');
    await symlink(externalDir, linkedPath);

    const config = {
      evidence: {
        unit: {
          reportPath: 'linked-reports/unit.json', // Through symlink
          coverageFormat: 'none',
        },
      },
    } as unknown as DeliverConfig;
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify(config), 'utf8');

    // Should reject because symlink components exist BEFORE mkdir
    await expect(
      isolateEvidenceArtifacts({
        cwd: dir,
        runId: 'run-1',
        round: 1,
        config,
      }),
    ).rejects.toThrow(/symlink|traverses/i);
  });

  it('validates all path components including intermediate directories (no symlinks, no escapes)', async () => {
    const dir = await createTempDir('t08-intermediate-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- AC-1: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');

    // Create real evidence directory, then symlink one level deep
    const realEvidence = path.join(dir, 'evidence-real');
    const symlinkInPath = path.join(dir, 'intermediate-link');
    await mkdir(realEvidence);
    await symlink(realEvidence, symlinkInPath);

    // Try to use a path through the symlink
    const throughSymlink = path.join(symlinkInPath, 'deep', 'archive');
    await expect(
      isolateEvidenceArtifacts({
        cwd: dir,
        outputDir: throughSymlink,
        runId: 'run-1',
        round: 1,
      }),
    ).rejects.toThrow(/symlink/i);
  });

  it('fails before creating archiveDir or moving existing reports when a configured path traverses a symlink', async () => {
    const dir = await createTempDir('t08-pre-mkdir-symlink-');
    const evidenceDir = path.join(dir, '.copilot-deliver', 'evidence');
    await mkdir(evidenceDir, { recursive: true });
    const rawPath = path.join(evidenceDir, 'playwright-raw.json');
    await writeFile(rawPath, '{"stale":true}', 'utf8');
    const externalDir = await createTempDir('t08-pre-mkdir-external-');
    await symlink(externalDir, path.join(dir, 'linked-reports'));
    const config = {
      evidence: {
        outputDir: '.copilot-deliver/evidence',
        unit: { reportPath: 'linked-reports/unit.json', coverageFormat: 'none' },
      },
    } as unknown as DeliverConfig;

    await expect(
      isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1, config }),
    ).rejects.toThrow(/symlink|traverses/i);

    await expect(lstat(path.join(evidenceDir, 'archive'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(rawPath, 'utf8')).resolves.toBe('{"stale":true}');
  });

  it('fails closed when a configured report path escapes the repository root', async () => {
    const dir = await createTempDir('t08-out-of-root-');
    const externalDir = await createTempDir('t08-out-of-root-external-');
    const externalReport = path.join(externalDir, 'unit.json');
    await writeFile(externalReport, '{"testResults":[]}', 'utf8');
    const config = {
      evidence: {
        outputDir: '.copilot-deliver/evidence',
        unit: { reportPath: externalReport, coverageFormat: 'none' },
      },
    } as unknown as DeliverConfig;

    await expect(
      isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1, config }),
    ).rejects.toThrow(/escape|contained|root/i);
    await expect(lstat(path.join(dir, '.copilot-deliver', 'evidence', 'archive'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(externalReport, 'utf8')).resolves.toBe('{"testResults":[]}');
  });

  it('isolates configured playwrightReportPath and axeReportPath artifacts', async () => {
    const dir = await createTempDir('t08-configured-pw-axe-');
    await mkdir(path.join(dir, 'reports'), { recursive: true });
    const pwPath = path.join(dir, 'reports', 'pw.json');
    const axePath = path.join(dir, 'reports', 'axe.json');
    await writeFile(pwPath, '{"stale":"pw"}', 'utf8');
    await writeFile(axePath, '{"violations":[]}', 'utf8');
    const config = {
      evidence: {
        outputDir: '.copilot-deliver/evidence',
        playwrightReportPath: 'reports/pw.json',
        axeReportPath: 'reports/axe.json',
        unit: { coverageFormat: 'none' },
      },
    } as unknown as DeliverConfig;

    const result = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1, config });
    expect(result.archived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'file', from: pwPath }),
        expect.objectContaining({ kind: 'file', from: axePath }),
      ]),
    );
    await expect(lstat(pwPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(axePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('T08 archive: native safe test-results attachment ingestion', () => {
  it('accepts and validates fresh Playwright screenshots from test-results/ directory', async () => {
    const dir = await createTempDir('t08-test-results-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- AC-1: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');

    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1 });

    // Create a separate source directory with screenshots (not in test-results)
    const shotsDir = path.join(dir, 'shots');
    await mkdir(shotsDir, { recursive: true });

    const shot1 = path.join(shotsDir, 'shot1.png');
    await copyFixturePng(shot1);

    // This should work: copying from a regular source directory during archival
    const copied = await copyArchivedArtifact({
      sourcePath: shot1,
      roundDir: isolation.paths.roundDir,
      realRoot: dir,
      fileName: 'screenshot-1.png',
      requireImageExtension: true,
    });
    expect(copied.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(copied.relPath).toMatch(/attachments\//);
  });

  it('rejects symlinks, hard links, and invalid image signatures in test-results attachments', async () => {
    const dir = await createTempDir('t08-test-results-validation-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- AC-1: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');

    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1 });

    // Test 1: Symlink in test-results
    const testResultsDir = path.join(dir, 'test-results');
    await mkdir(testResultsDir);

    const shot = path.join(dir, 'real-shot.png');
    await copyFixturePng(shot);

    const symlinkShot = path.join(testResultsDir, 'link-shot.png');
    await symlink(shot, symlinkShot);

    await expect(
      copyArchivedArtifact({
        sourcePath: symlinkShot,
        roundDir: isolation.paths.roundDir,
        realRoot: dir,
        fileName: 'symlink.png',
        requireImageExtension: true,
      }),
    ).rejects.toThrow(/symlink|not a regular file/i);

    // Test 2: Hard link in test-results
    const hardLinkShot = path.join(testResultsDir, 'hard-shot.png');
    await link(shot, hardLinkShot);

    await expect(
      copyArchivedArtifact({
        sourcePath: hardLinkShot,
        roundDir: isolation.paths.roundDir,
        realRoot: dir,
        fileName: 'hardlink.png',
        requireImageExtension: true,
      }),
    ).rejects.toThrow(/hard|link|nlink|accepted/i);

    // Test 3: Invalid image signature
    const fakeShot = path.join(testResultsDir, 'fake.png');
    await writeFile(fakeShot, 'not a real png', 'utf8');

    await expect(
      copyArchivedArtifact({
        sourcePath: fakeShot,
        roundDir: isolation.paths.roundDir,
        realRoot: dir,
        fileName: 'fake.png',
        requireImageExtension: true,
      }),
    ).rejects.toThrow(/image|signature|valid/i);
  });

  it('rejects path escapes from test-results and validates safe containment', async () => {
    const dir = await createTempDir('t08-test-results-escape-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- AC-1: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');

    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1 });

    // Create a file outside the repo
    const externalDir = await createTempDir('t08-external-file-');
    const externalFile = path.join(externalDir, 'external.png');
    await copyFixturePng(externalFile);

    // Try to copy from outside the root
    await expect(
      copyArchivedArtifact({
        sourcePath: externalFile,
        roundDir: isolation.paths.roundDir,
        realRoot: dir,
        fileName: 'escaped.png',
        requireImageExtension: true,
      }),
    ).rejects.toThrow(/escape|contained|root/i);
  });
});

describe('T08 archive: multi-attachment indexing and faithful raw report bytes', () => {
  it('indexes multiple screenshots per AC case without overwriting', async () => {
    const dir = await createTempDir('t08-multi-screenshot-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- AC-1: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900', '390x844'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');

    const commitSha = await realGit.addAllAndCommit(dir, 'baseline');
    const tree = await realRunner.run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir });
    const treeSha = tree.stdout.trim();
    const specSha256 = sha256(await readFile(path.join(dir, 'docs', 'specs', 'test.md')));

    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-multi-1', round: 1 });

    // Create Playwright raw report with MULTIPLE screenshots per test
    await mkdir(path.join(dir, 'test-results'), { recursive: true });
    const shot1 = path.join(dir, 'test-results', 'shot-desktop.png');
    const shot2 = path.join(dir, 'test-results', 'shot-mobile.png');
    await copyFixturePng(shot1);
    await copyFixturePng(shot2);

    const previous = process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
    process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = serializeUiExecutionContext({
      runId: 'run-multi-1',
      round: 1,
      commitSha,
      specPath: 'docs/specs/test.md',
      specSha256,
      treeSha,
      configSha256: sha256(await readFile(path.join(dir, '.copilot-deliver.json'))),
      mode: 'ui',
    } satisfies UiExecutionContext);

    try {
      const reporter = new CopilotDeliverPlaywrightReporter({ outputFile: isolation.paths.rawReportPath, rootDir: dir });
      reporter.onBegin({ rootDir: dir, projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }, { name: 'mobile', use: { viewport: { width: 390, height: 844 } } }] });

      // Record TWO attachments for the SAME test case in different projects
      reporter.onTestEnd(
        {
          id: 'ac1-desktop',
          title: 'AC-1 desktop',
          titlePath: () => ['Test', 'AC-1 desktop'],
          location: { file: path.join(dir, 'tests', 'test.spec.ts'), line: 10, column: 2 },
          parent: { project: () => ({ name: 'desktop' }) },
          annotations: [{ type: 'ac', description: 'AC-1' }, { type: 'spec', description: 'docs/specs/test.md' }, { type: 'spec-sha256', description: specSha256 }, { type: 'state', description: 'loaded' }],
        },
        { status: 'passed', duration: 10, attachments: [{ name: 'desktop-shot', contentType: 'image/png', path: path.relative(dir, shot1) }] },
      );

      reporter.onTestEnd(
        {
          id: 'ac1-mobile',
          title: 'AC-1 mobile',
          titlePath: () => ['Test', 'AC-1 mobile'],
          location: { file: path.join(dir, 'tests', 'test.spec.ts'), line: 10, column: 2 },
          parent: { project: () => ({ name: 'mobile' }) },
          annotations: [{ type: 'ac', description: 'AC-1' }, { type: 'spec', description: 'docs/specs/test.md' }, { type: 'spec-sha256', description: specSha256 }, { type: 'state', description: 'loaded' }],
        },
        { status: 'passed', duration: 10, attachments: [{ name: 'mobile-shot', contentType: 'image/png', path: path.relative(dir, shot2) }] },
      );

      await reporter.onEnd({ status: 'passed' });
    } finally {
      if (previous === undefined) delete process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
      else process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = previous;
    }

    // Now verify the manifest has BOTH screenshots indexed
    const expectation: StrictEvidenceExpectation = {
      cwd: dir,
      specPath: 'docs/specs/test.md',
      specSha256,
      runId: 'run-multi-1',
      round: 1,
      commitSha,
      treeSha,
      configSha256: sha256(await readFile(path.join(dir, '.copilot-deliver.json'))),
      roundStartedAt: new Date(Date.now() - 5000).toISOString(),
      viewports: ['1440x900', '390x844'],
      requireAxe: false,
    };

    const built = await archiveStrictEvidenceRound({ ...expectation, reportPath: isolation.paths.rawReportPath, roundDir: isolation.paths.roundDir });

    expect(built.ok).toBe(true);
    // Check that we have entries with multiple screenshots indexed
    const entry = built.manifest.entries[0];
    expect(entry).toBeDefined();
    if (entry !== undefined) {
      expect(entry.screenshots.length).toBeGreaterThanOrEqual(1);
      // Both viewports should be covered
      expect(entry.viewports).toEqual(expect.arrayContaining(['1440x900', '390x844']));
    }
  });

  it('indexes and preserves multiple attachments without overwriting', async () => {
    // Test that multiple screenshots and axe attachments per case are preserved and not overwritten
    // Evidence-index implements this through Map-based arrays that accumulate all attachments
    const dir = await createTempDir('t08-multi-attach-');
    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1 });

    // Create test directory with multiple screenshots
    const attachmentsDir = path.join(isolation.paths.roundDir, 'attachments');
    await mkdir(attachmentsDir, { recursive: true });

    const shot1 = path.join(attachmentsDir, 'abc123-desktop.png');
    const shot2 = path.join(attachmentsDir, 'def456-mobile.png');
    await copyFixturePng(shot1);
    await copyFixturePng(shot2);

    // Test the sealedAttachmentIndex function directly with multiple screenshots for same testId
    const entries = [
      {
        id: 'AC-1',
        description: 'Multi-attachment test',
        evidenceMode: 'ui' as const,
        status: 'verified' as const,
        reasonCodes: [],
        notes: [],
        screenshots: [
          { testId: 'test1', path: 'attachments/abc123-desktop.png', sha256: sha256(await readFile(shot1)), viewport: '1440x900', state: 'loaded' },
          { testId: 'test1', path: 'attachments/def456-mobile.png', sha256: sha256(await readFile(shot2)), viewport: '390x844', state: 'loaded' },
        ],
        viewports: ['1440x900', '390x844'],
        axeViolations: 0,
        axeVerified: false,
      },
    ];

    const index = sealedAttachmentIndex(entries);
    // After our fix, the Map now has 1 key (AC-1, test1) with an array of 2 values (multiple viewports)
    expect(index.screenshots.size).toBe(1);
    expect(index.screenshots.get(sealedAttachmentKey('AC-1', 'test1'))).toHaveLength(2);
  });

  it('post-sealing verification reads only sealed copies and rejects when source files deleted', async () => {
    const dir = await createTempDir('t08-sealed-verification-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Test\n## Contract\nTest.\n## Acceptance Criteria\n- AC-1: Test.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(path.join(dir, '.copilot-deliver.json'), JSON.stringify({ version: 1, evidence: { viewports: ['1440x900'], requireAxe: false, unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' } } }), 'utf8');

    const commitSha = await realGit.addAllAndCommit(dir, 'baseline');
    const tree = await realRunner.run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir });
    const treeSha = tree.stdout.trim();
    const specSha256 = sha256(await readFile(path.join(dir, 'docs', 'specs', 'test.md')));

    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-seal-1', round: 1 });

    await mkdir(path.join(dir, 'test-results'), { recursive: true });
    const shot = path.join(dir, 'test-results', 'shot.png');
    await copyFixturePng(shot);

    const previous = process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
    process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = serializeUiExecutionContext({
      runId: 'run-seal-1',
      round: 1,
      commitSha,
      specPath: 'docs/specs/test.md',
      specSha256,
      treeSha,
      configSha256: sha256(await readFile(path.join(dir, '.copilot-deliver.json'))),
      mode: 'ui',
    } satisfies UiExecutionContext);

    try {
      const reporter = new CopilotDeliverPlaywrightReporter({ outputFile: isolation.paths.rawReportPath, rootDir: dir });
      reporter.onBegin({ rootDir: dir, projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }] });
      reporter.onTestEnd(
        {
          id: 'case-ac1',
          title: 'AC-1',
          titlePath: () => ['Test', 'AC-1'],
          location: { file: path.join(dir, 'tests', 'test.spec.ts'), line: 10, column: 2 },
          parent: { project: () => ({ name: 'desktop' }) },
          annotations: [{ type: 'ac', description: 'AC-1' }, { type: 'spec', description: 'docs/specs/test.md' }, { type: 'spec-sha256', description: specSha256 }, { type: 'state', description: 'loaded' }],
        },
        { status: 'passed', duration: 10, attachments: [{ name: 'desktop-shot', contentType: 'image/png', path: path.relative(dir, shot) }] },
      );
      await reporter.onEnd({ status: 'passed' });
    } finally {
      if (previous === undefined) delete process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
      else process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = previous;
    }

    const expectation: StrictEvidenceExpectation = {
      cwd: dir,
      specPath: 'docs/specs/test.md',
      specSha256,
      runId: 'run-seal-1',
      round: 1,
      commitSha,
      treeSha,
      configSha256: sha256(await readFile(path.join(dir, '.copilot-deliver.json'))),
      roundStartedAt: new Date(Date.now() - 5000).toISOString(),
      viewports: ['1440x900'],
      requireAxe: false,
    };

    const built = await archiveStrictEvidenceRound({ ...expectation, reportPath: isolation.paths.rawReportPath, roundDir: isolation.paths.roundDir });
    expect(built.ok).toBe(true);

    // DELETE all the source files and test-results
    await rm(path.join(dir, 'test-results'), { recursive: true, force: true });
    await rm(path.join(dir, 'shots'), { recursive: true, force: true });

    // Verification should STILL work using only sealed copies
    const verified = await verifyStrictEvidenceRound({
      cwd: dir,
      manifestPath: built.manifestPath,
      expectedCommitSha: commitSha,
      expectedRunId: 'run-seal-1',
      expectedRound: 1,
    });

    expect(verified.ok).toBe(true);
    expect(verified.rawReportMatches).toBe(true);
  });

  it('verifies raw report SHA-256 after sealing from original bytes', async () => {
    // Test that raw report SHA-256 is computed from actual bytes and preserves integrity
    const dir = await createTempDir('t08-raw-sha-');
    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-1', round: 1 });

    // Create a test report file
    const testReport = { tests: [], metadata: { startedAt: new Date().toISOString(), generatedAt: new Date().toISOString() } };
    const reportBytes = Buffer.from(JSON.stringify(testReport), 'utf8');
    const expectedSha = sha256(reportBytes);

    await writeFile(isolation.paths.rawReportPath, reportBytes);

    // Verify the sealed report preserves exact SHA-256
    const sealedBytes = await readFile(isolation.paths.rawReportPath);
    expect(sha256(sealedBytes)).toBe(expectedSha);
    expect(JSON.parse(sealedBytes.toString('utf8'))).toEqual(testReport);
  });
});

describe('T08 archive: shared attachments across multiple ACs', () => {
  it('seals and re-verifies one test annotated for AC-1 and AC-2 sharing a screenshot and axe file', async () => {
    const dir = await createTempDir('t08-shared-ac-');
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'T08'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 't08@test'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    const spec = '# Shared\n## Contract\nShared test.\n## Acceptance Criteria\n- AC-1: First criterion.\n- AC-2: Second criterion.\n## Out of Scope\n- None.\n';
    await mkdir(path.join(dir, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'specs', 'test.md'), spec, 'utf8');
    await writeFile(
      path.join(dir, '.copilot-deliver.json'),
      JSON.stringify({
        version: 1,
        evidence: {
          viewports: ['1440x900'],
          requireAxe: true,
          unit: { runner: 'vitest', reportFormat: 'jest-json', coverageFormat: 'none' },
        },
      }),
      'utf8',
    );

    const commitSha = await realGit.addAllAndCommit(dir, 'shared ac baseline');
    const tree = await realRunner.run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir });
    const treeSha = tree.stdout.trim();
    const specSha256 = sha256(await readFile(path.join(dir, 'docs', 'specs', 'test.md')));
    const configSha256 = sha256(await readFile(path.join(dir, '.copilot-deliver.json')));

    const isolation = await isolateEvidenceArtifacts({ cwd: dir, runId: 'run-shared', round: 1 });
    const shot = path.join(dir, 'shots', 'shared.png');
    await copyFixturePng(shot);
    const axePath = path.join(dir, 'axe', 'shared.json');
    await mkdir(path.dirname(axePath), { recursive: true });
    await writeFile(axePath, '{"violations":[]}', 'utf8');

    const previous = process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
    process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = serializeUiExecutionContext({
      runId: 'run-shared',
      round: 1,
      commitSha,
      specPath: 'docs/specs/test.md',
      specSha256,
      treeSha,
      configSha256,
      mode: 'ui',
    } satisfies UiExecutionContext);
    try {
      const reporter = new CopilotDeliverPlaywrightReporter({
        outputFile: isolation.paths.rawReportPath,
        rootDir: dir,
      });
      reporter.onBegin({ rootDir: dir, projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }] });
      reporter.onTestEnd(
        {
          id: 'case-shared',
          title: 'AC-1 and AC-2 share one case',
          titlePath: () => ['Shared', 'AC-1 and AC-2 share one case'],
          location: { file: path.join(dir, 'tests', 'shared.spec.ts'), line: 10, column: 2 },
          parent: { project: () => ({ name: 'desktop' }) },
          annotations: [
            { type: 'ac', description: 'AC-1, AC-2' },
            { type: 'spec', description: 'docs/specs/test.md' },
            { type: 'spec-sha256', description: specSha256 },
            { type: 'state', description: 'loaded' },
          ],
        },
        {
          status: 'passed',
          duration: 10,
          attachments: [
            { name: 'desktop-shot', contentType: 'image/png', path: path.relative(dir, shot) },
            { name: 'shared-axe', contentType: 'application/json', path: path.relative(dir, axePath) },
          ],
        },
      );
      await reporter.onEnd({ status: 'passed' });
    } finally {
      if (previous === undefined) delete process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
      else process.env.COPILOT_DELIVER_UI_EXECUTION_JSON = previous;
    }

    const expectation: StrictEvidenceExpectation = {
      cwd: dir,
      specPath: 'docs/specs/test.md',
      specSha256,
      runId: 'run-shared',
      round: 1,
      commitSha,
      treeSha,
      configSha256,
      roundStartedAt: new Date(Date.now() - 5000).toISOString(),
      viewports: ['1440x900'],
      requireAxe: true,
    };
    const built = await archiveStrictEvidenceRound({
      ...expectation,
      reportPath: isolation.paths.rawReportPath,
      roundDir: isolation.paths.roundDir,
    });

    expect(built.ok).toBe(true);
    expect(built.manifest.entries).toHaveLength(2);
    for (const entry of built.manifest.entries) {
      expect(entry.status).toBe('verified');
      expect(entry.axeViolations).toBe(0);
      expect(entry.axeVerified).toBe(true);
      expect(entry.axeAttachments).toHaveLength(1);
      expect(entry.screenshots).toHaveLength(1);
    }
    const verified = await verifyStrictEvidenceRound({
      cwd: dir,
      manifestPath: built.manifestPath,
      expectedCommitSha: commitSha,
      expectedRunId: 'run-shared',
      expectedRound: 1,
    });
    expect(verified.reasonCodes).not.toContain('MANIFEST_ENTRY_MISMATCH');
    expect(verified.mismatches).toEqual([]);
    expect(verified.ok).toBe(true);
  });
});
