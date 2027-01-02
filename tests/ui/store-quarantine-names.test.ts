import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseUiQuarantineMarkerName,
  uiIdDigest,
  uiOpFilePath,
  uiOpQuarantineMarkerPath,
  uiQuarantineDir,
  uiRunFilePath,
  uiRunQuarantineMarkerPath,
} from '../../src/ui/scope.js';
import {
  atomicWriteJson,
  beginUiOp,
  buildAtomicTempFileName,
  buildQuarantineFileName,
  computeUiOpInputHash,
  createUiRunState,
  listQuarantineMarkers,
  listUiOps,
} from '../../src/ui/store.js';

const SCOPE = 's-0123456789abcdef';
const STATE_DIR = '.copilot-deliver/state';
const MAX_FILENAME_BYTES = 255;
const LONG_RUN = `run-${'a'.repeat(124)}`;
const LONG_OP = `op-${'b'.repeat(125)}`;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-ui-marker-names-'));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

function seed(runId: string) {
  return {
    runId,
    slug: 'order-export',
    input: `docs/specs/${runId}.md`,
    origin: 'ui_trusted' as const,
    specDigest: { path: `docs/specs/${runId}.md`, sha256: 'a'.repeat(64) },
    now: '2027-01-01T00:00:00.000Z',
  };
}

function bytes(name: string): number {
  return Buffer.byteLength(name, 'utf8');
}

describe('quarantine marker names stay inside the filesystem limit', () => {
  it('keeps every derived file name under 255 bytes for 128-char ids', () => {
    const repoRoot = path.resolve('/repo');
    const stateDir = '.copilot-deliver/state';

    expect(LONG_RUN).toHaveLength(128);
    expect(LONG_OP).toHaveLength(128);

    const runMarker = uiRunQuarantineMarkerPath(repoRoot, stateDir, SCOPE, LONG_RUN);
    const opMarker = uiOpQuarantineMarkerPath(repoRoot, stateDir, SCOPE, LONG_RUN, LONG_OP);

    expect(bytes(path.basename(runMarker))).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(bytes(path.basename(opMarker))).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(bytes(path.basename(uiRunFilePath(repoRoot, stateDir, SCOPE, LONG_RUN)))).toBeLessThanOrEqual(
      MAX_FILENAME_BYTES,
    );
    expect(
      bytes(path.basename(uiOpFilePath(repoRoot, stateDir, SCOPE, LONG_RUN, LONG_OP))),
    ).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(path.basename(runMarker)).not.toBe(path.basename(opMarker));
  });

  it('parses marker names back into their run and op digests', () => {
    const repoRoot = path.resolve('/repo');
    const stateDir = '.copilot-deliver/state';

    const runMarker = path.basename(
      uiRunQuarantineMarkerPath(repoRoot, stateDir, SCOPE, LONG_RUN),
    );
    const opMarker = path.basename(
      uiOpQuarantineMarkerPath(repoRoot, stateDir, SCOPE, LONG_RUN, LONG_OP),
    );

    expect(parseUiQuarantineMarkerName(runMarker)).toEqual({
      kind: 'run',
      runDigest: uiIdDigest(LONG_RUN),
    });
    expect(parseUiQuarantineMarkerName(opMarker)).toEqual({
      kind: 'op',
      runDigest: uiIdDigest(LONG_RUN),
      opDigest: uiIdDigest(LONG_OP),
    });
    expect(parseUiQuarantineMarkerName('not-a-marker.json')).toBeNull();
    expect(parseUiQuarantineMarkerName('op--abc.marker.json')).toBeNull();
  });

  it('never maps distinct run or op identities onto the same marker', () => {
    const repoRoot = path.resolve('/repo');
    const stateDir = '.copilot-deliver/state';
    const marker = (runId: string, opId: string) =>
      uiOpQuarantineMarkerPath(repoRoot, stateDir, SCOPE, runId, opId);

    expect(marker(LONG_RUN, LONG_OP)).toBe(marker(LONG_RUN, LONG_OP));
    expect(marker(LONG_RUN, LONG_OP)).not.toBe(marker(LONG_RUN, `op-${'b'.repeat(124)}c`));
    expect(marker(LONG_RUN, LONG_OP)).not.toBe(
      marker(`run-${'a'.repeat(123)}b`, LONG_OP),
    );
    expect(marker('run-a', 'op-b--op-c')).not.toBe(marker('run-a--op-b', 'op-c'));
    expect(marker('run-a.op-b', 'op-c')).not.toBe(marker('run-a', 'op-b.op-c'));
    expect(marker('run-a', 'op-b')).not.toBe(
      uiRunQuarantineMarkerPath(repoRoot, stateDir, SCOPE, 'run-a'),
    );
  });
});

