import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { runHookPreTool } from '../../src/hooks/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDirs, makeTempDir } from './hooks-test-helpers.js';

interface AuditEntry {
  ts: string;
  decision: 'allow' | 'deny';
  exitCode: number;
  tool: string;
  path?: string;
  command?: string;
  reason: string;
  branch?: string;
  cwd: string;
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface TestServer {
  url: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

const originalHookLog = process.env.COPILOT_DELIVER_HOOK_LOG;
const originalDenyWebhook = process.env.COPILOT_DELIVER_DENY_WEBHOOK;
const openServers: http.Server[] = [];

async function closeServer(server: http.Server): Promise<void> {
  const idx = openServers.indexOf(server);
  if (idx !== -1) {
    openServers.splice(idx, 1);
  }
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startTestServer(
  options: { status?: number; hang?: boolean } = {},
): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });
      if (options.hang) {
        return;
      }
      res.writeHead(options.status ?? 200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/audit-hook`,
    requests,
    close: () => closeServer(server),
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readAuditLog(repo: string): Promise<{ raw: string; entries: AuditEntry[] }> {
  const raw = await readFile(
    path.join(repo, '.copilot-deliver', 'hooks', 'pre-tool.jsonl'),
    'utf8',
  );
  const entries = raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as AuditEntry);
  return { raw, entries };
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalHookLog === undefined) {
    delete process.env.COPILOT_DELIVER_HOOK_LOG;
  } else {
    process.env.COPILOT_DELIVER_HOOK_LOG = originalHookLog;
  }
  if (originalDenyWebhook === undefined) {
    delete process.env.COPILOT_DELIVER_DENY_WEBHOOK;
  } else {
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = originalDenyWebhook;
  }
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  await cleanupTempDirs();
});

describe('hooks audit log', () => {
  it('appends sanitized JSONL entries when configured and respects COPILOT_DELIVER_HOOK_LOG overrides', async () => {
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const runner = new NodeCommandRunner();
    delete process.env.COPILOT_DELIVER_HOOK_LOG;

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'README.md'), '# Demo\n', 'utf8');

    const allow = await runHookPreTool({ cwd: repo, tool: 'read_file', path: 'README.md' });
    expect(allow.decision).toBe('allow');
    const deny = await runHookPreTool({ cwd: repo, tool: 'edit_file', path: 'scripts/verify.sh' });
    expect(deny.decision).toBe('deny');

    const { raw, entries } = await readAuditLog(repo);
    expect(entries).toHaveLength(2);
    expect(raw.endsWith('\n')).toBe(true);
    const [first, second] = entries;
    expect(first?.decision).toBe('allow');
    expect(first?.exitCode).toBe(0);
    expect(first?.tool).toBe('read_file');
    expect(first?.path).toBe('README.md');
    expect(first?.cwd).toBe(repo);
    expect(first?.branch).toBe('main');
    expect(first?.reason).toContain('Read-only tool');
    expect(Number.isNaN(Date.parse(first?.ts ?? ''))).toBe(false);
    expect(second?.decision).toBe('deny');
    expect(second?.exitCode).toBe(2);
    expect(second?.tool).toBe('edit_file');
    expect(second?.path).toBe('scripts/verify.sh');
    expect(second?.reason).toContain('Blocked mutation of protected path');
    expect(second?.branch).toBe('main');

    // Bare temp dir without config or directory does not write by default.
    const bare = await makeTempDir();
    await runHookPreTool({ cwd: bare, tool: 'read_file', path: 'README.md' });
    expect(
      await fileExists(path.join(bare, '.copilot-deliver', 'hooks', 'pre-tool.jsonl')),
    ).toBe(false);

    // COPILOT_DELIVER_HOOK_LOG=1 opts in even without config/directory.
    process.env.COPILOT_DELIVER_HOOK_LOG = '1';
    await runHookPreTool({ cwd: bare, tool: 'read_file', path: 'README.md' });
    expect((await readAuditLog(bare)).entries).toHaveLength(1);
    delete process.env.COPILOT_DELIVER_HOOK_LOG;

    // A .copilot-deliver directory alone enables logging.
    const dirRepo = await makeTempDir();
    await mkdir(path.join(dirRepo, '.copilot-deliver'), { recursive: true });
    await runHookPreTool({ cwd: dirRepo, tool: 'read_file', path: 'README.md' });
    expect((await readAuditLog(dirRepo)).entries).toHaveLength(1);

    // 0 and false opt out even when .copilot-deliver.json exists.
    const disabledRepo = await makeTempDir();
    await writeFile(path.join(disabledRepo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    process.env.COPILOT_DELIVER_HOOK_LOG = '0';
    await runHookPreTool({ cwd: disabledRepo, tool: 'read_file', path: 'README.md' });
    expect(
      await fileExists(path.join(disabledRepo, '.copilot-deliver', 'hooks', 'pre-tool.jsonl')),
    ).toBe(false);
    process.env.COPILOT_DELIVER_HOOK_LOG = 'false';
    await runHookPreTool({ cwd: disabledRepo, tool: 'read_file', path: 'README.md' });
    expect(
      await fileExists(path.join(disabledRepo, '.copilot-deliver', 'hooks', 'pre-tool.jsonl')),
    ).toBe(false);
    delete process.env.COPILOT_DELIVER_HOOK_LOG;
  }, 20000);

  it('redacts secret .env references, inline secrets, bearer tokens, patch bodies, and truncates commands', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');

    const envCmd = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'cat /secret-dir/.env.local',
    });
    expect(envCmd.decision).toBe('deny');
    let log = await readAuditLog(repo);
    let last = log.entries[log.entries.length - 1];
    expect(last?.decision).toBe('deny');
    expect(last?.command).toBe('[redacted: secret .env reference]');
    expect(last?.path).toBeUndefined();
    expect(log.raw).not.toContain('/secret-dir');

    const envGlob = await runHookPreTool({ cwd: repo, tool: 'bash', command: 'ls -a .env*' });
    expect(envGlob.decision).toBe('deny');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.command).toBe('[redacted: secret .env reference]');
    expect(log.raw).not.toContain('/secret-dir');

    const envPath = await runHookPreTool({
      cwd: repo,
      tool: 'read_file',
      path: '/secret-dir/.env.production',
    });
    expect(envPath.decision).toBe('deny');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.path).toBe('.env.production');
    expect(last?.reason).not.toContain('/secret-dir');
    expect(log.raw).not.toContain('/secret-dir');

    const envWeirdPath = await runHookPreTool({
      cwd: repo,
      tool: 'read_file',
      path: '/secret-dir/.env.production/leak',
    });
    expect(envWeirdPath.decision).toBe('deny');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.path).toBe('[redacted: secret .env path]');
    expect(log.raw).not.toContain('/secret-dir');

    const inline = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'API_TOKEN=supersecret DB_PASSWORD="my pass" pnpm test',
    });
    expect(inline.decision).toBe('allow');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.command).toBe('API_TOKEN=[REDACTED] DB_PASSWORD=[REDACTED] pnpm test');
    expect(log.raw).not.toContain('supersecret');
    expect(log.raw).not.toContain('my pass');

    const bearer = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'curl -H "Authorization: Bearer secret-jwt-123" http://127.0.0.1:9/x',
    });
    expect(bearer.decision).toBe('allow');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.command).toBe(
      'curl -H "Authorization: Bearer [REDACTED]" http://127.0.0.1:9/x',
    );
    expect(log.raw).not.toContain('Bearer secret-jwt-123');
    expect(log.raw).toContain('[REDACTED]');

    const longRes = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: `echo ${'a'.repeat(400)}`,
    });
    expect(longRes.decision).toBe('allow');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.command?.length).toBeLessThanOrEqual(300);
    expect(last?.command?.endsWith('...')).toBe(true);
    expect(log.raw).not.toContain('a'.repeat(301));

    const editRes = await runHookPreTool({
      cwd: repo,
      stdinText: JSON.stringify({
        toolName: 'edit',
        toolArgs: JSON.stringify({
          path: 'tests/e2e/order-export.spec.ts',
          old_str: 'SUPER_SECRET_OLD',
          new_str: 'SUPER_SECRET_NEW',
        }),
      }),
    });
    expect(editRes.decision).toBe('allow');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.path).toBe('tests/e2e/order-export.spec.ts');
    expect(log.raw).not.toContain('SUPER_SECRET_OLD');
    expect(log.raw).not.toContain('SUPER_SECRET_NEW');
    expect(log.raw).not.toContain('old_str');
    expect(log.raw).not.toContain('new_str');
    expect(log.raw).not.toContain('toolArgs');

    const patchRes = await runHookPreTool({
      cwd: repo,
      tool: 'apply_patch',
      input: {
        patch:
          '*** Begin Patch\n*** Update File: tests/e2e/order-export.spec.ts\n@@\n-const token = "PATCH_SECRET_OLD";\n+const token = "PATCH_SECRET_NEW";\n*** End Patch',
      },
    });
    expect(patchRes.decision).toBe('allow');
    log = await readAuditLog(repo);
    last = log.entries[log.entries.length - 1];
    expect(last?.path).toBe('tests/e2e/order-export.spec.ts');
    expect(log.raw).not.toContain('PATCH_SECRET_OLD');
    expect(log.raw).not.toContain('PATCH_SECRET_NEW');
    expect(log.raw).not.toContain('*** Begin Patch');
    expect(log.raw).not.toContain('const token');
  }, 20000);

  it('redacts secret .env directory prefixes from deny reasons, stderr, JSONL, and webhook payloads', async () => {
    const server = await startTestServer({ status: 200 });
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = server.url;

    const cases: Array<{
      label: string;
      options: Parameters<typeof runHookPreTool>[0];
      expectedEnvName: string;
    }> = [
      {
        label: 'read_file absolute env path',
        options: { cwd: repo, tool: 'read_file', path: '/secret-dir/.env.production' },
        expectedEnvName: '.env.production',
      },
      {
        label: 'read_file file URI env path',
        options: { cwd: repo, tool: 'read_file', path: 'file:///secret-dir/.env.local' },
        expectedEnvName: '.env.local',
      },
      {
        label: 'bash cat env path',
        options: { cwd: repo, tool: 'bash', command: 'cat /secret-dir/.env.local' },
        expectedEnvName: '.env.local',
      },
      {
        label: 'bash redirect env path',
        options: { cwd: repo, tool: 'bash', command: 'echo x > /secret-dir/.env.local' },
        expectedEnvName: '.env.local',
      },
    ];

    for (const tc of cases) {
      const res = await runHookPreTool(tc.options);
      expect(res.decision, `expected deny for: ${tc.label}`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
      expect(res.stderr.length, `expected non-empty stderr for: ${tc.label}`).toBeGreaterThan(0);
      expect(res.stderr, `expected single-line stderr for: ${tc.label}`).not.toMatch(/[\r\n]/);
      expect(res.stderr, `stderr must not leak directory for: ${tc.label}`).not.toContain(
        '/secret-dir',
      );
      expect(res.reason, `reason must not leak directory for: ${tc.label}`).not.toContain(
        '/secret-dir',
      );
      expect(
        res.output.permissionDecisionReason,
        `output reason must not leak directory for: ${tc.label}`,
      ).not.toContain('/secret-dir');
      expect(res.stderr, `stderr should mention env file for: ${tc.label}`).toContain(
        tc.expectedEnvName,
      );
      expect(res.reason, `reason should mention env file for: ${tc.label}`).toContain(
        tc.expectedEnvName,
      );
      expect(
        res.reason,
        `reason should mention .env.example guidance for: ${tc.label}`,
      ).toContain('.env.example is allowed');
    }

    expect(server.requests).toHaveLength(cases.length);
    for (let i = 0; i < cases.length; i += 1) {
      const req = server.requests[i];
      expect(req?.body).not.toContain('/secret-dir');
      expect(req?.body).toContain('.env.example is allowed');
      const body = JSON.parse(req?.body ?? '{}') as Record<string, unknown>;
      expect(body.decision).toBe('deny');
      expect(body.exitCode).toBe(2);
      expect(String(body.reason)).toContain(cases[i]?.expectedEnvName ?? '');
    }

    const { raw, entries } = await readAuditLog(repo);
    expect(entries).toHaveLength(cases.length);
    expect(raw).not.toContain('/secret-dir');
    for (const entry of entries) {
      expect(entry.reason).not.toContain('/secret-dir');
      expect(entry.reason).toContain('.env.example is allowed');
    }
  }, 20000);

  it('silently degrades when the audit log path cannot be written', async () => {
    const good = await makeTempDir();
    await writeFile(path.join(good, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    const bad = await makeTempDir();
    await writeFile(path.join(bad, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await mkdir(path.join(bad, '.copilot-deliver'), { recursive: true });
    await writeFile(path.join(bad, '.copilot-deliver', 'hooks'), 'not a directory', 'utf8');

    const goodDeny = await runHookPreTool({
      cwd: good,
      tool: 'edit_file',
      path: 'scripts/verify.sh',
    });
    const badDeny = await runHookPreTool({
      cwd: bad,
      tool: 'edit_file',
      path: 'scripts/verify.sh',
    });
    expect(badDeny.decision).toBe(goodDeny.decision);
    expect(badDeny.exitCode).toBe(goodDeny.exitCode);
    expect(badDeny.stderr).toBe(goodDeny.stderr);
    expect(badDeny.decision).toBe('deny');
    expect(badDeny.exitCode).toBe(2);
    expect(badDeny.stderr.length).toBeGreaterThan(0);
    expect(badDeny.stderr).not.toMatch(/[\r\n]/);

    const badAllow = await runHookPreTool({
      cwd: bad,
      tool: 'read_file',
      path: 'README.md',
    });
    expect(badAllow.decision).toBe('allow');
    expect(badAllow.exitCode).toBe(0);
    expect(badAllow.stderr).toBe('');
  }, 20000);

  it('posts sanitized deny entries to an http webhook and never posts on allow or non-http schemes', async () => {
    const server = await startTestServer({ status: 200 });
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = server.url;

    const deny1 = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'API_TOKEN=supersecret git push origin main',
    });
    expect(deny1.decision).toBe('deny');
    expect(deny1.exitCode).toBe(2);
    expect(deny1.stderr.length).toBeGreaterThan(0);
    expect(deny1.stderr).not.toContain(server.url);
    expect(server.requests).toHaveLength(1);
    const req1 = server.requests[0];
    expect(req1?.method).toBe('POST');
    expect(String(req1?.headers['content-type'] ?? '')).toContain('application/json');
    const body1 = JSON.parse(req1?.body ?? '{}') as Record<string, unknown>;
    expect(body1.decision).toBe('deny');
    expect(body1.exitCode).toBe(2);
    expect(body1.tool).toBe('bash');
    expect(typeof body1.reason).toBe('string');
    expect(String(body1.reason).length).toBeGreaterThan(0);
    expect(body1.command).toBe('API_TOKEN=[REDACTED] git push origin main');
    expect(req1?.body).not.toContain('supersecret');
    expect(req1?.body).not.toContain(server.url);

    const deny2 = await runHookPreTool({
      cwd: repo,
      tool: 'edit',
      path: 'scripts/verify.sh',
      input: { old_str: 'OLD_SECRET_FIELD', new_str: 'NEW_SECRET_FIELD' },
    });
    expect(deny2.decision).toBe('deny');
    expect(server.requests).toHaveLength(2);
    const req2 = server.requests[1];
    const body2 = JSON.parse(req2?.body ?? '{}') as Record<string, unknown>;
    expect(body2.decision).toBe('deny');
    expect(body2.exitCode).toBe(2);
    expect(body2.tool).toBe('edit');
    expect(req2?.body).not.toContain('OLD_SECRET_FIELD');
    expect(req2?.body).not.toContain('NEW_SECRET_FIELD');
    expect(req2?.body).not.toContain('old_str');
    expect(req2?.body).not.toContain('new_str');
    expect(req2?.body).not.toContain(server.url);

    const denyEnv = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'cat /secret-dir/.env.local',
    });
    expect(denyEnv.decision).toBe('deny');
    expect(server.requests).toHaveLength(3);
    const req3 = server.requests[2];
    expect(req3?.body).not.toContain('/secret-dir');
    const body3 = JSON.parse(req3?.body ?? '{}') as Record<string, unknown>;
    expect(body3.command).toBe('[redacted: secret .env reference]');
    expect(body3.path).toBeUndefined();

    const allow = await runHookPreTool({ cwd: repo, tool: 'read_file', path: 'README.md' });
    expect(allow.decision).toBe('allow');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.requests).toHaveLength(3);

    process.env.COPILOT_DELIVER_DENY_WEBHOOK = 'file:///tmp/audit-hook-target';
    const deny3 = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git push origin main',
    });
    expect(deny3.decision).toBe('deny');
    expect(deny3.exitCode).toBe(2);
    expect(deny3.stderr).not.toContain('file:///tmp/audit-hook-target');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.requests).toHaveLength(3);
    const { raw } = await readAuditLog(repo);
    expect(raw).not.toContain('file:///tmp/audit-hook-target');
    expect(raw).not.toContain(server.url);
  }, 20000);

  it('swallows unreachable, HTTP 500, and slow webhook failures without affecting the hook result', async () => {
    const repo = await makeTempDir();
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');

    const tempServer = await startTestServer({ status: 200 });
    const unreachableUrl = tempServer.url;
    await tempServer.close();
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = unreachableUrl;
    let res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git push origin main',
    });
    expect(res.decision).toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);
    expect(res.stderr).not.toMatch(/[\r\n]/);
    expect(res.stderr).not.toContain(unreachableUrl);

    const errorServer = await startTestServer({ status: 500 });
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = errorServer.url;
    res = await runHookPreTool({ cwd: repo, tool: 'bash', command: 'git push origin main' });
    expect(res.decision).toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr).not.toContain(errorServer.url);
    expect(errorServer.requests).toHaveLength(1);
    expect(errorServer.requests[0]?.body).not.toContain(errorServer.url);
    await errorServer.close();

    const slowServer = await startTestServer({ hang: true });
    process.env.COPILOT_DELIVER_DENY_WEBHOOK = slowServer.url;
    const startedAt = Date.now();
    res = await runHookPreTool({ cwd: repo, tool: 'bash', command: 'git push origin main' });
    const elapsed = Date.now() - startedAt;
    expect(res.decision).toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr).not.toContain(slowServer.url);
    expect(elapsed).toBeGreaterThanOrEqual(1000);
    expect(elapsed).toBeLessThan(5000);
    expect(slowServer.requests).toHaveLength(1);
    await slowServer.close();

    const { raw } = await readAuditLog(repo);
    expect(raw).not.toContain(unreachableUrl);
    expect(raw).not.toContain(errorServer.url);
    expect(raw).not.toContain(slowServer.url);
  }, 20000);
});
