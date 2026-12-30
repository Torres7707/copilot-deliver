import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError, NotImplementedError } from './errors.js';
import { ExecGitClient, type GitClient } from './git.js';

export interface WorktreeHandle {
  slug: string;
  branch: string;
  path: string;
  baseRef: string;
  reused: boolean;
}

export interface PrepareWorkspaceOptions {
  repoRoot: string;
  slug: string;
  worktreeDir: string;
  branchPrefix: string;
  baseRef?: string;
}

export interface RuntimeAdapter {
  readonly kind: 'local' | 'github-actions';
  prepareWorkspace(opts: PrepareWorkspaceOptions): Promise<WorktreeHandle>;
  cleanupWorkspace(repoRoot: string, handle: WorktreeHandle, force?: boolean): Promise<void>;
}

function validateSlug(slug: string): void {
  const trimmed = slug.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    throw new ConfigError(`Invalid workspace slug: "${slug}"`, { slug });
  }
}

async function normalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

export class LocalWorktreeRuntime implements RuntimeAdapter {
  readonly kind = 'local' as const;
  private readonly git: GitClient;

  constructor(git: GitClient = new ExecGitClient()) {
    this.git = git;
  }

  async prepareWorkspace(opts: PrepareWorkspaceOptions): Promise<WorktreeHandle> {
    validateSlug(opts.slug);

    const branch = `${opts.branchPrefix}${opts.slug}`;
    const targetPath = path.resolve(opts.repoRoot, opts.worktreeDir, opts.slug);
    const normalizedTarget = await normalizePath(targetPath);
    const baseRef = opts.baseRef ?? (await this.git.getCurrentBranch(opts.repoRoot));

    const existing = await this.git.worktreeList(opts.repoRoot);
    for (const entry of existing) {
      const normalizedEntryPath = await normalizePath(entry.path);
      if (normalizedEntryPath === normalizedTarget || entry.branch === branch) {
        return {
          slug: opts.slug,
          branch: entry.branch ?? branch,
          path: entry.path,
          baseRef,
          reused: true,
        };
      }
    }

    await this.git.worktreeAdd(opts.repoRoot, targetPath, branch, baseRef);
    return {
      slug: opts.slug,
      branch,
      path: targetPath,
      baseRef,
      reused: false,
    };
  }

  async cleanupWorkspace(
    repoRoot: string,
    handle: WorktreeHandle,
    force = false,
  ): Promise<void> {
    await this.git.worktreeRemove(repoRoot, handle.path, force);
  }
}

export class GitHubActionsRuntimeAdapter implements RuntimeAdapter {
  readonly kind = 'github-actions' as const;

  prepareWorkspace(_opts: PrepareWorkspaceOptions): Promise<WorktreeHandle> {
    return Promise.reject(
      new NotImplementedError('GitHubActionsRuntimeAdapter is reserved for v0.2'),
    );
  }

  cleanupWorkspace(
    _repoRoot: string,
    _handle: WorktreeHandle,
    _force?: boolean,
  ): Promise<void> {
    return Promise.reject(
      new NotImplementedError('GitHubActionsRuntimeAdapter is reserved for v0.2'),
    );
  }
}
