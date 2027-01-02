import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import {
  UI_MAX_FILENAME_BYTES,
  assertUiFileNameLength,
  uiFileNameBytes,
  uiIdDigest,
} from './scope-ids.js';
import { UiProtocolError } from './protocol.js';
import { toUiIoError } from './store-io.js';
import {
  assertSafeRegularFile,
  atomicWriteJson,
  isEnoent,
  isCaseAlias,
  readFileIfExists,
  resolveSafeDirPath,
  type FileAccessOptions,
} from './store-atomic.js';

export interface QuarantinedRecordInfo {
  markerPath: string;
  originalPath: string;
  quarantinePath: string;
  reason: string;
  quarantinedAt: string;
  metadata?: Record<string, unknown>;
}

// The quarantined copy keeps the original base name when it fits, and falls back to a
// digest otherwise so the stored file name can never exceed the filesystem limit.
export function buildQuarantineFileName(
  baseName: string,
  timestamp: string,
  unique: string,
): string {
  const candidate = `${baseName}-${timestamp}-${unique}.json`;
  if (uiFileNameBytes(candidate) <= UI_MAX_FILENAME_BYTES) {
    return candidate;
  }
  return assertUiFileNameLength(
    `${uiIdDigest(baseName)}-${timestamp}-${unique}.json`,
    'ui quarantine file name',
  );
}

export interface QuarantineRecordOptions {
  filePath: string;
  quarantineDir: string;
  markerPath: string;
  reason: string;
  metadata?: Record<string, unknown>;
  rootDir?: string;
}

export async function quarantineRecord(
  options: QuarantineRecordOptions,
): Promise<QuarantinedRecordInfo> {
  let quarantineDir = options.quarantineDir;
  let markerPath = options.markerPath;
  let sourcePath = options.filePath;
  let sourceExists = true;
  if (options.rootDir) {
    const qDir = await resolveSafeDirPath(options.rootDir, options.quarantineDir, {
      create: true,
      label: 'ui quarantine dir',
    });
    const markerParent = await resolveSafeDirPath(
      options.rootDir,
      path.dirname(options.markerPath),
      { create: true, label: 'ui quarantine marker dir' },
    );
    quarantineDir = qDir.path;
    markerPath = path.join(markerParent.path, path.basename(options.markerPath));
    const sourceParent = await resolveSafeDirPath(
      options.rootDir,
      path.dirname(options.filePath),
      { create: false, label: 'ui record dir' },
    );
    if (!sourceParent.exists) {
      sourceExists = false;
    } else {
      sourcePath = path.join(sourceParent.path, path.basename(options.filePath));
      const check = await assertSafeRegularFile(sourcePath, { label: 'ui record' });
      sourceExists = check.exists;
    }
  } else {
    await mkdir(quarantineDir, { recursive: true }).catch((err: unknown) => {
      throw toUiIoError(err, 'create ui quarantine directory', { path: quarantineDir });
    });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = path.basename(options.filePath, '.json');
  const quarantinePath = path.join(
    quarantineDir,
    buildQuarantineFileName(baseName, timestamp, randomUUID().slice(0, 8)),
  );
  const info: QuarantinedRecordInfo = {
    markerPath,
    originalPath: options.filePath,
    quarantinePath,
    reason: options.reason,
    quarantinedAt: new Date().toISOString(),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
  // Publish the blocking marker before moving the record so a crash between the two steps
  // can never make a corrupt record look like "no history".
  await atomicWriteJson(markerPath, info, {
    ...(options.rootDir ? { rootDir: options.rootDir } : {}),
    label: 'ui quarantine marker',
  });
  if (sourceExists) {
    try {
      await rename(sourcePath, quarantinePath);
    } catch (err) {
      if (!isEnoent(err)) {
        throw toUiIoError(err, 'move ui record into quarantine', { path: quarantinePath });
      }
    }
  }
  return info;
}

export async function readQuarantineMarker(
  markerPath: string,
  options?: FileAccessOptions,
): Promise<QuarantinedRecordInfo | null> {
  const raw = await readFileIfExists(markerPath, {
    ...(options?.rootDir ? { rootDir: options.rootDir } : {}),
    label: 'ui quarantine marker',
  });
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<QuarantinedRecordInfo>;
    return {
      markerPath,
      originalPath: typeof parsed.originalPath === 'string' ? parsed.originalPath : '',
      quarantinePath: typeof parsed.quarantinePath === 'string' ? parsed.quarantinePath : '',
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'QUARANTINED_RECORD',
      quarantinedAt:
        typeof parsed.quarantinedAt === 'string' ? parsed.quarantinedAt : '',
      ...(parsed.metadata && typeof parsed.metadata === 'object'
        ? { metadata: parsed.metadata as Record<string, unknown> }
        : {}),
    };
  } catch {
    return {
      markerPath,
      originalPath: '',
      quarantinePath: '',
      reason: 'CORRUPT_QUARANTINE_MARKER',
      quarantinedAt: '',
    };
  }
}

export async function listQuarantineMarkers(
  quarantineDir: string,
  options?: { rootDir?: string },
): Promise<QuarantinedRecordInfo[]> {
  let dir = quarantineDir;
  if (options?.rootDir) {
    const resolved = await resolveSafeDirPath(options.rootDir, quarantineDir, {
      create: false,
      label: 'ui quarantine dir',
    });
    if (!resolved.exists) {
      return [];
    }
    dir = resolved.path;
  }
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if (isEnoent(err)) {
      return [];
    }
    throw toUiIoError(err, 'list ui quarantine markers', { path: dir });
  }
  const markers: QuarantinedRecordInfo[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.marker.json')) {
      continue;
    }
    const info = await readQuarantineMarker(path.join(dir, entry), options);
    if (info) {
      markers.push(info);
    }
  }
  return markers;
}

