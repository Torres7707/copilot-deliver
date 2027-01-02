import { createHash } from 'node:crypto';
import type { GitClient } from '../core/git.js';
import { GOVERNANCE_CONFIG_PATH, TRUSTED_REGISTRY_PATH } from './approval-baseline.js';
import type { ApprovalGitClient } from './approval-git.js';
import { UiProtocolError } from './protocol.js';

const FORBIDDEN_SURFACE_PATTERNS: readonly string[] = [
  GOVERNANCE_CONFIG_PATH,
  'scripts/verify.sh',
  'scripts/**',
  '.github/**',
  'schemas/**',
  'tests/e2e/**',
  'eslint.config.*',
  'tsconfig*.json',
  '.eslintrc*',
  'playwright.config.*',
  'vitest.config.*',
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  '.npmrc',
  '.yarnrc*',
  '.nvmrc',
  '.node-version',
  '.tool-versions',
];

export interface FrozenSurfaceEntry {
  path: string;
  atBase: string | null;
  atHead: string | null;
  changed: boolean;
}

export interface FrozenToolVersions {
  nodeMajor: number;
  packageManager: string | null;
  engineNode: string | null;
  pinned: boolean;
}

export interface FrozenBaseline {
  baseSha: string;
  baseRef: string;
  policyDigest: string;
  origin: 'ui_trusted' | 'legacy_explicit';
  configSha256: string;
  registrySha256: string | null;
  treeSha256: string;
  surface: FrozenSurfaceEntry[];
  toolVersions: FrozenToolVersions;
}

export interface ValidateBaselineManifestInput {
  manifest: FrozenBaseline;
  gitClient: ApprovalGitClient;
  git?: GitClient;
  finalCommit?: string;
  root?: string;
}

export interface SpecAuditFinding {
  rule: string;
  message: string;
  path: string;
  details?: Record<string, unknown>;
}

interface TreeEntryLike {
  mode: string;
  sha: string;
  path: string;
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function normalizeRepoPath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function refuse(
  message: string,
  reasonCode: 'POLICY_REFUSED' | 'TRUST_ANCHOR_MISMATCH' | 'UNSAFE_PATH',
  details?: Record<string, unknown>,
): never {
  throw new UiProtocolError(message, { reasonCode, exitCode: 2, details });
}

function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegex(pattern: string): RegExp {
  let source = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    if (pattern.startsWith('**/', index)) {
      source += '(?:[^/]+/)*';
      index += 2;
      continue;
    }
    if (pattern.startsWith('**', index)) {
      source += '.*';
      index += 1;
      continue;
    }
    const ch = pattern.charAt(index);
    if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += escapeRegexChar(ch);
    }
  }
  return new RegExp(`${source}$`);
}

function safeMatchesAny(filePath: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    const clean = pattern.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (clean.length === 0) {
      continue;
    }
    if (clean.endsWith('/')) {
      if (filePath === clean.slice(0, -1) || filePath.startsWith(clean)) {
        return true;
      }
      continue;
    }
    if (globToRegex(clean).test(filePath)) {
      return true;
    }
  }
  return false;
}

export function frozenSurfaceMatches(entryPath: string): boolean {
  const normalized = normalizeRepoPath(entryPath);
  if (normalized === 'docs/specs' || normalized.startsWith('docs/specs/')) {
    return false;
  }
  if (normalized === 'specs' || normalized.startsWith('specs/')) {
    return false;
  }
  return safeMatchesAny(normalized, FORBIDDEN_SURFACE_PATTERNS);
}

function parsePackageJsonToolVersions(raw: string | null): Pick<FrozenToolVersions, 'packageManager' | 'engineNode'> {
  if (raw === null) {
    return { packageManager: null, engineNode: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { packageManager: null, engineNode: null };
    }
    const record = parsed as Record<string, unknown>;
    const packageManager = typeof record.packageManager === 'string' ? record.packageManager : null;
    const engines = record.engines;
    const engineNode =
      engines !== null && typeof engines === 'object' && !Array.isArray(engines)
        ? typeof (engines as Record<string, unknown>).node === 'string'
          ? String((engines as Record<string, unknown>).node)
          : null
        : null;
    return { packageManager, engineNode };
  } catch {
    return { packageManager: null, engineNode: null };
  }
}

export async function listTree(gitClient: ApprovalGitClient, commitSha: string): Promise<TreeEntryLike[]> {
  if (gitClient.listTreeAtCommit === undefined) {
    return [];
  }
  return gitClient.listTreeAtCommit(commitSha);
}

