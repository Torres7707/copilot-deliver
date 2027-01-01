import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import { createUiRunState, type CreateUiRunStateInput } from '../../src/ui/store.js';

export const UI_SCOPE = 's-0123456789abcdef';
export const UI_STATE_DIR = '.copilot-deliver/state';
export const SPEC_SHA = 'a'.repeat(64);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

export async function makeUiTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-stage0-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

export function seedUiRun(overrides?: Partial<CreateUiRunStateInput>): CreateUiRunStateInput {
  return {
    runId: 'run-ui-stage0',
    slug: 'order-export',
    input: 'docs/specs/order-export.md',
    origin: 'ui_trusted',
    specDigest: { path: 'docs/specs/order-export.md', sha256: SPEC_SHA },
    specPath: 'docs/specs/order-export.md',
    phase: 'stage0',
    status: 'running',
    stage: 'stage-0-disambiguate',
    approvalRef: `trusted:docs/specs/order-export.md@${SPEC_SHA}`,
    now: '2027-01-01T00:00:00.000Z',
    ...(overrides ?? {}),
  };
}

export async function createUiFixture(
  overrides?: Partial<CreateUiRunStateInput>,
): Promise<{ repoRoot: string; stateDir: string; scope: string; runId: string }> {
  const repoRoot = await makeUiTempDir();
  const seed = seedUiRun(overrides);
  await createUiRunState({
    repoRoot,
    stateDir: UI_STATE_DIR,
    scope: UI_SCOPE,
    seed,
  });
  return {
    repoRoot,
    stateDir: UI_STATE_DIR,
    scope: UI_SCOPE,
    runId: seed.runId,
  };
}

export async function writeFixtureSpec(repoRoot: string, body?: string): Promise<string> {
  const specPath = path.join(repoRoot, 'docs', 'specs', 'order-export.md');
  await mkdir(path.dirname(specPath), { recursive: true });
  await writeFile(
    specPath,
    body ?? '# Order Export\n\n## Acceptance Criteria\n- AC-1: Export CSV\n- AC-2: Escape commas\n',
    'utf8',
  );
  return specPath;
}

export async function sha256File(filePath: string): Promise<string> {
  return createHash('sha256').update(await readFile(filePath)).digest('hex');
}

export async function createUiFixtureWithSpec(
  overrides?: Partial<CreateUiRunStateInput>,
  specBody?: string,
): Promise<{ repoRoot: string; stateDir: string; scope: string; runId: string; specSha256: string }> {
  const repoRoot = await makeUiTempDir();
  const specPath = await writeFixtureSpec(repoRoot, specBody);
  const specSha256 = await sha256File(specPath);
  const seed = seedUiRun({
    specDigest: { path: 'docs/specs/order-export.md', sha256: specSha256 },
    approvalRef: `trusted:docs/specs/order-export.md@${specSha256}`,
    ...(overrides ?? {}),
  });
  await createUiRunState({
    repoRoot,
    stateDir: UI_STATE_DIR,
    scope: UI_SCOPE,
    seed,
  });
  return {
    repoRoot,
    stateDir: UI_STATE_DIR,
    scope: UI_SCOPE,
    runId: seed.runId,
    specSha256,
  };
}

export async function expectUiError(
  promise: Promise<unknown>,
  reasonCode: string,
  exitCode: number,
): Promise<UiProtocolError> {
  try {
    await promise;
    throw new Error(`expected UiProtocolError(${reasonCode})`);
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    const uiErr = err as UiProtocolError;
    expect(uiErr.reasonCode).toBe(reasonCode);
    expect(uiErr.exitCode).toBe(exitCode);
    return uiErr;
  }
}
