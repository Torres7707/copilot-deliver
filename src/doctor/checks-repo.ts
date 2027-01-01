import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG_FILENAME, loadConfig } from '../core/config.js';
import type { GitHubClient } from '../core/github-client.js';
import { isEnoentError } from './checks-env.js';
import type { DoctorCheckItem } from './types.js';

const VSCODE_HOOKS_PATH = '.github/hooks/hooks.json';
const VSCODE_UI_ASSETS = [
  '.github/agents/deliver.agent.md',
  '.github/agents/deliver-verifier.agent.md',
  '.github/prompts/deliver.prompt.md',
  // The VS Code 1.151+ agent runtime exposes the skill as the `/deliver` command; the prompt file is
  // kept for older runtimes.
  '.github/skills/deliver/SKILL.md',
  VSCODE_HOOKS_PATH,
] as const;

async function checkFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export interface VsCodeHooksCheckOptions {
  /** UI preflight accepts stop or agentStop; the legacy Runner requires stop. */
  acceptAgentStop?: boolean;
}

export async function checkVsCodeHooks(
  cwd: string,
  options: VsCodeHooksCheckOptions = {},
): Promise<DoctorCheckItem> {
  const fullPath = path.join(cwd, VSCODE_HOOKS_PATH);
  let raw: string;
  try {
    raw = await readFile(fullPath, 'utf8');
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        id: 'vscode-hooks',
        name: 'VS Code Agent hooks (.github/hooks/hooks.json)',
        status: 'warn',
        summary: `${VSCODE_HOOKS_PATH} not found (project not yet initialized)`,
        remediation:
          'Run `copilot-deliver init` to scaffold `.github/hooks/hooks.json` with preToolUse and stop hooks.',
        details: { path: VSCODE_HOOKS_PATH, exists: false },
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'vscode-hooks',
      name: 'VS Code Agent hooks (.github/hooks/hooks.json)',
      status: 'fail',
      summary: `Unable to read ${VSCODE_HOOKS_PATH}: ${message}`,
      remediation: `Ensure ${VSCODE_HOOKS_PATH} is readable valid JSON.`,
      details: { path: VSCODE_HOOKS_PATH, error: message },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'vscode-hooks',
      name: 'VS Code Agent hooks (.github/hooks/hooks.json)',
      status: 'fail',
      summary: `${VSCODE_HOOKS_PATH} contains invalid JSON: ${message}`,
      remediation: `Fix JSON syntax in ${VSCODE_HOOKS_PATH} or regenerate with \`copilot-deliver init --force\`.`,
      details: { path: VSCODE_HOOKS_PATH, error: message },
    };
  }

  const record =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const hooks =
    record && typeof record.hooks === 'object' && record.hooks !== null && !Array.isArray(record.hooks)
      ? (record.hooks as Record<string, unknown>)
      : null;
  const hasVersion = record?.version === 1;
  const hasPreToolUse = Array.isArray(hooks?.preToolUse) && hooks.preToolUse.length > 0;
  const hasStop = Array.isArray(hooks?.stop) && hooks.stop.length > 0;
  const hasAgentStop = Array.isArray(hooks?.agentStop) && hooks.agentStop.length > 0;
  const acceptAgentStop = options.acceptAgentStop === true;
  const hasStopSignal = acceptAgentStop ? hasStop || hasAgentStop : hasStop;
  const knownEvents = new Set(['preToolUse', 'stop', 'agentStop']);
  const otherEvents = hooks
    ? Object.keys(hooks).filter((key) => !knownEvents.has(key))
    : [];
  const stopSignal =
    hasStop && hasAgentStop ? 'both' : hasAgentStop ? 'agentStop' : hasStop ? 'stop' : null;
  const signalSummary =
    hasStop && hasAgentStop
      ? 'preToolUse, stop, and agentStop'
      : hasAgentStop
        ? 'preToolUse and agentStop'
        : 'preToolUse and stop';

  if (hasVersion && hasPreToolUse && hasStopSignal) {
    return {
      id: 'vscode-hooks',
      name: 'VS Code Agent hooks (.github/hooks/hooks.json)',
      status: 'pass',
      summary: `${VSCODE_HOOKS_PATH} configures version 1 ${acceptAgentStop ? signalSummary : 'preToolUse and stop'} hooks`,
      details: {
        path: VSCODE_HOOKS_PATH,
        version: 1,
        preToolUse: true,
        stop: hasStop,
        agentStop: hasAgentStop,
        stopSignal,
        legacyStopOnly: hasStop && !hasAgentStop,
        ...(otherEvents.length > 0 ? { otherEvents } : {}),
      },
    };
  }

  const missing: string[] = [];
  if (!hasVersion) {
    missing.push('version: 1');
  }
  if (!hasPreToolUse) {
    missing.push('hooks.preToolUse');
  }
  if (!hasStopSignal) {
    missing.push(acceptAgentStop ? 'hooks.stop (legacy) or hooks.agentStop' : 'hooks.stop');
  }
  return {
    id: 'vscode-hooks',
    name: 'VS Code Agent hooks (.github/hooks/hooks.json)',
    status: 'fail',
    summary: `${VSCODE_HOOKS_PATH} is missing required field(s): ${missing.join(', ')}`,
    remediation: acceptAgentStop
      ? `Update ${VSCODE_HOOKS_PATH} to declare version 1 with non-empty hooks.preToolUse and hooks.stop (legacy) or hooks.agentStop arrays.`
      : `Update ${VSCODE_HOOKS_PATH} to declare version 1 with non-empty hooks.preToolUse and hooks.stop arrays.`,
    details: {
      path: VSCODE_HOOKS_PATH,
      missing,
      stop: hasStop,
      agentStop: hasAgentStop,
      stopSignal,
      ...(otherEvents.length > 0 ? { otherEvents } : {}),
    },
  };
}

