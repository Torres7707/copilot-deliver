import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DoctorCheckItem } from './types.js';

const CODEOWNERS_CANDIDATES = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
const CRITICAL_CODEOWNERS_PATHS: ReadonlyArray<{ label: string; probePath: string }> = [
  { label: '.github/', probePath: '.github/nested/file' },
  { label: 'scripts/verify.sh', probePath: 'scripts/verify.sh' },
  { label: '.copilot-deliver.json', probePath: '.copilot-deliver.json' },
];

interface CodeownersRule {
  pattern: string;
  owners: string[];
}

function escapeRegexChar(char: string): string {
  return char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegexSource(glob: string): string {
  let out = '';
  let index = 0;

  while (index < glob.length) {
    const ch = glob[index] ?? '';
    if (ch === '*') {
      const next = glob[index + 1];
      if (next === '*') {
        const after = glob[index + 2];
        if (after === '/') {
          out += '(?:.*/)?';
          index += 3;
          continue;
        }
        out += '.*';
        index += 2;
        continue;
      }
      out += '[^/]*';
      index += 1;
      continue;
    }

    if (ch === '?') {
      out += '[^/]';
      index += 1;
      continue;
    }

    out += escapeRegexChar(ch);
    index += 1;
  }

  return out;
}

function matchesCodeownersPattern(rawPattern: string, targetPath: string): boolean {
  const normalizedTarget = targetPath.replaceAll('\\', '/').replace(/^\.?\//, '');
  const trimmed = rawPattern.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const directoryOnly = trimmed.endsWith('/');
  const withoutTrailing = directoryOnly ? trimmed.slice(0, -1) : trimmed;
  if (withoutTrailing.length === 0) {
    return false;
  }

  const anchored = withoutTrailing.startsWith('/') || withoutTrailing.includes('/');
  const patternBody = withoutTrailing.startsWith('/') ? withoutTrailing.slice(1) : withoutTrailing;
  const globSource = globToRegexSource(patternBody);

  const prefix = anchored ? '^' : '(?:^|/)';
  const suffix = directoryOnly ? '/.*$' : '(?:/.*)?$';
  const regex = new RegExp(`${prefix}${globSource}${suffix}`);
  return regex.test(normalizedTarget);
}

function parseCodeowners(content: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const tokens = trimmed.split(/\s+/);
    const pattern = tokens[0];
    if (!pattern) {
      continue;
    }

    const owners: string[] = [];
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (!token || token.startsWith('#')) {
        break;
      }
      owners.push(token);
    }
    rules.push({ pattern, owners });
  }

  return rules;
}

function getOwnersForPath(rules: readonly CodeownersRule[], targetPath: string): string[] {
  let activeOwners: string[] = [];
  for (const rule of rules) {
    if (matchesCodeownersPattern(rule.pattern, targetPath)) {
      activeOwners = rule.owners;
    }
  }
  return activeOwners;
}

const PLACEHOLDER_CODEOWNER_PATTERNS: readonly RegExp[] = [
  /^@?<[^>]+>(?:\/.+)?$/,
  /^@your[-_](?:org|handle|username|user|team|name|company|group|maintainers?)(?:\/.*)?$/i,
  /^@my[-_](?:org|team|group|company)(?:\/.*)?$/i,
  /^@(?:org|team|company)[-_]name(?:\/.*)?$/i,
  /^@placeholder(?:[-_a-z0-9]*)?(?:\/.*)?$/i,
  /^@example(?:[-_a-z0-9]*)?(?:\/.*)?$/i,
  /^@(?:changeme|change[-_]me|replace[-_]me|todo|tbd)(?:\/.*)?$/i,
  /^[^\s@]+@example\.(?:com|org|net)$/i,
];

export function isPlaceholderCodeowner(owner: string): boolean {
  const trimmed = owner.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return PLACEHOLDER_CODEOWNER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export async function checkCodeowners(cwd: string): Promise<DoctorCheckItem> {
  let foundRelativePath: string | null = null;
  let content: string | null = null;

  for (const candidate of CODEOWNERS_CANDIDATES) {
    const fullPath = path.join(cwd, candidate);
    try {
      content = await readFile(fullPath, 'utf8');
      foundRelativePath = candidate;
      break;
    } catch {
      // Try next standard CODEOWNERS location.
    }
  }

  if (foundRelativePath === null || content === null) {
    return {
      id: 'codeowners',
      name: 'CODEOWNERS coverage',
      status: 'warn',
      summary: 'No CODEOWNERS file found (.github/CODEOWNERS, CODEOWNERS, or docs/CODEOWNERS)',
      remediation:
        'Run `copilot-deliver init` to scaffold `.github/CODEOWNERS` protecting critical paths.',
      details: {
        checkedPaths: [...CODEOWNERS_CANDIDATES],
        uncoveredPaths: CRITICAL_CODEOWNERS_PATHS.map((entry) => entry.label),
      },
    };
  }

  const rules = parseCodeowners(content);
  const uncoveredPaths: string[] = [];
  for (const critical of CRITICAL_CODEOWNERS_PATHS) {
    if (getOwnersForPath(rules, critical.probePath).length === 0) {
      uncoveredPaths.push(critical.label);
    }
  }

  const placeholderOwners = [
    ...new Set(
      rules
        .flatMap((rule) => rule.owners)
        .filter((owner) => isPlaceholderCodeowner(owner)),
    ),
  ];

  if (uncoveredPaths.length > 0) {
    return {
      id: 'codeowners',
      name: 'CODEOWNERS coverage',
      status: 'warn',
      summary: `${foundRelativePath} is missing coverage for: ${uncoveredPaths.join(', ')}`,
      remediation: `Add owner entries in ${foundRelativePath} for: ${uncoveredPaths.join(', ')} (or run \`copilot-deliver init\`).`,
      details: {
        path: foundRelativePath,
        uncoveredPaths,
        ...(placeholderOwners.length > 0 ? { placeholderOwners } : {}),
      },
    };
  }

  if (placeholderOwners.length > 0) {
    return {
      id: 'codeowners',
      name: 'CODEOWNERS coverage',
      status: 'warn',
      summary: `${foundRelativePath} contains placeholder owner(s): ${placeholderOwners.join(', ')}`,
      remediation: `Replace placeholder owner(s) in ${foundRelativePath} with real GitHub team or maintainer handles (for example @acme/platform).`,
      details: { path: foundRelativePath, uncoveredPaths: [], placeholderOwners },
    };
  }

  return {
    id: 'codeowners',
    name: 'CODEOWNERS coverage',
    status: 'pass',
    summary: `${foundRelativePath} covers all critical paths`,
    details: { path: foundRelativePath, uncoveredPaths: [] },
  };
}
