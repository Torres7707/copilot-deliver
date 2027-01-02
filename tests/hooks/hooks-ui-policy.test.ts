import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import { runHookPreTool, runHookStop } from '../../src/hooks/index.js';
import {
  UI_POLICY_ACTIONS,
  evaluateUiPolicyRoute,
  isUiPolicyEmptyPayload,
  parseHookEventName,
} from '../../src/hooks/pre-tool/ui-policy.js';

const tempDirs: string[] = [];
const runner = new NodeCommandRunner();
const git = new ExecGitClient(runner);

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function run(cwd: string, args: string[]): Promise<string> {
  const result = await runner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

async function makeRepo(): Promise<string> {
  const raw = await realpath(
    await import('node:fs/promises').then((m) => m.mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t11-'))),
  );
  tempDirs.push(raw);
  await run(raw, ['init', '-q', '-b', 'main']);
  await run(raw, ['config', 'user.name', 'Test']);
  await run(raw, ['config', 'user.email', 'test@example.com']);
  await run(raw, ['config', 'commit.gpgsign', 'false']);
  await writeFile(path.join(raw, '.gitignore'), '.copilot-deliver/\n', 'utf8');
  await mkdir(path.join(raw, 'docs/specs'), { recursive: true });
  await mkdir(path.join(raw, 'tests/e2e'), { recursive: true });
  await mkdir(path.join(raw, '.github/hooks'), { recursive: true });
  await mkdir(path.join(raw, 'scripts'), { recursive: true });
  await mkdir(path.join(raw, '.copilot-deliver/ui-input'), { recursive: true });
  await writeFile(path.join(raw, 'docs/specs/order-export.md'), '# Order Export\n', 'utf8');
  await writeFile(path.join(raw, 'tests/e2e/orders-console.spec.ts'), 'export {};\n', 'utf8');
  await writeFile(path.join(raw, '.github/hooks/hooks.json'), '{}\n', 'utf8');
  await writeFile(path.join(raw, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
  await writeFile(path.join(raw, 'scripts/verify.sh'), '#!/bin/sh\n', 'utf8');
  await git.addAllAndCommit(raw, 'base');
  await run(raw, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await run(raw, ['checkout', '-q', '-b', 'feat/order-export']);
  return raw;
}

const VALID_PREPARED = '.copilot-deliver/ui-input/ui-input-abc123.md';

async function writePrepared(repo: string, rel = VALID_PREPARED): Promise<void> {
  await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
  await writeFile(path.join(repo, rel), '# Draft\n', 'utf8');
}

describe('T11 ui policy route', () => {
  it('defines the four ui subcommands as the only route actions and no public approve action', () => {
    expect(UI_POLICY_ACTIONS).toEqual(['draft', 'next', 'step', 'report']);
    expect(UI_POLICY_ACTIONS).not.toContain('approve');
    expect(UI_POLICY_ACTIONS).not.toContain('mark-verified');
    expect(UI_POLICY_ACTIONS).not.toContain('init');
  });

  it('allows exactly the T02 grill-spec ui draft workflow: prepare-input, adopt, and one safe stdin redirect', async () => {
    const repo = await makeRepo();
    await writePrepared(repo);
    const allowed = [
      'copilot-deliver ui draft --prepare-input --json',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action adopt --json',
      'copilot-deliver ui draft --target docs/specs/new-spec.md --action create --input - --json < .copilot-deliver/ui-input/ui-input-abc123.md',
      'pnpm exec copilot-deliver ui draft --prepare-input --json',
      './node_modules/.bin/copilot-deliver ui draft --prepare-input --json',
      'npx --no-install copilot-deliver ui next --json',
      'copilot-deliver ui next --json',
      'copilot-deliver ui next --spec docs/specs/order-export.md --json',
      'copilot-deliver ui report --run run-1 --json',
      'copilot-deliver ui step --run run-1 --rev 1 --action stage0_verdict --op op-1 --input - --json < .copilot-deliver/ui-input/ui-input-abc123.md',
      'copilot-deliver ui step --run run-1 --rev 1 --action stage0_verdict --op op-1 --input - --json',
    ];
    for (const command of allowed) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (${res.reason})`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${command}`).toBe(0);
      expect(res.stderr, `expected empty stderr for: ${command}`).toBe('');
    }
  });

  it('rejects self-approval, forbidden fields, dangerous wrappers, chains, and non-exact stdin redirects', async () => {
    const repo = await makeRepo();
    await writePrepared(repo);
    const denied = [
      'copilot-deliver ui draft --target docs/specs/order-export.md --action approve --json',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action mark-verified --json',
      'copilot-deliver ui draft --target docs/specs/order-export.md --approved --json',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action create --input /tmp/body.md --json',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action create --input - --json < /tmp/not-safe.md',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action create --input - --json < docs/specs/order-export.md',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action create --input - --json',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action create --input - --json < .copilot-deliver/ui-input/../ui-input/ui-input-abc123.md',
      'copilot-deliver ui draft --target docs/specs/new-spec.md --action create --input - --json < .copilot-deliver/ui-input/ui-input-abc123.md > /tmp/out.json',
      'copilot-deliver ui draft --target docs/specs/order-export.md --action adopt --json < .copilot-deliver/ui-input/ui-input-abc123.md',
      'copilot-deliver ui draft --cwd docs --target docs/specs/order-export.md --action adopt --json',
      'copilot-deliver ui draft --prepare-input --json; rm -rf docs/specs',
      'bash -c "copilot-deliver ui next --json"',
      'sh -c "copilot-deliver ui report --json"',
      'echo "copilot-deliver ui draft --prepare-input --json" | sh',
      'pnpm exec copilot-deliver ui draft --prepare-input --json && git push origin main',
      'copilot-deliver ui draft --prepare-input --json > docs/specs/order-export.md',
      'cp .copilot-deliver/ui-input/ui-input-abc123.md docs/specs/order-export.md',
    ];
    for (const command of denied) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny for: ${command} (${res.reason})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${command}`).toBe(2);
      expect(res.stderr.length, `expected non-empty stderr for: ${command}`).toBeGreaterThan(0);
      expect(res.stderr, `expected single-line stderr for: ${command}`).not.toMatch(/[\r\n]/);
    }
  });

  it('keeps the route narrow: out-of-protocol flags, remote package specs, and unsafe stdin sources are refused', async () => {
    const repo = await makeRepo();
    await writePrepared(repo);
    // The frozen ui protocol has no --cwd: the route must not widen the command surface.
    const denied = [
      'copilot-deliver ui draft --cwd docs --target docs/specs/order-export.md --action adopt --json',
      'copilot-deliver ui next --cwd .. --json',
      // A remote/versioned package spec is not the local auditable binary.
      'npx --yes copilot-deliver@latest ui next --json',
      'pnpm dlx copilot-deliver ui report --json',
      // The prepared stdin source must exist and be a regular file.
      'copilot-deliver ui draft --target docs/specs/new-spec.md --action create --input - --json < .copilot-deliver/ui-input/ui-input-missing.md',
    ];
    for (const command of denied) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny for: ${command} (${res.reason})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${command}`).toBe(2);
    }

    // A symlink at the prepared path is not a safe stdin source.
    await symlink(path.join(repo, 'docs/specs/order-export.md'), path.join(repo, '.copilot-deliver/ui-input/ui-input-linked.md'));
    const symlinked = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command:
        'copilot-deliver ui draft --target docs/specs/new-spec.md --action create --input - --json < .copilot-deliver/ui-input/ui-input-linked.md',
    });
    expect(symlinked.decision).toBe('deny');
    expect(symlinked.exitCode).toBe(2);
  });

  it('records exactly one audit entry per hook invocation for the ui route', async () => {
    const repo = await makeRepo();
    const auditPath = path.join(repo, '.copilot-deliver', 'hooks', 'pre-tool.jsonl');
    const countEntries = async (): Promise<number> =>
      (await import('node:fs/promises').then((m) => m.readFile(auditPath, 'utf8').catch(() => '')))
        .split('\n')
        .filter(Boolean).length;
    const before = await countEntries();
    const allowed = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'copilot-deliver ui next --json',
    });
    expect(allowed.decision).toBe('allow');
    expect((await countEntries()) - before).toBe(1);

    const denied = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'copilot-deliver ui draft --target docs/specs/order-export.md --action approve --json',
    });
    expect(denied.decision).toBe('deny');
    expect((await countEntries()) - before).toBe(2);
  });

  it('allows clean snake/camel/Pascal shell payloads for the narrow ui route', async () => {
    const repo = await makeRepo();
    const payloads = [
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: { command: 'copilot-deliver ui next --json' },
      },
      {
        hookEventName: 'PreToolUse',
        toolName: 'bash',
        toolArgs: { command: 'copilot-deliver ui report --run run-1 --json' },
      },
      {
        hookEventName: 'PreToolUse',
        toolName: 'shell',
        toolArgs: JSON.stringify({ command: 'copilot-deliver ui next --json' }),
      },
      {
        HookEventName: 'PreToolUse',
        ToolName: 'bash',
        ToolArgs: JSON.stringify({ command: 'copilot-deliver ui report --run run-1 --json' }),
      },
      {
        HookEventName: 'PreToolUse',
        ToolName: 'bash',
        ToolArgs: { command: 'copilot-deliver ui next --json' },
      },
    ];
    for (const payload of payloads) {
      const res = await runHookPreTool({ cwd: repo, stdinText: JSON.stringify(payload) });
      expect(res.decision, JSON.stringify(payload)).toBe('allow');
      expect(res.exitCode, JSON.stringify(payload)).toBe(0);
      expect(res.reason, JSON.stringify(payload)).toMatch(/ui policy route/i);
    }
  });

  it('denies ambiguous ui payloads with conflicting aliases, multiple inputs, or non-shell tools', async () => {
    const repo = await makeRepo();
    const deniedPayloads: Record<string, unknown>[] = [
      // Multiple input containers: the first UI command must not mask the second invocation.
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: { command: 'copilot-deliver ui next --json' },
        toolArgs: { command: 'git push origin main' },
      },
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: { command: 'copilot-deliver ui next --json' },
        input: { command: 'copilot-deliver ui report --run run-1 --json' },
      },
      // Conflicting command aliases inside one input object.
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: { command: 'copilot-deliver ui next --json', cmd: 'git push origin main' },
      },
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: { command: 'copilot-deliver ui next --json', script: 'rm -rf /' },
      },
      // Conflicting command aliases between top-level and nested input.
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        command: 'git push origin main',
        tool_input: { command: 'copilot-deliver ui next --json' },
      },
      // Conflicting snake/camel/Pascal tool aliases.
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        toolName: 'edit_file',
        tool_input: { command: 'copilot-deliver ui next --json' },
      },
      {
        hook_event_name: 'PreToolUse',
        toolName: 'bash',
        ToolName: 'edit_file',
        toolArgs: { command: 'copilot-deliver ui next --json' },
      },
      // Path aliases inside the input or at the payload top level cannot ride a UI command.
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: {
          command: 'copilot-deliver ui next --json',
          path: 'README.md',
          file_path: '.env',
        },
      },
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: { command: 'copilot-deliver ui next --json' },
        path: '.env',
      },
      // Non-shell tools carrying a UI command must not use the shell fast path.
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'edit_file',
        tool_input: { command: 'copilot-deliver ui next --json' },
      },
      {
        hookEventName: 'PreToolUse',
        toolName: 'read_file',
        toolArgs: { command: 'copilot-deliver ui next --json' },
      },
      {
        HookEventName: 'PreToolUse',
        ToolName: 'write_file',
        ToolArgs: JSON.stringify({ command: 'copilot-deliver ui next --json' }),
      },
    ];
    for (const payload of deniedPayloads) {
      const res = await runHookPreTool({ cwd: repo, stdinText: JSON.stringify(payload) });
      expect(res.decision, JSON.stringify(payload)).toBe('deny');
      expect(res.exitCode, JSON.stringify(payload)).toBe(2);
      expect(res.stderr.length, JSON.stringify(payload)).toBeGreaterThan(0);
    }

    const extraPath = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'copilot-deliver ui next --json',
      path: '.env',
    });
    expect(extraPath.decision).toBe('deny');
    expect(extraPath.exitCode).toBe(2);

    const nonShell = await runHookPreTool({
      cwd: repo,
      tool: 'edit_file',
      command: 'copilot-deliver ui next --json',
    });
    expect(nonShell.decision).toBe('deny');
    expect(nonShell.exitCode).toBe(2);
  });

  it('exposes a narrow route evaluator for the ui subcommand only', async () => {
    const repo = await makeRepo();
    const routed = await evaluateUiPolicyRoute({
      cwd: repo,
      command: 'copilot-deliver ui draft --prepare-input --json',
    });
    expect(routed.decision).toBe('allow');
    expect(routed.reason).toMatch(/ui policy route/i);
    expect(routed.kind).toBe('allow');
    const nonUi = await evaluateUiPolicyRoute({
      cwd: repo,
      command: 'copilot-deliver checkpoint --stage 0 --status clear',
    });
    expect(nonUi.kind).toBe('not_ui');
    expect(nonUi.decision).toBe('allow');
  });
});

