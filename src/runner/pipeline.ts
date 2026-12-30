import { randomBytes, createHash } from 'node:crypto';
import { access, lstat, mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type AuditReport, runAudit } from '../audit/index.js';
import {
  type AgentDriver,
  type AgentInvocationResult,
  CliCopilotDriver,
  MockCopilotDriver,
  VsCodeAgentDriver,
} from '../core/agent-driver.js';
import {
  type Stage0Verdict,
  Stage0VerdictSchema,
  StopSignalSchema,
} from '../core/checkpoint-schema.js';
import {
  DEFAULT_CONFIG_FILENAME,
  type DeliverConfig,
  type DriverType,
  createDefaultConfig,
  loadConfig,
} from '../core/config.js';
import { ConfigError, ExternalToolError, TrustBoundaryError } from '../core/errors.js';
import { NodeCommandRunner } from '../core/exec.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { GhCliGitHubClient, MockGitHubClient } from '../core/github-client.js';
import { LocalWorktreeRuntime, type WorktreeHandle } from '../core/runtime-adapter.js';
import { type ParsedSpec, parseSpecMarkdown } from '../core/spec-parser.js';
import {
  type EvidenceAcEntry,
  type EvidenceManifest,
  EvidenceManifestSchema,
  type EvidenceResult,
  renderEvidenceMarkdownTable,
  runEvidence,
} from '../evidence/index.js';
import { type VerifyReport, runVerify } from '../verify/index.js';
import { type BlockedProblemType, writeBlockedFile } from './blocked.js';
import { fingerprintError } from './fingerprint.js';
import type { RunOptions, RunResult, RunStage, RunState } from './index.js';
import { buildDraftBlockedPrBody, buildPrBody } from './pr-body.js';
import {
  buildStage0Prompt,
  buildStage1Prompt,
  buildStage2Prompt,
  buildStage3VerifierPrompt,
  detectContractConflict,
  formatClarificationMarkdown,
  parseStage0Verdict,
} from './prompts.js';
import {
  loadRunState,
  parseIssueNumber,
  resolveStateDir,
  saveRunState,
} from './state.js';

export { parseIssueNumber };

const READ_ONLY_DENY_TOOLS: readonly string[] = [
  'edit',
  'write',
  'create',
  'delete',
  'shell',
  'execute',
  'bash',
  'terminal',
];

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function nowIso(): string {
  return new Date().toISOString();
}

function generateRunId(slug: string): string {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(3).toString('hex');
  return `${slug}-${stamp}-${rand}`;
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return cleaned.length > 0 ? cleaned : 'delivery';
}

async function loadEffectiveConfig(
  repoRoot: string,
  configPath?: string,
): Promise<DeliverConfig> {
  if (configPath) {
    return loadConfig(repoRoot, configPath);
  }

  const defaultPath = path.resolve(repoRoot, DEFAULT_CONFIG_FILENAME);
  try {
    await access(defaultPath);
  } catch (err) {
    if (isEnoent(err)) {
      return createDefaultConfig();
    }
    throw err;
  }

  return loadConfig(repoRoot);
}

interface ResolvedInput {
  spec: ParsedSpec;
  issueNumber?: number;
  localSpecPath?: string;
}

