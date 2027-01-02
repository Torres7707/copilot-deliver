import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { NodeCommandRunner } from '../core/exec.js';
import { prepareDraftInput, cleanupDraftInput, runDraft } from './draft.js';
import type { DraftContext, DraftEnvelope, DraftInputPreparation, DraftInvocation } from './draft.js';
import { reanchorUiRun, runUiNext } from './next.js';
import { runUiStepCommand } from './transition-step.js';
import { buildUiReportEnvelope, resolveUiScopeForCwd } from './transition-run.js';
import { resolverOf } from './transition-resolve.js';
import { assertScopeRepairBudget } from './repair.js';
import { UiProtocolError, type UiEnvelope } from './protocol.js';
import { assertExplicitSpecPath } from './spec-store.js';
import type { RunUiCommandOptions, UiResolveApprovalInput } from './transition-types.js';

export type { RunUiCommandOptions, UiResolveApprovalInput, UiTransitionRuntime } from './transition-types.js';
export { cleanupDraftInput, prepareDraftInput } from './draft.js';

function draftContext(
  options: RunUiCommandOptions,
  runner: NodeCommandRunner,
  stateDir: string,
): Promise<DraftContext> {
  return resolveUiScopeForCwd({
    cwd: options.cwd,
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    commandRunner: runner,
  }).then((scope) => ({
    worktreeRoot: scope.identity.worktreeRoot,
    stateDir,
    scope: scope.scope,
    ...(options.now !== undefined ? { now: new Date(options.now) } : {}),
  }));
}

/** `ui draft --prepare-input`: creates the ignored, untracked, single-use stdin file. */
export async function prepareUiDraftInput(
  options: RunUiCommandOptions,
  _providedResolver?: UiResolveApprovalInput,
): Promise<DraftInputPreparation> {
  const runner = new NodeCommandRunner();
  const ctx = await draftContext(options, runner, options.stateDir ?? '.copilot-deliver/state');
  return prepareDraftInput(ctx);
}

/** Cleans up only an exact prepared `.copilot-deliver/ui-input/ui-input-*.md` file. */
export async function cleanupUiDraftInput(
  options: RunUiCommandOptions,
  relativePath: string,
): Promise<{ path: string; removed: boolean }> {
  const runner = new NodeCommandRunner();
  const ctx = await draftContext(options, runner, options.stateDir ?? '.copilot-deliver/state');
  return cleanupDraftInput(ctx, relativePath);
}

