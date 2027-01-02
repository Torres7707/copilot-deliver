import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CHALLENGE_TTL_MS,
  DRAFT_PROTOCOL_VERSION,
  DRAFT_REASON_CODE,
  DRAFT_TRUST,
  DRAFT_USER_MESSAGE,
  DraftError,
  type DraftAction,
  type DraftContext,
  type DraftEnvelope,
  type DraftInvocation,
  type DraftLoadOptions,
  type DraftLoadResult,
  type DraftRecord,
  type DraftStdinSource,
} from './draft-types.js';
import {
  assertCreateTargetAvailable,
  readRegularFileNoFollow,
  resolveAdoptTarget,
  resolveCanonicalRoot,
  resolveDraftStorePaths,
  resolveDraftsDir,
  toRepoRelativePath,
  validateAdoptTarget,
  validateCreateTarget,
  validateDraftScope,
} from './draft-paths.js';
import { assertPathsIgnoredAndUntracked } from './draft-git.js';
import {
  createDraftDirectory,
  generateChallenge,
  generateDraftId,
  isoUtc,
  loadStoredDraft,
  sha256Hex,
  writeFileAtomic,
} from './draft-store.js';
import { validateSpecDraft, type ValidatedSpec } from './spec-validate.js';

export {
  DEFAULT_CHALLENGE_TTL_MS,
  DRAFT_PROTOCOL_VERSION,
  DRAFT_REASON_CODE,
  DRAFT_TRUST,
  DRAFT_USER_MESSAGE,
  DraftError,
} from './draft-types.js';
export type {
  DraftAction,
  DraftArtifacts,
  DraftContext,
  DraftEnvelope,
  DraftErrorCode,
  DraftFacts,
  DraftInputCleanupResult,
  DraftInputPreparation,
  DraftInvocation,
  DraftLoadInvalidReason,
  DraftLoadOptions,
  DraftLoadResult,
  DraftRecord,
  DraftStdinSource,
  DraftTrust,
  LoadedDraft,
} from './draft-types.js';
export { sha256Hex } from './draft-store.js';
export { validateAdoptTarget, validateCreateTarget } from './draft-paths.js';
export { cleanupDraftInput, prepareDraftInput } from './draft-input.js';

const FORBIDDEN_ARGV_BODY_KEYS = [
  'body',
  'content',
  'text',
  'spec',
  'specBody',
  'specText',
  'draftText',
  'template',
] as const;
const FORBIDDEN_POLICY_KEYS = [
  'approved',
  'approve',
  'success',
  'verdict',
  'sign',
  'trusted',
  'writeMode',
  'force',
  'autoApprove',
  'shell',
  'waive',
  'config',
  'model',
  'commitSha',
  'head',
  'path',
] as const;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function validateInvocation(invocation: DraftInvocation): void {
  if (typeof invocation !== 'object' || invocation === null) {
    throw new DraftError('POLICY_INVALID_ACTION', 'ui draft invocation must be an object.', 2);
  }
  const raw = invocation as unknown as Record<string, unknown>;
  for (const key of FORBIDDEN_ARGV_BODY_KEYS) {
    if (raw[key] !== undefined) {
      throw new DraftError(
        'POLICY_FORBIDDEN_ARGV_BODY',
        `Draft body must be provided on stdin; argument "${key}" is forbidden.`,
        2,
      );
    }
  }
  for (const key of FORBIDDEN_POLICY_KEYS) {
    if (raw[key] !== undefined) {
      throw new DraftError('POLICY_FORBIDDEN_FIELD', `Field "${key}" is forbidden for ui draft.`, 2);
    }
  }
  if (raw.action !== 'create' && raw.action !== 'adopt') {
    throw new DraftError('POLICY_INVALID_ACTION', 'ui draft action must be create or adopt.', 2);
  }
}

function resolveNow(now: Date | undefined): Date {
  if (now === undefined) {
    return new Date();
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new DraftError('POLICY_INVALID_CONTEXT', 'now must be a valid Date.', 2);
  }
  return new Date(now.getTime());
}

function resolveTtl(ttl: number | undefined): number {
  if (ttl === undefined) {
    return DEFAULT_CHALLENGE_TTL_MS;
  }
  if (!Number.isInteger(ttl) || ttl <= 0) {
    throw new DraftError('POLICY_INVALID_CONTEXT', 'challengeTtlMs must be a positive integer.', 2);
  }
  return ttl;
}