export async function checkVsCodeUiAssets(
  cwd: string,
  hooksCheck: DoctorCheckItem,
): Promise<DoctorCheckItem> {
  const missing: string[] = [];
  for (const relPath of VSCODE_UI_ASSETS) {
    if (!(await checkFileExists(path.join(cwd, relPath)))) {
      missing.push(relPath);
    }
  }

  if (missing.length === 0 && hooksCheck.status !== 'fail') {
    return {
      id: 'vscode-ui-assets',
      name: 'VS Code Agent UI assets',
      status: 'pass',
      summary: 'All /deliver UI assets (agents, prompt, hooks.json) are present',
      details: { assets: [...VSCODE_UI_ASSETS], missing: [] },
    };
  }

  if (missing.length > 0) {
    return {
      id: 'vscode-ui-assets',
      name: 'VS Code Agent UI assets',
      status: 'warn',
      summary: `Missing VS Code Agent UI asset(s): ${missing.join(', ')}`,
      remediation: 'Run `copilot-deliver init` to scaffold `.github/` agents, prompt, and hooks.',
      details: { assets: [...VSCODE_UI_ASSETS], missing },
    };
  }

  return {
    id: 'vscode-ui-assets',
    name: 'VS Code Agent UI assets',
    status: 'warn',
    summary: 'VS Code Agent UI files exist, but `.github/hooks/hooks.json` failed validation',
    remediation: `Fix ${VSCODE_HOOKS_PATH} or run \`copilot-deliver init --force\`.`,
    details: { assets: [...VSCODE_UI_ASSETS], missing: [] },
  };
}

