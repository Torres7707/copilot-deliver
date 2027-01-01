import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  type ClarificationQuestion,
  ClarificationQuestionSchema,
  assertSafeRunId,
} from './checkpoint-schema.js';
import { ConfigError } from './errors.js';

export type RunStatus =
  | 'pending'
  | 'running'
  | 'awaiting_clarification'
  | 'blocked'
  | 'succeeded'
  | 'failed';

export type RunStage =
  | 'stage-0-disambiguate'
  | 'stage-1-contract-tests'
  | 'stage-2-implement'
  | 'stage-3-verify';

export interface AttemptedRepair {
  round: number;
  fingerprint: string;
  summary: string;
}

export interface ResolvedAnswer {
  answer: string;
  answeredAt: string;
  questions?: ClarificationQuestion[];
}

export interface RunState {
  runId: string;
  slug: string;
  input: string;
  status: RunStatus;
  stage: RunStage;
  branch?: string;
  worktreePath?: string;
  sessionId?: string;
  repairRound: number;
  maxRepairRounds: number;
  questions?: ClarificationQuestion[];
  resolvedAnswers?: ResolvedAnswer[];
  blockerReason?: string;
  issueNumber?: number;
  lastErrorFingerprint?: string;
  sameErrorCount?: number;
  attemptedRepairs?: AttemptedRepair[];
  questionCommentId?: string;
  prUrl?: string;
  blockedFilePath?: string;
  specPath?: string;
  // v0.2.0 UI extension fields (optional; old Runner records round-trip unchanged).
  protocolVersion?: 'ui-v1';
  phase?: string;
  rev?: number;
  origin?: string;
  specDigest?: string | Record<string, unknown>;
  approvalRef?: string;
  baseSha?: string;
  startHead?: string;
  expectedHead?: string;
  tree?: string;
  policyDigest?: string;
  round?: number;
  op?: string | Record<string, unknown>;
  receiptRefs?: Array<string | Record<string, unknown>>;
  review?: Record<string, unknown>;
  invalidation?: Array<string | Record<string, unknown>>;
  branchBinding?: Record<string, unknown>;
  autoSelectable?: boolean;
  createdAt: string;
  updatedAt: string;
}

export const RunStatusSchema = z.enum([
  'pending',
  'running',
  'awaiting_clarification',
  'blocked',
  'succeeded',
  'failed',
]);

export const RunStageSchema = z.enum([
  'stage-0-disambiguate',
  'stage-1-contract-tests',
  'stage-2-implement',
  'stage-3-verify',
]);

export const AttemptedRepairSchema = z.object({
  round: z.number().int().min(1),
  fingerprint: z.string().min(1),
  summary: z.string().min(1),
});

export const ResolvedAnswerSchema = z.object({
  answer: z.string().min(1),
  answeredAt: z.string().min(1),
  questions: z.array(ClarificationQuestionSchema).optional(),
});

