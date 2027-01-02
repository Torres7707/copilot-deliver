/**
 * Typed wrappers for file I/O operations with configurable case-alias checking.
 * - Record files (op/run records) check for case aliases to prevent collision bugs
 * - Lock files disable case-alias checking since they use random/unique names
 */

import type { FileAccessOptions } from './store-atomic.js';
import {
  readFileIfExists as _readFileIfExists,
  removeFileIfExists as _removeFileIfExists,
} from './store-atomic.js';

/**
 * Read a record file (op record, run record, etc.) with case-alias checking enabled.
 * This ensures that requests using different case (e.g., 'OP-1' instead of 'op-1')
 * fail with UNSAFE_PATH before the file is read.
 */
export async function readRecordFileIfExists(
  filePath: string,
  options?: Omit<FileAccessOptions, 'checkCaseAlias'>,
): Promise<string | null> {
  return _readFileIfExists(filePath, { ...options, checkCaseAlias: true });
}

/**
 * Remove a record file with case-alias checking enabled.
 */
export async function removeRecordFileIfExists(
  filePath: string,
  options?: Omit<FileAccessOptions, 'checkCaseAlias'>,
): Promise<boolean> {
  return _removeFileIfExists(filePath, { ...options, checkCaseAlias: true });
}

/**
 * Read a lock file (worktree lock, ownership claim, etc.) without case-alias checking.
 * Lock files use random/unique names, so case-alias checking is unnecessary and would
 * add unnecessary overhead to lock operations.
 */
export async function readLockFileIfExists(
  filePath: string,
  options?: FileAccessOptions,
): Promise<string | null> {
  return _readFileIfExists(filePath, { ...options, checkCaseAlias: false });
}

/**
 * Remove a lock file without case-alias checking.
 */
export async function removeLockFileIfExists(
  filePath: string,
  options?: FileAccessOptions,
): Promise<boolean> {
  return _removeFileIfExists(filePath, { ...options, checkCaseAlias: false });
}