export async function runUiDraftCommand(
  options: RunUiCommandOptions,
  _providedResolver?: UiResolveApprovalInput,
): Promise<UiEnvelope | DraftEnvelope> {
  if (options.prepareInput) {
    throw new UiProtocolError('--prepare-input is dispatched through prepareUiDraftInput', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const runner = new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const ctx = await draftContext(options, runner, stateDir);
  if (typeof options.target !== 'string' || options.target.length === 0) {
    throw new UiProtocolError('ui draft requires --target <docs/specs/<slug>.md>', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const action =
    options.action ??
    (options.stdin !== undefined || options.input !== undefined ? 'create' : 'adopt');
  if (action !== 'create' && action !== 'adopt') {
    throw new UiProtocolError('ui draft action must be create or adopt', {
      reasonCode: 'POLICY_FORBIDDEN_ACTION',
      exitCode: 2,
    });
  }
  let invocation: DraftInvocation;
  if (action === 'create') {
    const stdin =
      options.stdin !== undefined
        ? options.stdin
        : options.input !== undefined && options.input !== '-'
          ? options.input
          : undefined;
    invocation = {
      action: 'create',
      target: options.target,
      input: '-',
      ...(stdin !== undefined ? { stdin } : {}),
    };
  } else {
    invocation = {
      action: 'adopt',
      target: options.target,
      ...(options.input !== undefined ? { input: options.input } : {}),
    };
  }
  try {
    const envelope = await runDraft(ctx, invocation);
    if (options.preparedPath !== undefined) {
      await cleanupDraftInput(ctx, options.preparedPath);
    }
    return envelope;
  } catch (error) {
    if (options.preparedPath !== undefined) {
      await cleanupDraftInput(ctx, options.preparedPath).catch(() => undefined);
    }
    throw error;
  }
}

async function assertExplicitSpecExists(root: string, specPath: string): Promise<void> {
  const relative = assertExplicitSpecPath(specPath);
  let exists = false;
  try {
    await lstat(path.join(root, relative));
    exists = true;
  } catch {
    exists = false;
  }
  if (!exists) {
    throw new UiProtocolError(`Spec is not an available approval candidate: ${specPath}`, {
      reasonCode: 'SPEC_NOT_REGISTERED',
      exitCode: 2,
      details: { specPath, reason: 'missing' },
    });
  }
}

export async function runUiNextCommand(
  options: RunUiCommandOptions,
  providedResolver?: UiResolveApprovalInput,
): Promise<UiEnvelope> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const stateDir = options.stateDir ?? '.copilot-deliver/state';
  const resolveApproval = resolverOf(options, providedResolver);
  const scope = await resolveUiScopeForCwd({
    cwd: options.cwd,
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    commandRunner: runner,
  });
  if (options.spec !== undefined) {
    await assertExplicitSpecExists(scope.identity.projectRoot, options.spec);
  }
  // T07 total repair budget is scope-wide: a new run id cannot escape an exhausted breaker.
  // The scope resolved from projectRoot already encodes the project in its scope key.
  await assertScopeRepairBudget({
    repoRoot: scope.identity.worktreeRoot,
    stateDir,
    scope: scope.scope,
  });
  if (options.redeliver === true) {
    return reanchorUiRun({
      cwd: options.cwd,
      projectRoot: scope.identity.projectRoot,
      stateDir,
      resolveApproval,
      redeliver: true,
      ...(options.spec !== undefined ? { specPath: options.spec } : {}),
      ...(options.preflight !== undefined ? { preflight: options.preflight } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.commandRunner !== undefined ? { commandRunner: options.commandRunner } : {}),
    });
  }
  return runUiNext({
    cwd: options.cwd,
    projectRoot: scope.identity.projectRoot,
    stateDir,
    resolveApproval,
    ...(options.spec !== undefined ? { specPath: options.spec } : {}),
    ...(options.run !== undefined ? { runId: options.run } : {}),
    ...(options.preflight !== undefined ? { preflight: options.preflight } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.commandRunner !== undefined ? { commandRunner: options.commandRunner } : {}),
  });
}

export async function runUiStep(
  options: RunUiCommandOptions,
  providedResolver?: UiResolveApprovalInput,
): Promise<UiEnvelope> {
  return runUiStepCommand(options, providedResolver);
}

export async function runUiReportCommand(
  options: RunUiCommandOptions,
): Promise<UiEnvelope> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  return buildUiReportEnvelope(
    {
      cwd: options.cwd,
      ...(options.run !== undefined ? { run: options.run } : {}),
      ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    },
    runner,
  );
}

/* eslint-disable @typescript-eslint/unified-signatures */
export function runUiCommand(
  command: 'draft',
  options: RunUiCommandOptions & { prepareInput: true },
  providedResolver?: UiResolveApprovalInput,
): Promise<DraftInputPreparation>;
export function runUiCommand(
  command: 'draft',
  options: RunUiCommandOptions,
  providedResolver?: UiResolveApprovalInput,
): Promise<UiEnvelope>;
export function runUiCommand(
  command: 'next' | 'step' | 'report',
  options: RunUiCommandOptions,
  providedResolver?: UiResolveApprovalInput,
): Promise<UiEnvelope>;
/* eslint-enable @typescript-eslint/unified-signatures */
export async function runUiCommand(
  command: 'draft' | 'next' | 'step' | 'report',
  options: RunUiCommandOptions,
  providedResolver?: UiResolveApprovalInput,
): Promise<UiEnvelope | DraftInputPreparation> {
  switch (command) {
    case 'draft':
      if (options.prepareInput) {
        return prepareUiDraftInput(options, providedResolver);
      }
      return runUiDraftCommand(options, providedResolver) as Promise<UiEnvelope>;
    case 'next':
      return runUiNextCommand(options, providedResolver);
    case 'step':
      return runUiStepCommand(options, providedResolver);
    case 'report':
      return runUiReportCommand(options);
    default:
      throw new UiProtocolError(`Unknown ui command: ${String(command)}`, {
        reasonCode: 'INVALID_INPUT',
        exitCode: 1,
      });
  }
}

export { runUiNextCommand as runUiNext, runUiReportCommand as runUiReport };