export async function checkBranchProtection(
  github: GitHubClient,
  cwd: string,
  inGitRepo: boolean,
  ghAuthenticated: boolean,
): Promise<DoctorCheckItem> {
  if (!inGitRepo || !ghAuthenticated) {
    const reason = !inGitRepo ? 'not inside a git repository' : 'gh CLI is not authenticated';
    return {
      id: 'branch-protection',
      name: 'Branch protection (main)',
      status: 'skip',
      summary: `Skipped branch protection check (${reason})`,
      details: { branch: 'main', skippedReason: reason },
    };
  }

  try {
    const status = await github.getBranchProtection(cwd, 'main');
    const details: Record<string, unknown> = {
      branch: status.branch,
      protected: status.protected,
      requiresPullRequest: status.requiresPullRequest,
      requiresStatusChecks: status.requiresStatusChecks,
      requiresCodeOwnerReviews: status.requiresCodeOwnerReviews,
      ...(status.error ? { error: status.error } : {}),
    };

    if (
      status.protected &&
      status.requiresPullRequest &&
      status.requiresStatusChecks &&
      status.requiresCodeOwnerReviews
    ) {
      return {
        id: 'branch-protection',
        name: 'Branch protection (main)',
        status: 'pass',
        summary: `Branch "${status.branch}" is protected with PR, status checks, and CODEOWNERS reviews`,
        details,
      };
    }

    const missing: string[] = [];
    if (!status.protected) {
      missing.push('branch protection enabled');
    } else {
      if (!status.requiresPullRequest) {
        missing.push('pull request requirement');
      }
      if (!status.requiresStatusChecks) {
        missing.push('required status checks');
      }
      if (!status.requiresCodeOwnerReviews) {
        missing.push('CODEOWNERS reviews');
      }
    }

    return {
      id: 'branch-protection',
      name: 'Branch protection (main)',
      status: 'warn',
      summary: status.error
        ? `Unable to verify full branch protection on "${status.branch}": ${status.error}`
        : `Branch "${status.branch}" is missing: ${missing.join(', ')}`,
      remediation:
        'Configure GitHub Branch Protection or Rulesets on `main` to require pull requests, required status checks, and CODEOWNERS reviews.',
      details,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'branch-protection',
      name: 'Branch protection (main)',
      status: 'warn',
      summary: `Failed to inspect branch protection for "main": ${message}`,
      remediation:
        'Verify repository remote and permissions, then configure GitHub Branch Protection or Rulesets on `main`.',
      details: { branch: 'main', error: message },
    };
  }
}

export async function checkConfig(cwd: string): Promise<DoctorCheckItem> {
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);

  try {
    const config = await loadConfig(cwd);
    return {
      id: 'config',
      name: `Configuration (${DEFAULT_CONFIG_FILENAME})`,
      status: 'pass',
      summary: `Valid configuration loaded (mode=${config.mode}, contract=${config.contract.type}, driver=${config.runner.driver})`,
      details: {
        path: DEFAULT_CONFIG_FILENAME,
        mode: config.mode,
        contractType: config.contract.type,
        driver: config.runner.driver,
      },
    };
  } catch (err) {
    const exists = !isEnoentError(err) && (await checkFileExists(configPath));
    if (!exists) {
      return {
        id: 'config',
        name: `Configuration (${DEFAULT_CONFIG_FILENAME})`,
        status: 'warn',
        summary: `${DEFAULT_CONFIG_FILENAME} not found (project not yet initialized)`,
        remediation: 'Run `copilot-deliver init` to create `.copilot-deliver.json`.',
        details: { path: DEFAULT_CONFIG_FILENAME, exists: false },
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'config',
      name: `Configuration (${DEFAULT_CONFIG_FILENAME})`,
      status: 'fail',
      summary: `${DEFAULT_CONFIG_FILENAME} is invalid: ${message}`,
      remediation: `Fix syntax or schema errors in ${DEFAULT_CONFIG_FILENAME} and re-run \`copilot-deliver doctor\`.`,
      details: { path: DEFAULT_CONFIG_FILENAME, exists: true, error: message },
    };
  }
}

export { checkRunnerModels, checkUnitEvidence } from './checks-repo-evidence.js';