// Quarantine markers keep the original identifier in metadata. A differently-cased lookup
// must fail closed against that history instead of starting an unrelated alias marker.
export async function findCaseAliasQuarantineMarker(
  quarantineDir: string,
  kind: 'run' | 'op',
  identity: { runId: string; opId?: string },
  options?: { rootDir?: string },
): Promise<QuarantinedRecordInfo | null> {
  const markers = await listQuarantineMarkers(quarantineDir, options);
  for (const marker of markers) {
    if (marker.metadata?.kind !== kind) {
      continue;
    }
    const recordedRunId = marker.metadata.runId;
    if (kind === 'run') {
      if (typeof recordedRunId === 'string' && isCaseAlias(identity.runId, recordedRunId)) {
        return marker;
      }
      continue;
    }
    if (identity.opId === undefined) {
      continue;
    }
    const recordedOpId = marker.metadata.opId;
    if (typeof recordedRunId !== 'string' || typeof recordedOpId !== 'string') {
      continue;
    }
    const runExact = recordedRunId === identity.runId;
    const runAlias = isCaseAlias(identity.runId, recordedRunId);
    const opExact = recordedOpId === identity.opId;
    const opAlias = isCaseAlias(identity.opId, recordedOpId);
    if ((runExact || runAlias) && (opExact || opAlias) && (runAlias || opAlias)) {
      return marker;
    }
  }
  return null;
}

export async function assertRecordNotQuarantined(
  markerPath: string,
  quarantineDir: string,
  kind: 'run' | 'op',
  identity: { runId: string; opId?: string },
  recordLabel: string,
  options?: FileAccessOptions,
): Promise<void> {
  const marker = await readQuarantineMarker(markerPath, options);
  if (marker) {
    throw new UiProtocolError(
      `${recordLabel} ${identity.opId || identity.runId} is quarantined`,
      {
        reasonCode: 'QUARANTINED_RECORD',
        exitCode: 1,
        details: {
          ...(identity.opId ? { opId: identity.opId } : { runId: identity.runId }),
          ...(kind === 'run' ? { scope: identity.runId } : {}),
          marker,
        },
      },
    );
  }
  const aliasMarker = await findCaseAliasQuarantineMarker(quarantineDir, kind, identity, options);
  if (aliasMarker) {
    throw new UiProtocolError(
      `${recordLabel} ${identity.opId || identity.runId} is a case alias of a quarantined record`,
      {
        reasonCode: 'QUARANTINED_RECORD',
        exitCode: 1,
        details: {
          ...(identity.opId ? { opId: identity.opId } : { runId: identity.runId }),
          alias: true,
          marker: aliasMarker,
        },
      },
    );
  }
}
