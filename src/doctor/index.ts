import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CONFIG_FILENAME,
  type DeliverConfig,
  loadConfig,
  parseConfigJson,
  type UnitEvidenceConfig,
} from '../core/config.js';
import { type CommandRunner, NodeCommandRunner } from '../core/exec.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { GhCliGitHubClient, type GitHubClient } from '../core/github-client.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'skip';
export type DoctorModeId = 'vscode-ui' | 'vscode-agent' | 'copilot-cli';

export interface DoctorModeReadiness {
  id: DoctorModeId;
  label: string;
  ready: boolean;
  summary: string;
  missingChecks: string[];
}

export interface DoctorOptions {
  cwd?: string;
  commandRunner?: CommandRunner;
  git?: GitClient;
  github?: GitHubClient;
  nodeVersion?: string;
  nodeExecPath?: string;
  platform?: NodeJS.Platform;
  strict?: boolean;
}

export interface DoctorCheckItem {
  id: string;
  name: string;
  status: DoctorCheckStatus;
  summary: string;
  remediation?: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  cwd: string;
  checks: DoctorCheckItem[];
  modes: DoctorModeReadiness[];
  summary: {
    pass: number;
    warn: number;
    fail: number;
    skip: number;
  };
}

const REQUIRED_NODE_MAJOR = 22;
const CODEOWNERS_CANDIDATES = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
const CRITICAL_CODEOWNERS_PATHS: ReadonlyArray<{ label: string; probePath: string }> = [
  { label: '.github/', probePath: '.github/nested/file' },
  { label: 'scripts/verify.sh', probePath: 'scripts/verify.sh' },
  { label: '.copilot-deliver.json', probePath: '.copilot-deliver.json' },
];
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

interface CodeownersRule {
  pattern: string;
  owners: string[];
}

function firstLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ?? '';
}

function parseNodeMajor(nodeVersion: string): number | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(nodeVersion.trim());
  if (!match || !match[1]) {
    return null;
  }
  const major = Number.parseInt(match[1], 10);
  return Number.isNaN(major) ? null : major;
}

function escapeRegexChar(char: string): string {
  return char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegexSource(glob: string): string {
  let out = '';
  let index = 0;

  while (index < glob.length) {
    const ch = glob[index] ?? '';
    if (ch === '*') {
      const next = glob[index + 1];
      if (next === '*') {
        const after = glob[index + 2];
        if (after === '/') {
          out += '(?:.*/)?';
          index += 3;
          continue;
        }
        out += '.*';
        index += 2;
        continue;
      }
      out += '[^/]*';
      index += 1;
      continue;
    }

    if (ch === '?') {
      out += '[^/]';
      index += 1;
      continue;
    }

    out += escapeRegexChar(ch);
    index += 1;
  }

  return out;
}

function matchesCodeownersPattern(rawPattern: string, targetPath: string): boolean {
  const normalizedTarget = targetPath.replaceAll('\\', '/').replace(/^\.?\//, '');
  const trimmed = rawPattern.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const directoryOnly = trimmed.endsWith('/');
  const withoutTrailing = directoryOnly ? trimmed.slice(0, -1) : trimmed;
  if (withoutTrailing.length === 0) {
    return false;
  }

  const anchored = withoutTrailing.startsWith('/') || withoutTrailing.includes('/');
  const patternBody = withoutTrailing.startsWith('/') ? withoutTrailing.slice(1) : withoutTrailing;
  const globSource = globToRegexSource(patternBody);

  const prefix = anchored ? '^' : '(?:^|/)';
  const suffix = directoryOnly ? '/.*$' : '(?:/.*)?$';
  const regex = new RegExp(`${prefix}${globSource}${suffix}`);
  return regex.test(normalizedTarget);
}

function parseCodeowners(content: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const tokens = trimmed.split(/\s+/);
    const pattern = tokens[0];
    if (!pattern) {
      continue;
    }

    const owners: string[] = [];
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (!token || token.startsWith('#')) {
        break;
      }
      owners.push(token);
    }
    rules.push({ pattern, owners });
  }

  return rules;
}