describe('T11 hook payload compatibility and explicit no-decision', () => {
  it('treats empty/absent/empty-object payloads as explicit no-decision and never approves or denies', async () => {
    const repo = await makeRepo();
    expect(isUiPolicyEmptyPayload(undefined)).toBe(true);
    expect(isUiPolicyEmptyPayload('')).toBe(true);
    expect(isUiPolicyEmptyPayload('{}')).toBe(true);
    expect(isUiPolicyEmptyPayload({})).toBe(true);
    expect(isUiPolicyEmptyPayload({ hook_event_name: 'PreToolUse' })).toBe(false);

    const absent = await runHookPreTool({ cwd: repo, tool: 'read_file', path: 'README.md' });
    expect(absent.decision).toBe('allow');
    expect(absent.exitCode).toBe(0);

    const fromEmptyObject = await runHookPreTool({ cwd: repo, stdinText: '{}' });
    expect(fromEmptyObject.decision).toBe('no_decision');
    expect(fromEmptyObject.exitCode).toBe(0);
    expect(fromEmptyObject.output).toEqual({});
    expect(fromEmptyObject.stderr).toBe('');

    const emptyStdin = await runHookPreTool({ cwd: repo, stdinText: '' });
    expect(emptyStdin.decision).toBe('no_decision');
    expect(emptyStdin.exitCode).toBe(0);
    expect(emptyStdin.output).toEqual({});

    const emptyNoDecision = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({ hook_event_name: 'PreToolUse' }),
    });
    expect(emptyNoDecision.decision).toBe('allow');
    expect(emptyNoDecision.exitCode).toBe(0);
  });

  it('writes a no-decision audit entry instead of recording allow for empty payloads', async () => {
    const repo = await makeRepo();
    const auditPath = path.join(repo, '.copilot-deliver', 'hooks', 'pre-tool.jsonl');
    for (const stdinText of ['', '{}']) {
      await runHookPreTool({ cwd: repo, stdinText });
    }
    const entries = (await import('node:fs/promises').then((m) => m.readFile(auditPath, 'utf8')))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { decision: string; exitCode: number; reason: string });
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.decision).toBe('no_decision');
      expect(entry.decision).not.toBe('allow');
      expect(entry.exitCode).toBe(0);
      expect(entry.reason).toMatch(/no-decision/i);
    }
  });

  it('CLI hook-pre-tool prints literal {} with exit 0 for empty and empty-object stdin', async () => {
    const repo = await makeRepo();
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
    const runWithStdin = async (chunks: string[]): Promise<number> => {
      const stream = Readable.from(chunks);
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

    for (const chunks of [[], ['{}']]) {
      stdout = '';
      stderr = '';
      const exitCode = await runWithStdin(chunks);
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe('{}');
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      expect(parsed).toEqual({});
      expect(Object.hasOwn(parsed, 'permissionDecision')).toBe(false);
      expect(Object.hasOwn(parsed, 'hookSpecificOutput')).toBe(false);
      expect(stderr).toBe('');
    }
  });

  it('accepts snake_case, camelCase and PascalCase event names without double fire', async () => {
    const repo = await makeRepo();
    for (const key of ['hook_event_name', 'hookEventName', 'HookEventName']) {
      for (const value of ['PreToolUse', 'preToolUse', 'pretooluse']) {
        expect(parseHookEventName({ [key]: value })).toBe('preToolUse');
      }
      expect(parseHookEventName({ [key]: 'Stop' })).toBe('stop');
      expect(parseHookEventName({ [key]: 'agentStop' })).toBe('agentStop');
      expect(parseHookEventName({ [key]: 'SessionStart' })).toBe('other');
    }
    expect(parseHookEventName({ hook_event_name: 'PreToolUse', hookEventName: 'PreToolUse' })).toBe('preToolUse');
    expect(parseHookEventName({ hook_event_name: 'PreToolUse', hookEventName: 'Stop' })).toBe('other');
    expect(parseHookEventName({})).toBe('unknown');

    const snake = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'edit_file',
        tool_input: { path: '.copilot-deliver.json' },
      }),
    });
    expect(snake.decision).toBe('deny');
    expect(snake.exitCode).toBe(2);

    const camel = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolName: 'edit_file',
        toolArgs: JSON.stringify({ path: '.copilot-deliver.json' }),
      }),
    });
    expect(camel.decision).toBe('deny');
    expect(camel.exitCode).toBe(2);

    const pascal = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        HookEventName: 'PreToolUse',
        ToolName: 'edit_file',
        ToolArgs: JSON.stringify({ path: '.copilot-deliver.json' }),
      }),
    });
    expect(pascal.decision).toBe('deny');
    expect(pascal.exitCode).toBe(2);

    const auditPath = path.join(repo, '.copilot-deliver', 'hooks', 'pre-tool.jsonl');
    const before = (await import('node:fs/promises').then((m) => m.readFile(auditPath, 'utf8').catch(() => ''))).split('\n').filter(Boolean).length;
    for (const payload of [
      { tool_name: 'read_file', tool_input: { path: 'README.md' }, hook_event_name: 'PreToolUse' },
      { toolName: 'read_file', toolArgs: JSON.stringify({ path: 'README.md' }), hookEventName: 'PreToolUse' },
      { ToolName: 'read_file', ToolArgs: JSON.stringify({ path: 'README.md' }), HookEventName: 'PreToolUse' },
    ]) {
      const res = await runHookPreTool({ cwd: repo, stdinText: JSON.stringify(payload) });
      expect(res.decision).toBe('allow');
    }
    const after = (await import('node:fs/promises').then((m) => m.readFile(auditPath, 'utf8').catch(() => ''))).split('\n').filter(Boolean).length;
    expect(after - before).toBe(3);
  });

  it('keeps deny, timeout and concurrent tool-call hook results consistent', async () => {
    const repo = await makeRepo();
    const calls = [
      { tool: 'bash', command: 'git push origin main' },
      { tool: 'bash', command: 'git push origin main' },
      { tool: 'read_file', path: 'docs/specs/order-export.md' },
      { tool: 'edit_file', path: '.github/hooks/hooks.json' },
      { tool: 'bash', command: 'copilot-deliver ui draft --prepare-input --json' },
      { tool: 'bash', command: 'copilot-deliver ui draft --prepare-input --json' },
    ];
    const results = await Promise.all(calls.map((c) => runHookPreTool({ cwd: repo, ...c })));
    expect(results.map((r) => r.decision)).toEqual(['deny', 'deny', 'allow', 'deny', 'allow', 'allow']);
    expect(results.filter((r) => r.decision === 'deny').every((r) => r.exitCode === 2)).toBe(true);

    const timedOut = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'bash',
        tool_input: { command: 'git push origin main' },
        timeout: true,
      }),
    });
    expect(timedOut.decision).toBe('deny');
    expect(timedOut.exitCode).toBe(2);
    const timedOutAllow = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'read_file',
        tool_input: { path: 'README.md' },
        timeout: true,
      }),
    });
    expect(timedOutAllow.decision).toBe('allow');
  });

  it('keeps legacy F15-F23 hook cases: view/tools allow, quoted/redirect/read-only/node loop/heredoc allowed and dangerous variants denied', async () => {
    const repo = await makeRepo();
    const allowed = [
      // F15: Copilot view on protected path, .env denied separately
      JSON.stringify({ toolName: 'view', toolArgs: JSON.stringify({ path: 'docs/specs/order-export.md' }) }),
      JSON.stringify({ tool_name: 'view', tool_input: { path: 'tests/e2e/orders-console.spec.ts' } }),
      // F16: quoted punctuation and benign redirects
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "Reuses GET /api/orders; no contract change." --spec docs/specs/order-export.md 2>&1; echo "exit=$?"' } }),
      // F17: pure read-only commands mentioning a protected path
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "git show feat/order-export-csv:tests/e2e/orders-console.spec.ts | sed -n '251,570p'" } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'git show feat/order-export-csv:tests/e2e/orders-console.spec.ts > /tmp/export-e2e.txt && wc -l /tmp/export-e2e.txt' } }),
      // F18: documented run entry, out-of-repo tee, delivery's own new test
      JSON.stringify({ toolName: 'bash', toolArgs: { command: './node_modules/.bin/copilot-deliver run docs/specs/order-export.md' } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'git show feat/order-export-csv:tests/e2e/orders-console.spec.ts | tee /tmp/x' } }),
      // F19: branch creation and dry-run probe
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'git switch -c feat/smoke-branch' } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'git add --dry-run tests/e2e/probe-new.spec.ts' } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: './node_modules/.bin/copilot-deliver logs --json' } }),
      // F20: read-only inline node -e while chaining audited reads
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "./node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/x.json && node -e \"const r=JSON.parse(require('fs').readFileSync('/tmp/x.json','utf8')); console.log(JSON.stringify({ok:r.ok, tests:r.manifest?.summary}))\"" } }),
      // F21: redirect creating a new e2e test
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "echo 'export {};' > tests/e2e/order-sort-smoke.spec.ts" } }),
      // F22: heredoc commit messages mentioning protected paths
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "git commit -m \"$(cat <<'EOF'\nchore: smoke commit message\n\nMentions docs/specs/order-sort.md, tests/e2e/ and schemas/order.yaml\nEOF\n)\"" } }),
      // F23: read-only node -e for-of loop summary
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "node -e \"const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) { console.log(e.id, e.status, e.tests.length); }\"" } }),
    ];
    for (const stdinText of allowed) {
      const res = await runHookPreTool({ cwd: repo, stdinText });
      expect(res.decision, `expected allow for: ${stdinText} (${res.reason})`).toBe('allow');
      expect(res.exitCode).toBe(0);
    }
    const denied = [
      JSON.stringify({ toolName: 'view', toolArgs: JSON.stringify({ path: '.env' }) }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'git push origin main' } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'echo x > docs/specs/order-export.md' } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "sed -i 's/a/b/' tests/e2e/orders-console.spec.ts" } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "echo 'x' > tests/e2e/orders-console.spec.ts" } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: 'git checkout main' } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "node -e \"require('fs').writeFileSync('/tmp/x.out', 'hi')\"; copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/e.json" } }),
      JSON.stringify({ toolName: 'bash', toolArgs: { command: "git commit -m \"$(cat <<EOF\n$(rm -rf /)\nEOF\n)\"" } }),
    ];
    for (const stdinText of denied) {
      const res = await runHookPreTool({ cwd: repo, stdinText });
      expect(res.decision, `expected deny for: ${stdinText} (${res.reason})`).toBe('deny');
      expect(res.exitCode).toBe(2);
    }
  });
});

