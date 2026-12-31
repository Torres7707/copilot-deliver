import ts from 'typescript';
import type { AuditFinding } from './index.js';
import {
  getConfigScriptKind,
  getPropertyNameText,
  unwrapAstExpression,
} from './ast-utils.js';
import { getBaseName, parseJsonc } from './jsonc.js';
import { normalizeRepoPath } from './protected-paths.js';

const BROAD_IGNORE_PATTERNS = new Set<string>([
  '**',
  '**/*',
  '*',
  '.',
  '**/*.ts',
  '**/*.tsx',
  '**/*.js',
  '**/*.jsx',
  '**/*.mjs',
  '**/*.cjs',
  '**/*.mts',
  '**/*.cts',
  '*.ts',
  '*.tsx',
  '*.js',
  '*.jsx',
  'src',
  'src/**',
  'src/**/*',
  'tests',
  'tests/**',
  'tests/**/*',
  'test',
  'test/**',
  'test/**/*',
  'packages',
  'packages/**',
  'packages/**/*',
  'apps',
  'apps/**',
  'apps/**/*',
  'lib',
  'lib/**',
  'lib/**/*',
]);

interface EslintConfigSnapshot {
  rules: Map<string, number>;
  ignores: Set<string>;
}

function parseRuleSeverityValue(value: unknown): number | null {
  if (typeof value === 'number') {
    if (value === 0 || value === 1 || value === 2) {
      return value;
    }
    return null;
  }
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'off') {
      return 0;
    }
    if (lower === 'warn') {
      return 1;
    }
    if (lower === 'error') {
      return 2;
    }
    return null;
  }
  if (Array.isArray(value) && value.length > 0) {
    return parseRuleSeverityValue(value[0]);
  }
  return null;
}

function recordRuleSeverity(rules: Map<string, number>, ruleName: string, severity: number): void {
  const existing = rules.get(ruleName);
  if (existing === undefined || severity < existing) {
    rules.set(ruleName, severity);
  }
}

function extractRuleSeverityFromAst(rawExpr: ts.Expression): number | null {
  const expr = unwrapAstExpression(rawExpr);
  if (ts.isStringLiteralLike(expr)) {
    return parseRuleSeverityValue(expr.text);
  }
  if (ts.isNumericLiteral(expr)) {
    return parseRuleSeverityValue(Number.parseInt(expr.text, 10));
  }
  if (ts.isArrayLiteralExpression(expr) && expr.elements.length > 0) {
    const first = expr.elements[0];
    if (first && !ts.isSpreadElement(first)) {
      return extractRuleSeverityFromAst(first);
    }
  }
  return null;
}

function extractEslintSnapshotFromJson(raw: string): EslintConfigSnapshot | null {
  const parsed = parseJsonc(raw);
  if (!parsed) {
    return null;
  }
  const rules = new Map<string, number>();
  const ignores = new Set<string>();

  const collectRules = (candidate: unknown): void => {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return;
    }
    for (const [name, value] of Object.entries(candidate as Record<string, unknown>)) {
      const severity = parseRuleSeverityValue(value);
      if (severity !== null) {
        recordRuleSeverity(rules, name, severity);
      }
    }
  };

  const collectIgnores = (candidate: unknown): void => {
    if (!Array.isArray(candidate)) {
      return;
    }
    for (const item of candidate) {
      if (typeof item === 'string') {
        ignores.add(item.trim());
      }
    }
  };

  collectRules(parsed.rules);
  collectIgnores(parsed.ignorePatterns);
  collectIgnores(parsed.ignores);

  if (Array.isArray(parsed.overrides)) {
    for (const override of parsed.overrides) {
      if (override !== null && typeof override === 'object' && !Array.isArray(override)) {
        collectRules((override as Record<string, unknown>).rules);
      }
    }
  }

  return { rules, ignores };
}

