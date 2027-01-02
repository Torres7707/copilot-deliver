import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { CommandRunner } from '../core/exec.js';
import { UiProtocolError } from './protocol.js';
import { invalidationError, persistUiInvalidation } from './resolve.js';
import type { UiApprovalResolution, UiApprovalResolver } from './resolve-types.js';
import type { WorktreeScope } from './scope.js';
import type { UiRunState } from './store.js';

const SHA40 = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface BranchAuthorizationOptions {
  runner: CommandRunner;
  root: string;
  stateDir: string;
  scope: WorktreeScope;
  approvalCwd: string;
  runScope: WorktreeScope;
  run: UiRunState;
  resolveApproval: UiApprovalResolver;
  now?: string;
}

export interface BranchAuthorization {
  approval: UiApprovalResolution;
  currentBranchRef: string;
  currentHead: string | null;
}

async function gitRevParse(runner: CommandRunner, cwd: string, ref: string): Promise<string | null> {
  const result = await runner.run('git', ['rev-parse', '--verify', '--quiet', ref], { cwd });
  if (result.exitCode !== 0) {
    return null;
  }
  const sha = result.stdout.trim();
  return SHA40.test(sha) ? sha : null;
}

async function isAncestor(
  runner: CommandRunner,
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!SHA40.test(ancestor)) {
    return false;
  }
  const result = await runner.run(
    'git',
    ['merge-base', '--is-ancestor', ancestor, descendant],
    { cwd },
  );
  return result.exitCode === 0;
}

async function readSpecDigest(projectRoot: string, specPath: string): Promise<string | null> {
  const full = path.resolve(projectRoot, specPath);
  const relative = path.relative(projectRoot, full);
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  let handle;
  try {
    handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink > 1) {
      return null;
    }
    const raw = await handle.readFile({ encoding: 'utf8' });
    return createHash('sha256').update(raw, 'utf8').digest('hex');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function refuseInvalidated(
  options: BranchAuthorizationOptions,
  reasons: string[],
  cause?: UiProtocolError,
): Promise<never> {
  const persisted = await persistUiInvalidation({
    cwd: options.root,
    stateDir: options.stateDir,
    scope: options.runScope,
    commandRunner: options.runner,
    runId: options.run.runId,
    reasons,
    now: options.now,
  });
  throw invalidationError(options.run.runId, reasons, persisted.rev, cause);
}

/**
 * Locked authorization check for every replay, reconcile, resume and fresh binding path.
 * Resolves the policy with the actual projectRoot as cwd, then verifies policyDigest, baseSha,
 * HEAD anchors, specDigest and recorded branch identity. Any drift persists `stale` and refuses
 * with exit code 2 instead of returning old authorization.
 */
export async function assertBranchAuthorization(
  options: BranchAuthorizationOptions,
): Promise<BranchAuthorization> {
  const { runner, root, scope, run } = options;
  let approval: UiApprovalResolution;
  try {
    approval = await options.resolveApproval({
      cwd: options.approvalCwd,
      worktreeKey: scope.worktreeKey,
    });
  } catch (err) {
    if (!(err instanceof UiProtocolError)) {
      throw err;
    }
    const reasons = [`policy invalidation: ${err.reasonCode}: ${err.message}`];
    return refuseInvalidated(options, reasons, err);
  }

  const reasons: string[] = [];
  if (approval.policyDigest !== run.policyDigest) {
    reasons.push(
      `policy digest drift: recorded ${String(run.policyDigest)}, resolved ${approval.policyDigest}`,
    );
  }
  if (approval.baseSha !== run.baseSha) {
    reasons.push(`baseline drift: recorded ${String(run.baseSha)}, resolved ${approval.baseSha}`);
  }
  const currentBranchRef = options.scope.branchRef;
  const currentHead = await gitRevParse(runner, root, 'HEAD');
  if (currentHead === null) {
    reasons.push('unable to resolve HEAD');
  }
  if (run.expectedHead !== undefined && currentHead !== run.expectedHead) {
    reasons.push(`expected head drift: recorded ${run.expectedHead}, current ${String(currentHead)}`);
  }
  if (run.startHead !== undefined && currentHead !== run.startHead) {
    reasons.push(`start head drift: recorded ${run.startHead}, current ${String(currentHead)}`);
  }
  const binding = run.branchBinding;
  if (binding) {
    if (binding.branchRef !== currentBranchRef) {
      reasons.push(
        `branch binding drift: recorded ${binding.branchRef}, current ${currentBranchRef}`,
      );
    }
    if (binding.startHead !== undefined && currentHead !== binding.startHead) {
      reasons.push(
        `branch start head drift: recorded ${binding.startHead}, current ${String(currentHead)}`,
      );
    }
  }
  if (
    run.baseSha !== undefined &&
    currentHead !== null &&
    !(await isAncestor(runner, root, run.baseSha, currentHead))
  ) {
    reasons.push('baseline is not an ancestor of HEAD');
  }

  const specPath =
    typeof run.specDigest === 'object' && run.specDigest !== null
      ? run.specDigest.path ?? run.specPath
      : run.specPath;
  const expectedSha =
    typeof run.specDigest === 'object' && run.specDigest !== null
      ? run.specDigest.sha256
      : run.specDigest;
  if (!specPath) {
    reasons.push('run specPath missing');
  } else {
    const actualSha = await readSpecDigest(options.approvalCwd, specPath);
    if (actualSha === null) {
      reasons.push('spec file unavailable or unsafe');
    } else if (
      typeof expectedSha === 'string' &&
      SHA256_HEX.test(expectedSha) &&
      actualSha !== expectedSha
    ) {
      reasons.push('spec bytes drift');
    }
    if (run.origin === 'ui_trusted') {
      const candidate = approval.candidates.find((entry) => entry.specPath === specPath);
      if (!candidate || candidate.origin !== 'ui_trusted') {
        reasons.push('trusted approval no longer covers spec');
      } else {
        if (
          typeof expectedSha === 'string' &&
          SHA256_HEX.test(expectedSha) &&
          candidate.specDigest !== expectedSha
        ) {
          reasons.push('registered spec digest drift');
        }
        if (run.approvalRef !== undefined && candidate.approvalRef !== run.approvalRef) {
          reasons.push('approval ref drift');
        }
      }
    } else if (
      run.approvalRef !== undefined ||
      run.autoSelectable ||
      approval.candidates.some(
        (entry) => entry.origin === 'ui_trusted' && entry.specPath === specPath,
      )
    ) {
      reasons.push('legacy run cannot hold trusted approval');
    }
  }

  if (reasons.length > 0) {
    return refuseInvalidated(options, reasons);
  }
  return { approval, currentBranchRef, currentHead };
}
