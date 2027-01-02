import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';

/**
 * The narrow git surface T13 needs. Every call is a fixed argv (never a shell string),
 * so no wrapper or compound command can smuggle in `git add -A` or `--no-verify`.
 */
export interface UiCommitIo {
  stagedPaths(cwd: string): Promise<string[]>;
  addPaths(cwd: string, paths: readonly string[]): Promise<void>;
  writeTree(cwd: string): Promise<string>;
  commit(cwd: string, message: string): Promise<{ ok: boolean; stdout: string; stderr: string }>;
  headSha(cwd: string): Promise<string>;
  headTreeSha(cwd: string): Promise<string>;
  headSubject(cwd: string): Promise<string>;
  headParentSha(cwd: string): Promise<string | null>;
  changedPathsOfHead(cwd: string): Promise<string[]>;
}

function splitNul(value: string): string[] {
  return value.split('\0').filter((entry) => entry.length > 0);
}

export function createUiCommitIo(runner?: CommandRunner): UiCommitIo {
  const exec = runner ?? new NodeCommandRunner();
  const run = async (
    cwd: string,
    args: string[],
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
    const result = await exec.run('git', args, { cwd });
    return {
      ok: result.exitCode === 0,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  return {
    async stagedPaths(cwd) {
      const result = await run(cwd, ['diff', '--cached', '--name-only', '-z']);
      return splitNul(result.stdout);
    },
    async addPaths(cwd, paths) {
      if (paths.length === 0) {
        return;
      }
      const result = await run(cwd, ['add', '--', ...paths]);
      if (!result.ok) {
        throw new UiProtocolError(
          `Refusing to stage: git add failed (${result.stderr.trim() || 'unknown error'})`,
          {
            reasonCode: 'COMMIT_REFUSED',
            exitCode: 2,
            details: { paths: [...paths], stderr: result.stderr.trim() },
          },
        );
      }
    },
    async writeTree(cwd) {
      const result = await run(cwd, ['write-tree']);
      return result.stdout.trim();
    },
    async commit(cwd, message) {
      // No --no-verify (hook bypass) and no -a/--all (auto add): hooks and the index decide.
      const result = await run(cwd, ['commit', '-m', message]);
      return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
    },
    async headSha(cwd) {
      const result = await run(cwd, ['rev-parse', 'HEAD']);
      return result.stdout.trim();
    },
    async headTreeSha(cwd) {
      const result = await run(cwd, ['rev-parse', 'HEAD^{tree}']);
      return result.stdout.trim();
    },
    async headSubject(cwd) {
      const result = await run(cwd, ['log', '-1', '--format=%s']);
      return result.stdout.trim();
    },
    async headParentSha(cwd) {
      const result = await run(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^']);
      return result.ok ? result.stdout.trim() : null;
    },
    async changedPathsOfHead(cwd) {
      const result = await run(cwd, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        '-z',
        'HEAD',
      ]);
      return splitNul(result.stdout);
    },
  };
}
