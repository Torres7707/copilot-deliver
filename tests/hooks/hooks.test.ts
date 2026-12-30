import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { VsCodeAgentDriver } from '../../src/core/agent-driver.js';
import { type CommandResult, type CommandRunner } from '../../src/core/exec.js';
import { loadRunState, saveRunState } from '../../src/core/run-state.js';
import {
  CIRCUIT_BREAKER_EXIT_CODE,
  runCheckpoint,
  runHookPreTool,
  runHookStop,
} from '../../src/hooks/index.js';

const ESC = String.fromCharCode(0x1b);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-hooks-')));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('hooks', () => {
  it('runHookPreTool enforces protected paths, .env* secret guard, shell safety, and official VS Code JSON output', async () => {
    const cwd = await makeTempDir();

    // Protected path writes denied
    for (const target of [
      '.github/hooks/hooks.json',
      '.github/workflows/ci.yml',
      'schemas/openapi.yaml',
      'scripts/verify.sh',
      '.copilot-deliver.json',
      'docs/specs/login.md',
    ]) {
      const denied = await runHookPreTool({
        cwd,
        tool: 'edit_file',
        path: target,
      });
      expect(denied.decision).toBe('deny');
      expect(denied.exitCode).toBe(2);
      expect(denied.output.permissionDecision).toBe('deny');
      expect(denied.output.hookSpecificOutput.hookEventName).toBe('PreToolUse');
      expect(denied.output.hookSpecificOutput.permissionDecision).toBe('deny');
    }

    // .env and .env.local denied even for read-only tools; .env.example allowed
    expect(
      (await runHookPreTool({ cwd, tool: 'read_file', path: '.env' })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd, tool: 'read_file', path: 'apps/web/.env.local' })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd, tool: 'read_file', path: '.env.example' })).decision,
    ).toBe('allow');

    // Shell checks: push, rm -rf, protected mutations, .env access denied
    expect(
      (await runHookPreTool({ cwd, tool: 'bash', command: 'git push origin main' })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd, tool: 'bash', command: 'rm -rf scripts/verify.sh' })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd, tool: 'bash', command: 'echo x > .github/hooks/hooks.json' }))
        .decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd, tool: 'bash', command: 'sed -i s/a/b/ .copilot-deliver.json' }))
        .decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd, tool: 'bash', command: 'cat .env.production' })).decision,
    ).toBe('deny');

    // Safe reads, src edits, and verification commands allowed
    expect(
      (await runHookPreTool({ cwd, tool: 'read_file', path: 'scripts/verify.sh' })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd, tool: 'edit_file', path: 'src/features/avatar.ts' })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd, tool: 'bash', command: 'copilot-deliver verify' })).decision,
    ).toBe('allow');

    // Supports stdin JSON payload with snake_case keys
    const viaStdin = await runHookPreTool({
      cwd,
      stdinText: JSON.stringify({
        tool_name: 'write_file',
        tool_input: { file_path: '.github/hooks/hooks.json' },
      }),
    });
    expect(viaStdin.decision).toBe('deny');

    // CLI exits 2 on deny and 0 on allow
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    expect(
      await runCli([
        'node',
        'copilot-deliver',
        'hook-pre-tool',
        '--cwd',
        cwd,
        '--tool',
        'edit_file',
        '--path',
        '.copilot-deliver.json',
      ]),
    ).toBe(2);
    expect(JSON.parse(stdout).permissionDecision).toBe('deny');

    stdout = '';
    expect(
      await runCli([
        'node',
        'copilot-deliver',
        'hook-pre-tool',
        '--cwd',
        cwd,
        '--tool',
        'edit_file',
        '--path',
        'src/app.ts',
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout).permissionDecision).toBe('allow');
  });

  it('runHookStop skips silently with exit 0 when no runner is active and writes signal when active', async () => {
    const cwd = await makeTempDir();

    const idle = await runHookStop({ cwd, env: {}, stdinText: '' });
    expect(idle.ok).toBe(true);
    expect(idle.skipped).toBe(true);
    await expect(access(path.join(cwd, '.copilot-deliver/signals'))).rejects.toThrow();

    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const cliCode = await runCli(['node', 'copilot-deliver', 'hook-stop', '--cwd', cwd]);
    expect(cliCode).toBe(0);
    expect(stdout).toBe('');

    // Active running state in .copilot-deliver/state/
    await saveRunState(cwd, '.copilot-deliver/state', {
      runId: 'run-active-stop',
      slug: 'demo',
      input: 'docs/specs/demo.md',
      status: 'running',
      stage: 'stage-2-implement',
      worktreePath: cwd,
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: '2026-12-30T10:00:00.000Z',
      updatedAt: '2026-12-30T10:00:00.000Z',
    });

    const active = await runHookStop({ cwd, env: {}, stdinText: '{"event":"stop"}' });
    expect(active.ok).toBe(true);
    expect(active.skipped).toBe(false);
    expect(active.signal?.runId).toBe('run-active-stop');
    const disk = JSON.parse(await readFile(active.path ?? '', 'utf8')) as { runId: string };
    expect(disk.runId).toBe('run-active-stop');
  });

  it('runCheckpoint wakes VsCodeAgentDriver and enforces standalone 3-round circuit breaker (exit 3)', async () => {
    const cwd = await makeTempDir();
    const specPath = path.join(cwd, 'docs', 'specs', 'profile.md');
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({ name: 'tmp-app' }),
      'utf8',
    );
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.dirname(specPath), { recursive: true });
    await writeFile(
      specPath,
      '# Profile Feature\n\n## Acceptance Criteria\n- AC-1: Saves profile\n',
      'utf8',
    );

    const runId = 'run-breaker';
    const err1 = `${ESC}[31mTypeError:${ESC}[0m 2026-12-30T10:00:00Z /tmp/wt-1/src/profile.ts:10:2 boom (100ms)`;
    const err2 = `TypeError: 2026-12-30T10:01:00Z /Users/dev/app/src/profile.ts:44:7 boom (2.5s)`;
    const err3 = `TypeError: 2026-12-30T10:02:00Z /tmp/wt-2/src/profile.ts:99:1 boom (320ms)`;

    const r1 = await runCheckpoint({
      cwd,
      runId,
      stage: 2,
      status: 'failed',
      error: err1,
      specPath,
      branch: 'feat/profile',
    });
    expect(r1.ok).toBe(true);
    expect(r1.exitCode).toBe(0);
    expect(r1.sameErrorCount).toBe(1);

    // Different error resets streak
    const rDiff = await runCheckpoint({
      cwd,
      runId,
      stage: 2,
      status: 'failed',
      error: 'SyntaxError: unexpected token',
      specPath,
      branch: 'feat/profile',
    });
    expect(rDiff.sameErrorCount).toBe(1);
    expect(rDiff.errorFingerprint).not.toBe(r1.errorFingerprint);

    // Clear resets streak
    const rClear = await runCheckpoint({
      cwd,
      runId,
      stage: 2,
      status: 'clear',
      summary: 'Recovered',
    });
    expect(rClear.exitCode).toBe(0);
    expect((await loadRunState(cwd, '.copilot-deliver/state', runId))?.sameErrorCount).toBe(0);

    // 3 identical normalized errors trip breaker with exit 3 and write BLOCKED.md
    const s1 = await runCheckpoint({ cwd, runId, stage: 2, status: 'failed', error: err1, specPath, branch: 'feat/profile' });
    const s2 = await runCheckpoint({ cwd, runId, stage: 2, status: 'failed', error: err2, specPath, branch: 'feat/profile' });
    expect(s1.sameErrorCount).toBe(1);
    expect(s2.sameErrorCount).toBe(2);
    expect(s2.exitCode).toBe(0);

    const s3 = await runCheckpoint({ cwd, runId, stage: 2, status: 'failed', error: err3, specPath, branch: 'feat/profile' });
    expect(s3.ok).toBe(false);
    expect(s3.exitCode).toBe(CIRCUIT_BREAKER_EXIT_CODE);
    expect(s3.circuitBreakerTripped).toBe(true);
    expect(s3.blockedFilePath).toBe(path.join(cwd, 'BLOCKED.md'));
    const blockedText = await readFile(path.join(cwd, 'BLOCKED.md'), 'utf8');
    expect(blockedText).toContain('# BLOCKED: Profile Feature');
    expect(blockedText).toContain('AC-1');
    expect((await loadRunState(cwd, '.copilot-deliver/state', runId))?.status).toBe('blocked');

    // Immediate contract_conflict trips exit 3 via CLI
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const conflictCode = await runCli([
      'node',
      'copilot-deliver',
      'checkpoint',
      '--cwd',
      cwd,
      '--run',
      'run-conflict',
      '--stage',
      '1',
      '--status',
      'contract_conflict',
      '--reason',
      'Missing avatarUrl field in OpenAPI schema',
      '--spec',
      specPath,
      '--json',
    ]);
    expect(conflictCode).toBe(3);
    const conflictPayload = JSON.parse(stdout) as { ok: boolean; circuitBreakerTripped: boolean };
    expect(conflictPayload.ok).toBe(false);
    expect(conflictPayload.circuitBreakerTripped).toBe(true);

    // Checkpoint receipt wakes VsCodeAgentDriver
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (args[0] === 'chat') {
          setTimeout(() => {
            void runCheckpoint({
              cwd,
              runId: 'run-wake',
              stage: 0,
              status: 'clear',
              summary: 'Ready via checkpoint',
            });
          }, 15);
        }
        return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };
    const driver = new VsCodeAgentDriver(fakeRunner, { pollIntervalMs: 10 });
    const woken = await driver.invoke({
      prompt: 'Check spec',
      cwd,
      runId: 'run-wake',
      stage: 0,
      signalTimeoutMs: 1000,
    });
    expect(woken.exitCode).toBe(0);
    expect(woken.signalSource).toBe('checkpoint');
    expect(woken.checkpoint?.summary).toBe('Ready via checkpoint');
  });
});
