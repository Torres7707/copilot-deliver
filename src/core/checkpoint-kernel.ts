import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type BlockedProblemType,
  type BlockedReportInput,
  renderBlockedMarkdown,
} from './blocked.js';
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_RUNNER_CONFIG,
  loadConfig,
} from './config.js';
import { ConfigError } from './errors.js';
import { fingerprintError } from './fingerprint.js';
import { ExecGitClient } from './git.js';
import type { AttemptedRepair, RunStage } from './run-state.js';
import { type AcceptanceCriterion, parseSpecMarkdown } from './spec-parser.js';

export const CIRCUIT_BREAKER_EXIT_CODE = 3;
export { fingerprintError } from './fingerprint.js';

export type CheckpointKernelTripKind = 'same_fingerprint' | 'total_budget';

export interface FailureBreakerInput {
  errorText: string;
  lastErrorFingerprint?: string;
  sameErrorCount?: number;
  repairRound: number;
  maxRepairRounds: number;
  /** Undefined preserves legacy checkpoint behavior (streak only); UI pins it to its total budget. */
  totalBudget?: number;
  attemptedRepairs?: AttemptedRepair[];
}

export interface FailureBreakerDecision {
  fingerprint: string;
  summary: string;
  sameErrorCount: number;
  repairRound: number;
  attemptedRepairs: AttemptedRepair[];
  tripped: boolean;
  tripKind?: CheckpointKernelTripKind;
  reason?: string;
  exitCode: number;
}

export interface CheckpointBlockedReportInput {
  cwd: string;
  runId: string;
  slug?: string;
  featureName?: string;
  branch?: string;
  stage: RunStage;
  problemType: BlockedProblemType;
  errorOutput: string;
  errorFingerprint: string;
  attemptedFixes: AttemptedRepair[];
  specPath?: string;
  impactedAcs?: AcceptanceCriterion[];
}

