import type { AuditFinding } from './index.js';
import { parseJsonc } from './jsonc.js';

const TSCONFIG_STRICTNESS_KEYS = [
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
] as const;

type TsconfigStrictnessKey = (typeof TSCONFIG_STRICTNESS_KEYS)[number];

function readStrictnessFlags(raw: string): Partial<Record<TsconfigStrictnessKey, boolean>> | null {
  const parsed = parseJsonc(raw);
  if (!parsed) {
    return null;
  }
  const compilerOptions = parsed.compilerOptions;
  if (
    compilerOptions === null ||
    typeof compilerOptions !== 'object' ||
    Array.isArray(compilerOptions)
  ) {
    return {};
  }
  const optionsRecord = compilerOptions as Record<string, unknown>;
  const flags: Partial<Record<TsconfigStrictnessKey, boolean>> = {};
  for (const key of TSCONFIG_STRICTNESS_KEYS) {
    const value = optionsRecord[key];
    if (typeof value === 'boolean') {
      flags[key] = value;
    }
  }
  return flags;
}

export function diffTsconfig(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (beforeContent === null) {
    return [];
  }
  const before = readStrictnessFlags(beforeContent);
  if (!before) {
    return [];
  }

  const after = afterContent === null ? {} : readStrictnessFlags(afterContent);
  if (!after) {
    return [];
  }

  const findings: AuditFinding[] = [];
  for (const key of TSCONFIG_STRICTNESS_KEYS) {
    const prev = before[key];
    const next = after[key];

    if (prev === true && next !== true) {
      findings.push({
        rule: 'tsconfig-strictness-relaxed',
        severity: 'error',
        message:
          afterContent === null
            ? `TypeScript config "${filePath}" with "${key}: true" was deleted.`
            : next === false
              ? `TypeScript strictness flag "${key}" in "${filePath}" was relaxed from true to false.`
              : `TypeScript strictness flag "${key}: true" was removed from "${filePath}".`,
        path: filePath,
        details: { key, before: true, after: next ?? null },
      });
    }
  }

  if (before.strict === true && after.strict === true) {
    for (const impliedKey of ['noImplicitAny', 'strictNullChecks'] as const) {
      if (before[impliedKey] !== false && after[impliedKey] === false) {
        findings.push({
          rule: 'tsconfig-strictness-relaxed',
          severity: 'error',
          message: `TypeScript strictness flag "${impliedKey}" was set to false under "strict: true" in "${filePath}".`,
          path: filePath,
          details: { key: impliedKey, before: true, after: false, impliedByStrict: true },
        });
      }
    }
  }

  return findings;
}
