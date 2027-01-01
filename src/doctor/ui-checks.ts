import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseJsonc } from '../audit/jsonc.js';
import type { GitClient } from '../core/git.js';
import { checkGitRepo, checkNodeVersion, isEnoentError } from './checks-env.js';
import { checkVsCodeHooks, checkVsCodeUiAssets } from './checks-repo.js';
import type { DoctorCheckItem } from './types.js';
import type {
  UiPreflightCheck,
  UiPreflightCheckCategory,
  UiPreflightCheckStatus,
} from './ui.js';
import { checkUiBranch } from './ui-checks-branch.js';
import {
  HANDSOFF_POLICY_KEY,
  HOOKS_PATH,
  MANUAL_FRESH_CHAT_ACTION,
  SETTINGS_PATH,
  errorMessage,
} from './ui-checks-common.js';
import { checkUiGrillSpecAsset, checkUiReportAdapter, checkUiTests } from './ui-checks-repo.js';

export { MANUAL_FRESH_CHAT_ACTION } from './ui-checks-common.js';

export interface CollectUiPreflightOptions {
  cwd: string;
  git: GitClient;
  nodeVersion: string;
}

interface DoctorCheckExtras {
  id?: string;
  status?: UiPreflightCheckStatus;
  blocking?: boolean;
  remediation?: string;
  downgrade?: string;
  details?: Record<string, unknown>;
}

const POLICY_USER_SETTING_REMEDIATION = `${HANDSOFF_POLICY_KEY} is a user-level VS Code setting subject to organization policy; check your user settings or organization policy outside the repository. Do not write or commit it into repo or workspace files. If native handoffs are unavailable, use manual fresh chat.`;

