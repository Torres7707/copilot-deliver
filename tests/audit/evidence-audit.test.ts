import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAudit } from '../../src/audit/index.js';
import { DEFAULT_CONFIG_FILENAME, createDefaultConfig, serializeConfig } from '../../src/core/config.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';

const runner = new NodeCommandRunner();
const git = new ExecGitClient(runner);
const tempDirs: string[] = [];

async function runGit(cwd: string, args: string[]): Promise<void> {
  const result = await runner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
}

async function createRepo(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-evidence-audit-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);

  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Test User']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  await runGit(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

async function writeRepoFile(repo: string, relativePath: string, content: string): Promise<void> {
  const target = path.join(repo, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

function unitConfig(overrides: Record<string, unknown>): string {
  return serializeConfig(
    createDefaultConfig({
      evidence: {
        unit: {
          runner: 'vitest',
          reportFormat: 'jest-json',
          reportCommand: 'vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json',
          coverageFormat: 'istanbul-json-summary',
          coverageThresholds: { lines: 80, branches: 75 },
          ...overrides,
        },
      },
    }),
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('ac-evidence-mode-downgraded', () => {
  const BASE_SPEC = `# Checkout

## Acceptance Criteria

- **AC-1**: The dashboard renders the summary table.
- **AC-2**: The total is displayed.
`;

  it('flags a ui -> logic downgrade of an existing AC and allows a newly added logic AC', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(repo, 'docs/specs/checkout.md', BASE_SPEC);
    await git.addAllAndCommit(repo, 'base spec');

    await runGit(repo, ['checkout', '-b', 'feat/downgrade']);
    await writeRepoFile(
      repo,
      'docs/specs/checkout.md',
      `# Checkout

## Acceptance Criteria

- **AC-1** [logic]: The dashboard renders the summary table.
- **AC-2**: The total is displayed.
- **AC-3** [logic]: Currency amounts are rounded half-up.
`,
    );
    await git.addAllAndCommit(repo, 'downgrade AC-1 and add a new logic AC');

    const report = await runAudit({ cwd: repo });
    expect(report.ok).toBe(false);
    const downgrades = report.findings.filter((f) => f.rule === 'ac-evidence-mode-downgraded');
    expect(downgrades).toHaveLength(1);
    expect(downgrades[0]?.severity).toBe('error');
    expect(downgrades[0]?.path).toBe('docs/specs/checkout.md');
    expect(downgrades[0]?.details).toMatchObject({ acId: 'AC-1', before: 'ui', after: 'logic' });
    expect(downgrades[0]?.message).toContain('AC-1');
    expect(report.findingsByClass.antiCheat.some((f) => f.rule === 'ac-evidence-mode-downgraded')).toBe(
      true,
    );
    expect(report.antiCheatOk).toBe(false);
  });

  it('does not flag an AC id that only existed as a prose mention in the base spec', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(
      repo,
      'docs/specs/checkout.md',
      `# Checkout

## Acceptance Criteria

- **AC-1**: The dashboard renders the summary table.

## Risks

- AC-2 was deferred and is not implemented yet.
`,
    );
    await git.addAllAndCommit(repo, 'base spec');

    await runGit(repo, ['checkout', '-b', 'feat/promote-prose-ac']);
    await writeRepoFile(
      repo,
      'docs/specs/checkout.md',
      `# Checkout

## Acceptance Criteria

- **AC-1**: The dashboard renders the summary table.
- **AC-2** [logic]: Currency amounts are rounded half-up.
`,
    );
    await git.addAllAndCommit(repo, 'define AC-2 as a logic criterion');

    const report = await runAudit({ cwd: repo });
    expect(report.findings.filter((f) => f.rule === 'ac-evidence-mode-downgraded')).toEqual([]);
  });

  it('does not flag a newly added logic AC, a deleted spec, or an added spec', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(repo, 'docs/specs/checkout.md', BASE_SPEC);
    await writeRepoFile(repo, 'specs/legacy.md', BASE_SPEC);
    await git.addAllAndCommit(repo, 'base specs');

    await runGit(repo, ['checkout', '-b', 'feat/new-logic']);
    await writeRepoFile(
      repo,
      'docs/specs/checkout.md',
      `# Checkout

## Acceptance Criteria

- **AC-1**: The dashboard renders the summary table.
- **AC-2**: The total is displayed.
- **AC-3** [logic]: Currency amounts are rounded half-up.
`,
    );
    await writeRepoFile(repo, 'specs/added.md', BASE_SPEC);
    await runGit(repo, ['rm', 'specs/legacy.md']);
    await git.addAllAndCommit(repo, 'add new logic AC, add and delete specs');

    const report = await runAudit({ cwd: repo });
    expect(report.findings.filter((f) => f.rule === 'ac-evidence-mode-downgraded')).toEqual([]);
    expect(report.ok).toBe(true);
  });
});

describe('evidence-coverage-threshold-lowered', () => {
  it('flags lowered coverage thresholds in .copilot-deliver.json', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, unitConfig({}));
    await git.addAllAndCommit(repo, 'base config');

    await runGit(repo, ['checkout', '-b', 'feat/lower-thresholds']);
    await writeRepoFile(
      repo,
      DEFAULT_CONFIG_FILENAME,
      unitConfig({ coverageThresholds: { lines: 40, branches: 30 } }),
    );
    await git.addAllAndCommit(repo, 'lower thresholds');

    const report = await runAudit({ cwd: repo });
    expect(report.ok).toBe(false);
    const lowered = report.findings.filter(
      (f) => f.rule === 'evidence-coverage-threshold-lowered',
    );
    expect(lowered).toHaveLength(2);
    expect(lowered.map((f) => f.details?.metric).sort()).toEqual(['branches', 'lines']);
    expect(lowered.every((f) => f.severity === 'error')).toBe(true);
    expect(
      report.findingsByClass.antiCheat.some(
        (f) => f.rule === 'evidence-coverage-threshold-lowered',
      ),
    ).toBe(true);
  });

  it('flags coverageFormat switched to none and a removed evidence.unit block', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, unitConfig({}));
    await git.addAllAndCommit(repo, 'base config');

    await runGit(repo, ['checkout', '-b', 'feat/no-coverage']);
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, unitConfig({ coverageFormat: 'none' }));
    await git.addAllAndCommit(repo, 'disable coverage format');

    const noneReport = await runAudit({ cwd: repo });
    const noneFindings = noneReport.findings.filter(
      (f) => f.rule === 'evidence-coverage-threshold-lowered',
    );
    expect(noneFindings).toHaveLength(1);
    expect(noneFindings[0]?.details).toMatchObject({
      reason: 'coverage-format-none',
      after: 'none',
    });
    expect(noneReport.ok).toBe(false);

    await runGit(repo, ['checkout', 'main']);
    await runGit(repo, ['checkout', '-b', 'feat/drop-unit']);
    await writeRepoFile(
      repo,
      DEFAULT_CONFIG_FILENAME,
      JSON.stringify(
        {
          version: 1,
          mode: 'enforce',
          evidence: {
            outputDir: '.copilot-deliver/evidence',
            viewports: ['1440x900'],
            requireAxe: true,
          },
        },
        null,
        2,
      ),
    );
    await git.addAllAndCommit(repo, 'drop evidence.unit');

    const removedReport = await runAudit({ cwd: repo });
    const removed = removedReport.findings.filter(
      (f) => f.rule === 'evidence-coverage-threshold-lowered',
    );
    expect(removed).toHaveLength(1);
    expect(removed[0]?.details).toMatchObject({ reason: 'unit-removed' });
    expect(removedReport.ok).toBe(false);
  });

  it('does not flag raised thresholds', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, unitConfig({}));
    await git.addAllAndCommit(repo, 'base config');

    await runGit(repo, ['checkout', '-b', 'feat/raise-thresholds']);
    await writeRepoFile(
      repo,
      DEFAULT_CONFIG_FILENAME,
      unitConfig({ coverageThresholds: { lines: 90, branches: 85 } }),
    );
    await git.addAllAndCommit(repo, 'raise thresholds');

    const report = await runAudit({ cwd: repo });
    expect(report.findings.filter((f) => f.rule === 'evidence-coverage-threshold-lowered')).toEqual(
      [],
    );
  });
});

