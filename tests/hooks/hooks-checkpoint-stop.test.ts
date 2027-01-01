import { access, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runCli } from '../../src/cli/index.js';
import { VsCodeAgentDriver } from '../../src/core/agent-driver.js';
import {
  CIRCUIT_BREAKER_EXIT_CODE as KERNEL_CIRCUIT_BREAKER_EXIT_CODE,
  evaluateFailureBreaker,
  writeCheckpointBlockedReport,
} from '../../src/core/checkpoint-kernel.js';
import { type CommandResult, type CommandRunner } from '../../src/core/exec.js';
import { loadRunState, saveRunState } from '../../src/core/run-state.js';
import { CIRCUIT_BREAKER_EXIT_CODE, runCheckpoint, runHookStop } from '../../src/hooks/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDirs, ESC, makeTempDir } from './hooks-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempDirs();
});

describe('hooks', () => {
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

  it('runHookStop enforces worktree-strict matching and reads custom stateDir', async () => {
    const repo = await makeTempDir();
    const { mkdir } = await import('node:fs/promises');
    const wtA = path.join(repo, 'wt-a');
    const wtB = path.join(repo, 'wt-b');
    await mkdir(wtA, { recursive: true });
    await mkdir(wtB, { recursive: true });
    await writeFile(
      path.join(repo, '.copilot-deliver.json'),
      JSON.stringify({ version: 1, runner: { stateDir: '.custom-state' } }),
      'utf8',
    );
    await saveRunState(repo, '.custom-state', {
      runId: 'run-wt-a',
      slug: 'wt-a',
      input: 'spec.md',
      status: 'running',
      stage: 'stage-2-implement',
      worktreePath: wtA,
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: '2026-12-30T10:00:00.000Z',
      updatedAt: '2026-12-30T10:00:00.000Z',
    });

    // Unrelated worktree wtB must NOT match wtA's running state
    const skipped = await runHookStop({ cwd: wtB, env: {}, stdinText: '' });
    expect(skipped.skipped).toBe(true);

    // Matching worktree wtA (with config loaded from main repo via .git pointer) writes signal with stage=2
    const mainGitDir = path.join(repo, '.git', 'worktrees', 'wt-a');
    await mkdir(mainGitDir, { recursive: true });
    await writeFile(path.join(wtA, '.git'), `gitdir: ${mainGitDir}\n`, 'utf8');

    const matched = await runHookStop({ cwd: wtA, env: {}, stdinText: '{"ok":true}' });
    expect(matched.skipped).toBe(false);
    expect(matched.signal?.runId).toBe('run-wt-a');
    expect(matched.signal?.stage).toBe(2);
    expect(matched.path).toBe(path.join(wtA, '.copilot-deliver', 'signals', 'run-wt-a.stop.json'));
  });

  it('shared checkpoint kernel preserves legacy breaker semantics and safe BLOCKED write', async () => {
    const cwd = await makeTempDir();
    const kernel = evaluateFailureBreaker({
      errorText: 'TypeError: first failure',
      repairRound: 0,
      maxRepairRounds: 3,
    });
    expect(kernel.sameErrorCount).toBe(1);
    expect(kernel.repairRound).toBe(1);
    expect(kernel.tripped).toBe(false);
    expect(kernel.exitCode).toBe(0);
    const alternating = evaluateFailureBreaker({
      errorText: 'TypeError: second failure',
      lastErrorFingerprint: kernel.fingerprint,
      sameErrorCount: kernel.sameErrorCount,
      repairRound: kernel.repairRound,
      maxRepairRounds: 3,
      attemptedRepairs: kernel.attemptedRepairs,
    });
    expect(alternating.sameErrorCount).toBe(1);
    expect(alternating.repairRound).toBe(2);
    expect(alternating.tripped).toBe(false);
    expect(evaluateFailureBreaker({
      errorText: 'TypeError: third failure',
      lastErrorFingerprint: alternating.fingerprint,
      sameErrorCount: alternating.sameErrorCount,
      repairRound: alternating.repairRound,
      maxRepairRounds: 3,
      totalBudget: 3,
    })).toMatchObject({ tripped: true, tripKind: 'total_budget', exitCode: KERNEL_CIRCUIT_BREAKER_EXIT_CODE });

    // Legacy hook uses the shared kernel with total budget disabled: alternating errors do not trip.
    for (const [index, text] of ['Error: alpha', 'Error: beta', 'Error: gamma'].entries()) {
      const res = await runCheckpoint({
        cwd,
        runId: 'run-kernel-legacy',
        stage: 2,
        status: 'failed',
        error: text,
      });
      expect(res.exitCode).toBe(0);
      expect(res.sameErrorCount).toBe(1);
      expect(res.checkpoint.sameErrorCount).toBe(1);
      expect((await loadRunState(cwd, '.copilot-deliver/state', 'run-kernel-legacy'))?.repairRound).toBe(index + 1);
    }

    const specPath = path.join(cwd, 'docs', 'specs', 'kernel.md');
    await mkdirForTest(path.dirname(specPath));
    await writeFile(specPath, '# Kernel Spec\n\n## Acceptance Criteria\n- AC-1: Block safely\n', 'utf8');
    const blocked = await writeCheckpointBlockedReport({
      cwd,
      runId: 'run-kernel-legacy',
      slug: 'kernel',
      stage: 'stage-0-disambiguate',
      problemType: 'contract-conflict',
      errorOutput: 'Frozen contract conflict',
      errorFingerprint: 'deadbeefdeadbeef',
      attemptedFixes: [],
      specPath,
    });
    expect(blocked.blockedFilePath).toBe(path.join(cwd, 'BLOCKED.md'));
    expect(await readFile(blocked.blockedFilePath, 'utf8')).toContain('**AC-1**: Block safely');

    // Symlinked BLOCKED.md must be rejected, never followed.
    const outside = path.join(cwd, 'outside.md');
    await writeFile(outside, 'keep', 'utf8');
    await rm(path.join(cwd, 'BLOCKED.md'), { force: true });
    await symlink(outside, path.join(cwd, 'BLOCKED.md'));
    await expect(
      writeCheckpointBlockedReport({
        cwd,
        runId: 'run-kernel-legacy',
        slug: 'kernel',
        stage: 'stage-0-disambiguate',
        problemType: 'contract-conflict',
        errorOutput: 'Conflict',
        errorFingerprint: 'deadbeefdeadbeef',
        attemptedFixes: [],
        specPath,
      }),
    ).rejects.toThrow(/BLOCKED\.md/);
    expect(await readFile(outside, 'utf8')).toBe('keep');
  });
});

async function mkdirForTest(dir: string): Promise<void> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
}

