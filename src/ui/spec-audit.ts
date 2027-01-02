import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseSpecMarkdown } from '../core/spec-parser.js';
import type { GitClient } from '../core/git.js';
import { type ApprovalGitClient, type GitBlob } from './approval-git.js';
import {
  buildFrozenBaseline,
  frozenSurfaceMatches,
  listTree,
  normalizeRepoPath,
  readFrozenToolVersions,
  sha256Hex,
  validateFrozenBaseline,
  type FrozenBaseline,
  type FrozenSurfaceEntry,
  type FrozenToolVersions,
  type SpecAuditFinding,
  type ValidateBaselineManifestInput,
} from './gates-frozen.js';
import { readWorktreeRegularFile } from './spec-store.js';

export type {
  FrozenBaseline,
  FrozenSurfaceEntry,
  FrozenToolVersions,
  SpecAuditFinding,
  ValidateBaselineManifestInput,
};
export {
  buildFrozenBaseline,
  frozenSurfaceMatches,
  readFrozenToolVersions,
  validateFrozenBaseline,
};

export interface SpecAuditResult {
  ok: boolean;
  specPath?: string;
  specSha256?: string | null;
  findings: SpecAuditFinding[];
}

export interface SpecAuditOptions {
  baseSha: string;
  head?: string;
  worktree?: boolean;
  specPath?: string;
  expectedSpecSha256?: string;
  gitClient: ApprovalGitClient;
  git?: GitClient;
  root?: string;
}

export async function auditSpecChanges(options: SpecAuditOptions): Promise<SpecAuditResult> {
  const findings: SpecAuditFinding[] = [];
  const baseSha = options.baseSha;
  const specPath = options.specPath;
  const expected = options.expectedSpecSha256;
  const headSha = options.head;
  if (specPath !== undefined && options.worktree === true && options.root !== undefined) {
    findings.push(...await checkWorktreeSpec(options, baseSha, specPath, expected));
  }
  if (specPath !== undefined && headSha !== undefined) {
    findings.push(...await checkCommitSpec(options.gitClient, baseSha, headSha, specPath, expected));
  }
  if (headSha !== undefined) {
    findings.push(...await auditSpecDiff(options.gitClient, baseSha, headSha));
  }
  if (options.worktree === true && options.root !== undefined) {
    findings.push(...await auditSpecWorktreeChanges(options, baseSha));
  }
  return {
    ok: findings.length === 0,
    ...(specPath !== undefined ? { specPath } : {}),
    ...(expected !== undefined ? { specSha256: expected } : { specSha256: null }),
    findings,
  };
}

async function checkWorktreeSpec(
  options: SpecAuditOptions,
  baseSha: string,
  specPath: string,
  expected?: string,
): Promise<SpecAuditFinding[]> {
  const findings: SpecAuditFinding[] = [];
  const root = options.root;
  if (root === undefined) {
    return findings;
  }
  const baseBlob = await options.gitClient.readBlobAtCommit(baseSha, specPath).catch(() => null);
  const worktreeBytes = await readWorktreeSpec(root, specPath);
  const baseDigest = baseBlob === null ? null : sha256Hex(baseBlob.bytes);
  const worktreeDigest = worktreeBytes === null ? null : sha256Hex(worktreeBytes.bytes);
  if (expected !== undefined && worktreeDigest !== expected) {
    findings.push({
      rule: 'non-permitted-spec-change',
      message: `Spec ${specPath} bytes differ from the approved digest in the worktree`,
      path: specPath,
      details: { expected, actual: worktreeDigest },
    });
  } else if (worktreeDigest !== baseDigest) {
    findings.push({
      rule: 'non-permitted-spec-change',
      message: `Spec ${specPath} changed in the worktree relative to frozen baseline B`,
      path: specPath,
      details: { baseDigest, worktreeDigest },
    });
  }
  return findings;
}

async function checkCommitSpec(
  gitClient: ApprovalGitClient,
  baseSha: string,
  headSha: string,
  specPath: string,
  expected?: string,
): Promise<SpecAuditFinding[]> {
  const findings: SpecAuditFinding[] = [];
  const baseBlob = await gitClient.readBlobAtCommit(baseSha, specPath).catch(() => null);
  const headBlob = await readSpecAtCommit(gitClient, headSha, specPath);
  const baseDigest = baseBlob === null ? null : sha256Hex(baseBlob.bytes);
  const headDigest = headBlob === null ? null : sha256Hex(headBlob.bytes);
  if (expected !== undefined && headDigest !== expected) {
    findings.push({
      rule: 'non-permitted-spec-change',
      message: `Spec ${specPath} bytes differ from the approved digest at final commit`,
      path: specPath,
      details: { expected, actual: headDigest },
    });
  } else if (headDigest !== baseDigest) {
    findings.push({
      rule: 'non-permitted-spec-change',
      message: `Spec ${specPath} changed in B..H relative to frozen baseline B`,
      path: specPath,
      details: { baseDigest, headDigest },
    });
  }
  return findings;
}

async function readSpecAtCommit(gitClient: ApprovalGitClient, commitSha: string, specPath: string): Promise<GitBlob | null> {
  try {
    return await gitClient.readBlobAtCommit(commitSha, specPath);
  } catch {
    return null;
  }
}

