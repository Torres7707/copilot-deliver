import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

export function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    throw err;
  }
}

export async function readFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    if (isEnoent(err)) {
      return null;
    }
    throw err;
  }
}

export async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await rm(filePath, { force: false });
    return true;
  } catch (err) {
    if (isEnoent(err)) {
      return false;
    }
    throw err;
  }
}

export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${randomUUID()}`,
  );
  let handle;
  try {
    handle = await open(tmpPath, 'wx');
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, filePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  try {
    const dirHandle = await open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Directory fsync is not available on every platform; the rename is still atomic.
  }
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export interface QuarantinedRecordInfo {
  markerPath: string;
  originalPath: string;
  quarantinePath: string;
  reason: string;
  quarantinedAt: string;
  metadata?: Record<string, unknown>;
}

export interface QuarantineRecordOptions {
  filePath: string;
  quarantineDir: string;
  markerPath: string;
  reason: string;
  metadata?: Record<string, unknown>;
}

export async function quarantineRecord(
  options: QuarantineRecordOptions,
): Promise<QuarantinedRecordInfo> {
  await mkdir(options.quarantineDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = path.basename(options.filePath, '.json');
  const quarantinePath = path.join(
    options.quarantineDir,
    `${baseName}-${timestamp}-${randomUUID().slice(0, 8)}.json`,
  );
  try {
    await rename(options.filePath, quarantinePath);
  } catch (err) {
    if (!isEnoent(err)) {
      throw err;
    }
  }
  const info: QuarantinedRecordInfo = {
    markerPath: options.markerPath,
    originalPath: options.filePath,
    quarantinePath,
    reason: options.reason,
    quarantinedAt: new Date().toISOString(),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
  await atomicWriteJson(options.markerPath, info);
  return info;
}

export async function readQuarantineMarker(
  markerPath: string,
): Promise<QuarantinedRecordInfo | null> {
  const raw = await readFileIfExists(markerPath);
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
): Promise<QuarantinedRecordInfo[]> {
  let entries: string[];
  try {
    entries = await readdir(quarantineDir);
  } catch (err) {
    if (isEnoent(err)) {
      return [];
    }
    throw err;
  }
  const markers: QuarantinedRecordInfo[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.marker.json')) {
      continue;
    }
    const info = await readQuarantineMarker(path.join(quarantineDir, entry));
    if (info) {
      markers.push(info);
    }
  }
  return markers;
}
