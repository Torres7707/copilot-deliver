import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkUpgradeAssets, isBlockingUpgradeHazard } from '../../src/init/flow-hazards.js';
import { normalizeManagedRelPath, sha256Text } from '../../src/init/flow-safety.js';
import { runInit } from '../../src/init/index.js';
import { buildGrillSpecSkill } from '../../src/init/templates.js';
import type { ManagedTemplateFile } from '../../src/init/templates.js';
import {
  ROLLBACK_MANIFEST_REL,
  loadRollbackManifest,
  runRollback,
  runUpgrade,
  type RollbackEntry,
} from '../../src/init/upgrade.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-upgrade-safety-')));
  tempDirs.push(dir);
  return dir;
}

async function writeAt(cwd: string, relPath: string, content: string): Promise<void> {
  const full = path.join(cwd, relPath);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

async function collectFiles(cwd: string, dir = cwd): Promise<string[]> {
  const collected: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectFiles(cwd, full)));
    } else if (entry.isFile()) {
      collected.push(path.relative(cwd, full).split(path.sep).join('/'));
    }
  }
  return collected.sort();
}

async function snapshotFiles(cwd: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for (const relPath of await collectFiles(cwd)) {
    snapshot[relPath] = await readFile(path.join(cwd, relPath), 'utf8');
  }
  return snapshot;
}

