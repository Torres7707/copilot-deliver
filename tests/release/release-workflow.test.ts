import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  findTrustedPublishingProblems,
  isAtLeastStableVersion,
  TRUSTED_PUBLISHING_NODE_MINIMUM,
  TRUSTED_PUBLISHING_NPM_MINIMUM,
} from '../../src/release/npm-trusted-publishing.js';
import { parseYamlSubset, type YamlMapping, type YamlValue } from './yaml-subset.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function readRepoFile(relativePath: string): Promise<string> {
  return readFile(path.join(repoRoot, relativePath), 'utf8');
}

function asMapping(value: YamlValue): YamlMapping {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected a YAML mapping');
  }
  return value;
}

function stepsOf(workflow: YamlMapping): YamlMapping[] {
  const jobs = asMapping(workflow['jobs'] ?? null);
  const publish = asMapping(jobs['publish'] ?? null);
  const steps = publish['steps'];
  if (!Array.isArray(steps)) {
    throw new Error('Expected the publish job to declare steps');
  }
  return steps.map((step) => asMapping(step));
}

function stepNamed(workflow: YamlMapping, name: string): YamlMapping {
  const step = stepsOf(workflow).find((candidate) => candidate['name'] === name);
  if (!step) {
    throw new Error(`Expected a step named "${name}"`);
  }
  return step;
}

/** Every string in the parsed workflow, so a token reference can be found structurally. */
function collectStrings(value: YamlValue, found: string[] = []): string[] {
  if (typeof value === 'string') {
    found.push(value);
    return found;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, found);
    }
    return found;
  }
  if (value !== null && typeof value === 'object') {
    // Keys are collected as well: a bare `NODE_AUTH_TOKEN:` env key must not slip past.
    for (const [key, entry] of Object.entries(value)) {
      found.push(key);
      collectStrings(entry, found);
    }
  }
  return found;
}

describe('release workflow: npm trusted publishing', () => {
  it('grants only the permissions npm trusted publishing needs', async () => {
    const workflow = asMapping(parseYamlSubset(await readRepoFile('.github/workflows/release.yml')));
    const permissions = asMapping(workflow['permissions'] ?? null);

    expect(Object.entries(permissions).sort()).toEqual([
      ['contents', 'read'],
      ['id-token', 'write'],
    ]);
  });

  it('publishes without any npm token', async () => {
    const workflow = asMapping(parseYamlSubset(await readRepoFile('.github/workflows/release.yml')));
    const publish = stepNamed(workflow, 'Publish to npm');

    expect(String(publish['run'] ?? '')).toContain('npm publish');
    expect(publish['env']).toBeUndefined();

    // No token reference anywhere in the parsed workflow (structurally, not by text matching).
    const references = collectStrings(workflow).filter((value) =>
      /NPM_TOKEN|NODE_AUTH_TOKEN/.test(value),
    );
    expect(references).toEqual([]);

    // And no step smuggles a token in through an env or with block.
    for (const step of stepsOf(workflow)) {
      for (const key of ['env', 'with'] as const) {
        const tokenish = collectStrings(step[key] ?? null).filter((value) =>
          /NPM_TOKEN|NODE_AUTH_TOKEN/.test(value),
        );
        expect(tokenish).toEqual([]);
      }
    }
  });

  it('upgrades and verifies the npm CLI before the publish step', async () => {
    const workflow = asMapping(parseYamlSubset(await readRepoFile('.github/workflows/release.yml')));
    const steps = stepsOf(workflow);
    const gateIndex = steps.findIndex(
      (step) => step['name'] === 'Upgrade and verify the npm CLI for trusted publishing',
    );
    const publishIndex = steps.findIndex((step) => step['name'] === 'Publish to npm');

    expect(gateIndex).toBeGreaterThanOrEqual(0);
    expect(publishIndex).toBeGreaterThan(gateIndex);

    const gate = steps[gateIndex];
    const run = String(gate?.['run'] ?? '');
    expect(run).toContain('npm install --global npm@latest');
    expect(run).toContain('check-trusted-publishing.js');
  });

  it('keeps the release gates that protect the published artifact', async () => {
    const workflow = asMapping(parseYamlSubset(await readRepoFile('.github/workflows/release.yml')));
    const runs = stepsOf(workflow).map((step) => String(step['run'] ?? '')).join('\n');

    for (const gate of [
      'pnpm typecheck',
      'pnpm lint',
      'pnpm test',
      'pnpm build',
      'node scripts/build-plugin.mjs --check',
      'npm pack --dry-run',
    ]) {
      expect(runs).toContain(gate);
    }
  });

  it('declares package.json repository metadata required for npm OIDC provenance', async () => {
    const pkg = JSON.parse(await readRepoFile('package.json')) as { repository?: unknown };

    expect(pkg.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/Torres7707/copilot-deliver.git',
    });
  });
});

