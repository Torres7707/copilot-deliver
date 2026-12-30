import type { AuditOptions, AuditReport } from '../audit/index.js';
import type { AgentDriver } from '../core/agent-driver.js';
import type { DriverType } from '../core/config.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { GitHubClient } from '../core/github-client.js';
import type {
  AttemptedRepair,
  ResolvedAnswer,
  RunStage,
  RunState,
  RunStatus,
} from '../core/run-state.js';
import type { RuntimeAdapter } from '../core/runtime-adapter.js';
import type { EvidenceOptions, EvidenceResult } from '../evidence/index.js';
import type { VerifyOptions, VerifyReport } from '../verify/index.js';

export type { AttemptedRepair, ResolvedAnswer, RunStage, RunState, RunStatus };

export interface RunOptions {
  cwd?: string;
  input: string;
  resumeRunId?: string;
  answer?: string;
  driver?: DriverType | 'cli';
  copilotDriver?: AgentDriver;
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
  driver?: DriverType | 'cli';
  copilotDriver?: AgentDriver;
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

export { runDelivery, parseIssueNumber } from './pipeline.js';
export { runWatch } from './watch.js';
export {
  AttemptedRepairSchema,
  ResolvedAnswerSchema,
  RunStageSchema,
  RunStateSchema,
  RunStatusSchema,
  canonicalizeCandidatePath,
  findActiveStateByInput,
  listRunStates,
  loadRunState,
  resolveStateDir,
  resolveStateFilePath,
  saveRunState,
  validateRunId,
  type RunStateMatcher,
} from './state.js';
export { fingerprintError, normalizeErrorText } from './fingerprint.js';
export {
  renderBlockedMarkdown,
  writeBlockedFile,
  type BlockedDecisionOption,
  type BlockedProblemType,
  type BlockedReportInput,
} from './blocked.js';
export {
  QUESTION_COMMENT_MARKER,
  buildStage0Prompt,
  buildStage1Prompt,
  buildStage2Prompt,
  buildStage3VerifierPrompt,
  detectContractConflict,
  extractJsonFromOutput,
  formatClarificationMarkdown,
  parseStage0Verdict,
  type ClarificationMarkdownInput,
  type ContractConflictInfo,
  type Stage0PromptInput,
  type Stage1PromptInput,
  type Stage2PromptInput,
  type Stage3VerifierPromptInput,
} from './prompts.js';
export {
  buildDraftBlockedPrBody,
  buildPrBody,
  type DraftBlockedPrBodyInput,
  type PrBodyInput,
} from './pr-body.js';
