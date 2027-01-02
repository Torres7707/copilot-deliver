import { parseConfigJson, type DeliverConfig } from '../core/config.js';
import { type ApprovalGitClient } from './approval-git.js';
import { UiProtocolError, type UiReasonCode } from './protocol.js';
import {
  assertExplicitSpecPath,
  assertTrustedRegistryPath,
  formatApprovalRef,
  parseTrustedRegistry,
  readWorktreeRegularFile,
  sha256Hex,
  type TrustedRegistry,
} from './spec-store.js';

export const GOVERNANCE_CONFIG_PATH = '.copilot-deliver.json';
export const TRUSTED_REGISTRY_PATH = '.github/copilot-deliver/trusted-specs.json';
export const LEGACY_BASELINE_REFS = [
  'refs/remotes/origin/main',
  'refs/heads/main',
] as const;
const GOVERNANCE_REFS = [...LEGACY_BASELINE_REFS, 'HEAD'] as const;

export interface UiApprovalCandidate {
  specPath: string;
  specDigest: string;
  approvalRef?: string;
  origin: 'ui_trusted' | 'legacy_explicit';
}

export interface GovernanceConfigRecord {
  ref: string;
  sha: string;
  raw: Buffer;
  config: DeliverConfig;
}

function refuse(message: string, reasonCode: UiReasonCode = 'POLICY_REFUSED', details?: Record<string, unknown>): never {
  throw new UiProtocolError(message, { reasonCode, exitCode: 2, details });
}

function parseFrozenConfig(raw: Buffer, source: string): DeliverConfig {
  try {
    return parseConfigJson(raw.toString('utf8'), source);
  } catch (err) {
    refuse(`Unverifiable governance config at ${source}: ${err instanceof Error ? err.message : String(err)}`, 'POLICY_REFUSED', {
      source,
    });
  }
}

function enforceConfig(config: DeliverConfig): DeliverConfig {
  return config.mode === 'enforce' ? config : { ...config, mode: 'enforce' };
}

export async function resolveVerifiedBaseline(options: {
  gitClient: ApprovalGitClient;
  worktreeKey: string;
  baseRef: string;
  reviewedCommit: string;
  headSha: string;
}): Promise<{ baseSha: string; config: DeliverConfig }> {
  const { gitClient, worktreeKey, baseRef, reviewedCommit, headSha } = options;
  if (!/^[0-9a-f]{40}$/.test(reviewedCommit)) {
    refuse(`Invalid reviewedCommit for ${worktreeKey}`, 'TRUST_ANCHOR_MISMATCH', { reviewedCommit });
  }
  const resolved = await gitClient.resolveRef(baseRef);
  if (resolved !== reviewedCommit) {
    refuse('External policy baseline advanced or baseRef does not match reviewedCommit', 'TRUST_ANCHOR_MISMATCH', {
      baseRef,
      reviewedCommit,
      resolved,
    });
  }
  if (!(await gitClient.isAncestor(reviewedCommit, headSha))) {
    refuse('External policy reviewedCommit is not an ancestor of HEAD', 'TRUST_ANCHOR_MISMATCH', {
      reviewedCommit,
      headSha,
    });
  }
  const configBlob = await gitClient.readBlobAtCommit(reviewedCommit, GOVERNANCE_CONFIG_PATH);
  if (!configBlob) {
    refuse(`Governance config missing at pinned B: ${GOVERNANCE_CONFIG_PATH}`, 'POLICY_REFUSED', {
      baseSha: reviewedCommit,
    });
  }
  return { baseSha: reviewedCommit, config: enforceConfig(parseFrozenConfig(configBlob.bytes, `${reviewedCommit}:${GOVERNANCE_CONFIG_PATH}`)) };
}