describe('T11 ui route bypass regressions', () => {
  it('denies compound, piped, wrapped, and env-prefixed ui invocations fail-closed', async () => {
    const repo = await makeRepo();
    const bypasses = [
      'echo hi && copilot-deliver ui next --approved --json',
      'cat foo.txt | copilot-deliver ui step --run r1 --rev 1 --action finalize --op o1 --approved --verdict pass',
      'command copilot-deliver ui approve --json',
      'FOO=1 copilot-deliver ui next --approved --json',
      'exec copilot-deliver ui next --json',
      'time copilot-deliver ui next --json',
      'echo ok; copilot-deliver ui next --json',
      // Wrapped/prefixed forms with otherwise legitimate flags must still fail closed.
      'FOO=1 copilot-deliver ui next --json',
      'env FOO=1 copilot-deliver ui next --json',
      'builtin copilot-deliver ui next --json',
      'sudo copilot-deliver ui next --json',
      'nohup copilot-deliver ui next --json',
      'nice copilot-deliver ui next --json',
      'sh -c "copilot-deliver ui next --json"',
      'bash -c "copilot-deliver ui next --json"',
      '(copilot-deliver ui next --json)',
    ];
    for (const command of bypasses) {
      const route = await evaluateUiPolicyRoute({ cwd: repo, command });
      expect(route.kind, `expected route deny for: ${command}`).toBe('deny');
      expect(route.decision, `expected route deny decision for: ${command}`).toBe('deny');
      expect(route.result?.exitCode, `expected route exit 2 for: ${command}`).toBe(2);
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected hook deny for: ${command} (${res.reason})`).toBe('deny');
      expect(res.exitCode, `expected hook exit 2 for: ${command}`).toBe(2);
    }
  });
});

describe('T11 Stop hook isolation', () => {
  it('keeps the legacy Runner stop payload on the legacy path', async () => {
    const repo = await makeRepo();
    const legacy = await runHookStop({ cwd: repo, env: {}, stdinText: '{"event":"stop"}' });
    expect(legacy.skipped).toBe(true);
    expect(legacy.reason).not.toMatch(/UI\/agent Stop event/);
    const plain = await runHookStop({ cwd: repo, env: {}, stdinText: '{"ok":true}' });
    expect(plain.skipped).toBe(true);
    expect(plain.reason).not.toMatch(/UI\/agent Stop event/);
  });

  it('never writes legacy Runner stop signals for UI/agentStop/Stop variant events from ordinary UI sessions', async () => {
    const repo = await makeRepo();
    for (const payload of [
      { hook_event_name: 'Stop', session_id: 's1' },
      { hook_event_name: 'agentStop' },
      { hookEventName: 'Stop', stop_hook_active: false },
      { HookEventName: 'agentStop' },
    ]) {
      const res = await runHookStop({ cwd: repo, env: {}, stdinText: JSON.stringify(payload) });
      expect(res.skipped).toBe(true);
    }
    await expect(
      import('node:fs/promises').then((m) => m.access(path.join(repo, '.copilot-deliver/signals'))),
    ).rejects.toThrow();
  });
});
