import { NotImplementedError } from '../core/errors.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { GitHubClient } from '../core/github-client.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface DoctorOptions {
  cwd?: string;
  commandRunner?: CommandRunner;
  git?: GitClient;
  github?: GitHubClient;
  nodeVersion?: string;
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
  summary: {
    pass: number;
    warn: number;
    fail: number;
    skip: number;
  };
}

export function runDoctor(_options?: DoctorOptions): Promise<DoctorReport> {
  return Promise.reject(
    new NotImplementedError('doctor is scheduled for Wave 2 implementation'),
  );
}
