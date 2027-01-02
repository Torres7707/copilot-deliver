import os from 'node:os';
import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import {
  UI_NAMESPACE,
  assertSafeUiToken,
  assertScopeId,
  assertUiFileNameLength,
  uiIdDigest,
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

export interface UiQuarantineMarkerName {
  kind: 'run' | 'op';
  runDigest: string;
  opDigest?: string;
}

const UI_RUN_MARKER_PATTERN = /^run--([0-9a-f]{32})\.marker\.json$/;
const UI_OP_MARKER_PATTERN = /^op--([0-9a-f]{32})--([0-9a-f]{32})\.marker\.json$/;

// Marker names carry digests instead of the raw identifiers: a legal 128-char identifier
// would otherwise push the marker (and its atomic-write temp file) past the 255-byte limit.
export function uiRunQuarantineMarkerPath(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
): string {
  const fileName = assertUiFileNameLength(
    `run--${uiIdDigest(assertSafeUiToken(runId, 'runId'))}.marker.json`,
    'ui quarantine marker name',
  );
  return path.join(uiQuarantineDir(repoRoot, stateDir, scope), fileName);
}

export function uiOpQuarantineMarkerPath(
  repoRoot: string,
  stateDir: string,
  scope: string,
  runId: string,
  opId: string,
): string {
  const runDigest = uiIdDigest(assertSafeUiToken(runId, 'runId'));
  const opDigest = uiIdDigest(assertSafeUiToken(opId, 'opId'));
  const fileName = assertUiFileNameLength(
    `op--${runDigest}--${opDigest}.marker.json`,
    'ui quarantine marker name',
  );
  return path.join(uiQuarantineDir(repoRoot, stateDir, scope), fileName);
}

// Reading a marker name back is the only reliable way to attribute it to a run, so the
// digests are fixed width and the separators are unambiguous.
export function parseUiQuarantineMarkerName(
  name: string,
): UiQuarantineMarkerName | null {
  const runMatch = UI_RUN_MARKER_PATTERN.exec(name);
  if (runMatch?.[1]) {
    return { kind: 'run', runDigest: runMatch[1] };
  }
  const opMatch = UI_OP_MARKER_PATTERN.exec(name);
  if (opMatch?.[1] && opMatch[2]) {
    return { kind: 'op', runDigest: opMatch[1], opDigest: opMatch[2] };
  }
  return null;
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
