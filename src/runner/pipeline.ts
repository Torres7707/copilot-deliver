import { type AuditOptions, type AuditReport, runAudit } from '../audit/index.js';
import { DEFAULT_CONFIG_FILENAME, type DeliverConfig } from '../core/config.js';
import { recordDiagnosticEvent } from '../core/diagnostics.js';
import { ConfigError, TrustBoundaryError } from '../core/errors.js';
import { NodeCommandRunner } from '../core/exec.js';
import { ExecGitClient } from '../core/git.js';
import { GhCliGitHubClient, MockGitHubClient } from '../core/github-client.js';
import { LocalWorktreeRuntime, type WorktreeHandle } from '../core/runtime-adapter.js';
import type { RunState } from '../core/run-state.js';
import {
  generateRunId,
  loadEffectiveConfig,
  materializeSpecPath,
  nowIso,
  resolveDefaultDriver,
  resolveSpecInput,
} from './delivery-support.js';
import type { RunOptions, RunResult } from './index.js';
import {
  createEscalateBlocker,
  runDryRun,
  runStage0,
  runStage1,
  runStage2,
  runStage3,
  type DeliveryRuntimeContext,
  type DeliveryWorkspaceBase,
  type DeliveryWorkspaceContext,
} from './stages.js';
import { loadRunState, saveRunState } from './state.js';

export { parseIssueNumber } from './state.js';

/**
 * Headless runs must declare the two models they use.
 *
 * copilot-deliver ships no model id: the available catalog differs per user, provider and
 * subscription, so the implementer and the verifier models are taken from the project
 * configuration. Both must be set, and they must differ, otherwise the independent verification
 * of Stage 3 would be theatre.
 */
export function assertRunnerModelsConfigured(config: DeliverConfig): void {
  const implementer = config.runner.implementerModel.trim();
  const verifier = config.runner.verifierModel.trim();
  const missing: string[] = [];
  if (implementer.length === 0) {
    missing.push('runner.implementerModel');
  }
  if (verifier.length === 0) {
    missing.push('runner.verifierModel');
  }
  if (missing.length > 0) {
    throw new ConfigError(
      `Headless delivery requires explicit models: set ${missing.join(' and ')} in ${DEFAULT_CONFIG_FILENAME} to two models that exist in your local model catalog and differ from each other. Mode 1 (VS Code Agent UI) needs no model configuration.`,
      { missing, implementerModel: implementer, verifierModel: verifier },
    );
  }
  if (implementer.toLowerCase() === verifier.toLowerCase()) {
    throw new TrustBoundaryError(
      'runner.verifierModel must differ from runner.implementerModel for Stage 3 independent verification',
      { implementerModel: implementer, verifierModel: verifier },
    );
  }
}

