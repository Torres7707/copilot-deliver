import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseSpecMarkdown, type AcceptanceCriterion } from '../core/spec-parser.js';
import { UiProtocolError, type UiPhase } from './protocol.js';
import { Stage0ClearReceiptSchema } from './stage0.js';
import type { UiRunState } from './store-run.js';
import { runGit } from './stage1-snapshot.js';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const STAGE0_CLEAR_PHASES: Partial<Record<UiPhase, true>> = {
  stage1: true,
  stage2: true,
  repair: true,
};

export function assertStage0Clear(run: UiRunState): void {
  if (STAGE0_CLEAR_PHASES[run.phase] !== true) {
    throw new UiProtocolError(`Stage 1 requires Stage 0 clear; current phase is ${run.phase}`, {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
      details: { phase: run.phase },
    });
  }
  const hasClear = run.receiptRefs.some((receipt) => {
    const parsed = Stage0ClearReceiptSchema.safeParse(receipt);
    return parsed.success && parsed.data.status === 'clear';
  });
  if (!hasClear) {
    throw new UiProtocolError('Stage 0 clear receipt is required before Stage 1', {
      reasonCode: 'INVALID_TRANSITION',
      exitCode: 2,
    });
  }
}

export async function verifyBranch(run: UiRunState, repoRoot: string): Promise<void> {
  const branch = (await runGit(repoRoot, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim();
  const expected = run.branchBinding?.branchRef ?? (run.branch ? `refs/heads/${run.branch}` : undefined);
  if (expected !== undefined && branch !== expected) {
    throw new UiProtocolError(`Delivery branch mismatch: expected ${expected}, current ${branch || 'detached'}`, {
      reasonCode: 'BRANCH_MISMATCH',
      exitCode: 2,
    });
  }
  const currentHead = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
  if (run.expectedHead !== undefined && run.expectedHead !== currentHead) {
    throw new UiProtocolError(`HEAD moved: expected ${run.expectedHead}, current ${currentHead}`, {
      reasonCode: 'WORKTREE_MISMATCH',
      exitCode: 2,
    });
  }
}

export async function readSpecAcs(run: UiRunState, repoRoot: string): Promise<AcceptanceCriterion[]> {
  const specPath = run.specPath ?? 'docs/specs/order-export.md';
  const raw = await readFile(path.join(repoRoot, specPath), 'utf8');
  const expected = typeof run.specDigest === 'object' ? run.specDigest.sha256 : run.specDigest;
  if (expected !== undefined && sha256(raw) !== expected.toLowerCase()) {
    throw new UiProtocolError('Spec digest does not match frozen spec bytes', {
      reasonCode: 'SPEC_DRIFT',
      exitCode: 2,
    });
  }
  return parseSpecMarkdown(raw, path.join(repoRoot, specPath)).acceptanceCriteria;
}
