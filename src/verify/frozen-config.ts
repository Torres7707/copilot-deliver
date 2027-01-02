import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CONFIG_FILENAME,
  type DeliverConfig,
  loadConfig,
  parseConfigJson,
} from '../core/config.js';
import type { GitClient } from '../core/git.js';

export type VerifyConfigSource = 'base-ref' | 'working-tree' | 'frozen';

export interface VerifyConfigLoadOptions {
  frozenRef?: string;
}

export function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

export async function resolveWithExistingParent(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    const parent = path.dirname(targetPath);
    if (parent === targetPath) {
      return targetPath;
    }
    const resolvedParent = await resolveWithExistingParent(parent);
    return path.join(resolvedParent, path.basename(targetPath));
  }
}

export async function toRepoRelativePath(
  cwd: string,
  repoRoot: string,
  targetPath: string,
): Promise<string | null> {
  const realCwd = await realpath(cwd).catch(() => cwd);
  const realRepoRoot = await realpath(repoRoot).catch(() => repoRoot);
  const absTarget = path.isAbsolute(targetPath) ? targetPath : path.resolve(realCwd, targetPath);
  const resolvedTarget = await resolveWithExistingParent(absTarget);
  const rel = path.relative(realRepoRoot, resolvedTarget);
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return toPosixPath(rel);
}

export async function loadVerifyConfig(
  cwd: string,
  _env: NodeJS.ProcessEnv,
  git: GitClient,
  configPath?: string,
  options: VerifyConfigLoadOptions = {},
): Promise<{ config: DeliverConfig; configSource: VerifyConfigSource }> {
  if (options.frozenRef !== undefined) {
    const relPath = (configPath ?? DEFAULT_CONFIG_FILENAME).replaceAll('\\', '/').replace(/^\.\//, '');
    if (!(await git.isGitRepo(cwd))) {
      throw new Error('Frozen configuration requires a git worktree');
    }
    const raw = await git.getFileAtRef(cwd, options.frozenRef, relPath);
    if (raw === null) {
      throw new Error(`Frozen configuration is missing at ${options.frozenRef}:${relPath}`);
    }
    return {
      config: parseConfigJson(raw, `${options.frozenRef}:${relPath}`),
      configSource: 'frozen',
    };
  }
  if (await git.isGitRepo(cwd)) {
    const repoRoot = await git.getRepoRoot(cwd).catch(() => cwd);
    const relPath = await toRepoRelativePath(
      cwd,
      repoRoot,
      configPath ?? DEFAULT_CONFIG_FILENAME,
    );
    if (relPath !== null) {
      for (const ref of ['origin/main', 'main']) {
        const resolved = await git.resolveRef(cwd, ref);
        if (resolved !== null) {
          const raw = await git.getFileAtRef(cwd, ref, relPath);
          if (raw !== null) {
            return {
              config: parseConfigJson(raw, `${ref}:${relPath}`),
              configSource: 'base-ref',
            };
          }
        }
      }
    }
  }

  return {
    config: await loadConfig(cwd, configPath),
    configSource: 'working-tree',
  };
}
