import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import {
  checkEvidenceManifest,
  runEvidence,
} from '../../src/evidence/index.js';
import {
  cleanupTempDirs,
  createLogicProject,
  realGit,
  realRunner,
} from './evidence-test-helpers.js';

afterEach(cleanupTempDirs);

describe('logic acceptance criteria evidence', () => {
  it('verifies the fixture logic AC from a jest-json report and renders the logic section', async () => {
    const dir = await createLogicProject();

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'logic-sha',
    });

    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');
    expect(entry?.evidenceMode).toBe('logic');
    expect(entry?.status).toBe('verified');
    expect(entry?.unitEvidence).toMatchObject({
      runner: 'custom',
      reportFormat: 'jest-json',
      passed: 2,
      failed: 0,
      skipped: 0,
      todo: 0,
      reportPath: 'unit-results.json',
    });
    expect(entry?.unitEvidence?.boundTests).toEqual([
      'money rounds half up AC-2',
      'money formats AC-2',
    ]);
    expect(entry?.coverage).toMatchObject({
      coverageFormat: 'istanbul-json-summary',
      reportPath: 'coverage-summary.json',
      sourceFiles: ['src/calc.ts'],
      matchedFiles: ['src/calc.ts'],
      linesPct: 100,
      branchesPct: 100,
      thresholds: { lines: 80, branches: 75 },
    });
    expect(result.manifest.unitEvidence).toMatchObject({
      reportPath: 'unit-results.json',
      coverageReportPath: 'coverage-summary.json',
    });

    // The ui AC keeps its own contract and stays unverified without a Playwright report.
    expect(result.manifest.entries.find((item) => item.id === 'AC-1')?.status).toBe('unverified');

    expect(result.markdownTable).toContain('## UI Acceptance Criteria');
    expect(result.markdownTable).toContain('## Logic Acceptance Criteria');
    expect(result.markdownTable).toContain(
      '| AC | Requirement | Unit Tests | Coverage | Evidence Artifact | Axe | Status |',
    );
    expect(result.markdownTable).toContain('2 passed / 2 bound');
    expect(result.markdownTable).toContain('lines 100% (>= 80%)');
    expect(result.markdownTable).toContain('branches 100% (>= 75%)');
    expect(result.markdownTable).toContain('src/calc.ts');

    const archivedBytes = await readFile(
      path.join(dir, '.copilot-deliver', 'evidence', 'unit-results.json'),
    );
    expect(createHash('sha256').update(archivedBytes).digest('hex')).toBe(
      entry?.unitEvidence?.reportSha256,
    );

    const integrity = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'logic-sha',
      specPath: 'spec.md',
    });
    expect(integrity.ok).toBe(true);
    expect(integrity.unitEvidenceMismatches).toEqual([]);
  });

  it('verifies the same logic AC from a JUnit XML report with runner custom', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, '.copilot-deliver.json'),
      JSON.stringify({
        evidence: {
          unit: {
            runner: 'custom',
            reportFormat: 'junit',
            coverageFormat: 'istanbul-json-summary',
            reportPath: 'reports/unit-results.xml',
            coverageReportPath: 'reports/coverage-summary.json',
            coverageThresholds: { lines: 80, branches: 75 },
            defaultSourceFiles: [],
          },
        },
      }),
      'utf8',
    );

    const result = await runEvidence({ cwd: dir, specPath: 'spec.md', commitSha: 'junit-sha' });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('verified');
    expect(entry?.unitEvidence).toMatchObject({
      runner: 'custom',
      reportFormat: 'junit',
      passed: 2,
      reportPath: 'unit-results.xml',
    });
    expect(entry?.unitEvidence?.boundTests).toEqual([
      'tests/calc.test.ts money > rounds half up AC-2',
      'tests/calc.test.ts money > formats AC-2',
    ]);
    expect(result.markdownTable).toContain('unit-results.xml (sha256:');
  });

  it('never verifies a logic AC whose bound test is skipped or todo', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, 'reports', 'unit-results.json'),
      JSON.stringify({
        testResults: [
          {
            name: 'tests/calc.test.ts',
            assertionResults: [
              { fullName: 'money rounds half up AC-2', status: 'pending' },
              { fullName: 'money formats AC-2', status: 'todo' },
            ],
          },
        ],
      }),
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'skip-sha',
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('unverified');
    expect(entry?.unitEvidence).toMatchObject({ passed: 0, skipped: 1, todo: 1 });
    expect(entry?.notes).toContain('never count as a pass');
  });

  it('does not verify a logic AC with low coverage, no coverage scope, or an unmatched pattern', async () => {
    const dir = await createLogicProject();

    await writeFile(
      path.join(dir, 'reports', 'coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { total: 10, covered: 5, pct: 50 },
          branches: { total: 4, covered: 1, pct: 25 },
        },
        'src/calc.ts': {
          lines: { total: 10, covered: 5, pct: 50 },
          branches: { total: 4, covered: 1, pct: 25 },
        },
      }),
      'utf8',
    );
    const lowCoverage = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'low-sha',
    });
    const lowEntry = lowCoverage.manifest.entries.find((item) => item.id === 'AC-2');
    expect(lowEntry?.status).toBe('failed');
    expect(lowEntry?.coverage?.linesPct).toBe(50);
    expect(lowEntry?.notes).toContain('below the configured threshold');

    const noScopeDir = await createLogicProject();
    await writeFile(
      path.join(noScopeDir, 'spec.md'),
      '# Money rounding feature\n\n- **AC-1**: The dashboard renders the money summary table.\n- **AC-2** [logic]: Currency amounts are rounded half-up.\n',
      'utf8',
    );
    const noScope = await runEvidence({
      cwd: noScopeDir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'noscope-sha',
    });
    const noScopeEntry = noScope.manifest.entries.find((item) => item.id === 'AC-2');
    expect(noScopeEntry?.status).toBe('unverified');
    expect(noScopeEntry?.coverage).toBeUndefined();
    expect(noScopeEntry?.notes).toContain('No source files declared for this logic AC');

    const typoDir = await createLogicProject();
    await writeFile(
      path.join(typoDir, 'spec.md'),
      '# Money rounding feature\n\n- **AC-2** [logic] [sources: src/calc.ts, src/typo.ts]: Currency amounts are rounded half-up.\n',
      'utf8',
    );
    const typo = await runEvidence({
      cwd: typoDir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'typo-sha',
    });
    const typoEntry = typo.manifest.entries.find((item) => item.id === 'AC-2');
    expect(typoEntry?.status).toBe('failed');
    expect(typoEntry?.notes).toContain('matched no file in the coverage report');
  });

  it('exposes --test-report, --coverage-report and --check on the evidence command', async () => {
    const dir = await createLogicProject();
    const originalWrite = process.stdout.write;
    const captured: string[] = [];
    process.stdout.write = ((chunk: unknown): boolean => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    let generateCode = -1;
    let checkCode = -1;
    let tamperedCode = -1;
    let unpinnedCode = -1;
    try {
      generateCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--spec',
        'spec.md',
        '--test-report',
        'reports/unit-results.json',
        '--coverage-report',
        'reports/coverage-summary.json',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
      checkCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--check',
        '--spec',
        'spec.md',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
      unpinnedCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--check',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
      await writeFile(
        path.join(dir, '.copilot-deliver', 'evidence', 'coverage-summary.json'),
        '{}',
        'utf8',
      );
      tamperedCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--check',
        '--spec',
        'spec.md',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
    } finally {
      process.stdout.write = originalWrite;
    }

    // AC-1 is a ui AC without a Playwright report, so generation itself is not ok.
    expect(generateCode).toBe(1);
    expect(checkCode).toBe(0);
    expect(tamperedCode).toBe(1);
    // Unit evidence is only verifiable against a pinned specification.
    expect(unpinnedCode).toBe(1);
    expect(captured.join('')).toContain('unitEvidenceMismatches');
    expect(captured.join('')).toContain('--spec <path>');
  });

  it('does not verify a logic AC bound through a test file that uses .only()', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, 'tests', 'calc.test.ts'),
      [
        "import { describe, expect, it } from 'vitest';",
        "import { roundHalfUp } from '../src/calc.js';",
        "describe('money', () => {",
        "  it.only('rounds half up AC-2', () => {",
        '    expect(roundHalfUp(2.5)).toBe(2.5);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'only-sha',
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('unverified');
    expect(entry?.notes).toContain('.only()');
  });

  it('does not verify a logic AC bound through a .only.each() test file reported as JUnit XML', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, '.copilot-deliver.json'),
      JSON.stringify({
        evidence: {
          unit: {
            runner: 'custom',
            reportFormat: 'junit',
            coverageFormat: 'istanbul-json-summary',
            reportPath: 'reports/unit-results.xml',
            coverageReportPath: 'reports/coverage-summary.json',
            coverageThresholds: { lines: 80, branches: 75 },
            defaultSourceFiles: [],
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(dir, 'tests', 'calc.test.ts'),
      [
        "import { describe, expect, it } from 'vitest';",
        "import { roundHalfUp } from '../src/calc.js';",
        "describe('money', () => {",
        "  it.only.each([1, 2])('rounds half up AC-2 %s', () => {",
        '    expect(roundHalfUp(2.5)).toBe(2.5);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.xml',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'junit-only-sha',
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('unverified');
    expect(entry?.notes).toContain('.only()');
  });

  it('warns (without failing) when the bound test file was not modified in the current change', async () => {
    const dir = await createLogicProject();
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
    await realGit.addAllAndCommit(dir, 'base fixture');

    // Only the source file changes: the bound test file stays untouched, so the recorded result
    // may come from an older test run.
    await writeFile(
      path.join(dir, 'src', 'calc.ts'),
      `export function roundHalfUp(value: number): number {\n  return Math.round(value * 100) / 100;\n}\n\nexport function formatMoney(value: number): string {\n  return \`$\${roundHalfUp(value).toFixed(2)}\`;\n}\n`,
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'stale-sha',
      git: realGit,
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    // The warning is informational: the criterion is still verified, but a reviewer is told to
    // check that the assertions really cover the requirement.
    expect(entry?.status).toBe('verified');
    expect(entry?.notes).toContain('Stale test warning');
    expect(entry?.notes).toContain('tests/calc.test.ts');
  });
});
