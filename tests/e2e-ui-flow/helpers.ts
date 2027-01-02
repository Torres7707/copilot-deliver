import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect } from 'vitest';
import { createDefaultConfig, type DeliverConfigInput } from '../../src/core/config.js';
import { resolveUiApproval, type UiApprovalDependencies } from '../../src/ui/approval.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import type { UiApprovalResolver, UiPreflightRunner } from '../../src/ui/resolve-types.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';

const execFileAsync = promisify(execFile);

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DIST_CLI = path.join(REPO_ROOT, 'dist/bin/copilot-deliver.js');
export const FIXTURE_PNG = path.join(REPO_ROOT, 'tests/fixtures/evidence/sample.png');
export const STATE_DIR = '.copilot-deliver/state';
export const EVIDENCE_DIR = '.copilot-deliver/evidence';
export const POLICY_PATH = '/private/etc/copilot-deliver/trust.json';
export const SPEC_PATH = 'docs/specs/order-export.md';
export const ORDER_EXPORT_SPEC = [
  '# Order Export',
  '',
  '## Summary',
  '',
  'Export the currently filtered order list as CSV.',
  '',
  '## Acceptance Criteria',
  '',
  '- **AC-1**: Summary bar shows visible row count and total amount including local additions.',
  '- **AC-2** [logic] [sources: src/csv.ts]: CSV escaping handles commas, quotes, and newlines.',
  '',
  '## Frozen Contract',
  '',
  '- `GET /api/orders` returns `{ items: Order[] }`.',
  '',
  '## Out of Scope',
  '',
  '- Scheduled exports.',
  '',
].join('\n');

const tempDirs: string[] = [];

