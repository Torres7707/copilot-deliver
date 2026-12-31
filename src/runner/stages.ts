import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuditOptions, AuditReport } from '../audit/index.js';
import type { AgentDriver } from '../core/agent-driver.js';
import type { Stage0Verdict } from '../core/checkpoint-schema.js';
import type { DeliverConfig } from '../core/config.js';
import {
  type DiagnosticEventInput,
  type DiagnosticLogLevel,
  recordDiagnosticEvent,
} from '../core/diagnostics.js';
import { ExternalToolError, TrustBoundaryError } from '../core/errors.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { GitHubClient } from '../core/github-client.js';
import type { WorktreeHandle } from '../core/runtime-adapter.js';
import type { RunStage, RunState } from '../core/run-state.js';
import { runEvidence } from '../evidence/index.js';
import { type VerifyReport, runVerify } from '../verify/index.js';
import type { BlockedProblemType } from './blocked.js';
import { writeBlockedFile } from './blocked.js';
import {
  READ_ONLY_DENY_TOOLS,
  buildFailureText,
  createEmptyAuditReport,
  createEmptyVerifyReport,
  createMockVerifyReport,
  detectConflictFromResult,
  extractVerifierSummaryFromOutput,
  parseStage0FromResult,
  runOfflineMockEvidence,
  summarizeFailure,
  type ResolvedInput,
} from './delivery-support.js';
import { fingerprintError } from './fingerprint.js';
import type { RunOptions, RunResult } from './index.js';
import { buildDraftBlockedPrBody, buildPrBody } from './pr-body.js';
import {
  buildStage0Prompt,
  buildStage1Prompt,
  buildStage2Prompt,
  buildStage3VerifierPrompt,
  formatClarificationMarkdown,
} from './prompts.js';
import { resolveStateDir } from './state.js';
import { parseVerifierVerdict, verifyVerifierAgentProfile } from './verifier-profile.js';
import { snapshotWorktreeState, snapshotsMatch } from './worktree-snapshot.js';

export interface DeliveryRuntimeContext {
  options: RunOptions;
  repoRoot: string;
  config: DeliverConfig;
  commandRunner: CommandRunner;
  git: GitClient;
  github: GitHubClient;
  copilotDriver: AgentDriver;
  offlineMockMode: boolean;
  resolved: ResolvedInput;
  stateDir: string;
  state: RunState;
  runAuditFn: (options: AuditOptions) => Promise<AuditReport>;
}

export interface DeliveryWorkspaceBase extends DeliveryRuntimeContext {
  worktree: WorktreeHandle;
  specPath: string;
  persistState: () => Promise<void>;
}

export type EscalateBlocker = (params: {
  stage: RunStage;
  problemType: BlockedProblemType;
  blockerReason: string;
  errorOutput: string;
  fingerprint: string;
}) => Promise<RunResult>;

export interface DeliveryWorkspaceContext extends DeliveryWorkspaceBase {
  escalateBlocker: EscalateBlocker;
}

export type Stage0Outcome =
  | { kind: 'done'; result: RunResult }
  | { kind: 'continue'; verdict: Stage0Verdict };

export type StageOutcome = { kind: 'done'; result: RunResult } | { kind: 'continue' };

export type Stage2Outcome =
  | { kind: 'done'; result: RunResult }
  | { kind: 'continue'; lastVerifyReport: VerifyReport; lastAuditReport: AuditReport };

export interface Stage3Params {
  verdict: Stage0Verdict;
  lastVerifyReport: VerifyReport;
  lastAuditReport: AuditReport;
}

async function recordStageEvent(
  ctx: { repoRoot: string; state: RunState },
  level: DiagnosticLogLevel,
  event: string,
  extra: Omit<DiagnosticEventInput, 'root' | 'level' | 'event' | 'command' | 'runId' | 'stage' | 'branch'> = {},
): Promise<void> {
  await recordDiagnosticEvent({
    root: ctx.repoRoot,
    level,
    event,
    command: 'run',
    argv: [],
    runId: ctx.state.runId,
    stage: ctx.state.stage,
    ...(ctx.state.branch !== undefined ? { branch: ctx.state.branch } : {}),
    ...extra,
  });
}

