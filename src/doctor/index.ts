import path from 'node:path';
import { NodeCommandRunner } from '../core/exec.js';
import { ExecGitClient } from '../core/git.js';
import { GhCliGitHubClient } from '../core/github-client.js';
import { checkCodeowners } from './codeowners.js';
import {
  checkCopilotCli,
  checkGhCli,
  checkGitCli,
  checkGitRepo,
  checkNodePath,
  checkNodeVersion,
  checkVsCodeCli,
} from './checks-env.js';
import {
  checkBranchProtection,
  checkConfig,
  checkRunnerModels,
  checkUnitEvidence,
  checkVsCodeHooks,
  checkVsCodeUiAssets,
} from './checks-repo.js';
import type {
  DoctorCheckItem,
  DoctorCheckStatus,
  DoctorModeReadiness,
  DoctorOptions,
  DoctorReport,
} from './types.js';

export type {
  DoctorCheckStatus,
  DoctorModeId,
  DoctorModeReadiness,
  DoctorOptions,
  DoctorCheckItem,
  DoctorReport,
} from './types.js';
export { isPlaceholderCodeowner } from './codeowners.js';
export { STANDARD_POSIX_NODE_DIRS, checkNodePath } from './checks-env.js';
export { runUiPreflight } from './ui.js';
export type {
  UiCapabilityState,
  UiCapabilityStatus,
  UiPreflightAuthorization,
  UiPreflightCapabilities,
  UiPreflightCheck,
  UiPreflightCheckCategory,
  UiPreflightCheckStatus,
  UiPreflightCheckSummary,
  UiPreflightDowngrade,
  UiPreflightOptions,
  UiPreflightProtocolVersion,
  UiPreflightReport,
  UiPreflightStaticReadiness,
} from './ui.js';

function buildModeReadiness(checks: readonly DoctorCheckItem[]): DoctorModeReadiness[] {
  const byId = new Map(checks.map((item) => [item.id, item]));
  const statusOf = (id: string): DoctorCheckStatus => byId.get(id)?.status ?? 'fail';

  const uiMissing: string[] = [];
  if (statusOf('node-version') !== 'pass') uiMissing.push('node-version');
  if (statusOf('git') !== 'pass') uiMissing.push('git');
  if (statusOf('vscode-hooks') === 'fail') uiMissing.push('vscode-hooks');
  if (statusOf('vscode-ui-assets') !== 'pass') uiMissing.push('vscode-ui-assets');

  const agentMissing: string[] = [];
  if (statusOf('node-version') !== 'pass') agentMissing.push('node-version');
  if (statusOf('git') !== 'pass') agentMissing.push('git');
  if (statusOf('vscode-cli') !== 'pass') agentMissing.push('vscode-cli');
  if (statusOf('gh') !== 'pass') agentMissing.push('gh');
  if (statusOf('vscode-hooks') !== 'pass') agentMissing.push('vscode-hooks');

  const cliMissing: string[] = [];
  if (statusOf('node-version') !== 'pass') cliMissing.push('node-version');
  if (statusOf('git') !== 'pass') cliMissing.push('git');
  if (statusOf('copilot-cli') !== 'pass') cliMissing.push('copilot-cli');
  if (statusOf('gh') !== 'pass') cliMissing.push('gh');

  return [
    {
      id: 'vscode-ui',
      label: 'VS Code Agent UI Only (/deliver + handoffs)',
      ready: uiMissing.length === 0,
      summary:
        uiMissing.length === 0
          ? 'Ready for /deliver inside VS Code Agent UI without external CLI runners'
          : `Missing: ${uiMissing.join(', ')}`,
      missingChecks: uiMissing,
    },
    {
      id: 'vscode-agent',
      label: 'Local Auto-Runner (code chat)',
      ready: agentMissing.length === 0,
      summary:
        agentMissing.length === 0
          ? 'Ready for automated `copilot-deliver run` / `watch` via VS Code `code chat`'
          : `Missing: ${agentMissing.join(', ')}`,
      missingChecks: agentMissing,
    },
    {
      id: 'copilot-cli',
      label: 'Optional Headless Copilot CLI',
      ready: cliMissing.length === 0,
      summary:
        cliMissing.length === 0
          ? 'Ready for optional `--driver copilot-cli` headless execution'
          : `Not ready (optional): ${cliMissing.join(', ')}`,
      missingChecks: cliMissing,
    },
  ];
}

export async function runDoctor(options?: DoctorOptions): Promise<DoctorReport> {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const runner = options?.commandRunner ?? new NodeCommandRunner();
  const git = options?.git ?? new ExecGitClient(runner);
  const github = options?.github ?? new GhCliGitHubClient(runner);
  const nodeVersion = options?.nodeVersion ?? process.version;
  const nodeExecPath = options?.nodeExecPath ?? process.execPath;
  const platform = options?.platform ?? process.platform;

  const nodeCheck = checkNodeVersion(nodeVersion);
  const gitCheck = await checkGitCli(runner, cwd);
  const vscodeCliCheck = await checkVsCodeCli(runner, cwd);
  const ghResult = await checkGhCli(runner, github, cwd);
  const copilotCheck = await checkCopilotCli(runner, cwd);
  const gitRepoResult = await checkGitRepo(git, cwd);
  const vscodeHooksCheck = await checkVsCodeHooks(cwd);
  const vscodeUiAssetsCheck = await checkVsCodeUiAssets(cwd, vscodeHooksCheck);
  const branchProtectionCheck = await checkBranchProtection(
    github,
    cwd,
    gitRepoResult.inGitRepo,
    ghResult.authenticated,
  );
  const codeownersCheck = await checkCodeowners(cwd);
  const configCheck = await checkConfig(cwd);
  const unitEvidenceCheck = await checkUnitEvidence(cwd);
  const runnerModelsCheck = await checkRunnerModels(cwd);
  const nodePathCheck = checkNodePath(nodeExecPath, platform);

  const checks: DoctorCheckItem[] = [
    nodeCheck,
    gitCheck,
    vscodeCliCheck,
    ghResult.item,
    copilotCheck,
    gitRepoResult.item,
    vscodeHooksCheck,
    vscodeUiAssetsCheck,
    branchProtectionCheck,
    codeownersCheck,
    configCheck,
    unitEvidenceCheck,
    runnerModelsCheck,
    nodePathCheck,
  ];

  const modes = buildModeReadiness(checks);
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) {
    summary[check.status] += 1;
  }

  return {
    ok: summary.fail === 0,
    cwd,
    checks,
    modes,
    summary,
  };
}
