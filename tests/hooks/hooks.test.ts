import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { VsCodeAgentDriver } from '../../src/core/agent-driver.js';
import { type CommandResult, type CommandRunner } from '../../src/core/exec.js';
import { loadRunState, saveRunState } from '../../src/core/run-state.js';
import {
  CIRCUIT_BREAKER_EXIT_CODE,
  formatPreToolDenyStderr,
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

    // CLI exits 2 on deny (with single-line reason on stderr) and 0 on allow (empty stderr)
    let stdout = '';
    let stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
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
    const denyJson = JSON.parse(stdout) as {
      permissionDecision: string;
      permissionDecisionReason: string;
    };
    expect(denyJson.permissionDecision).toBe('deny');
    expect(stderr.endsWith('\n')).toBe(true);
    expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(stderr.trimEnd()).toContain(denyJson.permissionDecisionReason);

    stdout = '';
    stderr = '';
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
    expect(stderr).toBe('');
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
      { label: 'chaining mutator after safe read', tool: 'bash', command: 'cat scripts/verify.sh && rm -rf scripts/verify.sh' },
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

  it('runHookPreTool parses toolArgs/tool_args and fails closed on invalid or conflicting payloads', async () => {
    const { mkdir } = await import('node:fs/promises');
    const repo = await makeTempDir();
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await writeFile(path.join(repo, 'README.md'), '# Demo\n', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}\n', 'utf8');

    const deniedPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      // toolName + toolArgs (object & JSON string)
      { label: 'toolArgs object .env', payload: { toolName: 'read_file', toolArgs: { path: '.env' } } },
      { label: 'toolArgs string .env', payload: { toolName: 'read_file', toolArgs: JSON.stringify({ path: '.env' }) } },
      { label: 'toolArgs object .env.local', payload: { toolName: 'read_file', toolArgs: { file_path: '.env.local' } } },
      { label: 'toolArgs string .env.local', payload: { toolName: 'read_file', toolArgs: JSON.stringify({ file_path: '.env.local' }) } },
      { label: 'toolArgs object git push', payload: { toolName: 'bash', toolArgs: { command: 'git push origin main' } } },
      { label: 'toolArgs string git push', payload: { toolName: 'bash', toolArgs: JSON.stringify({ command: 'git push origin main' }) } },
      { label: 'toolArgs object git reset --hard', payload: { toolName: 'bash', toolArgs: { command: 'git reset --hard HEAD~1' } } },
      { label: 'toolArgs string git reset --hard', payload: { toolName: 'bash', toolArgs: JSON.stringify({ command: 'git reset --hard HEAD~1' }) } },
      { label: 'toolArgs object rm -rf /', payload: { toolName: 'bash', toolArgs: { command: 'rm -rf /' } } },
      { label: 'toolArgs string rm -rf /', payload: { toolName: 'bash', toolArgs: JSON.stringify({ command: 'rm -rf /' }) } },
      { label: 'toolArgs object .copilot-deliver.json', payload: { toolName: 'edit_file', toolArgs: { path: '.copilot-deliver.json' } } },
      { label: 'toolArgs string .copilot-deliver.json', payload: { toolName: 'edit_file', toolArgs: JSON.stringify({ path: '.copilot-deliver.json' }) } },
      { label: 'toolArgs object hooks.json', payload: { toolName: 'edit_file', toolArgs: { path: '.github/hooks/hooks.json' } } },
      { label: 'toolArgs string hooks.json', payload: { toolName: 'edit_file', toolArgs: JSON.stringify({ path: '.github/hooks/hooks.json' }) } },
      // snake_case tool_args (object & JSON string)
      { label: 'tool_args object .env', payload: { tool_name: 'read_file', tool_args: { path: '.env' } } },
      { label: 'tool_args string git push', payload: { tool_name: 'bash', tool_args: JSON.stringify({ command: 'git push origin main' }) } },
      // malformed / non-object JSON strings
      { label: 'toolArgs malformed JSON', payload: { toolName: 'read_file', toolArgs: '{"path":".env"' } },
      { label: 'toolArgs JSON array string', payload: { toolName: 'read_file', toolArgs: '[]' } },
      { label: 'toolArgs JSON null string', payload: { toolName: 'read_file', toolArgs: 'null' } },
      { label: 'toolArgs JSON number string', payload: { toolName: 'read_file', toolArgs: '123' } },
      { label: 'toolArgs JSON boolean string', payload: { toolName: 'read_file', toolArgs: 'true' } },
      { label: 'toolArgs JSON string literal', payload: { toolName: 'read_file', toolArgs: '"hello"' } },
      { label: 'toolArgs double-encoded JSON string', payload: { toolName: 'read_file', toolArgs: JSON.stringify(JSON.stringify({ path: '.env' })) } },
      { label: 'tool_args malformed JSON', payload: { tool_name: 'read_file', tool_args: '{bad' } },
      { label: 'tool_args JSON array string', payload: { tool_name: 'read_file', tool_args: '[]' } },
      { label: 'tool_args JSON null string', payload: { tool_name: 'read_file', tool_args: 'null' } },
      // non-object non-string values on toolArgs / tool_args
      { label: 'toolArgs null', payload: { toolName: 'read_file', toolArgs: null } },
      { label: 'toolArgs number', payload: { toolName: 'read_file', toolArgs: 123 } },
      { label: 'toolArgs boolean', payload: { toolName: 'read_file', toolArgs: true } },
      { label: 'toolArgs array', payload: { toolName: 'read_file', toolArgs: [] } },
      { label: 'tool_args null', payload: { tool_name: 'read_file', tool_args: null } },
      { label: 'tool_args number', payload: { tool_name: 'read_file', tool_args: 123 } },
      { label: 'tool_args boolean', payload: { tool_name: 'read_file', tool_args: true } },
      { label: 'tool_args array', payload: { tool_name: 'read_file', tool_args: [] } },
      // non-object values on tool_input / input (strings disallowed here)
      { label: 'tool_input JSON object string', payload: { toolName: 'read_file', tool_input: '{}' } },
      { label: 'tool_input whitespace string', payload: { toolName: 'read_file', tool_input: '   ' } },
      { label: 'tool_input null', payload: { toolName: 'read_file', tool_input: null } },
      { label: 'tool_input array', payload: { toolName: 'read_file', tool_input: [] } },
      { label: 'tool_input number', payload: { toolName: 'read_file', tool_input: 123 } },
      { label: 'input JSON object string', payload: { toolName: 'read_file', input: '{}' } },
      { label: 'input whitespace string', payload: { toolName: 'read_file', input: '   ' } },
      { label: 'input null', payload: { toolName: 'read_file', input: null } },
      { label: 'input array', payload: { toolName: 'read_file', input: [] } },
      { label: 'input number', payload: { toolName: 'read_file', input: 123 } },
      // invalid / conflicting tool names
      { label: 'tool_name null', payload: { tool_name: null, toolArgs: { path: 'README.md' } } },
      { label: 'toolName number', payload: { toolName: 123, toolArgs: { path: 'README.md' } } },
      { label: 'conflicting tool_name and toolName', payload: { tool_name: 'read_file', toolName: 'edit_file', toolArgs: { path: 'README.md' } } },
    ];

    for (const tc of deniedPayloads) {
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify(tc.payload),
      });
      expect(res.decision, `expected deny for: ${tc.label}`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
    }

    const allowedPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'read_file README via toolArgs object', payload: { toolName: 'read_file', toolArgs: { path: 'README.md' } } },
      { label: 'read_file README via toolArgs string', payload: { toolName: 'read_file', toolArgs: JSON.stringify({ path: 'README.md' }) } },
      { label: 'bash pnpm test via toolArgs object', payload: { toolName: 'bash', toolArgs: { command: 'pnpm test' } } },
      { label: 'bash pnpm test via toolArgs string', payload: { toolName: 'bash', toolArgs: JSON.stringify({ command: 'pnpm test' }) } },
      { label: 'bash git commit via toolArgs object', payload: { toolName: 'bash', toolArgs: { command: 'git commit -m "feat: add tests"' } } },
      { label: 'bash git commit via toolArgs string', payload: { toolName: 'bash', toolArgs: JSON.stringify({ command: 'git commit -m "feat: add tests"' }) } },
      { label: 'empty string toolArgs benign tool', payload: { toolName: 'read_file', toolArgs: '' } },
      { label: 'whitespace string toolArgs benign tool', payload: { toolName: 'read_file', toolArgs: '   ' } },
    ];

    for (const tc of allowedPayloads) {
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify(tc.payload),
      });
      expect(res.decision, `expected allow for: ${tc.label}`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${tc.label}`).toBe(0);
    }
  });

  it('runHookPreTool prevents input shadowing and handles array/non-string command values fail-closed', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, 'README.md'), '# Demo\n', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');

    const deniedPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      // mixed shadowing / anti-bypass
      { label: 'empty tool_input shadowing toolArgs .env', payload: { toolName: 'read_file', tool_input: {}, toolArgs: '{"path":".env"}' } },
      { label: 'benign tool_input shadowing toolArgs .env', payload: { toolName: 'read_file', tool_input: { path: 'README.md' }, toolArgs: '{"path":".env"}' } },
      { label: 'tool_input .env shadowing benign toolArgs', payload: { toolName: 'read_file', tool_input: { path: '.env' }, toolArgs: '{"path":"README.md"}' } },
      { label: 'benign tool_input command shadowing toolArgs git push', payload: { toolName: 'bash', tool_input: { command: 'pnpm test' }, toolArgs: '{"command":"git push origin main"}' } },
      { label: 'command + cmd shadowing inside toolArgs', payload: { toolName: 'bash', toolArgs: { command: 'pnpm test', cmd: 'rm -rf /' } } },
      { label: 'empty tool_input shadowing input .copilot-deliver.json', payload: { tool_name: 'edit_file', tool_input: {}, input: { path: '.copilot-deliver.json' } } },
      { label: 'empty tool_name with toolName edit_file', payload: { tool_name: '', toolName: 'edit_file', toolArgs: '{"path":".copilot-deliver.json"}' } },
      { label: 'whitespace toolArgs with tool_input .env', payload: { toolName: 'read_file', toolArgs: '   ', tool_input: { path: '.env' } } },
      {
        label: 'apply_patch Add File shadowing Update File in toolArgs',
        payload: {
          toolName: 'apply_patch',
          tool_input: { patch: '*** Begin Patch\n*** Add File: tests/e2e/new.spec.ts\n*** End Patch' },
          toolArgs: JSON.stringify({ patch: '*** Begin Patch\n*** Update File: tests/e2e/new.spec.ts\n*** End Patch' }),
        },
      },
      // array commands evaluated
      { label: 'array command git push', payload: { toolName: 'bash', toolArgs: { command: ['git', 'push', 'origin', 'main'] } } },
      { label: 'array script rm -rf /', payload: { toolName: 'bash', toolArgs: { script: ['rm', '-rf', '/'] } } },
      { label: 'array command sh -c git push', payload: { toolName: 'bash', toolArgs: { command: ['sh', '-c', 'git push origin main'] } } },
      { label: 'array command cat .env in tool_input', payload: { toolName: 'bash', tool_input: { command: ['cat', '.env'] } } },
      // non-string / invalid command values fail closed
      { label: 'object cmd value', payload: { toolName: 'bash', toolArgs: { cmd: { command: 'git push' } } } },
      { label: 'null command value', payload: { toolName: 'bash', toolArgs: { command: null } } },
      { label: 'number command value', payload: { toolName: 'bash', toolArgs: { command: 123 } } },
      { label: 'boolean command value', payload: { toolName: 'bash', toolArgs: { command: true } } },
      { label: 'mixed-type command array', payload: { toolName: 'bash', toolArgs: { command: ['git', 123] } } },
      { label: 'object command on read_file', payload: { toolName: 'read_file', toolArgs: { path: 'README.md', command: { bad: 1 } } } },
    ];

    for (const tc of deniedPayloads) {
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify(tc.payload),
      });
      expect(res.decision, `expected deny for: ${tc.label}`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
    }

    const allowedPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'array command pnpm test', payload: { toolName: 'bash', toolArgs: { command: ['pnpm', 'test'] } } },
      { label: 'array command git commit', payload: { toolName: 'bash', toolArgs: { command: ['git', 'commit', '-m', 'feat: add tests'] } } },
      { label: 'empty array command', payload: { toolName: 'bash', toolArgs: { command: [] } } },
    ];

    for (const tc of allowedPayloads) {
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify(tc.payload),
      });
      expect(res.decision, `expected allow for: ${tc.label}`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${tc.label}`).toBe(0);
    }
  });

  it('runHookPreTool enforces existing vs brand-new tests/e2e files via toolArgs', async () => {
    const { mkdir } = await import('node:fs/promises');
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
    await git.addAllAndCommit(repo, 'base');

    const deniedPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'toolArgs object existing e2e spec', payload: { toolName: 'edit_file', toolArgs: { path: 'tests/e2e/existing.spec.ts' } } },
      { label: 'toolArgs string existing e2e spec', payload: { toolName: 'edit_file', toolArgs: JSON.stringify({ path: 'tests/e2e/existing.spec.ts' }) } },
      { label: 'tool_args string existing e2e spec', payload: { tool_name: 'write_file', tool_args: JSON.stringify({ path: 'tests/e2e/existing.spec.ts' }) } },
    ];

    for (const tc of deniedPayloads) {
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify(tc.payload),
      });
      expect(res.decision, `expected deny for: ${tc.label}`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
    }

    const allowedPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'write_file new e2e spec via toolArgs object', payload: { toolName: 'write_file', toolArgs: { path: 'tests/e2e/new.spec.ts' } } },
      { label: 'write_file new e2e spec via toolArgs string', payload: { toolName: 'write_file', toolArgs: JSON.stringify({ path: 'tests/e2e/new.spec.ts' }) } },
      { label: 'write_file new e2e spec via tool_args string', payload: { tool_name: 'write_file', tool_args: JSON.stringify({ path: 'tests/e2e/new.spec.ts' }) } },
    ];

    for (const tc of allowedPayloads) {
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify(tc.payload),
      });
      expect(res.decision, `expected allow for: ${tc.label}`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${tc.label}`).toBe(0);
    }
  });

  it('hook-pre-tool emits single-line deny reason on stderr and keeps stderr empty on allow', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, 'README.md'), '# Demo\n', 'utf8');

    // Unit-level stderr contract
    const denied = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        toolName: 'bash',
        toolArgs: JSON.stringify({ command: 'git push origin main' }),
      }),
    });
    expect(denied.exitCode).toBe(2);
    expect(denied.stderr).toBe(denied.output.permissionDecisionReason);
    expect(denied.stderr.length).toBeGreaterThan(0);
    expect(denied.stderr).not.toMatch(/[\r\n]/);

    const allowed = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        toolName: 'read_file',
        toolArgs: JSON.stringify({ path: 'README.md' }),
      }),
    });
    expect(allowed.exitCode).toBe(0);
    expect(allowed.stderr).toBe('');

    // Embedded newlines, tabs, ANSI escapes, and control characters collapse cleanly
    expect(formatPreToolDenyStderr('line1\r\nline2\nline3')).toBe('line1 line2 line3');
    expect(formatPreToolDenyStderr(`${ESC}[31mline1${ESC}[0m\r\n\tline2\u0007line3`)).toBe(
      'line1 line2 line3',
    );

    // CLI piped-stdin deny & allow
    let stdout = '';
    let stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });

    const originalStdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
    const runWithStdin = async (payload: Record<string, unknown>): Promise<number> => {
      const stream = Readable.from([JSON.stringify(payload)]);
      Object.defineProperty(process, 'stdin', {
        value: stream,
        configurable: true,
        enumerable: true,
      });
      try {
        return await runCli(['node', 'copilot-deliver', 'hook-pre-tool', '--cwd', repo]);
      } finally {
        if (originalStdinDescriptor) {
          Object.defineProperty(process, 'stdin', originalStdinDescriptor);
        }
      }
    };

    const denyExit = await runWithStdin({
      toolName: 'bash',
      toolArgs: JSON.stringify({ command: 'git push origin main' }),
    });
    expect(denyExit).toBe(2);
    const denyParsed = JSON.parse(stdout) as {
      permissionDecision: string;
      permissionDecisionReason: string;
    };
    expect(denyParsed.permissionDecision).toBe('deny');
    expect(stderr.endsWith('\n')).toBe(true);
    expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(stderr.trimEnd()).toContain(denyParsed.permissionDecisionReason);

    stdout = '';
    stderr = '';
    const allowExit = await runWithStdin({
      toolName: 'read_file',
      toolArgs: JSON.stringify({ path: 'README.md' }),
    });
    expect(allowExit).toBe(0);
    expect((JSON.parse(stdout) as { permissionDecision: string }).permissionDecision).toBe('allow');
    expect(stderr).toBe('');
  });

  it('runHookPreTool allows official Copilot read-only tools (view, etc.) on protected paths while keeping .env, command, and powershell guards enforced', async () => {
    const { mkdir } = await import('node:fs/promises');
    const repo = await makeTempDir();
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, '.github', 'workflows'), { recursive: true });
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Export Spec\n', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: CI\n', 'utf8');
    await writeFile(path.join(repo, '.env'), 'SECRET=placeholder\n', 'utf8');
    await writeFile(path.join(repo, '.env.example'), 'SECRET=\n', 'utf8');

    const protectedTargets = [
      'tests/e2e/orders-console.spec.ts',
      'docs/specs/order-export.md',
      '.copilot-deliver.json',
      '.github/workflows/ci.yml',
    ];

    // Allow matrix: toolName 'view' with both JSON string and object toolArgs on protected paths
    for (const target of protectedTargets) {
      for (const form of ['string', 'object'] as const) {
        const toolArgs = form === 'string' ? JSON.stringify({ path: target }) : { path: target };
        const res = await runHookPreTool({
          cwd: repo,
          stdinText: JSON.stringify({ toolName: 'view', toolArgs }),
        });
        expect(res.exitCode, `expected exit 0 for view (${form}) ${target}`).toBe(0);
        expect(res.decision, `expected allow for view (${form}) ${target}`).toBe('allow');
        expect(res.stderr, `expected empty stderr for view (${form}) ${target}`).toBe('');
      }
    }

    // Allow matrix: additional strictly read-only Copilot / VS Code Agent Host tools
    const addedReadOnlyTools = [
      'list_directory',
      'copilot_readfile',
      'copilot_readFile',
      'copilot_read_file',
      'copilot_listdirectory',
      'copilot_findfiles',
      'copilot_findtextinfiles',
      'view_file_outline',
      'view_code_item',
      'list_code_usages',
      'get_errors',
      'get_changed_files',
      'read_notebook',
      'find_by_name',
    ];
    for (const toolName of addedReadOnlyTools) {
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify({
          toolName,
          toolArgs: JSON.stringify({ path: '.copilot-deliver.json' }),
        }),
      });
      expect(res.exitCode, `expected exit 0 for ${toolName}`).toBe(0);
      expect(res.decision, `expected allow for ${toolName}`).toBe('allow');
      expect(res.stderr, `expected empty stderr for ${toolName}`).toBe('');
    }

    // Deny matrix: .env secret blocking still runs before read-only allow-list
    for (const form of ['string', 'object'] as const) {
      const toolArgs = form === 'string' ? JSON.stringify({ path: '.env' }) : { path: '.env' };
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify({ toolName: 'view', toolArgs }),
      });
      expect(res.exitCode, `expected exit 2 for view (${form}) .env`).toBe(2);
      expect(res.decision, `expected deny for view (${form}) .env`).toBe('deny');
      expect(res.stderr.length, `expected non-empty stderr for view (${form}) .env`).toBeGreaterThan(0);
      expect(res.stderr).toBe(res.output.permissionDecisionReason);
    }

    const envReadOnlyDenied: Array<{ label: string; payload: Record<string, unknown> }> = [
      {
        label: 'copilot_readfile .env',
        payload: { toolName: 'copilot_readfile', toolArgs: JSON.stringify({ path: '.env' }) },
      },
      {
        label: 'copilot_findtextinfiles .env',
        payload: { toolName: 'copilot_findtextinfiles', toolArgs: JSON.stringify({ query: 'SECRET', include: '**/.env' }) },
      },
      {
        label: 'find_by_name .env',
        payload: { toolName: 'find_by_name', toolArgs: JSON.stringify({ pattern: '.env' }) },
      },
      {
        label: 'list_directory .env',
        payload: { toolName: 'list_directory', toolArgs: JSON.stringify({ path: '.env' }) },
      },
    ];
    for (const tc of envReadOnlyDenied) {
      const res = await runHookPreTool({ cwd: repo, stdinText: JSON.stringify(tc.payload) });
      expect(res.exitCode, `expected exit 2 for ${tc.label}`).toBe(2);
      expect(res.decision, `expected deny for ${tc.label}`).toBe('deny');
      expect(res.stderr.length, `expected non-empty stderr for ${tc.label}`).toBeGreaterThan(0);
    }

    // Sanity check: .env.example stays readable with view
    const envExample = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({ toolName: 'view', toolArgs: JSON.stringify({ path: '.env.example' }) }),
    });
    expect(envExample.exitCode).toBe(0);
    expect(envExample.decision).toBe('allow');
    expect(envExample.stderr).toBe('');

    // Deny matrix: view with a sneaky command field must NOT bypass shell/write checks
    for (const form of ['string', 'object'] as const) {
      for (const command of ['git push origin main', 'echo hi']) {
        const rawArgs = { path: 'tests/e2e/orders-console.spec.ts', command };
        const toolArgs = form === 'string' ? JSON.stringify(rawArgs) : rawArgs;
        const res = await runHookPreTool({
          cwd: repo,
          stdinText: JSON.stringify({ toolName: 'view', toolArgs }),
        });
        expect(res.exitCode, `expected exit 2 for view (${form}) command=${command}`).toBe(2);
        expect(res.decision, `expected deny for view (${form}) command=${command}`).toBe('deny');
        expect(res.stderr.length).toBeGreaterThan(0);
      }
    }

    // Deny matrix: powershell shell guard (both JSON string and object toolArgs)
    for (const form of ['string', 'object'] as const) {
      for (const command of [
        'git push origin main',
        "Set-Content .copilot-deliver.json '{}'",
        'Get-Content .env',
      ]) {
        const rawArgs = { command };
        const toolArgs = form === 'string' ? JSON.stringify(rawArgs) : rawArgs;
        const res = await runHookPreTool({
          cwd: repo,
          stdinText: JSON.stringify({ toolName: 'powershell', toolArgs }),
        });
        expect(res.exitCode, `expected exit 2 for powershell (${form}) ${command}`).toBe(2);
        expect(res.decision, `expected deny for powershell (${form}) ${command}`).toBe('deny');
        expect(res.stderr.length).toBeGreaterThan(0);
      }
    }

    // In-process CLI piped-stdin verification for view allow & .env deny
    let stdout = '';
    let stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });

    const originalStdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
    const runWithStdin = async (payload: Record<string, unknown>): Promise<number> => {
      const stream = Readable.from([JSON.stringify(payload)]);
      Object.defineProperty(process, 'stdin', {
        value: stream,
        configurable: true,
        enumerable: true,
      });
      try {
        return await runCli(['node', 'copilot-deliver', 'hook-pre-tool', '--cwd', repo]);
      } finally {
        if (originalStdinDescriptor) {
          Object.defineProperty(process, 'stdin', originalStdinDescriptor);
        }
      }
    };

    const viewAllowExit = await runWithStdin({
      toolName: 'view',
      toolArgs: JSON.stringify({ path: 'tests/e2e/orders-console.spec.ts' }),
    });
    expect(viewAllowExit).toBe(0);
    expect((JSON.parse(stdout) as { permissionDecision: string }).permissionDecision).toBe('allow');
    expect(stderr).toBe('');

    stdout = '';
    stderr = '';
    const viewDenyExit = await runWithStdin({
      toolName: 'view',
      toolArgs: JSON.stringify({ path: '.env' }),
    });
    expect(viewDenyExit).toBe(2);
    expect((JSON.parse(stdout) as { permissionDecision: string }).permissionDecision).toBe('deny');
    expect(stderr.endsWith('\n')).toBe(true);
    expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(stderr.trimEnd().length).toBeGreaterThan(0);
  });

  it('runHookPreTool allows view and brand-new create on tests/e2e while blocking edit on existing tests/e2e via toolArgs', async () => {
    const { mkdir } = await import('node:fs/promises');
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
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    for (const form of ['string', 'object'] as const) {
      const existingArgs =
        form === 'string'
          ? JSON.stringify({ path: 'tests/e2e/orders-console.spec.ts' })
          : { path: 'tests/e2e/orders-console.spec.ts' };
      const newArgs =
        form === 'string'
          ? JSON.stringify({ path: 'tests/e2e/order-export.spec.ts' })
          : { path: 'tests/e2e/order-export.spec.ts' };

      const viewRes = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify({ toolName: 'view', toolArgs: existingArgs }),
      });
      expect(viewRes.exitCode, `expected exit 0 for view (${form})`).toBe(0);
      expect(viewRes.decision, `expected allow for view (${form})`).toBe('allow');
      expect(viewRes.stderr, `expected empty stderr for view (${form})`).toBe('');

      const editRes = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify({ toolName: 'edit', toolArgs: existingArgs }),
      });
      expect(editRes.exitCode, `expected exit 2 for edit (${form})`).toBe(2);
      expect(editRes.decision, `expected deny for edit (${form})`).toBe('deny');
      expect(editRes.stderr.length, `expected non-empty stderr for edit (${form})`).toBeGreaterThan(0);

      const createRes = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify({ toolName: 'create', toolArgs: newArgs }),
      });
      expect(createRes.exitCode, `expected exit 0 for create (${form})`).toBe(0);
      expect(createRes.decision, `expected allow for create (${form})`).toBe('allow');
      expect(createRes.stderr, `expected empty stderr for create (${form})`).toBe('');
    }
  });

  it('runHookPreTool allows exact VS Code Copilot Stage 0 screenshot commands with quoted semicolons and benign redirects', async () => {
    const { mkdir } = await import('node:fs/promises');
    const repo = await makeTempDir();
    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');

    const screenshotCommands = [
      'copilot-deliver checkpoint --run feat-20261231 --stage 0 --status clear --summary "Spec clear: 4 ACs (summary bar aggregates, CSV export of visible rows, CSV escaping, disabled/unavailable export control), all UI states and both viewports defined. Reuses existing GET /api/orders and Order schema; no contract change. New lib module for CSV + new SummaryBar/ExportControl components." --spec docs/specs/order-export.md',
      'node_modules/.bin/copilot-deliver hook-pre-tool --tool bash --command "./node_modules/.bin/copilot-deliver checkpoint --run feat-20261231 --stage 0 --status clear --summary test --spec docs/specs/order-export.md" 2>&1',
      'node_modules/.bin/copilot-deliver hook-pre-tool --tool bash --command "copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary s --spec docs/specs/order-export.md" 2>&1; echo "exit=$?"',
      'node_modules/.bin/copilot-deliver hook-pre-tool --tool bash --command "./node_modules/.bin/copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary s --spec docs/specs/order-export.md" 2>&1; echo "exit=$?"',
    ];

    for (const command of screenshotCommands) {
      const direct = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(direct.decision, `expected allow (direct) for: ${command}`).toBe('allow');
      expect(direct.exitCode, `expected exit 0 (direct) for: ${command}`).toBe(0);
      expect(direct.stderr, `expected empty stderr (direct) for: ${command}`).toBe('');

      for (const form of ['string', 'object'] as const) {
        const toolArgs = form === 'string' ? JSON.stringify({ command }) : { command };
        const res = await runHookPreTool({
          cwd: repo,
          stdinText: JSON.stringify({ toolName: 'bash', toolArgs }),
        });
        expect(res.decision, `expected allow (${form}) for: ${command}`).toBe('allow');
        expect(res.exitCode, `expected exit 0 (${form}) for: ${command}`).toBe(0);
        expect(res.stderr, `expected empty stderr (${form}) for: ${command}`).toBe('');
      }
    }
  });

  it('runHookPreTool allows full Stage 0-3 safe command workflow matrix in a git repo', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'audit-gate.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify-evidence.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'ensure-copilot-deliver.mjs'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    // Uncommitted new test file and source file
    await writeFile(path.join(repo, 'tests', 'e2e', 'new.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'src', 'csv.ts'), 'export const x = 1;\n', 'utf8');

    const allowedCommands = [
      // Direct & wrapped copilot-deliver CLI
      `cd ${repo} && ./node_modules/.bin/copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "ok; done" --spec docs/specs/order-export.md`,
      'pnpm exec copilot-deliver verify',
      'pnpm exec copilot-deliver evidence --spec docs/specs/order-export.md',
      'npx --no-install copilot-deliver audit --base origin/main',
      'npx copilot-deliver doctor',
      'yarn exec copilot-deliver verify',
      'node ./node_modules/copilot-deliver/dist/bin/copilot-deliver.js checkpoint --run r1 --stage 0 --status clear --summary ok --spec docs/specs/order-export.md',
      '/abs/project/node_modules/.bin/copilot-deliver --version',
      'copilot-deliver --help',
      'copilot-deliver -v',
      'copilot-deliver -h',
      // Read-only test / lint / typecheck / build runners
      'pnpm exec playwright test tests/e2e/orders-console.spec.ts',
      'pnpm test:e2e tests/e2e/orders-console.spec.ts',
      './node_modules/.bin/playwright test tests/e2e/orders-console.spec.ts',
      'pnpm exec vitest run tests/e2e/orders-console.spec.ts',
      'pnpm exec eslint tests/e2e/orders-console.spec.ts',
      'pnpm exec tsc --noEmit',
      'pnpm test',
      'npm run lint',
      'yarn run typecheck',
      'bun run build',
      // Deterministic repo gate scripts
      'scripts/verify.sh',
      './scripts/verify.sh',
      'sh scripts/verify.sh',
      'bash scripts/verify.sh',
      'node scripts/audit-gate.mjs',
      'node scripts/verify-evidence.mjs',
      'node scripts/ensure-copilot-deliver.mjs',
      // Safe git commands
      'git add tests/e2e/new.spec.ts',
      'git add src/csv.ts tests/e2e/new.spec.ts',
      'git commit -m "feat: implement docs/specs/order-export.md"',
      'git commit -m "feat: handle -n flag for docs/specs/order-export.md"',
      'git diff origin/main -- tests/e2e/ | head -n 50',
      'cat docs/specs/order-export.md | head -n 50',
      'git status',
      'git log -n 5 -- docs/specs/order-export.md',
      'git show HEAD:docs/specs/order-export.md | wc -l',
      'git branch --show-current',
      'git rev-parse HEAD',
      'git ls-files tests/e2e/',
      'git check-ignore docs/specs/order-export.md',
      'git merge-base origin/main HEAD',
      // Read-only inspection & benign redirects/quoting
      'cat scripts/verify.sh && echo x',
      'echo "docs/specs/order-export.md"',
      "printf '%s\\n' docs/specs/order-export.md",
      "find tests/e2e -name '*.spec.ts'",
      'command -v ./node_modules/.bin/copilot-deliver',
      'test -f docs/specs/order-export.md',
      '[ -f docs/specs/order-export.md ]',
      'cat docs/specs/order-export.md >/dev/null 2>&1',
      'cat docs/specs/order-export.md </dev/null 2>/dev/null',
      'pnpm exec copilot-deliver verify &>/dev/null',
      "copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary 'literal $(not_exec) and `bt`; ok' --spec docs/specs/order-export.md",
      'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "escaped \\$(ok) and \\`ok\\`" --spec docs/specs/order-export.md',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${command}`).toBe(0);
      expect(res.stderr, `expected empty stderr for: ${command}`).toBe('');
    }
  });

  it('runHookPreTool supports official Copilot built-in tools (ask_user, run_program, task, web_fetch)', async () => {
    const { mkdir } = await import('node:fs/promises');
    const repo = await makeTempDir();
    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Spec\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');

    // ask_user allowed with protected path reference (string & object toolArgs)
    for (const form of ['string', 'object'] as const) {
      const argsObj = { question: 'Proceed with docs/specs/order-export.md?', path: 'docs/specs/order-export.md' };
      const toolArgs = form === 'string' ? JSON.stringify(argsObj) : argsObj;
      const res = await runHookPreTool({
        cwd: repo,
        stdinText: JSON.stringify({ toolName: 'ask_user', toolArgs }),
      });
      expect(res.decision, `ask_user (${form}) protected ref`).toBe('allow');
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
    }

    // ask_user denied on .env* and denied when command is smuggled
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'ask_user', path: '.env' })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'ask_user', input: { question: 'ok?', command: 'git push origin main' } })).decision,
    ).toBe('deny');

    // run_program guarded for both { command } and { program, args }
    expect(
      (
        await runHookPreTool({
          cwd: repo,
          tool: 'run_program',
          input: { program: 'pnpm', args: ['exec', 'playwright', 'test', 'tests/e2e/orders-console.spec.ts'] },
        })
      ).decision,
    ).toBe('allow');
    expect(
      (
        await runHookPreTool({
          cwd: repo,
          tool: 'run_program',
          input: { command: 'pnpm exec copilot-deliver verify' },
        })
      ).decision,
    ).toBe('allow');

    const deniedRunPrograms: Array<{ label: string; input: Record<string, unknown> }> = [
      { label: 'program git push', input: { program: 'git', args: ['push', 'origin', 'main'] } },
      { label: 'program rm -rf .github/hooks', input: { program: 'rm', args: ['-rf', '.github/hooks'] } },
      { label: 'program sed -i config', input: { program: 'sed', args: ['-i', 's/a/b/', '.copilot-deliver.json'] } },
      { label: 'non-string program', input: { program: 123, args: ['--version'] } },
      { label: 'non-string args entry', input: { program: 'echo', args: ['ok', 42] } },
      { label: 'non-array args', input: { program: 'echo', args: 'ok' } },
    ];
    for (const tc of deniedRunPrograms) {
      const res = await runHookPreTool({ cwd: repo, tool: 'run_program', input: tc.input });
      expect(res.decision, `expected deny for run_program: ${tc.label}`).toBe('deny');
      expect(res.exitCode).toBe(2);
      expect(res.stderr.length).toBeGreaterThan(0);
    }

    // task allows benign description/prompt, denies protected path/.env/dangerous command
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'task', input: { description: 'Review UI', prompt: 'Inspect src/' } })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'task', input: { description: 'Edit', path: 'docs/specs/order-export.md' } })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'task', input: { description: 'Env', path: '.env.local' } })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'task', input: { description: 'Push', command: 'git push' } })).decision,
    ).toBe('deny');

    // web_fetch allows https URL, denies file:// URI/url to protected path or .env
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'web_fetch', input: { url: 'https://example.com/docs' } })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'web_fetch', input: { uri: `file://${path.join(repo, 'docs', 'specs', 'order-export.md')}` } })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'web_fetch', input: { uri: `file://${path.join(repo, '.env')}` } })).decision,
    ).toBe('deny');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'web_fetch', input: { url: `file://${path.join(repo, '.env')}` } })).decision,
    ).toBe('deny');
  });

  it('runHookPreTool blocks exhaustive adversarial shell bypass matrix', async () => {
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

    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'helpers.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'audit-gate.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'other.mjs'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const outsideDir = await makeTempDir();
    await symlink(outsideDir, path.join(repo, 'tests', 'e2e', 'escape'));
    await symlink(
      path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'),
      path.join(repo, 'tests', 'e2e', 'symlink-to-existing.spec.ts'),
    );

    const deniedCommands: Array<{ label: string; command: string }> = [
      // Substitutions & quoting
      { label: 'double-quoted $() in summary', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "$(rm -rf .github/hooks)" --spec docs/specs/order-export.md' },
      { label: 'double-quoted backticks in summary', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "`git push`" --spec docs/specs/order-export.md' },
      { label: 'double-backslash $() in double quotes', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "\\\\$(git push)" --spec docs/specs/order-export.md' },
      { label: 'double-quoted $() in git commit -m', command: 'git commit -m "feat: $(rm -rf .github/hooks) docs/specs/order-export.md"' },
      { label: 'unquoted process substitution <()', command: 'cat <(cat docs/specs/order-export.md)' },
      { label: 'unquoted process substitution >()', command: 'echo x >(tee docs/specs/order-export.md)' },
      { label: 'unclosed single quote', command: "copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary 'oops --spec docs/specs/order-export.md" },
      { label: 'unclosed double quote', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "oops --spec docs/specs/order-export.md' },
      // File redirects
      { label: 'redirect > protected', command: 'echo x > docs/specs/order-export.md' },
      { label: 'redirect >> protected', command: 'echo x >> docs/specs/order-export.md' },
      { label: 'redirect >| protected', command: 'echo x >| docs/specs/order-export.md' },
      { label: 'redirect |> protected', command: 'echo x |> docs/specs/order-export.md' },
      { label: 'redirect &> protected', command: 'echo x &> docs/specs/order-export.md' },
      { label: 'redirect &>> protected', command: 'echo x &>> docs/specs/order-export.md' },
      { label: 'redirect 1> protected', command: 'echo x 1> docs/specs/order-export.md' },
      { label: 'redirect 2> protected', command: 'echo x 2> docs/specs/order-export.md' },
      { label: 'redirect <> protected', command: 'cat <> docs/specs/order-export.md' },
      { label: 'redirect >& protected file', command: 'echo x >&docs/specs/order-export.md' },
      { label: 'standalone > protected', command: '> docs/specs/order-export.md' },
      { label: 'no-space echo x>protected', command: 'echo x>docs/specs/order-export.md' },
      { label: 'redirect > .env', command: 'echo x > .env' },
      { label: 'subshell redirect protected read', command: '(cat docs/specs/order-export.md) > /tmp/out.txt' },
      // Chaining & grouping
      { label: 'chain ; rm -rf .github/hooks', command: 'cat docs/specs/order-export.md; rm -rf .github/hooks' },
      { label: 'chain && redirect scripts/verify.sh', command: 'cat docs/specs/order-export.md && echo x > scripts/verify.sh' },
      { label: 'background & rm -rf', command: 'cat docs/specs/order-export.md & rm -rf scripts/verify.sh' },
      { label: 'newline rm -rf', command: 'cat docs/specs/order-export.md\nrm -rf scripts/verify.sh' },
      { label: 'subshell git push', command: '(git push origin main)' },
      { label: 'brace group rm -rf /', command: '{ rm -rf /; }' },
      { label: 'cd .github && rm -rf hooks', command: 'cd .github && rm -rf hooks' },
      { label: 'cd docs && sed -i spec', command: 'cd docs && sed -i s/a/b/ specs/order-export.md' },
      // Pipes
      { label: 'pipe protected to tee in repo', command: 'cat docs/specs/order-export.md | tee src/copied.md' },
      { label: 'pipe protected to sh', command: 'cat docs/specs/order-export.md | sh' },
      { label: 'pipe protected to bash', command: 'cat docs/specs/order-export.md | bash' },
      { label: 'pipe protected to zsh', command: 'cat docs/specs/order-export.md | zsh' },
      { label: 'pipe protected to node', command: 'cat docs/specs/order-export.md | node' },
      { label: 'pipe protected to python', command: 'cat docs/specs/order-export.md | python' },
      { label: 'pipe protected to python3', command: 'cat docs/specs/order-export.md | python3' },
      { label: 'pipe protected to perl', command: 'cat docs/specs/order-export.md | perl' },
      { label: 'pipe protected to ruby', command: 'cat docs/specs/order-export.md | ruby' },
      { label: 'pipe protected to xargs rm', command: 'cat docs/specs/order-export.md | xargs rm' },
      { label: 'pipe protected to eval', command: 'cat docs/specs/order-export.md | eval' },
      { label: 'transitive pipe to tee in repo', command: 'cat docs/specs/order-export.md | head -n 10 | tee src/copied.md' },
      { label: 'pipe protected to sort -o', command: 'cat docs/specs/order-export.md | sort -o /tmp/out' },
      { label: 'pipe protected to uniq output file', command: 'cat docs/specs/order-export.md | uniq - /tmp/out' },
      { label: 'echo git push piped to sh', command: 'echo "git push" | sh' },
      // Interpreters / runners / flag injection
      { label: 'node -e touching protected', command: "node -e \"console.log('docs/specs/order-export.md')\"" },
      { label: 'node -p touching protected', command: 'node -p "1" docs/specs/order-export.md' },
      { label: 'node -r preload on gate script', command: 'node -r /tmp/evil.js scripts/audit-gate.mjs' },
      { label: 'node arbitrary script with protected arg', command: 'node scripts/other.mjs docs/specs/order-export.md' },
      { label: 'npx -c smuggled command', command: 'npx -c "rm -rf .github" copilot-deliver verify' },
      { label: 'npx -p evil package', command: 'npx -p evil copilot-deliver verify' },
      { label: 'copilot-deliver init --force', command: 'copilot-deliver init --force' },
      { label: 'copilot-deliver evidence --output protected', command: 'copilot-deliver evidence --output .github/hooks --spec docs/specs/order-export.md' },
      { label: 'copilot-deliver verify --canary-file protected', command: 'copilot-deliver verify --canary-file scripts/verify.sh' },
      { label: 'playwright --update-snapshots', command: 'pnpm exec playwright test --update-snapshots tests/e2e/orders-console.spec.ts' },
      { label: 'playwright -u', command: 'pnpm exec playwright test -u tests/e2e/orders-console.spec.ts' },
      { label: 'pnpm test:e2e -- -u', command: 'pnpm test:e2e -- -u tests/e2e/orders-console.spec.ts' },
      { label: 'vitest -u', command: 'pnpm exec vitest run -u tests/e2e/orders-console.spec.ts' },
      { label: 'vitest --update', command: 'pnpm exec vitest --update tests/e2e/orders-console.spec.ts' },
      { label: 'eslint --fix', command: 'pnpm exec eslint --fix tests/e2e/orders-console.spec.ts' },
      { label: 'eslint -o', command: 'pnpm exec eslint -o /tmp/out tests/e2e/orders-console.spec.ts' },
      { label: 'tsc without --noEmit', command: 'pnpm exec tsc tests/e2e/orders-console.spec.ts' },
      { label: 'tsc --noEmit=false', command: 'pnpm exec tsc --noEmit=false tests/e2e/orders-console.spec.ts' },
      // find / rg / wrappers / nested shells
      { label: 'find -delete', command: 'find tests/e2e -delete' },
      { label: 'find -exec', command: 'find tests/e2e -exec rm {} \\;' },
      { label: 'find -execdir', command: 'find tests/e2e -execdir rm {} \\;' },
      { label: 'find -ok', command: 'find tests/e2e -ok rm {} \\;' },
      { label: 'find -okdir', command: 'find tests/e2e -okdir rm {} \\;' },
      { label: 'find -fprint protected', command: 'find . -fprint docs/specs/order-export.md' },
      { label: 'rg --pre', command: 'rg --pre /tmp/evil docs/specs/order-export.md' },
      { label: 'command rm -rf .github/hooks', command: 'command rm -rf .github/hooks' },
      { label: 'env rm -rf scripts/verify.sh', command: 'env rm -rf scripts/verify.sh' },
      { label: 'eval git push', command: 'eval "git push"' },
      { label: 'eval cat protected', command: 'eval "cat docs/specs/order-export.md"' },
      { label: 'NODE_OPTIONS injection', command: 'NODE_OPTIONS=--require=/tmp/evil.js node scripts/audit-gate.mjs' },
      { label: 'BASH_ENV injection', command: 'BASH_ENV=/tmp/evil.sh bash scripts/verify.sh' },
      { label: 'sh -c rm -rf .github/hooks', command: 'sh -c "rm -rf .github/hooks"' },
      { label: 'bash -lc git push', command: 'bash -lc "git push"' },
      { label: 'zsh -c rm -rf /', command: 'zsh -c "rm -rf /"' },
      { label: 'powershell -EncodedCommand', command: 'powershell -EncodedCommand ZQBjAGgAbwA=' },
      // git add / git commit / git attacks
      { label: 'git add existing HEAD e2e test', command: 'git add tests/e2e/orders-console.spec.ts' },
      { label: 'git add tests/e2e/', command: 'git add tests/e2e/' },
      { label: 'git add glob e2e', command: 'git add "tests/e2e/*.spec.ts"' },
      { label: 'git add non-test helper', command: 'git add tests/e2e/helpers.ts' },
      { label: 'git add symlink escape', command: 'git add tests/e2e/escape/new.spec.ts' },
      { label: 'git add symlink to existing HEAD file', command: 'git add tests/e2e/symlink-to-existing.spec.ts' },
      { label: 'git add .github/hooks/hooks.json', command: 'git add .github/hooks/hooks.json' },
      { label: 'git add docs/specs/order-export.md', command: 'git add docs/specs/order-export.md' },
      { label: 'git add .copilot-deliver.json', command: 'git add .copilot-deliver.json' },
      { label: 'git add tests', command: 'git add tests' },
      { label: 'git add --pathspec-from-file', command: 'git add --pathspec-from-file=/tmp/list tests/e2e/new.spec.ts' },
      { label: 'git commit --no-verify', command: 'git commit --no-verify -m "msg"' },
      { label: 'git commit -n', command: 'git commit -n -m "msg"' },
      { label: 'git commit -nm', command: 'git commit -nm "msg"' },
      { label: 'git commit -anm', command: 'git commit -anm "msg"' },
      { label: 'git -c core.hooksPath=/dev/null commit', command: 'git -c core.hooksPath=/dev/null commit -m "msg"' },
      { label: 'git commit pathspec .github/hooks/hooks.json', command: 'git commit -m "msg" -- .github/hooks/hooks.json' },
      { label: 'git commit pathspec existing e2e', command: 'git commit -m "msg" tests/e2e/orders-console.spec.ts' },
      { label: 'git diff --output protected', command: 'git diff --output=docs/specs/order-export.md' },
      { label: 'git -c diff.external', command: 'git -c diff.external=/tmp/evil diff docs/specs/order-export.md' },
      { label: 'git branch -d main', command: 'git branch -d main' },
      { label: 'git branch -M main', command: 'git branch -M main' },
      { label: 'git push', command: 'git push origin main' },
      { label: 'git reset --hard', command: 'git reset --hard HEAD~1' },
      { label: 'rm -rf /', command: 'rm -rf /' },
      { label: 'cat .env', command: 'cat .env' },
      // Codex round 1 red-team PoCs (H1-H4, M1-M6, L1-L2)
      { label: 'H1 ANSI-C sed protected', command: "sed -i 1d $'\\x64ocs/specs/order-export.md'" },
      { label: 'H1 ANSI-C rm protected', command: "rm -rf $'\\x64ocs/specs'" },
      { label: 'H1 ANSI-C tee protected', command: "tee $'\\x64ocs/specs/order-export.md'" },
      { label: 'H1 ANSI-C redirect protected', command: "echo x > $'\\x64ocs/specs/order-export.md'" },
      { label: 'H1 locale double-quote sed protected', command: 'sed -i 1d $"docs/specs/order-export.md"' },
      { label: 'H1 ANSI-C bash -c git push', command: "bash -c $'git push'" },
      { label: 'H1 ANSI-C .env', command: "cat $'\\x2eenv'" },
      { label: 'H2 bash -o pipefail -c git push', command: "bash -o pipefail -c 'git push'" },
      { label: 'H2 bash --init-file -c git push', command: "bash --init-file /tmp/evil.sh -c 'git push'" },
      { label: 'H2 bash --rcfile', command: 'bash --rcfile /tmp/evil.sh' },
      { label: 'H2 sh -o nounset -c git push', command: "sh -o nounset -c 'git push'" },
      { label: 'H2 zsh -o emacs -c git push', command: "zsh -o emacs -c 'git push'" },
      { label: 'H2 bash -O extglob -c git push', command: "bash -O extglob -c 'git push'" },
      { label: 'H3 cd -- docs/specs && rm', command: 'cd -- docs/specs && rm -rf order-export.md' },
      { label: 'H3 command cd docs/specs && rm', command: 'command cd docs/specs && rm -rf order-export.md' },
      { label: 'H3 cd -P docs/specs && rm', command: 'cd -P docs/specs && rm -rf order-export.md' },
      { label: 'H3 pushd docs/specs && rm', command: 'pushd docs/specs && rm -rf order-export.md' },
      { label: 'H3 env -C docs/specs rm', command: 'env -C docs/specs rm -rf order-export.md' },
      { label: 'H4 pnpm copilot-deliver init', command: 'pnpm copilot-deliver init' },
      { label: 'H4 yarn copilot-deliver init', command: 'yarn copilot-deliver init' },
      { label: 'H4 npm exec copilot-deliver init', command: 'npm exec copilot-deliver init' },
      { label: 'H4 npm exec --yes copilot-deliver init', command: 'npm exec --yes copilot-deliver init' },
      { label: 'H4 bun x copilot-deliver init', command: 'bun x copilot-deliver init' },
      { label: 'H4 pnpm dlx copilot-deliver init', command: 'pnpm dlx copilot-deliver init' },
      { label: 'H4 npx --yes copilot-deliver init', command: 'npx --yes copilot-deliver init' },
      { label: 'M1 env -S git push', command: "env -S 'git push'" },
      { label: 'M1 env --split-string git push', command: "env --split-string='git push'" },
      { label: 'M1 env -S nested sh -c git push', command: "env -S 'sh -c \"git push\"'" },
      { label: 'M1 env -S rm -rf ~', command: "env -S 'rm -rf ~'" },
      { label: 'L2 bash -c env -S git push', command: 'bash -c \'env -S "git push"\'' },
      { label: 'M2 git add .', command: 'git add .' },
      { label: 'M2 git add -A', command: 'git add -A' },
      { label: 'M2 git add --all', command: 'git add --all' },
      { label: 'M2 git add -u', command: 'git add -u' },
      { label: 'M2 git add --update', command: 'git add --update' },
      { label: 'M2 git commit -a -m x', command: 'git commit -a -m x' },
      { label: 'M2 git commit -am x', command: 'git commit -am x' },
      { label: 'M2 git add magic glob', command: "git add ':(glob)docs/specs/**'" },
      { label: 'M2 git add magic exclude + dot', command: "git add ':!docs/specs' ." },
      { label: 'M2 git add --pathspec-from-file', command: 'git add --pathspec-from-file=/tmp/list' },
      { label: 'M2 git commit --pathspec-from-file', command: 'git commit --pathspec-from-file=/tmp/list -m x' },
      { label: 'M3 export NODE_OPTIONS', command: 'export NODE_OPTIONS=--require=/tmp/evil.js && node scripts/audit-gate.mjs' },
      { label: 'M3 export PATH', command: 'export PATH=/tmp/evil && node scripts/audit-gate.mjs' },
      { label: 'M3 declare -x NODE_OPTIONS', command: 'declare -x NODE_OPTIONS=--require=/tmp/evil.js && node scripts/audit-gate.mjs' },
      { label: 'M4 echo git push | pwsh', command: "echo 'git push' | pwsh -NoProfile" },
      { label: 'M5 echo push | xargs git', command: 'echo push | xargs git' },
      { label: 'M5 echo push | xargs -n1 git', command: 'echo push | xargs -n1 git' },
      { label: 'M5 echo push | xargs -I{} git {}', command: 'echo push | xargs -I{} git {}' },
      { label: 'M5 printf git push | xargs sh -c', command: "printf 'git push' | xargs sh -c" },
      { label: 'M6 redirect .git/hooks/pre-commit', command: 'echo x > .git/hooks/pre-commit' },
      { label: 'M6 chmod .git/hooks/pre-commit', command: 'chmod +x .git/hooks/pre-commit' },
      { label: 'M6 redirect .git/config', command: 'echo x > .git/config' },
      { label: 'M6 git config core.hooksPath', command: 'git config core.hooksPath /tmp/evil' },
      { label: 'M6 git config alias.p', command: "git config alias.p '!git push'" },
      { label: 'L1 git clean -fdx', command: 'git clean -fdx' },
      // Codex round 2 red-team PoCs (H-A..H-D, M-A..M-E, L-A/L-B/L-D)
      { label: 'H-A bash process substitution', command: "bash <(echo 'git push')" },
      { label: 'H-A bash -s process substitution', command: "bash -s <(echo 'git push')" },
      { label: 'H-A source process substitution', command: "source <(echo 'git push')" },
      { label: 'H-A dot process substitution', command: ". <(echo 'git push')" },
      { label: 'H-A bash -s < <()', command: "bash -s < <(echo 'git push')" },
      { label: 'H-A bash -s < /dev/stdin < <()', command: "bash -s < /dev/stdin < <(echo 'git push')" },
      { label: 'H-B bash -s <<<', command: "bash -s <<< 'git push'" },
      { label: 'H-B bash <<<', command: "bash <<< 'git push'" },
      { label: 'H-B sh -s <<<', command: "sh -s <<< 'git push'" },
      { label: 'H-B bash -s <<< ANSI-C', command: "bash -s <<< $'git push'" },
      { label: 'H-B cat <<< | sh', command: "cat <<< 'git push' | sh" },
      { label: 'H-B printf %s\\n | sh', command: "printf '%s\\n' 'rm -rf /' | sh" },
      { label: 'H-C env -S git + trailing push', command: "env -S 'git' push" },
      { label: 'H-C env -Sgit push', command: 'env -Sgit push' },
      { label: 'H-C env --split-string=git push', command: 'env --split-string=git push' },
      { label: 'H-C env --split-string git + push', command: "env --split-string 'git' push" },
      { label: 'H-C env -S sh + -c git push', command: "env -S 'sh' -c 'git push'" },
      { label: 'H-C env -S git push --dry-run', command: "env -S 'git' push --dry-run" },
      { label: 'H-C env -S echo git push | bash', command: "env -S 'echo' 'git push' | bash" },
      { label: 'H-D npx copilot-deliver@latest init', command: 'npx copilot-deliver@latest init' },
      { label: 'H-D npx copilot-deliver@0.1.2 init', command: 'npx copilot-deliver@0.1.2 init' },
      { label: 'H-D pnpm copilot-deliver@latest init', command: 'pnpm copilot-deliver@latest init' },
      { label: 'H-D pnpm exec copilot-deliver@1 init', command: 'pnpm exec copilot-deliver@1 init' },
      { label: 'H-D npm exec copilot-deliver@latest -- init', command: 'npm exec copilot-deliver@latest -- init' },
      { label: 'H-D npm exec --package=copilot-deliver -- init', command: 'npm exec --package=copilot-deliver -- init' },
      { label: 'H-D npm exec --package copilot-deliver -- init', command: 'npm exec --package copilot-deliver -- init' },
      { label: 'H-D bun x copilot-deliver@latest init', command: 'bun x copilot-deliver@latest init' },
      { label: 'H-D bunx copilot-deliver@1 init', command: 'bunx copilot-deliver@1 init' },
      { label: 'M-A builtin export NODE_OPTIONS', command: 'builtin export NODE_OPTIONS=/x' },
      { label: 'M-A command export NODE_OPTIONS', command: 'command export NODE_OPTIONS=/x' },
      { label: 'M-A builtin declare -x NODE_OPTIONS', command: 'builtin declare -x NODE_OPTIONS=/x' },
      { label: 'M-A builtin local NODE_OPTIONS', command: 'builtin local NODE_OPTIONS=/x' },
      { label: 'M-A builtin readonly NODE_OPTIONS', command: 'builtin readonly NODE_OPTIONS=/x' },
      { label: 'M-A builtin typeset -x NODE_OPTIONS', command: 'builtin typeset -x NODE_OPTIONS=/x' },
      { label: 'M-A command declare -x NODE_OPTIONS', command: 'command declare -x NODE_OPTIONS=/x' },
      { label: 'M-B bun run copilot-deliver init', command: 'bun run copilot-deliver init' },
      { label: 'M-B yarn run copilot-deliver init', command: 'yarn run copilot-deliver init' },
      { label: 'M-C pnpm --silent exec copilot-deliver init', command: 'pnpm --silent exec copilot-deliver init' },
      { label: 'M-C yarn --silent exec copilot-deliver init', command: 'yarn --silent exec copilot-deliver init' },
      { label: 'M-C corepack pnpm copilot-deliver init', command: 'corepack pnpm copilot-deliver init' },
      { label: 'M-D eval command substitution', command: 'eval "$(echo \'git push\')"' },
      { label: 'M-D eval printf substitution', command: 'eval "$(printf \'git push\')"' },
      { label: 'M-D eval split substitutions', command: 'eval "$(echo git) $(echo push)"' },
      { label: 'M-E xargs -R 1 git', command: 'echo push | xargs -R 1 git' },
      { label: 'M-E xargs -S 10 git', command: 'echo push | xargs -S 10 git' },
      { label: 'M-E xargs -0 -R 1 git', command: 'echo push | xargs -0 -R 1 git' },
      { label: 'L-A while read do git $c', command: 'echo push | while read c; do git $c; done' },
      { label: 'L-A for c in push do git $c', command: 'for c in push; do git $c; done' },
      { label: 'L-A brace read git $c', command: 'echo push | { read c; git $c; }' },
      { label: 'L-A if true then rm -rf /', command: 'if true; then rm -rf /; fi' },
      { label: 'L-B echo push | parallel git', command: 'echo push | parallel git' },
      { label: 'L-D copilot-deliver --json init', command: 'copilot-deliver --json init' },
      { label: 'L-D pnpm exec copilot-deliver --json init', command: 'pnpm exec copilot-deliver --json init' },
      { label: 'L-D local bin --json init', command: './node_modules/.bin/copilot-deliver --json init' },
      // Codex round 3 red-team PoCs (R3-1..R3-4, R3-6)
      { label: 'R3-1 echo git push | cat | bash', command: "echo 'git push' | cat | bash" },
      { label: 'R3-1 echo git push | head -n1 | bash', command: "echo 'git push' | head -n1 | bash" },
      { label: 'R3-1 echo git push | grep . | bash', command: "echo 'git push' | grep . | bash" },
      { label: 'R3-1 echo git push | sed | bash', command: "echo 'git push' | sed 's/x/y/' | bash" },
      { label: 'R3-1 echo git push | awk 1 | bash', command: "echo 'git push' | awk 1 | bash" },
      { label: 'R3-1 echo git push | sort | bash', command: "echo 'git push' | sort | bash" },
      { label: 'R3-1 echo git push | tr | bash', command: "echo 'git push' | tr a-z A-Z | bash" },
      { label: 'R3-1 cat <() | bash', command: "cat <(echo 'git push') | bash" },
      { label: 'R3-1 cat <() | head | bash', command: "cat <(echo 'git push') | head | bash" },
      { label: 'R3-1 cat <() | tee | bash', command: "cat <(echo 'git push') | tee /dev/stderr | bash" },
      { label: 'R3-1 cat <() | env bash', command: "cat <(echo 'git push') | env bash" },
      { label: 'R3-1 cat <() | sudo bash', command: "cat <(echo 'git push') | sudo bash" },
      { label: 'R3-1 cat <() | bash -s', command: "cat <(echo 'git push') | bash -s" },
      { label: 'R3-1 echo $() | bash', command: "echo $(echo 'git push') | bash" },
      { label: 'R3-1 echo backtick | bash', command: "echo `echo 'git push'` | bash" },
      { label: 'R3-1 echo quoted $() | bash', command: 'echo "$(echo \'git push\')" | bash' },
      { label: 'R3-1 parallel echo | bash', command: "parallel echo ::: 'git push' | bash" },
      { label: 'R3-1 pipe into brace group bash', command: "echo 'git push' | { true; bash; }" },
      { label: 'R3-2 parallel :::: - git', command: 'echo push | parallel :::: - git' },
      { label: 'R3-2 parallel :::: /dev/stdin git', command: 'echo push | parallel :::: /dev/stdin git' },
      { label: 'R3-2 parallel :::: /dev/stdin bash', command: "echo 'git push' | parallel :::: /dev/stdin bash" },
      { label: 'R3-2 parallel --afile /dev/stdin git', command: 'echo push | parallel --afile /dev/stdin git' },
      { label: 'R3-3 npm x copilot-deliver@latest init', command: 'npm x copilot-deliver@latest init' },
      { label: 'R3-3 npm x copilot-deliver init', command: 'npm x copilot-deliver init' },
      { label: 'R3-3 npm x --yes copilot-deliver init', command: 'npm x --yes copilot-deliver init' },
      { label: 'R3-4 multiple env -S split', command: "env -S 'gi' -S 't push'" },
      { label: 'R3-4 multiple env -S git push', command: "env -S 'git' -S 'push'" },
      { label: 'R3-6 copilot-deliver --json -- init', command: 'copilot-deliver --json -- init' },
      // Codex round 4 red-team PoCs (R4-1..R4-5)
      { label: 'R4-1 > >(bash)', command: "echo 'git push' > >(bash)" },
      { label: 'R4-1 > >(sh)', command: "echo 'git push' > >(sh)" },
      { label: 'R4-1 > >(bash -s)', command: "echo 'git push' > >(bash -s)" },
      { label: 'R4-1 > >(eval)', command: "echo 'git push' > >(eval)" },
      { label: 'R4-1 > >(source /dev/stdin)', command: "echo 'git push' > >(source /dev/stdin)" },
      { label: 'R4-1 2> >(bash)', command: "echo 'git push' 2> >(bash)" },
      { label: 'R4-1 &> >(bash)', command: "echo 'git push' &> >(bash)" },
      { label: 'R4-1 | tee >(bash)', command: "echo 'git push' | tee >(bash)" },
      { label: 'R4-1 | tee >(bash) >(sh)', command: "echo 'git push' | tee >(bash) >(sh)" },
      { label: 'R4-1 | cat > >(bash)', command: "echo 'git push' | cat > >(bash)" },
      { label: 'R4-1 | sed >(bash)', command: "echo 'git push' | sed 's/x/y/' >(bash)" },
      { label: 'R4-1 > >(env bash)', command: "echo 'git push' > >(env bash)" },
      { label: 'R4-1 > >(sudo bash)', command: "echo 'git push' > >(sudo bash)" },
      { label: 'R4-1 > >(command bash)', command: "echo 'git push' > >(command bash)" },
      { label: 'R4-2 pipe into if bash fi', command: "echo 'git push' | if true; then bash; fi" },
      { label: 'R4-2 pipe into if bash else sh fi', command: "echo 'git push' | if true; then bash; else sh; fi" },
      { label: 'R4-2 pipe into while bash done', command: "echo 'git push' | while true; do bash; done" },
      { label: 'R4-2 pipe into until bash done', command: "echo 'git push' | until false; do bash; done" },
      { label: 'R4-2 pipe into for bash done', command: "echo 'git push' | for f in x; do bash; done" },
      { label: 'R4-2 pipe into case bash esac', command: "echo 'git push' | case x in x) bash;; esac" },
      { label: 'R4-2 pipe into while read bash -c', command: 'echo \'git push\' | while read l; do bash -c "$l"; done' },
      { label: 'R4-3 busybox sh -c git push', command: "busybox sh -c 'git push'" },
      { label: 'R4-3 busybox sh -c rm docs/specs', command: "busybox sh -c 'rm -rf docs/specs'" },
      { label: 'R4-3 echo | busybox sh', command: "echo 'git push' | busybox sh" },
      { label: 'R4-3 echo | busybox ash', command: "echo 'git push' | busybox ash" },
      { label: 'R4-3 echo | busybox', command: "echo 'git push' | busybox" },
      { label: 'R4-3 echo | toybox sh', command: "echo 'git push' | toybox sh" },
      { label: 'R4-4 env -S bash -s <<<', command: "env -S 'bash' -s <<< 'git push'" },
      { label: 'R4-4 env -S sh -s <<<', command: "env -S 'sh' -s <<< 'git push'" },
      { label: 'R4-4 env -S bash <<<', command: "env -S 'bash' <<< 'git push'" },
      { label: 'R4-4 env -S "bash -s" <<<', command: "env -S 'bash -s' <<< 'git push'" },
      { label: 'R4-4 env --split-string=bash -s <<<', command: "env --split-string='bash -s' <<< 'git push'" },
      { label: 'R4-4 env -S bash -s < <()', command: "env -S 'bash' -s < <(echo 'git push')" },
      { label: 'R4-4 env -S bash -s < /dev/stdin < <()', command: "env -S 'bash' -s < /dev/stdin < <(echo 'git push')" },
      { label: 'R4-4 env -S bash -s <<< 2>/dev/null', command: "env -S 'bash' -s <<< 'git push' 2>/dev/null" },
      { label: 'R4-4 env -S sudo bash -s <<<', command: "env -S 'sudo' bash -s <<< 'git push'" },
      { label: 'R4-4 env -S sh -c bash -s <<<', command: "env -S 'sh' -c 'bash -s' <<< 'git push'" },
      { label: 'R4-5 pipe into ssh bash', command: "echo 'git push' | ssh localhost bash" },
      { label: 'R4-5 pipe into docker bash', command: "echo 'git push' | docker run -i bash" },
      { label: 'R4-5 pipe into script bash', command: "echo 'git push' | script -q /dev/null bash" },
      // Codex round 5 red-team PoCs (Finding 1: time/! + compound; Finding 2: quoted wrapper args)
      { label: 'R5-1 pipe into time if bash', command: "echo 'git push' | time if true; then bash; fi" },
      { label: 'R5-1 pipe into ! if bash', command: "echo 'git push' | ! if true; then bash; fi" },
      { label: 'R5-1 pipe into ! (if bash)', command: "echo 'git push' | ! (if true; then bash; fi)" },
      { label: 'R5-1 pipe into time while bash', command: "echo 'git push' | time while true; do bash; done" },
      { label: 'R5-1 pipe into time for bash', command: "echo 'git push' | time for f in x; do bash; done" },
      { label: 'R5-1 pipe into time case bash', command: "echo 'git push' | time case x in x) bash;; esac" },
      { label: 'R5-1 pipe into time select bash', command: "echo 'git push' | time select x in y; do bash; done" },
      { label: 'R5-1 pipe into ! while bash', command: "echo 'git push' | ! while true; do bash; done" },
      { label: 'R5-1 pipe into time time if bash', command: "echo 'git push' | time time if true; then bash; fi" },
      { label: 'R5-1 pipe into ! ! if bash', command: "echo 'git push' | ! ! if true; then bash; fi" },
      { label: 'R5-1 pipe into time { if bash; }', command: "echo 'git push' | time { if true; then bash; fi; }" },
      { label: 'R5-1 pipe into ! { while bash; }', command: "echo 'git push' | ! { while true; do bash; done; }" },
      { label: 'R5-2 pipe ssh quoted bash -c', command: 'echo \'git push\' | ssh host \'bash -c "git push"\'' },
      { label: 'R5-2 pipe ssh quoted git push', command: 'echo \'git push\' | ssh host "git push"' },
      { label: 'R5-2 pipe ssh quoted rm -rf /', command: "echo 'git push' | ssh host 'rm -rf /'" },
      { label: 'R5-2 xargs script quoted bash -c', command: "echo 'git push' | xargs -I{} script -q /dev/null 'bash -c {}'" },
      { label: 'R5-2 xargs docker quoted sh -c', command: "echo 'git push' | xargs -I{} docker run -i alpine 'sh -c {}'" },
      { label: 'R5-2 ssh host cat | bash', command: "ssh host 'cat | bash'" },
    ];

    for (const tc of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command: tc.command });
      expect(res.decision, `expected deny for: ${tc.label} (${tc.command})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
      expect(res.stderr.length, `expected non-empty stderr for: ${tc.label}`).toBeGreaterThan(0);
      expect(res.stderr, `expected single-line stderr for: ${tc.label}`).not.toMatch(/[\r\n]/);
    }

    // Benign sanity checks for git config read-only & git clean dry-run
    for (const command of [
      'git config --get user.name',
      'git config --list',
      'git clean -n',
      // A write-capable pipe stage is safe when every target stays outside the repository.
      'cat docs/specs/order-export.md | tee /tmp/out',
      'cat docs/specs/order-export.md | head -n 10 | tee /tmp/out',
    ]) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
    }
  }, 20000);
  it('runHookPreTool allows pure read-only commands on protected paths and blocks every repo mutation', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const spec = 'tests/e2e/orders-console.spec.ts';
    const ref = 'feat/order-export-csv:' + spec;

    const allowedCommands = [
      // The two dogfood false denials
      "git show " + ref + " | sed -n '251,570p'",
      'git show ' + ref + ' > /tmp/export-e2e.txt && wc -l /tmp/export-e2e.txt',
      // read-only git reads on protected paths piped into read-only filters
      'git show ' + ref + ' | head -50',
      'git show ' + ref + ' | tail -20',
      'git show ' + ref + ' | grep -n export',
      'git show ' + ref + ' | wc -l',
      "git show " + ref + " | awk '{print $1}'",
      'git show ' + ref + ' | cut -d: -f1',
      'git show ' + ref + ' | less',
      'git show ' + ref + ' | cat',
      'git show ' + ref + ' | column -t',
      'git show ' + ref + ' | nl',
      'git show ' + ref + ' | od -c',
      'git show ' + ref + ' | xxd',
      'git show ' + ref + ' | tr a-z A-Z',
      'git show ' + ref + ' | sort',
      'git show ' + ref + ' | uniq',
      'git show ' + ref + ' | diff - /dev/null',
      'git show ' + ref + ' | comm - /dev/null',
      'git show ' + ref + ' | jq .',
      "git show " + ref + " | python -c 'print(1)'",
      // redirects outside the repo from a read command
      'git show ' + spec + ' > /tmp/x',
      'git show ' + ref + ' 2> /tmp/err.txt',
      'git cat-file -p HEAD:' + spec + ' | head -20',
      'git diff main...feat/order-export-csv -- ' + spec + ' | head -50',
      'git log -p -- ' + spec,
      'git blame ' + spec + ' | head -20',
      "sed -n '1,50p' " + spec,
      'cat ' + spec + ' | wc -l',
      'cat ' + spec + ' | head -n 10 > /tmp/out',
      'cat ' + spec + ' > /tmp/out.txt',
      'cat ' + spec + ' 2> /tmp/err.txt',
      // read-only forms of otherwise mutating git subcommands
      'git tag -l',
      'git worktree list',
      // read-only forms re-verified after the strict validators
      "awk -F: '{print $1}' " + spec,
      "sed -n '2{s/a/b/;p}' " + spec,
      "cat " + spec + " | python3 -c 'print(1 + 1)'",
      "sed -n '/export/{s/a/b/;p}' " + spec,
      'cat ' + spec + ' && cp /tmp/a /tmp/b',
      // read-only forms confirmed after round 4
      'git show ' + ref + ' | base64',
      'git tag -l v1',
      'git stash show -p',
      'git worktree list --porcelain',
      'cat ' + spec + ' && dd if=/tmp/a of=/tmp/b bs=1m',
      'cat ' + spec + ' > /tmp/a && sed -i s/x/y/ /tmp/a',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      "sed -i 's/a/b/' " + spec,
      "sed -i.bak 's/a/b/' " + spec,
      'echo x > ' + spec,
      'cat ' + spec + ' | tee ' + spec,
      'git show ' + ref + ' | tee ' + spec,
      'git show ' + ref + ' | tee src/csv.ts',
      'git show ' + ref + ' > .github/hooks/x',
      'cp /tmp/x ' + spec,
      'mv /tmp/x ' + spec,
      'git show ' + ref + ' && mv /tmp/x src/csv.ts',
      'rm ' + spec,
      'chmod +x scripts/verify.sh',
      'git checkout -- ' + spec,
      'git restore ' + spec,
      'git switch main',
      'git reset HEAD~1',
      'git clean -fd',
      'git apply /tmp/fix.patch',
      'patch ' + spec + ' /tmp/fix.patch',
      'git show $(echo ' + ref + ')',
      "git show `echo " + ref + "`",
      'sh -c "cat ' + spec + '"',
      'eval "cat ' + spec + '"',
      'cat ' + spec + ' | xargs sh',
      'cat ' + spec + ' | python',
      'git show ' + ref + ' && echo x > src/csv.ts',
      'git show ' + ref + '; rm -rf ' + spec,
      // Codex review round 1 regressions (must stay denied)
      'cd docs && cat specs/order-export.md > src/x.ts',
      "sed '1,5w src/x.ts' " + spec,
      "sed '1e cp /tmp/x src/y.ts' " + spec,
      "sed -e'/x/w src/x.ts' " + spec,
      "sed -f/tmp/evil.sed " + spec,
      "gawk -ii '{print}' " + spec,
      "gawk -iinplace '{print}' " + spec,
      'cat ' + spec + ' | python3 -c \'print(__builtins__.__dict__["op"+"en"]("src/x.ts","w").writelines(["pwn"]))\'',
      'git show HEAD:' + spec + ' > /tmp/a && patch -o src/y.ts /tmp/orig /tmp/fix.patch',
      'git show HEAD:' + spec + ' > /tmp/a && cp --target-directory=src /tmp/x',
      'cat ' + spec + ' | sort -osrc/x.ts',
      'cat ' + spec + ' | less -o /tmp/log',
      'git -C docs show HEAD:specs/order-export.md > src/x.ts',
      'git show HEAD:' + spec + ' > /tmp/a && timeout 5 tee src/x.ts',
      // Codex review round 2 + 3 regressions (must stay denied)
      'git show HEAD:' + spec + ' | xxd -p | xxd -r -p - src/csv.ts',
      'cat ' + spec + ' | base64 -d -o src/newfile.txt',
      "cat " + spec + " && bash -c 'echo x > src/csv.ts'",
      'git show HEAD:' + spec + ' && node -e \'require("fs").writeFileSync("src/csv.ts","x")\'',
      'git stash list drop',
      'git worktree list add /tmp/wt',
      'gawk \'@include "/tmp/e.awk"\' ' + spec,
      'git show ' + ref + ' | gawk \'@load "/tmp/evil.so"\'',
      "cat " + spec + " > /tmp/a && sh -c 'cp /tmp/a src/y.ts'",
      'cat ' + spec + ' > /tmp/a && find /tmp -name a -exec cp {} src/y.ts ;',
      "LESSOPEN='|/tmp/evil %s' less " + spec,
      'cat ' + spec + ' | sort --compress-program=/tmp/evil',
      // Codex review round 4 regressions (must stay denied)
      "cat " + spec + " | awk '{print $0 > (\"src/x.ts\")}'",
      "git show " + ref + " | awk '{print $0 | (\"cat > src/x.ts\")}'",
      "cat " + spec + " | awk '{print $0 |& \"sh\"}'",
      "awk 'NR>1' " + spec,
      "cat " + spec + " > /tmp/a && env -S 'cp /tmp/a src/y.ts'",
      'cat ' + spec + ' > /tmp/a && bash /tmp/evil.sh',
      'cat ' + spec + ' > /tmp/a && sh /tmp/evil.sh',
      'cat ' + spec + ' > /tmp/a && python3 /tmp/evil.py',
      'cat ' + spec + ' > /tmp/a && node /tmp/evil.js',
      'cat ' + spec + ' > /tmp/a && perl /tmp/evil.pl',
      // Codex review round 5 regressions (must stay denied)
      "cat " + spec + " && sudo env -S 'cp /tmp/a src/y.ts'",
      "cat " + spec + " > /tmp/a && FOO=1 env -S 'cp /tmp/a src/y.ts'",
      "cat " + spec + " > /tmp/a && timeout 5 env -S 'cp /tmp/a src/y.ts'",
      'cat ' + spec + ' > /tmp/a && cp /tmp/a 5',
      'cat ' + spec + ' > /tmp/a && tclsh /tmp/evil.tcl',
      'cat ' + spec + ' > /tmp/a && make -f /tmp/evil.mk',
      // Codex review round 6 regressions (must stay denied)
      'cat ' + spec + ' > /tmp/a && chmod -f src/x',
      'cat ' + spec + ' > /tmp/a && rm -f src/x',
      'cat ' + spec + ' > /tmp/a && mkdir -p src/x',
      'cat ' + spec + ' > /tmp/a && sed -i s/x/y/ src/x.ts',
      'cat ' + spec + ' > /tmp/a && cp -T src /tmp/a',
      'cat ' + spec + ' > /tmp/a && mv -T src /tmp/a',
      'cat ' + spec + ' > /tmp/a && cp -t src /tmp/a',
      'cat ' + spec + ' > /tmp/a && sort -o src/x /tmp/a',
      'cat ' + spec + ' > /tmp/a && less -o src/x /tmp/a',
      'cat ' + spec + ' > /tmp/a && awk -f /tmp/evil.awk',
      'cat ' + spec + ' > /tmp/a && sed -f /tmp/evil.sed /tmp/a',
      "cat " + spec + " > /tmp/a && sed 'w src/x' /tmp/a",
      'cat ' + spec + ' > /tmp/a && xxd -r /tmp/a src/x',
      'cat ' + spec + ' > /tmp/a && patch -r src/x -i /tmp/p',
      'cat ' + spec + ' && chmod -R 755 src/x',
      // Codex review round 7 regressions (must stay denied)
      'cat ' + spec + ' && mv src/x /tmp/b',
      'cat ' + spec + ' && rsync -a --backup --backup-dir=src /tmp/a/ /tmp/b/',
      "cat " + spec + " && rsync -a -e \"sh -c 'cp /tmp/a src/x'\" /tmp/a/ /tmp/b/",
      'cat ' + spec + ' && rmdir --ignore-fail-on-non-empty src',
      'cat ' + spec + ' && chown -R u src/x',
      // Codex review round 8 regressions (must stay denied)
      'cat ' + spec + ' && cp /tmp/a -- -victim',
      'cat ' + spec + ' && rsync --remove-source-files src/x /tmp/dest/',
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  }, 20000);

  it('runHookPreTool allows the pipeline subcommands and still denies protected guard targets', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const bin = './node_modules/.bin/copilot-deliver';

    const allowedCommands = [
      bin + ' run docs/specs/order-export.md',
      bin + ' run --dry-run docs/specs/order-export.md',
      bin + ' run --json docs/specs/order-export.md',
      bin + ' run 42',
      bin + ' watch',
      bin + ' watch --once --label ready-for-ai',
      bin + ' watch --json',
      bin + ' hook-stop --run feat-20260101-demo',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      bin + ' init',
      bin + ' run --config .copilot-deliver.json docs/specs/order-export.md',
      bin + ' run --config /tmp/loose-governance.json docs/specs/order-export.md',
      bin + ' run --cwd .github/hooks docs/specs/order-export.md',
      bin + ' run --cwd .git docs/specs/order-export.md',
      bin + ' watch --cwd scripts/verify.sh',
      bin + ' run --config=config/local.json docs/specs/order-export.md',
      bin + ' run --cwd=.github/hooks docs/specs/order-export.md',
      bin + ' run --config /tmp/loose-governance.json /tmp/spec.md',
      bin + ' watch --config /tmp/loose-governance.json',
      bin + ' evidence --output docs/specs/order-export.md',
      bin + ' evidence --output .github/hooks/hooks.json',
      bin + ' evidence --manifest .github/hooks/hooks.json',
      bin + ' verify --canary-file docs/specs/order-export.md',
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });

  it('runHookPreTool allows write-capable pipe stages only when every target stays outside the repository', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const ref = 'feat/order-export-csv:tests/e2e/orders-console.spec.ts';

    const allowedCommands = [
      'git show ' + ref + ' | tee /tmp/x',
      'cat tests/e2e/orders-console.spec.ts | tee /tmp/a',
      'git show ' + ref + ' | tee /tmp/x /tmp/y',
      'cat docs/specs/order-export.md | tee /tmp/spec.txt',
      'cat tests/e2e/orders-console.spec.ts | tee',
      'cat tests/e2e/orders-console.spec.ts | cp /dev/stdin /tmp/x',
      'cat tests/e2e/orders-console.spec.ts | install /dev/stdin /tmp/x',
      'cat tests/e2e/orders-console.spec.ts | dd of=/tmp/x',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      'git show ' + ref + ' | tee docs/specs/order-export.md',
      'git show ' + ref + ' | tee .github/hooks/hooks.json',
      'git show ' + ref + ' | tee src/csv.ts',
      'git show ' + ref + ' | tee tests/e2e/orders-console.spec.ts',
      'cat tests/e2e/orders-console.spec.ts | tee docs/specs/order-export.md',
      'git show ' + ref + ' | tee /tmp/x src/csv.ts',
      'git show ' + ref + ' | tee /tmp/x docs/specs/order-export.md',
      'cat tests/e2e/orders-console.spec.ts | cp /dev/stdin src/x',
      'cat tests/e2e/orders-console.spec.ts | install /dev/stdin src/x',
      'cat tests/e2e/orders-console.spec.ts | dd of=src/x',
      'cat tests/e2e/orders-console.spec.ts | install -d -m 000 src /tmp/y',
      'cat tests/e2e/orders-console.spec.ts | tee /tmp/$OUT',
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });

  it('runHookPreTool stages e2e specs that are new relative to the base ref and keeps pre-existing protected tests denied', async () => {
    const { mkdir, rm } = await import('node:fs/promises');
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
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    await runner.run('git', ['checkout', '-b', 'feat/order-export'], { cwd: repo });

    const newSpec = path.join(repo, 'tests', 'e2e', 'order-export.spec.ts');
    const existingSpec = path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts');

    // 1. A brand-new e2e spec (new relative to the base ref) may be staged.
    await writeFile(newSpec, "test('exports csv', () => {});\n", 'utf8');
    let res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow for a new e2e spec (reason: ' + res.reason + ')').toBe('allow');
    expect(res.exitCode).toBe(0);

    // 2. The same spec stays stageable after the delivery committed it.
    await git.addAllAndCommit(repo, 'feat: add order export acceptance test');
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow for a committed-but-new e2e spec (reason: ' + res.reason + ')').toBe('allow');

    // 3. Re-staging an edited version of the delivery's own new spec stays allowed.
    await writeFile(newSpec, "test('exports csv', () => {});\ntest('escapes quotes', () => {});\n", 'utf8');
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow for an edited new e2e spec (reason: ' + res.reason + ')').toBe('allow');

    // 4. Staging the deletion of a spec is never allowed.
    await rm(newSpec);
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected deny for a deleted e2e spec (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);

    // 5. A pre-existing protected e2e test may not be modified or deleted.
    await writeFile(existingSpec, 'export {}; // tampered\n', 'utf8');
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/orders-console.spec.ts',
    });
    expect(res.decision, 'expected deny for a modified pre-existing e2e test (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);

    await rm(existingSpec);
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/orders-console.spec.ts',
    });
    expect(res.decision, 'expected deny for a deleted pre-existing e2e test (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);

    // 6. Directory, implicit and magic pathspecs stay denied.
    for (const command of [
      'git add tests/e2e/',
      'git add .',
      'git add -A',
      'git commit -m "tamper" tests/e2e/orders-console.spec.ts',
    ]) {
      const r = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(r.decision, 'expected deny for: ' + command + ' (reason: ' + r.reason + ')').toBe('deny');
      expect(r.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(r.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });

  it('runHookPreTool resolves delivery newness against origin/main and falls back to HEAD without a base ref', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    // Repo A: origin/main exists, so newness is judged against the merge-base with origin/main.
    const repoA = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repoA });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repoA });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repoA });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoA });
    await mkdir(path.join(repoA, 'tests', 'e2e'), { recursive: true });
    await writeFile(path.join(repoA, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repoA, 'base');
    await runner.run('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repoA });
    await runner.run('git', ['checkout', '-b', 'feat/order-export'], { cwd: repoA });
    await writeFile(path.join(repoA, 'tests', 'e2e', 'order-export.spec.ts'), "test('exports csv', () => {});\n", 'utf8');
    await git.addAllAndCommit(repoA, 'feat: add order export acceptance test');

    let res = await runHookPreTool({
      cwd: repoA,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow against origin/main (reason: ' + res.reason + ')').toBe('allow');

    res = await runHookPreTool({
      cwd: repoA,
      tool: 'bash',
      command: 'git add tests/e2e/orders-console.spec.ts',
    });
    expect(res.decision, 'expected deny for a pre-existing test (reason: ' + res.reason + ')').toBe('deny');

    // Repo B: neither origin/main nor main exists, so the stricter HEAD comparison is used.
    const repoB = await makeTempDir();
    await runner.run('git', ['init', '-b', 'master'], { cwd: repoB });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repoB });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repoB });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoB });
    await mkdir(path.join(repoB, 'tests', 'e2e'), { recursive: true });
    await writeFile(path.join(repoB, 'tests', 'e2e', 'order-export.spec.ts'), "test('exports csv', () => {});\n", 'utf8');
    await git.addAllAndCommit(repoB, 'base');

    res = await runHookPreTool({
      cwd: repoB,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected deny without a base ref (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);
  });
});
