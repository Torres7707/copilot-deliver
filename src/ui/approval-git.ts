import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { UiProtocolError } from './protocol.js';

const execFileAsync = promisify(execFile);
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REGULAR_BLOB_MODES = new Set(['100644', '100755']);

export interface TreeGitEntry {
  mode: string;
  sha: string;
  path: string;
}

export interface GitBlob {
  bytes: Buffer;
  mode: string;
  blobSha: string;
}

export interface ApprovalGitClient {
  getWorktreeRoot(): Promise<string>;
  getProjectPrefix?(): Promise<string>;
  resolveRef(ref: string): Promise<string | null>;
  refExists(ref: string): Promise<boolean>;
  resolveHead(): Promise<string>;
  isAncestor(baseSha: string, headSha: string): Promise<boolean>;
  readBlobAtCommit(commitSha: string, relPath: string): Promise<GitBlob | null>;
  listTreeAtCommit?(commitSha: string): Promise<TreeGitEntry[]>;
}

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  return {
    ...env,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

function assertCommitSha(value: string, label: string): string {
  if (!SHA_PATTERN.test(value)) {
    throw new UiProtocolError(`Expected full 40-hex commit for ${label}: "${value}"`, {
      reasonCode: 'TRUST_ANCHOR_MISMATCH',
      exitCode: 2,
      details: { label, value },
    });
  }
  return value;
}

function assertSafeGitRef(ref: string): string {
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    ref.length > 256 ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.includes(' ') ||
    ref.includes('\\') ||
    ref.includes('\0') ||
    !/^refs\/(remotes|heads)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) ||
    ref.endsWith('/')
  ) {
    throw new UiProtocolError(`Unsafe or unsupported git ref: "${String(ref)}"`, {
      reasonCode: 'TRUST_ANCHOR_MISMATCH',
      exitCode: 2,
      details: { ref },
    });
  }
  return ref;
}

export class SafeApprovalGitClient implements ApprovalGitClient {
  readonly #launchRoot: string;
  #worktreeRoot: string | null;
  #projectPrefix: string;

  constructor(cwd: string) {
    this.#launchRoot = cwd;
    this.#worktreeRoot = null;
    this.#projectPrefix = '';
  }

