import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuditReport } from '../audit/index.js';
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
import { ConfigError } from '../core/errors.js';
import { type CommandRunner, NodeCommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { GitHubClient } from '../core/github-client.js';
import { GhCliGitHubClient } from '../core/github-client.js';
import { type ParsedSpec, parseSpecMarkdown } from '../core/spec-parser.js';
import {
  type EvidenceAcEntry,
  type EvidenceManifest,
  EvidenceManifestSchema,
  type EvidenceResult,
  renderEvidenceMarkdownTable,
} from '../evidence/index.js';
import type { VerifyReport } from '../verify/index.js';
import { detectContractConflict, parseStage0Verdict } from './prompts.js';
import { parseIssueNumber, resolveStateDir } from './state.js';

export const READ_ONLY_DENY_TOOLS: readonly string[] = [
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

export function nowIso(): string {
  return new Date().toISOString();
}

export function generateRunId(slug: string): string {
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

export async function loadEffectiveConfig(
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

export interface ResolvedInput {
  spec: ParsedSpec;
  issueNumber?: number;
  localSpecPath?: string;
}

function createDefaultGitHub(): GhCliGitHubClient {
  return new GhCliGitHubClient(new NodeCommandRunner());
}

export async function resolveSpecInput(
  cwd: string,
  repoRoot: string,
  input: string,
  github: GitHubClient | undefined,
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

export async function materializeSpecPath(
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

export function buildFailureText(verifyReport: VerifyReport, auditReport: AuditReport): string {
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

export function summarizeFailure(failureText: string): string {
  const firstLine = failureText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const base = firstLine ?? 'Verification or audit check failed';
  return base.length > 160 ? `${base.slice(0, 157)}...` : base;
}

export function resolveDefaultDriver(
  requested: DriverType | 'cli' | undefined,
  config: DeliverConfig,
  commandRunner: NodeCommandRunner | CommandRunner,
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

export function parseStage0FromResult(result: AgentInvocationResult): Stage0Verdict {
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

export function detectConflictFromResult(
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

export function extractVerifierSummaryFromOutput(result: AgentInvocationResult): string {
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

export function createEmptyVerifyReport(cwd: string): VerifyReport {
  return { ok: true, cwd, stages: [] };
}

export function createMockVerifyReport(cwd: string, acCount: number): VerifyReport {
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

export async function runOfflineMockEvidence(params: {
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

export function createEmptyAuditReport(baseRef: string): AuditReport {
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
