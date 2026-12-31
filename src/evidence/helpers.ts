import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { type DeliverConfig, DEFAULT_CONFIG_FILENAME, loadConfig } from '../core/config.js';
import { ConfigError } from '../core/errors.js';

export function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

export function isContainedWithinRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function loadOptionalEvidenceConfig(
  cwd: string,
  configPath?: string,
): Promise<DeliverConfig | null> {
  if (configPath) {
    return loadConfig(cwd, configPath);
  }
  const defaultPath = path.resolve(cwd, DEFAULT_CONFIG_FILENAME);
  if (!(await isRegularFile(defaultPath))) {
    return null;
  }
  return loadConfig(cwd);
}

export function formatRelativeOrAbsolute(cwd: string, targetPath: string): string {
  const rel = path.relative(cwd, targetPath);
  if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return targetPath;
}

export async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonFile(filePath: string, label: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Unable to read ${label} at ${filePath}: ${message}`, {
      path: filePath,
    }, { cause: err });
  }

  try {
    return JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid JSON in ${label} at ${filePath}: ${message}`, {
      path: filePath,
    }, { cause: err });
  }
}

export function computeSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
