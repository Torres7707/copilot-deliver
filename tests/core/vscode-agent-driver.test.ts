import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VsCodeAgentDriver,
  buildCodeChatArgs,
  buildCodeOpenArgs,
} from '../../src/core/agent-driver.js';
import {
  getStageCheckpointPath,
  getStopSignalPath,
} from '../../src/core/checkpoint-schema.js';
import { type CommandResult, type CommandRunner, NodeCommandRunner } from '../../src/core/exec.js';
import { writeStageCheckpoint } from '../../src/hooks/checkpoint.js';
import { runHookStop } from '../../src/hooks/stop.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-vscode-')));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('vscode-agent driver', () => {
  it('builds code open and code chat arguments matching VS Code CLI flags', () => {
    expect(
      buildCodeOpenArgs('/tmp/wt', { reuseWindow: true, profile: 'deliver' }),
    ).toEqual(['-r', '--profile', 'deliver', '/tmp/wt']);

    expect(buildCodeOpenArgs('/tmp/wt', { newWindow: true })).toEqual(['-n', '/tmp/wt']);
    expect(buildCodeOpenArgs('/tmp/wt')).toEqual(['/tmp/wt']);

    expect(
      buildCodeChatArgs({
        prompt: 'Implement AC-1',
        cwd: '/tmp/wt',
        addFiles: ['docs/specs/a.md', 'evidence.json'],
        reuseWindow: true,
        profile: 'deliver',
      }),
    ).toEqual([
      'chat',
      '-m',
      'agent',
      '-a',
      'docs/specs/a.md',
      '-a',
      'evidence.json',
      '-r',
      '--profile',
      'deliver',
      '-',
    ]);

    expect(
      buildCodeChatArgs({
        prompt: 'Verify',
        cwd: '/tmp/wt',
        mode: 'deliver-verifier',
        newWindow: true,
      }),
    ).toEqual(['chat', '-m', 'deliver-verifier', '-n', '-']);
  });

  it('checks both code --version and code chat --help --mode in isAvailable()', async () => {
    const makeRunner = (
      versionCode: number,
      helpCode: number,
      helpStdout: string,
    ): CommandRunner => ({
      async run(cmd, args): Promise<CommandResult> {
        if (args[0] === '--version') {
          return { command: cmd, args, stdout: '1.151.1\n', stderr: '', exitCode: versionCode, durationMs: 1 };
        }
        return { command: cmd, args, stdout: helpStdout, stderr: '', exitCode: helpCode, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    });

    expect(
      await new VsCodeAgentDriver(makeRunner(0, 0, '  -m --mode <mode>  Mode to use')).isAvailable(),
    ).toBe(true);
    expect(
      await new VsCodeAgentDriver(makeRunner(0, 0, 'Usage: code chat')).isAvailable(),
    ).toBe(false);
    expect(
      await new VsCodeAgentDriver(makeRunner(127, 0, '--mode')).isAvailable(),
    ).toBe(false);
  });

  it('completes on checkpoint arrival and ignores stale prior signals', async () => {
    const cwd = await makeTempDir();
    const runId = 'run-cp-first';
    const staleCheckpointPath = getStageCheckpointPath(cwd, runId, 0);
    await mkdir(path.dirname(staleCheckpointPath), { recursive: true });
    await writeFile(
      staleCheckpointPath,
      JSON.stringify({
        version: 1,
        runId,
        stage: 0,
        status: 'blocked',
        summary: 'stale',
        createdAt: new Date(Date.now() - 10_000).toISOString(),
      }),
      'utf8',
    );

    const calls: Array<{ args: string[]; input?: string; env?: NodeJS.ProcessEnv }> = [];
    const fakeRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        calls.push({ args: [...args], input: opts?.input, env: opts?.env });
        if (args[0] === 'chat') {
          await writeStageCheckpoint(cwd, {
            version: 1,
            runId,
            stage: 0,
            status: 'clear',
            summary: 'Fresh Stage 0 clear',
            createdAt: new Date().toISOString(),
          });
        }
        return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };

    const driver = new VsCodeAgentDriver(fakeRunner, {
      executable: 'code',
      pollIntervalMs: 10,
      heartbeatIntervalMs: 100,
    });
    const result = await driver.invoke({
      prompt: 'Evaluate spec',
      cwd,
      mode: 'agent',
      addFiles: ['docs/specs/feature.md'],
      runId,
      stage: 0,
      signalTimeoutMs: 1000,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(['-r', cwd]);
    expect(calls[1]?.input).toBe('Evaluate spec');
    expect(calls[1]?.env?.COPILOT_DELIVER_RUN_ID).toBe(runId);
    expect(calls[1]?.env?.COPILOT_DELIVER_STAGE).toBe('0');
    expect(result.exitCode).toBe(0);
    expect(result.signalSource).toBe('checkpoint');
    expect(result.checkpoint?.status).toBe('clear');
    expect(result.checkpoint?.summary).toBe('Fresh Stage 0 clear');
  });

  it('waits stopGraceMs to capture flushing checkpoint after stop hook (signalSource=both)', async () => {
    const cwd = await makeTempDir();
    const runId = 'run-both';
    let flushPromise: Promise<unknown> | undefined;
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (args[0] === 'chat') {
          await runHookStop({ cwd, runId, stage: 2, stdinText: '{"done":true}' });
          flushPromise = writeStageCheckpoint(cwd, {
            version: 1,
            runId,
            stage: 2,
            status: 'done',
            summary: 'Flushed during grace window',
            createdAt: new Date().toISOString(),
          });
        }
        return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };

    const driver = new VsCodeAgentDriver(fakeRunner, {
      pollIntervalMs: 10,
      stopGraceMs: 250,
    });
    const result = await driver.invoke({
      prompt: 'Implement',
      cwd,
      runId,
      stage: 2,
      signalTimeoutMs: 1000,
    });
    await flushPromise;

    expect(result.exitCode).toBe(0);
    expect(result.signalSource).toBe('both');
    expect(result.checkpoint?.summary).toBe('Flushed during grace window');
  });

  it('falls back to hook-stop signal when no checkpoint arrives within stopGraceMs', async () => {
    const cwd = await makeTempDir();
    const runId = 'run-stop-only';
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (args[0] === 'chat') {
          await runHookStop({ cwd, runId, stage: 3, reason: 'Verifier done' });
        }
        return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };

    const driver = new VsCodeAgentDriver(fakeRunner, {
      pollIntervalMs: 10,
      stopGraceMs: 60,
    });
    const result = await driver.invoke({
      prompt: 'Verify',
      cwd,
      mode: 'deliver-verifier',
      runId,
      stage: 3,
      signalTimeoutMs: 1000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.signalSource).toBe('hook-stop');
    expect(result.stdout).toContain('Verifier done');
  });

  it('ignores stale stop signals from before dispatch, emits heartbeats, and returns exit 124 naming both paths on timeout', async () => {
    const cwd = await makeTempDir();
    const runId = 'run-timeout';
    const stopPath = getStopSignalPath(cwd, runId);
    const checkpointPath = getStageCheckpointPath(cwd, runId, 1);
    await mkdir(path.dirname(stopPath), { recursive: true });
    await writeFile(
      stopPath,
      JSON.stringify({
        version: 1,
        runId,
        createdAt: new Date(Date.now() - 20_000).toISOString(),
      }),
      'utf8',
    );

    const heartbeats: number[] = [];
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };

    const driver = new VsCodeAgentDriver(fakeRunner, {
      pollIntervalMs: 10,
      heartbeatIntervalMs: 25,
    });
    const result = await driver.invoke({
      prompt: 'Write tests',
      cwd,
      runId,
      stage: 1,
      signalTimeoutMs: 120,
      onHeartbeat: (elapsed) => {
        heartbeats.push(elapsed);
      },
    });

    expect(result.exitCode).toBe(124);
    expect(heartbeats.length).toBeGreaterThanOrEqual(1);
    expect(result.stderr).toContain(checkpointPath);
    expect(result.stderr).toContain(stopPath);
    expect(result.stderr).toContain(`copilot-deliver checkpoint --run ${runId} --stage 1`);
  });

  it('ignores stop signals tagged for a different stage', async () => {
    const cwd = await makeTempDir();
    const runId = 'run-stage-scope';
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (args[0] === 'chat') {
          await runHookStop({ cwd, runId, stage: 1, reason: 'Wrong stage signal' });
        }
        return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };

    const driver = new VsCodeAgentDriver(fakeRunner, {
      pollIntervalMs: 10,
      stopGraceMs: 20,
    });
    const result = await driver.invoke({
      prompt: 'Stage 2',
      cwd,
      runId,
      stage: 2,
      signalTimeoutMs: 80,
    });
    expect(result.exitCode).toBe(124);
  });

  it('passes live smoke check against local VS Code CLI when installed', async () => {
    const runner = new NodeCommandRunner();
    const probe = await runner.run('code', ['--version']);
    if (probe.exitCode !== 0) {
      return;
    }
    const driver = new VsCodeAgentDriver(runner);
    expect(await driver.isAvailable()).toBe(true);
  });
});
