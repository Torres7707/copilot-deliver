import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG_FILENAME, parseConfigJson, type DeliverConfig } from '../core/config.js';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import {
  serializeUiExecutionContext,
  UI_EXECUTION_ENV,
  type UiExecutionContext,
} from '../evidence/playwright-reporter-execution.js';
import { AUTO_PLAYWRIGHT_REPORT_CANDIDATES } from '../evidence/schema.js';
import {
  archiveStrictEvidenceRound,
  verifyStrictEvidenceRound,
  type StrictEvidenceBuildResult,
} from './evidence.js';
import type { StrictEvidenceCheckResult } from './evidence-manifest.js';
import {
  assertFreshReportPath,
  isolateEvidenceArtifacts,
  type EvidenceIsolationResult,
} from './evidence-archive.js';
import type { StrictEvidenceManifest } from './evidence-manifest.js';
import {
  runUiGates,
  type UiGatesDependencies,
  type UiGatesOptions,
  type UiGatesResult,
} from './gates.js';
import type { UiReasonCode } from './protocol.js';
import { stageUiReportAttachments, type UiFinalizeFinding } from './finalize-results.js';

/** The frozen configuration and the git facts of the delivery commit H. */
export interface UiFrozenFacts {
  config: DeliverConfig;
  configSha256: string;
  specSha256: string;
  treeSha: string;
}

export interface UiRoundDependencies {
  commandRunner?: CommandRunner;
  git?: GitClient;
  runGates?: (options: UiGatesOptions, deps: UiGatesDependencies) => Promise<UiGatesResult>;
  gatesDependencies?: UiGatesDependencies;
  isolateArtifacts?: typeof isolateEvidenceArtifacts;
  archiveEvidence?: (
    input: Parameters<typeof archiveStrictEvidenceRound>[0],
  ) => Promise<StrictEvidenceBuildResult>;
  verifyEvidence?: (
    input: Parameters<typeof verifyStrictEvidenceRound>[0],
  ) => Promise<StrictEvidenceCheckResult>;
}

export interface UiProductionRoundInput {
  cwd: string;
  worktreeKey: string;
  runId: string;
  scope: string;
  round: number;
  /** The delivery commit H. */
  finalCommit: string;
  /** The frozen baseline B that owns the trusted configuration. */
  baseSha: string;
  specPath: string;
  specSha256?: string;
  treeSha?: string;
  outputDir?: string;
}

export interface UiProductionRoundResult {
  ok: boolean;
  reasonCode: UiReasonCode;
  evidenceDetail: string;
  findings: UiFinalizeFinding[];
  frozen: UiFrozenFacts;
  env: NodeJS.ProcessEnv;
  isolation?: EvidenceIsolationResult;
  manifest?: StrictEvidenceManifest;
  gates?: UiGatesResult;
  execution?: {
    command: string;
    exitCode: number;
    reportPath: string;
    stdout?: string;
    stderr?: string;
  };
}

const FORBIDDEN_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /--pass-?with-?no-?tests\b/i, label: '--passWithNoTests' },
  { pattern: /\|\|\s*true\b/, label: '|| true' },
  { pattern: /--no-verify\b/i, label: '--no-verify' },
];

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Reads the frozen configuration at B and the git facts of H. */
export async function readUiFrozenFacts(options: {
  cwd: string;
  baseSha: string;
  finalCommit: string;
  specPath: string;
  git?: GitClient;
  commandRunner?: CommandRunner;
}): Promise<UiFrozenFacts> {
  const git = options.git ?? new ExecGitClient();
  const runner = options.commandRunner ?? new NodeCommandRunner();
  const cwd = path.resolve(options.cwd);
  const configRaw = await git.getFileAtRef(cwd, options.baseSha, DEFAULT_CONFIG_FILENAME);
  if (configRaw === null) {
    throw new Error(
      'Frozen configuration is missing at ' + options.baseSha + ':' + DEFAULT_CONFIG_FILENAME,
    );
  }
  const specRaw = await git.getFileAtRef(cwd, options.finalCommit, options.specPath);
  if (specRaw === null) {
    throw new Error(
      'Specification ' + options.specPath + ' is not committed at ' + options.finalCommit,
    );
  }
  const tree = await runner.run('git', ['rev-parse', options.finalCommit + '^{tree}'], { cwd });
  return {
    config: parseConfigJson(configRaw, options.baseSha + ':' + DEFAULT_CONFIG_FILENAME),
    configSha256: sha256(configRaw),
    specSha256: sha256(Buffer.from(specRaw, 'utf8')),
    treeSha: tree.stdout.trim(),
  };
}

/** Builds the execution environment that binds a produced report to this round. */
export function buildUiExecutionEnv(
  context: UiExecutionContext,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...base, [UI_EXECUTION_ENV]: serializeUiExecutionContext(context) };
}