function getOwnersForPath(rules: readonly CodeownersRule[], targetPath: string): string[] {
  let activeOwners: string[] = [];
  for (const rule of rules) {
    if (matchesCodeownersPattern(rule.pattern, targetPath)) {
      activeOwners = rule.owners;
    }
  }
  return activeOwners;
}

async function checkFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isEnoentError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  if ('code' in err && err.code === 'ENOENT') {
    return true;
  }
  if ('cause' in err) {
    return isEnoentError(err.cause);
  }
  return false;
}

function checkNodeVersion(nodeVersion: string): DoctorCheckItem {
  const major = parseNodeMajor(nodeVersion);
  const details = { version: nodeVersion, major, requiredMajor: REQUIRED_NODE_MAJOR };

  if (major !== null && major >= REQUIRED_NODE_MAJOR) {
    return {
      id: 'node-version',
      name: 'Node.js version',
      status: 'pass',
      summary: `Node.js ${nodeVersion} meets requirement (>= ${REQUIRED_NODE_MAJOR})`,
      details,
    };
  }

  return {
    id: 'node-version',
    name: 'Node.js version',
    status: 'fail',
    summary: `Node.js ${nodeVersion} does not meet requirement (>= ${REQUIRED_NODE_MAJOR})`,
    remediation: `Upgrade Node.js to version ${REQUIRED_NODE_MAJOR} or newer (e.g. via nvm, fnm, volta, or https://nodejs.org/).`,
    details,
  };
}

async function checkGitCli(runner: CommandRunner, cwd: string): Promise<DoctorCheckItem> {
  const result = await runner.run('git', ['--version'], { cwd });
  const versionLine = firstLine(result.stdout);

  if (result.exitCode === 0) {
    return {
      id: 'git',
      name: 'Git CLI',
      status: 'pass',
      summary: versionLine || 'git CLI is available',
      details: { version: versionLine || undefined, exitCode: result.exitCode },
    };
  }

  return {
    id: 'git',
    name: 'Git CLI',
    status: 'fail',
    summary: 'git CLI is not available on PATH',
    remediation: 'Install Git (https://git-scm.com/downloads) and ensure `git` is on PATH.',
    details: { exitCode: result.exitCode, stderr: result.stderr.trim() || undefined },
  };
}

async function checkVsCodeCli(runner: CommandRunner, cwd: string): Promise<DoctorCheckItem> {
  const versionResult = await runner.run('code', ['--version'], { cwd });
  if (versionResult.exitCode !== 0) {
    return {
      id: 'vscode-cli',
      name: 'VS Code CLI (code)',
      status: 'warn',
      summary:
        'VS Code CLI (code) is not available on PATH (required for vscode-agent auto-runner; vscode-ui mode still works)',
      remediation:
        'Open VS Code and run "Shell Command: Install \'code\' command in PATH" from the Command Palette to enable vscode-agent auto-runner.',
      details: {
        exitCode: versionResult.exitCode,
        stderr: versionResult.stderr.trim() || undefined,
      },
    };
  }

  const versionLine = firstLine(versionResult.stdout);
  const helpResult = await runner.run('code', ['chat', '--help'], { cwd });
  const supportsMode = helpResult.exitCode === 0 && helpResult.stdout.includes('--mode');

  if (supportsMode) {
    return {
      id: 'vscode-cli',
      name: 'VS Code CLI (code)',
      status: 'pass',
      summary: `${versionLine || 'VS Code'} supports \`code chat --mode\``,
      details: { version: versionLine || undefined, supportsChatMode: true },
    };
  }

  return {
    id: 'vscode-cli',
    name: 'VS Code CLI (code)',
    status: 'warn',
    summary: `${versionLine || 'VS Code'} does not advertise \`code chat --mode\` (vscode-ui mode still works)`,
    remediation:
      'Upgrade Visual Studio Code to a version whose `code chat --help` supports `--mode`, or use pure VS Code Agent UI mode (`/deliver`).',
    details: {
      version: versionLine || undefined,
      supportsChatMode: false,
      chatHelpExitCode: helpResult.exitCode,
    },
  };
}

