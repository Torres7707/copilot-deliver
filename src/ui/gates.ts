import path from 'node:path';
import {
  evaluateAuditGate,
  runAudit,
  type AuditFinding,
  type AuditReport,
} from '../audit/index.js';
import { DEFAULT_CONFIG_FILENAME, type DeliverConfig } from '../core/config.js';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { runVerify, type VerifyReport } from '../verify/index.js';
import {
  resolveUiApproval,
  type UiApprovalCandidate,
  type UiApprovalDependencies,
  type UiApprovalResolution,
} from './approval.js';
import { SafeApprovalGitClient, type ApprovalGitClient } from './approval-git.js';
import { UiProtocolError } from './protocol.js';
import {
  auditSpecChanges,
  buildFrozenBaseline,
  frozenSurfaceMatches,
  validateFrozenBaseline,
  type FrozenBaseline,
  type SpecAuditFinding,
  type SpecAuditResult,
} from './spec-audit.js';

export type UiGatesDependencies = UiApprovalDependencies & {
  commandRunner?: CommandRunner;
  git?: GitClient;
};

export interface UiGatesOptions {
  cwd: string;
  worktreeKey: string;
  specPath?: string;
  finalCommit?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}

export type UiGateScopeName = 'worktree' | 'committed';

export interface UiGateScopeResult {
  scope: UiGateScopeName;
  verify: VerifyReport;
  audit: AuditReport;
  ok: boolean;
  findings: AuditFinding[];
}

export interface UiGatesResult {
  ok: boolean;
  reasonCode: 'OK' | 'GATES_FAILED' | 'SPEC_DRIFT';
  baseSha: string;
  worktreeKey: string;
  specPath?: string;
  frozen: FrozenBaseline;
  approval: {
    policyDigest: string;
    candidates: UiApprovalCandidate[];
  };
  scopes: Record<UiGateScopeName, UiGateScopeResult>;
  specAudit: SpecAuditResult;
  config: DeliverConfig;
  findings: Array<AuditFinding | SpecAuditFinding | { rule: string; message: string; path?: string }>;
}

function sha40(value: string, label: string): string {
  if (!/^[0-9a-f]{40}$/.test(value)) {
    throw new UiProtocolError(`Expected full 40-hex ${label}`, {
      reasonCode: 'INVALID_INPUT',
      exitCode: 2,
      details: { label, value },
    });
  }
  return value;
}

async function ensureApprovalGit(gitClient: ApprovalGitClient): Promise<ApprovalGitClient & {
  listTreeAtCommit(commit: string): Promise<Array<{ mode: string; sha: string; path: string }>>;
  isAncestor(base: string, head: string): Promise<boolean>;
}> {
  if (gitClient.listTreeAtCommit !== undefined) {
    return gitClient as ApprovalGitClient & {
      listTreeAtCommit(commit: string): Promise<Array<{ mode: string; sha: string; path: string }>>;
      isAncestor(base: string, head: string): Promise<boolean>;
    };
  }
  throw new UiProtocolError('Approval git client cannot list commit trees safely', {
    reasonCode: 'POLICY_REFUSED',
    exitCode: 2,
  });
}

async function verifyForScope(options: {
  cwd: string;
  baselineRef: string;
  git: GitClient;
  commandRunner: CommandRunner;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}): Promise<VerifyReport> {
  const report = await runVerify({
    cwd: options.cwd,
    git: options.git,
    commandRunner: options.commandRunner,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    frozenConfigRef: options.baselineRef,
  });
  return report;
}

async function auditForScope(options: {
  cwd: string;
  base: string;
  head: string;
  includeWorkingTree: boolean;
  git: GitClient;
  configPath?: string;
}): Promise<AuditReport> {
  return runAudit({
    cwd: options.cwd,
    base: options.base,
    head: options.head,
    includeWorkingTree: options.includeWorkingTree,
    mode: 'enforce',
    git: options.git,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });
}

function auditOk(report: AuditReport): boolean {
  return evaluateAuditGate(report);
}

function verifyOk(report: VerifyReport): boolean {
  return report.ok === true;
}

