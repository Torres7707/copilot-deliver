import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CONFIG_FILENAME,
  type DeliverConfig,
  loadConfig,
  parseConfigJson,
  type UnitEvidenceConfig,
} from '../core/config.js';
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

export async function checkVsCodeHooks(cwd: string): Promise<DoctorCheckItem> {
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

  if (hasVersion && hasPreToolUse && hasStop) {
    return {
      id: 'vscode-hooks',
      name: 'VS Code Agent hooks (.github/hooks/hooks.json)',
      status: 'pass',
      summary: `${VSCODE_HOOKS_PATH} configures version 1 preToolUse and stop hooks`,
      details: { path: VSCODE_HOOKS_PATH, version: 1, preToolUse: true, stop: true },
    };
  }

  const missing: string[] = [];
  if (!hasVersion) {
    missing.push('version: 1');
  }
  if (!hasPreToolUse) {
    missing.push('hooks.preToolUse');
  }
  if (!hasStop) {
    missing.push('hooks.stop');
  }
  return {
    id: 'vscode-hooks',
    name: 'VS Code Agent hooks (.github/hooks/hooks.json)',
    status: 'fail',
    summary: `${VSCODE_HOOKS_PATH} is missing required field(s): ${missing.join(', ')}`,
    remediation: `Update ${VSCODE_HOOKS_PATH} to declare version 1 with non-empty hooks.preToolUse and hooks.stop arrays.`,
    details: { path: VSCODE_HOOKS_PATH, missing },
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

const SUPPORTED_UNIT_RUNNERS: ReadonlySet<string> = new Set(['vitest', 'jest', 'mocha', 'node']);
const PARSEABLE_UNIT_REPORT_FORMATS: ReadonlySet<string> = new Set(['jest-json', 'junit', 'tap']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function checkUnitEvidence(cwd: string): Promise<DoctorCheckItem> {
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        id: 'unit-evidence',
        name: 'Unit-test evidence (evidence.unit)',
        status: 'skip',
        summary: `Skipped: no ${DEFAULT_CONFIG_FILENAME} in the project`,
        remediation:
          'Run `copilot-deliver init` to create .copilot-deliver.json with an evidence.unit block.',
        details: { path: DEFAULT_CONFIG_FILENAME, exists: false },
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'unit-evidence',
      name: 'Unit-test evidence (evidence.unit)',
      status: 'warn',
      summary: `Unable to read ${DEFAULT_CONFIG_FILENAME}: ${message}`,
      remediation: `Ensure ${DEFAULT_CONFIG_FILENAME} is readable, then configure evidence.unit.reportCommand, evidence.unit.reportFormat, evidence.unit.coverageFormat, and evidence.unit.coverageThresholds.`,
      details: { path: DEFAULT_CONFIG_FILENAME, error: message },
    };
  }

  const remediation =
    'Set evidence.unit.reportCommand, evidence.unit.reportFormat, evidence.unit.coverageFormat, and evidence.unit.coverageThresholds in .copilot-deliver.json (any runner works as long as reportFormat is machine-parseable; runner: "custom" with reportFormat: "junit" is a valid combination).';

  // Parse through the schema so the documented defaults apply: a configuration without an explicit
  // evidence.unit block still resolves to the default block, and that block is what the evidence
  // command will use.
  let unit: UnitEvidenceConfig;
  let hasUnitBlock = false;
  try {
    const config = parseConfigJson(raw, configPath);
    unit = config.evidence.unit;
    const parsedJson = JSON.parse(raw) as { evidence?: { unit?: unknown } };
    hasUnitBlock = isPlainRecord(parsedJson.evidence?.unit);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'unit-evidence',
      name: 'Unit-test evidence (evidence.unit)',
      status: 'warn',
      summary: `Unable to evaluate unit evidence: ${message}`,
      remediation,
      details: { path: DEFAULT_CONFIG_FILENAME, error: message },
    };
  }

  const runner = unit.runner;
  const reportFormat = unit.reportFormat;
  const reportCommand =
    unit.reportCommand !== undefined && unit.reportCommand.trim().length > 0
      ? unit.reportCommand
      : undefined;
  const coverageFormat = unit.coverageFormat;

  const problems: string[] = [];
  if (!PARSEABLE_UNIT_REPORT_FORMATS.has(reportFormat)) {
    problems.push(`reportFormat "${reportFormat}" is not machine-parseable`);
  }
  if (!SUPPORTED_UNIT_RUNNERS.has(runner) && runner !== 'custom') {
    problems.push(`runner "${runner}" is not a known unit-test runner`);
  }
  if (reportCommand === undefined) {
    problems.push('reportCommand is missing');
  }
  if (coverageFormat === 'none') {
    problems.push('coverageFormat is "none" (no coverage evidence)');
  }

  const details: Record<string, unknown> = {
    path: DEFAULT_CONFIG_FILENAME,
    hasUnitBlock,
    runner,
    reportFormat,
    reportCommand: reportCommand ?? null,
    coverageFormat,
    coverageThresholds: unit.coverageThresholds,
  };

  if (problems.length === 0) {
    return {
      id: 'unit-evidence',
      name: 'Unit-test evidence (evidence.unit)',
      status: 'pass',
      summary: `evidence.unit is configured (runner=${runner}, reportFormat=${reportFormat}, coverageFormat=${coverageFormat})`,
      details,
    };
  }

  return {
    id: 'unit-evidence',
    name: 'Unit-test evidence (evidence.unit)',
    status: 'warn',
    summary: `evidence.unit is incomplete: ${problems.join('; ')}`,
    remediation,
    details: { ...details, problems },
  };
}