export async function runDryRun(ctx: DeliveryRuntimeContext): Promise<RunResult> {
  const { copilotDriver, resolved, state, options, config, repoRoot } = ctx;
  const resumeSessionId =
    copilotDriver.kind === 'vscode-agent' ? undefined : state.sessionId;
  const stage0Prompt = buildStage0Prompt({
    spec: resolved.spec,
    runId: state.runId,
    specPath: resolved.localSpecPath,
    priorQuestions: state.questions,
    answer: options.answer,
  });
  const stage0Result = await copilotDriver.invoke({
    prompt: stage0Prompt,
    cwd: repoRoot,
    mode: 'agent',
    ...(resolved.localSpecPath ? { addFiles: [resolved.localSpecPath] } : {}),
    model: config.runner.implementerModel,
    runId: state.runId,
    stage: 0,
    silent: true,
    resumeSessionId,
  });
  state.sessionId = stage0Result.sessionId ?? state.sessionId;
  if (stage0Result.exitCode !== 0) {
    throw new ExternalToolError(
      `Stage 0 Copilot invocation failed: ${stage0Result.stderr.trim() || stage0Result.stdout.trim() || `exit ${stage0Result.exitCode}`}`,
      { command: stage0Result.command, exitCode: stage0Result.exitCode, stderr: stage0Result.stderr },
    );
  }
  const conflict = detectConflictFromResult(stage0Result);
  if (conflict) {
    state.status = 'blocked';
    state.blockerReason = conflict.reason;
    state.lastErrorFingerprint = fingerprintError(conflict.reason);
    return { ok: false, status: 'blocked', state };
  }
  const verdict = parseStage0FromResult(stage0Result);
  if (verdict.status === 'needs_clarification') {
    state.status = 'awaiting_clarification';
    state.questions = verdict.questions ?? [];
    return { ok: true, status: 'awaiting_clarification', state };
  }
  state.questions = undefined;
  state.status = 'succeeded';
  return { ok: true, status: 'succeeded', state };
}

export function createEscalateBlocker(base: DeliveryWorkspaceBase): EscalateBlocker {
  const {
    state,
    worktree,
    resolved,
    git,
    github,
    offlineMockMode,
    repoRoot,
    persistState,
  } = base;
  return async (params) => {
    state.stage = params.stage;
    const blockedFilePath = await writeBlockedFile(worktree.path, {
      featureName: resolved.spec.title,
      slug: resolved.spec.slug,
      branch: worktree.branch,
      stage: params.stage,
      problemType: params.problemType,
      errorOutput: params.errorOutput,
      errorFingerprint: params.fingerprint,
      attemptedFixes: state.attemptedRepairs ?? [],
      impactedAcs: resolved.spec.acceptanceCriteria,
    });

    const dirtyEntries = await git.getStatusPorcelain(worktree.path);
    if (dirtyEntries.length > 0) {
      await git.addAllAndCommit(
        worktree.path,
        `chore(deliver): record blocker for ${resolved.spec.slug} (${params.problemType})`,
      );
    }

    if (!offlineMockMode && (await git.getRemoteUrl(repoRoot)) !== null) {
      await git.pushBranch(worktree.path, worktree.branch, true);
    }

    const prBody = buildDraftBlockedPrBody({
      spec: resolved.spec,
      runId: state.runId,
      branch: worktree.branch,
      baseRef: worktree.baseRef,
      issueNumber: resolved.issueNumber,
      stage: params.stage,
      problemType: params.problemType,
      blockerReason: params.blockerReason,
      errorFingerprint: params.fingerprint,
      attemptedRepairs: state.attemptedRepairs ?? [],
      blockedFilePath,
    });

    const pr = await github.createPullRequest({
      cwd: worktree.path,
      title: `[BLOCKED] ${resolved.spec.title}`,
      body: prBody,
      base: worktree.baseRef,
      head: worktree.branch,
      draft: true,
    });

    state.status = 'blocked';
    state.blockerReason = params.blockerReason;
    state.blockedFilePath = blockedFilePath;
    state.prUrl = pr.url;
    state.lastErrorFingerprint = params.fingerprint;
    await persistState();

    return {
      ok: false,
      status: 'blocked',
      state,
      prUrl: pr.url,
      blockedFilePath,
    };
  };
}

