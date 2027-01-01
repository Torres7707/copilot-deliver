import { rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG_FILENAME } from '../../src/core/config.js';
import { runUiPreflight } from '../../src/doctor/index.js';
import {
  cleanupTempDirs,
  getCheck,
  hooksPayload,
  makeUiFakeGit,
  makeUiProject,
  writeProjectFile,
} from './doctor-ui-helpers.js';

const spawnMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('external command forbidden during UI preflight');
  }),
);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, spawn: spawnMock };
});

afterEach(async () => {
  spawnMock.mockClear();
  await cleanupTempDirs();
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
      'ui-grill-spec',
      'ui-hooks-config',
      'ui-policy',
      'ui-report-adapter',
      'ui-tests',
      'ui-branch',
    ]);
    expect(report.staticReadiness.summary).toEqual({
      pass: 8,
      warn: 1,
      fail: 0,
      skip: 0,
      unknown: 0,
    });
    expect(getCheck(report, 'ui-assets').category).toBe('static_assets');
    expect(getCheck(report, 'ui-grill-spec').category).toBe('static_assets');
    expect(getCheck(report, 'ui-hooks-config').category).toBe('static_hooks');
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
      reasonCode: 'P1_UNVERIFIED',
    });
    expect(report.capabilities.nativeHandoffCard.downgrade).toMatch(/fresh.*chat/i);
    expect(report.capabilities.liveHostSignal).toMatchObject({
      status: 'unknown',
      verified: false,
      enabled: false,
    });
    expect(report.capabilities.liveHostSignal.details).toMatchObject({
      activeSignal: 'unknown',
      activeSignalVerified: false,
      staticHooksConfigured: true,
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
    expect(JSON.stringify(report)).not.toContain('"policyAllowed":true');
    expect(report.capabilities.readOnlyVerifierTools.downgrade).toMatch(/pending_verifier/);
    expect(report.capabilities.readOnlyVerifierTools.downgrade).toMatch(/unknown/i);
    expect(report.capabilities.reviewReceipt.downgrade).toMatch(/pending_verifier/);
    expect(report.capabilities.reviewReceipt.downgrade).toMatch(/missing/i);
    expect(report.capabilities.independentPass.downgrade).toMatch(/pending_verifier/);
    expect(report.capabilities.independentPass.downgrade).toMatch(/unknown|missing/i);
    expect(report.downgrades.find((item) => item.id === 'independent-pass-disabled')?.action).toMatch(
      /pending_verifier/,
    );
    expect(JSON.stringify(report)).not.toContain('reviewed_unverified');
  });

  it('reports static hooks config pass separately from unknown active signal and rejects unknown events', async () => {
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
    const legacyHooks = getCheck(legacyReport, 'ui-hooks-config');
    expect(legacyHooks.status).toBe('pass');
    expect(legacyHooks.name).toMatch(/static/i);
    expect(legacyHooks.details).toMatchObject({
      staticConfigured: true,
      activeSignal: 'unknown',
      activeSignalVerified: false,
      stopSignal: 'stop',
      stop: true,
      agentStop: false,
      legacyStopOnly: true,
    });
    expect(legacyHooks.details).not.toHaveProperty('allowed');
    expect(legacyHooks.summary).toMatch(/static/i);
    expect(legacyHooks.summary).toMatch(/unknown/i);
    expect(legacyHooks.downgrade).toMatch(/legacy stop/i);
    expect(legacyReport.capabilities.liveHostSignal).toMatchObject({
      status: 'unknown',
      verified: false,
    });

    const newDir = await makeUiProject();
    const newReport = await runUiPreflight({
      cwd: newDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    expect(newReport.ready).toBe(true);
    const newHooks = getCheck(newReport, 'ui-hooks-config');
    expect(newHooks.status).toBe('pass');
    expect(newHooks.details).toMatchObject({
      staticConfigured: true,
      activeSignal: 'unknown',
      activeSignalVerified: false,
      stopSignal: 'agentStop',
      stop: false,
      agentStop: true,
      legacyStopOnly: false,
    });
    expect(newHooks.details).not.toHaveProperty('allowed');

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
    const unknownHooks = getCheck(unknownReport, 'ui-hooks-config');
    expect(unknownHooks.status).toBe('fail');
    expect(unknownHooks.details).toMatchObject({
      staticConfigured: false,
      activeSignal: 'unknown',
      activeSignalVerified: false,
      stopSignal: null,
      unknownSignalEvents: ['onStop'],
    });
    expect(unknownHooks.details).not.toHaveProperty('allowed');
    expect(unknownReport.ready).toBe(false);
    expect(unknownReport.staticReadiness.blockers).toContain('ui-hooks-config');
  });

  it('treats workspace settings as a static hint only and never claims effective policy or tells users to write repo settings', async () => {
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
    expect(disabledPolicy.details).toMatchObject({
      workspaceHint: 'disabled',
      policyAllowed: false,
      effectivePolicy: 'unknown',
      evidence: 'workspace_static_hint_only',
    });
    expect(disabledPolicy.remediation).toMatch(/user-level VS Code setting/i);
    expect(disabledPolicy.remediation).toMatch(/organization policy/i);
    expect(disabledPolicy.remediation).toMatch(/do not write or commit/i);
    expect(disabledPolicy.remediation).not.toMatch(/set .* to true/i);
    expect(disabledReport.capabilities.nativeHandoffCard).toMatchObject({
      status: 'disabled',
      enabled: false,
      reasonCode: 'P1_UNVERIFIED',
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
    expect(unsetPolicy.details).toMatchObject({
      workspaceHint: 'unset',
      policyAllowed: false,
      effectivePolicy: 'unknown',
    });
    expect(unsetReport.capabilities.nativeHandoffCard.enabled).toBe(false);

    const enabledDir = await makeUiProject();
    const enabledReport = await runUiPreflight({
      cwd: enabledDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const enabledPolicy = getCheck(enabledReport, 'ui-policy');
    expect(enabledPolicy.status).toBe('warn');
    expect(enabledPolicy.details).toMatchObject({
      workspaceHint: 'enabled',
      policyAllowed: false,
      effectivePolicy: 'unknown',
      evidence: 'workspace_static_hint_only',
    });
    expect(enabledPolicy.summary).toMatch(/static hint/i);
    expect(enabledPolicy.summary).toMatch(/effective/i);
    expect(enabledReport.capabilities.nativeHandoffCard).toMatchObject({
      status: 'disabled',
      enabled: false,
      reasonCode: 'P1_UNVERIFIED',
    });
    expect(JSON.stringify(enabledReport)).not.toContain('"policyAllowed":true');

    const invalidDir = await makeUiProject();
    await writeProjectFile(invalidDir, '.vscode/settings.json', '{ bad json');
    const invalidReport = await runUiPreflight({
      cwd: invalidDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const invalidPolicy = getCheck(invalidReport, 'ui-policy');
    expect(invalidPolicy.status).toBe('warn');
    expect(invalidPolicy.details).toMatchObject({
      workspaceHint: 'invalid',
      policyAllowed: false,
      effectivePolicy: 'unknown',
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

  it('checks required assets and dependencies and warns about missing grill-spec without blocking legacy explicit paths', async () => {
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

    const newProjectReport = await runUiPreflight({
      cwd: await makeUiProject(),
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const presentGrill = getCheck(newProjectReport, 'ui-grill-spec');
    expect(presentGrill.status).toBe('pass');
    expect(presentGrill.blocking).toBe(false);
    expect(presentGrill.details).toMatchObject({
      present: true,
      foundPath: '.github/skills/grill-spec/SKILL.md',
    });

    const oldProjectDir = await makeUiProject();
    await rm(path.join(oldProjectDir, '.github', 'skills', 'grill-spec', 'SKILL.md'));
    const oldProjectReport = await runUiPreflight({
      cwd: oldProjectDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    const missingGrill = getCheck(oldProjectReport, 'ui-grill-spec');
    expect(missingGrill.status).toBe('warn');
    expect(missingGrill.blocking).toBe(false);
    expect(missingGrill.summary).toMatch(/grill-spec/i);
    expect(missingGrill.remediation).toMatch(/upgrade/i);
    expect(missingGrill.details).toMatchObject({ present: false, foundPath: null });
    expect(oldProjectReport.ready).toBe(true);
    expect(oldProjectReport.staticReadiness.blockers).toEqual([]);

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
    expect(getCheck(missingHooksReport, 'ui-hooks-config').status).toBe('fail');
    expect(getCheck(missingHooksReport, 'ui-hooks-config').blocking).toBe(true);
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
