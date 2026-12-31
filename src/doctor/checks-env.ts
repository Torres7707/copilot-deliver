import path from 'node:path';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { GitHubClient } from '../core/github-client.js';
import type { DoctorCheckItem } from './types.js';

const REQUIRED_NODE_MAJOR = 22;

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

export function isEnoentError(err: unknown): boolean {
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

export function checkNodeVersion(nodeVersion: string): DoctorCheckItem {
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

export async function checkGitCli(runner: CommandRunner, cwd: string): Promise<DoctorCheckItem> {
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

export async function checkVsCodeCli(runner: CommandRunner, cwd: string): Promise<DoctorCheckItem> {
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

export async function checkGhCli(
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

export async function checkCopilotCli(
  runner: CommandRunner,
  cwd: string,
): Promise<DoctorCheckItem> {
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

export async function checkGitRepo(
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
