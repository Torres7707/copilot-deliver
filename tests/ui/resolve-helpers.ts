import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDefaultConfig, type DeliverConfig, type DeliverConfigInput } from '../../src/core/config.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { resolveWorktreeScope, type WorktreeScope } from '../../src/ui/scope.js';
import {
  createUiRunState,
  saveUiRunState,
  type CreateUiRunStateInput,
  type UiRunState,
} from '../../src/ui/store.js';
import type {
  UiApprovalCandidate,
  UiApprovalResolution,
  UiApprovalResolver,
  UiPreflightRunner,
} from '../../src/ui/resolve-types.js';

export const STATE_DIR = '.copilot-deliver/state';
export const SPEC_SHA = '9c1f0d8a6b7e5f4c3d2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e';
export const SECOND_SPEC_SHA = 'b'.repeat(64);
export const TEST_SCOPE = 's-0123456789abcdef';
export const WORKTREE_KEY = 'w-0123456789abcdef';

export const runner = new NodeCommandRunner();
export const tempDirs: string[] = [];

export async function cleanupTempDirs(): Promise<void> {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

export async function makeUiRepo(options?: {
  branch?: string;
  config?: Record<string, unknown>;
  withAssets?: boolean;
}): Promise<{
  root: string;
  head: string;
  branchRef: string;
  scope: WorktreeScope;
}> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-resolve-'));
  const root = await realpath(raw);
  tempDirs.push(root);
  await git(root, ['init', '-q', '-b', options?.branch ?? 'main']);
  await git(root, ['config', 'user.email', 'test@example.com']);
  await git(root, ['config', 'user.name', 'Test User']);
  await writeFile(
    path.join(root, '.gitignore'),
    '.copilot-deliver/\nnode_modules/\n',
    'utf8',
  );
  const config = options?.config ?? {
    version: 1,
    mode: 'enforce',
    evidence: { outputDir: '.copilot-deliver/evidence', viewports: ['1440x900'], requireAxe: true },
  };
  await writeFile(
    path.join(root, '.copilot-deliver.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    'utf8',
  );
  if (options?.withAssets !== false) {
    for (const asset of [
      '.github/agents/deliver.agent.md',
      '.github/agents/deliver-verifier.agent.md',
      '.github/prompts/deliver.prompt.md',
      '.github/skills/deliver/SKILL.md',
    ]) {
      const full = path.join(root, asset);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, '# asset\n', 'utf8');
    }
    const hooksPath = path.join(root, '.github/hooks/hooks.json');
    await mkdir(path.dirname(hooksPath), { recursive: true });
    await writeFile(
      hooksPath,
      `${JSON.stringify(
        { version: 1, hooks: { preToolUse: [{ command: 'true' }], agentStop: [{ command: 'true' }] } },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'init']);
  const head = await git(root, ['rev-parse', 'HEAD']);
  const scope = await resolveWorktreeScope({ cwd: root });
  return { root, head, branchRef: scope.branchRef, scope };
}

export async function writeSpec(
  root: string,
  specPath = 'docs/specs/order-export.md',
  body = '# Order Export\n\n## AC-1\nExport CSV.\n',
): Promise<string> {
  const full = path.join(root, specPath);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, body, 'utf8');
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export const readyPreflight: UiPreflightRunner = async () => ({
  ok: true,
  ready: true,
  staticReadiness: { blockers: [] },
  userMessage: 'UI preflight static checks passed.',
});

export interface ApprovalResolverFixture {
  resolveApproval: UiApprovalResolver;

  calls: Array<{ cwd: string; worktreeKey: string; specPath?: string }>;
  statuses: string[];
  errors: Array<{ message: string }>;
  resolution: UiApprovalResolution;
  setResolution: (next: Partial<UiApprovalResolution>) => void;
  setError: (error: UiProtocolError | null) => void;
}

export function makeApprovalResolver(options?: {
  baseSha?: string;
  policyDigest?: string;
  config?: DeliverConfig | DeliverConfigInput;
  candidates?: UiApprovalCandidate[];
}): ApprovalResolverFixture {
  const resolution: UiApprovalResolution = {
    baseSha: options?.baseSha ?? 'a'.repeat(40),
    policyDigest: options?.policyDigest ?? 'policy-digest-1',
    config: createDefaultConfig(options?.config as DeliverConfigInput | undefined),
    candidates: options?.candidates ?? [
      {
        specPath: 'docs/specs/order-export.md',
        specDigest: SPEC_SHA,
        approvalRef: `trusted:docs/specs/order-export.md@${SPEC_SHA}`,
        origin: 'ui_trusted',
      },
    ],
  };
  const calls: ApprovalResolverFixture['calls'] = [];
  const statuses: string[] = [];
  const errors: Array<{ message: string }> = [];
  const probe = { armed: false, pending: null as UiProtocolError | null };
  return {
    calls,
    statuses,
    errors,
    resolution,
    setResolution(next) {
      Object.assign(resolution, next);
    },
    setError(next) {
      probe.pending = next;
      probe.armed = next !== null;
    },
    async resolveApproval(input) {
      calls.push(input);
      statuses.push(
        path.basename(
          (await git(input.cwd, ['symbolic-ref', '-q', 'HEAD']).catch(() => 'DETACHED')).trim(),
        ),
      );
      if (probe.armed && probe.pending) {
        probe.armed = false;
        const failure = probe.pending;
        errors.push({ message: failure.message });
        throw new UiProtocolError(failure.message, {
          reasonCode: failure.reasonCode,
          exitCode: failure.exitCode,
          details: failure.details,
        });
      }
      return {
        baseSha: resolution.baseSha,
        policyDigest: resolution.policyDigest,
        config: resolution.config,
        candidates: [...resolution.candidates],
      };
    },
  };
}

export function trustedCandidate(specPath: string, specDigest: string): UiApprovalCandidate {
  return {
    specPath,
    specDigest,
    approvalRef: `trusted:${specPath}@${specDigest}`,
    origin: 'ui_trusted',
  };
}

export async function seedRun(
  root: string,
  scope: string,
  overrides?: Partial<CreateUiRunStateInput>,
): Promise<UiRunState> {
  return createUiRunState({
    repoRoot: root,
    stateDir: STATE_DIR,
    scope,
    seed: {
      runId: 'run-01JTEST',
      slug: 'order-export',
      input: 'docs/specs/order-export.md',
      specPath: 'docs/specs/order-export.md',
      origin: 'ui_trusted',
      specDigest: { path: 'docs/specs/order-export.md', sha256: SPEC_SHA },
      approvalRef: `trusted:docs/specs/order-export.md@${SPEC_SHA}`,
      baseSha: 'a'.repeat(40),
      startHead: await git(root, ['rev-parse', 'HEAD']),
      expectedHead: await git(root, ['rev-parse', 'HEAD']),
      policyDigest: 'policy-digest-1',
      now: '2027-01-01T00:00:00.000Z',
      ...(overrides ?? {}),
    },
  });
}

export async function saveRun(root: string, scope: string, state: UiRunState): Promise<UiRunState> {
  return saveUiRunState({
    repoRoot: root,
    stateDir: STATE_DIR,
    scope,
    runId: state.runId,
    state,
    expectedRev: state.rev,
  });
}

export function makeSeed(overrides?: Partial<CreateUiRunStateInput>): CreateUiRunStateInput {
  return {
    runId: 'run-01JTEST',
    slug: 'order-export',
    input: 'docs/specs/order-export.md',
    origin: 'ui_trusted',
    specDigest: { path: 'docs/specs/order-export.md', sha256: SPEC_SHA },
    now: '2027-01-01T00:00:00.000Z',
    ...(overrides ?? {}),
  };
}

export async function readUiStateFiles(root: string): Promise<string[]> {
  const base = path.join(root, STATE_DIR, 'ui-v1');
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        found.push(path.relative(root, full));
      }
    }
  }
  await walk(base);
  return found.sort();
}

export async function readJsonFile(filePath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
}

export async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
  exitCode: number,
  check?: (error: UiProtocolError) => unknown,
): Promise<UiProtocolError> {
  try {
    await promise;
    throw new Error(`expected UiProtocolError(${reasonCode})`);
  } catch (err) {
    if (!(err instanceof UiProtocolError)) {
      throw err;
    }
    expect(err.reasonCode).toBe(reasonCode);
    expect(err.exitCode).toBe(exitCode);
    if (check) {
      check(err);
    }
    return err;
  }
}
