import type { GitClient } from '../core/git.js';
import type { UiPreflightCheck } from './ui.js';
import { errorMessage } from './ui-checks-common.js';

export async function checkUiBranch(git: GitClient, cwd: string): Promise<UiPreflightCheck> {
  const base = {
    id: 'ui-branch',
    category: 'branch' as const,
    name: 'Delivery branch state',
  };
  let inGitRepo = false;
  try {
    inGitRepo = await git.isGitRepo(cwd);
  } catch {
    inGitRepo = false;
  }
  if (!inGitRepo) {
    return {
      ...base,
      status: 'skip',
      blocking: false,
      summary: 'Skipped branch check: not a git repository.',
      details: { isGitRepo: false },
    };
  }

  let branch: string;
  try {
    branch = (await git.getCurrentBranch(cwd)).trim();
  } catch (err) {
    const message = errorMessage(err);
    return {
      ...base,
      status: 'warn',
      blocking: true,
      summary: `Unable to determine current branch: ${message}`,
      remediation: 'Ensure git HEAD points to a branch (for example `git switch -c feat/<slug>`).',
      downgrade: 'Pause delivery until a branch is checked out; do not guess branch identity.',
      details: { isGitRepo: true, branch: null, detached: false, error: message },
    };
  }
  if (branch.length === 0 || branch === 'HEAD') {
    return {
      ...base,
      status: 'warn',
      blocking: true,
      summary: 'Detached HEAD detected; delivery pauses until a branch is checked out.',
      remediation: 'Create or switch to a branch (`git switch -c feat/<slug>`) before delivery.',
      downgrade: 'Pause instead of binding delivery to a detached HEAD.',
      details: { isGitRepo: true, branch: null, detached: true },
    };
  }

  let headSha: string | null = null;
  try {
    const resolved = (await git.getHeadSha(cwd)).trim();
    headSha = resolved.length > 0 ? resolved : null;
  } catch {
    headSha = null;
  }
  let dirtyLines: string[] = [];
  let statusError: string | undefined;
  try {
    dirtyLines = await git.getStatusPorcelain(cwd);
  } catch (err) {
    statusError = errorMessage(err);
  }
  const baseline = branch === 'main' || branch === 'master';
  const dirty = dirtyLines.length > 0;
  const details: Record<string, unknown> = {
    isGitRepo: true,
    branch,
    detached: false,
    baseline,
    headSha,
    dirty: statusError === undefined ? dirty : null,
    dirtyCount: dirtyLines.length,
    deliveryMode: baseline ? 'create_delivery_branch_after_stage0' : 'continue_in_place',
    ...(statusError !== undefined ? { statusError } : {}),
  };
  if (statusError !== undefined) {
    return {
      ...base,
      status: 'warn',
      blocking: false,
      summary: `Unable to inspect working tree status on ${branch}: ${statusError}`,
      remediation: 'Check `git status` before delivery; commit or stash existing changes.',
      downgrade: 'Preflight still passes, but commit/finalize will reject unexpected changes.',
      details,
    };
  }
  if (dirty) {
    return {
      ...base,
      status: 'warn',
      blocking: false,
      summary: baseline
        ? `On baseline branch ${branch} with ${dirtyLines.length} uncommitted change(s); a delivery branch is created once after Stage 0 clear.`
        : `On feature branch ${branch} with ${dirtyLines.length} uncommitted change(s); delivery continues in place after Stage 0 clear.`,
      remediation:
        'Commit or stash existing changes before delivery so only the approved whitelist is staged.',
      downgrade:
        'Preflight still passes, but commit/finalize rejects foreign staged files until the tree is clean.',
      details,
    };
  }
  return {
    ...base,
    status: 'pass',
    blocking: false,
    summary: baseline
      ? `On baseline branch ${branch}; a delivery branch is created once after Stage 0 clear.`
      : `On feature branch ${branch}; delivery continues in place after Stage 0 clear.`,
    details,
  };
}
