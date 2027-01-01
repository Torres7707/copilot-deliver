import { createHash, randomBytes, randomInt } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  DRAFT_PROTOCOL_VERSION,
  DRAFT_TRUST,
  DraftError,
  type DraftAction,
  type DraftContext,
  type DraftLoadResult,
  type DraftRecord,
} from './draft-types.js';
import {
  containedRelative,
  lstatOrNull,
  readRegularFileNoFollow,
  resolveCanonicalRoot,
  resolveDraftsDir,
  toRepoRelativePath,
  validateAdoptTarget,
  validateCreateTarget,
} from './draft-paths.js';

const DRAFT_ID_PATTERN = /^draft-[a-z0-9-]{4,64}$/;
const OP_ID_PATTERN = /^op-draft-[a-z0-9-]+$/;
const CHALLENGE_PATTERN = /^[A-Z0-9]{4}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isoUtc(date: Date): string {
  return date.toISOString().replace(/\.000Z$/, 'Z');
}

export function generateChallenge(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let challenge = '';
  for (let index = 0; index < 4; index += 1) {
    challenge += alphabet[randomInt(alphabet.length)] ?? 'A';
  }
  return challenge;
}

export function generateDraftId(now: Date): string {
  return `draft-${now.getTime().toString(36)}-${randomBytes(6).toString('hex')}`;
}

