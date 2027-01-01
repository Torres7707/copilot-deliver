import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG_FILENAME } from '../../src/core/config.js';
import type { CommandResult, CommandRunner } from '../../src/core/exec.js';
import type { GitClient } from '../../src/core/git.js';
import type {
  DoctorReport,
  UiPreflightCheck,
  UiPreflightReport,
} from '../../src/doctor/index.js';

const tempDirs: string[] = [];

export async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-doctor-ui-')));
  tempDirs.push(dir);
  return dir;
}

export async function cleanupTempDirs(): Promise<void> {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export function hooksPayload(events: Record<string, unknown>): string {
  return JSON.stringify({ version: 1, hooks: events }, null, 2);
}

export const DEFAULT_HOOKS = hooksPayload({
  preToolUse: [{ type: 'command', command: 'copilot-deliver hook-pre-tool' }],
  agentStop: [{ type: 'command', command: 'copilot-deliver hook-stop' }],
});

export const DEFAULT_SETTINGS = JSON.stringify({ 'chat.agentHost.handoffs.enabled': true }, null, 2);

export const DEFAULT_CONFIG = JSON.stringify(
  {
    version: 1,
    mode: 'enforce',
    commands: { test: 'vitest run' },
    evidence: {
      outputDir: '.copilot-deliver/evidence',
      viewports: ['1440x900', '390x844'],
      requireAxe: true,
      playwrightReportPath: '.copilot-deliver/evidence/playwright-raw.json',
      axeReportPath: '.copilot-deliver/evidence/axe.json',
      unit: {
        runner: 'vitest',
        reportFormat: 'jest-json',
        reportCommand: 'vitest run --reporter=json',
        coverageFormat: 'istanbul-json-summary',
      },
    },
  },
  null,
  2,
);

export const DEFAULT_PACKAGE_JSON = JSON.stringify(
  {
    name: 'ui-preflight-fixture',
    scripts: { test: 'vitest run' },
    devDependencies: { '@playwright/test': '^1.50.0' },
  },
  null,
  2,
);

export async function writeProjectFile(
  cwd: string,
  relPath: string,
  content: string,
): Promise<void> {
  const fullPath = path.join(cwd, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, 'utf8');
}

export async function makeUiProject(): Promise<string> {
  const cwd = await makeTempDir();
  await writeProjectFile(cwd, '.github/agents/deliver.agent.md', '---\nname: deliver\n---\n');
  await writeProjectFile(
    cwd,
    '.github/agents/deliver-verifier.agent.md',
    '---\nname: deliver-verifier\ntools: [read, search]\n---\n',
  );
  await writeProjectFile(cwd, '.github/prompts/deliver.prompt.md', '---\nagent: deliver\n---\n');
  await writeProjectFile(
    cwd,
    '.github/skills/deliver/SKILL.md',
    '---\nname: deliver\ndescription: Run the delivery workflow.\n---\n',
  );
  await writeProjectFile(
    cwd,
    '.github/skills/grill-spec/SKILL.md',
    '---\nname: grill-spec\ndescription: Interview and draft a frozen spec.\n---\n',
  );
  await writeProjectFile(cwd, '.github/hooks/hooks.json', DEFAULT_HOOKS);
  await writeProjectFile(cwd, '.vscode/settings.json', DEFAULT_SETTINGS);
  await writeProjectFile(cwd, DEFAULT_CONFIG_FILENAME, DEFAULT_CONFIG);
  await writeProjectFile(cwd, 'package.json', DEFAULT_PACKAGE_JSON);
  return cwd;
}

export function makeUiFakeGit(overrides: Partial<GitClient> = {}): GitClient {
  return {
    isGitRepo: async () => true,
    getRepoRoot: async (cwd) => cwd,
    getCurrentBranch: async () => 'feat/order-export',
    getHeadSha: async () => 'a'.repeat(40),
    resolveRef: async () => null,
    getMergeBase: async () => '0'.repeat(40),
    getDiffNameStatus: async () => [],
    getDiffWorkingTreeNameStatus: async () => [],
    listUntrackedFiles: async () => [],
    listIgnoredFiles: async () => [],
    getFileAtRef: async () => null,
    getDiffPatch: async () => '',
    getStatusPorcelain: async () => [],
    worktreeAdd: async () => undefined,
    worktreeRemove: async () => undefined,
    worktreeList: async () => [],
    addAllAndCommit: async () => '0'.repeat(40),
    pushBranch: async () => undefined,
    getRemoteUrl: async () => null,
    ...overrides,
  };
}

export function makeDoctorFakeRunner(): CommandRunner {
  const run = async (cmd: string, args: string[]): Promise<CommandResult> => {
    const stdout =
      cmd === 'git'
        ? 'git version 2.47.0\n'
        : cmd === 'gh'
          ? 'gh version 2.65.0\n'
          : cmd === 'code'
            ? args[0] === 'chat'
              ? 'Usage: code chat [options] [prompt]\n  -m --mode <mode>\n'
              : '1.151.1\n'
            : cmd === 'copilot'
              ? 'copilot 1.0.0\n'
              : '';
    return { command: cmd, args: [...args], stdout, stderr: '', exitCode: 0, durationMs: 1 };
  };
  return {
    run,
    async runShell(command): Promise<CommandResult> {
      return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
    },
  };
}

export function getCheck(report: UiPreflightReport, id: string): UiPreflightCheck {
  const check = report.staticReadiness.checks.find((item) => item.id === id);
  if (!check) {
    throw new Error(`Expected UI preflight check "${id}"`);
  }
  return check;
}

export function getDoctorCheck(report: DoctorReport, id: string) {
  const check = report.checks.find((item) => item.id === id);
  if (!check) {
    throw new Error(`Expected doctor check "${id}"`);
  }
  return check;
}