function mapDoctorCheck(
  item: DoctorCheckItem,
  category: UiPreflightCheckCategory,
  extras: DoctorCheckExtras = {},
): UiPreflightCheck {
  const remediation = extras.remediation ?? item.remediation;
  const hasDetails = item.details !== undefined || extras.details !== undefined;
  const details = hasDetails ? { ...(item.details ?? {}), ...(extras.details ?? {}) } : undefined;
  return {
    id: extras.id ?? item.id,
    category,
    name: item.name,
    status: extras.status ?? item.status,
    blocking: extras.blocking ?? true,
    summary: item.summary,
    ...(remediation !== undefined ? { remediation } : {}),
    ...(extras.downgrade !== undefined ? { downgrade: extras.downgrade } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

function buildHooksConfigCheck(hooksCheck: DoctorCheckItem): UiPreflightCheck {
  const details = hooksCheck.details ?? {};
  const stop = details.stop === true;
  const agentStop = details.agentStop === true;
  const stopSignal = typeof details.stopSignal === 'string' ? details.stopSignal : null;
  const legacyStopOnly = details.legacyStopOnly === true;
  const otherEvents = Array.isArray(details.otherEvents)
    ? details.otherEvents.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const hooksPath = typeof details.path === 'string' ? details.path : HOOKS_PATH;
  const baseDetails: Record<string, unknown> = {
    path: hooksPath,
    activeSignal: 'unknown',
    activeSignalVerified: false,
    stopSignal,
    stop,
    agentStop,
    legacyStopOnly,
    unknownSignalEvents: otherEvents,
  };

  if (hooksCheck.status === 'pass') {
    const signalLabel = stopSignal === 'both' ? 'stop and agentStop' : (stopSignal ?? 'stop');
    return {
      id: 'ui-hooks-config',
      category: 'static_hooks',
      name: 'Hooks stop/agentStop config (static)',
      status: 'pass',
      blocking: true,
      summary: legacyStopOnly
        ? 'Static hooks config defines legacy stop; accepted for old Runner compatibility. Active host signal and review receipt remain unknown and unverified.'
        : `Static hooks config defines ${signalLabel}. Active host signal and review receipt remain unknown and unverified.`,
      ...(legacyStopOnly
        ? {
            downgrade:
              'Keep legacy stop for old Runner; UI ignores Runner stop signals and keeps the review receipt unknown until agentStop or a trusted host event is proven.',
          }
        : {}),
      details: { ...baseDetails, staticConfigured: true },
    };
  }

  return {
    id: 'ui-hooks-config',
    category: 'static_hooks',
    name: 'Hooks stop/agentStop config (static)',
    status: 'fail',
    blocking: true,
    summary:
      hooksCheck.status === 'warn'
        ? `Static hooks config unavailable: ${hooksCheck.summary}`
        : `Static hooks config invalid: ${hooksCheck.summary}`,
    ...(hooksCheck.remediation !== undefined ? { remediation: hooksCheck.remediation } : {}),
    downgrade:
      'Missing or unknown hooks events cannot be treated as a live stop signal; configure hooks.stop or hooks.agentStop and keep the active signal unknown until verified.',
    details: {
      ...baseDetails,
      staticConfigured: false,
      ...(details.missing !== undefined ? { missing: details.missing } : {}),
    },
  };
}

function buildPolicyCheck(input: {
  exists: boolean;
  workspaceHint: string;
  summary: string;
  error?: string;
}): UiPreflightCheck {
  return {
    id: 'ui-policy',
    category: 'policy_allowance',
    name: 'Native handoff policy hint (user setting; org policy may override)',
    status: 'warn',
    blocking: false,
    summary: input.summary,
    remediation: POLICY_USER_SETTING_REMEDIATION,
    downgrade: MANUAL_FRESH_CHAT_ACTION,
    details: {
      path: SETTINGS_PATH,
      exists: input.exists,
      workspaceHint: input.workspaceHint,
      policyAllowed: false,
      effectivePolicy: 'unknown',
      evidence: 'workspace_static_hint_only',
      ...(input.error !== undefined ? { error: input.error } : {}),
    },
  };
}

async function checkUiPolicy(cwd: string): Promise<UiPreflightCheck> {
  const fullPath = path.join(cwd, SETTINGS_PATH);
  let raw: string;
  try {
    raw = await readFile(fullPath, 'utf8');
  } catch (err) {
    if (isEnoentError(err)) {
      return buildPolicyCheck({
        exists: false,
        workspaceHint: 'unset',
        summary: `No workspace static hint for ${HANDSOFF_POLICY_KEY}; it is a user-level VS Code setting subject to organization policy, so effective policy is unknown and policyAllowed stays false.`,
      });
    }
    const message = errorMessage(err);
    return buildPolicyCheck({
      exists: true,
      workspaceHint: 'unreadable',
      summary: `Unable to read ${SETTINGS_PATH} as a static hint (${message}); effective user or organization policy is unknown and policyAllowed stays false.`,
      error: message,
    });
  }

  const parsed = parseJsonc(raw);
  if (parsed === null) {
    return buildPolicyCheck({
      exists: true,
      workspaceHint: 'invalid',
      summary: `${SETTINGS_PATH} is not valid JSON/JSONC as a static hint; effective user or organization policy is unknown and policyAllowed stays false.`,
    });
  }

  const value = parsed[HANDSOFF_POLICY_KEY];
  if (value === true) {
    return buildPolicyCheck({
      exists: true,
      workspaceHint: 'enabled',
      summary: `Workspace static hint sets ${HANDSOFF_POLICY_KEY}=true, but workspace settings are only a static hint and do not prove the effective user or organization policy; policyAllowed stays false.`,
    });
  }
  if (value === false) {
    return buildPolicyCheck({
      exists: true,
      workspaceHint: 'disabled',
      summary: `Workspace static hint sets ${HANDSOFF_POLICY_KEY}=false, but workspace settings are only a static hint and do not prove the effective user or organization policy; policyAllowed stays false.`,
    });
  }
  if (value === undefined) {
    return buildPolicyCheck({
      exists: true,
      workspaceHint: 'unset',
      summary: `No workspace static hint for ${HANDSOFF_POLICY_KEY}; it is a user-level VS Code setting subject to organization policy, so effective policy is unknown and policyAllowed stays false.`,
    });
  }
  return buildPolicyCheck({
    exists: true,
    workspaceHint: 'invalid',
    summary: `Workspace static hint has a non-boolean value for ${HANDSOFF_POLICY_KEY}; effective user or organization policy is unknown and policyAllowed stays false.`,
  });
}

export async function collectUiPreflightChecks(
  options: CollectUiPreflightOptions,
): Promise<UiPreflightCheck[]> {
  const { cwd, git, nodeVersion } = options;
  const nodeCheck = mapDoctorCheck(checkNodeVersion(nodeVersion), 'dependencies', {
    blocking: true,
    downgrade: 'Upgrade Node.js to 22 or newer; delivery cannot run on an older runtime.',
  });
  const repo = await checkGitRepo(git, cwd);
  const gitRepoCheck = mapDoctorCheck(repo.item, 'dependencies', {
    status: repo.inGitRepo ? 'pass' : 'fail',
    blocking: true,
    downgrade: repo.inGitRepo
      ? undefined
      : 'Open or initialize a git repository before delivery; branch and commit binding require git.',
  });
  const hooksCheck = await checkVsCodeHooks(cwd, { acceptAgentStop: true });
  const assetsCheck = await checkVsCodeUiAssets(cwd, hooksCheck);
  const assets = mapDoctorCheck(assetsCheck, 'static_assets', {
    id: 'ui-assets',
    blocking: true,
    downgrade:
      assetsCheck.status === 'pass'
        ? undefined
        : 'Run `copilot-deliver init` to scaffold missing assets; delivery stays blocked until required assets exist.',
  });
  const grillSpec = await checkUiGrillSpecAsset(cwd);
  const hooksConfig = buildHooksConfigCheck(hooksCheck);
  const policy = await checkUiPolicy(cwd);
  const reportAdapter = await checkUiReportAdapter(cwd);
  const tests = await checkUiTests(cwd);
  const branch = await checkUiBranch(git, cwd);
  return [
    nodeCheck,
    gitRepoCheck,
    assets,
    grillSpec,
    hooksConfig,
    policy,
    reportAdapter,
    tests,
    branch,
  ];
}