async function resolveSpecInput(
  cwd: string,
  repoRoot: string,
  input: string,
  github: ReturnType<typeof createDefaultGitHub> | RunOptions['github'],
): Promise<ResolvedInput> {
  const issueNumber = parseIssueNumber(input);
  if (issueNumber !== null) {
    const client = github ?? createDefaultGitHub();
    const issue = await client.getIssue(repoRoot, issueNumber);
    const hasLeadingH1 = /^\s*#\s+/m.test(issue.body);
    const markdown = hasLeadingH1 ? issue.body : `# ${issue.title}\n\n${issue.body}`;
    const parsed = parseSpecMarkdown(markdown);
    const suffix =
      parsed.slug === 'spec' || parsed.slug === 'untitled'
        ? ''
        : `-${parsed.slug}`;
    const slug = sanitizeSlug(`issue-${issueNumber}${suffix}`);

    return {
      spec: {
        ...parsed,
        slug,
        title: parsed.title || issue.title,
      },
      issueNumber,
    };
  }

  const resolvedPath = path.resolve(cwd, input);
  let content: string;
  try {
    content = await readFile(resolvedPath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Unable to read spec file at ${resolvedPath}: ${message}`,
      { path: resolvedPath },
      { cause: err },
    );
  }

  const parsed = parseSpecMarkdown(content, resolvedPath);
  return {
    spec: {
      ...parsed,
      slug: sanitizeSlug(parsed.slug),
    },
    localSpecPath: resolvedPath,
  };
}

function createDefaultGitHub(): GhCliGitHubClient {
  return new GhCliGitHubClient(new NodeCommandRunner());
}

async function materializeSpecPath(
  repoRoot: string,
  stateDir: string,
  worktreePath: string,
  resolved: ResolvedInput,
): Promise<string> {
  if (resolved.issueNumber !== undefined) {
    const specDir = path.join(resolveStateDir(repoRoot, stateDir), 'specs');
    await mkdir(specDir, { recursive: true });
    const targetPath = path.join(specDir, `${resolved.spec.slug}.md`);
    await writeFile(targetPath, resolved.spec.raw, 'utf8');
    return targetPath;
  }

  const localPath = resolved.localSpecPath;
  if (!localPath) {
    throw new ConfigError('Local spec path could not be resolved');
  }

  const rel = path.relative(repoRoot, localPath);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    const inWorktree = path.join(worktreePath, rel);
    try {
      await access(inWorktree);
      return inWorktree;
    } catch {
      return localPath;
    }
  }

  return localPath;
}

function buildFailureText(verifyReport: VerifyReport, auditReport: AuditReport): string {
  const lines: string[] = [];

  for (const stage of verifyReport.stages) {
    if (!stage.passed && !stage.skipped) {
      lines.push(`Verify stage failed: ${stage.name} (exit ${stage.exitCode})`);
      if (stage.reason) {
        lines.push(`Reason: ${stage.reason}`);
      }
      if (stage.stderr && stage.stderr.trim().length > 0) {
        lines.push(stage.stderr.trim());
      } else if (stage.stdout && stage.stdout.trim().length > 0) {
        lines.push(stage.stdout.trim());
      }
    }
  }

  if (verifyReport.canary?.enabled && (!verifyReport.canary.caughtFailure || !verifyReport.canary.restored)) {
    lines.push(
      `Verify canary failed: caughtFailure=${verifyReport.canary.caughtFailure}, restored=${verifyReport.canary.restored}${verifyReport.canary.reason ? ` (${verifyReport.canary.reason})` : ''}`,
    );
  }

  for (const finding of auditReport.findings) {
    if (finding.severity === 'error' && !finding.waived) {
      const location = finding.path ? ` (${finding.path})` : '';
      lines.push(`Audit error [${finding.rule}]${location}: ${finding.message}`);
    }
  }

  if (lines.length === 0) {
    if (!verifyReport.ok) {
      lines.push('Verify failed with no stage details reported.');
    }
    if (!auditReport.ok) {
      lines.push('Audit failed with no unwaived error details reported.');
    }
  }

  return lines.join('\n');
}

function summarizeFailure(failureText: string): string {
  const firstLine = failureText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const base = firstLine ?? 'Verification or audit check failed';
  return base.length > 160 ? `${base.slice(0, 157)}...` : base;
}

function extractPorcelainPath(entry: string): string | null {
  if (entry.length < 4) {
    return null;
  }
  const raw = entry.slice(3).trim();
  const arrowIndex = raw.indexOf(' -> ');
  const candidate = arrowIndex >= 0 ? raw.slice(arrowIndex + 4) : raw;
  const unquoted =
    candidate.startsWith('"') && candidate.endsWith('"')
      ? candidate.slice(1, -1)
      : candidate;
  return unquoted.length > 0 ? unquoted : null;
}

async function hashPathRecursive(
  baseDir: string,
  relPath: string,
  hashes: Map<string, string>,
): Promise<void> {
  const fullPath = path.join(baseDir, relPath);
  let stats;
  try {
    stats = await lstat(fullPath);
  } catch (err) {
    if (isEnoent(err)) {
      hashes.set(relPath, '__missing__');
      return;
    }
    throw err;
  }

  if (stats.isDirectory()) {
    const entries = await readdir(fullPath);
    entries.sort((a, b) => a.localeCompare(b));
    if (entries.length === 0) {
      hashes.set(relPath, '__empty_dir__');
      return;
    }
    for (const entry of entries) {
      const childRel = path.posix.join(relPath.replaceAll('\\', '/'), entry);
      await hashPathRecursive(baseDir, childRel, hashes);
    }
    return;
  }

  if (stats.isSymbolicLink()) {
    const target = await readlink(fullPath);
    hashes.set(relPath, `symlink:${target}`);
    return;
  }

  if (stats.isFile()) {
    const content = await readFile(fullPath);
    hashes.set(relPath, createHash('sha256').update(content).digest('hex'));
  }
}

function isHandshakeIpcPath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.?\//, '');
  return (
    normalized === '.copilot-deliver/stages' ||
    normalized.startsWith('.copilot-deliver/stages/') ||
    normalized === '.copilot-deliver/signals' ||
    normalized.startsWith('.copilot-deliver/signals/') ||
    normalized === '.copilot-deliver/state' ||
    normalized.startsWith('.copilot-deliver/state/')
  );
}

async function snapshotWorktreeState(
  git: GitClient,
  worktreePath: string,
): Promise<{ status: string[]; ignored: string[]; hashes: Map<string, string> }> {
  const rawStatus = await git.getStatusPorcelain(worktreePath);
  const status: string[] = [];
  const hashes = new Map<string, string>();
  for (const entry of rawStatus) {
    const relPath = extractPorcelainPath(entry);
    if (!relPath || isHandshakeIpcPath(relPath)) {
      continue;
    }
    status.push(entry);
    await hashPathRecursive(worktreePath, relPath, hashes);
  }

  const rawIgnored = await git.listIgnoredFiles(worktreePath);
  const ignored = rawIgnored
    .map((entry) => entry.replaceAll('\\', '/'))
    .filter((entry) => entry.length > 0 && !isHandshakeIpcPath(entry))
    .sort((a, b) => a.localeCompare(b));
  for (const relPath of ignored) {
    if (!hashes.has(relPath)) {
      await hashPathRecursive(worktreePath, relPath, hashes);
    }
  }

  return { status, ignored, hashes };
}

function resolveDefaultDriver(
  requested: DriverType | 'cli' | undefined,
  config: DeliverConfig,
  commandRunner: NodeCommandRunner | RunOptions['commandRunner'],
): AgentDriver {
  const normalized: DriverType =
    requested === 'cli' ? 'copilot-cli' : (requested ?? config.runner.driver);
  switch (normalized) {
    case 'mock':
      return new MockCopilotDriver();
    case 'copilot-cli':
      return new CliCopilotDriver(commandRunner);
    case 'vscode-agent':
    default:
      return new VsCodeAgentDriver(commandRunner, config.runner.vscode);
  }
}

function parseStage0FromResult(result: AgentInvocationResult): Stage0Verdict {
  if (result.checkpoint) {
    if (result.checkpoint.status === 'clear') {
      return Stage0VerdictSchema.parse({
        status: 'clear',
        summary: result.checkpoint.summary,
        ...(result.checkpoint.blindspots ? { blindspots: result.checkpoint.blindspots } : {}),
        ...(result.checkpoint.risks ? { risks: result.checkpoint.risks } : {}),
      });
    }
    if (result.checkpoint.status === 'needs_clarification') {
      return Stage0VerdictSchema.parse({
        status: 'needs_clarification',
        summary: result.checkpoint.summary,
        questions: result.checkpoint.questions,
        ...(result.checkpoint.blindspots ? { blindspots: result.checkpoint.blindspots } : {}),
        ...(result.checkpoint.risks ? { risks: result.checkpoint.risks } : {}),
      });
    }
    if (result.checkpoint.status === 'done') {
      return Stage0VerdictSchema.parse({
        status: 'clear',
        summary: result.checkpoint.summary,
      });
    }
  }
  return parseStage0Verdict(result.stdout);
}

function detectConflictFromResult(
  result: AgentInvocationResult,
): ReturnType<typeof detectContractConflict> {
  if (result.checkpoint?.status === 'contract_conflict') {
    const reason = result.checkpoint.reason ?? result.checkpoint.summary;
    return {
      reason,
      rawMatch: JSON.stringify(result.checkpoint),
    };
  }
  return detectContractConflict(`${result.stdout}\n${result.stderr}`);
}

function extractVerifierSummaryFromOutput(result: AgentInvocationResult): string {
  if (result.checkpoint?.verifierSummary) {
    return result.checkpoint.verifierSummary.trim();
  }
  if (result.checkpoint?.summary) {
    return result.checkpoint.summary.trim();
  }
  const trimmed = result.stdout.trim();
  if (trimmed.length === 0) {
    return '';
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const stopParsed = StopSignalSchema.safeParse(parsed);
    if (stopParsed.success) {
      if (stopParsed.data.reason) {
        return stopParsed.data.reason.trim();
      }
      if (typeof stopParsed.data.hookPayload === 'string') {
        return stopParsed.data.hookPayload.trim();
      }
      return `Verifier completed (stop signal received for run ${stopParsed.data.runId}).`;
    }
  } catch {
    // Plain-text verifier output.
  }
  return trimmed;
}

function snapshotsMatch(
  before: { status: string[]; ignored: string[]; hashes: Map<string, string> },
  after: { status: string[]; ignored: string[]; hashes: Map<string, string> },
): boolean {
  if (JSON.stringify(before.status) !== JSON.stringify(after.status)) {
    return false;
  }
  if (JSON.stringify(before.ignored) !== JSON.stringify(after.ignored)) {
    return false;
  }
  if (before.hashes.size !== after.hashes.size) {
    return false;
  }
  for (const [relPath, hash] of before.hashes.entries()) {
    if (after.hashes.get(relPath) !== hash) {
      return false;
    }
  }
  return true;
}

const ALLOWED_VERIFIER_TOOLS: ReadonlySet<string> = new Set(['read', 'search']);
const VERIFIER_AGENT_REL_PATH = '.github/agents/deliver-verifier.agent.md';

function parseYamlFrontmatter(raw: string): Record<string, string | string[]> | null {
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return null;
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  const endIdxAtEof = endIdx === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : endIdx;
  if (endIdxAtEof === -1) {
    return null;
  }
  const body = normalized.slice(4, endIdxAtEof);
  const fields: Record<string, string | string[]> = {};
  let activeArrayKey: string | null = null;

  for (const line of body.split('\n')) {
    if (activeArrayKey !== null) {
      const listMatch = /^\s+-\s+(.+)$/.exec(line);
      if (listMatch && listMatch[1]) {
        const existing = fields[activeArrayKey];
        const item = listMatch[1].trim().replace(/^['"]|['"]$/g, '');
        if (Array.isArray(existing)) {
          existing.push(item);
        }
        continue;
      }
      if (line.trim().length > 0) {
        activeArrayKey = null;
      }
    }

    const kvMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kvMatch || !kvMatch[1]) {
      continue;
    }
    const key = kvMatch[1].trim();
    const rawValue = (kvMatch[2] ?? '').trim();
    if (rawValue.length === 0) {
      fields[key] = [];
      activeArrayKey = key;
    } else if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      const inner = rawValue.slice(1, -1).trim();
      fields[key] =
        inner.length === 0
          ? []
          : inner
              .split(',')
              .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
              .filter((item) => item.length > 0);
    } else {
      fields[key] = rawValue.replace(/^['"]|['"]$/g, '');
    }
  }

  return fields;
}

async function verifyVerifierAgentProfile(
  git: GitClient,
  worktreePath: string,
  baseRef: string,
  implementerModel: string,
): Promise<void> {
  const diskPath = path.join(worktreePath, VERIFIER_AGENT_REL_PATH);
  let worktreeRaw: string;
  try {
    worktreeRaw = await readFile(diskPath, 'utf8');
  } catch (err) {
    throw new TrustBoundaryError(
      `Missing required verifier profile at ${VERIFIER_AGENT_REL_PATH}`,
      { path: VERIFIER_AGENT_REL_PATH },
      { cause: err },
    );
  }

  const baseRaw = await git.getFileAtRef(worktreePath, baseRef, VERIFIER_AGENT_REL_PATH);
  if (baseRaw !== null && baseRaw !== worktreeRaw) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} in worktree differs from base ref "${baseRef}"`,
      { path: VERIFIER_AGENT_REL_PATH, baseRef },
    );
  }

  const authoritativeRaw = baseRaw ?? worktreeRaw;
  const fm = parseYamlFrontmatter(authoritativeRaw);
  if (!fm) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} is missing valid YAML frontmatter`,
      { path: VERIFIER_AGENT_REL_PATH },
    );
  }

  if (fm['strict-tools-list'] !== 'true') {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} must set strict-tools-list: true`,
      { path: VERIFIER_AGENT_REL_PATH, value: fm['strict-tools-list'] },
    );
  }

  if (fm['model-policy'] !== 'required') {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} must set model-policy: required`,
      { path: VERIFIER_AGENT_REL_PATH, value: fm['model-policy'] },
    );
  }

  const toolsValue = fm.tools;
  const toolsList = Array.isArray(toolsValue) ? toolsValue : [];
  if (toolsList.length === 0) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} must declare read-only tools`,
      { path: VERIFIER_AGENT_REL_PATH },
    );
  }
  const disallowedTools = toolsList.filter(
    (tool) => !ALLOWED_VERIFIER_TOOLS.has(tool.trim().toLowerCase()),
  );
  if (disallowedTools.length > 0) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} declares disallowed tool(s): ${disallowedTools.join(', ')}`,
      { path: VERIFIER_AGENT_REL_PATH, disallowedTools },
    );
  }

  const model = typeof fm.model === 'string' ? fm.model.trim() : '';
  if (model.length === 0) {
    // No model id is pinned on purpose: a retired id makes the agent unselectable in newer VS Code
    // agent runtimes. The distinct-model guarantee is enforced by the runner configuration
    // (runner.verifierModel must differ from runner.implementerModel) and by the agent body, which
    // tells the user to pick a different available model for the verification run.
    return;
  }
  if (model.toLowerCase() === implementerModel.trim().toLowerCase()) {
    throw new TrustBoundaryError(
      `Verifier profile model "${model}" must differ from implementerModel "${implementerModel}"`,
      { path: VERIFIER_AGENT_REL_PATH, model, implementerModel },
    );
  }
}

type VerifierVerdict = 'APPROVE' | 'CHANGES_REQUESTED' | 'UNKNOWN';

function extractVerdictFromText(text: string): VerifierVerdict {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 'UNKNOWN';
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const raw = rec.verdict ?? rec.status;
      if (typeof raw === 'string') {
        const upper = raw.trim().toUpperCase();
        if (upper === 'APPROVE' || upper === 'APPROVED') {
          return 'APPROVE';
        }
        if (upper === 'CHANGES_REQUESTED' || upper === 'REJECT' || upper === 'REJECTED') {
          return 'CHANGES_REQUESTED';
        }
      }
      if (typeof rec.hookPayload === 'string') {
        return extractVerdictFromText(rec.hookPayload);
      }
      if (typeof rec.hookPayload === 'object' && rec.hookPayload !== null) {
        const nested = rec.hookPayload as Record<string, unknown>;
        const nestedRaw = nested.verdict ?? nested.status ?? nested.message ?? nested.reason;
        if (typeof nestedRaw === 'string') {
          return extractVerdictFromText(nestedRaw);
        }
      }
      if (typeof rec.reason === 'string') {
        return extractVerdictFromText(rec.reason);
      }
    }
  } catch {
    // Plain-text verifier output.
  }

  const lineMatch = /\bverdict\s*[:=]\s*[*`]*\s*(CHANGES_REQUESTED|APPROVE)\b/i.exec(trimmed);
  if (lineMatch && lineMatch[1]) {
    return lineMatch[1].toUpperCase() === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'APPROVE';
  }
  return 'UNKNOWN';
}