async function readStdinBytes(source: DraftStdinSource | undefined): Promise<Buffer> {
  if (source === undefined) {
    throw new DraftError(
      'DRAFT_STDIN_REQUIRED',
      'create requires a UTF-8 body on stdin with --input -.',
      1,
    );
  }
  if (typeof source === 'string') {
    return Buffer.from(source, 'utf8');
  }
  if (source instanceof Uint8Array) {
    return Buffer.from(source);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of source) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function normalizeCreateBody(raw: Buffer): { bytes: Buffer; fullText: string } {
  let decoded: string;
  try {
    decoded = utf8Decoder.decode(raw);
  } catch {
    throw new DraftError('SPEC_VALIDATION_FAILED', 'Spec draft must be valid UTF-8.', 1, [
      { code: 'INVALID_UTF8', message: 'Spec draft must be valid UTF-8.' },
    ]);
  }
  const normalized = decoded.replace(/\r\n?/g, '\n');
  const fullText = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
  return { bytes: Buffer.from(fullText, 'utf8'), fullText };
}

function assertValidDraft(input: string | Uint8Array, targetPath: string): ValidatedSpec {
  const result = validateSpecDraft(input, { sourcePath: targetPath });
  if (!result.ok) {
    throw new DraftError(
      'SPEC_VALIDATION_FAILED',
      `Spec draft is invalid: ${result.issues.map((issue) => issue.code).join(', ')}`,
      1,
      result.issues,
    );
  }
  return result.spec;
}

function buildEnvelope(params: {
  scope: string;
  action: DraftAction;
  targetPath: string;
  specSha256: string;
  draftId: string;
  opId: string;
  challenge: string;
  expiresAt: Date;
  fullText: string;
  draftPath: string;
}): DraftEnvelope {
  return {
    protocolVersion: DRAFT_PROTOCOL_VERSION,
    runId: null,
    rev: 0,
    scope: params.scope,
    phase: 'awaiting_approval',
    nextAction: null,
    opId: params.opId,
    reasonCode: DRAFT_REASON_CODE,
    choices: [
      {
        id: 'c1',
        label: `show trusted read-only adopt options for ${params.challenge} (draft cannot become approval)`,
      },
    ],
    facts: {
      action: params.action,
      targetPath: params.targetPath,
      specSha256: params.specSha256,
      draftId: params.draftId,
      challenge: params.challenge,
      challengeExpiresAt: isoUtc(params.expiresAt),
    },
    artifacts: { draftPath: params.draftPath, fullText: params.fullText },
    trust: { ...DRAFT_TRUST },
    result: { kind: 'awaiting_approval', success: false },
    userMessage: DRAFT_USER_MESSAGE,
  };
}

async function persistDraft(params: {
  ctx: DraftContext;
  root: string;
  action: DraftAction;
  targetPath: string;
  bytes: Buffer;
  fullText: string;
  spec: ValidatedSpec;
  now: Date;
  ttlMs: number;
}): Promise<DraftEnvelope> {
  const storePaths = await resolveDraftStorePaths(params.ctx, params.root);
  let allocation: { draftId: string; draftDir: string; opId: string } | null = null;
  for (let attempt = 0; attempt < 5 && allocation === null; attempt += 1) {
    const draftId = generateDraftId(params.now);
    const draftDirRel = `${storePaths.draftsDirRel}/${draftId}`;
    await assertPathsIgnoredAndUntracked(params.root, [
      storePaths.stateDirRel,
      storePaths.draftsDirRel,
      `${draftDirRel}/spec.md`,
      `${draftDirRel}/draft.json`,
    ]);
    const draftsDir = await resolveDraftsDir(params.ctx, params.root, { create: true });
    if (draftsDir === null) {
      throw new DraftError('DRAFT_IO_ERROR', 'Draft store directory could not be created.', 1);
    }
    try {
      allocation = await createDraftDirectory(draftsDir, params.now, draftId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }
      throw error;
    }
  }
  if (allocation === null) {
    throw new DraftError('DRAFT_IO_ERROR', 'Could not allocate a unique draft directory.', 1);
  }
  const challenge = generateChallenge();
  const expiresAt = new Date(params.now.getTime() + params.ttlMs);
  const specSha256 = sha256Hex(params.bytes);
  const record: DraftRecord = {
    version: 1,
    protocolVersion: DRAFT_PROTOCOL_VERSION,
    draftId: allocation.draftId,
    opId: allocation.opId,
    action: params.action,
    targetPath: params.targetPath,
    specSha256,
    challenge,
    createdAt: isoUtc(params.now),
    challengeExpiresAt: isoUtc(expiresAt),
    phase: 'awaiting_approval',
    trust: { ...DRAFT_TRUST },
    specSummary: { title: params.spec.title, acCount: params.spec.acceptanceCriteria.length },
  };
  const specPath = path.join(allocation.draftDir, 'spec.md');
  const recordPath = path.join(allocation.draftDir, 'draft.json');
  let draftPath: string;
  try {
    await writeFileAtomic(specPath, params.bytes);
    await writeFileAtomic(recordPath, Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8'));
    const readback = await readRegularFileNoFollow(specPath);
    if (!readback.equals(params.bytes) || sha256Hex(readback) !== specSha256) {
      throw new DraftError('DRAFT_IO_ERROR', 'Draft readback does not match frozen bytes.', 1);
    }
    draftPath = await toRepoRelativePath(params.root, specPath);
  } catch (error) {
    await rm(allocation.draftDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return buildEnvelope({
    scope: params.ctx.scope,
    action: params.action,
    targetPath: params.targetPath,
    specSha256,
    draftId: allocation.draftId,
    opId: allocation.opId,
    challenge,
    expiresAt,
    fullText: params.fullText,
    draftPath,
  });
}

export async function runDraft(
  ctx: DraftContext,
  invocation: DraftInvocation,
): Promise<DraftEnvelope> {
  validateInvocation(invocation);
  validateDraftScope(ctx.scope);
  const now = resolveNow(ctx.now);
  const ttlMs = resolveTtl(ctx.challengeTtlMs);
  const action = invocation.action;

  if (action === 'create') {
    if (invocation.input !== '-') {
      throw new DraftError(
        'POLICY_FORBIDDEN_ARGV_BODY',
        'create accepts its body only from stdin with --input -; argv bodies are forbidden.',
        2,
      );
    }
    const targetPath = validateCreateTarget(invocation.target);
    const root = await resolveCanonicalRoot(ctx.worktreeRoot);
    await assertCreateTargetAvailable(root, targetPath);
    const rawBody = await readStdinBytes(invocation.stdin);
    const normalized = normalizeCreateBody(rawBody);
    const spec = assertValidDraft(normalized.fullText, targetPath);
    return persistDraft({
      ctx,
      root,
      action: 'create',
      targetPath,
      bytes: normalized.bytes,
      fullText: normalized.fullText,
      spec,
      now,
      ttlMs,
    });
  }

  if (invocation.input !== undefined && invocation.input !== '-') {
    throw new DraftError(
      'POLICY_FORBIDDEN_ARGV_BODY',
      'adopt reads the existing target file; argv bodies are forbidden.',
      2,
    );
  }
  const targetPath = validateAdoptTarget(invocation.target);
  const root = await resolveCanonicalRoot(ctx.worktreeRoot);
  const absoluteTarget = await resolveAdoptTarget(root, targetPath);
  const bytes = await readRegularFileNoFollow(absoluteTarget);
  const spec = assertValidDraft(bytes, targetPath);
  let fullText: string;
  try {
    fullText = utf8Decoder.decode(bytes);
  } catch {
    throw new DraftError('SPEC_VALIDATION_FAILED', 'Spec draft must be valid UTF-8.', 1, [
      { code: 'INVALID_UTF8', message: 'Spec draft must be valid UTF-8.' },
    ]);
  }
  return persistDraft({
    ctx,
    root,
    action: 'adopt',
    targetPath,
    bytes,
    fullText,
    spec,
    now,
    ttlMs,
  });
}

export async function loadDraft(
  ctx: DraftContext,
  draftId: string,
  options: DraftLoadOptions = {},
): Promise<DraftLoadResult> {
  const stored = await loadStoredDraft(ctx, draftId);
  if (!stored.valid || options.checkExpiry === false) {
    return stored;
  }
  const now = options.now ?? ctx.now ?? new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new DraftError('POLICY_INVALID_CONTEXT', 'now must be a valid Date.', 2);
  }
  const expiresAt = Date.parse(stored.draft.record.challengeExpiresAt);
  if (Number.isNaN(expiresAt) || now.getTime() >= expiresAt) {
    return {
      valid: false,
      reason: 'DRAFT_EXPIRED',
      message: 'Draft challenge has expired; create a new draft.',
      draftId,
    };
  }
  return stored;
}
