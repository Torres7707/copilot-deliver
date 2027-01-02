import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runInit } from '../../src/init/index.js';
import { buildManagedFiles } from '../../src/init/templates.js';
import { runHookStop } from '../../src/hooks/stop.js';
import type { DetectedProject } from '../../src/init/detect.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-init-v02-')));
  tempDirs.push(dir);
  return dir;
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

const VENDOR_MODEL_ID =
  /\b(gpt-[0-9]|claude-[0-9]|claude-(sonnet|opus|haiku)|gemini-[0-9]|o[134]-mini|o[134]\b|deepseek-|llama-[0-9]|qwen[0-9]|grok-[0-9])/i;

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('T16 v0.2.0 fresh init registration', () => {
  it('registers optional grill-spec, handoff prompt and updated deliver/verifier assets exactly once', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'v02-app' }), 'utf8');

    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(true);
    expect(result.writtenFiles).toHaveLength(20);

    const registryPaths = buildManagedFiles(neutralDetection()).files.map((file) => file.path);
    expect(new Set(registryPaths).size).toBe(registryPaths.length);
    for (const required of [
      '.github/skills/grill-spec/SKILL.md',
      '.github/agents/deliver.agent.md',
      '.github/agents/deliver-verifier.agent.md',
      '.github/prompts/deliver.prompt.md',
      '.github/prompts/deliver-verifier.prompt.md',
      '.github/skills/deliver/SKILL.md',
    ]) {
      expect(registryPaths.filter((entry) => entry === required)).toHaveLength(1);
      expect(result.writtenFiles).toContain(required);
    }

    const grillSpec = await readFile(
      path.join(cwd, '.github', 'skills', 'grill-spec', 'SKILL.md'),
      'utf8',
    );
    expect(grillSpec.startsWith('---\n')).toBe(true);
    expect(grillSpec).toContain('name: grill-spec');
    expect(grillSpec).toContain('disable-model-invocation: true');
    expect(grillSpec).toContain('ui draft --prepare-input --json');
    expect(grillSpec).toMatch(/never writes? `docs\/specs\/`/);

    const deliverAgent = await readFile(
      path.join(cwd, '.github', 'agents', 'deliver.agent.md'),
      'utf8',
    );
    expect(deliverAgent).toContain('name: deliver');
    expect(deliverAgent).toContain('copilot-deliver ui next');
    expect(deliverAgent).toContain('copilot-deliver ui step');
    expect(deliverAgent).toContain('copilot-deliver ui report');
    expect(deliverAgent).toContain('manual fresh-chat');
    expect(deliverAgent).toContain('copilot-deliver checkpoint');
    expect(deliverAgent).not.toMatch(/^handoffs:\s*\n\s+-/m);
    expect(deliverAgent).not.toMatch(/^\s*send:\s*(?:false|true)\s*$/m);
    expect(deliverAgent).not.toMatch(/^\s*model:\s*\S+/m);

    const verifierAgent = await readFile(
      path.join(cwd, '.github', 'agents', 'deliver-verifier.agent.md'),
      'utf8',
    );
    expect(verifierAgent).toContain('name: deliver-verifier');
    expect(verifierAgent).toContain('tools: [read, search]');
    expect(verifierAgent).toContain('strict-tools-list: true');
    expect(verifierAgent).toContain('model-policy: required');
    expect(verifierAgent).toContain('handoffs: []');
    expect(verifierAgent).toContain('# Read-Only Review Verifier');
    expect(verifierAgent).toMatch(/packet/i);
    expect(verifierAgent).toMatch(/unverified/i);
    expect(verifierAgent).toContain('pending_verifier');
    expect(verifierAgent).toMatch(/proves nothing|not proof of a/i);
    expect(verifierAgent).not.toMatch(/^\s*model:\s*\S+/m);
    expect(verifierAgent).not.toMatch(/^\s*(\s*-\s*)?send:\s*(?:false|true)\s*$/m);

    const verifierPrompt = await readFile(
      path.join(cwd, '.github', 'prompts', 'deliver-verifier.prompt.md'),
      'utf8',
    );
    for (const placeholder of ['{{runId}}', '{{round}}', '{{commitSha}}', '{{packetPath}}', '{{packetSha256}}']) {
      expect(verifierPrompt).toContain(placeholder);
    }
    expect(verifierPrompt).toMatch(/read-only/i);
    expect(verifierPrompt).toMatch(/unverified/i);
    expect(verifierPrompt).not.toMatch(/^\s*(\s*-\s*)?send:\s*(?:false|true)\s*$/m);

    const deliverSkill = await readFile(
      path.join(cwd, '.github', 'skills', 'deliver', 'SKILL.md'),
      'utf8',
    );
    expect(deliverSkill).toContain('copilot-deliver ui next');
    expect(deliverSkill).toContain('copilot-deliver ui step');
    expect(deliverSkill).toContain('copilot-deliver ui report');
    expect(deliverSkill).toContain('request_agent_handoff');
    expect(deliverSkill).toContain('copilot-deliver checkpoint');

    const deliverPrompt = await readFile(
      path.join(cwd, '.github', 'prompts', 'deliver.prompt.md'),
      'utf8',
    );
    expect(deliverPrompt).toContain('agent: deliver');
    expect(deliverPrompt).toContain('mode: agent');
    expect(deliverPrompt).toContain('copilot-deliver ui next');
    expect(deliverPrompt).toContain('manual fresh chat');
    expect(deliverPrompt).toContain('request_agent_handoff');
  });

  it('generates preToolUse, legacy stop and UI agentStop hooks without duplicates or double-firing', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'hooks-app' }), 'utf8');
    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(true);

    const readHooks = async () =>
      JSON.parse(await readFile(path.join(cwd, '.github', 'hooks', 'hooks.json'), 'utf8')) as {
        version: number;
        hooks: {
          preToolUse: Array<{ command: string }>;
          stop: Array<{ command: string }>;
          agentStop: Array<{ command: string }>;
        };
      };

    const hooks = await readHooks();
    expect(hooks.version).toBe(1);
    expect(Object.keys(hooks.hooks).sort()).toEqual(['agentStop', 'preToolUse', 'stop']);
    expect(hooks.hooks.preToolUse).toHaveLength(1);
    expect(hooks.hooks.stop).toHaveLength(1);
    expect(hooks.hooks.agentStop).toHaveLength(1);
    expect(hooks.hooks.preToolUse[0]?.command).toContain('hook-pre-tool');
    for (const branch of [
      './node_modules/.bin/copilot-deliver',
      'pnpm exec copilot-deliver',
      'npx --no-install copilot-deliver',
      'exec copilot-deliver',
    ]) {
      expect(hooks.hooks.preToolUse[0]?.command).toContain(branch);
    }
    expect(hooks.hooks.stop[0]?.command).toContain('hook-stop');
    expect(hooks.hooks.agentStop[0]?.command).toBe(hooks.hooks.stop[0]?.command);

    // Firing both UI events never writes a legacy Runner stop signal and never duplicates hooks.
    for (const payload of [{ hook_event_name: 'Stop' }, { hook_event_name: 'agentStop' }]) {
      const stopped = await runHookStop({ cwd, env: {}, stdinText: JSON.stringify(payload) });
      expect(stopped.skipped).toBe(true);
      expect(stopped.reason).toMatch(/UI\/agent Stop/);
    }
    await expect(readdir(path.join(cwd, '.copilot-deliver', 'signals'))).rejects.toThrow();

    const before = await readFile(path.join(cwd, '.github', 'hooks', 'hooks.json'), 'utf8');
    const second = await runInit({ cwd, yes: true });
    expect(second.ok).toBe(true);
    expect(second.writtenFiles).toEqual([]);
    expect(second.skippedFiles).toHaveLength(20);
    expect(await readFile(path.join(cwd, '.github', 'hooks', 'hooks.json'), 'utf8')).toBe(before);
    const after = await readHooks();
    expect(after.hooks.stop).toHaveLength(1);
    expect(after.hooks.agentStop).toHaveLength(1);
  });

  it('writes no default approval, no personal model ids and no global VS Code setting edits', async () => {
    const cwd = await makeTempDir();
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({ name: 'safe-app', scripts: { lint: 'eslint .', test: 'vitest run' } }),
      'utf8',
    );
    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(true);

    for (const action of result.plan.actions) {
      expect(path.isAbsolute(action.path)).toBe(false);
      expect(action.path.split('/')).not.toContain('..');
      expect(action.path).not.toMatch(/^(?:~|\$HOME)/);
    }

    const settings = JSON.parse(
      await readFile(path.join(cwd, '.vscode', 'settings.json'), 'utf8'),
    ) as { 'chat.tools.terminal.autoApprove': Record<string, boolean> };
    const autoApprove = settings['chat.tools.terminal.autoApprove'];
    for (const key of Object.keys(autoApprove)) {
      expect(key).not.toMatch(/\bcopilot-deliver ui\b/i);
      expect(key).not.toMatch(/\bapprove\b|\btrust\b/i);
    }
    expect(autoApprove['git push']).toBe(false);
    expect(autoApprove['rm -rf']).toBe(false);
    expect(autoApprove['.env']).toBe(false);
    expect(Object.keys(autoApprove).some((key) => key.includes('npm run lint'))).toBe(true);

    const config = JSON.parse(
      await readFile(path.join(cwd, '.copilot-deliver.json'), 'utf8'),
    ) as { runner: { implementerModel: string; verifierModel: string } };
    expect(config.runner.implementerModel).toBe('');
    expect(config.runner.verifierModel).toBe('');

    for (const relPath of result.writtenFiles) {
      const content = await readFile(path.join(cwd, relPath), 'utf8');
      expect(content, relPath).not.toMatch(/^\s*model:\s*\S+/im);
      expect(content, relPath).not.toMatch(VENDOR_MODEL_ID);
      expect(content, relPath).not.toMatch(/Application Support\/Code|\/Users\/|\/home\/|User\/settings\.json/);
    }
  });

  it('preserves a same-name custom grill-spec without registering the skill twice', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'custom-grill-app' }), 'utf8');
    const customPath = path.join(cwd, '.github', 'skills', 'grill-spec', 'SKILL.md');
    const customContent = '---\nname: grill-spec\ndescription: team-owned interview flow\n---\n# Team Grill\n';
    await mkdir(path.dirname(customPath), { recursive: true });
    await writeFile(customPath, customContent, 'utf8');

    const first = await runInit({ cwd, yes: true });
    expect(first.ok).toBe(true);
    expect(first.writtenFiles).toHaveLength(19);
    expect(first.skippedFiles).toEqual(['.github/skills/grill-spec/SKILL.md']);
    expect(first.plan.preservedCustomSkills).toEqual(['.github/skills/grill-spec/SKILL.md']);
    expect(first.plan.actions.filter((action) => action.path === '.github/skills/grill-spec/SKILL.md')).toHaveLength(1);
    expect(await readFile(customPath, 'utf8')).toBe(customContent);
    expect((await readdir(path.join(cwd, '.github', 'skills'))).sort()).toEqual([
      'deliver',
      'deliver-implement-guard',
      'deliver-pr-verifier',
      'deliver-spec-seams',
      'grill-spec',
    ]);

    const second = await runInit({ cwd, yes: true });
    expect(second.ok).toBe(true);
    expect(second.writtenFiles).toEqual([]);
    expect(second.skippedFiles).toHaveLength(20);
    expect(await readFile(customPath, 'utf8')).toBe(customContent);
  });
});