/** Lists the paths that make the worktree dirty; the round must run on a clean H. */
export async function listUiDirtyPaths(
  cwd: string,
  runner: CommandRunner,
): Promise<string[]> {
  // Untracked evidence artifacts are expected; only tracked changes make H dirty.
  const result = await runner.run('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: path.resolve(cwd),
  });
  if (result.exitCode !== 0) {
    return [];
  }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The trusted command that produces this round's evidence report. */
export function resolveUiEvidenceCommand(config: DeliverConfig): string | undefined {
  return config.commands.e2e ?? config.commands.test;
}

/** The report path the trusted command is expected to write. */
export async function resolveUiReportPath(
  config: DeliverConfig,
  cwd: string,
): Promise<string | null> {
  const declared = config.evidence.playwrightReportPath;
  const candidates = declared ? [declared] : [...AUTO_PLAYWRIGHT_REPORT_CANDIDATES];
  for (const candidate of candidates) {
    const resolved = path.resolve(cwd, candidate);
    const info = await stat(resolved).catch(() => null);
    if (info !== null && info.isFile()) {
      return resolved;
    }
  }
  return null;
}

/**
 * Runs this round on the clean commit H: it isolates the stale artifacts, executes the trusted
 * command with the round execution context, and archives and re-verifies the produced report.
 * No old manifest is ever reused and no timestamp is invented.
 */
