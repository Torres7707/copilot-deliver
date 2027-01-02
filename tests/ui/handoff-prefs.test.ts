/**
 * T14 handoff prefs: user-side model preferences live under HOME only and must never be
 * written into (or read from) a project. These tests isolate HOME with temp directories;
 * the real project tree is never written to and is only used as a read-only reference.
 */
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  HANDOFF_AGENT,
  HANDOFF_PREFS_FILE_VERSION,
  HANDOFF_PREFS_RELATIVE_PATH,
  createExclusiveTempFile,
  readHandoffPrefs,
  saveHandoffPrefs,
  type HandoffPrefs,
} from '../../src/ui/handoff.js';

const WORKTREE_KEY = 'w-0123456789abcdef';

function prefs(): HandoffPrefs {
  return {
    version: HANDOFF_PREFS_FILE_VERSION,
    projects: { [WORKTREE_KEY]: { handoff: { agent: HANDOFF_AGENT, model: 'Vendor-B/Model-2' } } },
  };
}

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  // Only the temp HOME/project dirs are removed; nothing outside them is touched.
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function expectPrefsError(fn: () => Promise<unknown>, reasonCode: string): Promise<void> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UiProtocolError);
    expect((err as UiProtocolError).reasonCode).toBe(reasonCode);
    return;
  }
  throw new Error(`Expected UiProtocolError(${reasonCode}) but no error was thrown`);
}

describe('T14 handoff prefs: user-side state never leaks into the project', () => {
  it('writes preferences only under the isolated HOME and leaves the project untouched', async () => {
    const home = await tempDir('t14-prefs-home-');
    const project = await tempDir('t14-prefs-project-');
    await mkdir(path.join(project, '.git'));
    const env = { HOME: home };
    const file = await saveHandoffPrefs(prefs(), { env, homeDir: home, repoRoot: project });
    expect(file).toBe(path.join(home, HANDOFF_PREFS_RELATIVE_PATH));
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(prefs());
    expect(await readHandoffPrefs({ env, homeDir: home, repoRoot: project })).toEqual(prefs());
    // The project tree never receives user-side preferences, and no temp file is left behind.
    expect(await readdir(project)).toEqual(['.git']);
    expect(await readdir(path.join(home, '.copilot-deliver'))).toEqual(['ui-prefs.json']);
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
  });

  it('refuses to write preferences into the project even without an explicit repoRoot', async () => {
    const project = await tempDir('t14-prefs-project-');
    await mkdir(path.join(project, '.git'));
    const home = path.join(project, 'home');
    await mkdir(home);
    await expectPrefsError(() => saveHandoffPrefs(prefs(), { homeDir: home, cwd: project }), 'POLICY_FORBIDDEN_FIELD');
    expect(await readdir(home)).toEqual([]);
    expect(await readdir(project)).toEqual(['.git', 'home']);
  });

  it('refuses a .copilot-deliver symlink whose parent chain points into the project', async () => {
    const home = await tempDir('t14-prefs-home-');
    const project = await tempDir('t14-prefs-project-');
    const inside = path.join(project, '.copilot-deliver');
    await mkdir(inside);
    await symlink(inside, path.join(home, '.copilot-deliver'));
    const env = { HOME: home };
    // The prefs file does not exist yet: the parent chain alone must already be refused.
    await expectPrefsError(
      () => saveHandoffPrefs(prefs(), { env, homeDir: home, repoRoot: project }),
      'POLICY_FORBIDDEN_FIELD',
    );
    expect(await readdir(inside)).toEqual([]);

    // A project-controlled prefs file behind that symlink is never read as user-side state.
    await writeFile(path.join(inside, 'ui-prefs.json'), JSON.stringify(prefs()), 'utf8');
    expect(await readHandoffPrefs({ env, homeDir: home, repoRoot: project })).toBeNull();
  });

  it('refuses a .copilot-deliver symlink that points outside the project', async () => {
    const home = await tempDir('t14-prefs-home-');
    const outside = await tempDir('t14-prefs-outside-');
    await symlink(outside, path.join(home, '.copilot-deliver'));
    await expectPrefsError(() => saveHandoffPrefs(prefs(), { homeDir: home }), 'UNSAFE_PATH');
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a hard-linked prefs file instead of reading or overwriting the shared inode', async () => {
    const home = await tempDir('t14-prefs-home-');
    const project = await tempDir('t14-prefs-project-');
    const dir = path.join(home, '.copilot-deliver');
    await mkdir(dir);
    const shared = path.join(project, 'shared.json');
    await writeFile(shared, JSON.stringify(prefs()), 'utf8');
    await link(shared, path.join(dir, 'ui-prefs.json'));
    const env = { HOME: home };
    expect(await readHandoffPrefs({ env, homeDir: home })).toBeNull();
    await expectPrefsError(() => saveHandoffPrefs(prefs(), { env, homeDir: home }), 'UNSAFE_PATH');
    expect(await readFile(shared, 'utf8')).toBe(JSON.stringify(prefs()));
  });

  it('creates the temp file exclusively and never clobbers an existing path', async () => {
    const dir = await tempDir('t14-prefs-temp-');
    const target = path.join(dir, 'prefs.tmp');
    await writeFile(target, 'ORIGINAL', 'utf8');
    await expect(createExclusiveTempFile(target, 'REPLACEMENT')).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('ORIGINAL');

    const linkPath = path.join(dir, 'linked.tmp');
    const linked = path.join(dir, 'linked-target.json');
    await writeFile(linked, 'ORIGINAL', 'utf8');
    await symlink(linked, linkPath);
    await expect(createExclusiveTempFile(linkPath, 'REPLACEMENT')).rejects.toThrow();
    expect(await readFile(linked, 'utf8')).toBe('ORIGINAL');
  });

  it('cleans up the temp file when the atomic write fails', async () => {
    const home = await tempDir('t14-prefs-home-');
    const dir = path.join(home, '.copilot-deliver');
    await mkdir(dir);
    // A directory at the prefs path makes the atomic rename fail after the temp file exists.
    await mkdir(path.join(dir, 'ui-prefs.json'));
    await expectPrefsError(() => saveHandoffPrefs(prefs(), { homeDir: home }), 'UNSAFE_PATH');
    expect(await readdir(dir)).toEqual(['ui-prefs.json']);
  });
});