export async function writeFileAtomic(destination: string, data: Buffer): Promise<void> {
  const directory = path.dirname(destination);
  const tempPath = path.join(
    directory,
    `.${path.basename(destination)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const handle = await open(
    tempPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    0o600,
  );
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tempPath, destination);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function createDraftDirectory(
  draftsDir: string,
  now: Date,
  fixedDraftId?: string,
): Promise<{ draftId: string; draftDir: string; opId: string }> {
  const attempts = fixedDraftId === undefined ? 5 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const draftId = fixedDraftId ?? generateDraftId(now);
    const draftDir = path.join(draftsDir, draftId);
    if (containedRelative(draftsDir, draftDir) !== draftId) {
      throw new DraftError('POLICY_UNSAFE_PATH', 'Draft path escaped the draft store.', 2);
    }
    try {
      await mkdir(draftDir, { mode: 0o700 });
      const info = await lstat(draftDir);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new DraftError('POLICY_UNSAFE_PATH', 'Draft directory is not safe.', 2);
      }
      return { draftId, draftDir, opId: `op-draft-${draftId.slice('draft-'.length)}` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (fixedDraftId !== undefined) {
          throw error;
        }
        continue;
      }
      throw error;
    }
  }
  throw new DraftError('DRAFT_IO_ERROR', 'Could not allocate a unique draft directory.', 1);
}

function isIsoDateString(value: string): boolean {
  return value.length > 0 && !Number.isNaN(Date.parse(value));
}

function isValidTargetForAction(action: DraftAction, target: string): boolean {
  try {
    if (action === 'create') {
      validateCreateTarget(target);
    } else {
      validateAdoptTarget(target);
    }
    return true;
  } catch {
    return false;
  }
}

type ParsedRecord =
  | { ok: true; record: DraftRecord }
  | { ok: false; reason: 'DRAFT_CORRUPT' | 'DRAFT_UNSUPPORTED_VERSION'; message: string };

function parseDraftRecord(rawText: string, expectedDraftId: string): ParsedRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'DRAFT_CORRUPT', message: 'Draft record is not valid JSON.' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'DRAFT_CORRUPT', message: 'Draft record must be an object.' };
  }
  const source = parsed as Record<string, unknown>;
  if (source.version !== 1) {
    if (typeof source.version === 'number') {
      return {
        ok: false,
        reason: 'DRAFT_UNSUPPORTED_VERSION',
        message: `Unsupported draft record version: ${source.version}`,
      };
    }
    return { ok: false, reason: 'DRAFT_CORRUPT', message: 'Draft record version is missing.' };
  }
  const action = source.action;
  const targetPath = source.targetPath;
  const trust = source.trust;
  const summary = source.specSummary;
  if (
    source.protocolVersion !== DRAFT_PROTOCOL_VERSION ||
    source.draftId !== expectedDraftId ||
    typeof source.opId !== 'string' ||
    !OP_ID_PATTERN.test(source.opId) ||
    (action !== 'create' && action !== 'adopt') ||
    typeof targetPath !== 'string' ||
    !isValidTargetForAction(action, targetPath) ||
    typeof source.specSha256 !== 'string' ||
    !SHA256_PATTERN.test(source.specSha256) ||
    typeof source.challenge !== 'string' ||
    !CHALLENGE_PATTERN.test(source.challenge) ||
    typeof source.createdAt !== 'string' ||
    !isIsoDateString(source.createdAt) ||
    typeof source.challengeExpiresAt !== 'string' ||
    !isIsoDateString(source.challengeExpiresAt) ||
    source.phase !== 'awaiting_approval' ||
    typeof trust !== 'object' ||
    trust === null ||
    (trust as Record<string, unknown>).approvalSource !== 'none' ||
    (trust as Record<string, unknown>).provenance !== 'unverified_draft' ||
    (trust as Record<string, unknown>).writeMode !== 'draft_only' ||
    (trust as Record<string, unknown>).independentPassEnabled !== false ||
    typeof summary !== 'object' ||
    summary === null ||
    typeof (summary as Record<string, unknown>).title !== 'string' ||
    typeof (summary as Record<string, unknown>).acCount !== 'number'
  ) {
    return { ok: false, reason: 'DRAFT_CORRUPT', message: 'Draft record failed validation.' };
  }
  const specTitle = (summary as Record<string, unknown>).title as string;
  const acCount = (summary as Record<string, unknown>).acCount as number;
  return {
    ok: true,
    record: {
      version: 1,
      protocolVersion: DRAFT_PROTOCOL_VERSION,
      draftId: expectedDraftId,
      opId: source.opId,
      action,
      targetPath,
      specSha256: source.specSha256,
      challenge: source.challenge,
      createdAt: source.createdAt,
      challengeExpiresAt: source.challengeExpiresAt,
      phase: 'awaiting_approval',
      trust: { ...DRAFT_TRUST },
      specSummary: { title: specTitle, acCount },
    },
  };
}

export async function loadStoredDraft(
  ctx: DraftContext,
  draftId: string,
): Promise<DraftLoadResult> {
  const invalid = (
    reason: Extract<DraftLoadResult, { valid: false }>['reason'],
    message: string,
  ): DraftLoadResult => ({ valid: false, reason, message, draftId });

  if (typeof draftId !== 'string' || !DRAFT_ID_PATTERN.test(draftId)) {
    return invalid('DRAFT_INVALID_ID', 'Draft id is not valid.');
  }
  let root: string;
  try {
    root = await resolveCanonicalRoot(ctx.worktreeRoot);
  } catch (error) {
    if (error instanceof DraftError) {
      return invalid('DRAFT_UNSAFE_PATH', error.message);
    }
    throw error;
  }
  let draftsDir: string | null;
  try {
    draftsDir = await resolveDraftsDir(ctx, root, { create: false });
  } catch (error) {
    if (error instanceof DraftError && error.code === 'POLICY_UNSAFE_PATH') {
      return invalid('DRAFT_UNSAFE_PATH', error.message);
    }
    throw error;
  }
  if (draftsDir === null) {
    return invalid('DRAFT_NOT_FOUND', 'Draft does not exist.');
  }
  const draftDir = path.join(draftsDir, draftId);
  if (containedRelative(draftsDir, draftDir) !== draftId) {
    return invalid('DRAFT_INVALID_ID', 'Draft id escapes the draft store.');
  }
  const dirInfo = await lstatOrNull(draftDir);
  if (dirInfo === null) {
    return invalid('DRAFT_NOT_FOUND', 'Draft does not exist.');
  }
  if (dirInfo.isSymbolicLink()) {
    return invalid('DRAFT_UNSAFE_PATH', 'Draft directory is a symbolic link.');
  }
  if (!dirInfo.isDirectory()) {
    return invalid('DRAFT_CORRUPT', 'Draft entry is not a directory.');
  }

  const recordPath = path.join(draftDir, 'draft.json');
  const specPath = path.join(draftDir, 'spec.md');
  let recordBytes: Buffer;
  try {
    recordBytes = await readRegularFileNoFollow(recordPath);
  } catch (error) {
    if (error instanceof DraftError) {
      if (error.code === 'DRAFT_TARGET_NOT_FOUND') {
        return invalid('DRAFT_CORRUPT', 'Draft record is missing.');
      }
      if (error.code === 'POLICY_UNSAFE_PATH') {
        return invalid('DRAFT_UNSAFE_PATH', error.message);
      }
    }
    throw error;
  }
  let recordText: string;
  try {
    recordText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(recordBytes);
  } catch {
    return invalid('DRAFT_CORRUPT', 'Draft record is not valid UTF-8.');
  }
  const parsedRecord = parseDraftRecord(recordText, draftId);
  if (!parsedRecord.ok) {
    return invalid(parsedRecord.reason, parsedRecord.message);
  }

  let specBytes: Buffer;
  try {
    specBytes = await readRegularFileNoFollow(specPath);
  } catch (error) {
    if (error instanceof DraftError) {
      if (error.code === 'DRAFT_TARGET_NOT_FOUND') {
        return invalid('DRAFT_CORRUPT', 'Draft spec file is missing.');
      }
      if (error.code === 'POLICY_UNSAFE_PATH') {
        return invalid('DRAFT_UNSAFE_PATH', error.message);
      }
    }
    throw error;
  }
  if (sha256Hex(specBytes) !== parsedRecord.record.specSha256) {
    return invalid('DRAFT_EDITED', 'Draft bytes changed after freezing.');
  }
  let fullText: string;
  try {
    fullText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(specBytes);
  } catch {
    return invalid('DRAFT_CORRUPT', 'Draft spec is not valid UTF-8.');
  }
  const draftPath = await toRepoRelativePath(root, specPath);
  return {
    valid: true,
    draft: { record: parsedRecord.record, fullText, bytes: specBytes, draftPath },
  };
}