export function isCheckpointEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export function summarizeCheckpointText(raw: string, fallback: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const text = firstLine ?? fallback;
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export async function loadRunnerCheckpointDefaults(cwd: string): Promise<{
  stateDir: string;
  maxRepairRounds: number;
}> {
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  try {
    await access(configPath);
  } catch (err) {
    if (isCheckpointEnoent(err)) {
      return {
        stateDir: DEFAULT_RUNNER_CONFIG.stateDir,
        maxRepairRounds: DEFAULT_RUNNER_CONFIG.maxRepairRounds,
      };
    }
    throw err;
  }

  try {
    const config = await loadConfig(cwd);
    return {
      stateDir: config.runner.stateDir,
      maxRepairRounds: config.runner.maxRepairRounds,
    };
  } catch {
    return {
      stateDir: DEFAULT_RUNNER_CONFIG.stateDir,
      maxRepairRounds: DEFAULT_RUNNER_CONFIG.maxRepairRounds,
    };
  }
}

export async function resolveCheckpointBranchName(
  cwd: string,
  explicitBranch: string | undefined,
  stateBranch: string | undefined,
): Promise<string> {
  if (explicitBranch && explicitBranch.trim().length > 0) {
    return explicitBranch.trim();
  }
  if (stateBranch && stateBranch.trim().length > 0) {
    return stateBranch.trim();
  }
  try {
    const git = new ExecGitClient();
    if (await git.isGitRepo(cwd)) {
      return await git.getCurrentBranch(cwd);
    }
  } catch {
    // Fallback below when git metadata is unavailable.
  }
  return 'unknown';
}

export async function resolveCheckpointSpecMetadata(
  cwd: string,
  specPath: string | undefined,
  fallbackSlug: string,
): Promise<{
  featureName: string;
  slug: string;
  impactedAcs: AcceptanceCriterion[];
}> {
  if (!specPath) {
    return {
      featureName: fallbackSlug,
      slug: fallbackSlug,
      impactedAcs: [],
    };
  }

  const resolved = path.resolve(cwd, specPath);
  try {
    const raw = await readFile(resolved, 'utf8');
    const parsed = parseSpecMarkdown(raw, resolved);
    return {
      featureName: parsed.title || fallbackSlug,
      slug: parsed.slug || fallbackSlug,
      impactedAcs: parsed.acceptanceCriteria,
    };
  } catch {
    return {
      featureName: fallbackSlug,
      slug: fallbackSlug,
      impactedAcs: [],
    };
  }
}

export function evaluateFailureBreaker(input: FailureBreakerInput): FailureBreakerDecision {
  if (!Number.isInteger(input.maxRepairRounds) || input.maxRepairRounds < 1) {
    throw new ConfigError(`Invalid maxRounds value: ${String(input.maxRepairRounds)}`);
  }
  if (
    input.totalBudget !== undefined &&
    (!Number.isInteger(input.totalBudget) || input.totalBudget < 1)
  ) {
    throw new ConfigError(`Invalid total repair budget: ${String(input.totalBudget)}`);
  }
  const fingerprint = fingerprintError(input.errorText);
  const summary = summarizeCheckpointText(input.errorText, 'Stage failed');
  const sameErrorCount =
    input.lastErrorFingerprint === fingerprint ? (input.sameErrorCount ?? 0) + 1 : 1;
  const repairRound = input.repairRound + 1;
  const attemptedRepairs: AttemptedRepair[] = [
    ...(input.attemptedRepairs ?? []),
    { round: repairRound, fingerprint, summary },
  ];
  const tripSame = sameErrorCount >= input.maxRepairRounds;
  const tripTotal = input.totalBudget !== undefined && repairRound >= input.totalBudget;
  const tripped = tripSame || tripTotal;
  const tripKind: CheckpointKernelTripKind | undefined = tripSame
    ? 'same_fingerprint'
    : tripTotal
      ? 'total_budget'
      : undefined;
  const reason = tripSame
    ? `Circuit breaker tripped after ${sameErrorCount} consecutive identical errors (${fingerprint}).`
    : tripTotal
      ? `Circuit breaker tripped after reaching maximum total repair rounds (${repairRound}/${input.totalBudget}).`
      : undefined;
  return {
    fingerprint,
    summary,
    sameErrorCount,
    repairRound,
    attemptedRepairs,
    tripped,
    ...(tripKind ? { tripKind } : {}),
    ...(reason ? { reason } : {}),
    exitCode: tripped ? CIRCUIT_BREAKER_EXIT_CODE : 0,
  };
}

export async function writeCheckpointJsonAtomically(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function assertSafeBlockedFileTarget(worktreePath: string): Promise<string> {
  const root = path.resolve(worktreePath);
  let rootStats;
  try {
    rootStats = await lstat(root);
  } catch (err) {
    throw new ConfigError(`Unable to inspect worktree root ${root}`, { path: root }, { cause: err });
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new ConfigError(`Worktree root must be a real directory: ${root}`, { path: root });
  }
  const blockedPath = path.join(root, 'BLOCKED.md');
  let stats;
  try {
    stats = await lstat(blockedPath);
  } catch (err) {
    if (isCheckpointEnoent(err)) {
      return blockedPath;
    }
    throw new ConfigError(`Unable to inspect BLOCKED.md at ${blockedPath}`, { path: blockedPath }, { cause: err });
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1) {
    throw new ConfigError(
      `BLOCKED.md must be a regular single-link file: ${blockedPath}`,
      { path: blockedPath, nlink: stats.nlink },
    );
  }
  return blockedPath;
}

export async function writeBlockedReportSafely(
  worktreePath: string,
  input: BlockedReportInput,
): Promise<string> {
  const blockedPath = await assertSafeBlockedFileTarget(worktreePath);
  const content = renderBlockedMarkdown(input);
  const dir = path.dirname(blockedPath);
  const tmpPath = path.join(dir, `.tmp-BLOCKED.md-${process.pid}-${randomUUID()}`);
  let handle;
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, blockedPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  return blockedPath;
}

export async function buildCheckpointBlockedReport(
  input: CheckpointBlockedReportInput,
): Promise<BlockedReportInput> {
  const slug = input.slug ?? input.runId;
  const specMeta = await resolveCheckpointSpecMetadata(input.cwd, input.specPath, slug);
  return {
    featureName: input.featureName ?? specMeta.featureName,
    slug: specMeta.slug,
    branch: input.branch ?? 'unknown',
    stage: input.stage,
    problemType: input.problemType,
    errorOutput: input.errorOutput,
    errorFingerprint: input.errorFingerprint,
    attemptedFixes: input.attemptedFixes,
    impactedAcs: input.impactedAcs ?? specMeta.impactedAcs,
  };
}

export async function writeCheckpointBlockedReport(
  input: CheckpointBlockedReportInput,
): Promise<{ blockedFilePath: string; report: BlockedReportInput }> {
  const report = await buildCheckpointBlockedReport(input);
  const blockedFilePath = await writeBlockedReportSafely(input.cwd, report);
  return { blockedFilePath, report };
}
