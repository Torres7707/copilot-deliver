import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG_FILENAME, createDefaultConfig, serializeConfig } from '../../src/core/config.js';
import type { CommandResult, CommandRunner } from '../../src/core/exec.js';
import type { GitClient } from '../../src/core/git.js';
import { MockGitHubClient } from '../../src/core/github-client.js';
import {
  checkNodePath,
  type DoctorCheckItem,
  type DoctorReport,
  isPlaceholderCodeowner,
  runDoctor,
} from '../../src/doctor/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-doctor-')));
  tempDirs.push(dir);
  return dir;
}

function makeFakeRunner(
  overrides: Partial<Record<string, { exitCode: number; stdout?: string; stderr?: string }>> = {},
): CommandRunner {
  const defaults: Record<string, { exitCode: number; stdout?: string; stderr?: string }> = {
    git: { exitCode: 0, stdout: 'git version 2.47.0\n' },
    gh: { exitCode: 0, stdout: 'gh version 2.65.0\n' },
    code: { exitCode: 0, stdout: '1.151.1\n' },
    copilot: { exitCode: 0, stdout: 'copilot 1.0.0\n' },
    ...overrides,
  };

  return {
    async run(cmd, args): Promise<CommandResult> {
      if (cmd === 'code' && args[0] === 'chat' && args[1] === '--help') {
        const entry = overrides['code:chat'] ?? defaults.code;
        if (!entry || entry.exitCode !== 0) {
          return {
            command: cmd,
            args: [...args],
            stdout: '',
            stderr: entry?.stderr ?? 'code: not found',
            exitCode: entry?.exitCode ?? 127,
            durationMs: 1,
          };
        }
        return {
          command: cmd,
          args: [...args],
          stdout:
            overrides['code:chat']?.stdout ??
            'Usage: code chat [options] [prompt]\n  -m --mode <mode>  Chat mode\n',
          stderr: '',
          exitCode: 0,
          durationMs: 1,
        };
      }
      const entry = defaults[cmd] ?? { exitCode: 127, stdout: '', stderr: `${cmd}: not found` };
      return {
        command: cmd,
        args: [...args],
        stdout: entry.stdout ?? '',
        stderr: entry.stderr ?? '',
        exitCode: entry.exitCode,
        durationMs: 1,
      };
    },
    async runShell(command): Promise<CommandResult> {
      return {
        command,
        args: [],
        stdout: '',
        stderr: '',
        exitCode: 0,
        durationMs: 1,
      };
    },
  };
}

function makeFakeGit(isRepo = true): GitClient {
  return {
    isGitRepo: async () => isRepo,
    getRepoRoot: async (cwd) => cwd,
    getCurrentBranch: async () => 'main',
    getHeadSha: async () => '0'.repeat(40),
    resolveRef: async () => '0'.repeat(40),
    getMergeBase: async () => '0'.repeat(40),
    getDiffNameStatus: async () => [],
    getDiffWorkingTreeNameStatus: async () => [],
    listUntrackedFiles: async () => [],
    listIgnoredFiles: async () => [],
    getFileAtRef: async () => null,
    getDiffPatch: async () => '',
    getStatusPorcelain: async () => [],
    worktreeAdd: async () => undefined,
    worktreeRemove: async () => undefined,
    worktreeList: async () => [],
    addAllAndCommit: async () => '0'.repeat(40),
    pushBranch: async () => undefined,
    getRemoteUrl: async () => null,
  };
}