export async function runDelivery(options: RunOptions): Promise<RunResult> {
  const cwd = options.cwd ?? process.cwd();
  const commandRunner = options.commandRunner ?? new NodeCommandRunner();
  const git = options.git ?? new ExecGitClient(commandRunner);
  const runtime = options.runtime ?? new LocalWorktreeRuntime(git);
  const runAuditFn: (options: AuditOptions) => Promise<AuditReport> =
    options.runAuditFn ?? runAudit;

  if (!(await git.isGitRepo(cwd))) {
    throw new ConfigError(`Directory is not a git repository: ${cwd}`, { cwd });
  }
  const repoRoot = await git.getRepoRoot(cwd);
  const config = await loadEffectiveConfig(repoRoot, options.configPath);
  // Fail fast before anything is created: a headless run without two distinct models cannot
  // deliver an independently verified result.
  assertRunnerModelsConfigured(config);
  const offlineMockMode =
    !options.copilotDriver &&
    (options.driver === 'mock' || (!options.driver && config.runner.driver === 'mock'));
  const github =
    options.github ??
    (offlineMockMode ? new MockGitHubClient() : new GhCliGitHubClient(commandRunner));
  const copilotDriver =
    options.copilotDriver ?? resolveDefaultDriver(options.driver, config, commandRunner);
  const resolved = await resolveSpecInput(cwd, repoRoot, options.input, github);
  const stateDir = config.runner.stateDir;

  let state: RunState;
  if (options.resumeRunId) {
    const existing = await loadRunState(repoRoot, stateDir, options.resumeRunId);
    if (!existing) {
      throw new ConfigError(`Run state not found for runId: ${options.resumeRunId}`, {
        runId: options.resumeRunId,
      });
    }
    state = {
      ...existing,
      status: 'running',
      ...(options.answer
        ? {
            resolvedAnswers: [
              ...(existing.resolvedAnswers ?? []),
              {
                answer: options.answer,
                answeredAt: nowIso(),
                ...(existing.questions && existing.questions.length > 0
                  ? { questions: existing.questions }
                  : {}),
              },
            ],
          }
        : {}),
      updatedAt: nowIso(),
    };
  } else {
    const timestamp = nowIso();
    state = {
      runId: generateRunId(resolved.spec.slug),
      slug: resolved.spec.slug,
      input: options.input,
      status: 'running',
      stage: 'stage-0-disambiguate',
      repairRound: 0,
      maxRepairRounds: config.runner.maxRepairRounds,
      attemptedRepairs: [],
      ...(resolved.issueNumber !== undefined ? { issueNumber: resolved.issueNumber } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  const persistState = async (): Promise<void> => {
    state.updatedAt = nowIso();
    await saveRunState(repoRoot, stateDir, state);
  };

  const runtimeContext: DeliveryRuntimeContext = {
    options,
    repoRoot,
    config,
    commandRunner,
    git,
    github,
    copilotDriver,
    offlineMockMode,
    resolved,
    stateDir,
    state,
    runAuditFn,
  };

  const runArgv = [options.input];
  await recordDiagnosticEvent({
    root: repoRoot,
    level: 'info',
    event: 'run.start',
    command: 'run',
    argv: runArgv,
    runId: state.runId,
    stage: state.stage,
    ...(state.branch !== undefined ? { branch: state.branch } : {}),
  });

  try {
    const result = await (async (): Promise<RunResult> => {
      // Dry run skips worktree creation, commits, pushes, comments, and PRs.
      if (options.dryRun) {
        return runDryRun(runtimeContext);
      }

      const currentBranch = await git.getCurrentBranch(repoRoot);
      const baseRef =
        currentBranch === 'HEAD' ? await git.getHeadSha(repoRoot) : currentBranch;

      const worktree: WorktreeHandle = await runtime.prepareWorkspace({
        repoRoot,
        slug: state.slug,
        worktreeDir: config.runner.worktreeDir,
        branchPrefix: config.runner.branchPrefix,
        baseRef,
      });

      const specPath = await materializeSpecPath(repoRoot, stateDir, worktree.path, resolved);
      state.branch = worktree.branch;
      state.worktreePath = worktree.path;
      state.specPath = specPath;
      state.stage = options.resumeRunId ? 'stage-0-disambiguate' : state.stage;
      await persistState();

      const workspaceBase: DeliveryWorkspaceBase = {
        ...runtimeContext,
        worktree,
        specPath,
        persistState,
      };
      const escalateBlocker = createEscalateBlocker(workspaceBase);
      const stageContext: DeliveryWorkspaceContext = { ...workspaceBase, escalateBlocker };

      const stage0 = await runStage0(stageContext);
      if (stage0.kind === 'done') {
        return stage0.result;
      }

      const stage1 = await runStage1(stageContext);
      if (stage1.kind === 'done') {
        return stage1.result;
      }

      const stage2 = await runStage2(stageContext);
      if (stage2.kind === 'done') {
        return stage2.result;
      }

      return runStage3(stageContext, {
        verdict: stage0.verdict,
        lastVerifyReport: stage2.lastVerifyReport,
        lastAuditReport: stage2.lastAuditReport,
      });
    })();

    await recordDiagnosticEvent({
      root: repoRoot,
      level: result.ok ? 'info' : 'warn',
      event: 'run.finish',
      command: 'run',
      argv: runArgv,
      runId: state.runId,
      stage: state.stage,
      ...(state.branch !== undefined ? { branch: state.branch } : {}),
      exitCode: result.ok ? 0 : 1,
      summary: `Run finished with status=${result.status}`,
      verdict: result.status,
    });
    return result;
  } catch (err) {
    await recordDiagnosticEvent({
      root: repoRoot,
      level: 'error',
      event: 'run.finish',
      command: 'run',
      argv: runArgv,
      runId: state.runId,
      stage: state.stage,
      ...(state.branch !== undefined ? { branch: state.branch } : {}),
      exitCode: 1,
      error: err,
      summary: err instanceof Error ? err.message : String(err),
      verdict: 'error',
    });
    throw err;
  }
}
