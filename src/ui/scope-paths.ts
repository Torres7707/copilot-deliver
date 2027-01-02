import os from 'node:os';
import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import {
  UI_NAMESPACE,
  assertSafeUiToken,
  assertScopeId,
} from './scope-ids.js';

export function uiStateRoot(repoRoot: string, stateDir: string): string {
  return path.resolve(repoRoot, stateDir, UI_NAMESPACE);
}

export function uiScopeDir(repoRoot: string, stateDir: string, scope: string): string {
  return path.join(uiStateRoot(repoRoot, stateDir), assertScopeId(scope));
}

export function uiRunFilePath(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
): string {
  return path.join(
    uiScopeDir(repoRoot, stateDir, scope),
    `${assertSafeUiToken(runId, 'runId')}.json`,
  );
}

export function uiRunOpsDir(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
): string {
  return path.join(
    uiScopeDir(repoRoot, stateDir, scope),
    assertSafeUiToken(runId, 'runId'),
    'ops',
  );
}

export function uiOpFilePath(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
  opId: string,
): string {
  return path.join(
    uiRunOpsDir(repoRoot, stateDir, scope, runId),
    `${assertSafeUiToken(opId, 'opId')}.json`,
  );
}

export function uiLockPath(gitDir: string): string {
  return path.join(
    path.resolve(gitDir),
    'copilot-deliver',
    UI_NAMESPACE,
    'worktree.lock',
  );
}

export function uiDraftDir(repoRoot: string, stateDir: string, draftId: string): string {
  return path.join(
    uiStateRoot(repoRoot, stateDir),
    'drafts',
    assertSafeUiToken(draftId, 'draftId'),
  );
}

export function uiDraftSpecPath(repoRoot: string, stateDir: string, draftId: string): string {
  return path.join(uiDraftDir(repoRoot, stateDir, draftId), 'spec.md');
}

export function uiDraftMetaPath(repoRoot: string, stateDir: string, draftId: string): string {
  return path.join(uiDraftDir(repoRoot, stateDir, draftId), 'draft.json');
}

export function uiApprovalPath(
  repoRoot: string,
  stateDir: string,
  approvalId: string,
): string {
  return path.join(
    uiStateRoot(repoRoot, stateDir),
    'approvals',
    `${assertSafeUiToken(approvalId, 'approvalId')}.json`,
  );
}

export function uiQuarantineDir(repoRoot: string, stateDir: string, scope: string): string {
  return path.join(uiStateRoot(repoRoot, stateDir), 'quarantine', assertScopeId(scope));
}

export function uiRunQuarantineMarkerPath(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
): string {
  return path.join(
    uiQuarantineDir(repoRoot, stateDir, scope),
    `run--${assertSafeUiToken(runId, 'runId')}.marker.json`,
  );
}

function encodeMarkerComponent(value: string): string {
  // Length-prefix each component so boundary-delimited tokens can never alias.
  return `${value.length}_${value}`;
}

export function uiOpQuarantineMarkerPath(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
  opId: string,
): string {
  const safeRunId = assertSafeUiToken(runId, 'runId');
  const safeOpId = assertSafeUiToken(opId, 'opId');
  return path.join(
    uiQuarantineDir(repoRoot, stateDir, scope),
    `op--${encodeMarkerComponent(safeRunId)}-${encodeMarkerComponent(safeOpId)}.marker.json`,
  );
}

export function uiEvidenceRoot(repoRoot: string, evidenceOutputDir: string): string {
  return path.resolve(repoRoot, evidenceOutputDir, UI_NAMESPACE);
}

export function uiRoundDir(
  repoRoot: string,
  evidenceOutputDir: string,
  scope: string,
  runId: string,
  round: number,
): string {
  if (!Number.isSafeInteger(round) || round < 1) {
    throw new UiProtocolError(`Invalid round: ${String(round)}`, {
      reasonCode: 'UNSAFE_PATH',
      exitCode: 2,
      details: { round },
    });
  }
  return path.join(
    uiEvidenceRoot(repoRoot, evidenceOutputDir),
    assertScopeId(scope),
    assertSafeUiToken(runId, 'runId'),
    `round-${round}`,
  );
}

export function uiPacketPath(
  repoRoot: string,
  evidenceOutputDir: string,
  scope: string,
  runId: string,
  round: number,
): string {
  return path.join(uiRoundDir(repoRoot, evidenceOutputDir, scope, runId, round), 'packet.json');
}

export function uiReportPath(
  repoRoot: string,
  evidenceOutputDir: string,
  scope: string,
  runId: string,
  round: number,
): string {
  return path.join(uiRoundDir(repoRoot, evidenceOutputDir, scope, runId, round), 'report.md');
}

export function uiAttachmentsDir(
  repoRoot: string,
  evidenceOutputDir: string,
  scope: string,
  runId: string,
  round: number,
): string {
  return path.join(uiRoundDir(repoRoot, evidenceOutputDir, scope, runId, round), 'attachments');
}

export function uiCurrentPointerPath(
  repoRoot: string,
  evidenceOutputDir: string,
  scope: string,
  runId: string,
): string {
  return path.join(
    uiEvidenceRoot(repoRoot, evidenceOutputDir),
    assertScopeId(scope),
    assertSafeUiToken(runId, 'runId'),
    'current.json',
  );
}

export function trustedSpecRegistryPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), '.github', 'copilot-deliver', 'trusted-specs.json');
}

export function uiPrefsPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.copilot-deliver', 'ui-prefs.json');
}