export async function runUiGates(
  options: UiGatesOptions,
  deps: UiGatesDependencies = {},
): Promise<UiGatesResult> {
  if (
    typeof options?.cwd !== 'string' ||
    options.cwd.length === 0 ||
    typeof options.worktreeKey !== 'string'
  ) {
    throw new UiProtocolError('runUiGates requires cwd and worktreeKey', {
      reasonCode: 'INVALID_INPUT',
      exitCode: 1,
    });
  }
  const cwd = path.resolve(options.cwd);
  const commandRunner = deps.commandRunner ?? new NodeCommandRunner();
  const git = deps.git ?? new ExecGitClient(commandRunner);
  const approval: UiApprovalResolution = await resolveUiApproval(
    {
      cwd,
      worktreeKey: options.worktreeKey,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    },
    deps,
  );
  const root = path.resolve(await git.getRepoRoot(cwd).catch(() => cwd));
  const approvalGit = deps.gitClient ?? new SafeApprovalGitClient(root);
  const listableGit = await ensureApprovalGit(approvalGit);
  const finalCommit =
    options.finalCommit !== undefined ? sha40(options.finalCommit, 'finalCommit') : approval.baseSha;
  const aa = await listableGit.isAncestor(approval.baseSha, finalCommit);
  if (finalCommit !== approval.baseSha && !aa) {
    throw new UiProtocolError('finalCommit is not a descendant of frozen baseline B', {
      reasonCode: 'PRECONDITION_FAILED',
      exitCode: 2,
      details: { baseSha: approval.baseSha, finalCommit },
    });
  }
  const origin =
    approval.candidates.some((candidate) => candidate.origin === 'ui_trusted')
      ? 'ui_trusted'
      : 'legacy_explicit';
  const frozen = await buildFrozenBaseline({
    baseSha: approval.baseSha,
    baseRef: approval.candidates.find((candidate) => candidate.origin === origin)?.approvalRef ?? 'frozen',
    policyDigest: approval.policyDigest,
    origin,
    gitClient: listableGit,
    finalCommit,
  });
  const manifestFindings = await validateFrozenBaseline({
    manifest: frozen,
    gitClient: listableGit,
    git,
    finalCommit,
    root,
  });

  const configPath = options.configPath ?? DEFAULT_CONFIG_FILENAME;
  const committedVerify = await verifyForScope({
    cwd,
    baselineRef: approval.baseSha,
    git,
    commandRunner,
    env: options.env,
    configPath,
  });
  const worktreeVerify = await verifyForScope({
    cwd,
    baselineRef: approval.baseSha,
    git,
    commandRunner,
    env: options.env,
    configPath,
  });
  const committedAudit = await auditForScope({
    cwd,
    base: approval.baseSha,
    head: finalCommit,
    includeWorkingTree: false,
    git,
    configPath,
  });
  const worktreeAudit = await auditForScope({
    cwd,
    base: approval.baseSha,
    head: finalCommit,
    includeWorkingTree: true,
    git,
    configPath,
  });
  const untracked = await git.listUntrackedFiles(cwd).catch(() => []);
  const untrackedSurface = untracked
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file !== '' && !file.startsWith('.copilot-deliver/') && !file.startsWith('node_modules/'))
    .filter((file) => frozenSurfaceMatches(file) || file.startsWith('docs/specs/') || file.startsWith('specs/'))
    .map((file) => ({
      rule: 'untracked-surface-file',
      message: `Untracked file ${file} is not allowed in the frozen delivery surface`,
      path: file,
    }));
  const specAudit = await auditSpecChanges({
    baseSha: approval.baseSha,
    head: finalCommit,
    worktree: true,
    specPath: options.specPath ?? approval.candidates[0]?.specPath,
    expectedSpecSha256:
      approval.candidates.find((candidate) => candidate.specPath === (options.specPath ?? approval.candidates[0]?.specPath))
        ?.specDigest,
    gitClient: listableGit,
    root,
  });
  const scopes: Record<UiGateScopeName, UiGateScopeResult> = {
    worktree: {
      scope: 'worktree',
      verify: worktreeVerify,
      audit: worktreeAudit,
      ok: verifyOk(worktreeVerify) && auditOk(worktreeAudit),
      findings: worktreeAudit.findings,
    },
    committed: {
      scope: 'committed',
      verify: committedVerify,
      audit: committedAudit,
      ok: verifyOk(committedVerify) && auditOk(committedAudit),
      findings: committedAudit.findings,
    },
  };
  const ok =
    scopes.worktree.ok &&
    scopes.committed.ok &&
    specAudit.ok &&
    manifestFindings.length === 0 &&
    untrackedSurface.length === 0;
  const reasonCode: UiGatesResult['reasonCode'] = ok
    ? 'OK'
    : specAudit.findings.length > 0
      ? 'SPEC_DRIFT'
      : 'GATES_FAILED';
  return {
    ok,
    reasonCode,
    baseSha: approval.baseSha,
    worktreeKey: options.worktreeKey,
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    frozen,
    approval: {
      policyDigest: approval.policyDigest,
      candidates: approval.candidates,
    },
    scopes,
    specAudit,
    config: approval.config,
    findings: [
      ...manifestFindings,
      ...untrackedSurface,
      ...specAudit.findings,
      ...worktreeAudit.findings,
      ...committedAudit.findings,
      ...worktreeVerify.stages.filter((stage) => !stage.passed).map((stage) => ({
        rule: `verify-${stage.name}`,
        message: stage.reason ?? `verify stage ${stage.name} failed`,
      })),
      ...committedVerify.stages.filter((stage) => !stage.passed).map((stage) => ({
        rule: `verify-${stage.name}`,
        message: stage.reason ?? `verify stage ${stage.name} failed`,
      })),
    ],
  };
}

export function evaluateUiGatesResult(result: Pick<UiGatesResult, 'ok'>): boolean {
  return result.ok === true;
}