async function checkGhCli(
  runner: CommandRunner,
  github: GitHubClient,
  cwd: string,
): Promise<{ item: DoctorCheckItem; authenticated: boolean }> {
  const result = await runner.run('gh', ['--version'], { cwd });
  const versionLine = firstLine(result.stdout);

  if (result.exitCode !== 0) {
    return {
      authenticated: false,
      item: {
        id: 'gh',
        name: 'GitHub CLI (gh)',
        status: 'fail',
        summary: 'GitHub CLI (gh) is not available on PATH',
        remediation: 'Install GitHub CLI (https://cli.github.com/) and run `gh auth login`.',
        details: { exitCode: result.exitCode, stderr: result.stderr.trim() || undefined },
      },
    };
  }

  let authenticated = false;
  try {
    authenticated = await github.isAuthenticated(cwd);
  } catch {
    authenticated = false;
  }

  if (authenticated) {
    return {
      authenticated: true,
      item: {
        id: 'gh',
        name: 'GitHub CLI (gh)',
        status: 'pass',
        summary: `${versionLine || 'gh CLI'} installed and authenticated`,
        details: { version: versionLine || undefined, authenticated: true },
      },
    };
  }

  return {
    authenticated: false,
    item: {
      id: 'gh',
      name: 'GitHub CLI (gh)',
      status: 'warn',
      summary: `${versionLine || 'gh CLI'} installed but not authenticated`,
      remediation: 'Run `gh auth login` to authenticate with GitHub.',
      details: { version: versionLine || undefined, authenticated: false },
    },
  };
}

async function checkCopilotCli(runner: CommandRunner, cwd: string): Promise<DoctorCheckItem> {
  const result = await runner.run('copilot', ['--version'], { cwd });
  const versionLine = firstLine(result.stdout);

  if (result.exitCode === 0) {
    return {
      id: 'copilot-cli',
      name: 'GitHub Copilot CLI (optional)',
      status: 'pass',
      summary: `${versionLine || 'copilot CLI'} available (optional secondary driver)`,
      details: { version: versionLine || undefined, optional: true, exitCode: result.exitCode },
    };
  }

  return {
    id: 'copilot-cli',
    name: 'GitHub Copilot CLI (optional)',
    status: 'skip',
    summary:
      'Optional GitHub Copilot CLI (copilot) is not installed; primary workflows use vscode-ui or vscode-agent',
    details: {
      optional: true,
      exitCode: result.exitCode,
      stderr: result.stderr.trim() || undefined,
    },
  };
}

async function checkGitRepo(
  git: GitClient,
  cwd: string,
): Promise<{ item: DoctorCheckItem; inGitRepo: boolean }> {
  let inGitRepo = false;
  try {
    inGitRepo = await git.isGitRepo(cwd);
  } catch {
    inGitRepo = false;
  }

  if (inGitRepo) {
    return {
      inGitRepo: true,
      item: {
        id: 'git-repo',
        name: 'Git repository',
        status: 'pass',
        summary: 'Current directory is inside a git repository',
        details: { isGitRepo: true },
      },
    };
  }

  return {
    inGitRepo: false,
    item: {
      id: 'git-repo',
      name: 'Git repository',
      status: 'warn',
      summary: 'Current directory is not a git repository',
      remediation: 'Run `git init` to initialize a git repository.',
      details: { isGitRepo: false },
    },
  };
}

