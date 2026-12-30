import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_PROTECTED_PATHS,
  type DeliverConfig,
  type DeliverMode,
  type Waiver,
  createDefaultConfig,
  parseConfigJson,
} from '../core/config.js';
import { ConfigError } from '../core/errors.js';
import { type DiffEntry, ExecGitClient, type GitClient } from '../core/git.js';
import { parseSpecMarkdown } from '../core/spec-parser.js';
import { auditTestAndSuppressionEntry, isJsTsFile, isTestFile } from './ast-test-audit.js';
import {
  diffDeliverConfig,
  diffEslintConfig,
  diffPackageJson,
  diffTestRunnerConfig,
  diffTsconfig,
  isEslintConfigFile,
  isPackageJsonFile,
  isTestRunnerConfigFile,
  isTsconfigFile,
} from './config-diff.js';
import { discoverMonorepoScope, isPathInMonorepoScope } from './monorepo.js';
import { checkProtectedPaths, matchesPathPattern, normalizeRepoPath } from './protected-paths.js';
import { applyWaivers, computeAuditOk } from './waivers.js';

export type AuditSeverity = 'error' | 'warn' | 'info';
export type AuditFindingClass = 'anti-cheat' | 'governance';

const GOVERNANCE_ONLY_RULES: ReadonlySet<string> = new Set([
  'config-not-at-base-ref',
  'protected-path-modified',
]);

export interface AuditFindingsByClass {
  antiCheat: AuditFinding[];
  governance: AuditFinding[];
}

export interface AuditGateOptions {
  allowGovernanceOnly?: boolean;
}

export interface AuditOptions {
  cwd?: string;
  base?: string;
  head?: string;
  includeWorkingTree?: boolean;
  mode?: DeliverMode;
  bootstrap?: boolean;
  configPath?: string;
  git?: GitClient;
  now?: Date;
}

export interface AuditFinding {
  rule: string;
  severity: AuditSeverity;
  findingClass?: AuditFindingClass;
  message: string;
  path?: string;
  oldPath?: string;
  waived?: boolean;
  waiverId?: string;
  details?: Record<string, unknown>;
}

export interface AuditReport {
  ok: boolean;
  antiCheatOk: boolean;
  governanceOk: boolean;
  bootstrap: boolean;
  mode: DeliverMode;
  baseRef: string;
  headRef: string;
  mergeBase: string;
  configSource: 'base-ref' | 'working-tree' | 'default';
  activeWaivers: Waiver[];
  expiredWaivers: Waiver[];
  findings: AuditFinding[];
  findingsByClass: AuditFindingsByClass;
  touchedPackages?: string[];
}

export function classifyAuditFinding(finding: Pick<AuditFinding, 'rule'>): AuditFindingClass {
  return GOVERNANCE_ONLY_RULES.has(finding.rule) ? 'governance' : 'anti-cheat';
}

export function classifyAuditFindings(findings: readonly AuditFinding[]): AuditFindingsByClass {
  const antiCheat: AuditFinding[] = [];
  const governance: AuditFinding[] = [];
  for (const finding of findings) {
    if (classifyAuditFinding(finding) === 'governance') {
      governance.push(finding);
    } else {
      antiCheat.push(finding);
    }
  }
  return { antiCheat, governance };
}

export function evaluateAuditGate(
  report: Pick<AuditReport, 'ok' | 'findings' | 'antiCheatOk'>,
  options?: AuditGateOptions,
): boolean {
  if (report.ok === true) {
    return true;
  }
  if (!options?.allowGovernanceOnly) {
    return false;
  }
  if (report.antiCheatOk !== true) {
    return false;
  }
  const unwaivedErrors = report.findings.filter(
    (finding) => finding.severity === 'error' && !finding.waived,
  );
  if (unwaivedErrors.length === 0) {
    return false;
  }
  return unwaivedErrors.every((finding) => classifyAuditFinding(finding) === 'governance');
}