async function readWorktreeSpec(root: string, specPath: string): Promise<GitBlob | null> {
  try {
    const bytes = await readWorktreeRegularFile(root, specPath);
    return { bytes, mode: '100644', blobSha: '' };
  } catch {
    return null;
  }
}

async function auditSpecDiff(gitClient: ApprovalGitClient, baseSha: string, headSha: string): Promise<SpecAuditFinding[]> {
  const baseEntries = await listTree(gitClient, baseSha);
  const headEntries = await listTree(gitClient, headSha);
  const baseMap = new Map(baseEntries.map((entry) => [normalizeRepoPath(entry.path), entry]));
  const headMap = new Map(headEntries.map((entry) => [normalizeRepoPath(entry.path), entry]));
  const all = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort();
  const findings: SpecAuditFinding[] = [];
  for (const entryPath of all) {
    if (!isSpecPath(entryPath)) {
      continue;
    }
    const before = baseMap.get(entryPath) ?? null;
    const after = headMap.get(entryPath) ?? null;
    if (before === null && after === null) {
      continue;
    }
    const changed = before === null || after === null || before.sha !== after.sha || before.mode !== after.mode;
    if (!changed) {
      continue;
    }
    findings.push({
      rule: 'non-permitted-spec-change',
      message: `Spec ${entryPath} changed in B..H`,
      path: entryPath,
      details: { before: before?.sha ?? null, after: after?.sha ?? null },
    });
  }
  return findings;
}

function isSpecPath(entryPath: string): boolean {
  const normalized = normalizeRepoPath(entryPath).toLowerCase();
  return normalized.endsWith('.md') && (normalized.startsWith('docs/specs/') || normalized.startsWith('specs/'));
}

async function auditSpecWorktreeChanges(
  options: SpecAuditOptions,
  baseSha: string,
): Promise<SpecAuditFinding[]> {
  if (options.root === undefined) {
    return [];
  }
  const findings: SpecAuditFinding[] = [];
  const seen = new Set<string>();
  for (const dir of ['docs/specs', 'specs']) {
    for (const file of await listFiles(options.root, dir)) {
      if (!isSpecPath(file)) {
        continue;
      }
      seen.add(file);
      const baseBlob = await options.gitClient.readBlobAtCommit(baseSha, file).catch(() => null);
      const bytes = await readWorktreeSpec(options.root, file);
      if (bytes === null) {
        if (baseBlob !== null) {
          findings.push({
            rule: 'non-permitted-spec-change',
            message: `Spec ${file} was removed from the worktree`,
            path: file,
            details: { base: sha256Hex(baseBlob.bytes), worktree: null },
          });
        }
        continue;
      }
      const digest = sha256Hex(bytes.bytes);
      if (baseBlob === null || sha256Hex(baseBlob.bytes) !== digest) {
        findings.push({
          rule: 'non-permitted-spec-change',
          message: `Spec ${file} changed in the worktree`,
          path: file,
          details: { base: baseBlob === null ? null : sha256Hex(baseBlob.bytes), worktree: digest },
        });
      }
    }
  }
  const baseEntries = await listTree(options.gitClient, baseSha);
  for (const entry of baseEntries) {
    const removedPath = normalizeRepoPath(entry.path);
    if (!isSpecPath(removedPath) || seen.has(removedPath)) {
      continue;
    }
    const baseBlob = await options.gitClient.readBlobAtCommit(baseSha, removedPath).catch(() => null);
    if (baseBlob === null) {
      continue;
    }
    findings.push({
      rule: 'non-permitted-spec-change',
      message: `Spec ${removedPath} was removed from the worktree`,
      path: removedPath,
      details: { base: sha256Hex(baseBlob.bytes), worktree: null },
    });
  }
  return findings;
}

async function listFiles(root: string, relativeDir: string): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(path.join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = dir.length === 0 ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        result.push(normalizeRepoPath(rel));
      }
    }
  }
  await walk(relativeDir);
  return result.sort();
}

export function describeSpecChangeForAudit(
  before: string | null,
  after: string | null,
  specPath: string,
): string | null {
  if (before === null || after === null) {
    return before === after ? null : `Spec ${specPath} was added or removed`;
  }
  const beforeSpec = parseSpecMarkdown(before, specPath);
  const afterSpec = parseSpecMarkdown(after, specPath);
  const beforeAcs = beforeSpec.acceptanceCriteria.map((ac) => `${ac.id}:${ac.evidenceMode}:${ac.description}`).join('\n');
  const afterAcs = afterSpec.acceptanceCriteria.map((ac) => `${ac.id}:${ac.evidenceMode}:${ac.description}`).join('\n');
  if (beforeAcs !== afterAcs) {
    return `Acceptance criteria changed in ${specPath}`;
  }
  if (beforeSpec.contractSection !== afterSpec.contractSection) {
    return `Frozen contract changed in ${specPath}`;
  }
  if (beforeSpec.outOfScope.join('\n') !== afterSpec.outOfScope.join('\n')) {
    return `Out-of-scope section changed in ${specPath}`;
  }
  return null;
}
