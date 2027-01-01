import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { computeWorktreeKey } from '../../src/ui/scope-ids.js';

const execFileAsync = promisify(execFile);

export const SPEC_REL_PATH = 'docs/specs/order-export.md';
export const SPEC_CONTENT = '# Order Export\n\n## Summary\n\nExport filtered orders.\n';
export const REGISTRY_REL_PATH = '.github/copilot-deliver/trusted-specs.json';
export const CONFIG_REL_PATH = '.copilot-deliver.json';

export const tempDirs: string[] = [];

export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: sanitizedGitEnv(),
  });
  return result.stdout;
}

export async function gitHashBlob(root: string, content: string): Promise<string> {
  const inputPath = await writeRepoFile(root, '.git/approval-test-blob-input', content);
  const result = await execFileAsync(
    'git',
    ['-C', root, 'hash-object', '-w', '--path', CONFIG_REL_PATH, inputPath],
    { encoding: 'utf8', env: sanitizedGitEnv() },
  );
  return result.stdout.trim();
}

export function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  return env;
}

export async function makeTempDir(prefix = 'copilot-deliver-approval-'): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

export async function cleanupTempDirs(): Promise<void> {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function writeRepoFile(root: string, relPath: string, content: string): Promise<string> {
  const target = path.join(root, relPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return target;
}

export interface ApprovalFixtureOptions {
  config?: Record<string, unknown>;
  originMainConfig?: Record<string, unknown> | null;
  mainConfig?: Record<string, unknown> | null;
  specContent?: string;
  specAtBase?: boolean;
  specInWorktree?: boolean;
  registryAtBase?: boolean;
  registryOverride?: unknown;
  branch?: string;
}

export interface ApprovalFixture {
  root: string;
  baseSha: string;
  headSha: string;
  worktreeKey: string;
  specSha: string;
  configRaw: string;
}

export async function createApprovalFixture(
  options: ApprovalFixtureOptions = {},
): Promise<ApprovalFixture> {
  const root = await makeTempDir();
  await git(root, ['init', '-q']);
  await git(root, ['config', 'user.email', 'test@example.com']);
  await git(root, ['config', 'user.name', 'Test User']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeRepoFile(root, '.gitignore', '.copilot-deliver/\n');

  const configRaw = JSON.stringify(options.config ?? { mode: 'enforce' }, null, 2);
  await writeRepoFile(root, CONFIG_REL_PATH, configRaw);
  await writeRepoFile(root, 'README.md', '# Fixture\n');
  const specContent = options.specContent ?? SPEC_CONTENT;
  if (options.specAtBase !== false) {
    await writeRepoFile(root, SPEC_REL_PATH, specContent);
  }
  if (options.registryAtBase !== false) {
    const entry = {
      version: 1,
      specs: [
        {
          path: SPEC_REL_PATH,
          sha256: sha256(specContent),
          approvedBy: 'maintainers',
          approvedAt: '2027-01-15',
          source: 'governance-pr-123',
        },
      ],
    };
    await writeRepoFile(root, REGISTRY_REL_PATH, JSON.stringify(options.registryOverride ?? entry, null, 2));
  }
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'base']);
  const baseSha = (await git(root, ['rev-parse', 'HEAD'])).trim();
  await git(root, ['update-ref', 'refs/remotes/origin/main', baseSha]);
  await git(root, ['update-ref', 'refs/heads/main', baseSha]);

  const branch = options.branch ?? 'refs/heads/deliver/order-export';
  await git(root, ['checkout', '-q', '-b', branch.replace(/^refs\/heads\//, '')]);
  await writeRepoFile(root, 'work.txt', 'work\n');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'feature']);
  const headSha = (await git(root, ['rev-parse', 'HEAD'])).trim();

  if (options.originMainConfig === null) {
    await git(root, ['update-ref', '-d', 'refs/remotes/origin/main']);
  } else if (options.originMainConfig !== undefined) {
    await writeRepoFile(root, CONFIG_REL_PATH, JSON.stringify(options.originMainConfig, null, 2));
    await git(root, ['add', CONFIG_REL_PATH]);
    await git(root, ['commit', '-q', '-m', 'origin main config']);
    const originSha = (await git(root, ['rev-parse', 'HEAD'])).trim();
    await git(root, ['update-ref', 'refs/remotes/origin/main', originSha]);
    await git(root, ['reset', '--hard', '-q', headSha]);
    await writeRepoFile(root, CONFIG_REL_PATH, configRaw);
  }
  if (options.mainConfig === null) {
    await git(root, ['update-ref', '-d', 'refs/heads/main']);
  } else if (options.mainConfig !== undefined) {
    await writeRepoFile(root, CONFIG_REL_PATH, JSON.stringify(options.mainConfig, null, 2));
    await git(root, ['add', CONFIG_REL_PATH]);
    await git(root, ['commit', '-q', '-m', 'main config']);
    const mainSha = (await git(root, ['rev-parse', 'HEAD'])).trim();
    await git(root, ['update-ref', 'refs/heads/main', mainSha]);
    await git(root, ['reset', '--hard', '-q', headSha]);
    await writeRepoFile(root, CONFIG_REL_PATH, configRaw);
  }
  if (options.specInWorktree === false) {
    await rm(path.join(root, SPEC_REL_PATH), { force: true });
  }

  return {
    root,
    baseSha,
    headSha,
    worktreeKey: computeWorktreeKey({
      gitCommonDir: await realpath(path.join(root, '.git')),
      gitDir: await realpath(path.join(root, '.git')),
      worktreeRoot: root,
      projectRoot: root,
    }),
    specSha: sha256(specContent),
    configRaw,
  };
}