export async function resolveLegacyBaseline(options: {
  gitClient: ApprovalGitClient;
  projectRoot: string;
  headSha: string;
}): Promise<{ baseSha: string; config: DeliverConfig }> {
  const { gitClient, projectRoot, headSha } = options;
  const records: GovernanceConfigRecord[] = [];
  for (const ref of GOVERNANCE_REFS) {
    const exists = await gitClient.refExists(ref);
    if (!exists) {
      if (ref === 'HEAD') {
        refuse('HEAD does not resolve to a commit', 'TRUST_ANCHOR_MISMATCH');
      }
      continue;
    }
    const sha = await gitClient.resolveRef(ref);
    if (sha === null) {
      refuse(`Existing ref ${ref} does not resolve to a commit`, 'TRUST_ANCHOR_MISMATCH', { ref });
    }
    const blob = await gitClient.readBlobAtCommit(sha, GOVERNANCE_CONFIG_PATH);
    if (!blob) {
      refuse(`Governance config missing at existing ref ${ref}`, 'POLICY_REFUSED', { ref, sha });
    }
    records.push({
      ref,
      sha,
      raw: blob.bytes,
      config: parseFrozenConfig(blob.bytes, `${ref}:${GOVERNANCE_CONFIG_PATH}`),
    });
  }
  let worktreeBytes: Buffer;
  try {
    worktreeBytes = await readWorktreeRegularFile(projectRoot, GOVERNANCE_CONFIG_PATH);
  } catch {
    refuse(`Worktree governance config is missing or unsafe: ${GOVERNANCE_CONFIG_PATH}`, 'POLICY_REFUSED');
  }
  const worktreeConfig = parseFrozenConfig(worktreeBytes, GOVERNANCE_CONFIG_PATH);
  const headRecord = records.find((record) => record.ref === 'HEAD');
  if (!headRecord || !headRecord.raw.equals(worktreeBytes)) {
    refuse('Worktree governance config diverges from HEAD', 'POLICY_REFUSED');
  }
  for (const record of records) {
    if (!record.raw.equals(worktreeBytes)) {
      refuse(`Governance config conflict at ${record.ref}`, 'POLICY_REFUSED', { ref: record.ref });
    }
    if (record.config.ui.requireTrustedApproval) {
      refuse(`Governance config requires trusted approval at ${record.ref}`, 'POLICY_REFUSED', {
        ref: record.ref,
      });
    }
  }
  if (worktreeConfig.ui.requireTrustedApproval) {
    refuse('Worktree governance config requires trusted approval', 'POLICY_REFUSED');
  }
  const ancestorShas = new Set<string>();
  for (const ref of LEGACY_BASELINE_REFS) {
    const sha = await gitClient.resolveRef(ref);
    if (sha !== null && (await gitClient.isAncestor(sha, headSha))) {
      ancestorShas.add(sha);
    }
  }
  for (const ref of LEGACY_BASELINE_REFS) {
    const sha = await gitClient.resolveRef(ref);
    if (sha !== null && ancestorShas.has(sha)) {
      return { baseSha: sha, config: enforceConfig(worktreeConfig) };
    }
  }
  refuse('No usable ancestor baseline found in origin/main or main', 'TRUST_ANCHOR_MISMATCH', { headSha });
}

export async function buildTrustedCandidates(options: {
  gitClient: ApprovalGitClient;
  projectRoot: string;
  baseSha: string;
  specPath?: string;
}): Promise<UiApprovalCandidate[]> {
  const { gitClient, projectRoot, baseSha, specPath } = options;
  const registryBlob = await gitClient.readBlobAtCommit(baseSha, TRUSTED_REGISTRY_PATH);
  if (!registryBlob) {
    refuse(`Trusted spec registry missing at pinned B: ${TRUSTED_REGISTRY_PATH}`, 'REGISTRY_INVALID', {
      baseSha,
    });
  }
  const registry: TrustedRegistry = parseTrustedRegistry(registryBlob.bytes);
  const requested = specPath !== undefined ? assertTrustedRegistryPath(specPath) : undefined;
  const candidates: UiApprovalCandidate[] = [];
  for (const entry of registry.specs) {
    if (requested !== undefined && entry.path !== requested) {
      continue;
    }
    const baseFile = await gitClient.readBlobAtCommit(baseSha, entry.path);
    if (!baseFile) {
      refuse(`Registered spec missing at pinned B: ${entry.path}`, 'SHA_MISMATCH', { specPath: entry.path });
    }
    let worktreeBytes: Buffer;
    try {
      worktreeBytes = await readWorktreeRegularFile(projectRoot, entry.path);
    } catch {
      refuse(`Registered spec missing or unsafe in worktree: ${entry.path}`, 'SHA_MISMATCH', {
        specPath: entry.path,
      });
    }
    const baseDigest = sha256Hex(baseFile.bytes);
    const worktreeDigest = sha256Hex(worktreeBytes);
    if (baseDigest !== entry.sha256 || worktreeDigest !== entry.sha256) {
      refuse(`Registered spec byte digest mismatch: ${entry.path}`, 'SHA_MISMATCH', {
        specPath: entry.path,
        expected: entry.sha256,
        baseDigest,
        worktreeDigest,
      });
    }
    candidates.push({
      specPath: entry.path,
      specDigest: entry.sha256,
      approvalRef: formatApprovalRef(entry.path, entry.sha256),
      origin: 'ui_trusted',
    });
  }
  return candidates;
}

export async function buildLegacyCandidate(options: {
  projectRoot: string;
  specPath?: string;
}): Promise<UiApprovalCandidate[]> {
  if (options.specPath === undefined) {
    return [];
  }
  const specPath = assertExplicitSpecPath(options.specPath);
  let bytes: Buffer;
  try {
    bytes = await readWorktreeRegularFile(options.projectRoot, specPath);
  } catch {
    refuse(`Explicit legacy spec path is missing or unsafe: ${options.specPath}`, 'UNSAFE_PATH', {
      specPath: options.specPath,
    });
  }
  return [
    {
      specPath: options.specPath,
      specDigest: sha256Hex(bytes),
      origin: 'legacy_explicit',
    },
  ];
}
