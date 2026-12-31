import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuditReport } from '../../src/audit/index.js';
import { runCli } from '../../src/cli/index.js';
import { MockCopilotDriver } from '../../src/core/copilot-driver.js';
import { DIAGNOSTIC_ERROR_HINT } from '../../src/core/diagnostics.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import { MockGitHubClient } from '../../src/core/github-client.js';
import { LocalWorktreeRuntime } from '../../src/core/runtime-adapter.js';
import { runCheckpoint, runHookStop } from '../../src/hooks/index.js';
import { runDelivery } from '../../src/runner/index.js';
import type { VerifyReport } from '../../src/verify/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempDirs: string[] = [];
const commandRunner = new NodeCommandRunner();
const git = new ExecGitClient(commandRunner);

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-logs-')));
  tempDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  const result = await commandRunner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
}

async function initGitRepo(dir: string): Promise<void> {
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Test User']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  await runGit(dir, ['config', 'commit.gpgsign', 'false']);
}

async function readJsonl(target: string): Promise<Array<Record<string, unknown>>> {
  let raw: string;
  try {
    raw = await readFile(target, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const baseEntry = {
  version: '0.1.2',
  nodeVersion: process.version,
  platform: process.platform,
  argv: [] as string[],
};

async function writeSyntheticLogs(repo: string): Promise<void> {
  const logsDir = path.join(repo, '.copilot-deliver', 'logs');
  const hooksDir = path.join(repo, '.copilot-deliver', 'hooks');
  await mkdir(logsDir, { recursive: true });
  await mkdir(hooksDir, { recursive: true });
  const cliEntries = [
    {
      ...baseEntry,
      ts: '2026-12-30T10:00:00.000Z',
      level: 'info',
      event: 'cli.start',
      command: 'doctor',
      argv: ['doctor'],
    },
    {
      ...baseEntry,
      ts: '2026-12-30T10:00:01.000Z',
      level: 'info',
      event: 'cli.finish',
      command: 'doctor',
      argv: ['doctor'],
      exitCode: 0,
      durationMs: 12,
    },
  ];
  const errorEntries = [
    {
      ...baseEntry,
      ts: '2026-12-30T10:00:02.000Z',
      level: 'error',
      event: 'cli.error',
      command: 'run',
      argv: ['run'],
      exitCode: 1,
      error: 'Error: boom',
    },
  ];
  const hookEntries = [
    {
      ts: '2026-12-30T10:00:03.000Z',
      decision: 'allow',
      exitCode: 0,
      tool: 'read_file',
      path: 'README.md',
      reason: 'Read-only tool',
      cwd: repo,
    },
    {
      ts: '2026-12-30T10:00:04.000Z',
      decision: 'deny',
      exitCode: 2,
      tool: 'edit_file',
      path: '.github/hooks/hooks.json',
      reason: 'Blocked mutation of protected path',
      cwd: repo,
    },
  ];
  await writeFile(
    path.join(logsDir, 'cli.jsonl'),
    `${cliEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
  await writeFile(
    path.join(logsDir, 'errors.jsonl'),
    `${errorEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
  await writeFile(
    path.join(hooksDir, 'pre-tool.jsonl'),
    `${hookEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
}

function captureStdio(): {
  stdout: () => string;
  stderr: () => string;
  reset: () => void;
  restore: () => void;
} {
  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err += String(chunk);
    return true;
  });
  return {
    stdout: () => out,
    stderr: () => err,
    reset: () => {
      out = '';
      err = '';
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

function passingVerify(cwd: string): VerifyReport {
  return {
    ok: true,
    cwd,
    testsRun: 1,
    stages: [{ name: 'test', command: 'pnpm test', passed: true, exitCode: 0, durationMs: 5 }],
  };
}

function failingVerify(cwd: string): VerifyReport {
  return {
    ok: false,
    cwd,
    testsRun: 1,
    stages: [
      { name: 'test', command: 'pnpm test', passed: false, exitCode: 1, durationMs: 5 },
    ],
  };
}

function passingAudit(): AuditReport {
  return {
    ok: true,
    antiCheatOk: true,
    governanceOk: true,
    bootstrap: false,
    mode: 'enforce',
    baseRef: 'main',
    headRef: 'HEAD',
    mergeBase: 'main',
    configSource: 'default',
    activeWaivers: [],
    expiredWaivers: [],
    findings: [],
    findingsByClass: { antiCheat: [], governance: [] },
  };
}

const ENV_KEYS = ['COPILOT_DELIVER_LOG', 'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN'] as const;
const originalEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) {
  originalEnv[key] = process.env[key];
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('copilot-deliver logs command', () => {
  it('shows default CLI, errors, and hooks logs with limit, JSON, and conflict validation', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeSyntheticLogs(repo);
    process.env.COPILOT_DELIVER_LOG = '0';
    const io = captureStdio();
    try {
      let code = await runCli(['node', 'copilot-deliver', 'logs', '--cwd', repo, '--json']);
      expect(code).toBe(0);
      expect(io.stderr()).toBe('');
      let payload = JSON.parse(io.stdout()) as {
        ok: boolean;
        kind: string;
        entries: Array<Record<string, unknown>>;
      };
      expect(payload.ok).toBe(true);
      expect(payload.kind).toBe('cli');
      expect(payload.entries.map((entry) => entry.event)).toEqual(['cli.start', 'cli.finish']);

      io.reset();
      code = await runCli(['node', 'copilot-deliver', 'logs', '--cwd', repo, '--errors', '--json']);
      expect(code).toBe(0);
      payload = JSON.parse(io.stdout()) as typeof payload;
      expect(payload.kind).toBe('errors');
      expect(payload.entries).toHaveLength(1);
      expect(payload.entries[0]?.event).toBe('cli.error');

      io.reset();
      code = await runCli(['node', 'copilot-deliver', 'logs', '--cwd', repo, '--hooks', '--json']);
      expect(code).toBe(0);
      payload = JSON.parse(io.stdout()) as typeof payload;
      expect(payload.kind).toBe('hooks');
      expect(payload.entries.map((entry) => entry.decision)).toEqual(['allow', 'deny']);

      io.reset();
      code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--limit',
        '1',
        '--json',
      ]);
      expect(code).toBe(0);
      payload = JSON.parse(io.stdout()) as typeof payload;
      expect(payload.entries).toHaveLength(1);
      expect(payload.entries[0]?.event).toBe('cli.finish');

      io.reset();
      code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--errors',
        '--hooks',
      ]);
      expect(code).toBe(1);
      expect(io.stderr()).toContain('Error [CONFIG_ERROR]');
      expect(io.stderr()).not.toContain(DIAGNOSTIC_ERROR_HINT);

      io.reset();
      code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--errors',
        '--hooks',
        '--json',
      ]);
      expect(code).toBe(1);
      expect(io.stdout()).toBe('');
      const errorPayload = JSON.parse(io.stderr()) as {
        ok: boolean;
        error: { code: string };
      };
      expect(errorPayload.ok).toBe(false);
      expect(errorPayload.error.code).toBe('CONFIG_ERROR');
      expect(io.stderr()).not.toContain(DIAGNOSTIC_ERROR_HINT);
    } finally {
      io.restore();
    }
  });

  it('exports a redacted, home-path-anonymized issue report and handles invalid config', async () => {
    const repo = await makeTempDir();
    await initGitRepo(repo);
    const config = {
      version: 1,
      mode: 'enforce',
      protectedPaths: ['docs/specs/'],
      runner: {
        implementerModel: 'impl-model',
        verifierModel: 'verify-model',
        driver: 'mock',
      },
      commands: {
        test: 'API_TOKEN=supersecret pnpm test',
      },
      apiToken: 'CONFIG_SECRET_TOKEN',
      custom: { password: 'CONFIG_PASSWORD' },
    };
    await writeFile(
      path.join(repo, '.copilot-deliver.json'),
      `${JSON.stringify(config, null, 2)}\n`,
      'utf8',
    );
    const logsDir = path.join(repo, '.copilot-deliver', 'logs');
    const hooksDir = path.join(repo, '.copilot-deliver', 'hooks');
    await mkdir(logsDir, { recursive: true });
    await mkdir(hooksDir, { recursive: true });
    await writeFile(
      path.join(logsDir, 'errors.jsonl'),
      `${JSON.stringify({
        ...baseEntry,
        ts: '2026-12-30T10:00:00.000Z',
        level: 'error',
        event: 'cli.error',
        command: 'run',
        argv: ['run'],
        exitCode: 1,
        error:
          'failed at /Users/alice/work/app/src/index.ts and /home/bob/repo and C:\\Users\\Carol\\proj\\file.ts GITHUB_TOKEN=supersecret',
      })}\n`,
      'utf8',
    );
    await writeFile(
      path.join(logsDir, 'cli.jsonl'),
      `${JSON.stringify({
        ...baseEntry,
        ts: '2026-12-30T10:00:01.000Z',
        level: 'info',
        event: 'cli.start',
        command: 'run',
        argv: ['run'],
        summary: 'workdir /Users/alice/project',
      })}\n`,
      'utf8',
    );
    await writeFile(
      path.join(hooksDir, 'pre-tool.jsonl'),
      `${JSON.stringify({
        ts: '2026-12-30T10:00:02.000Z',
        decision: 'deny',
        exitCode: 2,
        tool: 'edit_file',
        path: '.github/hooks/hooks.json',
        reason: 'Blocked mutation of protected path /Users/alice/project/.github/hooks/hooks.json',
        cwd: repo,
      })}\n`,
      'utf8',
    );

    process.env.COPILOT_DELIVER_LOG = '0';
    const io = captureStdio();
    try {
      const code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--export',
      ]);
      expect(code).toBe(0);
      const report = io.stdout();
      expect(report).toContain('## Environment');
      expect(report).toContain('## Configuration Summary');
      expect(report).toContain('## Recent Errors');
      expect(report).toContain('## Recent CLI Timeline');
      expect(report).toContain('## Recent Hook Interceptions');
      expect(report).toContain('0.1.2');
      expect(report).toContain('main');
      expect(report).toContain('impl-model');
      expect(report).toContain('API_TOKEN=[REDACTED]');
      expect(report).toContain('**DENY**');
      expect(report).toContain('~/work/app/src/index.ts');
      expect(report).toContain('~/repo');
      expect(report).toContain('~/proj/file.ts');
      expect(report).toContain('~/project');
      expect(report).not.toContain('/Users/alice');
      expect(report).not.toContain('/home/bob');
      expect(report).not.toContain('C:\\Users\\Carol');
      expect(report).not.toContain('CONFIG_SECRET_TOKEN');
      expect(report).not.toContain('CONFIG_PASSWORD');
      expect(report).not.toContain('supersecret');
      expect(report).not.toContain('supersecret');
      expect(io.stderr()).toBe('');
    } finally {
      io.restore();
    }

    const invalidRepo = await makeTempDir();
    await writeFile(path.join(invalidRepo, '.copilot-deliver.json'), '{invalid json', 'utf8');
    const invalidIo = captureStdio();
    try {
      const code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        invalidRepo,
        '--export',
      ]);
      expect(code).toBe(0);
      expect(invalidIo.stdout()).toContain('## Configuration Summary');
      expect(invalidIo.stdout()).toContain('could not be parsed');
    } finally {
      invalidIo.restore();
    }
  });

  it('exports only schema-allowlisted config fields and omits identities and unknown nested fields', async () => {
    const repo = await makeTempDir();
    await initGitRepo(repo);
    const config = {
      version: 1,
      mode: 'enforce',
      protectedPaths: ['docs/specs/'],
      commands: {
        typecheck: 'pnpm typecheck',
        test: 'API_TOKEN=supersecret pnpm test',
        customHook: 'COMMANDS_CUSTOM_HOOK_SECRET',
      },
      contract: {
        type: 'generated-from-schema',
        schemaPath: 'openapi.yaml',
        apiGenCommand: 'pnpm api:gen',
        customContractNote: 'CONTRACT_CUSTOM_SECRET',
      },
      runner: {
        implementerModel: 'impl-model',
        verifierModel: 'verify-model',
        driver: 'mock',
        allowedAnswerAuthors: ['ALLOWED_AUTHOR @example.test'],
        customNote: 'RUNNER_CUSTOM_NOTE_SECRET',
        vscode: {
          executable: 'code',
          reuseWindow: true,
          profile: 'VSCODE_PROFILE_SECRET',
        },
      },
      evidence: {
        outputDir: '.copilot-deliver/evidence',
        viewports: ['1440x900'],
        extraMeta: 'EVIDENCE_EXTRA_META_SECRET',
        unit: {
          runner: 'vitest',
          reportFormat: 'jest-json',
          reportCommand: 'pnpm test:report',
          coverageFormat: 'istanbul-json-summary',
          coverageThresholds: { lines: 80, branches: 75 },
          defaultSourceFiles: ['src/app.ts'],
          unitCustomField: 'UNIT_CUSTOM_SECRET',
        },
      },
      workspace: {
        root: 'packages/app',
        packageManager: 'pnpm',
        packages: ['packages/app'],
        internalNote: 'WORKSPACE_INTERNAL_NOTE_SECRET',
      },
      waivers: [
        {
          id: 'W-1',
          rule: 'some-rule',
          reason: 'approved reason text',
          until: '2026-12-31',
          approvedBy: 'WAIVER_APPROVER_SECRET',
        },
      ],
    };
    await writeFile(
      path.join(repo, '.copilot-deliver.json'),
      `${JSON.stringify(config, null, 2)}\n`,
      'utf8',
    );
    await mkdir(path.join(repo, '.copilot-deliver', 'logs'), { recursive: true });
    await mkdir(path.join(repo, '.copilot-deliver', 'hooks'), { recursive: true });
    await writeFile(
      path.join(repo, '.copilot-deliver', 'logs', 'cli.jsonl'),
      `${JSON.stringify({
        ...baseEntry,
        ts: '2026-12-30T10:00:00.000Z',
        level: 'info',
        event: 'cli.start',
        command: 'logs',
        argv: ['logs'],
      })}\n`,
      'utf8',
    );

    process.env.COPILOT_DELIVER_LOG = '0';
    const io = captureStdio();
    try {
      const code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--export',
      ]);
      expect(code).toBe(0);
      const report = io.stdout();
      for (const expected of [
        'impl-model',
        'verify-model',
        'pnpm typecheck',
        'API_TOKEN=[REDACTED]',
        'pnpm api:gen',
        'packages/app',
        'pnpm test:report',
        'src/app.ts',
        '1440x900',
        '"waiversCount": 1',
      ]) {
        expect(report).toContain(expected);
      }
      for (const secret of [
        'ALLOWED_AUTHOR',
        'VSCODE_PROFILE_SECRET',
        'RUNNER_CUSTOM_NOTE_SECRET',
        'COMMANDS_CUSTOM_HOOK_SECRET',
        'CONTRACT_CUSTOM_SECRET',
        'EVIDENCE_EXTRA_META_SECRET',
        'UNIT_CUSTOM_SECRET',
        'WORKSPACE_INTERNAL_NOTE_SECRET',
        'WAIVER_APPROVER_SECRET',
        'approved reason text',
        'allowedAnswerAuthors',
        'profile',
        'customNote',
        'customHook',
        'extraMeta',
        'internalNote',
        'unitCustomField',
        'approvedBy',
        '"waivers"',
      ]) {
        expect(report).not.toContain(secret);
      }
      expect(io.stderr()).toBe('');
    } finally {
      io.restore();
    }
  });

  it('writes JSON, text, and export output to files with --output and -o', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeSyntheticLogs(repo);
    process.env.COPILOT_DELIVER_LOG = '0';
    const io = captureStdio();
    try {
      const jsonOut = path.join(repo, 'out', 'nested', 'logs.json');
      let code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--json',
        '--output',
        jsonOut,
      ]);
      expect(code).toBe(0);
      expect(io.stdout()).toBe('');
      const parsed = JSON.parse(await readFile(jsonOut, 'utf8')) as {
        entries: Array<Record<string, unknown>>;
      };
      expect(parsed.entries).toHaveLength(2);

      io.reset();
      const textOut = path.join(repo, 'out', 'errors.txt');
      code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--errors',
        '-o',
        textOut,
      ]);
      expect(code).toBe(0);
      expect(io.stdout()).toBe('');
      const text = await readFile(textOut, 'utf8');
      expect(text).toContain('cli.error');
      expect(text).toContain('Error: boom');

      io.reset();
      const reportOut = path.join(repo, 'out', 'report.md');
      code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--export',
        '-o',
        reportOut,
      ]);
      expect(code).toBe(0);
      expect(io.stdout()).toBe('');
      const report = await readFile(reportOut, 'utf8');
      expect(report).toContain('## Recent Hook Interceptions');
      expect(report).toContain('**DENY**');
    } finally {
      io.restore();
    }
  });

  it('prints the diagnostic hint on non-JSON errors without polluting JSON output', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await mkdir(path.join(repo, '.copilot-deliver'), { recursive: true });
    delete process.env.COPILOT_DELIVER_LOG;
    const io = captureStdio();
    try {
      const code = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--errors',
        '--hooks',
      ]);
      expect(code).toBe(1);
      expect(io.stdout()).toBe('');
      const stderrLines = io.stderr().trimEnd().split('\n');
      expect(stderrLines).toHaveLength(2);
      expect(stderrLines[0]).toContain('Error [CONFIG_ERROR]');
      expect(stderrLines[1]).toBe(DIAGNOSTIC_ERROR_HINT);
      const errors = await readJsonl(path.join(repo, '.copilot-deliver', 'logs', 'errors.jsonl'));
      expect(errors.some((entry) => entry.event === 'cli.error')).toBe(true);

      io.reset();
      const jsonCode = await runCli([
        'node',
        'copilot-deliver',
        'logs',
        '--cwd',
        repo,
        '--errors',
        '--hooks',
        '--json',
      ]);
      expect(jsonCode).toBe(1);
      expect(io.stdout()).toBe('');
      expect(io.stderr()).not.toContain(DIAGNOSTIC_ERROR_HINT);
      const errorPayload = JSON.parse(io.stderr()) as {
        ok: boolean;
        error: { code: string };
      };
      expect(errorPayload.ok).toBe(false);
      expect(errorPayload.error.code).toBe('CONFIG_ERROR');
    } finally {
      io.restore();
    }
  });

  it('does not print the diagnostic hint when a non-zero action returns without a stderr error', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await mkdir(path.join(repo, '.copilot-deliver'), { recursive: true });
    delete process.env.COPILOT_DELIVER_LOG;
    const io = captureStdio();
    try {
      const code = await runCli([
        'node',
        'copilot-deliver',
        'checkpoint',
        '--cwd',
        repo,
        '--run',
        'run-breaker-hint',
        '--stage',
        '2',
        '--status',
        'failed',
        '--error',
        'Error: breaker boom',
        '--max-rounds',
        '1',
      ]);
      expect(code).toBe(3);
      expect(io.stderr()).toBe('');
      expect(io.stdout()).toContain('circuit-breaker=TRIPPED');
      const errors = await readJsonl(
        path.join(repo, '.copilot-deliver', 'logs', 'errors.jsonl'),
      );
      expect(
        errors.some(
          (entry) => entry.event === 'cli.finish' && entry.exitCode === 3,
        ),
      ).toBe(true);
      expect(io.stderr()).not.toContain(DIAGNOSTIC_ERROR_HINT);
    } finally {
      io.restore();
    }
  });

  it('records cli.error for unknown subcommands and gates the hint on emitted stderr errors', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await mkdir(path.join(repo, '.copilot-deliver'), { recursive: true });
    delete process.env.COPILOT_DELIVER_LOG;
    const io = captureStdio();
    try {
      const code = await runCli(['node', 'copilot-deliver', 'unknown-subcommand', '--cwd', repo]);
      expect(code).toBe(1);
      expect(io.stderr()).toContain('unknown command');
      expect(io.stderr()).not.toContain(DIAGNOSTIC_ERROR_HINT);
      const errors = await readJsonl(
        path.join(repo, '.copilot-deliver', 'logs', 'errors.jsonl'),
      );
      expect(
        errors.some(
          (entry) =>
            entry.event === 'cli.error' && entry.command === 'unknown-subcommand',
        ),
      ).toBe(true);
    } finally {
      io.restore();
    }
  });

  it('records top-level unknown options while keeping --version and --help error-free', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await mkdir(path.join(repo, '.copilot-deliver'), { recursive: true });
    delete process.env.COPILOT_DELIVER_LOG;
    const io = captureStdio();
    try {
      const code = await runCli(['node', 'copilot-deliver', '--bogus', '--cwd', repo]);
      expect(code).toBe(1);
      expect(io.stderr()).toContain('unknown option');
      expect(io.stderr()).not.toContain(DIAGNOSTIC_ERROR_HINT);
      const errors = await readJsonl(
        path.join(repo, '.copilot-deliver', 'logs', 'errors.jsonl'),
      );
      expect(
        errors.some(
          (entry) =>
            entry.event === 'cli.error' && entry.command === 'copilot-deliver',
        ),
      ).toBe(true);

      io.reset();
      const versionCode = await runCli(['node', 'copilot-deliver', '--version']);
      expect(versionCode).toBe(0);
      expect(io.stdout()).toContain('0.1.2');
      io.reset();
      const helpCode = await runCli(['node', 'copilot-deliver', '--help']);
      expect(helpCode).toBe(0);
      expect(io.stdout()).toContain('Usage:');
      const allErrors = await readJsonl(
        path.join(repo, '.copilot-deliver', 'logs', 'errors.jsonl'),
      );
      expect(
        allErrors.filter((entry) => entry.event === 'cli.error'),
      ).toHaveLength(1);
      expect(io.stderr()).toBe('');
    } finally {
      io.restore();
    }
  });

  it('instruments runner, checkpoint, and hook-stop events while keeping hook-stop exit code 0', async () => {
    const repo = await makeTempDir();
    await initGitRepo(repo);
    await writeFile(path.join(repo, '.gitignore'), '.copilot-deliver/\n', 'utf8');
    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    const specFile = path.join(repo, 'docs', 'specs', 'diagnostic-demo.md');
    await writeFile(
      specFile,
      '# Diagnostic Demo\n\n## Acceptance Criteria\n- AC-1: Logs diagnostics\n',
      'utf8',
    );
    await writeFile(
      path.join(repo, '.copilot-deliver.json'),
      JSON.stringify({
        version: 1,
        runner: {
          implementerModel: 'impl-model',
          verifierModel: 'verify-model',
          maxRepairRounds: 1,
        },
      }),
      'utf8',
    );
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    // Successful runner run records start/stage/verifier/finish events.
    await writeFile(
      path.join(repo, '.copilot-deliver.json'),
      JSON.stringify({
        version: 1,
        runner: {
          implementerModel: 'impl-model',
          verifierModel: 'verify-model',
          maxRepairRounds: 3,
        },
      }),
      'utf8',
    );
    const success = await runDelivery({
      cwd: repo,
      input: specFile,
      copilotDriver: new MockCopilotDriver(),
      git,
      github: new MockGitHubClient(),
      runtime: new LocalWorktreeRuntime(git),
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repo),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => ({
        ok: true,
        manifestPath: path.join(opts.cwd ?? repo, '.copilot-deliver', 'evidence', 'evidence.json'),
        markdownTable: '| AC | Status |\n| --- | --- |\n| AC-1 | VERIFIED |',
        manifest: {
          version: 1,
          specPath: opts.specPath,
          specSlug: 'diagnostic-demo',
          commitSha: 'abc123',
          generatedAt: '2026-12-30T00:00:00.000Z',
          entries: [],
          summary: { total: 1, verified: 1, failed: 0, unverified: 0 },
        },
      }),
    });
    expect(success.ok).toBe(true);

    const cliLog = path.join(repo, '.copilot-deliver', 'logs', 'cli.jsonl');
    const errorLog = path.join(repo, '.copilot-deliver', 'logs', 'errors.jsonl');
    let cliEntries = await readJsonl(cliLog);
    const successEvents = cliEntries.map((entry) => entry.event);
    expect(successEvents).toContain('run.start');
    expect(successEvents).toContain('stage.start');
    expect(successEvents).toContain('stage.complete');
    expect(successEvents).toContain('verifier.result');
    expect(successEvents).toContain('run.finish');
    const verifierEntry = cliEntries.find((entry) => entry.event === 'verifier.result');
    expect(verifierEntry?.verdict).toBe('APPROVE');
    const runFinish = cliEntries.find((entry) => entry.event === 'run.finish');
    expect(runFinish?.verdict).toBe('succeeded');

    // Failing verify trips the breaker and records stage.failed + breaker.tripped.
    await writeFile(
      path.join(repo, '.copilot-deliver.json'),
      JSON.stringify({
        version: 1,
        runner: {
          implementerModel: 'impl-model',
          verifierModel: 'verify-model',
          maxRepairRounds: 1,
        },
      }),
      'utf8',
    );
    const blocked = await runDelivery({
      cwd: repo,
      input: specFile,
      copilotDriver: new MockCopilotDriver(),
      git,
      github: new MockGitHubClient(),
      runtime: new LocalWorktreeRuntime(git),
      commandRunner,
      runVerifyFn: async (opts) => failingVerify(opts.cwd ?? repo),
      runAuditFn: async () => passingAudit(),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe('blocked');
    cliEntries = await readJsonl(cliLog);
    const failedEntry = cliEntries.find(
      (entry) => entry.event === 'stage.failed' && Array.isArray(entry.failedGates),
    );
    expect(failedEntry).toBeDefined();
    expect(failedEntry?.failedGates).toEqual(['verify']);
    expect(failedEntry?.errorFingerprint).toEqual(expect.any(String));
    expect(failedEntry?.round).toEqual(expect.any(Number));
    expect(cliEntries.some((entry) => entry.event === 'breaker.tripped')).toBe(true);
    const errorEntries = await readJsonl(errorLog);
    expect(errorEntries.some((entry) => entry.event === 'stage.failed')).toBe(true);
    expect(errorEntries.some((entry) => entry.event === 'breaker.tripped')).toBe(true);

    // Checkpoint instrumentation.
    const checkpointRepo = await makeTempDir();
    await writeFile(
      path.join(checkpointRepo, '.copilot-deliver.json'),
      '{"version":1}\n',
      'utf8',
    );
    const checkpoint = await runCheckpoint({
      cwd: checkpointRepo,
      runId: 'run-log-checkpoint',
      stage: 2,
      status: 'failed',
      error: 'Error: checkpoint boom',
      branch: 'feat/logs',
      maxRounds: 1,
    });
    expect(checkpoint.circuitBreakerTripped).toBe(true);
    const checkpointErrors = await readJsonl(
      path.join(checkpointRepo, '.copilot-deliver', 'logs', 'errors.jsonl'),
    );
    const failedCheckpoint = checkpointErrors.find((entry) => entry.event === 'checkpoint.failed');
    expect(failedCheckpoint).toBeDefined();
    expect(failedCheckpoint?.runId).toBe('run-log-checkpoint');
    expect(failedCheckpoint?.branch).toBe('feat/logs');
    expect(failedCheckpoint?.errorFingerprint).toEqual(expect.any(String));
    expect(failedCheckpoint?.sameErrorCount).toBe(1);
    expect(failedCheckpoint?.summary).toEqual(expect.any(String));
    const breakerEntry = checkpointErrors.find((entry) => entry.event === 'breaker.tripped');
    expect(breakerEntry).toBeDefined();
    expect(breakerEntry?.runId).toBe('run-log-checkpoint');

    // hook-stop resolveActiveSession error is logged but never changes exit code 0.
    const stopSkipped = await runHookStop({
      cwd: checkpointRepo,
      runId: '../bad',
      env: {},
      stdinText: '',
    });
    expect(stopSkipped.ok).toBe(true);
    expect(stopSkipped.skipped).toBe(true);

    // hook-stop write failure is logged while the CLI still exits 0.
    await writeFile(
      path.join(checkpointRepo, '.copilot-deliver', 'signals'),
      'not a directory',
      'utf8',
    );
    const io = captureStdio();
    try {
      const code = await runCli([
        'node',
        'copilot-deliver',
        'hook-stop',
        '--cwd',
        checkpointRepo,
        '--run',
        'run-stop-log',
        '--json',
      ]);
      expect(code).toBe(0);
      const payload = JSON.parse(io.stdout()) as { ok: boolean; skipped: boolean };
      expect(payload.ok).toBe(true);
      expect(payload.skipped).toBe(true);
    } finally {
      io.restore();
    }
    const stopErrors = await readJsonl(
      path.join(checkpointRepo, '.copilot-deliver', 'logs', 'errors.jsonl'),
    );
    expect(stopErrors.some((entry) => entry.event === 'hook-stop.error')).toBe(true);
  }, 30_000);

  it(
    'logs top-level uncaughtException and unhandledRejection crashes from a compiled dist',
    async () => {
      const pkgSource = await readFile(path.join(repoRoot, 'package.json'), 'utf8');
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-crash-')));
      tempDirs.push(tmpDir);
      try {
        await writeFile(path.join(tmpDir, 'package.json'), pkgSource, 'utf8');
        await symlink(
          path.join(repoRoot, 'node_modules'),
          path.join(tmpDir, 'node_modules'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        execFileSync(
          process.execPath,
          [
            path.join(repoRoot, 'node_modules/typescript/bin/tsc'),
            '-p',
            path.join(repoRoot, 'tsconfig.build.json'),
            '--outDir',
            path.join(tmpDir, 'dist'),
            '--declaration',
            'false',
            '--declarationMap',
            'false',
            '--sourceMap',
            'false',
          ],
          { stdio: 'pipe' },
        );
        const binary = path.join(tmpDir, 'dist/bin/copilot-deliver.js');
        const repo = await makeTempDir();
        await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');

        const uncaughtPreload = path.join(tmpDir, 'uncaught-preload.mjs');
        await writeFile(
          uncaughtPreload,
          `setTimeout(() => { throw new Error('uncaught boom API_TOKEN=supersecret'); }, 50);\n`,
          'utf8',
        );
        const uncaught = spawnSync(
          process.execPath,
          ['--import', uncaughtPreload, binary, 'logs', '--cwd', repo, '--json'],
          { encoding: 'utf8', timeout: 20_000 },
        );
        expect(uncaught.status).toBe(1);
        const stderrPayload = JSON.parse(uncaught.stderr) as {
          ok: boolean;
          error: { code: string; message: string };
        };
        expect(stderrPayload.ok).toBe(false);
        expect(stderrPayload.error.message).toContain('uncaught boom');
        expect(stderrPayload.error.message).not.toContain('supersecret');
        expect(uncaught.stdout).not.toContain('uncaught boom');

        const errorLog = path.join(repo, '.copilot-deliver', 'logs', 'errors.jsonl');
        const uncaughtEntries = await readJsonl(errorLog);
        const uncaughtEntry = uncaughtEntries.find((entry) => entry.event === 'uncaught');
        expect(uncaughtEntry).toBeDefined();
        expect(uncaughtEntry?.level).toBe('error');
        expect(uncaughtEntry?.exitCode).toBe(1);
        expect(String(uncaughtEntry?.error)).toContain('[REDACTED]');
        expect(String(uncaughtEntry?.error)).not.toContain('supersecret');

        const rejectionPreload = path.join(tmpDir, 'rejection-preload.mjs');
        await writeFile(
          rejectionPreload,
          `setTimeout(() => { Promise.reject(new Error('rejected boom API_TOKEN=supersecret')); }, 50);\n`,
          'utf8',
        );
        const rejected = spawnSync(
          process.execPath,
          ['--import', rejectionPreload, binary, 'logs', '--cwd', repo],
          { encoding: 'utf8', timeout: 20_000 },
        );
        expect(rejected.status).toBe(1);
        expect(rejected.stderr).toContain('rejected boom');
        expect(rejected.stderr).not.toContain('supersecret');
        expect(rejected.stdout).not.toContain('rejected boom');

        const allErrors = await readJsonl(errorLog);
        expect(allErrors.filter((entry) => entry.event === 'uncaught')).toHaveLength(2);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