export async function runUiProductionRound(
  input: UiProductionRoundInput,
  deps: UiRoundDependencies = {},
): Promise<UiProductionRoundResult> {
  const cwd = path.resolve(input.cwd);
  const runner = deps.commandRunner ?? new NodeCommandRunner();
  const git = deps.git ?? new ExecGitClient(runner);
  const findings: UiFinalizeFinding[] = [];

  const frozen = await readUiFrozenFacts({
    cwd,
    baseSha: input.baseSha,
    finalCommit: input.finalCommit,
    specPath: input.specPath,
    git,
    commandRunner: runner,
  });
  if (input.specSha256 !== undefined && input.specSha256 !== frozen.specSha256) {
    findings.push({
      rule: 'spec-mismatch',
      message: 'The committed specification at H does not match the recorded digest',
      path: input.specPath,
    });
    return {
      ok: false,
      reasonCode: 'SPEC_DRIFT',
      evidenceDetail: 'The committed specification at H differs from the recorded digest',
      findings,
      frozen,
      env: buildUiExecutionEnv({
        runId: input.runId,
        round: input.round,
        commitSha: input.finalCommit,
        baseSha: input.baseSha,
        treeSha: frozen.treeSha,
        specPath: input.specPath,
        specSha256: frozen.specSha256,
        configSha256: frozen.configSha256,
      }),
    };
  }

  const context: UiExecutionContext = {
    runId: input.runId,
    round: input.round,
    commitSha: input.finalCommit,
    baseSha: input.baseSha,
    treeSha: input.treeSha ?? frozen.treeSha,
    specPath: input.specPath,
    specSha256: frozen.specSha256,
    configSha256: frozen.configSha256,
  };
  const env = buildUiExecutionEnv(context);

  const dirty = await listUiDirtyPaths(cwd, runner);
  if (dirty.length > 0) {
    findings.push({
      rule: 'dirty-worktree',
      message: 'The round must run on a clean H; dirty paths: ' + dirty.join(', '),
    });
    return {
      ok: false,
      reasonCode: 'PRECONDITION_FAILED',
      evidenceDetail: 'The worktree is not clean; the round cannot run on a clean H',
      findings,
      frozen,
      env,
    };
  }

  const isolate = deps.isolateArtifacts ?? isolateEvidenceArtifacts;
  const isolation = await isolate({
    cwd,
    runId: input.runId,
    round: input.round,
    scope: input.scope,
    ...(input.outputDir !== undefined ? { outputDir: input.outputDir } : {}),
  });

  const gates = deps.runGates ?? runUiGates;
  const gatesResult = await gates(
    {
      cwd,
      worktreeKey: input.worktreeKey,
      specPath: input.specPath,
      finalCommit: input.finalCommit,
      env,
    },
    deps.gatesDependencies ?? {},
  );
  if (!gatesResult.ok) {
    for (const finding of gatesResult.findings) {
      findings.push({
        rule: finding.rule,
        message: finding.message,
        ...('path' in finding && typeof finding.path === 'string' ? { path: finding.path } : {}),
      });
    }
    return {
      ok: false,
      reasonCode: 'GATES_FAILED',
      evidenceDetail: 'The frozen gates failed on the clean commit H',
      findings,
      frozen,
      env,
      isolation,
      gates: gatesResult,
    };
  }

  const command = resolveUiEvidenceCommand(frozen.config);
  if (command === undefined) {
    findings.push({
      rule: 'evidence-command-missing',
      message: 'The frozen configuration declares no trusted command that produces the report',
    });
    return {
      ok: false,
      reasonCode: 'EVIDENCE_MISSING',
      evidenceDetail: 'The frozen configuration declares no trusted evidence command',
      findings,
      frozen,
      env,
      isolation,
    gates: gatesResult,
    };
  }
  const forbidden = FORBIDDEN_COMMAND_PATTERNS.find((rule) => rule.pattern.test(command));
  if (forbidden !== undefined) {
    findings.push({
      rule: 'evidence-command-forbidden',
      message: 'Refusing the evidence command with a fake-green pattern: ' + forbidden.label,
    });
    return {
      ok: false,
      reasonCode: 'POLICY_REFUSED',
      evidenceDetail: 'The evidence command contains a forbidden pattern: ' + forbidden.label,
      findings,
      frozen,
      env,
      isolation,
    gates: gatesResult,
    };
  }

  const run = await runner.runShell(command, { cwd, env });
  if (run.exitCode !== 0) {
    findings.push({
      rule: 'evidence-command-failed',
      message: 'The trusted evidence command failed with exit code ' + run.exitCode,
    });
    return {
      ok: false,
      reasonCode: 'EVIDENCE_STALE',
      evidenceDetail:
        'The trusted evidence command failed: ' + (run.stderr.trim() || run.stdout.trim()),
      findings,
      frozen,
      env,
      isolation,
    gates: gatesResult,
      execution: {
        command,
        exitCode: run.exitCode,
        reportPath: '',
        stdout: run.stdout.slice(-4000),
        stderr: run.stderr.slice(-4000),
      },
    };
  }

  const reportPath = await resolveUiReportPath(frozen.config, cwd);
  if (reportPath === null) {
    findings.push({
      rule: 'evidence-report-missing',
      message: 'The trusted command produced no evidence report',
    });
    return {
      ok: false,
      reasonCode: 'EVIDENCE_MISSING',
      evidenceDetail: 'The trusted command produced no evidence report',
      findings,
      frozen,
      env,
      isolation,
    gates: gatesResult,
      execution: { command, exitCode: run.exitCode, reportPath: '' },
    };
  }
  const outputDir = path.resolve(cwd, input.outputDir ?? frozen.config.evidence.outputDir);
  assertFreshReportPath(reportPath, outputDir, cwd);
  const reportStat = await stat(reportPath);
  if (reportStat.mtimeMs < Date.parse(isolation.createdAt)) {
    findings.push({
      rule: 'evidence-report-stale',
      message: 'The evidence report predates this round; an old report is never reused',
      path: reportPath,
    });
    return {
      ok: false,
      reasonCode: 'EVIDENCE_STALE',
      evidenceDetail: 'The evidence report predates this round',
      findings,
      frozen,
      env,
      isolation,
    gates: gatesResult,
      execution: { command, exitCode: run.exitCode, reportPath },
    };
  }

  const archive = deps.archiveEvidence ?? archiveStrictEvidenceRound;
  const verify = deps.verifyEvidence ?? verifyStrictEvidenceRound;
  let manifest: StrictEvidenceManifest | undefined;
  let manifestPath: string | undefined;
  try {
    const staged = await stageUiReportAttachments({ cwd, reportPath });
    try {
      const built = await archive({
        cwd,
        specPath: input.specPath,
        specSha256: frozen.specSha256,
        runId: input.runId,
        round: input.round,
        commitSha: input.finalCommit,
        baseSha: input.baseSha,
        treeSha: context.treeSha,
        configSha256: frozen.configSha256,
        roundStartedAt: isolation.createdAt,
        reportPath: staged.reportPath,
        outputDir: input.outputDir ?? frozen.config.evidence.outputDir,
        scope: input.scope,
      });
      manifest = built.manifest;
      manifestPath = built.manifestPath;
    } finally {
      await staged.cleanup().catch(() => undefined);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    findings.push({ rule: 'evidence-archive-failed', message });
    return {
      ok: false,
      reasonCode: 'EVIDENCE_STALE',
      evidenceDetail: message,
      findings,
      frozen,
      env,
      isolation,
    gates: gatesResult,
      execution: { command, exitCode: run.exitCode, reportPath },
    };
  }

  const check = await verify({
    cwd,
    manifestPath: manifestPath as string,
    expectedCommitSha: input.finalCommit,
    expectedRunId: input.runId,
    expectedRound: input.round,
    expectedSpecSha256: frozen.specSha256,
  });
  if (!check.ok) {
    const detail = check.mismatches.join('; ') || check.reasonCodes.join(', ');
    findings.push({ rule: 'evidence-integrity', message: detail });
    return {
      ok: false,
      reasonCode: 'EVIDENCE_STALE',
      evidenceDetail: detail,
      findings,
      frozen,
      env,
      isolation,
    gates: gatesResult,
      manifest,
      execution: { command, exitCode: run.exitCode, reportPath },
    };
  }

  return {
    ok: true,
    reasonCode: 'OK',
    evidenceDetail: 'this round produced and verified its own evidence report',
    findings,
    frozen,
    env,
    isolation,
    gates: gatesResult,
    manifest,
    execution: { command, exitCode: run.exitCode, reportPath },
  };
}