async function resolveBaseRef(
  git: GitClient,
  cwd: string,
  requestedBase: string | undefined,
): Promise<string> {
  if (requestedBase !== undefined) {
    const resolved = await git.resolveRef(cwd, requestedBase);
    if (!resolved) {
      throw new ConfigError(`Configured base ref "${requestedBase}" could not be resolved.`, {
        base: requestedBase,
      });
    }
    return requestedBase;
  }

  if ((await git.resolveRef(cwd, 'origin/main')) !== null) {
    return 'origin/main';
  }
  if ((await git.resolveRef(cwd, 'main')) !== null) {
    return 'main';
  }

  throw new ConfigError('Unable to resolve base git ref (tried "origin/main" and "main").');
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === code;
}

interface LoadedConfigResult {
  config: DeliverConfig;
  configSource: 'base-ref' | 'working-tree' | 'default';
  findings: AuditFinding[];
}

async function loadAuthoritativeConfig(
  git: GitClient,
  cwd: string,
  mergeBase: string,
  configPath: string,
): Promise<LoadedConfigResult> {
  const baseRaw = await git.getFileAtRef(cwd, mergeBase, configPath);
  if (baseRaw !== null) {
    return {
      config: parseConfigJson(baseRaw, `${mergeBase}:${configPath}`),
      configSource: 'base-ref',
      findings: [],
    };
  }

  const diskPath = path.resolve(cwd, configPath);
  try {
    const diskRaw = await readFile(diskPath, 'utf8');
    return {
      config: parseConfigJson(diskRaw, diskPath),
      configSource: 'working-tree',
      findings: [
        {
          rule: 'config-not-at-base-ref',
          severity: 'warn',
          message: `Configuration "${configPath}" was not found at base ref; loaded from working tree.`,
          path: configPath,
        },
      ],
    };
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return {
        config: createDefaultConfig(),
        configSource: 'default',
        findings: [],
      };
    }
    throw err;
  }
}

function checkGeneratedArtifactDrift(
  diffEntries: readonly DiffEntry[],
  config: DeliverConfig,
): AuditFinding[] {
  if (config.contract.type !== 'generated-from-schema' || !config.contract.generatedDir) {
    return [];
  }

  const generatedDir = normalizeRepoPath(config.contract.generatedDir);
  if (generatedDir.length === 0) {
    return [];
  }
  const generatedPrefix = `${generatedDir}/`;
  const schemaPath = config.contract.schemaPath
    ? normalizeRepoPath(config.contract.schemaPath)
    : undefined;

  const schemaTouched =
    schemaPath !== undefined &&
    schemaPath.length > 0 &&
    diffEntries.some(
      (entry) =>
        matchesPathPattern(entry.path, schemaPath) ||
        (entry.oldPath !== undefined && matchesPathPattern(entry.oldPath, schemaPath)),
    );

  if (schemaTouched) {
    return [];
  }

  const findings: AuditFinding[] = [];
  for (const entry of diffEntries) {
    const pathMatches = matchesPathPattern(entry.path, generatedPrefix);
    const oldPathMatches =
      entry.oldPath !== undefined && matchesPathPattern(entry.oldPath, generatedPrefix);
    if (!pathMatches && !oldPathMatches) {
      continue;
    }
    const finding: AuditFinding = {
      rule: 'generated-artifact-tampered',
      severity: 'error',
      message: schemaPath
        ? `Generated artifact "${entry.path}" changed without modifying schema "${schemaPath}".`
        : `Generated artifact "${entry.path}" changed directly.`,
      path: entry.path,
      details: {
        generatedDir,
        schemaPath: schemaPath ?? null,
        status: entry.status,
      },
    };
    if (entry.oldPath !== undefined) {
      finding.oldPath = entry.oldPath;
    }
    findings.push(finding);
  }

  return findings;
}

async function checkBlockedFile(
  git: GitClient,
  cwd: string,
  headRef: string,
  includeWorkingTree: boolean,
): Promise<AuditFinding[]> {
  let content: string | null = null;
  if (includeWorkingTree) {
    try {
      content = await readFile(path.resolve(cwd, 'BLOCKED.md'), 'utf8');
    } catch {
      content = null;
    }
  } else {
    content = await git.getFileAtRef(cwd, headRef, 'BLOCKED.md');
  }
  if (content === null || content.trim().length === 0) {
    return [];
  }
  return [
    {
      rule: 'blocked-file-present',
      severity: 'error',
      message: 'Non-empty BLOCKED.md file detected; resolve blocker before merging.',
      path: 'BLOCKED.md',
    },
  ];
}