  private async runGitRaw(
    cwd: string,
    args: string[],
    allowNonZero = false,
  ): Promise<{ exitCode: number; stdout: string; stdoutBuffer: Buffer; stderr: string }> {
    try {
      const result = await execFileAsync(
        'git',
        ['--no-replace-objects', '-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args],
        {
          encoding: 'buffer',
          env: sanitizedEnv(),
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      const stdoutBuffer = result.stdout as Buffer;
      return {
        exitCode: 0,
        stdout: stdoutBuffer.toString('utf8'),
        stdoutBuffer,
        stderr: (result.stderr as Buffer).toString('utf8'),
      };
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { code?: number | string; stdout?: Buffer; stderr?: Buffer };
      const exitCode = typeof err.code === 'number' ? err.code : 1;
      const stdoutBuffer = err.stdout instanceof Buffer ? err.stdout : Buffer.alloc(0);
      const stderr = err.stderr instanceof Buffer ? err.stderr.toString('utf8') : String(error);
      if (allowNonZero && typeof err.code === 'number') {
        return { exitCode, stdout: stdoutBuffer.toString('utf8'), stdoutBuffer, stderr };
      }
      throw new UiProtocolError(`Read-only git command failed: git ${args.join(' ')}`, {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { args, exitCode, stderr: stderr.trim() },
        cause: error,
      });
    }
  }

  private async runGit(
    args: string[],
    allowNonZero = false,
  ): Promise<{ exitCode: number; stdout: string; stdoutBuffer: Buffer; stderr: string }> {
    const cwd = await this.#gitCwd();
    return this.runGitRaw(cwd, args, allowNonZero);
  }

  async #gitCwd(): Promise<string> {
    await this.ensureProjectAnchors();
    return this.#projectRootUsedForGit();
  }

  private async ensureProjectAnchors(): Promise<{ worktreeRoot: string; prefix: string }> {
    if (this.#worktreeRoot !== null) {
      return { worktreeRoot: this.#worktreeRoot, prefix: this.#projectPrefix };
    }
    const result = await this.runGitRaw(this.#launchRoot, ['rev-parse', '--show-toplevel']);
    const top = result.stdout.trim();
    if (top.length === 0) {
      throw new UiProtocolError('Unable to resolve canonical worktree root', {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
      });
    }
    const prefixResult = await this.runGitRaw(this.#launchRoot, ['rev-parse', '--show-prefix']);
    const prefix = prefixResult.stdout.trim().replaceAll('\\', '/').replace(/\/+$/, '');
    if (
      prefix.length > 0 &&
      (prefix.startsWith('/') ||
        prefix.includes('\\') ||
        prefix.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'))
    ) {
      throw new UiProtocolError(`Unsafe project prefix inside Git worktree: ${prefix}`, {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
      });
    }
    this.#worktreeRoot = top;
    this.#projectPrefix = prefix;
    return { worktreeRoot: top, prefix };
  }

  /** Canonical project root relative to the Git worktree root ('' for the worktree itself). */
  async getProjectPrefix(): Promise<string> {
    return (await this.ensureProjectAnchors()).prefix;
  }

  /** Root the Git commands execute in; Git resolves repo-relative paths from here. */
  async getLaunchRoot(): Promise<string> {
    await this.ensureProjectAnchors();
    return this.#projectRootUsedForGit();
  }

  #projectRootUsedForGit(): string {
    const worktreeRoot = this.#worktreeRoot;
    if (worktreeRoot === null) {
      return this.#launchRoot;
    }
    if (this.#projectPrefix.length === 0) {
      return worktreeRoot;
    }
    return `${worktreeRoot}/${this.#projectPrefix}`;
  }

  async getWorktreeRoot(): Promise<string> {
    const result = await this.runGitRaw(this.#launchRoot, ['rev-parse', '--show-toplevel']);
    const top = result.stdout.trim();
    if (top.length === 0) {
      throw new UiProtocolError('Unable to resolve canonical worktree root', {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
      });
    }
    return top;
  }

  async resolveRef(ref: string): Promise<string | null> {
    const safeRef = ref === 'HEAD' ? 'HEAD' : assertSafeGitRef(ref);
    const result = await this.runGit(['rev-parse', '--verify', '--quiet', `${safeRef}^{commit}`], true);
    if (result.exitCode !== 0) {
      return null;
    }
    const sha = result.stdout.trim();
    return SHA_PATTERN.test(sha) ? sha : null;
  }

  async refExists(ref: string): Promise<boolean> {
    const safeRef = ref === 'HEAD' ? 'HEAD' : assertSafeGitRef(ref);
    const result = await this.runGit(['show-ref', '--verify', '--quiet', safeRef], true);
    if (result.exitCode === 0) {
      return true;
    }
    if (result.exitCode === 1) {
      return false;
    }
    throw new UiProtocolError(`Unable to inspect git ref ${safeRef}`, {
      reasonCode: 'POLICY_REFUSED',
      exitCode: 2,
      details: { ref: safeRef, stderr: result.stderr.trim() },
    });
  }

  async resolveHead(): Promise<string> {
    const sha = await this.resolveRef('HEAD');
    if (sha === null) {
      throw new UiProtocolError('HEAD does not resolve to a commit', {
        reasonCode: 'TRUST_ANCHOR_MISMATCH',
        exitCode: 2,
      });
    }
    return sha;
  }

  async isAncestor(baseSha: string, headSha: string): Promise<boolean> {
    assertCommitSha(baseSha, 'baseSha');
    assertCommitSha(headSha, 'headSha');
    const result = await this.runGit(['merge-base', '--is-ancestor', baseSha, headSha], true);
    if (result.exitCode === 0) {
      return true;
    }
    if (result.exitCode === 1) {
      return false;
    }
    throw new UiProtocolError('Unable to verify commit ancestry', {
      reasonCode: 'POLICY_REFUSED',
      exitCode: 2,
      details: { baseSha, headSha, stderr: result.stderr.trim() },
    });
  }

  async listTreeAtCommit(commitSha: string): Promise<TreeGitEntry[]> {
    assertCommitSha(commitSha, 'commitSha');
    const result = await this.runGit(['ls-tree', '-r', '-z', commitSha]);
    const entries: TreeGitEntry[] = [];
    for (const record of result.stdout.split('\0')) {
      if (record.length === 0) {
        continue;
      }
      const tab = record.indexOf('\t');
      if (tab < 0) {
        continue;
      }
      const meta = record.slice(0, tab).split(' ');
      const filePath = record.slice(tab + 1);
      if (meta.length < 3 || meta[0] === undefined || meta[1] === undefined || meta[2] === undefined || filePath.length === 0) {
        continue;
      }
      entries.push({ mode: meta[0], sha: meta[2], path: filePath });
    }
    return entries;
  }

  async readBlobAtCommit(commitSha: string, relPath: string): Promise<GitBlob | null> {
    assertCommitSha(commitSha, 'commitSha');
    if (
      typeof relPath !== 'string' ||
      relPath.length === 0 ||
      relPath.startsWith('/') ||
      relPath.includes('\\') ||
      relPath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new UiProtocolError(`Unsafe repo-relative path: "${String(relPath)}"`, {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
      });
    }
    await this.ensureProjectAnchors();
    const prefix = this.#projectPrefix;
    const fullPath = prefix.length > 0 ? `${prefix}/${relPath}` : relPath;
    // `ls-tree` interprets pathspecs relative to the launch directory even with `--full-tree`,
    // so run it from the worktree root and match the full repo-relative path explicitly.
    const gitCwd = this.#worktreeRoot ?? this.#launchRoot;
    const tree = await this.runGitRaw(gitCwd, ['ls-tree', '--full-tree', '-z', commitSha, '--', fullPath]);
    const entry = tree.stdout.split('\0').find((line) => line.length > 0);
    if (entry === undefined) {
      return null;
    }
    const tab = entry.indexOf('\t');
    const meta = tab >= 0 ? entry.slice(0, tab) : entry;
    const filePath = tab >= 0 ? entry.slice(tab + 1) : '';
    const parts = meta.split(' ');
    const mode = parts[0] ?? '';
    const type = parts[1] ?? '';
    const blobSha = parts[2] ?? '';
    if (filePath !== fullPath || !SHA_PATTERN.test(blobSha)) {
      throw new UiProtocolError(`Unexpected tree entry for ${relPath}`, {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
      });
    }
    if (type === 'commit' || mode === '120000' || !REGULAR_BLOB_MODES.has(mode)) {
      throw new UiProtocolError(`Non-regular file in commit for ${relPath}: mode ${mode}`, {
        reasonCode: 'POLICY_REFUSED',
        exitCode: 2,
        details: { relPath, mode, type },
      });
    }
    const blob = await this.runGitRaw(gitCwd, ['cat-file', 'blob', blobSha]);
    return { bytes: blob.stdoutBuffer, mode, blobSha };
  }
}