function parseVerifierVerdict(result: AgentInvocationResult): VerifierVerdict {
  if (result.checkpoint) {
    if (
      result.checkpoint.status === 'blocked' ||
      result.checkpoint.status === 'failed' ||
      result.checkpoint.status === 'contract_conflict'
    ) {
      return 'CHANGES_REQUESTED';
    }
    const fromVerifierSummary = result.checkpoint.verifierSummary
      ? extractVerdictFromText(result.checkpoint.verifierSummary)
      : 'UNKNOWN';
    if (fromVerifierSummary !== 'UNKNOWN') {
      return fromVerifierSummary;
    }
    const fromSummary = extractVerdictFromText(result.checkpoint.summary);
    if (fromSummary !== 'UNKNOWN') {
      return fromSummary;
    }
  }
  return extractVerdictFromText(result.stdout);
}

function createEmptyVerifyReport(cwd: string): VerifyReport {
  return { ok: true, cwd, stages: [] };
}

function createMockVerifyReport(cwd: string, acCount: number): VerifyReport {
  return {
    ok: true,
    cwd,
    testsRun: Math.max(1, acCount),
    stages: [
      {
        name: 'mock-verify',
        command: 'mock-driver (simulated verification)',
        passed: true,
        exitCode: 0,
        durationMs: 0,
      },
    ],
  };
}

