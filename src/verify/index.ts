import { NotImplementedError } from '../core/errors.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';

export interface VerifyOptions {
  cwd?: string;
  canary?: boolean;
  canaryFile?: string;
  configPath?: string;
  commandRunner?: CommandRunner;
  git?: GitClient;
  env?: NodeJS.ProcessEnv;
}

export interface VerifyStageResult {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  skipped?: boolean;
  reason?: string;
  stdout?: string;
  stderr?: string;
}

export interface VerifyReport {
  ok: boolean;
  cwd: string;
  stages: VerifyStageResult[];
  canary?: {
    enabled: boolean;
    file?: string;
    caughtFailure: boolean;
    restored: boolean;
    reason?: string;
  };
  testsRun?: number;
}

export function runVerify(_options?: VerifyOptions): Promise<VerifyReport> {
  return Promise.reject(
    new NotImplementedError('verify is scheduled for Wave 2 implementation'),
  );
}
