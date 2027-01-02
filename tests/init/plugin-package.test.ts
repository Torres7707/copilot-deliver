import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PLUGIN_KEYWORDS,
  PLUGIN_NAME,
  PLUGIN_ROOT,
  PLUGIN_SCHEMA_URL,
  PLUGIN_SKILLS,
  buildPluginFiles,
  buildPluginManifest,
} from '../../src/plugin/package.js';
import {
  isForbiddenHandoffRole,
  isUiForbiddenToolClass,
  uiRouteAdvertisement,
} from '../../src/plugin/ui-policy-roles.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pluginDir = path.join(repoRoot, PLUGIN_ROOT);

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(path.join(repoRoot, relativePath), 'utf8')) as T;
}

async function readPluginFile(relativePath: string): Promise<string> {
  return readFile(path.join(pluginDir, relativePath), 'utf8');
}

async function listPluginFiles(directory = pluginDir): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listPluginFiles(absolute)).map((child) => `${entry.name}/${child}`));
    } else {
      files.push(entry.name);
    }
  }
  return files.sort();
}

interface SkillFrontmatter {
  name: string;
  description: string;
}

function parseFrontmatter(content: string): SkillFrontmatter {
  const lines = content.split(/\r?\n/);
  expect(lines[0]).toBe('---');
  const closing = lines.indexOf('---', 1);
  expect(closing).toBeGreaterThan(0);

  const fields = new Map<string, string>();
  for (const line of lines.slice(1, closing)) {
    const separator = line.indexOf(':');
    expect(separator).toBeGreaterThan(0);
    fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }

  return {
    name: fields.get('name') ?? '',
    description: fields.get('description') ?? '',
  };
}