async function runOfflineMockEvidence(params: {
  worktreePath: string;
  specPath: string;
  spec: ParsedSpec;
  outputDir: string;
  git: GitClient;
}): Promise<EvidenceResult> {
  const commitSha = await params.git.getHeadSha(params.worktreePath);
  const entries: EvidenceAcEntry[] = params.spec.acceptanceCriteria.map((ac) => ({
    id: ac.id,
    description: ac.description,
    status: 'verified',
    tests: [`[mock-driver] ${ac.id}`],
    screenshots: [],
    axeViolations: 0,
    notes: 'Simulated offline mock-driver evidence (no real E2E browser run).',
  }));
  const summary = {
    total: entries.length,
    verified: entries.length,
    failed: 0,
    unverified: 0,
  };
  const relSpec = path.relative(params.worktreePath, params.specPath).replaceAll('\\', '/');
  const manifest: EvidenceManifest = EvidenceManifestSchema.parse({
    version: 1,
    specPath:
      relSpec.length > 0 && !relSpec.startsWith('..') && !path.isAbsolute(relSpec)
        ? relSpec
        : params.specPath,
    specSlug: params.spec.slug,
    commitSha,
    generatedAt: nowIso(),
    entries,
    summary,
  });
  const markdownTable = renderEvidenceMarkdownTable(manifest.entries);
  const outputDir = path.resolve(params.worktreePath, params.outputDir);
  await mkdir(outputDir, { recursive: true });
  const manifestPath = path.join(outputDir, 'evidence.json');
  const markdownPath = path.join(outputDir, 'pr-evidence-table.md');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(markdownPath, markdownTable, 'utf8');
  return { ok: true, manifestPath, markdownTable, manifest };
}