export const RunStateSchema = z.object({
  runId: z.string().min(1),
  slug: z.string().min(1),
  input: z.string().min(1),
  status: RunStatusSchema,
  stage: RunStageSchema,
  branch: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  repairRound: z.number().int().min(0),
  maxRepairRounds: z.number().int().min(1),
  questions: z.array(ClarificationQuestionSchema).optional(),
  resolvedAnswers: z.array(ResolvedAnswerSchema).optional(),
  blockerReason: z.string().min(1).optional(),
  issueNumber: z.number().int().positive().optional(),
  lastErrorFingerprint: z.string().min(1).optional(),
  sameErrorCount: z.number().int().min(0).optional(),
  attemptedRepairs: z.array(AttemptedRepairSchema).optional(),
  questionCommentId: z.string().min(1).optional(),
  prUrl: z.string().min(1).optional(),
  blockedFilePath: z.string().min(1).optional(),
  specPath: z.string().min(1).optional(),
  protocolVersion: z.literal('ui-v1').optional(),
  phase: z.string().min(1).optional(),
  rev: z.number().int().min(0).optional(),
  origin: z.string().min(1).optional(),
  specDigest: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
  approvalRef: z.string().min(1).optional(),
  baseSha: z.string().min(1).optional(),
  startHead: z.string().min(1).optional(),
  expectedHead: z.string().min(1).optional(),
  tree: z.string().min(1).optional(),
  policyDigest: z.string().min(1).optional(),
  round: z.number().int().min(1).optional(),
  op: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
  receiptRefs: z
    .array(z.union([z.string().min(1), z.record(z.string(), z.unknown())]))
    .optional(),
  review: z.record(z.string(), z.unknown()).optional(),
  invalidation: z
    .array(z.union([z.string().min(1), z.record(z.string(), z.unknown())]))
    .optional(),
  branchBinding: z.record(z.string(), z.unknown()).optional(),
  autoSelectable: z.boolean().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

const DEFAULT_ACTIVE_STATUSES: readonly RunStatus[] = [
  'pending',
  'running',
  'awaiting_clarification',
];

export interface RunStateMatcher {
  input?: string;
  issueNumber?: number;
  specPath?: string;
  slug?: string;
}

const GITHUB_ISSUE_URL_REGEX =
  /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)(?:\/?(?:[?#].*)?)$/i;

export function parseIssueNumber(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let digits: string | undefined;
  const hashMatch = /^#(\d+)$/.exec(trimmed);
  const plainMatch = /^(\d+)$/.exec(trimmed);
  const prefixMatch = /^issue:(\d+)$/i.exec(trimmed);
  const urlMatch = GITHUB_ISSUE_URL_REGEX.exec(trimmed);

  if (hashMatch && hashMatch[1]) {
    digits = hashMatch[1];
  } else if (plainMatch && plainMatch[1]) {
    digits = plainMatch[1];
  } else if (prefixMatch && prefixMatch[1]) {
    digits = prefixMatch[1];
  } else if (urlMatch && urlMatch[1]) {
    digits = urlMatch[1];
  }

  if (!digits) {
    return null;
  }

  const parsed = Number.parseInt(digits, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function validateRunId(runId: string): void {
  assertSafeRunId(runId);
}

export function resolveStateDir(repoRoot: string, stateDir: string): string {
  return path.resolve(repoRoot, stateDir);
}

export function resolveStateFilePath(
  repoRoot: string,
  stateDir: string,
  runId: string,
): string {
  validateRunId(runId);
  return path.join(resolveStateDir(repoRoot, stateDir), `${runId}.json`);
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function parseValidatedRunState(raw: string, source: string): RunState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Failed to parse run state JSON at ${source}: ${message}`,
      { source },
      { cause: err },
    );
  }

  const result = RunStateSchema.safeParse(parsed);
  if (!result.success) {
    const summary = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid run state in ${source}: ${summary}`, {
      source,
      issues: result.error.issues,
    });
  }

  return result.data;
}

export async function saveRunState(
  repoRoot: string,
  stateDir: string,
  state: RunState,
): Promise<string> {
  validateRunId(state.runId);
  const validated = RunStateSchema.safeParse(state);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Cannot save invalid run state: ${summary}`, {
      runId: state.runId,
      issues: validated.error.issues,
    });
  }

  const dir = resolveStateDir(repoRoot, stateDir);
  await mkdir(dir, { recursive: true });
  const targetPath = path.join(dir, `${validated.data.runId}.json`);
  const tmpPath = path.join(
    dir,
    `.tmp-${validated.data.runId}-${process.pid}-${randomUUID()}.json`,
  );
  const serialized = `${JSON.stringify(validated.data, null, 2)}\n`;

  try {
    await writeFile(tmpPath, serialized, 'utf8');
    await rename(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function loadRunState(
  repoRoot: string,
  stateDir: string,
  runId: string,
): Promise<RunState | null> {
  const filePath = resolveStateFilePath(repoRoot, stateDir, runId);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (isEnoent(err)) {
      return null;
    }
    throw err;
  }

  return parseValidatedRunState(raw, filePath);
}

export async function listRunStates(
  repoRoot: string,
  stateDir: string,
): Promise<RunState[]> {
  const dir = resolveStateDir(repoRoot, stateDir);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if (isEnoent(err)) {
      return [];
    }
    throw err;
  }

  const states: RunState[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.tmp-')) {
      continue;
    }
    const filePath = path.join(dir, entry);
    const raw = await readFile(filePath, 'utf8');
    states.push(parseValidatedRunState(raw, filePath));
  }

  states.sort((a, b) => {
    const updatedCmp = b.updatedAt.localeCompare(a.updatedAt);
    if (updatedCmp !== 0) {
      return updatedCmp;
    }
    const createdCmp = b.createdAt.localeCompare(a.createdAt);
    if (createdCmp !== 0) {
      return createdCmp;
    }
    return a.runId.localeCompare(b.runId);
  });

  return states;
}

export async function canonicalizeCandidatePath(
  repoRoot: string,
  candidate: string,
): Promise<string> {
  const resolved = path.resolve(repoRoot, candidate);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

export async function findActiveStateByInput(
  repoRoot: string,
  stateDir: string,
  input: string | RunStateMatcher,
  statuses: readonly RunStatus[] = DEFAULT_ACTIVE_STATUSES,
): Promise<RunState | null> {
  const allowed = new Set<RunStatus>(statuses);
  const states = (await listRunStates(repoRoot, stateDir)).filter((state) =>
    allowed.has(state.status),
  );
  if (states.length === 0) {
    return null;
  }

  const matcher: RunStateMatcher =
    typeof input === 'string'
      ? {
          input,
          issueNumber: parseIssueNumber(input) ?? undefined,
          specPath: parseIssueNumber(input) === null ? input : undefined,
        }
      : input;

  const targetIssueNumber =
    matcher.issueNumber ?? (matcher.input ? parseIssueNumber(matcher.input) ?? undefined : undefined);

  const canonicalSpecTarget = matcher.specPath
    ? await canonicalizeCandidatePath(repoRoot, matcher.specPath)
    : undefined;
  const canonicalInputTarget =
    matcher.input && parseIssueNumber(matcher.input) === null
      ? await canonicalizeCandidatePath(repoRoot, matcher.input)
      : undefined;

  for (const state of states) {
    if (targetIssueNumber !== undefined && state.issueNumber === targetIssueNumber) {
      return state;
    }

    if (matcher.input !== undefined && state.input === matcher.input) {
      return state;
    }

    if (matcher.slug !== undefined && state.slug === matcher.slug) {
      return state;
    }

    if (canonicalSpecTarget || canonicalInputTarget) {
      const candidateTargets = [state.specPath, state.input].filter(
        (value): value is string => value !== undefined && parseIssueNumber(value) === null,
      );
      for (const candidate of candidateTargets) {
        const canonicalStatePath = await canonicalizeCandidatePath(repoRoot, candidate);
        if (
          (canonicalSpecTarget && canonicalStatePath === canonicalSpecTarget) ||
          (canonicalInputTarget && canonicalStatePath === canonicalInputTarget)
        ) {
          return state;
        }
      }
    }
  }

  return null;
}