describe('evidence-coverage-threshold-lowered (schema default baseline)', () => {
  function configWithoutThresholds(): string {
    return JSON.stringify(
      {
        version: 1,
        mode: 'enforce',
        evidence: {
          unit: {
            runner: 'vitest',
            reportFormat: 'jest-json',
            reportCommand: 'vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json',
            coverageFormat: 'istanbul-json-summary',
          },
        },
      },
      null,
      2,
    );
  }

  it('flags thresholds introduced below the schema default', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, configWithoutThresholds());
    await git.addAllAndCommit(repo, 'base config without explicit thresholds');

    await runGit(repo, ['checkout', '-b', 'feat/introduce-low-thresholds']);
    const head = JSON.parse(configWithoutThresholds()) as {
      evidence: { unit: Record<string, unknown> };
    };
    head.evidence.unit.coverageThresholds = { lines: 50, branches: 40 };
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, JSON.stringify(head, null, 2));
    await git.addAllAndCommit(repo, 'introduce thresholds below the default');

    const report = await runAudit({ cwd: repo });
    const lowered = report.findings.filter(
      (f) => f.rule === 'evidence-coverage-threshold-lowered',
    );
    expect(lowered).toHaveLength(2);
    expect(lowered.every((f) => f.details?.baseline === 'schema-default')).toBe(true);
    expect(report.ok).toBe(false);
  });

  it('does not flag thresholds introduced at or above the schema default', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, configWithoutThresholds());
    await git.addAllAndCommit(repo, 'base config without explicit thresholds');

    await runGit(repo, ['checkout', '-b', 'feat/introduce-strict-thresholds']);
    const head = JSON.parse(configWithoutThresholds()) as {
      evidence: { unit: Record<string, unknown> };
    };
    head.evidence.unit.coverageThresholds = { lines: 90, branches: 85 };
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, JSON.stringify(head, null, 2));
    await git.addAllAndCommit(repo, 'introduce stricter thresholds');

    const report = await runAudit({ cwd: repo });
    expect(
      report.findings.filter((f) => f.rule === 'evidence-coverage-threshold-lowered'),
    ).toEqual([]);
  });
});

describe('coverage-disabled', () => {
  it('flags coverage.enabled = false in vitest.config.ts', async () => {
    const repo = await createRepo();
    await writeRepoFile(repo, DEFAULT_CONFIG_FILENAME, serializeConfig(createDefaultConfig()));
    await writeRepoFile(
      repo,
      'vitest.config.ts',
      'export default { test: { coverage: { enabled: true } } };\n',
    );
    await git.addAllAndCommit(repo, 'base vitest config');

    await runGit(repo, ['checkout', '-b', 'feat/disable-coverage']);
    await writeRepoFile(
      repo,
      'vitest.config.ts',
      'export default { test: { coverage: { enabled: false } } };\n',
    );
    await git.addAllAndCommit(repo, 'disable coverage');

    const report = await runAudit({ cwd: repo });
    const disabled = report.findings.filter((f) => f.rule === 'coverage-disabled');
    expect(disabled).toHaveLength(1);
    expect(disabled[0]?.severity).toBe('error');
    expect(disabled[0]?.path).toBe('vitest.config.ts');
    expect(report.findingsByClass.antiCheat.some((f) => f.rule === 'coverage-disabled')).toBe(true);
    expect(report.ok).toBe(false);
  });
});