/**
 * The headless runner needs two explicit, distinct models. copilot-deliver ships none, because the
 * available model catalog differs per user, provider and subscription. Mode 1 (the pure VS Code
 * Agent UI) picks the models in the UI and needs no configuration, so this is a warning, never a
 * failure.
 */
export async function checkRunnerModels(cwd: string): Promise<DoctorCheckItem> {
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  if (!(await checkFileExists(configPath))) {
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'skip',
      summary: `Skipped: no ${DEFAULT_CONFIG_FILENAME} in the project`,
      remediation:
        'Mode 1 (VS Code Agent UI) needs no model configuration. Before a headless `copilot-deliver run`, set runner.implementerModel and runner.verifierModel to two distinct models from your local model catalog.',
      details: { path: DEFAULT_CONFIG_FILENAME, exists: false },
    };
  }

  let config: DeliverConfig;
  try {
    config = await loadConfig(cwd);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'warn',
      summary: `Unable to read the runner models: ${message}`,
      remediation: `Fix ${DEFAULT_CONFIG_FILENAME}, then set runner.implementerModel and runner.verifierModel.`,
      details: { path: DEFAULT_CONFIG_FILENAME, error: message },
    };
  }

  const implementer = config.runner.implementerModel.trim();
  const verifier = config.runner.verifierModel.trim();
  const details: Record<string, unknown> = {
    path: DEFAULT_CONFIG_FILENAME,
    implementerModel: implementer,
    verifierModel: verifier,
  };

  if (implementer.length === 0 || verifier.length === 0) {
    const missing = [
      ...(implementer.length === 0 ? ['runner.implementerModel'] : []),
      ...(verifier.length === 0 ? ['runner.verifierModel'] : []),
    ];
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'warn',
      summary: `Headless runs need two explicit models; ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not configured`,
      remediation:
        `Set ${missing.join(' and ')} in ${DEFAULT_CONFIG_FILENAME} to two models that exist in your local model catalog and differ from each other. Mode 1 (VS Code Agent UI) picks the models in the UI and needs no configuration.`,
      details: { ...details, missing },
    };
  }

  if (implementer.toLowerCase() === verifier.toLowerCase()) {
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'warn',
      summary: 'runner.verifierModel must differ from runner.implementerModel for an independent Stage 3 verification',
      remediation: `Choose a different verifier model in ${DEFAULT_CONFIG_FILENAME}; the verifier must not be the implementer model.`,
      details: { ...details, distinct: false },
    };
  }

  return {
    id: 'runner-models',
    name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
    status: 'pass',
    summary: 'Two distinct models are configured for the headless runner',
    details: { ...details, distinct: true },
  };
}
