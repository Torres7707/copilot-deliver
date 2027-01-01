import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { UiProtocolError } from './protocol.js';

const SHA_PATTERN = /^[0-9a-f]{64}$/;
const REGISTRY_PATH_PATTERN = /^docs\/specs\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\.md$/;
const LEGACY_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.md$/;

export const TrustedSpecEntrySchema = z
  .object({
    path: z.string().regex(REGISTRY_PATH_PATTERN),
    sha256: z.string().regex(SHA_PATTERN),
    approvedBy: z.string().min(1).optional(),
    approvedAt: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
  })
  .strict();
export type TrustedSpecEntry = z.infer<typeof TrustedSpecEntrySchema>;

export const TrustedRegistrySchema = z
  .object({
    version: z.literal(1),
    specs: z.array(TrustedSpecEntrySchema),
  })
  .strict();
export type TrustedRegistry = z.infer<typeof TrustedRegistrySchema>;

export interface ParsedApprovalRef {
  specPath: string;
  specDigest: string;
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function refuse(message: string, reasonCode: 'UNSAFE_PATH' | 'REGISTRY_INVALID' | 'APPROVAL_INVALID', details?: Record<string, unknown>): never {
  throw new UiProtocolError(message, { reasonCode, exitCode: 2, details });
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}

export function assertTrustedRegistryPath(relPath: unknown): string {
  if (typeof relPath !== 'string' || relPath.length > 512 || hasControlCharacter(relPath)) {
    refuse(`Invalid registry spec path: ${String(relPath)}`, 'REGISTRY_INVALID');
  }
  if (!REGISTRY_PATH_PATTERN.test(relPath)) {
    refuse(`Registry spec path must be lowercase repo-relative POSIX under docs/specs/: ${relPath}`, 'REGISTRY_INVALID');
  }
  return relPath;
}

export function assertExplicitSpecPath(relPath: unknown): string {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 512 || hasControlCharacter(relPath)) {
    refuse(`Invalid explicit spec path: ${String(relPath)}`, 'UNSAFE_PATH');
  }
  if (
    relPath.includes('\\') ||
    path.posix.isAbsolute(relPath) ||
    /^[A-Za-z]:/.test(relPath) ||
    relPath.startsWith('~') ||
    !LEGACY_PATH_PATTERN.test(relPath) ||
    path.posix.normalize(relPath) !== relPath
  ) {
    refuse(`Unsafe explicit spec path: ${relPath}`, 'UNSAFE_PATH');
  }
  const segments = relPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    refuse(`Unsafe explicit spec path traversal: ${relPath}`, 'UNSAFE_PATH');
  }
  if (segments[0] === '.git' || segments[0] === '.copilot-deliver' || segments[0] === 'node_modules') {
    refuse(`Spec path targets a blocked root: ${relPath}`, 'UNSAFE_PATH');
  }
  return relPath;
}

export function parseApprovalRef(ref: unknown): ParsedApprovalRef {
  if (typeof ref !== 'string') {
    refuse('Invalid approvalRef', 'APPROVAL_INVALID');
  }
  const at = ref.lastIndexOf('@');
  if (!ref.startsWith('trusted:') || at <= 'trusted:'.length) {
    refuse(`Invalid approvalRef format: ${ref}`, 'APPROVAL_INVALID');
  }
  const specPath = ref.slice('trusted:'.length, at);
  const specDigest = ref.slice(at + 1);
  assertTrustedRegistryPath(specPath);
  if (!SHA_PATTERN.test(specDigest)) {
    refuse(`Invalid approvalRef digest: ${ref}`, 'APPROVAL_INVALID');
  }
  return { specPath, specDigest };
}

export function formatApprovalRef(specPath: string, specDigest: string): string {
  assertTrustedRegistryPath(specPath);
  if (!SHA_PATTERN.test(specDigest)) {
    refuse('Invalid spec digest for approvalRef', 'APPROVAL_INVALID');
  }
  return `trusted:${specPath}@${specDigest}`;
}

export function parseTrustedRegistry(bytes: Buffer): TrustedRegistry {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    refuse('Trusted spec registry is not valid JSON', 'REGISTRY_INVALID', {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const parsed = TrustedRegistrySchema.safeParse(raw);
  if (!parsed.success) {
    refuse('Trusted spec registry schema is invalid', 'REGISTRY_INVALID', {
      issues: parsed.error.issues,
    });
  }
  const seen = new Set<string>();
  for (const entry of parsed.data.specs) {
    if (seen.has(entry.path)) {
      refuse(`Duplicate registry spec path: ${entry.path}`, 'REGISTRY_INVALID');
    }
    seen.add(entry.path);
  }
  return parsed.data;
}

async function assertExactCaseName(parent: string, expected: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(parent);
  } catch {
    refuse(`Unable to verify directory entries for case alias: ${parent}`, 'UNSAFE_PATH');
  }
  if (!entries.includes(expected)) {
    refuse(`Case-alias or missing path component: ${expected}`, 'UNSAFE_PATH', { parent, expected });
  }
}

/** Reads a regular file strictly inside root: no symlinks, no case aliases, no hardlinks. */
export async function readWorktreeRegularFile(root: string, relPath: string): Promise<Buffer> {
  const segments = relPath.split('/');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    await assertExactCaseName(current, segment);
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if (isEnoent(err)) {
        refuse(`Spec path does not exist: ${relPath}`, 'UNSAFE_PATH', { relPath });
      }
      refuse(`Unable to inspect spec path: ${relPath}`, 'UNSAFE_PATH', { relPath });
    }
    if (info.isSymbolicLink()) {
      refuse(`Spec path contains a symbolic link: ${relPath}`, 'UNSAFE_PATH', { relPath });
    }
    const isLast = index === segments.length - 1;
    if (isLast) {
      if (!info.isFile() || info.nlink !== 1) {
        refuse(`Spec path is not a single-link regular file: ${relPath}`, 'UNSAFE_PATH', {
          relPath,
          nlink: info.nlink,
        });
      }
    } else if (!info.isDirectory()) {
      refuse(`Spec path parent is not a directory: ${relPath}`, 'UNSAFE_PATH', { relPath });
    }
  }
  let handle;
  try {
    handle = await open(current, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  } catch {
    refuse(`Unable to open spec file without following links: ${relPath}`, 'UNSAFE_PATH', { relPath });
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) {
      refuse(`Spec file changed during read: ${relPath}`, 'UNSAFE_PATH', { relPath });
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
