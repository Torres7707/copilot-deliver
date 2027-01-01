import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  DRAFT_PROTOCOL_VERSION,
  DRAFT_TRUST,
  DraftError,
  type DraftContext,
  type DraftInputCleanupResult,
  type DraftInputPreparation,
} from './draft-types.js';
import {
  ensureSafeDirectories,
  lstatOrNull,
  resolveCanonicalRoot,
  validateDraftScope,
} from './draft-paths.js';
import { assertPathsIgnoredAndUntracked } from './draft-git.js';
import { isoUtc } from './draft-store.js';

const INPUT_DIR = '.copilot-deliver/ui-input';
const INPUT_DIR_SEGMENTS = ['.copilot-deliver', 'ui-input'];
const INPUT_PATH_PATTERN = /^\.copilot-deliver\/ui-input\/ui-input-[a-z0-9-]+\.md$/;

function resolveNow(now: Date | undefined): Date {
  if (now === undefined) {
    return new Date();
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new DraftError('POLICY_INVALID_CONTEXT', 'now must be a valid Date.', 2);
  }
  return new Date(now.getTime());
}

async function assertExistingInputDirSafe(root: string): Promise<void> {
  let current = root;
  for (const segment of INPUT_DIR_SEGMENTS) {
    current = path.join(current, segment);
    const info = await lstatOrNull(current);
    if (info === null) {
      return;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new DraftError(
        'POLICY_UNSAFE_PATH',
        `Input path component is not a safe directory: ${segment}`,
        2,
      );
    }
  }
}

function buildInputId(now: Date): string {
  return `ui-input-${now.getTime().toString(36)}-${randomBytes(6).toString('hex')}`;
}

export async function prepareDraftInput(
  ctx: DraftContext,
  options: { now?: Date } = {},
): Promise<DraftInputPreparation> {
  validateDraftScope(ctx.scope);
  const now = resolveNow(options.now ?? ctx.now);
  const root = await resolveCanonicalRoot(ctx.worktreeRoot);
  await assertExistingInputDirSafe(root);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const inputId = buildInputId(now);
    const relativePath = `${INPUT_DIR}/${inputId}.md`;
    await assertPathsIgnoredAndUntracked(root, [INPUT_DIR, relativePath]);
    const inputDir = await ensureSafeDirectories(root, INPUT_DIR_SEGMENTS);
    const absolutePath = path.join(inputDir, `${inputId}.md`);
    if (path.relative(root, absolutePath).split(path.sep).join('/') !== relativePath) {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Input path escaped the worktree.', 2);
    }
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW || 0);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(absolutePath, flags, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        continue;
      }
      if (code === 'ELOOP') {
        throw new DraftError('POLICY_UNSAFE_PATH', 'Refusing to follow a symbolic link.', 2);
      }
      throw error;
    }
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const info = await lstat(absolutePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      await unlink(absolutePath).catch(() => undefined);
      throw new DraftError('POLICY_UNSAFE_PATH', 'Prepared input path is not a safe file.', 2);
    }
    return {
      protocolVersion: DRAFT_PROTOCOL_VERSION,
      inputId,
      path: relativePath,
      artifacts: { inputPath: relativePath },
      trust: { ...DRAFT_TRUST },
      createdAt: isoUtc(now),
    };
  }
  throw new DraftError('DRAFT_IO_ERROR', 'Could not allocate a unique input file.', 1);
}

export async function cleanupDraftInput(
  ctx: DraftContext,
  relativePath: string,
): Promise<DraftInputCleanupResult> {
  validateDraftScope(ctx.scope);
  if (typeof relativePath !== 'string' || !INPUT_PATH_PATTERN.test(relativePath)) {
    throw new DraftError(
      'POLICY_UNSAFE_PATH',
      'Only a prepared ui-input file path can be cleaned up.',
      2,
    );
  }
  const root = await resolveCanonicalRoot(ctx.worktreeRoot);
  const segments = relativePath.split('/');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] ?? '');
    const info = await lstatOrNull(current);
    if (info === null) {
      return { path: relativePath, removed: false };
    }
    if (info.isSymbolicLink()) {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Refusing to follow a symbolic link.', 2);
    }
    const isLast = index === segments.length - 1;
    if (isLast && !info.isFile()) {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Prepared input path is not a regular file.', 2);
    }
    if (!isLast && !info.isDirectory()) {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Prepared input parent is not a directory.', 2);
    }
  }
  try {
    await unlink(current);
    return { path: relativePath, removed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { path: relativePath, removed: false };
    }
    throw error;
  }
}