describe('awesome-copilot plugin package', () => {
  it('keeps the committed plugins/copilot-deliver files byte-identical to the generator output', async () => {
    const { version } = await readJson<{ version: string }>('package.json');
    const generated = buildPluginFiles(version);

    expect(await listPluginFiles()).toEqual(generated.map((file) => file.path).sort());

    for (const file of generated) {
      expect(await readPluginFile(file.path), `${PLUGIN_ROOT}/${file.path} is stale`).toBe(
        file.content,
      );
    }
  });

  it('pins plugin.json version to the root package.json version', async () => {
    const { version } = await readJson<{ version: string }>('package.json');
    const manifest = JSON.parse(await readPluginFile('plugin.json')) as Record<string, unknown>;

    expect(manifest.version).toBe(version);
    expect(manifest.version).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  });

  it('emits an Agent Plugins v1.0.0 manifest with every field awesome-copilot requires', async () => {
    const { version } = await readJson<{ version: string }>('package.json');
    const manifest = JSON.parse(await readPluginFile('plugin.json')) as Record<string, unknown>;

    // Agent Plugins v1.0.0 is a closed schema; an unknown top-level field fails intake.
    expect(Object.keys(manifest).sort()).toEqual(
      [
        '$schema',
        'author',
        'description',
        'homepage',
        'keywords',
        'license',
        'name',
        'repository',
        'version',
      ].sort(),
    );

    expect(manifest.$schema).toBe(PLUGIN_SCHEMA_URL);
    expect(manifest.name).toBe(PLUGIN_NAME);
    expect(manifest.name).toMatch(/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
    expect(typeof manifest.description).toBe('string');
    expect((manifest.description as string).length).toBeGreaterThan(0);
    expect((manifest.description as string).length).toBeLessThanOrEqual(500);

    const author = manifest.author as { name?: unknown; url?: unknown };
    expect(Object.keys(author).sort()).toEqual(['name', 'url']);
    expect(typeof author.name).toBe('string');
    expect(author.url).toMatch(/^https:\/\//);

    expect(manifest.repository).toBe('https://github.com/Torres7707/copilot-deliver');
    expect(manifest.homepage).toMatch(/^https:\/\//);
    expect(manifest.license).toBe('MIT');

    const keywords = manifest.keywords as string[];
    expect(Array.isArray(keywords)).toBe(true);
    expect(keywords.length).toBeGreaterThan(0);
    expect(keywords.length).toBeLessThanOrEqual(10);
    for (const keyword of keywords) {
      expect(keyword).toMatch(/^[a-z0-9-]+$/);
      expect(keyword.length).toBeLessThanOrEqual(30);
    }
    expect(keywords).toEqual([...PLUGIN_KEYWORDS]);
    expect(keywords).not.toContain('canvas');

    expect(manifest).toEqual(buildPluginManifest(version));
  });

  it('ships every skill at skills/<name>/SKILL.md with matching Agent Skills frontmatter', async () => {
    const skillDirs = (await readdir(path.join(pluginDir, 'skills'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(PLUGIN_SKILLS).toHaveLength(4);
    expect(skillDirs).toEqual(PLUGIN_SKILLS.map((skill) => skill.skillName).sort());

    for (const skillName of skillDirs) {
      const content = await readPluginFile(`skills/${skillName}/SKILL.md`);
      expect(content.trim().length).toBeGreaterThan(0);

      const frontmatter = parseFrontmatter(content);
      expect(frontmatter.name).toBe(skillName);
      expect(frontmatter.name).toMatch(/^[a-z0-9-]+$/);
      expect(frontmatter.description.length).toBeGreaterThan(0);
      expect(frontmatter.description.length).toBeLessThanOrEqual(1024);
    }
  });

  it('generates skill bodies from the same init templates that copilot-deliver init scaffolds', async () => {
    for (const skill of PLUGIN_SKILLS) {
      const pluginSkill = await readPluginFile(`skills/${skill.skillName}/SKILL.md`);
      const generated = buildPluginFiles('0.0.0').find(
        (file) => file.path === `skills/${skill.skillName}/SKILL.md`,
      );
      expect(generated).toBeDefined();
      expect(pluginSkill).toBe(generated?.content);
      expect(pluginSkill).toContain(`name: ${skill.skillName}`);
    }
  });

  it('includes anti-subagent self-verification guardrails and interactive non-Autopilot guidance with zero hardcoded model ids', async () => {
    const verifierSkill = await readPluginFile('skills/deliver-pr-verifier/SKILL.md');
    expect(verifierSkill).toMatch(/runSubagent/i);
    expect(verifierSkill).toMatch(/sub-?agent/i);
    expect(verifierSkill).toMatch(/inline/i);
    expect(verifierSkill).toContain('Pending read-only verifier');
    expect(verifierSkill).toMatch(/never.*APPROVE/i);
    expect(verifierSkill).toMatch(/no\s+`?model:`?/i);
    expect(verifierSkill).toMatch(/inherits?\s+the\s+implementer/i);
    expect(verifierSkill).toMatch(/Autopilot/i);

    const readme = await readPluginFile('README.md');
    expect(readme).toContain('four Agent Skills');
    expect(readme).not.toContain('five Agent Skills');
    expect(readme).toMatch(/`deliver` custom agent/i);
    expect(readme).toMatch(/interactive mode/i);
    expect(readme).toMatch(/Autopilot/i);
    expect(readme).toContain('chat.agentHost.handoffs.enabled');
    expect(readme).toContain('Pending read-only verifier');
    expect(readme).toMatch(/sub-?agent/i);

    const { version } = await readJson<{ version: string }>('package.json');
    const vendorModelIdRegex =
      /\b(gpt-[0-9]|claude-[0-9]|claude-(sonnet|opus|haiku)|gemini-[0-9]|o[134]-mini|o[134]\b|deepseek-|llama-[0-9]|qwen[0-9]|grok-[0-9])/i;
    for (const file of buildPluginFiles(version)) {
      expect(file.content).not.toMatch(/^\s*model:\s*\S+/im);
      expect(file.content).not.toMatch(vendorModelIdRegex);
    }
  });

  it('advertises the four routed subcommands, P1 BLOCKED native card and forbidden roles/tools', async () => {
    const advertisement = uiRouteAdvertisement();
    expect(advertisement).toMatch(/draft, next, step, report/);
    expect(advertisement).toContain('native card: disabled (P1 BLOCKED)');
    expect(await readPluginFile('README.md')).toContain(advertisement);
    for (const role of ['approver', 'admin', 'implementer', 'reviewer-admin']) {
      expect(isForbiddenHandoffRole(role), role).toBe(true);
    }
    expect(isForbiddenHandoffRole('verifier')).toBe(false);
    for (const tool of ['write', 'edit', 'shell', 'terminal', 'command', 'bash', 'subagent', 'delegate']) {
      expect(isUiForbiddenToolClass(tool), tool).toBe(true);
    }
    expect(isUiForbiddenToolClass('read')).toBe(false);
  });
});
