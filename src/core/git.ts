import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ExternalToolError } from './errors.js';
import { type CommandResult, type CommandRunner, NodeCommandRunner } from './exec.js';

export type DiffStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';

export interface DiffEntry {
  status: DiffStatus;
  path: string;
  oldPath?: string;
  similarity?: number;
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  bare?: boolean;
}

export interface GitClient {
  isGitRepo(cwd: string): Promise<boolean>;
  getRepoRoot(cwd: string): Promise<string>;
  getCurrentBranch(cwd: string): Promise<string>;
  getHeadSha(cwd: string): Promise<string>;
  resolveRef(cwd: string, ref: string): Promise<string | null>;
  getMergeBase(cwd: string, baseRef: string, headRef?: string): Promise<string>;
  getDiffNameStatus(cwd: string, baseRef: string, headRef?: string): Promise<DiffEntry[]>;
  getDiffWorkingTreeNameStatus(cwd: string, baseRef: string): Promise<DiffEntry[]>;
  listUntrackedFiles(cwd: string): Promise<string[]>;
  listIgnoredFiles(cwd: string): Promise<string[]>;
  getFileAtRef(cwd: string, ref: string, filePath: string): Promise<string | null>;
  getDiffPatch(
    cwd: string,
    baseRef: string,
    headRef?: string,
    paths?: string[],
  ): Promise<string>;
  getStatusPorcelain(cwd: string): Promise<string[]>;
  worktreeAdd(cwd: string, worktreePath: string, branch: string, baseRef?: string): Promise<void>;
  worktreeRemove(cwd: string, worktreePath: string, force?: boolean): Promise<void>;
  worktreeList(cwd: string): Promise<WorktreeEntry[]>;
  addAllAndCommit(cwd: string, message: string): Promise<string>;
  pushBranch(cwd: string, branch: string, setUpstream?: boolean, remote?: string): Promise<void>;
  getRemoteUrl(cwd: string, remote?: string): Promise<string | null>;
}

const VALID_DIFF_STATUSES = new Set<string>(['A', 'M', 'D', 'R', 'C', 'T', 'U']);

function toDiffStatus(raw: string): DiffStatus {
  const code = raw.charAt(0).toUpperCase();
  if (VALID_DIFF_STATUSES.has(code)) {
    return code as DiffStatus;
  }
  return 'M';
}

export function parseNameStatusZ(output: string): DiffEntry[] {
  if (output.length === 0) {
    return [];
  }

  const tokens = output.split('\0');
  const entries: DiffEntry[] = [];
  let index = 0;

  while (index < tokens.length) {
    const rawStatus = tokens[index];
    if (!rawStatus) {
      index += 1;
      continue;
    }

    const status = toDiffStatus(rawStatus);
    if (status === 'R' || status === 'C') {
      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        const scoreText = rawStatus.slice(1);
        const similarity = /^\d+$/.test(scoreText) ? Number.parseInt(scoreText, 10) : undefined;
        entries.push({
          status,
          path: newPath,
          oldPath,
          similarity,
        });
      }
      index += 3;
    } else {
      const filePath = tokens[index + 1];
      if (filePath !== undefined) {
        entries.push({ status, path: filePath });
      }
      index += 2;
    }
  }

  return entries;
}

export function parseWorktreeListPorcelain(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.length === 0) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }

    if (line.startsWith('worktree ')) {
      if (current) {
        entries.push(current);
      }
      current = { path: line.slice('worktree '.length) };
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length);
    } else if (current && line.startsWith('branch ')) {
      const fullRef = line.slice('branch '.length);
      current.branch = fullRef.startsWith('refs/heads/')
        ? fullRef.slice('refs/heads/'.length)
        : fullRef;
    } else if (current && line === 'bare') {
      current.bare = true;
    }
  }

  if (current) {
    entries.push(current);
  }
  return entries;
}