export async function cleanupTempDirs(): Promise<void> {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function makeTempDir(prefix = 'copilot-deliver-e2e-'): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function fileSha256(filePath: string): Promise<string> {
  return sha256(await readFile(filePath));
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

export async function writeFileAt(root: string, rel: string, content: string): Promise<string> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return target;
}

export async function readFileAt(root: string, rel: string): Promise<string> {
  return readFile(path.join(root, ...rel.split('/')), 'utf8');
}

export async function readJsonAt<T = unknown>(root: string, rel: string): Promise<T> {
  return JSON.parse(await readFileAt(root, rel)) as T;
}

export interface GitOptions {
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
}

export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  try {
    const result = await execFileAsync(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
      {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', ...(options.env ?? {}) },
      },
    );
    return result.stdout;
  } catch (error) {
    if (options.allowFailure) {
      const failed = error as { stdout?: string };
      return failed.stdout ?? '';
    }
    const failure = error as { stderr?: string; stdout?: string; message?: string };
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd}: ${failure.stderr ?? failure.stdout ?? failure.message}`,
    );
  }
}

export async function gitHead(cwd: string, ref = 'HEAD'): Promise<string> {
  return (await git(cwd, ['rev-parse', ref])).trim();
}

export async function initGitRepo(
  dir: string,
  options: { branch?: string; commit?: boolean } = {},
): Promise<void> {
  await git(dir, ['init', '-q', '-b', options.branch ?? 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  if (options.commit !== false) {
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', 'baseline']);
  }
}

export async function commitAll(cwd: string, message: string): Promise<string> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['commit', '-q', '-m', message]);
  return gitHead(cwd);
}

export async function listFiles(
  root: string,
  options: { ignore?: readonly string[] } = {},
): Promise<string[]> {
  const files: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (rel === '.git' || rel.startsWith('.git/')) continue;
      if ((options.ignore ?? []).some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  }
  await walk(root);
  return files.sort();
}

export async function snapshotFiles(
  root: string,
  options: { ignore?: readonly string[] } = {},
): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for (const rel of await listFiles(root, options)) {
    snapshot[rel] = await fileSha256(path.join(root, rel));
  }
  return snapshot;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CliProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
}

/** Runs the packaged `dist/bin/copilot-deliver.js` CLI in an isolated child process. */
export async function runCliProcess(
  args: readonly string[],
  options: CliProcessOptions = {},
): Promise<CliResult> {
  if (!existsSync(DIST_CLI)) {
    throw new Error(`Built CLI is missing at ${DIST_CLI}; run pnpm build before the e2e suite`);
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise<CliResult>((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_CLI, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(options.stdin ?? '');
  });
}

export function readyPreflight(): UiPreflightRunner {
  return async () => ({
    ok: true,
    ready: true,
    staticReadiness: { blockers: [] },
    userMessage: 'UI preflight static checks passed.',
  });
}

export async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
  exitCode: number,
): Promise<UiProtocolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(UiProtocolError);
    const protocolError = error as UiProtocolError;
    expect(protocolError.reasonCode).toBe(reasonCode);
    expect(protocolError.exitCode).toBe(exitCode);
    return protocolError;
  }
  throw new Error(`Expected UiProtocolError(${reasonCode}) but no error was thrown`);
}

export type PolicyState = 'A' | 'B' | 'C';

export interface PolicyResolverOptions {
  state?: PolicyState | (() => PolicyState);
  reviewedCommit?: string | (() => string);
  baseRef?: string;
}

/**
 * Resolver backed by the real `resolveUiApproval` with the internal policy reader DI only.
 * State A returns a valid policy entry, State B an invalid policy with no worktree entry,
 * State C a confirmed-absent policy (explicit legacy only).
 */
export function makePolicyDependencies(options: PolicyResolverOptions = {}): UiApprovalDependencies {
  return {
    policyReader: async (worktreeKey) => {
      const state = typeof options.state === 'function' ? options.state() : options.state ?? 'A';
      if (state === 'C') return null;
      if (state === 'B') {
        return {
          path: POLICY_PATH,
          digest: 'b'.repeat(64),
          policy: { version: 1, worktrees: {} },
        };
      }
      const reviewedCommit =
        typeof options.reviewedCommit === 'function'
          ? options.reviewedCommit()
          : options.reviewedCommit ?? '';
      return {
        path: POLICY_PATH,
        digest: 'a'.repeat(64),
        policy: {
          version: 1,
          worktrees: {
            [worktreeKey]: {
              baseRef: options.baseRef ?? 'refs/heads/main',
              reviewedCommit,
            },
          },
        },
      };
    },
  };
}

export function makePolicyResolver(options: PolicyResolverOptions = {}): UiApprovalResolver {
  const deps = makePolicyDependencies(options);
  return async (input) => resolveUiApproval(input, deps);
}

export const DEFAULT_UI_CONFIG = {
  version: 1,
  mode: 'enforce',
  commands: { test: 'node --test tests/smoke.test.mjs' },
  evidence: {
    outputDir: EVIDENCE_DIR,
    viewports: ['1440x900', '390x844'],
    requireAxe: false,
    playwrightReportPath: `${EVIDENCE_DIR}/playwright-raw.json`,
    unit: { runner: 'node', reportFormat: 'tap' },
  },
};

export interface UiRepoOptions {
  config?: DeliverConfigInput | Record<string, unknown>;
  specBody?: string;
  specPath?: string;
  withAssets?: boolean;
  registry?: boolean;
  remote?: boolean;
  initialFiles?: Record<string, string>;
}

export interface UiRepoFixture {
  root: string;
  head: string;
  specPath: string;
  specBody: string;
  specSha: string;
  worktreeKey: string;
  scope: string;
  branchRef: string;
}

export async function makeUiRepo(options: UiRepoOptions = {}): Promise<UiRepoFixture> {
  const dir = await makeTempDir('copilot-deliver-e2e-ui-');
  const specPath = options.specPath ?? SPEC_PATH;
  const specBody = options.specBody ?? ORDER_EXPORT_SPEC;
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\n');
  await writeFileAt(dir, 'package.json', `${JSON.stringify({ name: 'e2e-fixture', private: true }, null, 2)}\n`);
  await writeFileAt(
    dir,
    '.copilot-deliver.json',
    `${JSON.stringify(options.config ?? DEFAULT_UI_CONFIG, null, 2)}\n`,
  );
  await writeFileAt(dir, specPath, specBody);
  await writeFileAt(
    dir,
    'tests/smoke.test.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('smoke fixture', () => { assert.equal(1, 1); });\n",
  );
  if (options.withAssets !== false) {
    const agent = '---\nname: deliver\ndescription: Deliver\n---\n\nAgent.\n';
    for (const rel of ['.github/agents/deliver.agent.md', '.github/agents/deliver-verifier.agent.md']) {
      await writeFileAt(dir, rel, agent);
    }
    await writeFileAt(dir, '.github/prompts/deliver.prompt.md', '# /deliver\n');
    await writeFileAt(dir, '.github/skills/deliver/SKILL.md', '# /deliver\n');
    await writeFileAt(
      dir,
      '.github/hooks/hooks.json',
      `${JSON.stringify(
        {
          version: 1,
          hooks: {
            preToolUse: [{ command: 'copilot-deliver hook-pre-tool --cwd . --tool Edit' }],
            stop: [{ command: 'copilot-deliver hook-stop --cwd .' }],
            agentStop: [{ command: 'copilot-deliver hook-stop --cwd .' }],
          },
        },
        null,
        2,
      )}\n`,
    );
  }
  if (options.registry === true) {
    await writeFileAt(
      dir,
      '.github/copilot-deliver/trusted-specs.json',
      `${JSON.stringify(
        { version: 1, specs: [{ path: specPath, sha256: sha256(specBody) }] },
        null,
        2,
      )}\n`,
    );
  }
  for (const [rel, content] of Object.entries(options.initialFiles ?? {})) {
    await writeFileAt(dir, rel, content);
  }
  await initGitRepo(dir);
  if (options.remote === true) {
    await git(dir, ['remote', 'add', 'origin', dir]);
    await git(dir, ['push', '-q', 'origin', 'main']);
  }
  const head = await gitHead(dir);
  const scopeInfo = await resolveWorktreeScope({ cwd: dir });
  return {
    root: dir,
    head,
    specPath,
    specBody,
    specSha: sha256(specBody),
    worktreeKey: scopeInfo.worktreeKey,
    scope: scopeInfo.scope,
    branchRef: scopeInfo.branchRef,
  };
}

export async function writeHandoffHomePrefs(
  home: string,
  worktreeKey: string,
  handoff: Record<string, unknown> | null,
): Promise<string> {
  const file = path.join(home, '.copilot-deliver', 'ui-prefs.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify(
      {
        version: 1,
        projects: handoff === null ? {} : { [worktreeKey]: { handoff } },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return file;
}

export function createDefaultUiConfig(overrides?: DeliverConfigInput) {
  return createDefaultConfig(overrides);
}

export async function copyFixturePngTo(root: string, rel: string): Promise<string> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(FIXTURE_PNG, target);
  return fileSha256(target);
}

export async function fileStat(target: string) {
  return stat(target);
}
