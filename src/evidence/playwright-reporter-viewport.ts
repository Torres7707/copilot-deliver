import type {
  PlaywrightProjectLike,
  PlaywrightReporterConfigLike,
} from './playwright-reporter-types.js';

export function resolveViewportString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return /^\d+x\d+$/i.test(trimmed) ? trimmed.toLowerCase() : undefined;
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    const width = rec.width;
    const height = rec.height;
    if (
      typeof width === 'number' &&
      typeof height === 'number' &&
      Number.isInteger(width) &&
      Number.isInteger(height) &&
      width > 0 &&
      height > 0
    ) {
      return `${width}x${height}`;
    }
  }
  return undefined;
}

export function buildProjectViewportMap(
  config: PlaywrightReporterConfigLike | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (typeof config !== 'object' || config === null) {
    return map;
  }
  const projects: readonly unknown[] = Array.isArray(config.projects)
    ? config.projects
    : [];
  for (const rawProject of projects) {
    const project: PlaywrightProjectLike | undefined =
      typeof rawProject === 'object' && rawProject !== null
        ? (rawProject as PlaywrightProjectLike)
        : undefined;
    if (project === undefined) {
      continue;
    }
    const name = typeof project.name === 'string' ? project.name.trim() : '';
    if (name.length === 0) {
      continue;
    }
    const use =
      typeof project.use === 'object' && project.use !== null
        ? project.use
        : undefined;
    const viewport =
      resolveViewportString(use?.viewport) ?? resolveViewportString(project.viewport);
    if (viewport !== undefined) {
      map.set(name, viewport);
    }
  }
  return map;
}

export function buildOptionViewportMap(
  overrides?: Record<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!overrides) {
    return map;
  }
  for (const [name, raw] of Object.entries(overrides)) {
    const viewport = resolveViewportString(raw);
    if (name.trim().length > 0 && viewport !== undefined) {
      map.set(name.trim(), viewport);
    }
  }
  return map;
}