export class ExecGitClient implements GitClient {
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner = new NodeCommandRunner()) {
    this.runner = runner;
  }

  private async execGit(cwd: string, args: string[], context: string): Promise<CommandResult> {
    const result = await this.runner.run('git', args, { cwd });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
      throw new ExternalToolError(`git ${context} failed: ${detail}`, {
        command: `git ${args.join(' ')}`,
        exitCode: result.exitCode,
        stderr: result.stderr,
      });
    }
    return result;
  }

  async isGitRepo(cwd: string): Promise<boolean> {
    const result = await this.runner.run('git', ['rev-parse', '--is-inside-work-tree'], { cwd });
    return result.exitCode === 0 && result.stdout.trim() === 'true';
  }

  async getRepoRoot(cwd: string): Promise<string> {
    const result = await this.execGit(cwd, ['rev-parse', '--show-toplevel'], 'rev-parse --show-toplevel');
    return result.stdout.trim();
  }

  async getCurrentBranch(cwd: string): Promise<string> {
    const result = await this.execGit(
      cwd,
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      'rev-parse --abbrev-ref HEAD',
    );
    return result.stdout.trim();
  }

  async getHeadSha(cwd: string): Promise<string> {
    const result = await this.execGit(cwd, ['rev-parse', 'HEAD'], 'rev-parse HEAD');
    return result.stdout.trim();
  }

  async resolveRef(cwd: string, ref: string): Promise<string | null> {
    const result = await this.runner.run(
      'git',
      ['rev-parse', '--verify', '--quiet', ref],
      { cwd },
    );
    if (result.exitCode !== 0) {
      return null;
    }
    const sha = result.stdout.trim();
    return sha.length > 0 ? sha : null;
  }

  async getMergeBase(cwd: string, baseRef: string, headRef = 'HEAD'): Promise<string> {
    const result = await this.execGit(
      cwd,
      ['merge-base', baseRef, headRef],
      `merge-base ${baseRef} ${headRef}`,
    );
    return result.stdout.trim();
  }

  async getDiffNameStatus(
    cwd: string,
    baseRef: string,
    headRef = 'HEAD',
  ): Promise<DiffEntry[]> {
    const result = await this.execGit(
      cwd,
      ['-c', 'core.quotepath=false', 'diff', '-M', '--name-status', '-z', `${baseRef}...${headRef}`],
      `diff -M --name-status ${baseRef}...${headRef}`,
    );
    return parseNameStatusZ(result.stdout);
  }

  async getDiffWorkingTreeNameStatus(cwd: string, baseRef: string): Promise<DiffEntry[]> {
    const result = await this.execGit(
      cwd,
      ['-c', 'core.quotepath=false', 'diff', '-M', '--name-status', '-z', baseRef],
      `diff -M --name-status ${baseRef}`,
    );
    return parseNameStatusZ(result.stdout);
  }

  async listUntrackedFiles(cwd: string): Promise<string[]> {
    const result = await this.execGit(
      cwd,
      ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      'ls-files --others --exclude-standard',
    );
    return result.stdout.split('\0').filter((entry) => entry.length > 0);
  }

  async listIgnoredFiles(cwd: string): Promise<string[]> {
    const result = await this.execGit(
      cwd,
      [
        '-c',
        'core.quotepath=false',
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '-z',
        '--',
        '.',
        ':!node_modules',
        ':!node_modules/**',
      ],
      'ls-files --others --ignored --exclude-standard',
    );
    return result.stdout
      .split('\0')
      .filter((entry) => {
        if (entry.length === 0) {
          return false;
        }
        const normalized = entry.replaceAll('\\', '/');
        return (
          normalized !== 'node_modules' &&
          !normalized.startsWith('node_modules/') &&
          !normalized.includes('/node_modules/')
        );
      });
  }

  async getFileAtRef(cwd: string, ref: string, filePath: string): Promise<string | null> {
    const normalizedPath = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
    const result = await this.runner.run('git', ['show', `${ref}:${normalizedPath}`], { cwd });
    if (result.exitCode !== 0) {
      return null;
    }
    return result.stdout;
  }

  async getDiffPatch(
    cwd: string,
    baseRef: string,
    headRef = 'HEAD',
    paths?: string[],
  ): Promise<string> {
    const args = ['-c', 'core.quotepath=false', 'diff', '-M', `${baseRef}...${headRef}`];
    if (paths && paths.length > 0) {
      args.push('--', ...paths);
    }
    const result = await this.execGit(cwd, args, `diff -M ${baseRef}...${headRef}`);
    return result.stdout;
  }

  async getStatusPorcelain(cwd: string): Promise<string[]> {
    const result = await this.execGit(
      cwd,
      ['-c', 'core.quotepath=false', 'status', '--porcelain'],
      'status --porcelain',
    );
    return result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  }

  async worktreeAdd(
    cwd: string,
    worktreePath: string,
    branch: string,
    baseRef?: string,
  ): Promise<void> {
    await mkdir(path.dirname(worktreePath), { recursive: true });
    const existingBranch = await this.resolveRef(cwd, `refs/heads/${branch}`);
    const args = existingBranch
      ? ['worktree', 'add', worktreePath, branch]
      : baseRef
        ? ['worktree', 'add', '-b', branch, worktreePath, baseRef]
        : ['worktree', 'add', '-b', branch, worktreePath];
    await this.execGit(cwd, args, `worktree add ${worktreePath}`);
  }

  async worktreeRemove(cwd: string, worktreePath: string, force = false): Promise<void> {
    const args = force
      ? ['worktree', 'remove', '--force', worktreePath]
      : ['worktree', 'remove', worktreePath];
    await this.execGit(cwd, args, `worktree remove ${worktreePath}`);
  }

  async worktreeList(cwd: string): Promise<WorktreeEntry[]> {
    const result = await this.execGit(
      cwd,
      ['worktree', 'list', '--porcelain'],
      'worktree list --porcelain',
    );
    return parseWorktreeListPorcelain(result.stdout);
  }

  async addAllAndCommit(cwd: string, message: string): Promise<string> {
    await this.execGit(cwd, ['add', '-A'], 'add -A');
    await this.execGit(cwd, ['commit', '-m', message], 'commit');
    return this.getHeadSha(cwd);
  }

  async pushBranch(
    cwd: string,
    branch: string,
    setUpstream = true,
    remote = 'origin',
  ): Promise<void> {
    const args = setUpstream ? ['push', '-u', remote, branch] : ['push', remote, branch];
    await this.execGit(cwd, args, `push ${remote} ${branch}`);
  }

  async getRemoteUrl(cwd: string, remote = 'origin'): Promise<string | null> {
    const result = await this.runner.run('git', ['remote', 'get-url', remote], { cwd });
    if (result.exitCode !== 0) {
      return null;
    }
    const url = result.stdout.trim();
    return url.length > 0 ? url : null;
  }
}