export async function runStage0(ctx: DeliveryWorkspaceContext): Promise<Stage0Outcome> {
  const {
    state,
    persistState,
    copilotDriver,
    resolved,
    options,
    config,
    worktree,
    specPath,
    escalateBlocker,
    github,
    repoRoot,
    stateDir,
  } = ctx;

  // Stage 0: disambiguation (escalate only on blocker)
  state.stage = 'stage-0-disambiguate';
  await persistState();
  await recordStageEvent(ctx, 'info', 'stage.start');

  const stage0ResumeSessionId =
    copilotDriver.kind === 'vscode-agent' ? undefined : state.sessionId;
  const stage0Prompt = buildStage0Prompt({
    spec: resolved.spec,
    runId: state.runId,
    specPath,
    priorQuestions: state.questions,
    answer: options.answer,
  });
  const stage0Result = await copilotDriver.invoke({
    prompt: stage0Prompt,
    cwd: worktree.path,
    mode: 'agent',
    addFiles: [specPath],
    model: config.runner.implementerModel,
    runId: state.runId,
    stage: 0,
    silent: true,
    resumeSessionId: stage0ResumeSessionId,
  });
  state.sessionId = stage0Result.sessionId ?? state.sessionId;

  const stage0Conflict = detectConflictFromResult(stage0Result);
  if (stage0Conflict) {
    const fingerprint = fingerprintError(stage0Conflict.reason);
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprint,
      summary: stage0Conflict.reason,
      error: stage0Conflict.rawMatch,
      verdict: 'contract-conflict',
    });
    return {
      kind: 'done',
      result: await escalateBlocker({
        stage: 'stage-0-disambiguate',
        problemType: 'contract-conflict',
        blockerReason: stage0Conflict.reason,
        errorOutput: stage0Conflict.rawMatch,
        fingerprint,
      }),
    };
  }

  if (stage0Result.exitCode !== 0) {
    const message = `Stage 0 Copilot invocation failed: ${stage0Result.stderr.trim() || stage0Result.stdout.trim() || `exit ${stage0Result.exitCode}`}`;
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprintError(message),
      summary: message,
      error: message,
    });
    throw new ExternalToolError(
      message,
      { command: stage0Result.command, exitCode: stage0Result.exitCode, stderr: stage0Result.stderr },
    );
  }

  const verdict = parseStage0FromResult(stage0Result);
  if (verdict.status === 'needs_clarification') {
    const questions = verdict.questions ?? [];
    state.questions = questions;
    state.status = 'awaiting_clarification';

    const clarificationMd = formatClarificationMarkdown({
      runId: state.runId,
      input: options.input,
      summary: verdict.summary,
      questions,
      isIssue: resolved.issueNumber !== undefined,
    });

    if (resolved.issueNumber !== undefined) {
      const comment = await github.postIssueComment(
        repoRoot,
        resolved.issueNumber,
        clarificationMd,
      );
      state.questionCommentId = comment.id;
    } else {
      const dir = resolveStateDir(repoRoot, stateDir);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${state.runId}-questions.md`), clarificationMd, 'utf8');
    }

    await persistState();
    await recordStageEvent(ctx, 'info', 'stage.complete', {
      summary: verdict.summary,
      verdict: verdict.status,
    });
    return {
      kind: 'done',
      result: {
        ok: true,
        status: 'awaiting_clarification',
        state,
      },
    };
  }

  state.questions = undefined;
  await persistState();
  await recordStageEvent(ctx, 'info', 'stage.complete', {
    summary: verdict.summary,
    verdict: verdict.status,
  });
  return { kind: 'continue', verdict };
}

export async function runStage1(ctx: DeliveryWorkspaceContext): Promise<StageOutcome> {
  const {
    state,
    persistState,
    config,
    offlineMockMode,
    commandRunner,
    worktree,
    escalateBlocker,
    resolved,
    specPath,
    copilotDriver,
  } = ctx;

  // Stage 1: contract check & failing annotated acceptance tests
  state.stage = 'stage-1-contract-tests';
  await persistState();
  await recordStageEvent(ctx, 'info', 'stage.start');

  const apiGenCommand = config.commands.apiGen ?? config.contract.apiGenCommand;
  if (!offlineMockMode && apiGenCommand) {
    const apiGenResult = await commandRunner.runShell(apiGenCommand, { cwd: worktree.path });
    if (apiGenResult.exitCode !== 0) {
      const errorOutput =
        apiGenResult.stderr.trim() ||
        apiGenResult.stdout.trim() ||
        `apiGen command exited with code ${apiGenResult.exitCode}`;
      const fingerprint = fingerprintError(errorOutput);
      await recordStageEvent(ctx, 'error', 'stage.failed', {
        errorFingerprint: fingerprint,
        summary: `Contract generation command failed: ${apiGenCommand}`,
        error: errorOutput,
        verdict: 'contract-conflict',
      });
      return {
        kind: 'done',
        result: await escalateBlocker({
          stage: 'stage-1-contract-tests',
          problemType: 'contract-conflict',
          blockerReason: `Contract generation command failed: ${apiGenCommand}`,
          errorOutput,
          fingerprint,
        }),
      };
    }
  }

  const stage1Prompt = buildStage1Prompt({ spec: resolved.spec, specPath, runId: state.runId });
  const stage1Result = await copilotDriver.invoke({
    prompt: stage1Prompt,
    cwd: worktree.path,
    mode: 'agent',
    addFiles: [specPath],
    model: config.runner.implementerModel,
    runId: state.runId,
    stage: 1,
    silent: true,
  });
  const stage1Conflict = detectConflictFromResult(stage1Result);
  if (stage1Conflict) {
    const fingerprint = fingerprintError(stage1Conflict.reason);
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprint,
      summary: stage1Conflict.reason,
      error: stage1Conflict.rawMatch,
      verdict: 'contract-conflict',
    });
    return {
      kind: 'done',
      result: await escalateBlocker({
        stage: 'stage-1-contract-tests',
        problemType: 'contract-conflict',
        blockerReason: stage1Conflict.reason,
        errorOutput: stage1Conflict.rawMatch,
        fingerprint,
      }),
    };
  }
  if (stage1Result.exitCode !== 0) {
    const message = `Stage 1 Copilot invocation failed: ${stage1Result.stderr.trim() || stage1Result.stdout.trim() || `exit ${stage1Result.exitCode}`}`;
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprintError(message),
      summary: message,
      error: message,
    });
    throw new ExternalToolError(
      message,
      { command: stage1Result.command, exitCode: stage1Result.exitCode, stderr: stage1Result.stderr },
    );
  }

  await recordStageEvent(ctx, 'info', 'stage.complete', {
    summary: 'Stage 1 acceptance tests prepared.',
  });
  return { kind: 'continue' };
}

export async function runStage2(ctx: DeliveryWorkspaceContext): Promise<Stage2Outcome> {
  const {
    state,
    persistState,
    config,
    offlineMockMode,
    commandRunner,
    git,
    worktree,
    escalateBlocker,
    resolved,
    specPath,
    copilotDriver,
    options,
    runAuditFn,
  } = ctx;

  // Stage 2: guarded implementation & bounded repair loop
  state.stage = 'stage-2-implement';
  await persistState();
  await recordStageEvent(ctx, 'info', 'stage.start');

  const maxConsecutive = config.runner.maxRepairRounds;
  const maxTotalRounds = maxConsecutive * 2;
  let lastVerifyReport: VerifyReport = createEmptyVerifyReport(worktree.path);
  let lastAuditReport: AuditReport = createEmptyAuditReport(worktree.baseRef);
  let lastFailureText: string | undefined;
  let stage2Passed = false;

  for (let attempt = 0; attempt < maxTotalRounds; attempt += 1) {
    const stage2Prompt = buildStage2Prompt({
      spec: resolved.spec,
      specPath,
      runId: state.runId,
      round: state.repairRound,
      failureFeedback: lastFailureText,
      errorFingerprint: state.lastErrorFingerprint,
      attemptedRepairs: state.attemptedRepairs ?? [],
    });

    const stage2Result = await copilotDriver.invoke({
      prompt: stage2Prompt,
      cwd: worktree.path,
      mode: 'agent',
      addFiles: [specPath],
      model: config.runner.implementerModel,
      runId: state.runId,
      stage: 2,
      silent: true,
    });

    const stage2Conflict = detectConflictFromResult(stage2Result);
    if (stage2Conflict) {
      const fingerprint = fingerprintError(stage2Conflict.reason);
      await recordStageEvent(ctx, 'error', 'stage.failed', {
        errorFingerprint: fingerprint,
        round: state.repairRound,
        summary: stage2Conflict.reason,
        error: stage2Conflict.rawMatch,
        verdict: 'contract-conflict',
      });
      return {
        kind: 'done',
        result: await escalateBlocker({
          stage: 'stage-2-implement',
          problemType: 'contract-conflict',
          blockerReason: stage2Conflict.reason,
          errorOutput: stage2Conflict.rawMatch,
          fingerprint,
        }),
      };
    }
    if (stage2Result.exitCode !== 0) {
      const message = `Stage 2 Copilot invocation failed: ${stage2Result.stderr.trim() || stage2Result.stdout.trim() || `exit ${stage2Result.exitCode}`}`;
      await recordStageEvent(ctx, 'error', 'stage.failed', {
        errorFingerprint: fingerprintError(message),
        round: state.repairRound,
        summary: message,
        error: message,
      });
      throw new ExternalToolError(
        message,
        { command: stage2Result.command, exitCode: stage2Result.exitCode, stderr: stage2Result.stderr },
      );
    }

    lastVerifyReport = options.runVerifyFn
      ? await options.runVerifyFn({
          cwd: worktree.path,
          configPath: options.configPath,
          commandRunner,
          git,
        })
      : offlineMockMode
        ? createMockVerifyReport(worktree.path, resolved.spec.acceptanceCriteria.length)
        : await runVerify({
            cwd: worktree.path,
            configPath: options.configPath,
            commandRunner,
            git,
          });
    lastAuditReport = await runAuditFn({
      cwd: worktree.path,
      base: worktree.baseRef,
      configPath: options.configPath,
      git,
    });

    if (lastVerifyReport.ok && lastAuditReport.ok) {
      stage2Passed = true;
      break;
    }

    lastFailureText = buildFailureText(lastVerifyReport, lastAuditReport);
    const fingerprint = fingerprintError(lastFailureText);
    const sameErrorCount =
      fingerprint === state.lastErrorFingerprint ? (state.sameErrorCount ?? 0) + 1 : 1;
    const failedGates = [
      ...(lastVerifyReport.ok ? [] : ['verify']),
      ...(lastAuditReport.ok ? [] : ['audit']),
    ];

    state.lastErrorFingerprint = fingerprint;
    state.sameErrorCount = sameErrorCount;
    state.repairRound += 1;
    state.attemptedRepairs = [
      ...(state.attemptedRepairs ?? []),
      {
        round: state.repairRound,
        fingerprint,
        summary: summarizeFailure(lastFailureText),
      },
    ];
    await persistState();

    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprint,
      round: state.repairRound,
      sameErrorCount,
      failedGates,
      summary: summarizeFailure(lastFailureText),
      error: lastFailureText,
      verdict: 'failed',
    });

    if (sameErrorCount >= maxConsecutive || state.repairRound >= maxTotalRounds) {
      const reason =
        sameErrorCount >= maxConsecutive
          ? `Circuit breaker tripped after ${sameErrorCount} consecutive identical errors (${fingerprint}).`
          : `Circuit breaker tripped after reaching maximum total repair rounds (${state.repairRound}/${maxTotalRounds}).`;
      await recordStageEvent(ctx, 'error', 'breaker.tripped', {
        errorFingerprint: fingerprint,
        round: state.repairRound,
        sameErrorCount,
        failedGates,
        summary: reason,
        error: lastFailureText,
        verdict: 'blocked',
      });
      return {
        kind: 'done',
        result: await escalateBlocker({
          stage: 'stage-2-implement',
          problemType: 'max-repair-rounds',
          blockerReason: reason,
          errorOutput: lastFailureText,
          fingerprint,
        }),
      };
    }
  }

  if (stage2Passed) {
    await recordStageEvent(ctx, 'info', 'stage.complete', {
      round: state.repairRound,
      summary: 'Stage 2 verification passed.',
      verdict: 'passed',
    });
  }
  return { kind: 'continue', lastVerifyReport, lastAuditReport };
}

export async function runStage3(
  ctx: DeliveryWorkspaceContext,
  params: Stage3Params,
): Promise<RunResult> {
  const {
    state,
    persistState,
    config,
    offlineMockMode,
    git,
    github,
    worktree,
    escalateBlocker,
    resolved,
    specPath,
    copilotDriver,
    options,
    repoRoot,
  } = ctx;
  const { verdict, lastVerifyReport, lastAuditReport } = params;

  // Stage 3: deterministic evidence + single fresh cross-model read-only Verifier
  state.stage = 'stage-3-verify';
  await persistState();
  await recordStageEvent(ctx, 'info', 'stage.start');

  const evidenceResult = options.runEvidenceFn
    ? await options.runEvidenceFn({
        cwd: worktree.path,
        specPath,
        outputDir: config.evidence.outputDir,
        ...(config.evidence.playwrightReportPath
          ? { playwrightReportPath: config.evidence.playwrightReportPath }
          : {}),
        ...(config.evidence.axeReportPath ? { axeReportPath: config.evidence.axeReportPath } : {}),
        git,
      })
    : offlineMockMode
      ? await runOfflineMockEvidence({
          worktreePath: worktree.path,
          specPath,
          spec: resolved.spec,
          outputDir: config.evidence.outputDir,
          git,
        })
      : await runEvidence({
          cwd: worktree.path,
          specPath,
          outputDir: config.evidence.outputDir,
          ...(config.evidence.playwrightReportPath
            ? { playwrightReportPath: config.evidence.playwrightReportPath }
            : {}),
          ...(config.evidence.axeReportPath ? { axeReportPath: config.evidence.axeReportPath } : {}),
          git,
        });
  if (!evidenceResult.ok) {
    const errorOutput = `Evidence verification failed: ${evidenceResult.manifest.summary.verified}/${evidenceResult.manifest.summary.total} verified, ${evidenceResult.manifest.summary.failed} failed, ${evidenceResult.manifest.summary.unverified} unverified.\n\n${evidenceResult.markdownTable}`;
    const fingerprint = fingerprintError(errorOutput);
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprint,
      failedGates: ['evidence'],
      summary: 'Deterministic AC evidence check did not pass.',
      error: errorOutput,
      verdict: 'failed',
    });
    return escalateBlocker({
      stage: 'stage-3-verify',
      problemType: 'verification-error',
      blockerReason: 'Deterministic AC evidence check did not pass.',
      errorOutput,
      fingerprint,
    });
  }

  if (copilotDriver.kind === 'vscode-agent') {
    await verifyVerifierAgentProfile(
      git,
      worktree.path,
      worktree.baseRef,
      config.runner.implementerModel,
    );
  }

  const beforeSnapshot = await snapshotWorktreeState(git, worktree.path);

  const verifierPrompt = buildStage3VerifierPrompt({
    spec: resolved.spec,
    evidence: evidenceResult,
    verifyReport: lastVerifyReport,
    auditReport: lastAuditReport,
    changedFiles: beforeSnapshot.status,
  });

  // Fresh context invocation: never pass resumeSessionId to the independent Verifier.
  const verifierAddFiles = [specPath, evidenceResult.manifestPath];
  const verifierResult = await copilotDriver.invoke({
    prompt: verifierPrompt,
    cwd: worktree.path,
    mode: 'deliver-verifier',
    agent: 'deliver-verifier',
    addFiles: verifierAddFiles,
    model: config.runner.verifierModel,
    denyTools: [...READ_ONLY_DENY_TOOLS],
    runId: state.runId,
    stage: 3,
    silent: true,
  });

  const afterSnapshot = await snapshotWorktreeState(git, worktree.path);
  if (!snapshotsMatch(beforeSnapshot, afterSnapshot)) {
    const message = 'Read-only Stage 3 verifier modified files in the worktree';
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprintError(message),
      failedGates: ['verifier'],
      summary: message,
      error: message,
      verdict: 'trust-boundary-violation',
    });
    throw new TrustBoundaryError(message, {
      beforeStatus: beforeSnapshot.status,
      afterStatus: afterSnapshot.status,
    });
  }

  if (verifierResult.exitCode !== 0) {
    const errorOutput =
      verifierResult.stderr.trim() ||
      verifierResult.stdout.trim() ||
      `Verifier exited with code ${verifierResult.exitCode}`;
    const fingerprint = fingerprintError(errorOutput);
    await recordStageEvent(ctx, 'error', 'verifier.result', {
      verdict: 'ERROR',
      summary: errorOutput,
      error: errorOutput,
    });
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprint,
      failedGates: ['verifier'],
      summary: 'Stage 3 independent Verifier invocation failed.',
      error: errorOutput,
      verdict: 'failed',
    });
    return escalateBlocker({
      stage: 'stage-3-verify',
      problemType: 'verification-error',
      blockerReason: 'Stage 3 independent Verifier invocation failed.',
      errorOutput,
      fingerprint,
    });
  }

  const verifierSummary = extractVerifierSummaryFromOutput(verifierResult);
  const verifierVerdict = parseVerifierVerdict(verifierResult);
  await recordStageEvent(
    ctx,
    verifierVerdict === 'CHANGES_REQUESTED' ? 'error' : 'info',
    'verifier.result',
    {
      verdict: verifierVerdict,
      summary: verifierSummary,
    },
  );
  if (verifierVerdict === 'CHANGES_REQUESTED') {
    const errorOutput =
      verifierSummary || 'Independent Stage 3 Verifier requested changes before merge.';
    const fingerprint = fingerprintError(errorOutput);
    await recordStageEvent(ctx, 'error', 'stage.failed', {
      errorFingerprint: fingerprint,
      failedGates: ['verifier'],
      summary: 'Independent Stage 3 Verifier returned CHANGES_REQUESTED.',
      error: errorOutput,
      verdict: verifierVerdict,
    });
    return escalateBlocker({
      stage: 'stage-3-verify',
      problemType: 'verification-error',
      blockerReason: 'Independent Stage 3 Verifier returned CHANGES_REQUESTED.',
      errorOutput,
      fingerprint,
    });
  }

  const awaitingHumanSignoff = verifierVerdict === 'UNKNOWN';
  const basePrBody = buildPrBody({
    spec: resolved.spec,
    runId: state.runId,
    branch: worktree.branch,
    baseRef: worktree.baseRef,
    issueNumber: resolved.issueNumber,
    stage0Summary: verdict.summary,
    evidence: evidenceResult,
    verifyReport: lastVerifyReport,
    auditReport: lastAuditReport,
    implementerModel: config.runner.implementerModel,
    verifierModel: config.runner.verifierModel,
    verifierSummary,
  });
  const prBody = awaitingHumanSignoff
    ? `> **Awaiting human verifier sign-off**: Stage 3 completed without an explicit machine-readable \`Verdict: APPROVE\`. This PR was opened as a draft for manual review.\n\n${basePrBody}`
    : basePrBody;

  if (afterSnapshot.status.length > 0) {
    await git.addAllAndCommit(worktree.path, `feat(deliver): ${resolved.spec.title}`);
  }

  if (!offlineMockMode && (await git.getRemoteUrl(repoRoot)) !== null) {
    await git.pushBranch(worktree.path, worktree.branch, true);
  }

  const pr = await github.createPullRequest({
    cwd: worktree.path,
    title: awaitingHumanSignoff
      ? `[Awaiting Verifier Sign-Off] ${resolved.spec.title}`
      : resolved.spec.title,
    body: prBody,
    base: worktree.baseRef,
    head: worktree.branch,
    draft: awaitingHumanSignoff,
  });

  state.status = 'succeeded';
  state.prUrl = pr.url;
  await persistState();
  await recordStageEvent(ctx, 'info', 'stage.complete', {
    summary: verifierSummary,
    verdict: verifierVerdict,
  });

  return {
    ok: true,
    status: 'succeeded',
    state,
    prUrl: pr.url,
    verifierSummary,
  };
}