/** Minimal non-blocking 0.1.2 project: custom stop hook, no v0.2.0 assets yet. */
async function seedLegacy(cwd: string): Promise<void> {
  await writeFile(
    path.join(cwd, 'package.json'),
    JSON.stringify({ name: 'safety-app', devDependencies: { copilotDeliver: '0.1.2' } }),
    'utf8',
  );
  await writeAt(
    cwd,
    '.github/hooks/hooks.json',
    `${JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [{ type: 'command', command: 'pnpm exec copilot-deliver hook-pre-tool' }],
          stop: [{ type: 'command', command: 'node ./scripts/dev-hooks.mjs stop-signal' }],
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(cwd, '.gitignore'), 'node_modules/\n', 'utf8');
}

async function expectRollbackManifestMissing(cwd: string): Promise<void> {
  expect(await readFile(path.join(cwd, ROLLBACK_MANIFEST_REL), 'utf8').catch(() => null)).toBeNull();
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('BR1 blocking upgrade hazards', () => {
  async function expectBlocked(
    seed: (cwd: string) => Promise<void>,
    expectedKind: string,
  ): Promise<void> {
    const cwd = await makeTempDir();
    await seedLegacy(cwd);
    await seed(cwd);
    const before = await snapshotFiles(cwd);

    const plan = await runUpgrade({ cwd, yes: true, dryRun: true });
    expect(plan.dryRun).toBe(true);
    expect(plan.plan.blockingHazards.map((issue) => issue.kind)).toContain(expectedKind);

    const upgrade = await runUpgrade({ cwd, yes: true });
    expect(upgrade.ok).toBe(false);
    expect(upgrade.dryRun).toBe(false);
    expect(upgrade.writtenFiles).toEqual([]);
    expect(upgrade.rollback).toBeNull();
    expect(upgrade.plan.blockingHazards.map((issue) => issue.kind)).toContain(expectedKind);
    expect(await snapshotFiles(cwd)).toEqual(before);
    await expectRollbackManifestMissing(cwd);

    const init = await runInit({ cwd, upgrade: true, yes: true });
    expect(init.ok).toBe(false);
    expect(init.writtenFiles).toEqual([]);
    expect(await snapshotFiles(cwd)).toEqual(before);
    await expectRollbackManifestMissing(cwd);
  }

  it('refuses overbroad terminal auto-approve even with --yes', async () => {
    await expectBlocked(async (cwd) => {
      await writeAt(
        cwd,
        '.vscode/settings.json',
        JSON.stringify({ 'chat.tools.terminal.autoApprove': { 'rm -rf': true } }),
      );
    }, 'overbroad-allow');
  });

  it('refuses a legacy model-less handoff even with --yes', async () => {
    await expectBlocked(async (cwd) => {
      await writeAt(
        cwd,
        '.github/agents/deliver.agent.md',
        '---\nname: deliver\ndescription: old\nhandoffs:\n  - label: x\n    agent: deliver-verifier\n    send: false\n---\n# stale\n',
      );
    }, 'model-less-handoff');
  });

  it('refuses a pinned model in the verifier agent even with --yes', async () => {
    await expectBlocked(async (cwd) => {
      await writeAt(
        cwd,
        '.github/agents/deliver-verifier.agent.md',
        '---\nname: deliver-verifier\nmodel: vendor/model-2\n---\n# old verifier\n',
      );
    }, 'model-less-handoff');
  });

  it('refuses an unsupported hooks.json version even with --yes', async () => {
    await expectBlocked(async (cwd) => {
      await writeAt(
        cwd,
        '.github/hooks/hooks.json',
        JSON.stringify({
          version: 2,
          hooks: {
            preToolUse: [{ type: 'command', command: 'pnpm exec copilot-deliver hook-pre-tool' }],
            stop: [{ type: 'command', command: 'node ./scripts/dev-hooks.mjs stop-signal' }],
          },
        }),
      );
    }, 'mixed-version');
  });

  it('refuses partial official v0.2.0 assets even with --yes', async () => {
    await expectBlocked(async (cwd) => {
      await writeAt(
        cwd,
        '.github/skills/grill-spec/SKILL.md',
        buildGrillSpecSkill().content,
      );
    }, 'mixed-assets');
  });

  it('keeps normal 0.1.2 baseline hazards informational and upgrades ok', async () => {
    const cwd = await makeTempDir();
    await seedLegacy(cwd);
    const customGrill = '---\nname: grill-spec\ndescription: team-owned interview flow\n---\n# Team Grill\n';
    await writeAt(cwd, '.github/skills/grill-spec/SKILL.md', customGrill);
    await writeAt(
      cwd,
      '.vscode/settings.json',
      JSON.stringify({ 'chat.tools.terminal.autoApprove': { 'pnpm test': true } }),
    );

    const issues = await checkUpgradeAssets(cwd);
    expect(issues.some((issue) => issue.kind === 'legacy-stop')).toBe(true);
    expect(issues.some((issue) => issue.kind === 'custom-skill')).toBe(true);
    expect(issues.some((issue) => issue.kind === 'mixed-assets')).toBe(true);
    expect(issues.filter(isBlockingUpgradeHazard)).toEqual([]);

    const result = await runUpgrade({ cwd, yes: true });
    expect(result.ok).toBe(true);
    expect(result.plan.blockingHazards).toEqual([]);
    expect(result.writtenFiles).not.toContain('.github/skills/grill-spec/SKILL.md');
    expect(await readFile(path.join(cwd, '.github/skills/grill-spec/SKILL.md'), 'utf8')).toBe(
      customGrill,
    );
  });
});

describe('BR2 fail-closed create rollback entries', () => {
  const target = '.github/skills/grill-spec/SKILL.md';
  const existing = 'existing team skill bytes\n';
  const upgraded = 'upgraded skill bytes\n';
  const upgradedSha = sha256Text(upgraded);

  const cases: Array<{ name: string; entry: RollbackEntry }> = [
    {
      name: 'missing afterContent and afterSha256',
      entry: { path: target, action: 'create', reason: 'create' },
    },
    {
      name: 'missing afterContent with a hash',
      entry: { path: target, action: 'create', reason: 'create', afterSha256: upgradedSha },
    },
    {
      name: 'missing afterSha256 with content',
      entry: { path: target, action: 'create', reason: 'create', afterContent: upgraded },
    },
    {
      name: 'mismatched afterSha256',
      entry: {
        path: target,
        action: 'create',
        reason: 'create',
        afterContent: upgraded,
        afterSha256: sha256Text('other bytes\n'),
      },
    },
  ];

  for (const testCase of cases) {
    it(`rejects a create entry with ${testCase.name} and preserves the file`, async () => {
      const cwd = await makeTempDir();
      await writeAt(cwd, target, existing);
      await writeAt(
        cwd,
        ROLLBACK_MANIFEST_REL,
        JSON.stringify({ version: 2, entries: [testCase.entry] }),
      );

      expect(await loadRollbackManifest(cwd)).toBeNull();
      const outcome = await runRollback(cwd, { entries: [testCase.entry] });
      expect(outcome.ok).toBe(false);
      expect(outcome.rolledBack).toBe(false);
      expect(outcome.changedFiles).toEqual([]);
      expect(await readFile(path.join(cwd, target), 'utf8')).toBe(existing);
    });
  }
});

describe('BR3 POSIX rollback manifest path', () => {
  it('uses a POSIX-only relative path accepted by normalizeManagedRelPath', () => {
    expect(ROLLBACK_MANIFEST_REL).toBe('.copilot-deliver/upgrade-rollback.json');
    expect(ROLLBACK_MANIFEST_REL.includes('\\')).toBe(false);
    expect(normalizeManagedRelPath(ROLLBACK_MANIFEST_REL)).toBe(ROLLBACK_MANIFEST_REL);
  });
});

describe('NB6 template type export', () => {
  it('re-exports ManagedTemplateFile from templates.ts', () => {
    const file: ManagedTemplateFile = {
      path: '.github/skills/grill-spec/SKILL.md',
      content: 'body\n',
      executable: false,
    };
    expect(file.path).toBe('.github/skills/grill-spec/SKILL.md');
    expect(file.content).toBe('body\n');
  });
});
