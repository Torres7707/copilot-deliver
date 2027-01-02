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
import { LEGACY_POLICY_DIGEST } from '../../src/ui/approval-policy.js';
import { finalizeUiRun, type UiFinalizeOutcome } from '../../src/ui/finalize.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import type { UiApprovalResolver, UiPreflightRunner } from '../../src/ui/resolve-types.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import {
  createUiRunState,
  loadUiRunState,
  type CreateUiRunStateInput,
  type UiRunState,
} from '../../src/ui/store.js';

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
  commands: { test: "node -e \"console.log('Tests  1 passed (1)')\"" },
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

export const STRICT_SPEC = [
  '# Order Export',
  '',
  '## Contract',
  '',
  'Deterministic visible-row export.',
  '',
  '## Acceptance Criteria',
  '',
  '- **AC-1** [logic] [sources: src/export.ts]: Summary bar shows visible row count and total amount.',
  '- **AC-2** [ui]: Export control downloads rows.csv in visible row order.',
  '',
  '## Out of Scope',
  '',
  '- Server-side export scheduling.',
  '',
].join('\n');

export const STRICT_UNIT_REPORT = JSON.stringify({
  testResults: [
    {
      name: 'tests/export.test.ts',
      assertionResults: [{ fullName: 'summary renders count AC-1', status: 'passed' }],
    },
  ],
});

export const STRICT_COVERAGE_REPORT = JSON.stringify({
  total: {
    lines: { total: 10, covered: 10, pct: 100 },
    branches: { total: 4, covered: 4, pct: 100 },
  },
  'src/export.ts': {
    lines: { total: 10, covered: 10, pct: 100 },
    branches: { total: 4, covered: 4, pct: 100 },
  },
});

/** Trusted evidence command producing this round's v2 report bound via the execution context env. */
export const STRICT_REPORT_PRODUCER = [
  "import { mkdirSync, writeFileSync } from 'node:fs';",
  "const ctx = JSON.parse(process.env.COPILOT_DELIVER_UI_EXECUTION_JSON ?? '{}');",
  'const now = new Date().toISOString();',
  'const entry = (projectName, viewport, shot, axeFile, line) => ({',
  "  title: 'AC-2 summary bar ' + projectName,",
  "  fullTitle: 'Order Export > AC-2 summary bar ' + projectName,",
  "  status: 'passed',",
  '  durationMs: 20,',
  "  acIds: ['AC-2'],",
  "  images: [{ path: shot, name: projectName + '-shot', contentType: 'image/png' }],",
  "  axe: [{ path: axeFile, name: projectName + '-axe', contentType: 'application/json' }],",
  "  state: 'loaded',",
  "  testId: 'case-ac2-' + projectName,",
  "  file: 'tests/e2e/order-export.spec.ts',",
  '  location: { line, column: 3 },',
  '  projectName,',
  "  mode: 'ui',",
  '  viewport,',
  "  viewportSource: 'project_config',",
  '  annotations: [',
  "    { type: 'ac', description: 'AC-2' },",
  "    { type: 'spec', description: ctx.specPath },",
  "    { type: 'spec-sha256', description: ctx.specSha256 },",
  "    { type: 'state', description: 'loaded' },",
  '  ],',
  '  failures: [],',
  '  startedAt: now,',
  '});',
  'const report = {',
  '  version: 1,',
  '  schemaVersion: 2,',
  '  generatedAt: now,',
  '  startedAt: now,',
  '  finishedAt: now,',
  '  runId: ctx.runId,',
  '  round: ctx.round,',
  '  commitSha: ctx.commitSha,',
  '  baseSha: ctx.baseSha,',
  '  treeSha: ctx.treeSha,',
  '  specPath: ctx.specPath,',
  '  specSha256: ctx.specSha256,',
  '  configSha256: ctx.configSha256,',
  '  tests: [',
  "    entry('desktop', '1440x900', 'shots/ac2-desktop.png', 'axe/case-ac2-desktop.json', 12),",
  "    entry('mobile', '390x844', 'shots/ac2-mobile.png', 'axe/case-ac2-mobile.json', 24),",
  '  ],',
  '};',
  "mkdirSync('reports', { recursive: true });",
  "writeFileSync('reports/playwright-report.json', JSON.stringify(report, null, 2) + '\\n');",
  "writeFileSync('reports/unit-results.json', JSON.stringify({ testResults: [{ name: 'tests/export.test.ts', assertionResults: [{ fullName: 'summary renders count AC-1', status: 'passed' }] }] }));",
  "writeFileSync('reports/coverage-summary.json', JSON.stringify({ total: { lines: { total: 10, covered: 10, pct: 100 }, branches: { total: 4, covered: 4, pct: 100 } }, 'src/export.ts': { lines: { total: 10, covered: 10, pct: 100 }, branches: { total: 4, covered: 4, pct: 100 } } }));",
].join('\n');

export function strictConfig(reportCommand = 'node scripts/produce-report.mjs'): Record<string, unknown> {
  return {
    version: 1,
    mode: 'enforce',
    commands: {
      test: "node -e \"console.log('Tests  1 passed (1)')\"",
      e2e: reportCommand,
    },
    evidence: {
      outputDir: EVIDENCE_DIR,
      viewports: ['1440x900', '390x844'],
      requireAxe: true,
      playwrightReportPath: 'reports/playwright-report.json',
      unit: {
        runner: 'vitest',
        reportFormat: 'jest-json',
        coverageFormat: 'istanbul-json-summary',
        reportPath: 'reports/unit-results.json',
        coverageReportPath: 'reports/coverage-summary.json',
        coverageThresholds: { lines: 80, branches: 75 },
      },
    },
  };
}