function findCheck(report: DoctorReport, id: string): DoctorCheckItem {
  const item = report.checks.find((check) => check.id === id);
  if (!item) {
    throw new Error(`Expected check "${id}" to exist in report`);
  }
  return item;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('runDoctor', () => {
  it('fails node-version below 22 with upgrade remediation and passes 22+', async () => {
    const cwd = await makeTempDir();

    const oldReport = await runDoctor({
      cwd,
      nodeVersion: 'v20.11.1',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const oldCheck = findCheck(oldReport, 'node-version');
    expect(oldCheck.status).toBe('fail');
    expect(oldCheck.remediation).toMatch(/22/);
    expect(oldReport.ok).toBe(false);

    const badReport = await runDoctor({
      cwd,
      nodeVersion: 'unknown',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(badReport, 'node-version').status).toBe('fail');

    const okReport = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(okReport, 'node-version').status).toBe('pass');
  });

  it('reports git CLI pass when installed and fail with remediation when missing', async () => {
    const cwd = await makeTempDir();

    const present = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(present, 'git').status).toBe('pass');

    const missing = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner({ git: { exitCode: 127, stderr: 'git: command not found' } }),
      git: makeFakeGit(false),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const gitCheck = findCheck(missing, 'git');
    expect(gitCheck.status).toBe('fail');
    expect(gitCheck.remediation).toMatch(/git/i);
    expect(missing.ok).toBe(false);
  });

  it('keeps vscode-ui ready and ok: true even when BOTH code and copilot CLIs are missing (strict or normal)', async () => {
    const cwd = await makeTempDir();
    await mkdir(path.join(cwd, '.github', 'agents'), { recursive: true });
    await mkdir(path.join(cwd, '.github', 'prompts'), { recursive: true });
    await mkdir(path.join(cwd, '.github', 'skills', 'deliver'), { recursive: true });
    await mkdir(path.join(cwd, '.github', 'hooks'), { recursive: true });
    await writeFile(path.join(cwd, '.github', 'agents', 'deliver.agent.md'), '---\nname: deliver\n---\n', 'utf8');
    await writeFile(
      path.join(cwd, '.github', 'agents', 'deliver-verifier.agent.md'),
      '---\nname: deliver-verifier\n---\n',
      'utf8',
    );
    await writeFile(
      path.join(cwd, '.github', 'prompts', 'deliver.prompt.md'),
      '---\nagent: deliver\n---\n',
      'utf8',
    );
    await writeFile(
      path.join(cwd, '.github', 'skills', 'deliver', 'SKILL.md'),
      '---\nname: deliver\ndescription: Run the delivery workflow.\n---\n',
      'utf8',
    );
    await writeFile(
      path.join(cwd, '.github', 'hooks', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
          stop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(cwd, '.github', 'CODEOWNERS'),
      '.github/ @org/maintainers\nscripts/verify.sh @org/maintainers\n.copilot-deliver.json @org/maintainers\n',
      'utf8',
    );
    await writeFile(
      path.join(cwd, DEFAULT_CONFIG_FILENAME),
      serializeConfig(createDefaultConfig()),
      'utf8',
    );

    const baseOpts = {
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner({
        code: { exitCode: 127, stderr: 'not found' },
        copilot: { exitCode: 127, stderr: 'not found' },
      }),
      git: makeFakeGit(true),
      github: new MockGitHubClient({
        authenticated: true,
        branchProtection: {
          branch: 'main',
          protected: true,
          requiresPullRequest: true,
          requiresStatusChecks: true,
          requiresCodeOwnerReviews: true,
        },
      }),
    };

    const report = await runDoctor(baseOpts);
    expect(report.ok).toBe(true);
    expect(findCheck(report, 'vscode-cli').status).toBe('warn');
    expect(findCheck(report, 'copilot-cli').status).toBe('skip');
    expect(findCheck(report, 'vscode-hooks').status).toBe('pass');
    expect(findCheck(report, 'vscode-ui-assets').status).toBe('pass');
    expect(report.modes.find((m) => m.id === 'vscode-ui')?.ready).toBe(true);
    expect(report.modes.find((m) => m.id === 'vscode-agent')?.ready).toBe(false);
    expect(report.modes.find((m) => m.id === 'copilot-cli')?.ready).toBe(false);

    // Even in strict mode, missing copilot stays skip and never fails doctor
    const strictReport = await runDoctor({ ...baseOpts, strict: true });
    expect(findCheck(strictReport, 'copilot-cli').status).toBe('skip');
    expect(strictReport.ok).toBe(true);

    // Present code + copilot marks all 3 modes ready
    const fullReport = await runDoctor({
      ...baseOpts,
      commandRunner: makeFakeRunner(),
    });
    expect(fullReport.modes.every((m) => m.ready)).toBe(true);
    expect(findCheck(fullReport, 'copilot-cli').status).toBe('pass');
    expect(fullReport.ok).toBe(true);
  });

  it('fails vscode-hooks when hooks.json is malformed JSON or missing required fields', async () => {
    const cwd = await makeTempDir();
    await mkdir(path.join(cwd, '.github', 'hooks'), { recursive: true });
    await writeFile(path.join(cwd, '.github', 'hooks', 'hooks.json'), '{ bad', 'utf8');

    const badReport = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(badReport, 'vscode-hooks').status).toBe('fail');
    expect(badReport.modes.find((m) => m.id === 'vscode-ui')?.ready).toBe(false);
    expect(badReport.ok).toBe(false);
  });

  it('checks gh missing (fail), unauthenticated (warn), and authenticated (pass)', async () => {
    const cwd = await makeTempDir();

    const missing = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner({ gh: { exitCode: 127, stderr: 'gh: not found' } }),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(missing, 'gh').status).toBe('fail');
    expect(findCheck(missing, 'branch-protection').status).toBe('skip');

    const unauth = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: false }),
    });
    const unauthGh = findCheck(unauth, 'gh');
    expect(unauthGh.status).toBe('warn');
    expect(unauthGh.remediation).toContain('gh auth login');
    expect(findCheck(unauth, 'branch-protection').status).toBe('skip');

    const auth = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(auth, 'gh').status).toBe('pass');
  });

  it('checks git-repo state and branch-protection statuses and skips', async () => {
    const cwd = await makeTempDir();

    const nonRepo = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(false),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const nonRepoCheck = findCheck(nonRepo, 'git-repo');
    expect(nonRepoCheck.status).toBe('warn');
    expect(nonRepoCheck.remediation).toContain('git init');
    expect(findCheck(nonRepo, 'branch-protection').status).toBe('skip');

    const unprotected = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({
        authenticated: true,
        branchProtection: {
          branch: 'main',
          protected: false,
          requiresPullRequest: false,
          requiresStatusChecks: false,
          requiresCodeOwnerReviews: false,
        },
      }),
    });
    const unprotectedCheck = findCheck(unprotected, 'branch-protection');
    expect(unprotectedCheck.status).toBe('warn');
    expect(unprotectedCheck.details).toMatchObject({
      protected: false,
      requiresPullRequest: false,
      requiresStatusChecks: false,
      requiresCodeOwnerReviews: false,
    });
    expect(unprotectedCheck.remediation).toMatch(/Rulesets|Branch Protection/i);

    const partial = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({
        authenticated: true,
        branchProtection: {
          branch: 'main',
          protected: true,
          requiresPullRequest: true,
          requiresStatusChecks: true,
          requiresCodeOwnerReviews: false,
        },
      }),
    });
    const partialCheck = findCheck(partial, 'branch-protection');
    expect(partialCheck.status).toBe('warn');
    expect(partialCheck.summary).toMatch(/CODEOWNERS/i);
    expect(partialCheck.details).toMatchObject({
      protected: true,
      requiresPullRequest: true,
      requiresStatusChecks: true,
      requiresCodeOwnerReviews: false,
    });

    const active = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({
        authenticated: true,
        branchProtection: {
          branch: 'main',
          protected: true,
          requiresPullRequest: true,
          requiresStatusChecks: true,
          requiresCodeOwnerReviews: true,
        },
      }),
    });
    const activeCheck = findCheck(active, 'branch-protection');
    expect(activeCheck.status).toBe('pass');
    expect(activeCheck.details).toMatchObject({
      protected: true,
      requiresPullRequest: true,
      requiresStatusChecks: true,
      requiresCodeOwnerReviews: true,
    });
  });

  it('checks CODEOWNERS missing, partial, complete, wildcard, un-owning rule, and fallback paths', async () => {
    const missingDir = await makeTempDir();
    const missingReport = await runDoctor({
      cwd: missingDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const missingCheck = findCheck(missingReport, 'codeowners');
    expect(missingCheck.status).toBe('warn');
    expect(missingCheck.remediation).toContain('copilot-deliver init');

    const partialDir = await makeTempDir();
    await mkdir(path.join(partialDir, '.github'), { recursive: true });
    await writeFile(
      path.join(partialDir, '.github', 'CODEOWNERS'),
      '.github/CODEOWNERS @org/maintainers\nscripts/verify.sh @org/maintainers\n',
      'utf8',
    );
    const partialReport = await runDoctor({
      cwd: partialDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const partialCheck = findCheck(partialReport, 'codeowners');
    expect(partialCheck.status).toBe('warn');
    expect(partialCheck.summary).toContain('.github/');
    expect(partialCheck.summary).toContain('.copilot-deliver.json');
    expect(partialCheck.summary).not.toContain('scripts/verify.sh');

    const unownedOverrideDir = await makeTempDir();
    await writeFile(
      path.join(unownedOverrideDir, 'CODEOWNERS'),
      '* @org/maintainers\nscripts/verify.sh\n',
      'utf8',
    );
    const unownedReport = await runDoctor({
      cwd: unownedOverrideDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const unownedCheck = findCheck(unownedReport, 'codeowners');
    expect(unownedCheck.status).toBe('warn');
    expect(unownedCheck.summary).toContain('scripts/verify.sh');

    const docsFallbackDir = await makeTempDir();
    await mkdir(path.join(docsFallbackDir, 'docs'), { recursive: true });
    await writeFile(
      path.join(docsFallbackDir, 'docs', 'CODEOWNERS'),
      '/.github/ @org/maintainers\n/scripts/*.sh @org/maintainers\n*.json @org/maintainers\n',
      'utf8',
    );
    const completeReport = await runDoctor({
      cwd: docsFallbackDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(completeReport, 'codeowners').status).toBe('pass');

    // Placeholder owners trigger warn with details.placeholderOwners
    expect(isPlaceholderCodeowner('@your-org/maintainers')).toBe(true);
    expect(isPlaceholderCodeowner('@your-handle')).toBe(true);
    expect(isPlaceholderCodeowner('@your-username')).toBe(true);
    expect(isPlaceholderCodeowner('@<org>/<team>')).toBe(true);
    expect(isPlaceholderCodeowner('@placeholder-team')).toBe(true);
    expect(isPlaceholderCodeowner('your-email@example.com')).toBe(true);
    expect(isPlaceholderCodeowner('@org/maintainers')).toBe(false);
    expect(isPlaceholderCodeowner('@acme/platform')).toBe(false);
    expect(isPlaceholderCodeowner('eng@acme.io')).toBe(false);

    const placeholderDir = await makeTempDir();
    await mkdir(path.join(placeholderDir, '.github'), { recursive: true });
    await writeFile(
      path.join(placeholderDir, '.github', 'CODEOWNERS'),
      '.github/ @your-org/maintainers\nscripts/verify.sh @your-handle\n.copilot-deliver.json @your-org/maintainers\n',
      'utf8',
    );
    const placeholderReport = await runDoctor({
      cwd: placeholderDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const placeholderCheck = findCheck(placeholderReport, 'codeowners');
    expect(placeholderCheck.status).toBe('warn');
    expect(placeholderCheck.details?.placeholderOwners).toEqual([
      '@your-org/maintainers',
      '@your-handle',
    ]);
    expect(placeholderCheck.remediation).toMatch(/real GitHub team/i);
  });

  it('checks .copilot-deliver.json missing (warn), invalid JSON or schema (fail), and valid (pass)', async () => {
    const missingDir = await makeTempDir();
    const missingReport = await runDoctor({
      cwd: missingDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const missingCheck = findCheck(missingReport, 'config');
    expect(missingCheck.status).toBe('warn');
    expect(missingCheck.remediation).toContain('copilot-deliver init');

    const badJsonDir = await makeTempDir();
    await writeFile(path.join(badJsonDir, DEFAULT_CONFIG_FILENAME), '{ broken json', 'utf8');
    const badJsonReport = await runDoctor({
      cwd: badJsonDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const badJsonCheck = findCheck(badJsonReport, 'config');
    expect(badJsonCheck.status).toBe('fail');
    expect(badJsonCheck.summary).toMatch(/parse JSON/i);
    expect(badJsonReport.ok).toBe(false);

    const badSchemaDir = await makeTempDir();
    await writeFile(
      path.join(badSchemaDir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({ version: 99 }),
      'utf8',
    );
    const badSchemaReport = await runDoctor({
      cwd: badSchemaDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(badSchemaReport, 'config').status).toBe('fail');
    expect(badSchemaReport.ok).toBe(false);

    const validDir = await makeTempDir();
    await writeFile(
      path.join(validDir, DEFAULT_CONFIG_FILENAME),
      serializeConfig(createDefaultConfig()),
      'utf8',
    );
    const validReport = await runDoctor({
      cwd: validDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(findCheck(validReport, 'config').status).toBe('pass');

    // Summary counts match check items exactly
    const expected = { pass: 0, warn: 0, fail: 0, skip: 0 };
    for (const check of validReport.checks) {
      expected[check.status] += 1;
    }
    expect(validReport.checks).toHaveLength(14);
    expect(validReport.checks.map((c) => c.id)).toEqual([
      'node-version',
      'git',
      'vscode-cli',
      'gh',
      'copilot-cli',
      'git-repo',
      'vscode-hooks',
      'vscode-ui-assets',
      'branch-protection',
      'codeowners',
      'config',
      'unit-evidence',
      'runner-models',
      'node-path',
    ]);
    expect(validReport.summary).toEqual(expected);
    expect(validReport.ok).toBe(expected.fail === 0);
  });
});

describe('unit-evidence doctor check', () => {
  async function runForUnitConfig(unit: unknown | null): Promise<DoctorReport> {
    const cwd = await makeTempDir();
    if (unit !== null) {
      const config: Record<string, unknown> = { version: 1, mode: 'enforce' };
      if (unit !== undefined) {
        config.evidence = { unit };
      }
      await writeFile(path.join(cwd, DEFAULT_CONFIG_FILENAME), JSON.stringify(config), 'utf8');
    }
    return runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
  }

  it('passes for a fully configured project and never fails a custom junit runner', async () => {
    const configured = await runForUnitConfig({
      runner: 'vitest',
      reportFormat: 'jest-json',
      reportCommand: 'vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: { lines: 80, branches: 75 },
    });
    const configuredCheck = findCheck(configured, 'unit-evidence');
    expect(configuredCheck.status).toBe('pass');

    const customJunit = await runForUnitConfig({
      runner: 'custom',
      reportFormat: 'junit',
      reportCommand: 'my-runner --junit .copilot-deliver/unit-results.xml',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: { lines: 80, branches: 75 },
    });
    const customCheck = findCheck(customJunit, 'unit-evidence');
    expect(customCheck.status).toBe('pass');
    expect(customCheck.status).not.toBe('fail');
    expect(customJunit.ok).toBe(true);
  });

  it('passes a custom runner that emits a machine-parseable report and honours schema defaults', async () => {
    const customJson = await runForUnitConfig({
      runner: 'custom',
      reportFormat: 'jest-json',
      reportCommand: 'my-runner --json .copilot-deliver/unit-results.json',
      coverageFormat: 'istanbul-json-summary',
    });
    const customJsonCheck = findCheck(customJson, 'unit-evidence');
    expect(customJsonCheck.status).toBe('pass');
    expect(customJsonCheck.details).toMatchObject({
      coverageThresholds: { lines: 80, branches: 75 },
    });

    // A config without an evidence.unit block resolves to the schema defaults, so the check warns
    // about the missing reportCommand instead of claiming there is no configuration at all.
    const defaults = await runForUnitConfig(undefined);
    const defaultsCheck = findCheck(defaults, 'unit-evidence');
    expect(defaultsCheck.status).toBe('warn');
    expect(defaultsCheck.summary).toContain('reportCommand');
    expect(defaultsCheck.details).toMatchObject({ hasUnitBlock: false, runner: 'custom' });
  });

  it('warns when reportCommand is missing or coverageFormat is none, naming the config keys', async () => {
    const noCommand = await runForUnitConfig({
      runner: 'jest',
      reportFormat: 'jest-json',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: { lines: 80, branches: 75 },
    });
    const noCommandCheck = findCheck(noCommand, 'unit-evidence');
    expect(noCommandCheck.status).toBe('warn');
    expect(noCommandCheck.summary).toContain('reportCommand');
    expect(noCommandCheck.remediation).toContain('evidence.unit.reportCommand');
    expect(noCommandCheck.remediation).toContain('evidence.unit.reportFormat');
    expect(noCommandCheck.remediation).toContain('evidence.unit.coverageFormat');
    expect(noCommandCheck.remediation).toContain('evidence.unit.coverageThresholds');

    const noCoverage = await runForUnitConfig({
      runner: 'mocha',
      reportFormat: 'junit',
      reportCommand: 'mocha --reporter mocha-junit-reporter',
      coverageFormat: 'none',
      coverageThresholds: { lines: 80, branches: 75 },
    });
    const noCoverageCheck = findCheck(noCoverage, 'unit-evidence');
    expect(noCoverageCheck.status).toBe('warn');
    expect(noCoverageCheck.summary).toContain('coverageFormat');

    const unparseable = await runForUnitConfig({
      runner: 'custom',
      reportFormat: 'custom',
      reportCommand: 'my-runner',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: { lines: 80, branches: 75 },
    });
    expect(findCheck(unparseable, 'unit-evidence').status).toBe('warn');

    const legacy = await runForUnitConfig(undefined);
    expect(findCheck(legacy, 'unit-evidence').status).toBe('warn');
  });

  it('skips when the project has no .copilot-deliver.json', async () => {
    const report = await runForUnitConfig(null);
    const check = findCheck(report, 'unit-evidence');
    expect(check.status).toBe('skip');
    expect(check.summary).toContain(DEFAULT_CONFIG_FILENAME);
  });
});

describe('runner-models doctor check', () => {
  async function runWithRunnerConfig(runner: Record<string, unknown>): Promise<DoctorReport> {
    const cwd = await makeTempDir();
    await writeFile(
      path.join(cwd, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({ version: 1, mode: 'enforce', runner }),
      'utf8',
    );
    return runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
  }

  it('warns (never fails) when the headless models are not configured', async () => {
    const report = await runWithRunnerConfig({});
    const check = findCheck(report, 'runner-models');

    expect(check.status).toBe('warn');
    expect(check.summary).toContain('runner.implementerModel');
    expect(check.summary).toContain('runner.verifierModel');
    expect(check.remediation).toContain('runner.implementerModel');
    // Mode 1 (VS Code Agent UI) needs no model, so doctor stays green.
    expect(report.ok).toBe(true);
  });

  it('passes when two distinct models are configured and warns when they are identical', async () => {
    const configured = await runWithRunnerConfig({
      implementerModel: 'local-implementer-model',
      verifierModel: 'local-verifier-model',
    });
    const configuredCheck = findCheck(configured, 'runner-models');
    expect(configuredCheck.status).toBe('pass');
    expect(configured.ok).toBe(true);

    const identical = await runWithRunnerConfig({
      implementerModel: 'same-model',
      verifierModel: ' SAME-Model ',
    });
    const identicalCheck = findCheck(identical, 'runner-models');
    expect(identicalCheck.status).toBe('warn');
    expect(identicalCheck.summary).toContain('must differ');
    expect(identical.ok).toBe(true);
  });

  it('skips when the project has no configuration file', async () => {
    const cwd = await makeTempDir();
    const report = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });

    expect(findCheck(report, 'runner-models').status).toBe('skip');
    expect(report.ok).toBe(true);
  });
});

describe('node-path doctor check', () => {
  it('passes for standard POSIX system directories on darwin and linux', async () => {
    const cwd = await makeTempDir();
    const standardPaths = [
      '/usr/bin/node',
      '/bin/node',
      '/usr/local/bin/node',
      '/opt/homebrew/bin/node',
      '/usr/local/bin/../bin/node',
    ];

    for (const platform of ['darwin', 'linux'] as const) {
      for (const execPath of standardPaths) {
        const direct = checkNodePath(execPath, platform);
        expect(direct.id).toBe('node-path');
        expect(direct.status, `expected pass for ${execPath} on ${platform}`).toBe('pass');
        expect(direct.details?.standardPosixDir).toBe(true);

        const report = await runDoctor({
          cwd,
          nodeVersion: 'v22.14.0',
          nodeExecPath: execPath,
          platform,
          commandRunner: makeFakeRunner(),
          git: makeFakeGit(true),
          github: new MockGitHubClient({ authenticated: true }),
        });
        expect(findCheck(report, 'node-path').status).toBe('pass');
        expect(report.ok).toBe(true);
      }
    }
  });

  it('warns without failing doctor for non-standard or version-manager POSIX paths', async () => {
    const cwd = await makeTempDir();
    await mkdir(path.join(cwd, '.github', 'agents'), { recursive: true });
    await mkdir(path.join(cwd, '.github', 'prompts'), { recursive: true });
    await mkdir(path.join(cwd, '.github', 'skills', 'deliver'), { recursive: true });
    await mkdir(path.join(cwd, '.github', 'hooks'), { recursive: true });
    await writeFile(path.join(cwd, '.github', 'agents', 'deliver.agent.md'), '---\nname: deliver\n---\n', 'utf8');
    await writeFile(
      path.join(cwd, '.github', 'agents', 'deliver-verifier.agent.md'),
      '---\nname: deliver-verifier\n---\n',
      'utf8',
    );
    await writeFile(
      path.join(cwd, '.github', 'prompts', 'deliver.prompt.md'),
      '---\nagent: deliver\n---\n',
      'utf8',
    );
    await writeFile(
      path.join(cwd, '.github', 'skills', 'deliver', 'SKILL.md'),
      '---\nname: deliver\ndescription: Run delivery.\n---\n',
      'utf8',
    );
    await writeFile(
      path.join(cwd, '.github', 'hooks', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
          stop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
        },
      }),
      'utf8',
    );

    const cases: Array<{ execPath: string; versionManager?: string }> = [
      { execPath: '/home/dev/.local/state/fnm_multishells/12345_1700000000000/bin/node', versionManager: 'fnm' },
      { execPath: '/home/dev/.local/share/fnm/node-versions/v22.14.0/installation/bin/node', versionManager: 'fnm' },
      { execPath: '/home/dev/.nvm/versions/node/v22.14.0/bin/node', versionManager: 'nvm' },
      { execPath: '/home/dev/.volta/tools/image/node/22.14.0/bin/node', versionManager: 'volta' },
      { execPath: '/home/dev/.asdf/installs/nodejs/22.14.0/bin/node', versionManager: 'asdf' },
      { execPath: '/home/dev/.local/share/mise/installs/node/22.14.0/bin/node', versionManager: 'mise' },
      { execPath: '/opt/custom/node-22/bin/node' },
      { execPath: '/usr/bin/nested/node' },
      { execPath: '' },
      { execPath: 'node' },
    ];

    for (const platform of ['darwin', 'linux'] as const) {
      for (const tc of cases) {
        const direct = checkNodePath(tc.execPath, platform);
        expect(direct.status, `expected warn for ${tc.execPath} on ${platform}`).toBe('warn');
        expect(direct.details?.standardPosixDir).toBe(false);
        expect(direct.summary).toContain('.github/hooks/hooks.json');
        expect(direct.summary).toContain('127');
        expect(direct.remediation).toContain('code <repo>');
        expect(direct.remediation).toMatch(/symlink/i);
        if (tc.versionManager !== undefined) {
          expect(direct.details?.versionManager).toBe(tc.versionManager);
        } else {
          expect(direct.details?.versionManager).toBeUndefined();
        }
      }
    }

    const report = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      nodeExecPath: '/home/dev/.local/state/fnm_multishells/12345_1700000000000/bin/node',
      platform: 'darwin',
      commandRunner: makeFakeRunner(),
      git: makeFakeGit(true),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const check = findCheck(report, 'node-path');
    expect(check.status).toBe('warn');
    expect(report.ok).toBe(true);
    expect(report.modes.every((m) => m.ready)).toBe(true);
  });

  it('skips the POSIX GUI PATH check on Windows', async () => {
    const cwd = await makeTempDir();
    for (const execPath of [
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Users\\dev\\AppData\\Local\\fnm_multishells\\123\\node.exe',
    ]) {
      const direct = checkNodePath(execPath, 'win32');
      expect(direct.status).toBe('skip');

      const report = await runDoctor({
        cwd,
        nodeVersion: 'v22.14.0',
        nodeExecPath: execPath,
        platform: 'win32',
        commandRunner: makeFakeRunner(),
        git: makeFakeGit(true),
        github: new MockGitHubClient({ authenticated: true }),
      });
      expect(findCheck(report, 'node-path').status).toBe('skip');
      expect(report.ok).toBe(true);
    }
  });
});
