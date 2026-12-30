import type { DeliverMode, Waiver } from '../core/config.js';
import { NotImplementedError } from '../core/errors.js';
import type { GitClient } from '../core/git.js';

export type AuditSeverity = 'error' | 'warn' | 'info';

export interface AuditOptions {
  cwd?: string;
  base?: string;
  head?: string;
  mode?: DeliverMode;
  configPath?: string;
  git?: GitClient;
  now?: Date;
}

export interface AuditFinding {
  rule: string;
  severity: AuditSeverity;
  message: string;
  path?: string;
  oldPath?: string;
  waived?: boolean;
  waiverId?: string;
  details?: Record<string, unknown>;
}

export interface AuditReport {
  ok: boolean;
  mode: DeliverMode;
  baseRef: string;
  headRef: string;
  mergeBase: string;
  configSource: 'base-ref' | 'working-tree' | 'default';
  activeWaivers: Waiver[];
  expiredWaivers: Waiver[];
  findings: AuditFinding[];
}

export function runAudit(_options?: AuditOptions): Promise<AuditReport> {
  return Promise.reject(
    new NotImplementedError('audit is scheduled for Wave 2 implementation'),
  );
}
