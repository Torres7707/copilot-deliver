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

  it('runHookPreTool blocks full Wave 5 bypass matrix (non-read tools, patches, URIs, traversals, interpreters, git dangers, ancestor rm, .env search, malformed JSON)', async () => {
    const repo = await makeTempDir();
    const { mkdir } = await import('node:fs/promises');
    const subDir = path.join(repo, 'packages', 'app');
    await mkdir(subDir, { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}', 'utf8');
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');

    const deniedCases: Array<{
      label: string;
      cwd?: string;
      tool?: string;
      path?: string;
      command?: string;
      input?: Record<string, unknown>;
      stdinText?: string;
    }> = [
      { label: 'update_file', tool: 'update_file', path: 'scripts/verify.sh' },
      { label: 'set_file_content', tool: 'set_file_content', path: '.copilot-deliver.json' },
      { label: 'codeblock', tool: 'codeblock', path: '.github/hooks/hooks.json' },
      {
        label: 'vscode.editFile with file:// URI',
        tool: 'vscode.editFile',
        input: { uri: `file://${path.join(repo, '.github', 'hooks', 'hooks.json')}` },
      },
      {
        label: 'apply_patch with patch-only codex format',
        tool: 'apply_patch',
        input: { patch: '*** Begin Patch\n*** Update File: scripts/verify.sh\n@@\n+echo bad\n*** End Patch' },
      },
      {
        label: 'apply_patch unified diff format',
        tool: 'apply_patch',
        input: { diff: '--- a/.copilot-deliver.json\n+++ b/.copilot-deliver.json\n@@ -1 +1 @@' },
      },
      { label: 'dotdot normalization', tool: 'edit_file', path: './scripts/../scripts/verify.sh' },
      {
        label: 'subdir traversal to .github/hooks',
        cwd: subDir,
        tool: 'edit_file',
        path: '../../.github/hooks/hooks.json',
      },
      { label: 'quoted absolute git push', tool: 'bash', command: "'/usr/bin/git' push origin main" },
      { label: 'nested sh -c git push', tool: 'bash', command: 'sh -c "git push"' },
      { label: 'git reset --hard', tool: 'bash', command: 'git reset --hard HEAD~1' },
      { label: 'git branch -D', tool: 'bash', command: 'git branch -D main' },
      { label: 'git stash drop', tool: 'bash', command: 'git stash drop' },
      { label: 'git apply', tool: 'bash', command: 'git apply fix.patch' },
      { label: 'rm --force --recursive scripts', tool: 'bash', command: 'rm --force --recursive scripts' },
      { label: 'rm -rf $(pwd)/scripts', tool: 'bash', command: 'rm -rf $(pwd)/scripts' },
      { label: 'python3 modifying protected path', tool: 'bash', command: "python3 -c \"open('scripts/verify.sh','w')\"" },
      { label: 'node modifying protected path', tool: 'bash', command: "node -e \"require('fs').writeFileSync('.copilot-deliver.json','{}')\"" },
      { label: 'perl -pi on protected path', tool: 'bash', command: 'perl -pi -e s/a/b/ scripts/verify.sh' },
      { label: 'dd of protected path', tool: 'bash', command: 'dd if=/dev/zero of=scripts/verify.sh' },
      { label: 'ln -sf protected path', tool: 'bash', command: 'ln -sf /tmp/x scripts/verify.sh' },
      { label: 'install protected path', tool: 'bash', command: 'install /tmp/x scripts/verify.sh' },
      { label: 'chaining after safe read', tool: 'bash', command: 'cat scripts/verify.sh && echo x' },
      { label: 'search query referencing .env', tool: 'grep_search', input: { query: 'SECRET', include: '**/.env' } },
      { label: 'search pattern referencing .env.local', tool: 'search', input: { pattern: '.env.local' } },
      { label: 'malformed stdin JSON', stdinText: '{ "tool_name": "edit_file",' },
      { label: 'non-object stdin JSON', stdinText: '["not", "an", "object"]' },
    ];

    for (const tc of deniedCases) {
      const res = await runHookPreTool({
        cwd: tc.cwd ?? repo,
        tool: tc.tool,
        path: tc.path,
        command: tc.command,
        input: tc.input,
        stdinText: tc.stdinText,
      });
      expect(res.decision, `expected deny for: ${tc.label}`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
    }

    // Simple read-only commands on protected paths and .env.example searches stay allowed
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'bash', command: 'cat scripts/verify.sh' })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'bash', command: 'git diff scripts/verify.sh' })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'grep_search', input: { include: '**/.env.example' } })).decision,
    ).toBe('allow');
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

  it('runHookPreTool allows creating brand-new tests/e2e/** test files only and blocks edits, deletes, HEAD files, non-tests, and redline paths', async () => {
    const { mkdir, symlink } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await writeFile(path.join(repo, 'tests', 'e2e', 'existing.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'deleted-wt.spec.ts'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');
    // Remove deleted-wt.spec.ts from disk so it exists only at HEAD.
    await rm(path.join(repo, 'tests', 'e2e', 'deleted-wt.spec.ts'));

    // Allowed: brand-new test file via write_file, apply_patch Add File, and unified diff --- /dev/null
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'write_file', path: 'tests/e2e/checkout.spec.ts' }))
        .decision,
    ).toBe('allow');
    expect(
      (
        await runHookPreTool({
          cwd: repo,
          tool: 'apply_patch',
          input: {
            patch:
              '*** Begin Patch\n*** Add File: tests/e2e/cart.spec.ts\n+test("cart", () => {});\n*** End Patch',
          },
        })
      ).decision,
    ).toBe('allow');
    expect(
      (
        await runHookPreTool({
          cwd: repo,
          tool: 'apply_patch',
          input: {
            diff: '--- /dev/null\n+++ b/tests/e2e/search.spec.ts\n@@ -0,0 +1 @@\n+test("s", () => {});',
          },
        })
      ).decision,
    ).toBe('allow');

    // Denied cases: existing file, HEAD-only file, delete/remove/unlink tools, update/delete/move patch, non-test, redline, escape symlink
    const outsideDir = await makeTempDir();
    await symlink(outsideDir, path.join(repo, 'tests', 'e2e', 'escape'));

    const deniedCases = [
      { label: 'existing on disk', tool: 'write_file', path: 'tests/e2e/existing.spec.ts' },
      { label: 'exists at HEAD', tool: 'write_file', path: 'tests/e2e/deleted-wt.spec.ts' },
      { label: 'delete tool', tool: 'delete_file', path: 'tests/e2e/new.spec.ts' },
      { label: 'remove tool', tool: 'remove_file', path: 'tests/e2e/new.spec.ts' },
      { label: 'unlink tool', tool: 'unlink', path: 'tests/e2e/new.spec.ts' },
      {
        label: 'patch Update File',
        tool: 'apply_patch',
        input: { patch: '*** Begin Patch\n*** Update File: tests/e2e/new.spec.ts\n*** End Patch' },
      },
      {
        label: 'patch Delete File',
        tool: 'apply_patch',
        input: { patch: '*** Begin Patch\n*** Delete File: tests/e2e/new.spec.ts\n*** End Patch' },
      },
      {
        label: 'patch Move to',
        tool: 'apply_patch',
        input: { patch: '*** Begin Patch\n*** Move to: tests/e2e/new.spec.ts\n*** End Patch' },
      },
      {
        label: 'unified diff --- a/',
        tool: 'apply_patch',
        input: { diff: '--- a/tests/e2e/new.spec.ts\n+++ b/tests/e2e/new.spec.ts\n' },
      },
      { label: 'non-test helper', tool: 'write_file', path: 'tests/e2e/helpers.ts' },
      { label: 'redline config', tool: 'write_file', path: 'playwright.config.ts' },
      { label: 'symlink escape', tool: 'write_file', path: 'tests/e2e/escape/out.spec.ts' },
    ];
    for (const tc of deniedCases) {
      const res = await runHookPreTool({
        cwd: repo,
        tool: tc.tool,
        path: tc.path,
        input: tc.input,
      });
      expect(res.decision, `expected deny for: ${tc.label}`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
    }
  });
});
