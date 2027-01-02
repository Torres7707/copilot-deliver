import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { applyPrepareTests, applyRecordRed, applyImplementSlice } from './stage1.js';
import { applyStage0Verdict, applyClarificationAnswer } from './stage0.js';
import { applyRepairRequest, applyRepairRetry, parseRepairRetryPayload } from './repair.js';
import { parsePrepareTestsPayload } from './red.js';
import { UiProtocolError, type UiReasonCode } from './protocol.js';
import { runUiGates } from './gates.js';
import { commitUiRun } from './commit.js';
import { finalizeUiRun } from './finalize.js';
import type { UiFinalizeDependencies } from './finalize.js';
import type { UiGatesDependencies } from './gates.js';
import { resolveHandoff, type HandoffResolveInput } from './handoff.js';
import {
  captureProductionTree,
  changedTestFiles,
} from './stage1-snapshot.js';
import { readStage1SliceRecord } from './slices.js';
import { resolveUiReportPath } from './stage1-runner.js';
import { runSpecPath, runSpecSha, uiNextActionForPhase } from './resolve.js';
import { resultKindForPhase, readPacketRef } from './transition-run.js';
import {
  assertImplementSliceEligible,
  assertRunGatesEligible,
  clearSliceCompletionForAcs,
  isSliceRecordInvalidated,
} from './transition-guards.js';
import type { WorktreeScope } from './scope.js';
import type { UiRunState } from './store.js';
import type { RunUiCommandOptions } from './transition-types.js';
import type { UiStageTransitionResult } from './stage0.js';
import type { StepActionResult } from './transition-journal.js';

export interface StepActionContext {
  root: string;
  stateDir: string;
  scope: WorktreeScope;
  options: RunUiCommandOptions;
  runner: CommandRunner;
  now?: string;
}

export function gatesDepsOf(
  options: RunUiCommandOptions,
  runner: CommandRunner,
  root: string,
): UiGatesDependencies {
  void root;
  return {
    ...(options.approvalDependencies ?? {}),
    ...(options.gatesDependencies ?? {}),
    commandRunner: options.gatesDependencies?.commandRunner ?? runner,
    ...(options.git !== undefined ? { git: options.git } : {}),
  };
}

export function finalizeDepsOf(
  options: RunUiCommandOptions,
  runner: CommandRunner,
  root: string,
): UiFinalizeDependencies {
  const provided = options.finalizeDependencies ?? {};
  return {
    ...provided,
    ...(runner instanceof NodeCommandRunner && provided.commandRunner === undefined
      ? { commandRunner: runner }
      : {}),
    ...(options.git !== undefined && provided.git === undefined ? { git: options.git } : {}),
    gatesDependencies: {
      ...gatesDepsOf(options, runner, root),
      ...(provided.gatesDependencies ?? {}),
    },
  };
}

async function deriveCommitWhitelist(run: UiRunState, root: string): Promise<string[]> {
  const paths = new Set<string>();
  const record = readStage1SliceRecord(run.receiptRefs);
  if (record) {
    for (const binding of record.bindings) {
      paths.add(binding.testFile);
    }
    const baseline = new Map(record.snapshot.productionFiles.map((entry) => [entry.path, entry.hash]));
    const current = await captureProductionTree(root);
    for (const entry of current) {
      if (entry.origin !== 'snapshot') continue;
      // Only files that were already part of the Stage 1 baseline can be proven approved;
      // brand-new untracked files are refused as foreign instead of being auto-added.
      if (baseline.has(entry.path) && baseline.get(entry.path) !== entry.hash) {
        paths.add(entry.path);
      }
    }
  } else {
    for (const entry of await captureProductionTree(root)) {
      if (entry.origin === 'snapshot') paths.add(entry.path);
    }
    for (const entry of await changedTestFiles(root)) paths.add(entry.path);
  }
  const specPath = runSpecPath(run);
  if (specPath !== undefined) paths.add(specPath);
  return [...paths].filter((entry) => !entry.startsWith('.copilot-deliver/'));
}