export async function readFrozenToolVersions(options: {
  gitClient: ApprovalGitClient;
  baseSha: string;
}): Promise<FrozenToolVersions> {
  const { gitClient, baseSha } = options;
  const blob = await gitClient.readBlobAtCommit(baseSha, 'package.json');
  const parsed = parsePackageJsonToolVersions(blob === null ? null : blob.bytes.toString('utf8'));
  return {
    nodeMajor: 22,
    packageManager: parsed.packageManager,
    engineNode: parsed.engineNode,
    pinned: parsed.packageManager !== null || parsed.engineNode !== null,
  };
}

export async function buildFrozenBaseline(options: {
  baseSha: string;
  baseRef: string;
  policyDigest: string;
  origin: 'ui_trusted' | 'legacy_explicit';
  gitClient: ApprovalGitClient;
  finalCommit?: string;
}): Promise<FrozenBaseline> {
  const { baseSha, gitClient, finalCommit } = options;
  const configBlob = await gitClient.readBlobAtCommit(baseSha, GOVERNANCE_CONFIG_PATH);
  if (configBlob === null) {
    refuse('Frozen governance config missing at B', 'POLICY_REFUSED', { baseSha });
  }
  const registryBlob = await gitClient.readBlobAtCommit(baseSha, TRUSTED_REGISTRY_PATH);
  const endSha = finalCommit ?? baseSha;
  const baseEntries = await listTree(gitClient, baseSha);
  const endEntries = await listTree(gitClient, endSha);
  const baseMap = new Map(baseEntries.map((entry) => [normalizeRepoPath(entry.path), entry]));
  const endMap = new Map(endEntries.map((entry) => [normalizeRepoPath(entry.path), entry]));
  const paths = [...new Set([...baseMap.keys(), ...endMap.keys()])].sort();
  const surface: FrozenSurfaceEntry[] = [];
  for (const entryPath of paths) {
    if (!frozenSurfaceMatches(entryPath)) {
      continue;
    }
    const atBase = baseMap.get(entryPath) ?? null;
    const atHead = endMap.get(entryPath) ?? null;
    const changed = atBase === null || atHead === null || atBase.sha !== atHead.sha || atBase.mode !== atHead.mode;
    surface.push({ path: entryPath, atBase: atBase?.sha ?? null, atHead: atHead?.sha ?? null, changed });
  }
  const toolVersions = await readFrozenToolVersions({ gitClient, baseSha });
  const treeHash = createHash('sha256');
  for (const entry of baseEntries) {
    treeHash.update(`${entry.mode}:${entry.sha}:${entry.path}\n`);
  }
  return {
    baseSha,
    baseRef: options.baseRef,
    policyDigest: options.policyDigest,
    origin: options.origin,
    configSha256: sha256Hex(configBlob.bytes),
    registrySha256: registryBlob === null ? null : sha256Hex(registryBlob.bytes),
    treeSha256: treeHash.digest('hex'),
    surface,
    toolVersions,
  };
}

export async function validateFrozenBaseline(input: ValidateBaselineManifestInput): Promise<SpecAuditFinding[]> {
  const findings: SpecAuditFinding[] = [];
  const { manifest, gitClient } = input;
  if (!/^[0-9a-f]{40}$/.test(manifest.baseSha)) {
    findings.push({ rule: 'frozen-baseline-invalid', message: 'Frozen baseline is not a full commit SHA', path: GOVERNANCE_CONFIG_PATH });
    return findings;
  }
  const currentConfig = await gitClient.readBlobAtCommit(manifest.baseSha, GOVERNANCE_CONFIG_PATH);
  if (currentConfig === null || sha256Hex(currentConfig.bytes) !== manifest.configSha256) {
    findings.push({
      rule: 'frozen-baseline-drift',
      message: 'Frozen governance config bytes changed against the manifest',
      path: GOVERNANCE_CONFIG_PATH,
    });
  }
  const currentRegistry = await gitClient.readBlobAtCommit(manifest.baseSha, TRUSTED_REGISTRY_PATH);
  const registryDigest = currentRegistry === null ? null : sha256Hex(currentRegistry.bytes);
  if (registryDigest !== manifest.registrySha256) {
    findings.push({
      rule: 'frozen-baseline-drift',
      message: 'Frozen trusted registry bytes changed against the manifest',
      path: TRUSTED_REGISTRY_PATH,
    });
  }
  const rebuild = await buildFrozenBaseline({
    baseSha: manifest.baseSha,
    baseRef: manifest.baseRef,
    policyDigest: manifest.policyDigest,
    origin: manifest.origin,
    gitClient,
    finalCommit: input.finalCommit,
  });
  for (const entry of rebuild.surface) {
    if (entry.changed) {
      findings.push({
        rule: 'frozen-surface-modified',
        message: `Governance surface path ${entry.path} changed between B and H`,
        path: entry.path,
        details: { atBase: entry.atBase, atHead: entry.atHead },
      });
    }
  }
  return findings;
}
