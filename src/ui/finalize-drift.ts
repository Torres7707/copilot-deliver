import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';

export interface UiFinalizeDriftInput {
  cwd: string;
  /** The recorded delivery commit H. */
  expectedCommit?: string;
  /** The recorded tree of H. */
  expectedTree?: string;
  /** The recorded SHA-256 of the specification bytes. */
  expectedSpecSha256?: string;
  specPath?: string;
  commandRunner?: CommandRunner;
}

export interface UiFinalizeDriftResult {
  fresh: boolean;
  reasons: string[];
}

async function gitValue(
  runner: CommandRunner,
  cwd: string,
  args: string[],
): Promise<string | null> {
  const result = await runner.run('git', args, { cwd });
  if (result.exitCode !== 0) {
    return null;
  }
  return result.stdout.trim();
}

/**
 * Detects drift between the recorded delivery facts and the current worktree. A drift seen
 * here is permanently recorded by `finalize` (or a locked next/step) as `stale`.
 */
export async function detectUiFinalizeDrift(
  input: UiFinalizeDriftInput,
): Promise<UiFinalizeDriftResult> {
  const runner = input.commandRunner ?? new NodeCommandRunner();
  const cwd = path.resolve(input.cwd);
  const reasons: string[] = [];

  if (input.expectedCommit !== undefined) {
    const head = await gitValue(runner, cwd, ['rev-parse', 'HEAD']);
    if (head !== input.expectedCommit) {
      reasons.push(
        `commit drift: HEAD ${head ?? 'unknown'} is not the recorded commit ${input.expectedCommit}`,
      );
    }
  }
  if (input.expectedTree !== undefined) {
    const tree = await gitValue(runner, cwd, ['rev-parse', 'HEAD^{tree}']);
    if (tree !== input.expectedTree) {
      reasons.push(`tree drift: HEAD tree ${tree ?? 'unknown'} is not the recorded tree`);
    }
  }
  if (input.expectedSpecSha256 !== undefined && input.specPath !== undefined) {
    const specPath = path.resolve(cwd, input.specPath);
    const relative = path.relative(cwd, specPath);
    if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
      reasons.push('spec drift: the specification path escapes the worktree');
    } else {
      const bytes = await readFile(specPath).catch(() => null);
      if (bytes === null) {
        reasons.push(`spec drift: ${input.specPath} is missing`);
      } else {
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== input.expectedSpecSha256) {
          reasons.push(`spec drift: ${input.specPath} no longer matches the recorded digest`);
        }
      }
    }
  }

  return { fresh: reasons.length === 0, reasons };
}