function createEmptyAuditReport(baseRef: string): AuditReport {
  return {
    ok: true,
    antiCheatOk: true,
    governanceOk: true,
    bootstrap: false,
    mode: 'enforce',
    baseRef,
    headRef: 'HEAD',
    mergeBase: baseRef,
    configSource: 'default',
    activeWaivers: [],
    expiredWaivers: [],
    findings: [],
    findingsByClass: {
      antiCheat: [],
      governance: [],
    },
  };
}

/**
 * Headless runs must declare the two models they use.
 *
 * copilot-deliver ships no model id: the available catalog differs per user, provider and
 * subscription, so the implementer and the verifier models are taken from the project
 * configuration. Both must be set, and they must differ, otherwise the independent verification
 * of Stage 3 would be theatre.
 */
export function assertRunnerModelsConfigured(config: DeliverConfig): void {
  const implementer = config.runner.implementerModel.trim();
  const verifier = config.runner.verifierModel.trim();
  const missing: string[] = [];
  if (implementer.length === 0) {
    missing.push('runner.implementerModel');
  }
  if (verifier.length === 0) {
    missing.push('runner.verifierModel');
  }
  if (missing.length > 0) {
    throw new ConfigError(
      `Headless delivery requires explicit models: set ${missing.join(' and ')} in ${DEFAULT_CONFIG_FILENAME} to two models that exist in your local model catalog and differ from each other. Mode 1 (VS Code Agent UI) needs no model configuration.`,
      { missing, implementerModel: implementer, verifierModel: verifier },
    );
  }
  if (implementer.toLowerCase() === verifier.toLowerCase()) {
    throw new TrustBoundaryError(
      'runner.verifierModel must differ from runner.implementerModel for Stage 3 independent verification',
      { implementerModel: implementer, verifierModel: verifier },
    );
  }
}

