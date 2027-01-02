import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { checkUpgradeAssets } from '../../src/init/flow-copy.js';
import { mergeManagedHooks } from '../../src/init/flow-hooks.js';
import {
  loadRollbackManifest,
  planUpgrade,
  renderUpgradePreview,
  runRollback,
  runUpgrade,
} from '../../src/init/upgrade.js';
import { runInit } from '../../src/init/index.js';
import {
  buildHooksConfig,
  buildManagedFiles,
  UPGRADE_SOURCES_VERSION,
} from '../../src/init/templates.js';
import type { DetectedProject } from '../../src/init/detect.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'copilot-deliver-upgrade-'): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

interface SeedOptions {
  hooks?: string[];
  skills?: Record<string, string>;
  config?: string;
  settings?: string;
  featureMap?: string;
  codeowners?: string;
  deliverAgent?: string;
  verifierAgent?: string;
}

async function seedProject(dir: string, opts: SeedOptions = {}): Promise<void> {
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'upgrade-app', devDependencies: { copilotDeliver: '0.1.2' } }),
    'utf8',
  );
  await mkdir(path.join(dir, '.github', 'hooks'), { recursive: true });
  await writeFile(
    path.join(dir, '.github', 'hooks', 'hooks.json'),
    `${JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [
            { type: 'command', command: 'node ./scripts/dev-hooks.mjs guard', timeoutSec: 15 },
            { type: 'command', command: 'node ./scripts/custom-hook.mjs', timeoutSec: 15 },
            { type: 'command', command: 'pnpm exec copilot-deliver hook-pre-tool', timeoutSec: 15 },
            ...(opts.hooks ?? []).map((command) => ({ type: 'command', command, timeoutSec: 15 })),
          ],
          stop: [
            {
              type: 'command',
              command: 'node ./scripts/dev-hooks.mjs stop-signal',
              timeoutSec: 15,
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  await writeFile(path.join(dir, '.gitignore'), 'node_modules/\ndist/\n', 'utf8');
  for (const [relPath, content] of Object.entries(opts.skills ?? {})) {
    await writeFile(path.join(dir, relPath), content, 'utf8').catch(async () => {
      await mkdir(path.dirname(path.join(dir, relPath)), { recursive: true });
      await writeFile(path.join(dir, relPath), content, 'utf8');
    });
  }
  if (opts.config !== undefined) {
    await writeFile(path.join(dir, '.copilot-deliver.json'), opts.config, 'utf8');
  }
  if (opts.settings !== undefined) {
    await mkdir(path.join(dir, '.vscode'), { recursive: true });
    await writeFile(path.join(dir, '.vscode', 'settings.json'), opts.settings, 'utf8');
  }
  if (opts.featureMap !== undefined) {
    await mkdir(path.join(dir, 'docs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', 'feature-map.md'), opts.featureMap, 'utf8');
  }
  if (opts.codeowners !== undefined) {
    await writeFile(path.join(dir, '.github', 'CODEOWNERS'), opts.codeowners, 'utf8');
  }
  if (opts.deliverAgent !== undefined) {
    await mkdir(path.join(dir, '.github', 'agents'), { recursive: true });
    await writeFile(
      path.join(dir, '.github', 'agents', 'deliver.agent.md'),
      opts.deliverAgent,
      'utf8',
    );
  }
  if (opts.verifierAgent !== undefined) {
    await mkdir(path.join(dir, '.github', 'agents'), { recursive: true });
    await writeFile(
      path.join(dir, '.github', 'agents', 'deliver-verifier.agent.md'),
      opts.verifierAgent,
      'utf8',
    );
  }
}

function neutralDetection(): DetectedProject {
  return {
    hasPackageJson: true,
    packageManager: 'npm' as const,
    monorepo: false,
    workspacePackages: [],
    commands: {},
    contract: { type: 'none' as const },
    unitTest: {
      runner: 'custom' as const,
      reportFormat: 'jest-json' as const,
      coverageFormat: 'istanbul-json-summary' as const,
      coverageThresholds: { lines: 80, branches: 75 },
    },
    warnings: [],
  };
}

async function readExisting(relPath: string, cwd: string): Promise<string | null> {
  try {
    return await readFile(path.join(cwd, relPath), 'utf8');
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function fileSha(relPath: string, cwd: string): Promise<string | null> {
  const bytes = await readExisting(relPath, cwd);
  return bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
}

const SNAPSHOT_PATHS = [
  ...buildManagedFiles(neutralDetection()).files.map((file) => file.path),
  '.vscode/settings.copilot-deliver.recommended.json',
];

async function snapshotProject(cwd: string): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  for (const relPath of SNAPSHOT_PATHS) {
    result[relPath] = await fileSha(relPath, cwd);
  }
  return result;
}

const CUSTOM_SKILL =
  '---\nname: deliver-spec-seams\ndescription: our earlier team version\n---\n# older team skill\n';

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await chmod(path.join(dir, 'docs'), 0o755).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('T16 upgrade preview and plan', () => {
  it('reports no actions for a project that already matches the current sources', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    await runUpgrade({ cwd, yes: true });

    const plan = await planUpgrade({ cwd });
    expect(plan.hasPackageJson).toBe(true);
    expect(plan.actions.filter((item) => item.action !== 'skip')).toEqual([]);
  });

  it('lists a diff for every file an old 0.1.2 install must update, including v0.2.0 assets', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const before = await snapshotProject(cwd);

    const plan = await planUpgrade({ cwd });
    const targets = plan.actions.map((item) => item.path);
    expect(targets).toEqual(
      expect.arrayContaining([
        '.copilot-deliver.json',
        '.github/copilot-instructions.md',
        '.github/instructions/deliver-protected.instructions.md',
        '.github/skills/grill-spec/SKILL.md',
        '.github/skills/deliver-spec-seams/SKILL.md',
        '.github/skills/deliver-implement-guard/SKILL.md',
        '.github/skills/deliver-pr-verifier/SKILL.md',
        '.github/skills/deliver/SKILL.md',
        '.github/agents/deliver.agent.md',
        '.github/agents/deliver-verifier.agent.md',
        '.github/prompts/deliver.prompt.md',
        '.github/prompts/deliver-verifier.prompt.md',
        '.github/hooks/hooks.json',
        '.github/CODEOWNERS',
        '.github/workflows/copilot-deliver-ci.yml',
        'docs/specs/_template.md',
        'docs/feature-map.md',
        'scripts/verify.sh',
      ]),
    );
    expect(targets).not.toContain('.github/agents/deliver-review.agent.md');
    expect(plan.warnings.join('\n')).toMatch(/no global VS Code setting/u);
    expect(plan.warnings.join('\n')).toMatch(/mixed assets/u);

    // The preview itself never writes.
    expect(await snapshotProject(cwd)).toEqual(before);
    const preview = renderUpgradePreview(plan);
    expect(preview).toMatch(/upgrade preview/u);
    expect(preview).toMatch(/0\.1\.2/u);
    expect(preview).toContain('.github/skills/grill-spec/SKILL.md');

    const dry = await runUpgrade({ cwd, yes: true, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.writtenFiles).toEqual([]);
    expect(await snapshotProject(cwd)).toEqual(before);
  });

  it('the second upgrade run plans no actions and leaves no diff (idempotent)', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);

    const first = await planUpgrade({ cwd });
    expect(first.actions.length).toBeGreaterThan(0);
    await runUpgrade({ cwd, yes: true, plan: first });
    const afterFirst = await snapshotProject(cwd);

    expect((await planUpgrade({ cwd })).actions.filter((a) => a.action !== 'skip')).toEqual([]);
    const second = await runUpgrade({ cwd, yes: true, plan: first });
    expect(second.writtenFiles).toEqual([]);
    expect(second.rollback?.entries).toEqual([]);
    expect(await snapshotProject(cwd)).toEqual(afterFirst);
  });

  it('preview output contains no secrets or home paths', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const preview = renderUpgradePreview(await planUpgrade({ cwd }));
    expect(preview.split('\n').length).toBeGreaterThan(20);
    expect(preview).not.toMatch(/\/Users\/|\/home\//u);
    expect(preview).not.toMatch(/sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}/u);
    expect(UPGRADE_SOURCES_VERSION).toBeGreaterThan(0);
  });

  it('keeps a pnpm project setup intact after init (zero diff, pnpm workflow and commands preserved)', async () => {
    const cwd = await makeTempDir();
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        name: 'pnpm-upgrade-app',
        scripts: {
          typecheck: 'tsc --noEmit',
          lint: 'eslint .',
          test: 'vitest run',
          build: 'tsc -p tsconfig.build.json',
        },
      }),
      'utf8',
    );
    await writeFile(path.join(cwd, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8');
    const init = await runInit({ cwd, yes: true });
    expect(init.ok).toBe(true);

    const workflow = await readExisting('.github/workflows/copilot-deliver-ci.yml', cwd);
    expect(workflow).toContain('pnpm/action-setup');
    expect(workflow).toContain('pnpm install --frozen-lockfile');
    expect(workflow).not.toContain('npm ci');
    const instructions = await readExisting('.github/copilot-instructions.md', cwd);
    expect(instructions).toContain('Package manager: `pnpm`');
    expect(instructions).toContain('pnpm run typecheck');
    expect(instructions).toContain('pnpm run lint');
    expect(instructions).toContain('pnpm run test');
    expect(instructions).toContain('pnpm run build');
    expect(await readExisting('.vscode/settings.json', cwd)).toContain('pnpm run lint');

    const before = await snapshotProject(cwd);
    const plan = await planUpgrade({ cwd });
    expect(plan.actions.filter((action) => action.action !== 'skip')).toEqual([]);
    const upgraded = await runUpgrade({ cwd, yes: true });
    expect(upgraded.ok).toBe(true);
    expect(upgraded.writtenFiles).toEqual([]);
    expect(await snapshotProject(cwd)).toEqual(before);
    expect(await readExisting('.github/workflows/copilot-deliver-ci.yml', cwd)).toBe(workflow);
    expect(await readExisting('.github/copilot-instructions.md', cwd)).toBe(instructions);
  });
});

describe('T16 upgrade apply (non-destructive)', () => {
  it('adds new assets, preserves custom config/settings/hooks/CODEOWNERS/feature-map/tests', async () => {
    const cwd = await makeTempDir();
    const customConfig = `${JSON.stringify({ version: 1, mode: 'enforce', customTeamFlag: true }, null, 2)}\n`;
    const customSettings = JSON.stringify({ 'editor.tabSize': 4 }, null, 2) + '\n';
    const customFeatureMap = '# Team Feature Map\n\nKeep our rows.\n';
    const customCodeowners = 'package.json @acme/owners\n';
    await seedProject(cwd, {
      hooks: ['node ./scripts/legacy-stop-hook.mjs'],
      skills: { '.github/skills/deliver-spec-seams/SKILL.md': CUSTOM_SKILL },
      config: customConfig,
      settings: customSettings,
      featureMap: customFeatureMap,
      codeowners: customCodeowners,
    });
    await mkdir(path.join(cwd, 'tests'), { recursive: true });
    await writeFile(path.join(cwd, 'tests', 'custom.test.ts'), '// custom test\n', 'utf8');

    const plan = await planUpgrade({ cwd });
    expect(plan.preservedCustomSkills).toContain('.github/skills/deliver-spec-seams/SKILL.md');
    expect(plan.warnings.join('\n')).toMatch(/hook order/u);
    expect(plan.warnings.join('\n')).toMatch(/legacy/u);
    expect(plan.warnings.join('\n')).toMatch(/copilot-deliver\.json is preserved/u);

    const result = await runUpgrade({ cwd, yes: true, plan });
    expect(result.ok).toBe(true);
    expect(result.rollback).not.toBeNull();
    expect(result.rollback?.entries.length).toBe(result.writtenFiles.length);

    // User-owned and customized files survive byte-for-byte.
    expect(await readExisting('tests/custom.test.ts', cwd)).toBe('// custom test\n');
    expect(await readExisting('.copilot-deliver.json', cwd)).toBe(customConfig);
    expect(await readExisting('.vscode/settings.json', cwd)).toBe(customSettings);
    expect(await readExisting('docs/feature-map.md', cwd)).toBe(customFeatureMap);
    expect(await readExisting('.github/CODEOWNERS', cwd)).toBe(customCodeowners);
    expect(await readExisting('.github/skills/deliver-spec-seams/SKILL.md', cwd)).toBe(CUSTOM_SKILL);

    // Custom hook order is preserved; legacy stop hook is not removed; UI agentStop is added.
    const hooks = JSON.parse((await readExisting('.github/hooks/hooks.json', cwd)) ?? '{}') as {
      hooks: {
        preToolUse: Array<{ command: string }>;
        stop: Array<{ command: string }>;
        agentStop: Array<{ command: string }>;
      };
    };
    expect(hooks.hooks.preToolUse.map((entry) => entry.command)).toEqual([
      'node ./scripts/dev-hooks.mjs guard',
      'node ./scripts/custom-hook.mjs',
      'pnpm exec copilot-deliver hook-pre-tool',
      'node ./scripts/legacy-stop-hook.mjs',
    ]);
    expect(hooks.hooks.stop.map((entry) => entry.command)).toEqual([
      'node ./scripts/dev-hooks.mjs stop-signal',
    ]);
    expect(hooks.hooks.agentStop[0]?.command).toContain('hook-stop');

    // New v0.2.0 assets are generated with the updated UI flow, never a personal model.
    const grillSpec = await readExisting('.github/skills/grill-spec/SKILL.md', cwd);
    expect(grillSpec).toContain('name: grill-spec');
    const verifierPrompt = await readExisting('.github/prompts/deliver-verifier.prompt.md', cwd);
    expect(verifierPrompt).toContain('{{packetSha256}}');
    const deliverAgent = (await readExisting('.github/agents/deliver.agent.md', cwd)) ?? '';
    expect(deliverAgent).toContain('copilot-deliver ui next');
    expect(deliverAgent).not.toMatch(/^handoffs:\s*\n\s+-/m);
    const recommended = await readExisting('.vscode/settings.copilot-deliver.recommended.json', cwd);
    expect(recommended).toContain('chat.tools.terminal.autoApprove');

    // User .gitignore rules are preserved and the deliver entry appended.
    expect(await readExisting('.gitignore', cwd)).toBe('node_modules/\ndist/\n.copilot-deliver/\n');

    const manifestEntries = await loadRollbackManifest(cwd);
    expect(manifestEntries?.map((entry) => entry.path).sort()).toEqual(
      [...result.writtenFiles].sort(),
    );
  });

  it('preserves a same-name custom grill-spec without registering the skill twice', async () => {
    const cwd = await makeTempDir();
    const customGrill = '---\nname: grill-spec\ndescription: team-owned interview flow\n---\n# Team Grill\n';
    await seedProject(cwd, { skills: { '.github/skills/grill-spec/SKILL.md': customGrill } });

    const plan = await planUpgrade({ cwd });
    expect(plan.preservedCustomSkills).toContain('.github/skills/grill-spec/SKILL.md');
    expect(plan.warnings.join('\n')).toMatch(/custom-skill/u);
    const grillActions = plan.actions.filter((item) => item.path === '.github/skills/grill-spec/SKILL.md');
    expect(grillActions).toHaveLength(1);
    expect(grillActions[0]?.action).toBe('skip');

    const result = await runUpgrade({ cwd, yes: true });
    expect(result.writtenFiles).not.toContain('.github/skills/grill-spec/SKILL.md');
    expect(await readExisting('.github/skills/grill-spec/SKILL.md', cwd)).toBe(customGrill);
    expect((await planUpgrade({ cwd })).actions.filter((item) => item.path === '.github/skills/grill-spec/SKILL.md')).toHaveLength(1);
  });

  it('keeps an existing custom agentStop hook first and appends the managed agentStop hook once', () => {
    const existing = JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [{ type: 'command', command: 'pnpm exec copilot-deliver hook-pre-tool' }],
        stop: [{ type: 'command', command: 'pnpm exec copilot-deliver hook-stop' }],
        agentStop: [{ type: 'command', command: 'node ./scripts/custom-agent-stop.mjs' }],
      },
    });
    const merged = mergeManagedHooks(existing, buildHooksConfig());
    expect(merged.changed).toBe(true);
    const parsed = JSON.parse(merged.content) as {
      hooks: { agentStop: Array<{ command: string }> };
    };
    expect(parsed.hooks.agentStop).toHaveLength(2);
    expect(parsed.hooks.agentStop[0]?.command).toBe('node ./scripts/custom-agent-stop.mjs');
    expect(parsed.hooks.agentStop[1]?.command).toContain('hook-stop');

    const again = mergeManagedHooks(merged.content, buildHooksConfig());
    expect(again.changed).toBe(false);
    expect(again.content).toBe(merged.content);
  });

  it('detects legacy stop, model-less handoff, overbroad allow, custom skills and mixed assets', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd, {
      skills: { '.github/skills/deliver-spec-seams/SKILL.md': CUSTOM_SKILL },
      settings: JSON.stringify({ 'chat.tools.terminal.autoApprove': { 'rm -rf': true } }),
      deliverAgent:
        '---\nname: deliver\ndescription: old\nhandoffs:\n  - label: x\n    agent: deliver-verifier\n    send: false\n---\n# stale\n',
    });

    const plan = await planUpgrade({ cwd });
    const warnings = plan.warnings.join('\n');
    expect(warnings).toMatch(/mixed assets/u);
    expect(warnings).toMatch(/legacy stop hook/u);
    expect(warnings).toMatch(/model-less-handoff/u);
    expect(warnings).toMatch(/overbroad-allow/u);
    expect(plan.preservedCustomSkills).toContain('.github/skills/deliver-spec-seams/SKILL.md');

    const issues = await checkUpgradeAssets(cwd);
    expect(issues.map((issue) => `${issue.kind}:${issue.path}`).sort()).toEqual(
      expect.arrayContaining([
        'custom-skill:.github/skills/deliver-spec-seams/SKILL.md',
        'legacy-stop:.github/hooks/hooks.json',
        'mixed-assets:.github/',
        'model-less-handoff:.github/agents/deliver.agent.md',
        'overbroad-allow:.vscode/settings.json',
      ]),
    );
  });

  it('reports no hazards for a fresh current full install', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'fresh-app' }), 'utf8');
    const init = await runInit({ cwd, yes: true });
    expect(init.ok).toBe(true);
    expect(init.writtenFiles).toHaveLength(20);
    expect(await checkUpgradeAssets(cwd)).toEqual([]);
    expect((await planUpgrade({ cwd })).actions.filter((a) => a.action !== 'skip')).toEqual([]);
  });

  it('merges copilot-instructions.md without adding a blank line after the fenced block', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const existing = '# Team Rules\n\nKeep this paragraph.\n';
    await mkdir(path.join(cwd, '.github'), { recursive: true });
    await writeFile(path.join(cwd, '.github', 'copilot-instructions.md'), existing, 'utf8');

    const result = await runUpgrade({ cwd, yes: true });
    expect(result.ok).toBe(true);
    const merged = await readExisting('.github/copilot-instructions.md', cwd);
    expect(merged ?? '').toMatch(/<!-- copilot-deliver:end -->\n$/);

    await writeFile(
      path.join(cwd, '.github', 'copilot-instructions.md'),
      `${merged ?? ''}\nFooter kept.\n`,
      'utf8',
    );
    const beforeForce = await readExisting('.github/copilot-instructions.md', cwd);
    const forced = await runInit({ cwd, yes: true, force: true });
    expect(forced.ok).toBe(true);
    expect(await readExisting('.github/copilot-instructions.md', cwd)).toBe(beforeForce);
  });

  it('flags a v0.1.2 stop-only copilot-deliver hook when agentStop is absent', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    await writeFile(
      path.join(cwd, '.github', 'hooks', 'hooks.json'),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            preToolUse: [{ type: 'command', command: 'pnpm exec copilot-deliver hook-pre-tool' }],
            stop: [{ type: 'command', command: 'pnpm exec copilot-deliver hook-stop' }],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const issues = await checkUpgradeAssets(cwd);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'legacy-stop',
          path: '.github/hooks/hooks.json',
          detail: expect.stringContaining('agentStop'),
        }),
      ]),
    );
  });

  it('flags a pinned model in deliver-verifier.agent.md as well as deliver.agent.md', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd, {
      verifierAgent: '---\nname: deliver-verifier\nmodel: vendor/model-2\n---\n# old verifier\n',
    });
    const issues = await checkUpgradeAssets(cwd);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'model-less-handoff',
          path: '.github/agents/deliver-verifier.agent.md',
        }),
      ]),
    );
  });
});

describe('T16 rollback safety', () => {
  it('reloads the manifest from disk and restores previous bytes and removes created files', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const before = await snapshotProject(cwd);

    const plan = await planUpgrade({ cwd });
    const result = await runUpgrade({ cwd, yes: true, plan });
    expect(result.ok).toBe(true);

    const manifest = await loadRollbackManifest(cwd);
    expect(manifest).not.toBeNull();
    expect(manifest?.length).toBeGreaterThan(0);

    const outcome = await runRollback(cwd, { entries: manifest ?? [] });
    expect(outcome.ok).toBe(true);
    expect(outcome.rolledBack).toBe(true);
    expect(await snapshotProject(cwd)).toEqual(before);
    expect(await readExisting('.copilot-deliver/upgrade-rollback.json', cwd)).toBeNull();

    const again = await runRollback(cwd, { entries: manifest ?? [] });
    expect(again).toEqual({
      ok: true,
      rolledBack: false,
      reason: expect.any(String),
      changedFiles: [],
    });
  });

  it('fails closed on an incomplete create entry and leaves the file untouched', async () => {
    const cwd = await makeTempDir();
    const createdPath = '.github/skills/grill-spec/SKILL.md';
    const existing = 'created content\n';
    await mkdir(path.dirname(path.join(cwd, createdPath)), { recursive: true });
    await writeFile(path.join(cwd, createdPath), existing, 'utf8');
    await mkdir(path.join(cwd, '.copilot-deliver'), { recursive: true });
    await writeFile(
      path.join(cwd, '.copilot-deliver', 'upgrade-rollback.json'),
      JSON.stringify({
        version: 1,
        entries: [{ path: createdPath, action: 'create', reason: 'create' }],
      }),
      'utf8',
    );

    expect(await loadRollbackManifest(cwd)).toBeNull();
    const outcome = await runRollback(cwd, {
      entries: [{ path: createdPath, action: 'create', reason: 'create' }],
    });
    expect(outcome).toEqual({
      ok: false,
      rolledBack: false,
      reason: expect.any(String),
      changedFiles: [],
    });
    expect(await readExisting(createdPath, cwd)).toBe(existing);
  });

  it('runInit rollback requires confirmation and reports restored/removed paths', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const before = await snapshotProject(cwd);
    expect((await runUpgrade({ cwd, yes: true })).ok).toBe(true);
    const manifest = await loadRollbackManifest(cwd);
    expect(manifest).not.toBeNull();
    const manifestPaths = (manifest ?? []).map((entry) => entry.path).sort();

    const refused = await runInit({ cwd, rollback: true, confirmFn: async () => false });
    expect(refused.ok).toBe(false);
    expect(refused.writtenFiles).toEqual([]);
    expect(await snapshotProject(cwd)).not.toEqual(before);

    const rolledBack = await runInit({ cwd, rollback: true, yes: true });
    expect(rolledBack.ok).toBe(true);
    expect([...rolledBack.writtenFiles].sort()).toEqual(manifestPaths);
    expect(await snapshotProject(cwd)).toEqual(before);
    expect(await readExisting('.copilot-deliver/upgrade-rollback.json', cwd)).toBeNull();
  });

  it('refuses forged manifests with path escape or non-managed targets', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const packageBefore = await readExisting('package.json', cwd);
    const outsidePath = path.join(path.dirname(cwd), `escape-${path.basename(cwd)}.txt`);
    await mkdir(path.join(cwd, '.copilot-deliver'), { recursive: true });
    await writeFile(
      path.join(cwd, '.copilot-deliver', 'upgrade-rollback.json'),
      JSON.stringify({
        version: 2,
        entries: [
          { path: '../moved.txt', action: 'update', beforeContent: 'x', afterContent: 'y' },
          { path: 'package.json', action: 'update', beforeContent: 'hacked', afterContent: packageBefore },
          { path: 'src/app.ts', action: 'create' },
        ],
      }),
      'utf8',
    );
    expect(await loadRollbackManifest(cwd)).toBeNull();

    for (const entry of [
      { path: '../moved.txt', action: 'update' as const, reason: '', beforeContent: 'x', afterContent: 'y' },
      { path: 'package.json', action: 'update' as const, reason: '', beforeContent: 'x', afterContent: packageBefore ?? '' },
      { path: '/tmp/absolute.txt', action: 'create' as const, reason: '' },
    ]) {
      const outcome = await runRollback(cwd, { entries: [entry] });
      expect(outcome.ok).toBe(false);
      expect(outcome.rolledBack).toBe(false);
    }
    expect(await readExisting('package.json', cwd)).toBe(packageBefore);
    expect(await readExisting('../moved.txt', cwd)).toBeNull();
    await rm(outsidePath, { force: true });
  });

  it('refuses symlink target and ancestor writes and leaves external files untouched', async () => {
    const outside = await makeTempDir('copilot-deliver-outside-');
    const cwd = await makeTempDir();
    await seedProject(cwd);
    await symlink(outside, path.join(cwd, '.github', 'skills'));
    await expect(runUpgrade({ cwd, yes: true })).rejects.toThrow(/symlink/u);
    expect(await readdir(outside)).toEqual([]);

    const linkedTarget = path.join(outside, 'linked-skill.md');
    await writeFile(linkedTarget, 'outside bytes\n', 'utf8');
    await rm(path.join(cwd, '.github', 'skills'));
    await mkdir(path.join(cwd, '.github', 'skills', 'grill-spec'), { recursive: true });
    await symlink(linkedTarget, path.join(cwd, '.github', 'skills', 'grill-spec', 'SKILL.md'));
    const outcome = await runRollback(cwd, {
      entries: [
        {
          path: '.github/skills/grill-spec/SKILL.md',
          action: 'create',
          reason: 'forged symlink',
          afterContent: 'outside bytes\n',
          afterSha256: createHash('sha256').update('outside bytes\n').digest('hex'),
        },
      ],
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toMatch(/symlink/u);
    expect(await readFile(linkedTarget, 'utf8')).toBe('outside bytes\n');
  });

  it('refuses to clobber an update whose manifest lacks post-upgrade bytes', async () => {
    const cwd = await makeTempDir();
    const relPath = '.github/copilot-instructions.md';
    await mkdir(path.dirname(path.join(cwd, relPath)), { recursive: true });
    await writeFile(path.join(cwd, relPath), 'post-upgrade user edit\n', 'utf8');
    const outcome = await runRollback(cwd, {
      entries: [
        {
          path: relPath,
          action: 'update',
          reason: 'legacy manifest without after bytes',
          beforeContent: 'old bytes\n',
        },
      ],
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.rolledBack).toBe(false);
    expect(outcome.reason).toMatch(/cannot verify unmodified/u);
    expect(await readExisting(relPath, cwd)).toBe('post-upgrade user edit\n');
  });

  it('preserves files the user modified after the upgrade instead of overwriting them', async () => {
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const before = await snapshotProject(cwd);
    const result = await runUpgrade({ cwd, yes: true });
    expect(result.ok).toBe(true);

    const userConfig = `${await readExisting('.copilot-deliver.json', cwd)}// user edit\n`;
    await writeFile(path.join(cwd, '.copilot-deliver.json'), userConfig, 'utf8');
    const userGitignore = `${await readExisting('.gitignore', cwd)}user-rules/\n`;
    await writeFile(path.join(cwd, '.gitignore'), userGitignore, 'utf8');

    const manifest = await loadRollbackManifest(cwd);
    const outcome = await runRollback(cwd, { entries: manifest ?? [] });
    expect(outcome.ok).toBe(false);
    expect(outcome.rolledBack).toBe(true);
    expect(outcome.reason).toMatch(/modified after upgrade/u);
    expect(await readExisting('.copilot-deliver.json', cwd)).toBe(userConfig);
    expect(await readExisting('.gitignore', cwd)).toBe(userGitignore);
    // Unmodified created files are still removed.
    expect(await readExisting('.github/skills/grill-spec/SKILL.md', cwd)).toBeNull();
    const afterRollback = await snapshotProject(cwd);
    expect(afterRollback['.github/copilot-instructions.md']).toBe(
      before['.github/copilot-instructions.md'],
    );
    // The manifest stays for manual handling when conflicts were preserved.
    expect(await readExisting('.copilot-deliver/upgrade-rollback.json', cwd)).not.toBeNull();
  });

  it('keeps a rollback backup when an upgrade is interrupted mid-write', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return;
    }
    const cwd = await makeTempDir();
    await seedProject(cwd);
    const before = await snapshotProject(cwd);
    await mkdir(path.join(cwd, 'docs'), { recursive: true });
    await chmod(path.join(cwd, 'docs'), 0o555);
    const plan = await planUpgrade({ cwd });
    expect(plan.actions.some((action) => action.path === 'docs/feature-map.md')).toBe(true);

    await expect(runUpgrade({ cwd, yes: true, plan })).rejects.toThrow();
    const manifest = await loadRollbackManifest(cwd);
    expect(manifest).not.toBeNull();
    expect(manifest?.length).toBeGreaterThan(0);

    const outcome = await runRollback(cwd, { entries: manifest ?? [] });
    expect(outcome.ok).toBe(true);
    expect(await snapshotProject(cwd)).toEqual(before);
  });
});

describe('T16 CLI-exported upgrade functions', () => {
  it('exports the signatures T15 wires into the CLI', async () => {
    expect(typeof planUpgrade).toBe('function');
    expect(typeof runUpgrade).toBe('function');
    expect(typeof runRollback).toBe('function');
    expect(typeof loadRollbackManifest).toBe('function');
    expect(typeof checkUpgradeAssets).toBe('function');
    expect(typeof buildManagedFiles).toBe('function');
    expect(typeof renderUpgradePreview).toBe('function');
  });
});