describe('npm trusted publishing requirements', () => {
  it('compares versions like a release gate has to', () => {
    expect(isAtLeastStableVersion('22.14.0', TRUSTED_PUBLISHING_NODE_MINIMUM)).toBe(true);
    expect(isAtLeastStableVersion('22.13.9', TRUSTED_PUBLISHING_NODE_MINIMUM)).toBe(false);
    expect(isAtLeastStableVersion('22.24.0', TRUSTED_PUBLISHING_NODE_MINIMUM)).toBe(true);
    // A prerelease of the required version is lower than the stable release.
    expect(isAtLeastStableVersion('22.14.0-rc.1', TRUSTED_PUBLISHING_NODE_MINIMUM)).toBe(false);
    // A prerelease of a higher version still satisfies the minimum.
    expect(isAtLeastStableVersion('22.15.0-rc.1', TRUSTED_PUBLISHING_NODE_MINIMUM)).toBe(true);

    expect(isAtLeastStableVersion('11.5.1', TRUSTED_PUBLISHING_NPM_MINIMUM)).toBe(true);
    expect(isAtLeastStableVersion('11.5.0', TRUSTED_PUBLISHING_NPM_MINIMUM)).toBe(false);
    expect(isAtLeastStableVersion('11.6.0', TRUSTED_PUBLISHING_NPM_MINIMUM)).toBe(true);
    expect(isAtLeastStableVersion('11.5.1-beta.0', TRUSTED_PUBLISHING_NPM_MINIMUM)).toBe(false);
    expect(isAtLeastStableVersion('10.9.2', TRUSTED_PUBLISHING_NPM_MINIMUM)).toBe(false);

    // A malformed version never satisfies a requirement: the gate has to fail closed.
    for (const malformed of ['11.5.1garbage', '11.5', 'v', '', 'latest', '11.5.1.2']) {
      expect(isAtLeastStableVersion(malformed, TRUSTED_PUBLISHING_NPM_MINIMUM)).toBe(false);
    }
  });

  it('reports one actionable problem per unmet requirement', () => {
    expect(findTrustedPublishingProblems({ nodeVersion: '22.14.0', npmVersion: '11.5.1' })).toEqual([]);

    const oldNode = findTrustedPublishingProblems({ nodeVersion: '22.13.0', npmVersion: '11.5.1' });
    expect(oldNode).toHaveLength(1);
    expect(oldNode[0]).toContain('Node >= 22.14.0');

    const oldNpm = findTrustedPublishingProblems({ nodeVersion: '22.14.0', npmVersion: '11.5.0' });
    expect(oldNpm).toHaveLength(1);
    expect(oldNpm[0]).toContain('npm CLI >= 11.5.1');

    const both = findTrustedPublishingProblems({ nodeVersion: '20.0.0', npmVersion: '10.0.0' });
    expect(both).toHaveLength(2);
  });
});

describe('release documentation: trusted publishing', () => {
  it('documents the trusted publisher fields and the token-free bootstrap', async () => {
    const doc = await readRepoFile('docs/RELEASING.md');

    // The exact publisher fields npm expects.
    expect(doc).toContain('Torres7707');
    expect(doc).toContain('copilot-deliver');
    expect(doc).toContain('release.yml');
    expect(doc).toContain('npm trust github copilot-deliver');
    expect(doc).toContain('--allow-publish');

    // No token setup instructions left behind: the doc states that no token is stored, but it
    // must not tell anyone to create or store one.
    expect(doc).not.toMatch(/secrets\.NPM_TOKEN/);
    expect(doc).not.toMatch(/Granular Access Token/);
    expect(doc).not.toMatch(/Generate New Token/);

    // The first-release bootstrap must not assume a publisher can be configured for a package
    // that does not exist yet.
    expect(doc).toContain('0.0.0-stage');
    expect(doc).toContain('npm stage publish');
    expect(doc).toContain('npm stage reject');
    expect(doc).toMatch(/does not exist yet/);
    expect(doc).toMatch(/2 days/);

    // The npm version requirements are spelled out.
    expect(doc).toContain('11.5.1');
    expect(doc).toContain('11.15.0');
    expect(doc).toContain('22.14.0');

    // The package.json repository.url requirement for automatic provenance is documented.
    expect(doc).toContain('repository.url');
    expect(doc).toContain('git+https://github.com/Torres7707/copilot-deliver.git');
  });
});

describe('the YAML subset parser', () => {
  it('parses flow collections and rejects malformed ones', () => {
    expect(parseYamlSubset('types: [published, draft]')).toEqual({
      types: ['published', 'draft'],
    });
    expect(parseYamlSubset('limits: { lines: 80, branches: 75 }')).toEqual({
      limits: { lines: 80, branches: 75 },
    });
    // Nested collections and quoted values keep their commas.
    expect(parseYamlSubset('matrix: [{ id: a }, b]')).toEqual({
      matrix: [{ id: 'a' }, 'b'],
    });
    expect(parseYamlSubset('values: ["a,b", c]')).toEqual({
      values: ['a,b', 'c'],
    });

    for (const malformed of [
      'types: [published',
      'types: [published}',
      'limits: { lines: 80',
      'limits: { lines: 80]',
      'matrix: [{ id: a }, b',
      'name: "unterminated',
      "name: 'unterminated",
      'name: "quoted"trailing',
      'name: plain"quote',
    ]) {
      expect(() => parseYamlSubset(malformed)).toThrow();
    }
  });
});
