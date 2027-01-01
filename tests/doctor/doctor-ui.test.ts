import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG_FILENAME } from '../../src/core/config.js';
import type { CommandResult, CommandRunner } from '../../src/core/exec.js';
import type { GitClient } from '../../src/core/git.js';
import { MockGitHubClient } from '../../src/core/github-client.js';
import {
  type DoctorReport,
  runDoctor,
  runUiPreflight,
  type UiPreflightCheck,
  type UiPreflightReport,
} from '../../src/doctor/index.js';

const spawnMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('external command forbidden during UI preflight');
  }),
);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, spawn: spawnMock };
});

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-doctor-ui-')));
  tempDirs.push(dir);
  return dir;
}

function hooksPayload(events: Record<string, unknown>): string {
  return JSON.stringify({ version: 1, hooks: events }, null, 2);
}

const DEFAULT_HOOKS = hooksPayload({
  preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
  agentStop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
});

const DEFAULT_SETTINGS = JSON.stringify({ 'chat.agentHost.handoffs.enabled': true }, null, 2);

const DEFAULT_CONFIG = JSON.stringify(
  {
    version: 1,
    mode: 'enforce',
    commands: { test: 'vitest run' },
    evidence: {
      outputDir: '.copilot-deliver/evidence',
      viewports: ['1440x900', '390x844'],
      requireAxe: true,
      playwrightReportPath: '.copilot-deliver/evidence/playwright-raw.json',
      axeReportPath: '.copilot-deliver/evidence/axe.json',
      unit: {
        runner: 'vitest',
        reportFormat: 'jest-json',
        reportCommand: 'vitest run --reporter=json',
        coverageFormat: 'istanbul-json-summary',
      },
    },
  },
  null,
  2,
);

const DEFAULT_PACKAGE_JSON = JSON.stringify(
  {
    name: 'ui-preflight-fixture',
    scripts: { test: 'vitest run' },
    devDependencies: { '@playwright/test': '^1.50.0' },
  },
  null,
  2,
);

async function writeProjectFile(cwd: string, relPath: string, content: string): Promise<void> {
  const fullPath = path.join(cwd, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, 'utf8');
}

async function makeUiProject(): Promise<string> {
  const cwd = await makeTempDir();
  await writeProjectFile(cwd, '.github/agents/deliver.agent.md', '---\nname: deliver\n---\n');
  await writeProjectFile(
    cwd,
    '.github/agents/deliver-verifier.agent.md',
    '---\nname: deliver-verifier\ntools: [read, search]\n---\n',
  );
  await writeProjectFile(cwd, '.github/prompts/deliver.prompt.md', '---\nagent: deliver\n---\n');
  await writeProjectFile(
    cwd,
    '.github/skills/deliver/SKILL.md',
    '---\nname: deliver\ndescription: Run the delivery workflow.\n---\n',
  );
  await writeProjectFile(cwd, '.github/hooks/hooks.json', DEFAULT_HOOKS);
  await writeProjectFile(cwd, '.vscode/settings.json', DEFAULT_SETTINGS);
  await writeProjectFile(cwd, DEFAULT_CONFIG_FILENAME, DEFAULT_CONFIG);
  await writeProjectFile(cwd, 'package.json', DEFAULT_PACKAGE_JSON);
  return cwd;
}

function makeUiFakeGit(overrides: Partial<GitClient> = {}): GitClient {
  return {
    isGitRepo: async () => true,
    getRepoRoot: async (cwd) => cwd,
    getCurrentBranch: async () => 'feat/order-export',
    getHeadSha: async () => 'a'.repeat(40),
    resolveRef: async () => null,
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
    ...overrides,
  };
}

function makeDoctorFakeRunner(): CommandRunner {
  const run = async (cmd: string, args: string[]): Promise<CommandResult> => {
    const stdout =
      cmd === 'git'
        ? 'git version 2.47.0\n'
        : cmd === 'gh'
          ? 'gh version 2.65.0\n'
          : cmd === 'code'
            ? args[0] === 'chat'
              ? 'Usage: code chat [options] [prompt]\n  -m --mode <mode>\n'
              : '1.151.1\n'
            : cmd === 'copilot'
              ? 'copilot 1.0.0\n'
              : '';
    return { command: cmd, args: [...args], stdout, stderr: '', exitCode: 0, durationMs: 1 };
  };
  return {
    run,
    async runShell(command): Promise<CommandResult> {
      return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
    },
  };
}

