import type { AuditOptions, AuditReport } from '../audit/index.js';
import type { ClarificationQuestion, CopilotDriver } from '../core/copilot-driver.js';
import { NotImplementedError } from '../core/errors.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { GitHubClient } from '../core/github-client.js';
import type { RuntimeAdapter } from '../core/runtime-adapter.js';
import type { EvidenceOptions, EvidenceResult } from '../evidence/index.js';
import type { VerifyOptions, VerifyReport } from '../verify/index.js';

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
  blockerReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RunOptions {
  cwd?: string;
  input: string;
  resumeRunId?: string;
  answer?: string;
  driver?: 'cli' | 'mock';
  copilotDriver?: CopilotDriver;
  git?: GitClient;
  github?: GitHubClient;
  runtime?: RuntimeAdapter;
  commandRunner?: CommandRunner;
  runVerifyFn?: (options: VerifyOptions) => Promise<VerifyReport>;
  runAuditFn?: (options: AuditOptions) => Promise<AuditReport>;
  runEvidenceFn?: (options: EvidenceOptions) => Promise<EvidenceResult>;
  configPath?: string;
  dryRun?: boolean;
}

export interface RunResult {
  ok: boolean;
  status: RunStatus;
  state: RunState;
  prUrl?: string;
  verifierSummary?: string;
  blockedFilePath?: string;
}

export interface WatchOptions {
  cwd?: string;
  once?: boolean;
  intervalSeconds?: number;
  label?: string;
  specsDir?: string;
  maxIterations?: number;
  driver?: 'cli' | 'mock';
  copilotDriver?: CopilotDriver;
  git?: GitClient;
  github?: GitHubClient;
  runtime?: RuntimeAdapter;
  commandRunner?: CommandRunner;
  runVerifyFn?: (options: VerifyOptions) => Promise<VerifyReport>;
  runAuditFn?: (options: AuditOptions) => Promise<AuditReport>;
  runEvidenceFn?: (options: EvidenceOptions) => Promise<EvidenceResult>;
  configPath?: string;
}

export interface WatchResult {
  ok: boolean;
  iterations: number;
  processed: RunResult[];
}

export function runDelivery(_options: RunOptions): Promise<RunResult> {
  return Promise.reject(
    new NotImplementedError('run is scheduled for Wave 2 implementation'),
  );
}

export function runWatch(_options: WatchOptions): Promise<WatchResult> {
  return Promise.reject(
    new NotImplementedError('watch is scheduled for Wave 2 implementation'),
  );
}
