import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function readRepoFile(relativePath: string): Promise<string> {
  return readFile(path.join(repoRoot, relativePath), 'utf8');
}

describe('release workflow: npm trusted publishing', () => {
  it('authenticates through OIDC and stores no npm token', async () => {
    const workflow = await readRepoFile('.github/workflows/release.yml');

    // No long-lived npm credential anywhere in the release pipeline: neither the secret is
    // read nor is a token environment variable assigned to a step.
    expect(workflow).not.toMatch(/secrets\.NPM_TOKEN/);
    expect(workflow).not.toMatch(/NODE_AUTH_TOKEN\s*:/);

    // Minimal permissions: read the repository, mint an OIDC token, nothing else.
    const permissionsBlock = /permissions:\n((?: {2}.*\n)+)/.exec(workflow)?.[1] ?? '';
    expect(permissionsBlock).toContain('contents: read');
    expect(permissionsBlock).toContain('id-token: write');
    const granted = [...permissionsBlock.matchAll(/^ {2}([a-z-]+):\s*(\S+)/gm)].map(
      (match) => `${match[1]}: ${match[2]}`,
    );
    expect(granted.sort()).toEqual(['contents: read', 'id-token: write']);

    // The publish step itself carries no token.
    const publishStep = /- name: Publish to npm\n((?: {8}.*\n)+)/.exec(workflow)?.[1] ?? '';
    expect(publishStep).toContain('npm publish');
    expect(publishStep).not.toMatch(/env:/);
    expect(publishStep).not.toMatch(/NODE_AUTH_TOKEN\s*:/);

    // The registry is still selected; npm performs the OIDC exchange itself.
    expect(workflow).toContain("registry-url: 'https://registry.npmjs.org'");
  });

  it('gates the publish on the npm and Node versions npm requires for trusted publishing', async () => {
    const workflow = await readRepoFile('.github/workflows/release.yml');

    expect(workflow).toContain('npm install --global npm@latest');
    expect(workflow).toContain('22.14.0');
    expect(workflow).toContain('11.5.1');
    expect(workflow).toMatch(/npm trusted publishing requires Node >= 22\.14\.0/);
    expect(workflow).toMatch(/npm trusted publishing requires npm CLI >= 11\.5\.1/);
  });

  it('keeps the release gates that protect the published artifact', async () => {
    const workflow = await readRepoFile('.github/workflows/release.yml');

    for (const gate of [
      'pnpm typecheck',
      'pnpm lint',
      'pnpm test',
      'pnpm build',
      'node scripts/build-plugin.mjs --check',
      'npm pack --dry-run',
    ]) {
      expect(workflow).toContain(gate);
    }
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
  });
});