export async function runDelivery(options: RunOptions): Promise<RunResult> {
  const cwd = options.cwd ?? process.cwd();
  const commandRunner = options.commandRunner ?? new NodeCommandRunner();
  const git = options.git ?? new ExecGitClient(commandRunner);
  const runtime = options.runtime ?? new LocalWorktreeRuntime(git);
  const runAuditFn = options.runAuditFn ?? runAudit;

  if (!(await git.isGitRepo(cwd))) {
    throw new ConfigError(`Directory is not a git repository: ${cwd}`, { cwd });
  }
  const repoRoot = await git.getRepoRoot(cwd);
  const config = await loadEffectiveConfig(repoRoot, options.configPath);
  // Fail fast before anything is created: a headless run without two distinct models cannot
  // deliver an independently verified result.
  assertRunnerModelsConfigured(config);
  const offlineMockMode =
    !options.copilotDriver &&
    (options.driver === 'mock' || (!options.driver && config.runner.driver === 'mock'));
  const github =
    options.github ??
    (offlineMockMode ? new MockGitHubClient() : new GhCliGitHubClient(commandRunner));
  const copilotDriver =
    options.copilotDriver ?? resolveDefaultDriver(options.driver, config, commandRunner);
  const resolved = await resolveSpecInput(cwd, repoRoot, options.input, github);
  const stateDir = config.runner.stateDir;

  let state: RunState;
  if (options.resumeRunId) {
    const existing = await loadRunState(repoRoot, stateDir, options.resumeRunId);
    if (!existing) {
      throw new ConfigError(`Run state not found for runId: ${options.resumeRunId}`, {
        runId: options.resumeRunId,
      });
    }
    state = {
      ...existing,
      status: 'running',
      ...(options.answer
        ? {
            resolvedAnswers: [
              ...(existing.resolvedAnswers ?? []),
              {
                answer: options.answer,
                answeredAt: nowIso(),
                ...(existing.questions && existing.questions.length > 0
                  ? { questions: existing.questions }
                  : {}),
              },
            ],
          }
        : {}),
      updatedAt: nowIso(),
    };
  } else {
    const timestamp = nowIso();
    state = {
      runId: generateRunId(resolved.spec.slug),
      slug: resolved.spec.slug,
      input: options.input,
      status: 'running',
      stage: 'stage-0-disambiguate',
      repairRound: 0,
      maxRepairRounds: config.runner.maxRepairRounds,
      attemptedRepairs: [],
      ...(resolved.issueNumber !== undefined ? { issueNumber: resolved.issueNumber } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  const persistState = async (): Promise<void> => {
    state.updatedAt = nowIso();
    await saveRunState(repoRoot, stateDir, state);
  };

  // Dry run skips worktree creation, commits, pushes, comments, and PRs.
  if (options.dryRun) {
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

  const currentBranch = await git.getCurrentBranch(repoRoot);
  const baseRef = currentBranch === 'HEAD' ? await git.getHeadSha(repoRoot) : currentBranch;

  const worktree: WorktreeHandle = await runtime.prepareWorkspace({
    repoRoot,
    slug: state.slug,
    worktreeDir: config.runner.worktreeDir,
    branchPrefix: config.runner.branchPrefix,
    baseRef,
  });

  const specPath = await materializeSpecPath(repoRoot, stateDir, worktree.path, resolved);
  state.branch = worktree.branch;
  state.worktreePath = worktree.path;
  state.specPath = specPath;
  state.stage = options.resumeRunId ? 'stage-0-disambiguate' : state.stage;
  await persistState();

  const escalateBlocker = async (params: {
    stage: RunStage;
    problemType: BlockedProblemType;
    blockerReason: string;
    errorOutput: string;
    fingerprint: string;
  }): Promise<RunResult> => {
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

  // Stage 0: disambiguation (escalate only on blocker)
  state.stage = 'stage-0-disambiguate';
  await persistState();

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
    return escalateBlocker({
      stage: 'stage-0-disambiguate',
      problemType: 'contract-conflict',
      blockerReason: stage0Conflict.reason,
      errorOutput: stage0Conflict.rawMatch,
      fingerprint: fingerprintError(stage0Conflict.reason),
    });
  }

  if (stage0Result.exitCode !== 0) {
    throw new ExternalToolError(
      `Stage 0 Copilot invocation failed: ${stage0Result.stderr.trim() || stage0Result.stdout.trim() || `exit ${stage0Result.exitCode}`}`,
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
    return {
      ok: true,
      status: 'awaiting_clarification',
      state,
    };
  }

  state.questions = undefined;
  await persistState();

  // Stage 1: contract check & failing annotated acceptance tests
  state.stage = 'stage-1-contract-tests';
  await persistState();

  const apiGenCommand = config.commands.apiGen ?? config.contract.apiGenCommand;
  if (!offlineMockMode && apiGenCommand) {
    const apiGenResult = await commandRunner.runShell(apiGenCommand, { cwd: worktree.path });
    if (apiGenResult.exitCode !== 0) {
      const errorOutput =
        apiGenResult.stderr.trim() ||
        apiGenResult.stdout.trim() ||
        `apiGen command exited with code ${apiGenResult.exitCode}`;
      return escalateBlocker({
        stage: 'stage-1-contract-tests',
        problemType: 'contract-conflict',
        blockerReason: `Contract generation command failed: ${apiGenCommand}`,
        errorOutput,
        fingerprint: fingerprintError(errorOutput),
      });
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
    return escalateBlocker({
      stage: 'stage-1-contract-tests',
      problemType: 'contract-conflict',
      blockerReason: stage1Conflict.reason,
      errorOutput: stage1Conflict.rawMatch,
      fingerprint: fingerprintError(stage1Conflict.reason),
    });
  }
  if (stage1Result.exitCode !== 0) {
    throw new ExternalToolError(
      `Stage 1 Copilot invocation failed: ${stage1Result.stderr.trim() || stage1Result.stdout.trim() || `exit ${stage1Result.exitCode}`}`,
      { command: stage1Result.command, exitCode: stage1Result.exitCode, stderr: stage1Result.stderr },
    );
  }

  // Stage 2: guarded implementation & bounded repair loop
  state.stage = 'stage-2-implement';
  await persistState();

  const maxConsecutive = config.runner.maxRepairRounds;
  const maxTotalRounds = maxConsecutive * 2;
  let lastVerifyReport: VerifyReport = createEmptyVerifyReport(worktree.path);
  let lastAuditReport: AuditReport = createEmptyAuditReport(worktree.baseRef);
  let lastFailureText: string | undefined;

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
      return escalateBlocker({
        stage: 'stage-2-implement',
        problemType: 'contract-conflict',
        blockerReason: stage2Conflict.reason,
        errorOutput: stage2Conflict.rawMatch,
        fingerprint: fingerprintError(stage2Conflict.reason),
      });
    }
    if (stage2Result.exitCode !== 0) {
      throw new ExternalToolError(
        `Stage 2 Copilot invocation failed: ${stage2Result.stderr.trim() || stage2Result.stdout.trim() || `exit ${stage2Result.exitCode}`}`,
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
      break;
    }

    lastFailureText = buildFailureText(lastVerifyReport, lastAuditReport);
    const fingerprint = fingerprintError(lastFailureText);
    const sameErrorCount =
      fingerprint === state.lastErrorFingerprint ? (state.sameErrorCount ?? 0) + 1 : 1;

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

    if (sameErrorCount >= maxConsecutive || state.repairRound >= maxTotalRounds) {
      const reason =
        sameErrorCount >= maxConsecutive
          ? `Circuit breaker tripped after ${sameErrorCount} consecutive identical errors (${fingerprint}).`
          : `Circuit breaker tripped after reaching maximum total repair rounds (${state.repairRound}/${maxTotalRounds}).`;
      return escalateBlocker({
        stage: 'stage-2-implement',
        problemType: 'max-repair-rounds',
        blockerReason: reason,
        errorOutput: lastFailureText,
        fingerprint,
      });
    }
  }

  // Stage 3: deterministic evidence + single fresh cross-model read-only Verifier
  state.stage = 'stage-3-verify';
  await persistState();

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
    return escalateBlocker({
      stage: 'stage-3-verify',
      problemType: 'verification-error',
      blockerReason: 'Deterministic AC evidence check did not pass.',
      errorOutput,
      fingerprint: fingerprintError(errorOutput),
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
    throw new TrustBoundaryError(
      'Read-only Stage 3 verifier modified files in the worktree',
      {
        beforeStatus: beforeSnapshot.status,
        afterStatus: afterSnapshot.status,
      },
    );
  }

  if (verifierResult.exitCode !== 0) {
    const errorOutput =
      verifierResult.stderr.trim() ||
      verifierResult.stdout.trim() ||
      `Verifier exited with code ${verifierResult.exitCode}`;
    return escalateBlocker({
      stage: 'stage-3-verify',
      problemType: 'verification-error',
      blockerReason: 'Stage 3 independent Verifier invocation failed.',
      errorOutput,
      fingerprint: fingerprintError(errorOutput),
    });
  }

  const verifierSummary = extractVerifierSummaryFromOutput(verifierResult);
  const verifierVerdict = parseVerifierVerdict(verifierResult);
  if (verifierVerdict === 'CHANGES_REQUESTED') {
    const errorOutput =
      verifierSummary || 'Independent Stage 3 Verifier requested changes before merge.';
    return escalateBlocker({
      stage: 'stage-3-verify',
      problemType: 'verification-error',
      blockerReason: 'Independent Stage 3 Verifier returned CHANGES_REQUESTED.',
      errorOutput,
      fingerprint: fingerprintError(errorOutput),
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

  return {
    ok: true,
    status: 'succeeded',
    state,
    prUrl: pr.url,
    verifierSummary,
  };
}
