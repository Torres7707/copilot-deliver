import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { DeliverConfig } from '../core/config.js';
import {
  buildLegacyCandidate,
  buildTrustedCandidates,
  resolveLegacyBaseline,
  resolveVerifiedBaseline,
  type UiApprovalCandidate,
} from './approval-baseline.js';
import { SafeApprovalGitClient, type ApprovalGitClient } from './approval-git.js';
import {
  LEGACY_POLICY_DIGEST,
  verifyFixedExternalPolicy,
  type PolicyReader,
} from './approval-policy.js';
import { UiProtocolError } from './protocol.js';
import { assertWorktreeKey } from './scope-ids.js';

export interface UiApprovalResolveOptions {
  cwd: string;
  worktreeKey: string;
  specPath?: string;
}

export interface UiApprovalResolution {
  baseSha: string;
  policyDigest: string;
  config: DeliverConfig;
  candidates: UiApprovalCandidate[];
}

/** Internal test-injection seam; no CLI flag or environment variable selects it. */
export interface UiApprovalDependencies {
  policyReader?: PolicyReader;
  gitClient?: ApprovalGitClient;
}

export type { UiApprovalCandidate } from './approval-baseline.js';
export { formatApprovalRef, parseApprovalRef } from './spec-store.js';
export { LEGACY_POLICY_DIGEST } from './approval-policy.js';

function assertVerifiedPolicyShape(verified: Awaited<ReturnType<PolicyReader>>): asserts verified is NonNullable<Awaited<ReturnType<PolicyReader>>> {
  if (
    verified === null ||
    typeof verified.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(verified.digest) ||
    !verified.policy ||
    typeof verified.policy !== 'object'
  ) {
    throw new UiProtocolError('Invalid external policy result', {
      reasonCode: 'TRUST_ANCHOR_MISMATCH',
      exitCode: 2,
    });
  }
}

export async function resolveUiApproval(
  options: UiApprovalResolveOptions,
  deps: UiApprovalDependencies = {},
): Promise<UiApprovalResolution> {
  assertWorktreeKey(options.worktreeKey);
  if (typeof options.cwd !== 'string' || options.cwd.length === 0 || options.cwd.includes('\0')) {
    throw new UiProtocolError('cwd must be a non-empty path', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
    });
  }
  const cwd = path.resolve(options.cwd);
  const gitClient = deps.gitClient ?? new SafeApprovalGitClient(cwd);
  const rawRoot = await gitClient.getWorktreeRoot();
  let root: string;
  let canonicalCwd: string;
  try {
    root = await realpath(rawRoot);
    canonicalCwd = await realpath(cwd);
  } catch (err) {
    throw new UiProtocolError('Unable to canonicalize cwd or worktree root', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      cause: err,
    });
  }
  const rel = path.relative(root, canonicalCwd);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new UiProtocolError('cwd resolves outside the canonical worktree root', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { root, canonicalCwd },
    });
  }
  const projectRoot = await resolveProjectRoot({
    gitClient,
    root,
    canonicalCwd,
  });
  const headSha = await gitClient.resolveHead();
  const policyReader = deps.policyReader ?? verifyFixedExternalPolicy;
  const verified = await policyReader(options.worktreeKey);

  if (verified !== null) {
    assertVerifiedPolicyShape(verified);
    const entry = verified.policy.worktrees[options.worktreeKey];
    if (!entry) {
      throw new UiProtocolError('External policy has no entry for worktreeKey', {
        reasonCode: 'TRUST_ANCHOR_MISMATCH',
        exitCode: 2,
        details: { worktreeKey: options.worktreeKey },
      });
    }
    const { baseSha, config } = await resolveVerifiedBaseline({
      gitClient,
      worktreeKey: options.worktreeKey,
      baseRef: entry.baseRef,
      reviewedCommit: entry.reviewedCommit,
      headSha,
    });
    const candidates = await buildTrustedCandidates({
      gitClient,
      projectRoot,
      baseSha,
      specPath: options.specPath,
    });
    return { baseSha, policyDigest: verified.digest, config, candidates };
  }

  // Only after the fixed policy location is confirmed absent may legacy explicit apply.
  const { baseSha, config } = await resolveLegacyBaseline({
    gitClient,
    projectRoot,
    headSha,
  });
  const candidates = await buildLegacyCandidate({ projectRoot, specPath: options.specPath });
  return { baseSha, policyDigest: LEGACY_POLICY_DIGEST, config, candidates };
}

async function resolveProjectRoot(options: {
  gitClient: ApprovalGitClient;
  root: string;
  canonicalCwd: string;
}): Promise<string> {
  let prefix: string | undefined;
  try {
    prefix = await options.gitClient.getProjectPrefix?.();
  } catch {
    throw new UiProtocolError('Unable to resolve the project root inside the Git worktree', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
    });
  }
  if (typeof prefix !== 'string') {
    throw new UiProtocolError('Git client cannot resolve a project root prefix', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
    });
  }
  if (
    prefix.length > 0 &&
    (prefix.startsWith('/') ||
      prefix.includes('\\') ||
      prefix.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'))
  ) {
    throw new UiProtocolError(`Unsafe project prefix inside Git worktree: ${prefix}`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
    });
  }
  let projectRoot: string;
  try {
    projectRoot = await realpath(path.join(options.root, prefix));
  } catch (err) {
    throw new UiProtocolError('Unable to canonicalize the project root', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      cause: err,
    });
  }
  const fromRoot = path.relative(options.root, projectRoot);
  if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
    throw new UiProtocolError('Project root resolves outside the Git worktree root', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { root: options.root, projectRoot },
    });
  }
  const fromProject = path.relative(projectRoot, options.canonicalCwd);
  if (fromProject === '..' || fromProject.startsWith(`..${path.sep}`) || path.isAbsolute(fromProject)) {
    throw new UiProtocolError('cwd resolves outside the project root inside the Git worktree', {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { projectRoot, canonicalCwd: options.canonicalCwd },
    });
  }
  return projectRoot;
}
