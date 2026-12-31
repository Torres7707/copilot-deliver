import { normalizeRepoPath } from './protected-paths.js';

export function getBaseName(filePath: string): string {
  const normalized = normalizeRepoPath(filePath);
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
}

export function isTsconfigFile(filePath: string): boolean {
  return /^tsconfig(?:\.[^/]+)?\.json$/i.test(getBaseName(filePath));
}

export function isEslintConfigFile(filePath: string): boolean {
  const baseName = getBaseName(filePath);
  return (
    /^eslint\.config\.[cm]?[jt]s$/i.test(baseName) ||
    /^\.eslintrc(?:\.(?:json|js|cjs|mjs))?$/i.test(baseName)
  );
}

export function isTestRunnerConfigFile(filePath: string): boolean {
  return /^(?:vitest|jest|playwright)\.config\.(?:[cm]?[jt]s|json)$/i.test(getBaseName(filePath));
}

export function isPackageJsonFile(filePath: string): boolean {
  return getBaseName(filePath).toLowerCase() === 'package.json';
}

export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  let withoutComments = '';
  let inString = false;
  let index = 0;

  while (index < raw.length) {
    const ch = raw.charAt(index);
    const next = raw.charAt(index + 1);

    if (inString) {
      withoutComments += ch;
      if (ch === '\\' && index + 1 < raw.length) {
        withoutComments += next;
        index += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      index += 2;
      while (index < raw.length && raw.charAt(index) !== '\n') {
        index += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      index += 2;
      while (index < raw.length && !(raw.charAt(index) === '*' && raw.charAt(index + 1) === '/')) {
        if (raw.charAt(index) === '\n') {
          withoutComments += '\n';
        }
        index += 1;
      }
      index += 2;
      continue;
    }

    withoutComments += ch;
    index += 1;
  }

  let result = '';
  inString = false;
  index = 0;

  while (index < withoutComments.length) {
    const ch = withoutComments.charAt(index);
    const next = withoutComments.charAt(index + 1);

    if (inString) {
      result += ch;
      if (ch === '\\' && index + 1 < withoutComments.length) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      index += 1;
      continue;
    }

    if (ch === ',') {
      let lookAhead = index + 1;
      while (lookAhead < withoutComments.length && /\s/.test(withoutComments.charAt(lookAhead))) {
        lookAhead += 1;
      }
      const follower = withoutComments.charAt(lookAhead);
      if (follower === '}' || follower === ']') {
        index += 1;
        continue;
      }
    }

    result += ch;
    index += 1;
  }

  return result;
}

export function parseJsonc(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
