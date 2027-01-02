import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  DEFAULT_IPC_EXCLUSIONS,
  PROTECTED_ASSETS,
  compareReviewSnapshots,
  normalizeSnapshotRelativePath,
  resolveReadOnlyFromSnapshots,
  takeReviewSnapshot,
  type ReviewSnapshot,
} from '../../src/ui/review-snapshot.js';

const runner = new NodeCommandRunner();
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(prefix = 'copilot-deliver-review-snapshot-'): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await runner.run('git', ['-C', root, ...args]);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function makeRepo(): Promise<string> {
  const root = await makeTempDir();
  await git(root, ['init', '-q']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test']);
  await writeFile(path.join(root, '.gitignore'), '.copilot-deliver/\n.env\n*.pem\n', 'utf8');
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'docs', 'spec.md'), '# Order export\n', 'utf8');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-q', '-m', 'init']);
  return root;
}

async function writeRel(root: string, rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content, 'utf8');
}

describe('T12 review snapshot: scope, ignored/protected, IPC and safety boundaries', () => {
  it('captures HEAD, index, worktree, ignored artifacts and protected assets', async () => {
    const root = await makeRepo();
    await writeRel(root, '.github/copilot-deliver/trusted-specs.json', '{"version":1,"specs":[]}\n');
    await writeRel(root, '.github/CODEOWNERS', '* @maintainers\n');
    await writeRel(
      root,
      '.copilot-deliver/state/ui-v1/s-0123456789abcdef/run-1.json',
      '{"runId":"run-1"}\n',
    );
    await writeRel(root, '.copilot-deliver/evidence/ui-v1/round-1/report.md', 'deterministic pass\n');

    const snap = await takeReviewSnapshot({ repoRoot: root });
    expect(snap.head).toMatch(/^[0-9a-f]{40}$/);
    expect(snap.indexDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(snap.worktreeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(snap.incomplete).toBe(false);
    expect(snap.exclusions).toEqual([{ path: '.git', reason: 'sensitive' }]);

    const worktreePaths = snap.worktree.map((entry) => entry.path);
    expect(worktreePaths).toContain('docs/spec.md');
    expect(snap.worktree.find((entry) => entry.path === 'docs/spec.md')?.sha256).toMatch(
      /^[0-9a-f]{64}$/,
    );

    const ignoredPaths = snap.ignored.map((entry) => entry.path);
    expect(ignoredPaths).toContain('.copilot-deliver/state/ui-v1/s-0123456789abcdef/run-1.json');
    expect(ignoredPaths).toContain('.copilot-deliver/evidence/ui-v1/round-1/report.md');
    expect(snap.ignored.every((entry) => entry.sha256 !== undefined)).toBe(true);

    expect(PROTECTED_ASSETS).toContain('.github/CODEOWNERS');
    expect(PROTECTED_ASSETS).toContain('.github/copilot-deliver/trusted-specs.json');
    const protectedPaths = snap.protected.map((entry) => entry.path);
    expect(protectedPaths).toContain('.gitignore');
    expect(protectedPaths).toContain('.github/copilot-deliver/trusted-specs.json');
    expect(protectedPaths).toContain('.github/CODEOWNERS');
    expect(snap.protected.find((entry) => entry.path === '.github/CODEOWNERS')?.sha256).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('excludes IPC paths and lists every exclusion explicitly', async () => {
    const root = await makeRepo();
    await writeRel(root, '.copilot-deliver/ipc/request.json', '{"op":"step"}');
    await writeRel(root, '.copilot-deliver/state/ui-v1/s-0123456789abcdef/run-1/ops/pending/op-1.json', '{}');
    await writeRel(root, '.copilot-deliver/state/ui-v1/s-0123456789abcdef/ipc/notify', 'ping');
    await writeRel(root, '.copilot-deliver/custom-channel/message', 'ipc');
    await writeRel(root, '.copilot-deliver/pipe.sock', 'ipc-socket-placeholder');

    expect(DEFAULT_IPC_EXCLUSIONS.length).toBeGreaterThan(0);
    const snap = await takeReviewSnapshot({
      repoRoot: root,
      ipcExclusions: ['.copilot-deliver/custom-channel'],
    });
    const ipcPaths = snap.exclusions.filter((entry) => entry.reason === 'ipc').map((e) => e.path);
    expect(ipcPaths).toContain('.copilot-deliver/ipc/request.json');
    expect(ipcPaths).toContain('.copilot-deliver/state/ui-v1/s-0123456789abcdef/ipc/notify');
    expect(ipcPaths).toContain('.copilot-deliver/state/ui-v1/s-0123456789abcdef/run-1/ops/pending/op-1.json');
    expect(ipcPaths).toContain('.copilot-deliver/custom-channel/message');
    expect(ipcPaths).toContain('.copilot-deliver/pipe.sock');
    const allEntries = [...snap.worktree, ...snap.ignored, ...snap.protected];
    expect(allEntries.some((entry) => entry.path.includes('ipc'))).toBe(false);
    expect(allEntries.some((entry) => entry.path.includes('pipe.sock'))).toBe(false);
    expect(snap.incomplete).toBe(false);
  });

  it('never reads secrets, private config, symlinks escaping root, or hardlinks', async () => {
    const root = await makeRepo();
    const outside = await makeTempDir('copilot-deliver-private-');
    await writeFile(path.join(outside, 'private-session.db'), 'SECRET-PRIVATE-SESSION', 'utf8');
    await writeFile(path.join(outside, 'ui-prefs.json'), '{"model":"private"}', 'utf8');

    await writeRel(root, '.env', 'SECRET_ENV=1\n');
    await writeRel(root, 'certs/server.pem', 'SECRET-KEY');
    await writeRel(root, '.copilot-deliver/ui-prefs.json', '{"model":"secret"}');
    await writeRel(root, '.ssh/id_rsa', 'SECRET-ID-RSA');
    await writeRel(root, 'sessions/chat.db', 'SECRET-CHAT-SESSION');
    await writeRel(root, 'shared/origin.txt', 'SHARED-CONTENT');
    await link(
      path.join(root, 'shared', 'origin.txt'),
      path.join(root, 'shared', 'hardlink.txt'),
    );
    await mkdir(path.join(root, 'links'), { recursive: true });
    await symlink(path.join(outside, 'private-session.db'), path.join(root, 'links', 'escape.db'));
    await symlink(path.join(outside), path.join(root, 'links', 'outside-dir'));

    const snap = await takeReviewSnapshot({ repoRoot: root });
    const sensitivePaths = snap.exclusions
      .filter((entry) => entry.reason === 'sensitive')
      .map((entry) => entry.path);
    expect(sensitivePaths).toContain('.env');
    expect(sensitivePaths).toContain('certs/server.pem');
    expect(sensitivePaths).toContain('.copilot-deliver/ui-prefs.json');
    expect(sensitivePaths).toContain('.ssh');
    expect(sensitivePaths).toContain('sessions');
    expect(sensitivePaths).toContain('.git');

    const linkPaths = snap.exclusions.filter((entry) => entry.reason === 'link').map((e) => e.path);
    expect(linkPaths).toContain('links/escape.db');
    expect(linkPaths).toContain('links/outside-dir');
    expect(linkPaths).toContain('shared/hardlink.txt');

    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('SECRET_ENV');
    expect(serialized).not.toContain('SECRET-KEY');
    expect(serialized).not.toContain('SECRET-ID-RSA');
    expect(serialized).not.toContain('SECRET-CHAT-SESSION');
    expect(serialized).not.toContain('SECRET-PRIVATE-SESSION');
    expect(serialized).not.toContain('SHARED-CONTENT');
    expect(snap.incomplete).toBe(true);
  });

  it('records oversized files without reading content and enforces entry limits', async () => {
    const root = await makeRepo();
    const big = Buffer.alloc(2048, 0x41).toString('utf8');
    await writeRel(root, 'artifacts/large.log', big);
    const snap = await takeReviewSnapshot({ repoRoot: root, maxFileBytes: 128 });
    const large = snap.worktree.find((entry) => entry.path === 'artifacts/large.log');
    expect(large?.kind).toBe('too_large');
    expect(large?.size).toBe(2048);
    expect(large?.sha256).toBeUndefined();
    expect(snap.exclusions.some((e) => e.reason === 'too_large' && e.path === 'artifacts/large.log')).toBe(true);
    expect(snap.incomplete).toBe(true);
    expect(JSON.stringify(snap)).not.toContain(big);
  });

  it('rejects unsafe relative paths before touching the filesystem', () => {
    expect(normalizeSnapshotRelativePath('docs/spec.md')).toBe('docs/spec.md');
    expect(normalizeSnapshotRelativePath('../outside')).toBeNull();
    expect(normalizeSnapshotRelativePath('/etc/passwd')).toBeNull();
    expect(normalizeSnapshotRelativePath('a/../../b')).toBeNull();
    expect(normalizeSnapshotRelativePath('a\\b')).toBeNull();
    expect(normalizeSnapshotRelativePath('a\0b')).toBeNull();
    expect(normalizeSnapshotRelativePath('a/./b')).toBe('a/b');
  });
});

describe('T12 review snapshot: before/after comparison and read-only dimension', () => {
  async function baseSnapshot(root: string): Promise<ReviewSnapshot> {
    await writeRel(root, '.copilot-deliver/state/run.json', '{"ok":true}\n');
    await writeRel(root, '.github/CODEOWNERS', '* @maintainers\n');
    return takeReviewSnapshot({ repoRoot: root });
  }

  it('detects hidden ignored, protected, index and HEAD changes', async () => {
    const root = await makeRepo();
    const before = await baseSnapshot(root);
    const afterEqual = await takeReviewSnapshot({ repoRoot: root });
    const equalResult = compareReviewSnapshots(before, afterEqual);
    expect(equalResult.equal).toBe(true);
    expect(equalResult.readOnly).toBe('unknown');
    expect(equalResult.worktreeChanges).toEqual([]);
    expect(equalResult.ignoredChanges).toEqual([]);
    expect(equalResult.protectedChanges).toEqual([]);

    await writeRel(root, '.copilot-deliver/state/run.json', '{"ok":false}\n');
    await writeRel(root, '.github/CODEOWNERS', '* @other\n');
    const afterHidden = await takeReviewSnapshot({ repoRoot: root });
    const hiddenResult = compareReviewSnapshots(before, afterHidden);
    expect(hiddenResult.equal).toBe(false);
    expect(hiddenResult.readOnly).toBe('unknown');
    expect(hiddenResult.ignoredChanges.map((c) => c.path)).toContain(
      '.copilot-deliver/state/run.json',
    );
    expect(hiddenResult.protectedChanges.map((c) => c.path)).toContain('.github/CODEOWNERS');

    await writeRel(root, 'docs/extra.md', 'new worktree file\n');
    await git(root, ['add', 'docs/extra.md']);
    await git(root, ['commit', '-q', '-m', 'extra']);
    const afterCommit = await takeReviewSnapshot({ repoRoot: root });
    const commitResult = compareReviewSnapshots(before, afterCommit);
    expect(commitResult.equal).toBe(false);
    expect(commitResult.headChanged).toBe(true);
    expect(commitResult.indexChanged).toBe(true);
    expect(commitResult.readOnly).toBe('unknown');
  });

  it('never yields verified read-only from an incomplete snapshot or under P2 BLOCKED', async () => {
    const root = await makeRepo();
    await writeRel(root, 'links/secret', 'hidden');
    await symlink(path.join(root, 'docs', 'spec.md'), path.join(root, 'links', 'spec-link'));
    const incomplete = await takeReviewSnapshot({ repoRoot: root });
    expect(incomplete.incomplete).toBe(true);
    const same = await takeReviewSnapshot({ repoRoot: root });
    expect(compareReviewSnapshots(incomplete, same).readOnly).toBe('unknown');

    const cleanRoot = await makeRepo();
    const clean = await takeReviewSnapshot({ repoRoot: cleanRoot });
    const cleanResult = compareReviewSnapshots(clean, clean);
    expect(cleanResult.equal).toBe(true);
    expect(cleanResult.readOnly).toBe('unknown');
    expect(resolveReadOnlyFromSnapshots(clean, clean)).toBe('unknown');
  });

  it('ignores any forged switch passed to the public snapshot API', async () => {
    const root = await makeRepo();
    const clean = await takeReviewSnapshot({ repoRoot: root });
    expect(resolveReadOnlyFromSnapshots(clean, clean, { adapterEnabled: true })).toBe('unknown');
    expect(
      resolveReadOnlyFromSnapshots(clean, clean, { adapterEnabled: true, verified: true } as never),
    ).toBe('unknown');
    const forged = { ...compareReviewSnapshots(clean, clean) } as Record<string, unknown>;
    forged.adapterEnabled = true;
    expect(forged.readOnly).toBe('unknown');
    expect(resolveReadOnlyFromSnapshots(clean, clean)).toBe('unknown');
  });

  it('keeps readOnly unknown even after a transient modification is restored', async () => {
    const root = await makeRepo();
    const before = await baseSnapshot(root);
    await writeRel(root, '.copilot-deliver/state/run.json', '{"ok":false}\n');
    const mid = await takeReviewSnapshot({ repoRoot: root });
    const changed = compareReviewSnapshots(before, mid);
    expect(changed.equal).toBe(false);
    expect(changed.readOnly).toBe('unknown');
    expect(changed.ignoredChanges.map((c) => c.path)).toContain(
      '.copilot-deliver/state/run.json',
    );

    await writeRel(root, '.copilot-deliver/state/run.json', '{"ok":true}\n');
    const restored = await takeReviewSnapshot({ repoRoot: root });
    const restoredResult = compareReviewSnapshots(before, restored);
    expect(restoredResult.equal).toBe(true);
    expect(restoredResult.readOnly).toBe('unknown');
    expect(restoredResult.ignoredChanges).toEqual([]);
  });

  it('throws UiProtocolError when the repo root does not exist', async () => {
    const root = await makeRepo();
    const missing = path.join(root, 'does-not-exist');
    await expect(takeReviewSnapshot({ repoRoot: missing })).rejects.toThrow(UiProtocolError);
    const content = await readFile(path.join(root, 'docs', 'spec.md'), 'utf8');
    expect(content).toContain('Order export');
  });
});