function isSpecMarkdownPath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath).toLowerCase();
  if (!normalized.endsWith('.md')) {
    return false;
  }
  return normalized.startsWith('docs/specs/') || normalized.startsWith('specs/');
}

/**
 * Flags an acceptance criterion whose evidence mode was downgraded from `ui` to `logic`.
 * Only AC ids present in BOTH versions are compared; a newly added logic AC is allowed.
 */
export function diffSpecEvidenceModes(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (beforeContent === null || afterContent === null) {
    return [];
  }

  const beforeSpec = parseSpecMarkdown(beforeContent, filePath);
  const afterSpec = parseSpecMarkdown(afterContent, filePath);
  // Only criteria that are actually declared in the base spec (a table row or a list item with a
  // description) can be downgraded. An AC id that merely appears in prose in the base spec is not an
  // existing criterion, so declaring it as a logic AC later is a new criterion, not a downgrade.
  const beforeModes = new Map(
    beforeSpec.acceptanceCriteria
      .filter((criterion) => criterion.description.trim().length > 0)
      .map((criterion) => [criterion.id, criterion.evidenceMode]),
  );

  const findings: AuditFinding[] = [];
  for (const criterion of afterSpec.acceptanceCriteria) {
    const beforeMode = beforeModes.get(criterion.id);
    if (beforeMode === undefined) {
      continue;
    }
    if (beforeMode === 'ui' && criterion.evidenceMode === 'logic') {
      findings.push({
        rule: 'ac-evidence-mode-downgraded',
        severity: 'error',
        message: `Acceptance criterion "${criterion.id}" in "${filePath}" was downgraded from evidence mode "ui" to "logic".`,
        path: filePath,
        details: { acId: criterion.id, before: beforeMode, after: criterion.evidenceMode },
      });
    }
  }

  return findings;
}

async function resolveEntryContents(
  git: GitClient,
  cwd: string,
  entry: DiffEntry,
  mergeBase: string,
  headRef: string,
  includeWorkingTree: boolean,
): Promise<{ beforeContent: string | null; afterContent: string | null }> {
  const sourcePath = entry.oldPath ?? entry.path;
  const beforeContent =
    entry.status === 'A' ? null : await git.getFileAtRef(cwd, mergeBase, sourcePath);

  let afterContent: string | null;
  if (entry.status === 'D') {
    afterContent = null;
  } else if (includeWorkingTree) {
    try {
      afterContent = await readFile(path.resolve(cwd, entry.path), 'utf8');
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        afterContent = null;
      } else {
        throw err;
      }
    }
  } else {
    afterContent = await git.getFileAtRef(cwd, headRef, entry.path);
  }

  return { beforeContent, afterContent };
}

function entryNeedsFileAudit(entry: DiffEntry): boolean {
  const sourcePath = entry.oldPath ?? entry.path;
  return (
    isJsTsFile(entry.path) ||
    isJsTsFile(sourcePath) ||
    isTestFile(entry.path) ||
    isTestFile(sourcePath) ||
    isTsconfigFile(entry.path) ||
    isTsconfigFile(sourcePath) ||
    isEslintConfigFile(entry.path) ||
    isEslintConfigFile(sourcePath) ||
    isTestRunnerConfigFile(entry.path) ||
    isTestRunnerConfigFile(sourcePath) ||
    isPackageJsonFile(entry.path) ||
    isPackageJsonFile(sourcePath)
  );
}

