export * from './core/errors.js';
export * from './core/exec.js';
export * from './core/config.js';
export * from './core/git.js';
export * from './core/fingerprint.js';
export * from './core/spec-parser.js';
export * from './core/checkpoint-schema.js';
export * from './core/agent-driver.js';
export type {
  AgentDriver as CopilotDriver,
  AgentInvocationOptions as CopilotInvocationOptions,
  AgentInvocationResult as CopilotInvocationResult,
} from './core/agent-driver.js';
export * from './core/runtime-adapter.js';
export * from './core/github-client.js';
export * from './core/blocked.js';
export * from './core/run-state.js';
export * from './core/redaction.js';
export * from './core/diagnostics.js';

export * from './doctor/index.js';
export * from './init/index.js';
export * from './audit/index.js';
export * from './verify/index.js';
export * from './evidence/index.js';
export * from './evidence/unit-adapters.js';
export * from './evidence/unit-evidence.js';
export * from './release/npm-trusted-publishing.js';
export {
  CopilotDeliverPlaywrightReporter,
  type PlaywrightReporterOptions,
} from './evidence/playwright-reporter.js';
export {
  CIRCUIT_BREAKER_EXIT_CODE,
  runCheckpoint,
  readStageCheckpoint,
  writeStageCheckpoint,
  type CheckpointOptions,
  type CheckpointResult,
  runHookStop,
  resolveActiveRunId,
  type HookStopOptions,
  type HookStopResult,
  runHookPreTool,
  formatPreToolDenyStderr,
  isForbiddenEnvPath,
  type PreToolDecision,
  type VsCodePreToolOutput,
  type HookPreToolOptions,
  type HookPreToolResult,
} from './hooks/index.js';
export {
  runDelivery,
  runWatch,
  QUESTION_COMMENT_MARKER,
  buildStage0Prompt,
  buildStage1Prompt,
  buildStage2Prompt,
  buildStage3VerifierPrompt,
  detectContractConflict,
  extractJsonFromOutput,
  formatClarificationMarkdown,
  parseStage0Verdict,
  buildDraftBlockedPrBody,
  buildPrBody,
  type RunOptions,
  type RunResult,
  type WatchOptions,
  type WatchResult,
  type ClarificationMarkdownInput,
  type ContractConflictInfo,
  type Stage0PromptInput,
  type Stage1PromptInput,
  type Stage2PromptInput,
  type Stage3VerifierPromptInput,
  type DraftBlockedPrBodyInput,
  type PrBodyInput,
} from './runner/index.js';
export * from './logs/index.js';
export { createProgram, runCli } from './cli/index.js';