export interface StrictFixture {
  dir: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  specPath: string;
  specSha256: string;
  worktreeKey: string;
  scope: string;
  runId: string;
}

export const STRICT_RUN_ID = 'run-01J-e2e-strict';

/** Real Git fixture with a strict v2 report producer, dual viewport attachments and H. */
export async function createStrictProject(
  options: { reportCommand?: string } = {},
): Promise<StrictFixture> {
  const dir = await makeTempDir('copilot-deliver-e2e-strict-');
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\n');
  await writeFileAt(
    dir,
    '.copilot-deliver.json',
    `${JSON.stringify(strictConfig(options.reportCommand), null, 2)}\n`,
  );
  await writeFileAt(dir, SPEC_PATH, STRICT_SPEC);
  await writeFileAt(dir, 'src/export.ts', 'export const ok = true;\n');
  await writeFileAt(dir, 'reports/unit-results.json', STRICT_UNIT_REPORT);
  await writeFileAt(dir, 'reports/coverage-summary.json', STRICT_COVERAGE_REPORT);
  await writeFileAt(dir, 'scripts/produce-report.mjs', STRICT_REPORT_PRODUCER);
  await initGitRepo(dir);
  const baseSha = await gitHead(dir);
  await git(dir, ['checkout', '-q', '-b', 'deliver/order-export']);
  await writeFileAt(dir, 'src/feature.ts', 'export const feature = 1;\n');
  const commitSha = await commitAll(dir, 'delivery commit');
  const treeSha = await gitHead(dir, 'HEAD^{tree}');
  await mkdir(path.join(dir, 'shots'), { recursive: true });
  await copyFile(FIXTURE_PNG, path.join(dir, 'shots', 'ac2-desktop.png'));
  await copyFile(FIXTURE_PNG, path.join(dir, 'shots', 'ac2-mobile.png'));
  await writeFileAt(dir, 'axe/case-ac2-desktop.json', '{"violations":[]}');
  await writeFileAt(dir, 'axe/case-ac2-mobile.json', '{"violations":[]}');
  const scopeInfo = await resolveWorktreeScope({ cwd: dir });
  return {
    dir,
    baseSha,
    commitSha,
    treeSha,
    specPath: SPEC_PATH,
    specSha256: sha256(STRICT_SPEC),
    worktreeKey: scopeInfo.worktreeKey,
    scope: scopeInfo.scope,
    runId: STRICT_RUN_ID,
  };
}

export function strictRunSeed(
  fixture: StrictFixture,
  overrides: Partial<CreateUiRunStateInput> = {},
): CreateUiRunStateInput {
  return {
    runId: fixture.runId,
    slug: 'order-export',
    input: fixture.specPath,
    origin: 'legacy_explicit',
    specDigest: { path: fixture.specPath, sha256: fixture.specSha256, action: 'adopt' },
    specPath: fixture.specPath,
    phase: 'stage3',
    status: 'running',
    stage: 'stage-3-verify',
    baseSha: fixture.baseSha,
    policyDigest: LEGACY_POLICY_DIGEST,
    startHead: fixture.commitSha,
    expectedHead: fixture.commitSha,
    tree: fixture.treeSha,
    branch: 'deliver/order-export',
    round: 1,
    now: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export async function seedStrictRun(
  fixture: StrictFixture,
  overrides: Partial<CreateUiRunStateInput> = {},
): Promise<UiRunState> {
  return createUiRunState({
    repoRoot: fixture.dir,
    stateDir: STATE_DIR,
    scope: fixture.scope,
    seed: strictRunSeed(fixture, overrides),
  });
}

export interface SealedStrictFixture {
  fixture: StrictFixture;
  outcome: UiFinalizeOutcome;
  packetPath: string;
  packetText: string;
  packetSha256: string;
  reviewReportPath: string;
  reportText: string;
}

export async function sealStrictProject(): Promise<SealedStrictFixture> {
  const fixture = await createStrictProject();
  await seedStrictRun(fixture);
  const outcome = await finalizeUiRun({
    repoRoot: fixture.dir,
    runId: fixture.runId,
    scope: fixture.scope,
    stateDir: STATE_DIR,
    commitSha: fixture.commitSha,
    round: 1,
    now: '2027-01-01T00:01:00.000Z',
  });
  expect(outcome.phase).toBe('pending_verifier');
  const roundDir = path.join(fixture.dir, EVIDENCE_DIR, 'ui-v1', fixture.scope, fixture.runId, 'round-1');
  const packetPath = path.join(roundDir, 'packet.json');
  const packetText = await readFile(packetPath, 'utf8');
  const reviewReportPath = path.join(roundDir, 'report.md');
  const reportText = await readFile(reviewReportPath, 'utf8');
  return {
    fixture,
    outcome,
    packetPath,
    packetText,
    packetSha256: sha256(packetText),
    reviewReportPath,
    reportText,
  };
}

export async function loadStrictState(
  fixture: StrictFixture,
  runId = fixture.runId,
): Promise<UiRunState | null> {
  return loadUiRunState({
    repoRoot: fixture.dir,
    stateDir: STATE_DIR,
    scope: fixture.scope,
    runId,
  });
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