function extractEslintSnapshotFromAst(raw: string, filePath: string): EslintConfigSnapshot {
  const sourceFile = ts.createSourceFile(
    filePath,
    raw,
    ts.ScriptTarget.Latest,
    true,
    getConfigScriptKind(filePath),
  );
  const rules = new Map<string, number>();
  const ignores = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node)) {
      const propName = getPropertyNameText(node.name);
      const init = unwrapAstExpression(node.initializer);

      if (propName === 'rules' && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) {
            continue;
          }
          const ruleName = getPropertyNameText(prop.name);
          if (!ruleName) {
            continue;
          }
          const severity = extractRuleSeverityFromAst(prop.initializer);
          if (severity !== null) {
            recordRuleSeverity(rules, ruleName, severity);
          }
        }
      } else if (
        (propName === 'ignores' || propName === 'ignorePatterns') &&
        ts.isArrayLiteralExpression(init)
      ) {
        for (const element of init.elements) {
          if (!ts.isSpreadElement(element)) {
            const unwrapped = unwrapAstExpression(element);
            if (ts.isStringLiteralLike(unwrapped)) {
              ignores.add(unwrapped.text.trim());
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { rules, ignores };
}

function extractEslintSnapshot(raw: string, filePath: string): EslintConfigSnapshot | null {
  const baseName = getBaseName(filePath).toLowerCase();
  if (baseName === '.eslintrc' || baseName.endsWith('.json')) {
    return extractEslintSnapshotFromJson(raw);
  }
  return extractEslintSnapshotFromAst(raw, filePath);
}

function isBroadIgnorePattern(pattern: string): boolean {
  const normalized = normalizeRepoPath(pattern.trim());
  return BROAD_IGNORE_PATTERNS.has(normalized);
}

export function diffEslintConfig(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (afterContent === null) {
    return [];
  }
  const after = extractEslintSnapshot(afterContent, filePath);
  if (!after) {
    return [];
  }
  const before = beforeContent === null ? null : extractEslintSnapshot(beforeContent, filePath);
  const findings: AuditFinding[] = [];

  if (before !== null) {
    for (const [ruleName, prevSeverity] of before.rules.entries()) {
      if (prevSeverity === 0) {
        continue;
      }
      const nextSeverity = after.rules.get(ruleName);
      if (nextSeverity === undefined) {
        findings.push({
          rule: 'eslint-rule-weakened',
          severity: 'error',
          message: `ESLint rule "${ruleName}" (severity ${prevSeverity}) was removed from "${filePath}".`,
          path: filePath,
          details: { eslintRule: ruleName, before: prevSeverity, after: null },
        });
      } else if (nextSeverity < prevSeverity) {
        findings.push({
          rule: 'eslint-rule-weakened',
          severity: 'error',
          message: `ESLint rule "${ruleName}" in "${filePath}" was weakened from severity ${prevSeverity} to ${nextSeverity}.`,
          path: filePath,
          details: { eslintRule: ruleName, before: prevSeverity, after: nextSeverity },
        });
      }
    }

    for (const [ruleName, nextSeverity] of after.rules.entries()) {
      if (!before.rules.has(ruleName) && nextSeverity === 0) {
        findings.push({
          rule: 'eslint-rule-weakened',
          severity: 'error',
          message: `ESLint rule "${ruleName}" was explicitly disabled ("off") in "${filePath}".`,
          path: filePath,
          details: { eslintRule: ruleName, before: null, after: 0 },
        });
      }
    }
  }

  for (const pattern of after.ignores) {
    if (before !== null && before.ignores.has(pattern)) {
      continue;
    }
    if (isBroadIgnorePattern(pattern)) {
      findings.push({
        rule: 'eslint-ignore-expanded',
        severity: 'error',
        message: `Broad ESLint ignore pattern "${pattern}" was added to "${filePath}".`,
        path: filePath,
        details: { pattern },
      });
    }
  }

  return findings;
}
