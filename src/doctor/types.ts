import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { GitHubClient } from '../core/github-client.js';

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
