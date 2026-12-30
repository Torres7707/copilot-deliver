import type { ContractType, PackageManager } from '../core/config.js';
import { NotImplementedError } from '../core/errors.js';
import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';

export type InitActionType = 'create' | 'update' | 'skip' | 'conflict';

export interface InitOptions {
  cwd: string;
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
  contractType?: ContractType;
  commandRunner?: CommandRunner;
  git?: GitClient;
}

export interface InitFileAction {
  path: string;
  action: InitActionType;
  reason: string;
  content?: string;
}

export interface InitPlan {
  cwd: string;
  hasPackageJson: boolean;
  packageManager?: PackageManager;
  contractType: ContractType;
  actions: InitFileAction[];
  warnings: string[];
}

export interface InitResult {
  ok: boolean;
  dryRun: boolean;
  plan: InitPlan;
  writtenFiles: string[];
  skippedFiles: string[];
}

export function planInit(_options: InitOptions): Promise<InitPlan> {
  return Promise.reject(
    new NotImplementedError('init is scheduled for Wave 2 implementation'),
  );
}

export function runInit(_options: InitOptions): Promise<InitResult> {
  return Promise.reject(
    new NotImplementedError('init is scheduled for Wave 2 implementation'),
  );
}
