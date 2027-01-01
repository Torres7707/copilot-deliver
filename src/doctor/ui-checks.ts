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
import { checkUiReportAdapter, checkUiTests } from './ui-checks-repo.js';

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

function buildLiveSignalCheck(hooksCheck: DoctorCheckItem): UiPreflightCheck {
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
    stopSignal,
    stop,
    agentStop,
    legacyStopOnly,
    unknownSignalEvents: otherEvents,
  };

  if (hooksCheck.status === 'pass') {
    const signalLabel = stopSignal === 'both' ? 'stop and agentStop' : (stopSignal ?? 'stop');
    return {
      id: 'ui-live-signal',
      category: 'live_signal',
      name: 'UI live stop signal (.github/hooks/hooks.json)',
      status: 'pass',
      blocking: true,
      summary: legacyStopOnly
        ? 'Hooks config defines legacy stop signal; accepted for old Runner compatibility, while UI live signal and receipt capability stay unknown.'
        : `Hooks config defines ${signalLabel} signal; live host signal and receipt capability stay unknown.`,
      ...(legacyStopOnly
        ? {
            downgrade:
              'Keep legacy stop for old Runner; UI ignores Runner stop signals and keeps the review receipt unknown until agentStop or a trusted host event is proven.',
          }
        : {}),
      details: { ...baseDetails, allowed: true },
    };
  }

  return {
    id: 'ui-live-signal',
    category: 'live_signal',
    name: 'UI live stop signal (.github/hooks/hooks.json)',
    status: 'fail',
    blocking: true,
    summary:
      hooksCheck.status === 'warn'
        ? `Live stop signal unavailable: ${hooksCheck.summary}`
        : `Live stop signal invalid: ${hooksCheck.summary}`,
    ...(hooksCheck.remediation !== undefined ? { remediation: hooksCheck.remediation } : {}),
    downgrade:
      'Missing or unknown runtime signals are not allowed; do not treat hooks config without stop or agentStop as a live signal.',
    details: {
      ...baseDetails,
      allowed: false,
      ...(details.missing !== undefined ? { missing: details.missing } : {}),
    },
  };
}

async function checkUiPolicy(cwd: string): Promise<UiPreflightCheck> {
  const fullPath = path.join(cwd, SETTINGS_PATH);
  const base = {
    id: 'ui-policy',
    category: 'policy_allowance' as const,
    name: 'Native handoff policy (.vscode/settings.json)',
    blocking: false,
  };
  let raw: string;
  try {
    raw = await readFile(fullPath, 'utf8');
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        ...base,
        status: 'warn',
        summary: `Native handoff policy is unset (${HANDSOFF_POLICY_KEY} missing; VS Code default is off).`,
        remediation: `Set ${HANDSOFF_POLICY_KEY} to true in ${SETTINGS_PATH} and start a fresh chat, or use manual fresh chat.`,
        downgrade: MANUAL_FRESH_CHAT_ACTION,
        details: { path: SETTINGS_PATH, exists: false, policy: 'unset', policyAllowed: false },
      };
    }
    const message = errorMessage(err);
    return {
      ...base,
      status: 'warn',
      summary: `Unable to read ${SETTINGS_PATH}: ${message}`,
      remediation: `Fix ${SETTINGS_PATH} so ${HANDSOFF_POLICY_KEY} can be read; use manual fresh chat meanwhile.`,
      downgrade: MANUAL_FRESH_CHAT_ACTION,
      details: {
        path: SETTINGS_PATH,
        exists: true,
        policy: 'unknown',
        policyAllowed: false,
        error: message,
      },
    };
  }

  const parsed = parseJsonc(raw);
  if (parsed === null) {
    return {
      ...base,
      status: 'warn',
      summary: `${SETTINGS_PATH} is not valid JSON/JSONC`,
      remediation: `Fix JSON syntax in ${SETTINGS_PATH}; use manual fresh chat meanwhile.`,
      downgrade: MANUAL_FRESH_CHAT_ACTION,
      details: { path: SETTINGS_PATH, exists: true, policy: 'invalid', policyAllowed: false },
    };
  }

  const value = parsed[HANDSOFF_POLICY_KEY];
  if (value === true) {
    return {
      ...base,
      status: 'pass',
      summary: `Workspace policy allows native handoffs (${HANDSOFF_POLICY_KEY}=true); the native card still stays off by default until P1 is proven.`,
      details: { path: SETTINGS_PATH, exists: true, policy: 'enabled', policyAllowed: true },
    };
  }
  if (value === false) {
    return {
      ...base,
      status: 'warn',
      summary: `Native handoff policy is disabled (${HANDSOFF_POLICY_KEY}=false); the native card stays off.`,
      remediation: `Set ${HANDSOFF_POLICY_KEY} to true in ${SETTINGS_PATH} and start a fresh chat, or use manual fresh chat.`,
      downgrade: MANUAL_FRESH_CHAT_ACTION,
      details: { path: SETTINGS_PATH, exists: true, policy: 'disabled', policyAllowed: false },
    };
  }
  return {
    ...base,
    status: 'warn',
    summary:
      value === undefined
        ? `Native handoff policy is unset (${HANDSOFF_POLICY_KEY} missing; VS Code default is off).`
        : `Native handoff policy has a non-boolean value (${HANDSOFF_POLICY_KEY}); treated as not allowed.`,
    remediation: `Set ${HANDSOFF_POLICY_KEY} to true in ${SETTINGS_PATH} and start a fresh chat, or use manual fresh chat.`,
    downgrade: MANUAL_FRESH_CHAT_ACTION,
    details: {
      path: SETTINGS_PATH,
      exists: true,
      policy: value === undefined ? 'unset' : 'unknown',
      policyAllowed: false,
    },
  };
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
  const hooksCheck = await checkVsCodeHooks(cwd);
  const assetsCheck = await checkVsCodeUiAssets(cwd, hooksCheck);
  const assets = mapDoctorCheck(assetsCheck, 'static_assets', {
    id: 'ui-assets',
    blocking: true,
    downgrade:
      assetsCheck.status === 'pass'
        ? undefined
        : 'Run `copilot-deliver init` to scaffold missing assets; delivery stays blocked until required assets exist.',
  });
  const liveSignal = buildLiveSignalCheck(hooksCheck);
  const policy = await checkUiPolicy(cwd);
  const reportAdapter = await checkUiReportAdapter(cwd);
  const tests = await checkUiTests(cwd);
  const branch = await checkUiBranch(git, cwd);
  return [nodeCheck, gitRepoCheck, assets, liveSignal, policy, reportAdapter, tests, branch];
}