async function checkVsCodeHooks(cwd: string): Promise<DoctorCheckItem> {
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

async function checkVsCodeUiAssets(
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

async function checkBranchProtection(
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

const PLACEHOLDER_CODEOWNER_PATTERNS: readonly RegExp[] = [
  /^@?<[^>]+>(?:\/.+)?$/,
  /^@your[-_](?:org|handle|username|user|team|name|company|group|maintainers?)(?:\/.*)?$/i,
  /^@my[-_](?:org|team|group|company)(?:\/.*)?$/i,
  /^@(?:org|team|company)[-_]name(?:\/.*)?$/i,
  /^@placeholder(?:[-_a-z0-9]*)?(?:\/.*)?$/i,
  /^@example(?:[-_a-z0-9]*)?(?:\/.*)?$/i,
  /^@(?:changeme|change[-_]me|replace[-_]me|todo|tbd)(?:\/.*)?$/i,
  /^[^\s@]+@example\.(?:com|org|net)$/i,
];

export function isPlaceholderCodeowner(owner: string): boolean {
  const trimmed = owner.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return PLACEHOLDER_CODEOWNER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

async function checkCodeowners(cwd: string): Promise<DoctorCheckItem> {
  let foundRelativePath: string | null = null;
  let content: string | null = null;

  for (const candidate of CODEOWNERS_CANDIDATES) {
    const fullPath = path.join(cwd, candidate);
    try {
      content = await readFile(fullPath, 'utf8');
      foundRelativePath = candidate;
      break;
    } catch {
      // Try next standard CODEOWNERS location.
    }
  }

  if (foundRelativePath === null || content === null) {
    return {
      id: 'codeowners',
      name: 'CODEOWNERS coverage',
      status: 'warn',
      summary: 'No CODEOWNERS file found (.github/CODEOWNERS, CODEOWNERS, or docs/CODEOWNERS)',
      remediation:
        'Run `copilot-deliver init` to scaffold `.github/CODEOWNERS` protecting critical paths.',
      details: {
        checkedPaths: [...CODEOWNERS_CANDIDATES],
        uncoveredPaths: CRITICAL_CODEOWNERS_PATHS.map((entry) => entry.label),
      },
    };
  }

  const rules = parseCodeowners(content);
  const uncoveredPaths: string[] = [];
  for (const critical of CRITICAL_CODEOWNERS_PATHS) {
    if (getOwnersForPath(rules, critical.probePath).length === 0) {
      uncoveredPaths.push(critical.label);
    }
  }

  const placeholderOwners = [
    ...new Set(
      rules
        .flatMap((rule) => rule.owners)
        .filter((owner) => isPlaceholderCodeowner(owner)),
    ),
  ];

  if (uncoveredPaths.length > 0) {
    return {
      id: 'codeowners',
      name: 'CODEOWNERS coverage',
      status: 'warn',
      summary: `${foundRelativePath} is missing coverage for: ${uncoveredPaths.join(', ')}`,
      remediation: `Add owner entries in ${foundRelativePath} for: ${uncoveredPaths.join(', ')} (or run \`copilot-deliver init\`).`,
      details: {
        path: foundRelativePath,
        uncoveredPaths,
        ...(placeholderOwners.length > 0 ? { placeholderOwners } : {}),
      },
    };
  }

  if (placeholderOwners.length > 0) {
    return {
      id: 'codeowners',
      name: 'CODEOWNERS coverage',
      status: 'warn',
      summary: `${foundRelativePath} contains placeholder owner(s): ${placeholderOwners.join(', ')}`,
      remediation: `Replace placeholder owner(s) in ${foundRelativePath} with real GitHub team or maintainer handles (for example @acme/platform).`,
      details: { path: foundRelativePath, uncoveredPaths: [], placeholderOwners },
    };
  }

  return {
    id: 'codeowners',
    name: 'CODEOWNERS coverage',
    status: 'pass',
    summary: `${foundRelativePath} covers all critical paths`,
    details: { path: foundRelativePath, uncoveredPaths: [] },
  };
}

async function checkConfig(cwd: string): Promise<DoctorCheckItem> {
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

async function checkUnitEvidence(cwd: string): Promise<DoctorCheckItem> {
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

/**
 * The headless runner needs two explicit, distinct models. copilot-deliver ships none, because the
 * available model catalog differs per user, provider and subscription. Mode 1 (the pure VS Code
 * Agent UI) picks the models in the UI and needs no configuration, so this is a warning, never a
 * failure.
 */
async function checkRunnerModels(cwd: string): Promise<DoctorCheckItem> {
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
export const STANDARD_POSIX_NODE_DIRS: readonly string[] = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
];
const STANDARD_POSIX_NODE_DIR_SET: ReadonlySet<string> = new Set(STANDARD_POSIX_NODE_DIRS);

function detectNodeVersionManager(normalizedPosixPath: string): string | undefined {
  const segments = normalizedPosixPath.toLowerCase().split('/');
  for (const segment of segments) {
    if (segment === 'fnm_multishells' || segment === '.fnm' || segment === 'fnm') {
      return 'fnm';
    }
    if (segment === '.nvm' || segment === 'nvm') {
      return 'nvm';
    }
    if (segment === '.volta' || segment === 'volta') {
      return 'volta';
    }
    if (segment === '.asdf' || segment === 'asdf') {
      return 'asdf';
    }
    if (segment === '.mise' || segment === 'mise') {
      return 'mise';
    }
  }
  return undefined;
}

export function checkNodePath(
  nodeExecPath: string,
  platform: NodeJS.Platform = process.platform,
): DoctorCheckItem {
  if (platform === 'win32') {
    return {
      id: 'node-path',
      name: 'Node.js PATH visibility (GUI hooks)',
      status: 'skip',
      summary: 'Skipped POSIX GUI PATH check on Windows',
      details: { execPath: nodeExecPath, platform, skippedReason: 'non-POSIX platform' },
    };
  }

  const trimmed = nodeExecPath.trim();
  const isAbsolutePosix = trimmed.startsWith('/');
  const normalized = isAbsolutePosix ? path.posix.normalize(trimmed) : trimmed;
  const nodeDir = isAbsolutePosix ? path.posix.dirname(normalized) : '';

  if (isAbsolutePosix && STANDARD_POSIX_NODE_DIR_SET.has(nodeDir)) {
    return {
      id: 'node-path',
      name: 'Node.js PATH visibility (GUI hooks)',
      status: 'pass',
      summary: `Node.js binary (${normalized}) is in standard POSIX system directory ${nodeDir}`,
      details: {
        execPath: normalized,
        dir: nodeDir,
        platform,
        standardPosixDir: true,
      },
    };
  }

  const versionManager = isAbsolutePosix ? detectNodeVersionManager(normalized) : undefined;
  const locationLabel = nodeDir || trimmed || 'unknown';
  return {
    id: 'node-path',
    name: 'Node.js PATH visibility (GUI hooks)',
    status: 'warn',
    summary: `Resolved Node.js binary (${locationLabel}) is outside standard POSIX system directories; launching VS Code from a GUI launcher (Dock/Spotlight) without shell PATH inheritance can cause .github/hooks/hooks.json (preToolUse/stop) to exit 127 (node: not found) — launch \`code <repo>\` from a shell or expose a stable \`node\` symlink`,
    remediation:
      'Launch VS Code from a shell with node on PATH (`code <repo>`), or expose a stable `node` symlink in a standard system directory such as `/usr/local/bin/node` or `/opt/homebrew/bin/node`.',
    details: {
      execPath: normalized,
      dir: nodeDir || null,
      platform,
      standardPosixDir: false,
      standardDirs: [...STANDARD_POSIX_NODE_DIRS],
      ...(versionManager ? { versionManager } : {}),
    },
  };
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