function getCheck(report: UiPreflightReport, id: string): UiPreflightCheck {
  const check = report.staticReadiness.checks.find((item) => item.id === id);
  if (!check) {
    throw new Error(`Expected UI preflight check "${id}"`);
  }
  return check;
}

function getDoctorCheck(report: DoctorReport, id: string) {
  const check = report.checks.find((item) => item.id === id);
  if (!check) {
    throw new Error(`Expected doctor check "${id}"`);
  }
  return check;
}

afterEach(async () => {
  spawnMock.mockClear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('runUiPreflight', () => {
  it('does not invoke external code, gh, or copilot CLIs and passes static readiness without them', async () => {
    const cwd = await makeUiProject();
    const report = await runUiPreflight({
      cwd,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });

    expect(spawnMock).not.toHaveBeenCalled();
    expect(report.protocolVersion).toBe('ui-v1');
    expect(report.ok).toBe(true);
    expect(report.ready).toBe(true);
    expect(report.staticReadiness.blockers).toEqual([]);
    expect(report.staticReadiness.checks.map((check) => check.id)).toEqual([
      'node-version',
      'git-repo',
      'ui-assets',
      'ui-live-signal',
      'ui-policy',
      'ui-report-adapter',
      'ui-tests',
      'ui-branch',
    ]);
    expect(report.staticReadiness.summary).toEqual({
      pass: 8,
      warn: 0,
      fail: 0,
      skip: 0,
      unknown: 0,
    });
    expect(getCheck(report, 'ui-assets').category).toBe('static_assets');
    expect(getCheck(report, 'ui-live-signal').category).toBe('live_signal');
    expect(getCheck(report, 'ui-policy').category).toBe('policy_allowance');
    expect(getCheck(report, 'ui-report-adapter').category).toBe('report_adapter');
    expect(getCheck(report, 'ui-tests').category).toBe('tests');
    expect(getCheck(report, 'ui-branch').category).toBe('branch');
  });

  it('separates static readiness, actual capabilities, and unknown authorization without treating profiles as approval', async () => {
    const cwd = await makeUiProject();
    await writeProjectFile(
      cwd,
      '.copilot-deliver/ui-prefs.json',
      JSON.stringify({
        version: 1,
        projects: {
          'w-0123456789abcdef': {
            trustAnchor: { baseRef: 'refs/remotes/origin/main', reviewedCommit: 'a'.repeat(40) },
            handoff: { agent: 'deliver-verifier', model: 'model-b' },
          },
        },
      }),
    );
    await writeProjectFile(
      cwd,
      '.github/copilot-deliver/trusted-specs.json',
      JSON.stringify({ version: 1, specs: [] }),
    );
    await writeProjectFile(
      cwd,
      '.copilot-deliver/state/ui-v1/approvals/approval-1.json',
      JSON.stringify({ status: 'approved', humanApprovalVerified: true }),
    );

    const report = await runUiPreflight({
      cwd,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });

    expect(report.ready).toBe(true);
    expect(report.nativeCardEnabled).toBe(false);
    expect(report.capabilities.nativeHandoffCard).toMatchObject({
      status: 'disabled',
      verified: false,
      enabled: false,
    });
    expect(report.capabilities.nativeHandoffCard.downgrade).toMatch(/fresh.*chat/i);
    expect(report.capabilities.liveHostSignal).toMatchObject({
      status: 'unknown',
      verified: false,
      enabled: false,
    });
    expect(report.capabilities.readOnlyVerifierTools).toMatchObject({
      status: 'unknown',
      verified: false,
      enabled: false,
    });
    expect(report.capabilities.modelIdentity).toMatchObject({
      status: 'unknown',
      verified: false,
      enabled: false,
    });
    expect(report.capabilities.reviewReceipt).toMatchObject({
      status: 'unknown',
      verified: false,
      enabled: false,
    });
    expect(report.capabilities.independentPass).toMatchObject({
      status: 'disabled',
      verified: false,
      enabled: false,
    });
    expect(report.authorization).toMatchObject({
      status: 'unknown',
      humanApprovalVerified: false,
      approvalSource: 'unknown',
      independentPassEnabled: false,
      existingProfileIsApproval: false,
    });
    expect(report.authorization.summary).toMatch(/profile/i);
    expect(report.downgrades.map((item) => item.id)).toEqual(
      expect.arrayContaining(['manual-fresh-chat', 'independent-pass-disabled']),
    );
    expect(report.userMessage).not.toMatch(/\bsuccess/i);
  });

  it('accepts legacy stop and new agentStop hooks while rejecting unknown runtime signal events', async () => {
    const legacyDir = await makeUiProject();
    await writeProjectFile(
      legacyDir,
      '.github/hooks/hooks.json',
      hooksPayload({
        preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
        stop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
      }),
    );
    const legacyReport = await runUiPreflight({
      cwd: legacyDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    expect(legacyReport.ready).toBe(true);
    const legacyLive = getCheck(legacyReport, 'ui-live-signal');
    expect(legacyLive.status).toBe('pass');
    expect(legacyLive.details).toMatchObject({
      allowed: true,
      stopSignal: 'stop',
      stop: true,
      agentStop: false,
      legacyStopOnly: true,
    });
    expect(legacyLive.downgrade).toMatch(/legacy stop/i);
    expect(legacyReport.capabilities.liveHostSignal.status).toBe('unknown');

    const newDir = await makeUiProject();
    await writeProjectFile(
      newDir,
      '.github/hooks/hooks.json',
      hooksPayload({
        preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
        agentStop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
      }),
    );
    const newReport = await runUiPreflight({
      cwd: newDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    expect(newReport.ready).toBe(true);
    expect(getCheck(newReport, 'ui-live-signal').details).toMatchObject({
      allowed: true,
      stopSignal: 'agentStop',
      stop: false,
      agentStop: true,
      legacyStopOnly: false,
    });

    const unknownDir = await makeUiProject();
    await writeProjectFile(
      unknownDir,
      '.github/hooks/hooks.json',
      hooksPayload({
        preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
        onStop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
      }),
    );
    const unknownReport = await runUiPreflight({
      cwd: unknownDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const unknownLive = getCheck(unknownReport, 'ui-live-signal');
    expect(unknownLive.status).toBe('fail');
    expect(unknownLive.details).toMatchObject({
      allowed: false,
      stopSignal: null,
      unknownSignalEvents: ['onStop'],
    });
    expect(unknownReport.ready).toBe(false);
    expect(unknownReport.staticReadiness.blockers).toContain('ui-live-signal');
  });

  it('treats policy disabled or unset as an actionable downgrade and never enables the native card from policy alone', async () => {
    const disabledDir = await makeUiProject();
    await writeProjectFile(
      disabledDir,
      '.vscode/settings.json',
      JSON.stringify({ 'chat.agentHost.handoffs.enabled': false }),
    );
    const disabledReport = await runUiPreflight({
      cwd: disabledDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const disabledPolicy = getCheck(disabledReport, 'ui-policy');
    expect(disabledPolicy.status).toBe('warn');
    expect(disabledPolicy.details).toMatchObject({ policy: 'disabled', policyAllowed: false });
    expect(disabledPolicy.remediation).toMatch(/chat\.agentHost\.handoffs\.enabled/);
    expect(disabledReport.capabilities.nativeHandoffCard).toMatchObject({
      status: 'disabled',
      enabled: false,
      reasonCode: 'POLICY_DISABLED',
    });
    expect(disabledReport.ready).toBe(true);
    expect(disabledReport.downgrades.some((item) => /fresh.*chat/i.test(item.action))).toBe(true);

    const unsetDir = await makeUiProject();
    await rm(path.join(unsetDir, '.vscode', 'settings.json'));
    const unsetReport = await runUiPreflight({
      cwd: unsetDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const unsetPolicy = getCheck(unsetReport, 'ui-policy');
    expect(unsetPolicy.status).toBe('warn');
    expect(unsetPolicy.details).toMatchObject({ policy: 'unset', policyAllowed: false });
    expect(unsetReport.capabilities.nativeHandoffCard.enabled).toBe(false);

    const enabledDir = await makeUiProject();
    const enabledReport = await runUiPreflight({
      cwd: enabledDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const enabledPolicy = getCheck(enabledReport, 'ui-policy');
    expect(enabledPolicy.status).toBe('pass');
    expect(enabledPolicy.details).toMatchObject({ policy: 'enabled', policyAllowed: true });
    expect(enabledReport.capabilities.nativeHandoffCard).toMatchObject({
      status: 'disabled',
      enabled: false,
      reasonCode: 'P1_UNVERIFIED',
    });
  });

  it('blocks on missing or invalid report config with actionable remediation', async () => {
    const missingDir = await makeUiProject();
    await rm(path.join(missingDir, DEFAULT_CONFIG_FILENAME));
    const missingReport = await runUiPreflight({
      cwd: missingDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const missingCheck = getCheck(missingReport, 'ui-report-adapter');
    expect(missingCheck.status).toBe('warn');
    expect(missingCheck.blocking).toBe(true);
    expect(missingCheck.details).toMatchObject({ exists: false, hasEvidenceConfig: false });
    expect(missingCheck.remediation).toMatch(/copilot-deliver init|evidence/i);
    expect(missingReport.ready).toBe(false);
    expect(missingReport.staticReadiness.blockers).toContain('ui-report-adapter');
    expect(missingReport.authorization.status).toBe('unknown');

    const noEvidenceDir = await makeUiProject();
    await writeProjectFile(
      noEvidenceDir,
      DEFAULT_CONFIG_FILENAME,
      JSON.stringify({ version: 1, mode: 'enforce' }),
    );
    const noEvidenceReport = await runUiPreflight({
      cwd: noEvidenceDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const noEvidenceCheck = getCheck(noEvidenceReport, 'ui-report-adapter');
    expect(noEvidenceCheck.status).toBe('warn');
    expect(noEvidenceCheck.blocking).toBe(true);
    expect(noEvidenceCheck.summary).toMatch(/missing report config/i);
    expect(noEvidenceCheck.details).toMatchObject({ hasEvidenceConfig: false });
    expect(noEvidenceReport.ready).toBe(false);

    const invalidDir = await makeUiProject();
    await writeProjectFile(invalidDir, DEFAULT_CONFIG_FILENAME, '{ bad json');
    const invalidReport = await runUiPreflight({
      cwd: invalidDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const invalidCheck = getCheck(invalidReport, 'ui-report-adapter');
    expect(invalidCheck.status).toBe('fail');
    expect(invalidCheck.blocking).toBe(true);
    expect(invalidReport.ready).toBe(false);

    const validDir = await makeUiProject();
    const validReport = await runUiPreflight({
      cwd: validDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const validCheck = getCheck(validReport, 'ui-report-adapter');
    expect(validCheck.status).toBe('pass');
    expect(validCheck.details).toMatchObject({
      hasEvidenceConfig: true,
      requireAxe: true,
      viewports: ['1440x900', '390x844'],
      playwrightReportPath: '.copilot-deliver/evidence/playwright-raw.json',
    });
  });

  it('blocks on missing required assets and dependencies with remediation', async () => {
    const missingAssetDir = await makeUiProject();
    await rm(path.join(missingAssetDir, '.github', 'agents', 'deliver-verifier.agent.md'));
    const missingAssetReport = await runUiPreflight({
      cwd: missingAssetDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const assetsCheck = getCheck(missingAssetReport, 'ui-assets');
    expect(assetsCheck.status).toBe('warn');
    expect(assetsCheck.blocking).toBe(true);
    expect(assetsCheck.remediation).toMatch(/copilot-deliver init/i);
    expect(missingAssetReport.ready).toBe(false);
    expect(missingAssetReport.staticReadiness.blockers).toContain('ui-assets');

    const oldNodeReport = await runUiPreflight({
      cwd: await makeUiProject(),
      git: makeUiFakeGit(),
      nodeVersion: 'v20.11.1',
    });
    expect(getCheck(oldNodeReport, 'node-version').status).toBe('fail');
    expect(getCheck(oldNodeReport, 'node-version').blocking).toBe(true);
    expect(getCheck(oldNodeReport, 'node-version').remediation).toMatch(/22/);
    expect(oldNodeReport.ready).toBe(false);

    const nonRepoReport = await runUiPreflight({
      cwd: await makeUiProject(),
      git: makeUiFakeGit({ isGitRepo: async () => false }),
      nodeVersion: 'v22.14.0',
    });
    expect(getCheck(nonRepoReport, 'git-repo').status).toBe('fail');
    expect(getCheck(nonRepoReport, 'git-repo').blocking).toBe(true);
    expect(getCheck(nonRepoReport, 'ui-branch').status).toBe('skip');
    expect(nonRepoReport.ready).toBe(false);

    const missingHooksDir = await makeUiProject();
    await rm(path.join(missingHooksDir, '.github', 'hooks', 'hooks.json'));
    const missingHooksReport = await runUiPreflight({
      cwd: missingHooksDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    expect(getCheck(missingHooksReport, 'ui-live-signal').status).toBe('fail');
    expect(getCheck(missingHooksReport, 'ui-live-signal').blocking).toBe(true);
    expect(missingHooksReport.ready).toBe(false);
  });

  it('reports branch state with detached HEAD pause and baseline/feature downgrade guidance', async () => {
    const baselineReport = await runUiPreflight({
      cwd: await makeUiProject(),
      git: makeUiFakeGit({ getCurrentBranch: async () => 'main' }),
      nodeVersion: 'v22.14.0',
    });
    const baselineCheck = getCheck(baselineReport, 'ui-branch');
    expect(baselineCheck.status).toBe('pass');
    expect(baselineCheck.details).toMatchObject({
      branch: 'main',
      baseline: true,
      detached: false,
      deliveryMode: 'create_delivery_branch_after_stage0',
    });
    expect(baselineCheck.summary).toMatch(/Stage 0/);

    const featureReport = await runUiPreflight({
      cwd: await makeUiProject(),
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const featureCheck = getCheck(featureReport, 'ui-branch');
    expect(featureCheck.status).toBe('pass');
    expect(featureCheck.details).toMatchObject({
      branch: 'feat/order-export',
      baseline: false,
      deliveryMode: 'continue_in_place',
    });

    const detachedReport = await runUiPreflight({
      cwd: await makeUiProject(),
      git: makeUiFakeGit({ getCurrentBranch: async () => 'HEAD' }),
      nodeVersion: 'v22.14.0',
    });
    const detachedCheck = getCheck(detachedReport, 'ui-branch');
    expect(detachedCheck.status).toBe('warn');
    expect(detachedCheck.blocking).toBe(true);
    expect(detachedCheck.details).toMatchObject({ detached: true, branch: null });
    expect(detachedCheck.remediation).toMatch(/git (switch|checkout)/);
    expect(detachedReport.ready).toBe(false);
    expect(detachedReport.staticReadiness.blockers).toContain('ui-branch');

    const dirtyReport = await runUiPreflight({
      cwd: await makeUiProject(),
      git: makeUiFakeGit({ getStatusPorcelain: async () => [' M src/app.ts'] }),
      nodeVersion: 'v22.14.0',
    });
    const dirtyCheck = getCheck(dirtyReport, 'ui-branch');
    expect(dirtyCheck.status).toBe('warn');
    expect(dirtyCheck.blocking).toBe(false);
    expect(dirtyCheck.details).toMatchObject({ dirty: true, dirtyCount: 1 });
    expect(dirtyCheck.remediation).toMatch(/Commit or stash/i);
    expect(dirtyReport.ready).toBe(true);
  });

  it('warns on missing test setup without blocking Stage 0 and notes the Playwright downgrade', async () => {
    const noTestsDir = await makeUiProject();
    await rm(path.join(noTestsDir, 'package.json'));
    await writeProjectFile(
      noTestsDir,
      DEFAULT_CONFIG_FILENAME,
      JSON.stringify({
        version: 1,
        mode: 'enforce',
        evidence: {
          outputDir: '.copilot-deliver/evidence',
          viewports: ['1440x900', '390x844'],
          requireAxe: true,
          unit: {
            runner: 'custom',
            reportFormat: 'jest-json',
            coverageFormat: 'istanbul-json-summary',
          },
        },
      }),
    );
    const noTestsReport = await runUiPreflight({
      cwd: noTestsDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const noTestsCheck = getCheck(noTestsReport, 'ui-tests');
    expect(noTestsCheck.status).toBe('warn');
    expect(noTestsCheck.blocking).toBe(false);
    expect(noTestsCheck.details).toMatchObject({
      packageJsonExists: false,
      hasTestScript: false,
      hasUnitReportCommand: false,
      hasPlaywrightDependency: false,
      testConfigFiles: [],
    });
    expect(noTestsCheck.remediation).toMatch(/test/i);
    expect(noTestsCheck.downgrade).toMatch(/evidence|unverified/i);
    expect(noTestsReport.ready).toBe(true);

    const logicOnlyDir = await makeUiProject();
    await writeProjectFile(
      logicOnlyDir,
      'package.json',
      JSON.stringify({ name: 'logic-only', scripts: { test: 'vitest run' } }),
    );
    const logicOnlyReport = await runUiPreflight({
      cwd: logicOnlyDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const logicOnlyCheck = getCheck(logicOnlyReport, 'ui-tests');
    expect(logicOnlyCheck.status).toBe('pass');
    expect(logicOnlyCheck.details).toMatchObject({
      hasTestScript: true,
      hasPlaywrightDependency: false,
    });
    expect(logicOnlyCheck.downgrade).toMatch(/UI ACs/i);
    expect(logicOnlyReport.ready).toBe(true);
  });
});

describe('legacy runDoctor compatibility', () => {
  it('keeps the old doctor report shape and accepts legacy stop plus new agentStop hooks', async () => {
    const agentStopDir = await makeUiProject();
    const agentStopReport = await runDoctor({
      cwd: agentStopDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeDoctorFakeRunner(),
      git: makeUiFakeGit(),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(agentStopReport.checks.map((check) => check.id)).toEqual([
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
    expect(agentStopReport.modes.map((mode) => mode.id)).toEqual([
      'vscode-ui',
      'vscode-agent',
      'copilot-cli',
    ]);
    expect(agentStopReport.checks.some((check) => check.id.startsWith('ui-'))).toBe(false);
    const agentStopHooks = getDoctorCheck(agentStopReport, 'vscode-hooks');
    expect(agentStopHooks.status).toBe('pass');
    expect(agentStopHooks.details).toMatchObject({
      agentStop: true,
      stop: false,
      stopSignal: 'agentStop',
    });

    const legacyDir = await makeUiProject();
    await writeProjectFile(
      legacyDir,
      '.github/hooks/hooks.json',
      hooksPayload({
        preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
        stop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
      }),
    );
    const legacyReport = await runDoctor({
      cwd: legacyDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeDoctorFakeRunner(),
      git: makeUiFakeGit(),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const legacyHooks = getDoctorCheck(legacyReport, 'vscode-hooks');
    expect(legacyHooks.status).toBe('pass');
    expect(legacyHooks.details).toMatchObject({
      stop: true,
      agentStop: false,
      stopSignal: 'stop',
    });

    const unknownDir = await makeUiProject();
    await writeProjectFile(
      unknownDir,
      '.github/hooks/hooks.json',
      hooksPayload({
        preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
        onStop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
      }),
    );
    const unknownReport = await runDoctor({
      cwd: unknownDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeDoctorFakeRunner(),
      git: makeUiFakeGit(),
      github: new MockGitHubClient({ authenticated: true }),
    });
    const unknownHooks = getDoctorCheck(unknownReport, 'vscode-hooks');
    expect(unknownHooks.status).toBe('fail');
    expect(unknownHooks.details).toMatchObject({
      stop: false,
      agentStop: false,
      otherEvents: ['onStop'],
    });
  });
});
