import { rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockGitHubClient } from '../../src/core/github-client.js';
import { runDoctor, runUiPreflight } from '../../src/doctor/index.js';
import {
  cleanupTempDirs,
  getCheck,
  getDoctorCheck,
  hooksPayload,
  makeDoctorFakeRunner,
  makeUiFakeGit,
  makeUiProject,
  writeProjectFile,
} from './doctor-ui-helpers.js';

afterEach(async () => {
  await cleanupTempDirs();
});

describe('legacy runDoctor compatibility', () => {
  it('keeps old doctor modes requiring stop while UI preflight accepts stop or agentStop', async () => {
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
    expect(agentStopHooks.status).toBe('fail');
    expect(agentStopHooks.details).toMatchObject({
      agentStop: true,
      stop: false,
      stopSignal: 'agentStop',
      missing: expect.arrayContaining(['hooks.stop']),
    });
    expect(agentStopReport.modes.find((mode) => mode.id === 'vscode-agent')).toMatchObject({
      ready: false,
      missingChecks: expect.arrayContaining(['vscode-hooks']),
    });
    expect(agentStopReport.modes.find((mode) => mode.id === 'vscode-ui')).toMatchObject({
      ready: false,
      missingChecks: expect.arrayContaining(['vscode-hooks']),
    });

    const uiReport = await runUiPreflight({
      cwd: agentStopDir,
      git: makeUiFakeGit(),
      nodeVersion: 'v22.14.0',
    });
    expect(uiReport.ready).toBe(true);
    expect(getCheck(uiReport, 'ui-hooks-config').status).toBe('pass');
    expect(getCheck(uiReport, 'ui-hooks-config').details).toMatchObject({
      staticConfigured: true,
      activeSignal: 'unknown',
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
    expect(legacyReport.modes.find((mode) => mode.id === 'vscode-agent')?.ready).toBe(true);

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
    expect(unknownReport.modes.find((mode) => mode.id === 'vscode-agent')?.ready).toBe(false);
  });

  it('does not require the new grill-spec asset in the old doctor report', async () => {
    const oldProjectDir = await makeUiProject();
    await rm(path.join(oldProjectDir, '.github', 'skills', 'grill-spec', 'SKILL.md'));
    await writeProjectFile(
      oldProjectDir,
      '.github/hooks/hooks.json',
      hooksPayload({
        preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
        stop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
      }),
    );
    const report = await runDoctor({
      cwd: oldProjectDir,
      nodeVersion: 'v22.14.0',
      commandRunner: makeDoctorFakeRunner(),
      git: makeUiFakeGit(),
      github: new MockGitHubClient({ authenticated: true }),
    });
    expect(report.checks).toHaveLength(14);
    expect(getDoctorCheck(report, 'vscode-ui-assets').status).toBe('pass');
    expect(report.checks.some((check) => check.id === 'ui-grill-spec')).toBe(false);
  });
});
