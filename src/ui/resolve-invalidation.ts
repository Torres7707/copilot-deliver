import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG_FILENAME } from '../core/config.js';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';
import {
  resolveCurrentBranchRef,
  resolveWorktreeScope,
  uiPacketPath,
  type WorktreeScope,
} from './scope.js';
import type { UiRunState } from './store.js';
import type {
  UiApprovalResolution,
  UiApprovalResolver,
  UiInvalidationCheck,
  UiResolutionCommonOptions,
} from './resolve-types.js';
import { isUiRequireTrustedApproval } from './resolve-trust.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function gitRun(
  runner: CommandRunner,
  cwd: string,
  args: string[],
): Promise<GitResult> {
  return runner.run('git', args, { cwd });
}

async function isAncestor(
  runner: CommandRunner,
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/.test(ancestor)) {
    return false;
  }
  const result = await gitRun(runner, cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return result.exitCode === 0;
}

async function readSafeFile(filePath: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink > 1) {
      return null;
    }
    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readSpecDigest(root: string, specPath: string): Promise<string | null> {
  const full = path.resolve(root, specPath);
  const relative = path.relative(root, full);
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  const raw = await readSafeFile(full);
  if (raw === null) {
    return null;
  }
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function rawRequiresTrustedApproval(raw: string | null): boolean {
  if (raw === null) {
    return false;
  }
  try {
    const parsed = JSON.parse(raw) as { ui?: { requireTrustedApproval?: unknown } };
    return parsed?.ui?.requireTrustedApproval === true;
  } catch {
    return false;
  }
}

export interface UiRunMutationOptions extends UiResolutionCommonOptions {
  scope?: WorktreeScope;
}

export interface CheckUiRunInvalidationOptions extends UiRunMutationOptions {
  run: UiRunState;
  resolveApproval: UiApprovalResolver;
}

/** Pure read-only freshness check; never writes state, lock, or invalidation. */
export async function checkUiRunInvalidation(
  options: CheckUiRunInvalidationOptions,
): Promise<UiInvalidationCheck> {
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const scope =
    options.scope ??
    (await resolveWorktreeScope({
      cwd: options.cwd,
      ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
      commandRunner: runner,
    }));
  const root = scope.identity.worktreeRoot;
  const projectRoot = scope.identity.projectRoot;
  const reasons: string[] = [];

  let currentBranchRef: string;
  try {
    currentBranchRef = await resolveCurrentBranchRef(root, runner);
  } catch (err) {
    return {
      fresh: false,
      reasons: [`current branch unavailable: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  let approval: UiApprovalResolution;
  try {
    approval = await options.resolveApproval({ cwd: projectRoot, worktreeKey: scope.worktreeKey });
  } catch (err) {
    const detail = err instanceof UiProtocolError ? `${err.reasonCode}: ${err.message}` : String(err);
    return {
      fresh: false,
      reasons: [`policy invalidation: ${detail}`],
      // Keep the §5.2 State B refusal so the writer can surface its details after persisting stale.
      ...(err instanceof UiProtocolError ? { cause: err } : {}),
    };
  }

  if (approval.baseSha !== options.run.baseSha) {
    reasons.push('baseline drift');
  }
  if (approval.policyDigest !== options.run.policyDigest) {
    reasons.push('policy digest drift');
  }
  const worktreeConfigRaw = await readSafeFile(path.join(projectRoot, DEFAULT_CONFIG_FILENAME));
  const projectRelative = path.relative(root, projectRoot).split(path.sep).join('/');
  const repoConfigPath =
    projectRelative.length > 0
      ? `${projectRelative}/${DEFAULT_CONFIG_FILENAME}`
      : DEFAULT_CONFIG_FILENAME;
  const headConfigResult = await gitRun(runner, root, ['show', `HEAD:${repoConfigPath}`]);
  const headConfigRaw = headConfigResult.exitCode === 0 ? headConfigResult.stdout : null;
  if (worktreeConfigRaw !== headConfigRaw) {
    reasons.push('worktree/HEAD config mismatch');
  }
  const strictApproval =
    isUiRequireTrustedApproval(approval.config) ||
    rawRequiresTrustedApproval(worktreeConfigRaw) ||
    rawRequiresTrustedApproval(headConfigRaw);
  if (strictApproval && options.run.origin === 'legacy_explicit') {
    reasons.push('ui.requireTrustedApproval forbids legacy_unverified');
  }
  const runBase = options.run.baseSha;
  if (!runBase || !(await isAncestor(runner, root, runBase, 'HEAD'))) {
    reasons.push('baseline is not an ancestor of HEAD');
  }
  if (options.run.expectedHead) {
    const head = await gitRun(runner, root, ['rev-parse', 'HEAD']);
    if (head.stdout.trim() !== options.run.expectedHead) {
      reasons.push('expected head drift');
    }
  }
  try {
    assertUiBranchBinding(options.run, currentBranchRef, scope);
  } catch (err) {
    reasons.push(err instanceof Error ? err.message : String(err));
  }
  const bindingStart = options.run.branchBinding?.startHead;
  if (
    typeof bindingStart === 'string' &&
    bindingStart.length > 0 &&
    !(await isAncestor(runner, root, bindingStart, 'HEAD'))
  ) {
    reasons.push('branch start head is not an ancestor of HEAD');
  }

  const specPath =
    typeof options.run.specDigest === 'object'
      ? options.run.specDigest.path ?? options.run.specPath
      : options.run.specPath;
  const expectedSha =
    typeof options.run.specDigest === 'object'
      ? options.run.specDigest.sha256
      : options.run.specDigest;
  if (!specPath) {
    reasons.push('run specPath missing');
  } else {
    const actualSha = await readSpecDigest(projectRoot, specPath);
    if (actualSha === null) {
      reasons.push('spec file unavailable or unsafe');
    } else if (
      typeof expectedSha === 'string' &&
      SHA256_HEX.test(expectedSha) &&
      actualSha !== expectedSha
    ) {
      reasons.push('spec bytes drift');
    }
    if (options.run.origin === 'ui_trusted') {
      const candidate = approval.candidates.find((entry) => entry.specPath === specPath);
      if (!candidate || candidate.origin !== 'ui_trusted') {
        reasons.push('trusted approval no longer covers spec');
      } else if (
        typeof expectedSha === 'string' &&
        SHA256_HEX.test(candidate.specDigest) &&
        candidate.specDigest !== expectedSha
      ) {
        reasons.push('registered spec digest drift');
      } else if (
        options.run.approvalRef !== undefined &&
        candidate.approvalRef !== options.run.approvalRef
      ) {
        reasons.push('approval ref drift');
      }
    } else if (
      options.run.approvalRef !== undefined ||
      options.run.autoSelectable ||
      approval.candidates.some(
        (entry) => entry.origin === 'ui_trusted' && entry.specPath === specPath,
      )
    ) {
      reasons.push('legacy run cannot hold trusted approval');
    }
  }

  const packetExpected = options.run.review?.packetSha256;
  if (typeof packetExpected === 'string' && packetExpected.length > 0) {
    const packetPath = uiPacketPath(
      root,
      approval.config.evidence.outputDir,
      scope.scope,
      options.run.runId,
      options.run.round,
    );
    const actualPacket = await readSafeFile(packetPath);
    if (actualPacket === null) {
      reasons.push('sealed packet missing');
    } else if (
      createHash('sha256').update(actualPacket, 'utf8').digest('hex') !== packetExpected
    ) {
      reasons.push('sealed packet digest drift');
    }
  }
  const reviewCommit = options.run.review?.commitSha;
  if (typeof reviewCommit === 'string' && reviewCommit.length > 0) {
    const head = await gitRun(runner, root, ['rev-parse', 'HEAD']);
    if (head.stdout.trim() !== reviewCommit) {
      reasons.push('review commit drift');
    }
  }

  if (reasons.length > 0) {
    return { fresh: false, reasons };
  }
  return { fresh: true, approval };
}

export function assertUiBranchBinding(
  run: UiRunState,
  currentBranchRef: string,
  scope: WorktreeScope,
): void {
  const binding = run.branchBinding;
  if (!binding) {
    return;
  }
  if (binding.branchRef !== currentBranchRef) {
    throw new UiProtocolError('Current branch does not match recorded branch binding', {
      reasonCode: 'BRANCH_MISMATCH',
      exitCode: 2,
      details: { recorded: binding.branchRef, current: currentBranchRef, scope: scope.scope },
    });
  }
}
