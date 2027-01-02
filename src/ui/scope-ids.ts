import { createHash } from 'node:crypto';
import { UiProtocolError } from './protocol.js';

export const UI_NAMESPACE = 'ui-v1';
export const UI_WORKTREE_KEY_PATTERN = /^w-[0-9a-f]{16}$/;
export const UI_SCOPE_PATTERN = /^s-[0-9a-f]{16}$/;
// A token is one path component: ascii word characters plus dot, underscore and hyphen.
const UI_TOKEN_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*|\.[A-Za-z0-9._-]+)$/;
const UI_DOT_ONLY_PATTERN = /^\.+$/;
const UI_RESERVED_TOKEN_PREFIX = '.tmp-';
const BRANCH_REF_PATTERN = /^refs\/heads\/[^\s]+$/;

// Identifiers are bounded so every derived file name stays inside the filesystem limit.
export const UI_MAX_ID_LENGTH = 128;
export const UI_MAX_FILENAME_BYTES = 255;
const UI_ID_DIGEST_LENGTH = 32;

export interface WorktreeIdentity {
  gitCommonDir: string;
  gitDir: string;
  worktreeRoot: string;
  projectRoot: string;
}

function sha256Short(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

// Stable, collision-resistant digest of one identifier. Marker file names use it so that a
// long or adversarial identifier can never push a file name past the filesystem limit.
export function uiIdDigest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, UI_ID_DIGEST_LENGTH);
}

export function uiFileNameBytes(name: string): number {
  return Buffer.byteLength(name, 'utf8');
}

export function assertUiFileNameLength(name: string, label: string): string {
  const bytes = uiFileNameBytes(name);
  if (bytes > UI_MAX_FILENAME_BYTES) {
    throw new UiProtocolError(
      `${label} exceeds the ${UI_MAX_FILENAME_BYTES}-byte file name limit`,
      {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
        details: { label, bytes },
      },
    );
  }
  return name;
}

function normalizeIdentityPath(value: string): string {
  if (process.platform === 'win32') {
    return value.replaceAll('\\', '/');
  }
  return value;
}

export function assertWorktreeKey(worktreeKey: string): string {
  if (!UI_WORKTREE_KEY_PATTERN.test(worktreeKey)) {
    throw new UiProtocolError(`Invalid worktreeKey: "${worktreeKey}"`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { worktreeKey },
    });
  }
  return worktreeKey;
}

export function assertScopeId(scope: string): string {
  if (!UI_SCOPE_PATTERN.test(scope)) {
    throw new UiProtocolError(`Invalid scope: "${scope}"`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { scope },
    });
  }
  return scope;
}

export function assertSafeUiToken(value: string, label: string): string {
  // A leading dot is only a directory reference when the whole component is dots, so
  // names such as "..cache" stay legal while "." and ".." remain rejected.
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > UI_MAX_ID_LENGTH ||
    UI_DOT_ONLY_PATTERN.test(value) ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.startsWith(UI_RESERVED_TOKEN_PREFIX) ||
    !UI_TOKEN_PATTERN.test(value)
  ) {
    throw new UiProtocolError(`Unsafe ${label}: "${value}"`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { label, value },
    });
  }
  return value;
}

// A run id names both a state file (<runId>.json) and an op directory (<runId>/ops) inside
// the same scope directory, so a run id that ends in the state-file suffix would let one run's
// file collide with another run's directory. The suffix check is case-insensitive because
// macOS and Windows file systems compare names case-insensitively.
export const UI_RESERVED_RUN_ID_SUFFIXES = ['.json'] as const;
const UI_RESERVED_RUN_ID_SUFFIX_PATTERN = /\.json$/i;

export function assertSafeUiRunId(runId: string): string {
  const safe = assertSafeUiToken(runId, 'runId');
  if (UI_RESERVED_RUN_ID_SUFFIX_PATTERN.test(safe)) {
    throw new UiProtocolError(`Reserved runId: "${safe}"`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { runId: safe, reservedSuffixes: [...UI_RESERVED_RUN_ID_SUFFIXES] },
    });
  }
  return safe;
}

export function assertBranchRef(branchRef: string): string {
  if (
    branchRef.length === 0 ||
    branchRef.includes('..') ||
    !BRANCH_REF_PATTERN.test(branchRef)
  ) {
    throw new UiProtocolError(`Expected full branch ref (refs/heads/...): "${branchRef}"`, {
      reasonCode: 'INVALID_BRANCH_REF',
      exitCode: 2,
      details: { branchRef },
    });
  }
  return branchRef;
}

export function assertGeneration(generation: number): number {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new UiProtocolError(`Invalid generation: ${String(generation)}`, {
      reasonCode: 'INVALID_GENERATION',
      exitCode: 2,
      details: { generation },
    });
  }
  return generation;
}

export function computeWorktreeKey(identity: WorktreeIdentity): string {
  const fields: Array<keyof WorktreeIdentity> = [
    'gitCommonDir',
    'gitDir',
    'worktreeRoot',
    'projectRoot',
  ];
  const canonical: Record<string, string> = {};
  for (const field of fields) {
    const value = identity[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new UiProtocolError(`Invalid worktree identity field: ${field}`, {
        reasonCode: 'UNSAFE_PATH',
        exitCode: 2,
        details: { field },
      });
    }
    canonical[field] = normalizeIdentityPath(value);
  }
  return `w-${sha256Short(JSON.stringify(canonical))}`;
}

export function computeScopeKey(
  worktreeKey: string,
  branchRef: string,
  generation: number,
): string {
  assertWorktreeKey(worktreeKey);
  assertBranchRef(branchRef);
  assertGeneration(generation);
  return `s-${sha256Short(JSON.stringify({ worktreeKey, branchRef, generation }))}`;
}