describe('quarantine flow with 128-char ids', () => {
  it('isolates a corrupt op record and enumerates the marker and quarantined file', async () => {
    const repo = await makeTempDir();
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(LONG_RUN),
    });
    const context = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: LONG_RUN };
    const inputHash = computeUiOpInputHash({ action: 'recheck' });
    await beginUiOp({
      ...context,
      opId: LONG_OP,
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });
    await writeFile(uiOpFilePath(repo, STATE_DIR, SCOPE, LONG_RUN, LONG_OP), '{corrupt', 'utf8');

    await expect(listUiOps(context)).rejects.toMatchObject({ reasonCode: 'CORRUPT_RECORD' });
    await expect(listUiOps(context)).rejects.toMatchObject({
      reasonCode: 'QUARANTINED_RECORD',
    });

    const quarantineDir = uiQuarantineDir(repo, STATE_DIR, SCOPE);
    const markers = await listQuarantineMarkers(quarantineDir, { rootDir: repo });
    expect(markers).toHaveLength(1);
    const marker = markers[0];
    if (!marker) {
      throw new Error('expected a quarantine marker');
    }
    expect(bytes(path.basename(marker.markerPath))).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(marker.metadata).toMatchObject({ kind: 'op', runId: LONG_RUN, opId: LONG_OP });
    expect(path.basename(marker.markerPath)).toBe(
      path.basename(uiOpQuarantineMarkerPath(repo, STATE_DIR, SCOPE, LONG_RUN, LONG_OP)),
    );

    const entries = await readdir(quarantineDir);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(bytes(entry)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    }
    const quarantined = entries.filter((entry) => !entry.endsWith('.marker.json'));
    expect(quarantined).toHaveLength(1);
    expect(bytes(quarantined[0] ?? '')).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
  });

  it('keeps sibling runs and sibling ops isolated', async () => {
    const repo = await makeTempDir();
    const runA = `run-${'a'.repeat(124)}`;
    const runB = `run-${'c'.repeat(124)}`;
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(runA),
    });
    await createUiRunState({
      repoRoot: repo,
      stateDir: STATE_DIR,
      scope: SCOPE,
      seed: seed(runB),
    });
    const contextA = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: runA };
    const contextB = { repoRoot: repo, stateDir: STATE_DIR, scope: SCOPE, runId: runB };
    const inputHash = computeUiOpInputHash({ action: 'recheck' });
    await beginUiOp({
      ...contextA,
      opId: LONG_OP,
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });
    await beginUiOp({
      ...contextB,
      opId: LONG_OP,
      action: 'recheck',
      inputHash,
      expectedRev: 1,
    });
    await writeFile(uiOpFilePath(repo, STATE_DIR, SCOPE, runA, LONG_OP), '{corrupt', 'utf8');

    await expect(listUiOps(contextA)).rejects.toMatchObject({ reasonCode: 'CORRUPT_RECORD' });
    await expect(listUiOps(contextA)).rejects.toMatchObject({
      reasonCode: 'QUARANTINED_RECORD',
    });
    expect((await listUiOps(contextB)).map((op) => op.opId)).toEqual([LONG_OP]);
    await expect(listUiOps(contextB)).resolves.toHaveLength(1);

    const markers = await listQuarantineMarkers(
      uiQuarantineDir(repo, STATE_DIR, SCOPE),
      { rootDir: repo },
    );
    expect(markers).toHaveLength(1);
    expect(markers[0]?.metadata).toMatchObject({ kind: 'op', runId: runA, opId: LONG_OP });
  });
});

describe('quarantined copy names stay inside the filesystem limit', () => {
  it('keeps distinct copies apart and bounds a very long base name', () => {
    const first = buildQuarantineFileName(LONG_OP, '2027-01-01T00-00-00-000Z', 'aaaaaaaa');
    const second = buildQuarantineFileName(LONG_OP, '2027-01-01T00-00-00-000Z', 'bbbbbbbb');
    expect(first).not.toBe(second);
    expect(bytes(first)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(bytes(second)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);

    const longBase = 'q'.repeat(300);
    const bounded = buildQuarantineFileName(longBase, '2027-01-01T00-00-00-000Z', 'aaaaaaaa');
    expect(bytes(bounded)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(bounded).not.toContain(longBase);
    expect(bounded).not.toBe(buildQuarantineFileName(longBase, '2027-01-01T00-00-00-000Z', 'bbbbbbbb'));
  });
});

describe('temporary file names stay inside the filesystem limit', () => {
  it('bounds the temp name used for long record names', () => {
    const dir = path.resolve('/repo/state');
    const target = path.join(dir, `${'x'.repeat(128)}.json`);
    const tempName = buildAtomicTempFileName(target);
    expect(bytes(tempName)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(tempName.startsWith('.tmp-')).toBe(true);
  });

  it('gives every atomic temp file a distinct name', () => {
    const target = path.join(path.resolve('/repo/state'), `${'z'.repeat(128)}.json`);
    const names = new Set(
      Array.from({ length: 5 }, () => buildAtomicTempFileName(target)),
    );
    expect(names.size).toBe(5);
    for (const name of names) {
      expect(bytes(name)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    }
  });

  it('writes a long-named record atomically without leaving temp files behind', async () => {
    const repo = await makeTempDir();
    const dir = path.join(repo, 'state');
    const target = path.join(dir, `${'y'.repeat(128)}.json`);
    await atomicWriteJson(target, { ok: true }, { rootDir: repo, label: 'long record' });
    const entries = await readdir(dir);
    expect(entries).toEqual([`${'y'.repeat(128)}.json`]);
    for (const entry of entries) {
      expect(bytes(entry)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    }
  });
});
