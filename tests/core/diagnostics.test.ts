import { access, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_LOG_MAX_BYTES,
  appendJsonlWithRotation,
  appendJsonlWithRotationSync,
  readJsonlEntries,
  recordDiagnosticEvent,
  recordDiagnosticEventSync,
  resolveDiagnosticRoot,
  resolveDiagnosticRootSync,
} from '../../src/core/diagnostics.js';
import {
  anonymizeHomePaths,
  formatRedactedError,
  redactEnvDirectoryPrefixes,
  redactInlineSecrets,
  redactSecrets,
  sanitizeArgv,
  sanitizeDiagnosticObject,
  sanitizeEnvPath,
} from '../../src/core/redaction.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-diag-')));
  tempDirs.push(dir);
  return dir;
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function readJsonl(target: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(target, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const ENV_KEYS = [
  'COPILOT_DELIVER_LOG',
  'COPILOT_DELIVER_DENY_WEBHOOK',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
] as const;
const originalEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) {
  originalEnv[key] = process.env[key];
}

afterEach(async () => {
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

describe('diagnostic redaction helpers', () => {
  it('redacts inline secrets, webhook assignments, bearer/basic tokens, and runtime env values', () => {
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = 'https://hooks.example.test/secret-hook';
    process.env.GITHUB_TOKEN = 'ghp_runtime_secret_1234';
    process.env.GH_TOKEN = 'gh_runtime_secret_5678';
    process.env.NPM_TOKEN = 'npm_runtime_secret_9012';

    expect(
      redactInlineSecrets('API_TOKEN=supersecret DB_PASSWORD="my pass" pnpm test'),
    ).toBe('API_TOKEN=[REDACTED] DB_PASSWORD=[REDACTED] pnpm test');
    expect(
      redactInlineSecrets('curl -H "Authorization: Bearer secret-jwt-123" http://127.0.0.1:9/x'),
    ).toBe('curl -H "Authorization: Bearer [REDACTED]" http://127.0.0.1:9/x');
    expect(redactInlineSecrets('curl -H "Authorization: Basic dXNlcjpwYXNz"')).toBe(
      'curl -H "Authorization: Basic [REDACTED]"',
    );
    expect(
      redactInlineSecrets('COPILOT_DELIVER_DENY_WEBHOOK=https://hooks.example.test/secret-hook'),
    ).toBe('COPILOT_DELIVER_DENY_WEBHOOK=[REDACTED]');
    expect(redactInlineSecrets('leaked ghp_runtime_secret_1234 and gh_runtime_secret_5678')).toBe(
      'leaked [REDACTED] and [REDACTED]',
    );
    expect(redactInlineSecrets('leaked npm_runtime_secret_9012')).toBe('leaked [REDACTED]');
  });

  it('sanitizes env paths and directory prefixes while preserving .env.example', () => {
    expect(sanitizeEnvPath('/secret-dir/.env.production')).toBe('.env.production');
    expect(sanitizeEnvPath('file:///secret-dir/.env.local')).toBe('.env.local');
    expect(sanitizeEnvPath('/secret-dir/.env.production/leak')).toBe(
      '[redacted: secret .env path]',
    );
    expect(sanitizeEnvPath('/secret-dir/.env.example')).toBe('.env.example');
    expect(
      redactEnvDirectoryPrefixes(
        'Blocked "/secret-dir/.env.production" and /secret-dir/.env.example',
      ),
    ).toBe('Blocked ".env.production" and .env.example');
    expect(redactSecrets('cat /secret-dir/.env.local && cat .env.example')).toBe(
      'cat .env.local && cat .env.example',
    );
  });

  it('anonymizes macOS, Linux, and Windows home paths', () => {
    expect(
      anonymizeHomePaths('at /Users/alice/project/src/app.ts:10 and /Users/alice'),
    ).toBe('at ~/project/src/app.ts:10 and ~');
    expect(anonymizeHomePaths('at /home/bob/work and /home/bob')).toBe('at ~/work and ~');
    expect(
      anonymizeHomePaths('at C:\\Users\\Carol\\repo\\src\\app.ts and C:\\Users\\Carol'),
    ).toBe('at ~/repo/src/app.ts and ~');
    expect(anonymizeHomePaths('at C:/Users/Carol/repo')).toBe('at ~/repo');

    const home = os.homedir();
    const tmp = os.tmpdir();
    if (home && home !== '/' && !home.startsWith(tmp)) {
      const anonymized = anonymizeHomePaths(`file ${home}/secret.txt`);
      expect(anonymized).not.toContain(home);
      expect(anonymized).toContain('~');
    }
  });

  it('sanitizes argv, diagnostic objects, and formatted errors', () => {
    const longToken = `--value=${'z'.repeat(400)}`;
    expect(
      sanitizeArgv([
        'node',
        'copilot-deliver',
        'run',
        'API_TOKEN=supersecret',
        '/secret-dir/.env.local',
        longToken,
      ]),
    ).toEqual([
      'run',
      'API_TOKEN=[REDACTED]',
      '.env.local',
      `--value=${'z'.repeat(289)}...`,
    ]);

    const sanitized = sanitizeDiagnosticObject({
      old_str: 'OLD_BODY',
      new_str: 'NEW_BODY',
      patch: 'PATCH_BODY',
      diff: 'DIFF_BODY',
      rawPatch: 'RAW_PATCH_BODY',
      toolArgs: { path: '.env' },
      tool_args: { path: '.env' },
      content: 'CONTENT_BODY',
      fileContent: 'FILE_CONTENT_BODY',
      apiToken: 'TOKEN_VALUE',
      password: 'PASSWORD_VALUE',
      webhookUrl: 'https://hooks.example.test/x',
      nested: {
        secretValue: 'NESTED_SECRET',
        ok: 'API_TOKEN=supersecret',
        safe: 'value',
      },
    });
    expect(sanitized).toEqual({
      nested: {
        ok: 'API_TOKEN=[REDACTED]',
        safe: 'value',
      },
    });

    const error = new Error('boom GITHUB_TOKEN=supersecret');
    error.stack = [
      'Error: boom GITHUB_TOKEN=supersecret',
      ...Array.from({ length: 40 }, (_, index) => `    at frame${index} (/Users/alice/app.ts:${index}:1)`),
    ].join('\n');
    const formatted = formatRedactedError(error);
    expect(formatted.name).toBe('Error');
    expect(formatted.message).toBe('boom GITHUB_TOKEN=[REDACTED]');
    expect(formatted.stack).toBeDefined();
    expect(formatted.stack?.split('\n').length).toBeLessThanOrEqual(15);
    expect(formatted.stack?.length).toBeLessThanOrEqual(2000);
    expect(formatted.stack).not.toContain('supersecret');

    const truncated = formatRedactedError(error, 120);
    expect(truncated.stack?.length).toBeLessThanOrEqual(120);
    expect(truncated.stack?.endsWith('...')).toBe(true);
  });
});

describe('diagnostic log rotation and reading', () => {
  it('rotates at 5 MB and at a custom threshold, overwriting the old backup', async () => {
    expect(DIAGNOSTIC_LOG_MAX_BYTES).toBe(5 * 1024 * 1024);

    const dir = await makeTempDir();
    const logFile = path.join(dir, 'cli.jsonl');
    await writeFile(`${logFile}.1`, 'old-backup\n', 'utf8');
    await writeFile(logFile, 'x'.repeat(100) + '\n', 'utf8');

    const asyncWritten = await appendJsonlWithRotation(logFile, '{"n":1}\n', { maxBytes: 50 });
    expect(asyncWritten).toBe(true);
    expect(await readFile(`${logFile}.1`, 'utf8')).toBe('x'.repeat(100) + '\n');
    expect(await readFile(logFile, 'utf8')).toContain('"n":1');
    expect(await readFile(`${logFile}.1`, 'utf8')).not.toContain('old-backup');

    await writeFile(logFile, 'y'.repeat(100) + '\n', 'utf8');
    const syncWritten = appendJsonlWithRotationSync(logFile, '{"n":2}\n', 50);
    expect(syncWritten).toBe(true);
    expect(await readFile(`${logFile}.1`, 'utf8')).toBe('y'.repeat(100) + '\n');
    expect(await readFile(logFile, 'utf8')).toContain('"n":2');

    // Default threshold rotates when the active file already exceeds 5 MB.
    const bigFile = path.join(dir, 'big.jsonl');
    await writeFile(bigFile, '', 'utf8');
    await truncate(bigFile, DIAGNOSTIC_LOG_MAX_BYTES + 1);
    await appendJsonlWithRotation(bigFile, '{"big":true}\n');
    expect(await fileExists(`${bigFile}.1`)).toBe(true);
    expect(await readFile(bigFile, 'utf8')).toContain('"big":true');
  });

  it('reads entries from active and backup files while skipping malformed lines', async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, 'errors.jsonl');
    await writeFile(
      logFile,
      ['{"n":1}', 'not-json', '{"n":2}', ''].join('\n'),
      'utf8',
    );
    expect(await readJsonlEntries<{ n: number }>(logFile, 10)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await readJsonlEntries<{ n: number }>(logFile, 1)).toEqual([{ n: 2 }]);

    await writeFile(`${logFile}.1`, ['{"n":-2}', '{"n":-1}', '{"n":0}', ''].join('\n'), 'utf8');
    expect(await readJsonlEntries<{ n: number }>(logFile, 4)).toEqual([
      { n: -1 },
      { n: 0 },
      { n: 1 },
      { n: 2 },
    ]);
    expect(await readJsonlEntries<{ n: number }>(logFile, 2)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await readJsonlEntries(path.join(dir, 'missing.jsonl'), 5)).toEqual([]);
  });
});

describe('diagnostic enablement and root resolution', () => {
  it('resolves repository roots by walking up for .git, config, or .copilot-deliver/', async () => {
    const base = await makeTempDir();
    const repo = path.join(base, 'repo');
    const nested = path.join(repo, 'packages', 'app');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(nested, { recursive: true });
    expect(await resolveDiagnosticRoot(nested)).toBe(repo);
    expect(resolveDiagnosticRootSync(nested)).toBe(repo);

    const configRepo = path.join(base, 'config-repo');
    const configNested = path.join(configRepo, 'nested');
    await mkdir(configNested, { recursive: true });
    await writeFile(path.join(configRepo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    expect(await resolveDiagnosticRoot(configNested)).toBe(configRepo);
    expect(resolveDiagnosticRootSync(configNested)).toBe(configRepo);

    const stateRepo = path.join(base, 'state-repo');
    const stateNested = path.join(stateRepo, 'nested');
    await mkdir(path.join(stateRepo, '.copilot-deliver'), { recursive: true });
    await mkdir(stateNested, { recursive: true });
    expect(await resolveDiagnosticRoot(stateNested)).toBe(stateRepo);
    expect(resolveDiagnosticRootSync(stateNested)).toBe(stateRepo);

    const bare = path.join(base, 'bare');
    await mkdir(bare, { recursive: true });
    expect(await resolveDiagnosticRoot(bare)).toBe(bare);
    expect(resolveDiagnosticRootSync(bare)).toBe(bare);
  });

  it('keeps bare directories clean and honors COPILOT_DELIVER_LOG plus marker/logDir rules', async () => {
    const bare = await makeTempDir();
    delete process.env.COPILOT_DELIVER_LOG;

    let result = await recordDiagnosticEvent({ cwd: bare, event: 'cli.start', command: 'doctor' });
    expect(result).toEqual({ written: false, errorWritten: false });
    expect(await fileExists(path.join(bare, '.copilot-deliver'))).toBe(false);

    process.env.COPILOT_DELIVER_LOG = '1';
    result = await recordDiagnosticEvent({ cwd: bare, event: 'cli.start', command: 'doctor' });
    expect(result.written).toBe(true);
    expect(await fileExists(path.join(bare, '.copilot-deliver', 'logs', 'cli.jsonl'))).toBe(true);

    const configRepo = await makeTempDir();
    await writeFile(path.join(configRepo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    process.env.COPILOT_DELIVER_LOG = '0';
    result = await recordDiagnosticEvent({ cwd: configRepo, event: 'cli.start', command: 'doctor' });
    expect(result).toEqual({ written: false, errorWritten: false });
    expect(await fileExists(path.join(configRepo, '.copilot-deliver'))).toBe(false);

    process.env.COPILOT_DELIVER_LOG = ' FALSE ';
    result = await recordDiagnosticEvent({ cwd: configRepo, event: 'cli.start', command: 'doctor' });
    expect(result).toEqual({ written: false, errorWritten: false });

    delete process.env.COPILOT_DELIVER_LOG;
    result = await recordDiagnosticEvent({ cwd: configRepo, event: 'cli.start', command: 'doctor' });
    expect(result.written).toBe(true);

    const dirRepo = await makeTempDir();
    await mkdir(path.join(dirRepo, '.copilot-deliver'), { recursive: true });
    result = await recordDiagnosticEvent({ cwd: dirRepo, event: 'cli.start', command: 'doctor' });
    expect(result.written).toBe(true);
    expect(await fileExists(path.join(dirRepo, '.copilot-deliver', 'logs', 'cli.jsonl'))).toBe(true);

    const explicitRepo = await makeTempDir();
    const logDir = path.join(explicitRepo, 'custom-logs');
    result = await recordDiagnosticEvent({
      cwd: explicitRepo,
      logDir,
      event: 'cli.start',
      command: 'doctor',
    });
    expect(result.written).toBe(true);
    expect(await fileExists(path.join(logDir, 'cli.jsonl'))).toBe(true);
    expect(await fileExists(path.join(explicitRepo, '.copilot-deliver'))).toBe(false);
  });

  it('silently degrades when the log path cannot be written', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver'), 'not a directory', 'utf8');

    const asyncResult = await recordDiagnosticEvent({
      cwd: repo,
      level: 'error',
      event: 'cli.error',
      error: 'boom',
    });
    expect(asyncResult).toEqual({ written: false, errorWritten: false });

    const syncResult = recordDiagnosticEventSync({
      cwd: repo,
      level: 'error',
      event: 'uncaught',
      error: 'boom',
    });
    expect(syncResult).toEqual({ written: false, errorWritten: false });

    const fileAsLogDir = path.join(repo, 'log-file');
    await writeFile(fileAsLogDir, 'x', 'utf8');
    const explicitResult = await recordDiagnosticEvent({
      cwd: repo,
      logDir: fileAsLogDir,
      level: 'error',
      event: 'cli.error',
      error: 'boom',
    });
    expect(explicitResult).toEqual({ written: false, errorWritten: false });
  });
});

describe('diagnostic entries and error mirroring', () => {
  it('redacts all string and error fields and mirrors only error entries', async () => {
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = 'https://hooks.example.test/secret-hook';
    process.env.GITHUB_TOKEN = 'ghp_runtime_secret_1234';
    process.env.GH_TOKEN = 'gh_runtime_secret_5678';
    process.env.NPM_TOKEN = 'npm_runtime_secret_9012';

    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    const logsDir = path.join(repo, '.copilot-deliver', 'logs');
    const cliLog = path.join(logsDir, 'cli.jsonl');
    const errorLog = path.join(logsDir, 'errors.jsonl');

    const info = await recordDiagnosticEvent({
      cwd: repo,
      level: 'info',
      event: 'cli.start',
      command: 'doctor',
      argv: ['node', 'copilot-deliver', 'doctor'],
    });
    expect(info).toEqual({ written: true, errorWritten: false });
    expect(await fileExists(errorLog)).toBe(false);

    const normal = await recordDiagnosticEvent({
      cwd: repo,
      level: 'info',
      event: 'custom.ok',
      command: 'doctor',
      summary: 'all good',
    });
    expect(normal.errorWritten).toBe(false);

    const redacted = await recordDiagnosticEvent({
      cwd: repo,
      level: 'error',
      event: 'cli.error',
      command: 'run',
      argv: [
        'node',
        'copilot-deliver',
        'run',
        'API_TOKEN=supersecret',
        '/secret-dir/.env.local',
        `--value=${'x'.repeat(400)}`,
      ],
      summary:
        'Authorization: Bearer sk-bearer-secret GITHUB_TOKEN=ghp_runtime_secret_1234 leaked npm_runtime_secret_9012',
      error:
        'curl -H "Authorization: Basic dXNlcjpwYXNz" https://hooks.example.test/secret-hook /secret-dir/.env.production',
      failedGates: ['verify', 'API_TOKEN=supersecret'],
    });
    expect(redacted).toEqual({ written: true, errorWritten: true });

    const mirroredByEvent = await recordDiagnosticEvent({
      cwd: repo,
      level: 'info',
      event: 'stage.failed',
      command: 'run',
      errorFingerprint: 'fingerprint-1',
      round: 2,
      failedGates: ['verify'],
    });
    expect(mirroredByEvent.errorWritten).toBe(true);

    const mirroredByError = await recordDiagnosticEvent({
      cwd: repo,
      level: 'info',
      event: 'custom.event',
      command: 'run',
      error: 'something failed',
    });
    expect(mirroredByError.errorWritten).toBe(true);

    const rawCli = await readFile(cliLog, 'utf8');
    const rawErrors = await readFile(errorLog, 'utf8');
    for (const raw of [rawCli, rawErrors]) {
      expect(raw).not.toContain('supersecret');
      expect(raw).not.toContain('/secret-dir');
      expect(raw).not.toContain('sk-bearer-secret');
      expect(raw).not.toContain('ghp_runtime_secret_1234');
      expect(raw).not.toContain('gh_runtime_secret_5678');
      expect(raw).not.toContain('npm_runtime_secret_9012');
      expect(raw).not.toContain('hooks.example.test');
      expect(raw).not.toContain('dXNlcjpwYXNz');
      expect(raw).not.toContain('x'.repeat(301));
      expect(raw).toContain('[REDACTED]');
    }

    const entries = await readJsonl(cliLog);
    const errorEntry = entries.find((entry) => entry.event === 'cli.error');
    expect(errorEntry).toBeDefined();
    expect(errorEntry?.level).toBe('error');
    expect(errorEntry?.command).toBe('run');
    expect(errorEntry?.version).toBe('0.1.2');
    expect(errorEntry?.nodeVersion).toBe(process.version);
    expect(errorEntry?.platform).toBe(process.platform);
    expect(errorEntry?.argv).toEqual([
      'run',
      'API_TOKEN=[REDACTED]',
      '.env.local',
      `--value=${'x'.repeat(289)}...`,
    ]);
    expect(errorEntry?.failedGates).toEqual(['verify', 'API_TOKEN=[REDACTED]']);

    const errorEntries = await readJsonl(errorLog);
    expect(errorEntries.map((entry) => entry.event)).toEqual([
      'cli.error',
      'stage.failed',
      'custom.event',
    ]);

    const syncResult = recordDiagnosticEventSync({
      cwd: repo,
      level: 'error',
      event: 'uncaught',
      command: 'run',
      exitCode: 1,
      error: new Error('sync boom API_TOKEN=supersecret'),
    });
    expect(syncResult).toEqual({ written: true, errorWritten: true });
    const syncRaw = await readFile(errorLog, 'utf8');
    expect(syncRaw).toContain('uncaught');
    expect(syncRaw).not.toContain('supersecret');
  });
});