function repairTransition(
  transition: UiStageTransitionResult,
  extraFacts: Record<string, unknown> = {},
): StepActionResult {
  return {
    kind: 'transition',
    transition: {
      ...transition,
      facts: { ...transition.facts, ...extraFacts },
    },
  };
}

function stage1Context(
  run: UiRunState,
  approval: { config: Parameters<typeof applyPrepareTests>[2]['config']; baseSha: string },
  ctx: StepActionContext,
) {
  return {
    repoRoot: ctx.root,
    config: approval.config,
    frozenConfig: approval.config,
    baseSha: approval.baseSha,
    ...(ctx.now !== undefined ? { now: ctx.now } : {}),
  };
}

async function normalizedStageRun(
  run: UiRunState,
  action: 'prepare_tests' | 'implement_slice',
  now?: string,
): Promise<UiRunState> {
  if (action === 'implement_slice') {
    assertImplementSliceEligible(run);
  }
  if (run.phase !== 'repair') {
    return run;
  }
  const retried = await applyRepairRetry(
    run,
    action === 'prepare_tests' ? { testChange: true } : { testChange: false },
    now !== undefined ? { now } : undefined,
  );
  return retried.state;
}

export async function executeStepAction(
  action: string,
  payload: unknown,
  run: UiRunState,
  approval: {
    config: Parameters<typeof applyPrepareTests>[2]['config'];
    baseSha: string;
  },
  ctx: StepActionContext,
): Promise<StepActionResult> {
  const now = ctx.now;
  const stage0Options = { repoRoot: ctx.root, ...(now !== undefined ? { now } : {}) };

  switch (action) {
    case 'stage0_verdict':
      return { kind: 'transition', transition: await applyStage0Verdict(run, payload, stage0Options) };
    case 'answer_clarification':
      return { kind: 'transition', transition: await applyClarificationAnswer(run, payload, stage0Options) };

    case 'prepare_tests': {
      let base = await normalizedStageRun(run, 'prepare_tests', now);
      if (run.phase === 'repair' || (run.phase === 'stage1' && run.repairRound > 0)) {
        const parsed = parsePrepareTestsPayload(payload);
        base = {
          ...base,
          receiptRefs: clearSliceCompletionForAcs(base.receiptRefs, parsed.acIds),
        };
      }
      return {
        kind: 'transition',
        transition: await applyPrepareTests(base, payload, stage1Context(base, approval, ctx)),
      };
    }
    case 'record_red':
      return {
        kind: 'transition',
        transition: await applyRecordRed(run, payload, stage1Context(run, approval, ctx)),
      };
    case 'implement_slice': {
      assertImplementSliceEligible(run);
      const base = await normalizedStageRun(run, 'implement_slice', now);
      return {
        kind: 'transition',
        transition: await applyImplementSlice(base, payload, stage1Context(base, approval, ctx)),
      };
    }

    case 'run_gates': {
      assertRunGatesEligible(run);
      const gates = await runUiGates(
        {
          cwd: ctx.scope.identity.projectRoot,
          worktreeKey: ctx.scope.worktreeKey,
          ...(runSpecPath(run) !== undefined ? { specPath: runSpecPath(run) as string } : {}),
          ...(run.expectedHead !== undefined ? { finalCommit: run.expectedHead } : {}),
        },
        gatesDepsOf(ctx.options, ctx.runner, ctx.root),
      );
      if (!gates.ok) {
        const messages = gates.findings
          .map((finding) => finding.message)
          .filter((message) => message.length > 0);
        const failedGates = [...new Set(gates.findings.map((finding) => finding.rule))];
        const transition = await applyRepairRequest(
          run,
          {
            error: messages.join('; ') || `gates failed: ${gates.reasonCode}`,
            ...(failedGates.length > 0 ? { failedGates } : {}),
          },
          stage0Options,
        );
        return repairTransition(transition, {
          gatesReason: gates.reasonCode,
          findingsCount: gates.findings.length,
        });
      }
      const timestamp = now ?? new Date().toISOString();
      const nextState: UiRunState = {
        ...run,
        phase: 'pending_commit',
        status: 'running',
        stage: 'stage-2-implement',
        updatedAt: timestamp,
      };
      const transition: UiStageTransitionResult = {
        state: nextState,
        phase: 'pending_commit',
        nextAction: 'commit',
        reasonCode: 'OK',
        resultKind: 'in_progress',
        exitCode: 0,
        facts: {
          status: 'gates_passed',
          stage: 2,
          findings: gates.findings.length,
          baseSha: gates.baseSha,
        },
        artifacts: {},
        userMessage: 'Gates passed; commit the approved whitelist next.',
      };
      return { kind: 'transition', transition };
    }

    case 'commit': {
      const whitelist = await deriveCommitWhitelist(run, ctx.root);
      const outcome = await commitUiRun(
        {
          repoRoot: ctx.root,
          cwd: ctx.root,
          runId: run.runId,
          scope: ctx.scope.scope,
          stateDir: ctx.stateDir,
          whitelist,
          message: `deliver(${run.slug}): ${run.runId}`,
          ...(now !== undefined ? { now } : {}),
        },
        { commandRunner: ctx.runner },
      );
      return {
        kind: 'persisted',
        state: outcome.state,
        phase: outcome.state.phase,
        nextAction: outcome.state.phase === 'stage3' ? 'finalize' : null,
        reasonCode: 'OK',
        resultKind: resultKindForPhase(outcome.state.phase),
        facts: {
          commitSha: outcome.commitSha,
          treeSha: outcome.treeSha,
          parentSha: outcome.parentSha,
          changedPaths: outcome.changedPaths,
          replayed: outcome.replayed,
        },
        artifacts: {},
        userMessage: `Committed ${outcome.commitSha} on the approved whitelist only.`,
      };
    }

    case 'finalize': {
      if (run.expectedHead === undefined) {
        throw new UiProtocolError('finalize requires the delivery commit H', {
          reasonCode: 'PRECONDITION_FAILED',
          exitCode: 2,
        });
      }
      const specPath = runSpecPath(run);
      const specSha = runSpecSha(run);
      const outcome = await finalizeUiRun(
        {
          repoRoot: ctx.root,
          cwd: ctx.scope.identity.projectRoot,
          runId: run.runId,
          scope: ctx.scope.scope,
          stateDir: ctx.stateDir,
          commitSha: run.expectedHead,
          round: run.round,
          ...(specPath !== undefined ? { specPath } : {}),
          ...(specSha !== undefined ? { specSha256: specSha } : {}),
          worktreeKey: ctx.scope.worktreeKey,
          evidenceOutputDir: approval.config.evidence.outputDir,
          reportPath: resolveUiReportPath(approval.config, ctx.scope.identity.projectRoot),
          roundStartedAt: run.createdAt,
          ...(now !== undefined ? { now } : {}),
        },
        finalizeDepsOf(ctx.options, ctx.runner, ctx.root),
      );
      return {
        kind: 'persisted',
        state: outcome.state,
        phase: outcome.phase,
        nextAction: outcome.envelope.nextAction,
        reasonCode: outcome.reasonCode,
        resultKind: outcome.resultKind,
        facts: outcome.envelope.facts,
        artifacts: outcome.envelope.artifacts,
        userMessage: outcome.envelope.userMessage,
      };
    }

    case 'prepare_handoff': {
      if (run.phase !== 'pending_verifier') {
        throw new UiProtocolError(`prepare_handoff is not allowed in phase ${run.phase}`, {
          reasonCode: 'INVALID_TRANSITION',
          exitCode: 2,
          details: { action: 'prepare_handoff', phase: run.phase },
        });
      }
      const packet = readPacketRef(run.receiptRefs);
      if (packet === undefined || run.expectedHead === undefined) {
        throw new UiProtocolError('prepare_handoff requires a sealed packet and delivery commit H', {
          reasonCode: 'PRECONDITION_FAILED',
          exitCode: 2,
        });
      }
      const round = packet.round ?? run.round;
      const handoffInput: HandoffResolveInput = {
        runId: run.runId,
        scope: ctx.scope.scope,
        round,
        commitSha: run.expectedHead,
        packet: { path: packet.path, sha256: packet.sha256 },
        worktreeKey: ctx.scope.worktreeKey,
        // P2 identity is BLOCKED: no implementer model identity is recorded; T14 still emits
        // the sealed target and manual fresh-chat fallback without claiming a verified identity.
        implementerModels: ['unrecorded-implementer'],
      };
      const result = await resolveHandoff(
        { ...handoffInput, rev: run.rev } as HandoffResolveInput,
        null,
        { env: ctx.options.env ?? process.env },
      );
      const transition: UiStageTransitionResult = {
        state: run,
        phase: 'pending_verifier',
        nextAction: 'prepare_handoff',
        reasonCode: result.envelope.reasonCode as UiReasonCode,
        resultKind: 'pending_verifier',
        exitCode: 0,
        facts: {
          round,
          commitSha: run.expectedHead,
          packet: { path: packet.path, sha256: packet.sha256 },
          review: result.review,
          handoffReasonCode: result.reasonCode,
          cardParams: result.cardParams,
          nativeCard: result.nativeCard,
          delivery: result.delivery,
          fallback: result.fallback,
          askUser: result.askUser,
        },
        artifacts: {},
        userMessage: result.envelope.userMessage,
      };
      return { kind: 'transition', transition, choices: result.envelope.choices };
    }

    case 'request_repair': {
      const transition = await applyRepairRequest(run, payload, stage0Options);
      if (transition.phase === 'repair' && transition.state.stage === 'stage-1-contract-tests') {
        transition.state = {
          ...transition.state,
          receiptRefs: clearSliceCompletionForAcs(transition.state.receiptRefs),
        };
      }
      return { kind: 'transition', transition };
    }
    case 'retry': {
      const record = readStage1SliceRecord(run.receiptRefs);
      const parsed = parseRepairRetryPayload(payload);
      if (
        (run.stage === 'stage-1-contract-tests' || isSliceRecordInvalidated(record)) &&
        parsed.testChange === false &&
        parsed.scopeChange !== true
      ) {
        throw new UiProtocolError(
          'retry with testChange=false cannot skip Stage 1 contract tests',
          {
            reasonCode: 'INVALID_TRANSITION',
            exitCode: 2,
            details: { action: 'retry', phase: run.phase, stage: run.stage },
          },
        );
      }
      const transition = await applyRepairRetry(
        run,
        payload,
        now !== undefined ? { now } : undefined,
      );
      if (transition.phase === 'stage1') {
        transition.state = {
          ...transition.state,
          receiptRefs: clearSliceCompletionForAcs(transition.state.receiptRefs),
        };
      }
      return { kind: 'transition', transition };
    }
    case 'recheck': {
      const packet = readPacketRef(run.receiptRefs);
      const transition: UiStageTransitionResult = {
        state: run,
        phase: run.phase,
        nextAction: uiNextActionForPhase(run.phase),
        reasonCode: run.phase === 'pending_verifier' ? 'WAITING_VERIFIER' : 'OK',
        resultKind: resultKindForPhase(run.phase),
        exitCode: 0,
        facts: {
          drift: false,
          invalidation: run.invalidation,
          ...(packet !== undefined ? { packet: { path: packet.path, sha256: packet.sha256 } } : {}),
        },
        artifacts: {},
        userMessage: 'Recheck passed: current facts are consistent.',
      };
      return { kind: 'transition', transition };
    }
    default:
      throw new UiProtocolError(`Unknown ui step action: ${action}`, {
        reasonCode: 'POLICY_FORBIDDEN_ACTION',
        exitCode: 2,
      });
  }
}