export async function runAudit(options?: AuditOptions): Promise<AuditReport> {
  const cwd = options?.cwd ?? process.cwd();
  const git = options?.git ?? new ExecGitClient();
  const headRef = options?.head ?? 'HEAD';
  const configPath = options?.configPath ?? DEFAULT_CONFIG_FILENAME;
  const now = options?.now ?? new Date();

  const baseRef = await resolveBaseRef(git, cwd, options?.base);
  const mergeBase = await git.getMergeBase(cwd, baseRef, headRef);
  const includeWorkingTree = options?.includeWorkingTree ?? headRef === 'HEAD';

  let diffEntries: DiffEntry[];
  if (includeWorkingTree) {
    const wtDiff = await git.getDiffWorkingTreeNameStatus(cwd, mergeBase);
    const untracked = await git.listUntrackedFiles(cwd);
    const knownPaths = new Set(wtDiff.map((entry) => normalizeRepoPath(entry.path)));
    diffEntries = [...wtDiff];
    for (const filePath of untracked) {
      const normalized = normalizeRepoPath(filePath);
      if (normalized.length > 0 && !knownPaths.has(normalized)) {
        knownPaths.add(normalized);
        diffEntries.push({ status: 'A', path: filePath });
      }
    }
  } else {
    diffEntries = await git.getDiffNameStatus(cwd, mergeBase, headRef);
  }

  const loaded = await loadAuthoritativeConfig(git, cwd, mergeBase, configPath);
  const { config, configSource } = loaded;

  // Anti-self-waiver: when config does not exist at base ref, do not honor working-tree
  // mode=observe or waivers, and always union DEFAULT_PROTECTED_PATHS.
  const mode: DeliverMode =
    configSource === 'working-tree'
      ? (options?.mode ?? 'enforce')
      : (options?.mode ?? config.mode);
  const effectiveWaivers: Waiver[] = configSource === 'working-tree' ? [] : config.waivers;
  const effectiveProtectedPaths: string[] =
    configSource === 'working-tree'
      ? [...new Set([...DEFAULT_PROTECTED_PATHS, ...config.protectedPaths])]
      : config.protectedPaths;

  const monorepoScope = await discoverMonorepoScope({
    cwd,
    git,
    headRef,
    mergeBase,
    config,
    diffEntries,
  });

  const bootstrapActive = options?.bootstrap === true && configSource !== 'base-ref';

  const rawFindings: AuditFinding[] = loaded.findings.map((finding) => {
    if (finding.rule === 'config-not-at-base-ref') {
      const downgraded = mode === 'observe' || bootstrapActive;
      return {
        ...finding,
        severity: downgraded ? 'warn' : 'error',
        ...(bootstrapActive
          ? { details: { ...finding.details, bootstrapDowngraded: true } }
          : {}),
      };
    }
    return finding;
  });

  // Check 1: Protected paths (always checked across root and all diff entries).
  rawFindings.push(
    ...checkProtectedPaths(diffEntries, effectiveProtectedPaths, {
      bootstrapNewGovernance: bootstrapActive,
    }),
  );

  // Checks 2 & 3: AST test delta, suppression comments, and direction-aware config diffs.
  for (const entry of diffEntries) {
    const inScope =
      isPathInMonorepoScope(entry.path, monorepoScope) ||
      (entry.oldPath !== undefined && isPathInMonorepoScope(entry.oldPath, monorepoScope));
    if (!inScope || !entryNeedsFileAudit(entry)) {
      continue;
    }

    const sourcePath = entry.oldPath ?? entry.path;
    const beforeContent =
      entry.status === 'A' ? null : await git.getFileAtRef(cwd, mergeBase, sourcePath);
    let afterContent: string | null;
    if (entry.status === 'D') {
      afterContent = null;
    } else if (includeWorkingTree) {
      try {
        afterContent = await readFile(path.resolve(cwd, entry.path), 'utf8');
      } catch (err) {
        if (isErrnoCode(err, 'ENOENT')) {
          afterContent = null;
        } else {
          throw err;
        }
      }
    } else {
      afterContent = await git.getFileAtRef(cwd, headRef, entry.path);
    }

    rawFindings.push(...auditTestAndSuppressionEntry({ entry, beforeContent, afterContent }));

    if (isTsconfigFile(entry.path) || (entry.oldPath !== undefined && isTsconfigFile(entry.oldPath))) {
      rawFindings.push(...diffTsconfig(beforeContent, afterContent, entry.path));
    }
    if (
      isEslintConfigFile(entry.path) ||
      (entry.oldPath !== undefined && isEslintConfigFile(entry.oldPath))
    ) {
      rawFindings.push(...diffEslintConfig(beforeContent, afterContent, entry.path));
    }
    if (
      isTestRunnerConfigFile(entry.path) ||
      (entry.oldPath !== undefined && isTestRunnerConfigFile(entry.oldPath))
    ) {
      rawFindings.push(...diffTestRunnerConfig(beforeContent, afterContent, entry.path));
    }
    if (
      isPackageJsonFile(entry.path) ||
      (entry.oldPath !== undefined && isPackageJsonFile(entry.oldPath))
    ) {
      rawFindings.push(...diffPackageJson(beforeContent, afterContent, entry.path));
    }
  }

  // Check 3b: Deliver config anti-cheat diff (logic evidence contract).
  const normalizedConfigPath = normalizeRepoPath(configPath);
  const configEntry = diffEntries.find(
    (entry) =>
      normalizeRepoPath(entry.path) === normalizedConfigPath ||
      (entry.oldPath !== undefined && normalizeRepoPath(entry.oldPath) === normalizedConfigPath),
  );
  if (configEntry) {
    const { beforeContent, afterContent } = await resolveEntryContents(
      git,
      cwd,
      configEntry,
      mergeBase,
      headRef,
      includeWorkingTree,
    );
    rawFindings.push(...diffDeliverConfig(beforeContent, afterContent, configEntry.path));
  }

  // Check 3c: Acceptance-criterion evidence mode downgrades in spec markdown.
  for (const entry of diffEntries) {
    if (entry.status === 'A' || entry.status === 'D') {
      continue;
    }
    if (
      !isSpecMarkdownPath(entry.path) &&
      !(entry.oldPath !== undefined && isSpecMarkdownPath(entry.oldPath))
    ) {
      continue;
    }
    const { beforeContent, afterContent } = await resolveEntryContents(
      git,
      cwd,
      entry,
      mergeBase,
      headRef,
      includeWorkingTree,
    );
    rawFindings.push(...diffSpecEvidenceModes(beforeContent, afterContent, entry.path));
  }

  // Check 4: Generated artifact drift.
  rawFindings.push(...checkGeneratedArtifactDrift(diffEntries, config));

  // Check 5: BLOCKED.md gate.
  rawFindings.push(...(await checkBlockedFile(git, cwd, headRef, includeWorkingTree)));

  // Check 6: Protected waivers and enforce/observe mode resolution.
  const waivedResult = applyWaivers(rawFindings, effectiveWaivers, now);
  const annotatedFindings: AuditFinding[] = waivedResult.findings.map((finding) => ({
    ...finding,
    findingClass: classifyAuditFinding(finding),
  }));
  const findingsByClass = classifyAuditFindings(annotatedFindings);
  const ok = computeAuditOk(annotatedFindings, mode);

  const hasUnwaivedAntiCheatError = annotatedFindings.some(
    (finding) =>
      finding.severity === 'error' &&
      !finding.waived &&
      classifyAuditFinding(finding) === 'anti-cheat',
  );
  const hasUnwaivedGovernanceError = annotatedFindings.some(
    (finding) =>
      finding.severity === 'error' &&
      !finding.waived &&
      classifyAuditFinding(finding) === 'governance',
  );
  const hasAnyUnwaivedError = hasUnwaivedAntiCheatError || hasUnwaivedGovernanceError;
  const antiCheatOk = !hasUnwaivedAntiCheatError && (ok || hasAnyUnwaivedError);
  const governanceOk = !hasUnwaivedGovernanceError && (ok || hasAnyUnwaivedError);

  const report: AuditReport = {
    ok,
    antiCheatOk,
    governanceOk,
    bootstrap: bootstrapActive,
    mode,
    baseRef,
    headRef,
    mergeBase,
    configSource,
    activeWaivers: waivedResult.activeWaivers,
    expiredWaivers: waivedResult.expiredWaivers,
    findings: annotatedFindings,
    findingsByClass,
  };

  if (monorepoScope.isMonorepo) {
    report.touchedPackages = monorepoScope.touchedPackages;
  }

  return report;
}
