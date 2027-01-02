import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDefaultConfig, type DeliverConfig } from '../../src/core/config.js';
import { ExecGitClient } from '../../src/core/git.js';
import { loadVerifyConfig } from '../../src/verify/frozen-config.js';
import { applyStage0Verdict } from '../../src/ui/stage0.js';
import { createUiRunState, loadUiRunState, saveUiRunState } from '../../src/ui/store.js';

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

export async function cleanupStage1Dirs(): Promise<void> {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], {
    encoding: 'utf8',
  });
  return result.stdout;
}

export async function writeRepoFile(root: string, rel: string, content: string): Promise<void> {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

export const SPEC_PATH = 'docs/specs/order-export.md';
export const SPEC_CONTENT = `# Order Export

## Contract

Export controls are deterministic for the visible order list.

## Acceptance Criteria

- AC-1: Summary bar shows visible row count and total amount. [ui]
- AC-2: Export control downloads rows.csv in visible row order. [logic] [sources: src/csv.ts]

## Out of Scope

- Server-side export scheduling.
`;

/** Baseline production: joins raw, so a quoted CSV is still red before the fix. */
export const BASELINE_CSV_SOURCE = `export function toCsv(rows: string[]): string {
  return rows.join(",");
}
`;

/** The Stage 1 red test: the production must quote commas once implemented. */
export const RED_CSV_TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { toCsv } from '../src/csv.ts';
test('AC-2 escapes commas', () => { assert.equal(toCsv(['a,b']), '"a,b"'); });
`;

/** A weakened test that already passes on the original production. */
export const WEAKENED_CSV_TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { toCsv } from '../src/csv.ts';
test('AC-2 escapes commas', () => { assert.equal(toCsv(['a,b']), 'a,b'); });
`;

/** The implementation that turns the red test green. */
export const GREEN_CSV_SOURCE = [
  'export function toCsv(rows: string[]): string {',
  '  return rows.map((row) => (row.includes(",") ? String.fromCharCode(34) + row + String.fromCharCode(34) : row)).join(",");',
  '}',
  '',
].join('\n');

export interface Stage1Fixture {
  root: string;
  baseSha: string;
  headSha: string;
  config: DeliverConfig;
  frozenConfig: DeliverConfig;
  runId: string;
  scope: string;
  stateDir: string;
}

export async function createStage1Fixture(options?: {
  prepare?: (root: string) => Promise<void>;
  skipStage0Clear?: boolean;
  phase?: 'stage1' | 'stage0';
  config?: Partial<DeliverConfig>;
}): Promise<Stage1Fixture> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-t09-'));
  const root = await realpath(raw);
  dirs.push(root);
  await git(root, ['init', '-q', '-b', 'deliver/order-export']);
  await git(root, ['config', 'user.email', 'test@example.com']);
  await git(root, ['config', 'user.name', 'Test User']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeRepoFile(root, '.gitignore', '.copilot-deliver/\n');
  await writeRepoFile(
    root,
    '.copilot-deliver.json',
    JSON.stringify({
      mode: 'enforce',
      commands: { test: 'node --test' },
      evidence: { unit: { runner: 'node', reportFormat: 'tap' } },
    }),
  );
  await writeRepoFile(root, SPEC_PATH, SPEC_CONTENT);
  await writeRepoFile(root, 'src/csv.ts', BASELINE_CSV_SOURCE);
  await writeRepoFile(
    root,
    'tests/csv.test.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/csv.ts';\ntest('AC-2 escapes commas', () => { assert.equal(toCsv(['a,b']), 'a,b'); });\n",
  );
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'base']);
  const baseSha = (await git(root, ['rev-parse', 'HEAD'])).trim();
  if (options?.prepare) {
    await options.prepare(root);
  }
  const headSha = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const specSha = (
    await execFileAsync(
      'node',
      [
        '-e',
        `const c=require('crypto').createHash('sha256');c.update(require('fs').readFileSync(${JSON.stringify(
          path.join(root, SPEC_PATH),
        )}));process.stdout.write(c.digest('hex'))`,
      ],
      { encoding: 'utf8' },
    )
  ).stdout.trim();
  const runId = 'run-01J-t09';
  const scope = 's-0123456789abcdef';
  const stateDir = '.copilot-deliver/state';
  await createUiRunState({
    repoRoot: root,
    stateDir,
    scope,
    seed: {
      runId,
      slug: 'order-export',
      input: SPEC_PATH,
      origin: 'ui_trusted',
      specDigest: { path: SPEC_PATH, sha256: specSha },
      specPath: SPEC_PATH,
      phase: 'stage0',
      approvalRef: `trusted:${SPEC_PATH}@${specSha}`,
      baseSha,
      startHead: headSha,
      branch: 'deliver/order-export',
      now: '2027-01-01T00:00:00.000Z',
    },
  });
  const config = createDefaultConfig(options?.config ?? {});
  const loaded = await loadVerifyConfig(root, process.env, new ExecGitClient(), undefined, {
    frozenRef: baseSha,
  });
  const frozenConfig = loaded.config;
  if (options?.skipStage0Clear) {
    return { root, baseSha, headSha, config, frozenConfig, runId, scope, stateDir };
  }
  const created = await loadUiRunState({ repoRoot: root, stateDir, scope, runId });
  if (!created) throw new Error('missing run');
  const cleared = await applyStage0Verdict(created, { status: 'clear', summary: 'Stage 0 clear' }, { repoRoot: root });
  await saveUiRunState({ repoRoot: root, stateDir, scope, runId, state: cleared.state, expectedRev: 1 });
  return { root, baseSha, headSha, config, frozenConfig, runId, scope, stateDir };
}
