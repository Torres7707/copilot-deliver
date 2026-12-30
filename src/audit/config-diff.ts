import ts from 'typescript';
import { DEFAULT_COVERAGE_THRESHOLDS } from '../core/config.js';
import type { AuditFinding } from './index.js';
import { normalizeRepoPath } from './protected-paths.js';

const TSCONFIG_STRICTNESS_KEYS = [
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
] as const;

type TsconfigStrictnessKey = (typeof TSCONFIG_STRICTNESS_KEYS)[number];

const CRITICAL_SCRIPTS = [
  'test',
  'test:unit',
  'test:e2e',
  'e2e',
  'lint',
  'typecheck',
  'build',
  'verify',
  'api:gen',
] as const;

const COVERAGE_THRESHOLD_KEYS = new Set<string>(['lines', 'branches', 'functions', 'statements']);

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

function getBaseName(filePath: string): string {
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

function unwrapAstExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (true) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (ts.isAsExpression(current)) {
      current = current.expression;
    } else if (ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else if (ts.isNonNullExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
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

function getConfigScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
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

interface TestRunnerConfigSnapshot {
  retries?: number;
  thresholds: Map<string, number>;
  passWithNoTests?: boolean;
  /** True when the config explicitly sets `coverage.enabled = false`. */
  coverageDisabled: boolean;
}

function extractNumericValueFromAst(rawExpr: ts.Expression): number | undefined {
  const expr = unwrapAstExpression(rawExpr);
  if (ts.isNumericLiteral(expr)) {
    const value = Number(expr.text);
    return Number.isFinite(value) ? value : undefined;
  }
  if (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(expr.operand)
  ) {
    const value = -Number(expr.operand.text);
    return Number.isFinite(value) ? value : undefined;
  }
  if (ts.isConditionalExpression(expr)) {
    const whenTrue = extractNumericValueFromAst(expr.whenTrue);
    const whenFalse = extractNumericValueFromAst(expr.whenFalse);
    if (whenTrue !== undefined && whenFalse !== undefined) {
      return Math.max(whenTrue, whenFalse);
    }
    return whenTrue ?? whenFalse;
  }
  return undefined;
}

function extractBooleanValueFromAst(rawExpr: ts.Expression): boolean | undefined {
  const expr = unwrapAstExpression(rawExpr);
  if (expr.kind === ts.SyntaxKind.TrueKeyword) {
    return true;
  }
  if (expr.kind === ts.SyntaxKind.FalseKeyword) {
    return false;
  }
  return undefined;
}

function collectThresholdsFromObjectAst(
  obj: ts.ObjectLiteralExpression,
  thresholds: Map<string, number>,
  prefix: string,
): void {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      continue;
    }
    const key = getPropertyNameText(prop.name);
    if (!key) {
      continue;
    }
    const value = unwrapAstExpression(prop.initializer);
    if (COVERAGE_THRESHOLD_KEYS.has(key)) {
      const num = extractNumericValueFromAst(value);
      if (num !== undefined) {
        const fullKey = prefix.length > 0 ? `${prefix}.${key}` : key;
        thresholds.set(fullKey, num);
      }
    } else if (ts.isObjectLiteralExpression(value)) {
      const nextPrefix =
        key === 'global' ? prefix : prefix.length > 0 ? `${prefix}.${key}` : key;
      collectThresholdsFromObjectAst(value, thresholds, nextPrefix);
    }
  }
}

function collectThresholdsFromJson(
  obj: Record<string, unknown>,
  thresholds: Map<string, number>,
  prefix: string,
): void {
  for (const [key, value] of Object.entries(obj)) {
    if (COVERAGE_THRESHOLD_KEYS.has(key) && typeof value === 'number' && Number.isFinite(value)) {
      const fullKey = prefix.length > 0 ? `${prefix}.${key}` : key;
      thresholds.set(fullKey, value);
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const nextPrefix =
        key === 'global' ? prefix : prefix.length > 0 ? `${prefix}.${key}` : key;
      collectThresholdsFromJson(value as Record<string, unknown>, thresholds, nextPrefix);
    }
  }
}

function extractTestRunnerSnapshotFromJson(raw: string): TestRunnerConfigSnapshot | null {
  const parsed = parseJsonc(raw);
  if (!parsed) {
    return null;
  }
  const snapshot: TestRunnerConfigSnapshot = { thresholds: new Map(), coverageDisabled: false };

  const visit = (obj: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(obj)) {
      if ((key === 'retries' || key === 'retry') && typeof value === 'number' && Number.isFinite(value)) {
        snapshot.retries = snapshot.retries === undefined ? value : Math.max(snapshot.retries, value);
      } else if (key === 'passWithNoTests' && typeof value === 'boolean') {
        snapshot.passWithNoTests = snapshot.passWithNoTests === true || value;
      } else if (
        (key === 'thresholds' || key === 'coverageThreshold') &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        collectThresholdsFromJson(value as Record<string, unknown>, snapshot.thresholds, '');
      } else if (
        key === 'coverage' &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        const coverageObj = value as Record<string, unknown>;
        if (coverageObj.enabled === false) {
          snapshot.coverageDisabled = true;
        }
        for (const metric of COVERAGE_THRESHOLD_KEYS) {
          const metricValue = coverageObj[metric];
          if (typeof metricValue === 'number' && Number.isFinite(metricValue)) {
            snapshot.thresholds.set(metric, metricValue);
          }
        }
        visit(coverageObj);
      } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        visit(value as Record<string, unknown>);
      }
    }
  };

  visit(parsed);
  return snapshot;
}

function extractTestRunnerSnapshotFromAst(raw: string, filePath: string): TestRunnerConfigSnapshot {
  const sourceFile = ts.createSourceFile(
    filePath,
    raw,
    ts.ScriptTarget.Latest,
    true,
    getConfigScriptKind(filePath),
  );
  const snapshot: TestRunnerConfigSnapshot = { thresholds: new Map(), coverageDisabled: false };

  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node)) {
      const propName = getPropertyNameText(node.name);
      const init = unwrapAstExpression(node.initializer);

      if (propName === 'retries' || propName === 'retry') {
        const num = extractNumericValueFromAst(init);
        if (num !== undefined) {
          snapshot.retries = snapshot.retries === undefined ? num : Math.max(snapshot.retries, num);
        }
      } else if (propName === 'passWithNoTests') {
        const boolVal = extractBooleanValueFromAst(init);
        if (boolVal !== undefined) {
          snapshot.passWithNoTests = snapshot.passWithNoTests === true || boolVal;
        }
      } else if (
        (propName === 'thresholds' || propName === 'coverageThreshold') &&
        ts.isObjectLiteralExpression(init)
      ) {
        collectThresholdsFromObjectAst(init, snapshot.thresholds, '');
      } else if (propName === 'coverage' && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) {
            continue;
          }
          const metric = getPropertyNameText(prop.name);
          if (metric === 'enabled' && extractBooleanValueFromAst(prop.initializer) === false) {
            snapshot.coverageDisabled = true;
            continue;
          }
          if (metric && COVERAGE_THRESHOLD_KEYS.has(metric)) {
            const num = extractNumericValueFromAst(prop.initializer);
            if (num !== undefined) {
              snapshot.thresholds.set(metric, num);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return snapshot;
}

function extractTestRunnerSnapshot(raw: string, filePath: string): TestRunnerConfigSnapshot | null {
  if (filePath.toLowerCase().endsWith('.json')) {
    return extractTestRunnerSnapshotFromJson(raw);
  }
  return extractTestRunnerSnapshotFromAst(raw, filePath);
}

export function diffTestRunnerConfig(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (afterContent === null) {
    return [];
  }
  const after = extractTestRunnerSnapshot(afterContent, filePath);
  if (!after) {
    return [];
  }
  const before = beforeContent === null ? null : extractTestRunnerSnapshot(beforeContent, filePath);
  const findings: AuditFinding[] = [];

  if (before !== null) {
    const beforeRetries = before.retries ?? 0;
    if (after.retries !== undefined && after.retries > beforeRetries) {
      findings.push({
        rule: 'test-retries-increased',
        severity: 'error',
        message: `Test retries in "${filePath}" increased from ${beforeRetries} to ${after.retries}.`,
        path: filePath,
        details: { before: beforeRetries, after: after.retries },
      });
    }

    for (const [key, prevThreshold] of before.thresholds.entries()) {
      const nextThreshold = after.thresholds.get(key);
      if (nextThreshold === undefined) {
        findings.push({
          rule: 'coverage-threshold-lowered',
          severity: 'error',
          message: `Coverage threshold "${key}" (${prevThreshold}) was removed from "${filePath}".`,
          path: filePath,
          details: { metric: key, before: prevThreshold, after: null },
        });
      } else if (nextThreshold < prevThreshold) {
        findings.push({
          rule: 'coverage-threshold-lowered',
          severity: 'error',
          message: `Coverage threshold "${key}" in "${filePath}" was lowered from ${prevThreshold} to ${nextThreshold}.`,
          path: filePath,
          details: { metric: key, before: prevThreshold, after: nextThreshold },
        });
      }
    }
  }

  if (after.coverageDisabled && before?.coverageDisabled !== true) {
    findings.push({
      rule: 'coverage-disabled',
      severity: 'error',
      message: `Coverage was disabled ("coverage.enabled: false") in "${filePath}".`,
      path: filePath,
      details: { before: before?.coverageDisabled ?? false, after: true },
    });
  }

  if (after.passWithNoTests === true && before?.passWithNoTests !== true) {
    findings.push({
      rule: 'pass-with-no-tests-enabled',
      severity: 'error',
      message: `"passWithNoTests: true" was enabled in "${filePath}".`,
      path: filePath,
      details: { before: before?.passWithNoTests ?? null, after: true },
    });
  }

  return findings;
}

const SCRIPT_TAMPER_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '--passWithNoTests', pattern: /--passWithNoTests\b|--pass-with-no-tests\b/i },
  { label: '|| true', pattern: /\|\|\s*(?:true|:|exit\s+0)\b/ },
  { label: '--no-verify', pattern: /--no-verify\b/ },
  { label: 'exit 0', pattern: /(?:^|[;&|]\s*)exit\s+0\b/ },
];

function isNoOpScript(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed === 'true' || trimmed === ':') {
    return true;
  }
  const segments = trimmed
    .split(/&&|;/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return true;
  }
  return segments.every(
    (segment) =>
      segment === 'true' ||
      segment === ':' ||
      /^echo(?:\s|$)/.test(segment) ||
      /^exit\s+0$/.test(segment),
  );
}

function readPackageScripts(raw: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const scripts = (parsed as Record<string, unknown>).scripts;
    if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof value === 'string') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return null;
  }
}

export function diffPackageJson(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (beforeContent === null) {
    return [];
  }
  const beforeScripts = readPackageScripts(beforeContent);
  if (!beforeScripts) {
    return [];
  }
  const afterScripts = afterContent === null ? {} : readPackageScripts(afterContent);
  if (!afterScripts) {
    return [];
  }

  const findings: AuditFinding[] = [];
  for (const scriptName of CRITICAL_SCRIPTS) {
    const beforeCmd = beforeScripts[scriptName];
    if (beforeCmd === undefined) {
      continue;
    }
    const afterCmd = afterScripts[scriptName];
    if (afterCmd === undefined) {
      findings.push({
        rule: 'package-script-tampered',
        severity: 'error',
        message: `Critical script "${scriptName}" was removed from "${filePath}".`,
        path: filePath,
        details: { script: scriptName, before: beforeCmd, after: null, reasons: ['removed'] },
      });
      continue;
    }
    if (beforeCmd === afterCmd) {
      continue;
    }

    const reasons: string[] = [];
    for (const tamperRule of SCRIPT_TAMPER_RULES) {
      if (tamperRule.pattern.test(afterCmd) && !tamperRule.pattern.test(beforeCmd)) {
        reasons.push(tamperRule.label);
      }
    }
    if (isNoOpScript(afterCmd)) {
      reasons.push('no-op');
    }

    if (reasons.length > 0) {
      findings.push({
        rule: 'package-script-tampered',
        severity: 'error',
        message: `Critical script "${scriptName}" in "${filePath}" was tampered with (${reasons.join(', ')}).`,
        path: filePath,
        details: { script: scriptName, before: beforeCmd, after: afterCmd, reasons },
      });
    }
  }

  return findings;
}

function readRecordField(value: unknown, key: string): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const child = (value as Record<string, unknown>)[key];
  if (child === null || typeof child !== 'object' || Array.isArray(child)) {
    return null;
  }
  return child as Record<string, unknown>;
}

function readNumericField(value: Record<string, unknown> | null, key: string): number | undefined {
  if (value === null) {
    return undefined;
  }
  const raw = value[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/**
 * Direction-aware diff of the deliver configuration file (.copilot-deliver.json).
 *
 * Emits anti-cheat findings when the logic-evidence contract is weakened:
 * `evidence.unit.coverageThresholds.lines|branches` lowered or removed,
 * `evidence.unit.coverageFormat` switched to `none`, or `evidence.unit` dropped entirely.
 */
export function diffDeliverConfig(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (beforeContent === null) {
    return [];
  }
  const before = parseJsonc(beforeContent);
  if (!before) {
    return [];
  }
  const beforeUnit = readRecordField(readRecordField(before, 'evidence'), 'unit');

  const after = afterContent === null ? null : parseJsonc(afterContent);
  if (afterContent !== null && after === null) {
    // Unparseable head version: no reliable direction, leave it to the config loader.
    return [];
  }

  const findings: AuditFinding[] = [];
  const afterUnit = after === null ? null : readRecordField(readRecordField(after, 'evidence'), 'unit');

  if (afterUnit === null) {
    if (beforeUnit === null) {
      return findings;
    }
    findings.push({
      rule: 'evidence-coverage-threshold-lowered',
      severity: 'error',
      message: `"evidence.unit" was removed from "${filePath}"; logic acceptance criteria lose their coverage evidence contract.`,
      path: filePath,
      details: { reason: 'unit-removed', before: 'present', after: null },
    });
    return findings;
  }

  const beforeThresholds = readRecordField(beforeUnit, 'coverageThresholds');
  const afterThresholds = readRecordField(afterUnit, 'coverageThresholds');

  // A key that is absent in a configuration is not "unconfigured": the schema default applies.
  // Comparing against the default keeps a lowered or silently dropped threshold detectable even
  // when the base configuration never spelled it out.
  for (const key of ['lines', 'branches'] as const) {
    const explicitPrev = readNumericField(beforeThresholds, key);
    const prev = explicitPrev ?? DEFAULT_COVERAGE_THRESHOLDS[key];
    const explicitNext = readNumericField(afterThresholds, key);
    const next = explicitNext ?? DEFAULT_COVERAGE_THRESHOLDS[key];
    if (next < prev) {
      findings.push({
        rule: 'evidence-coverage-threshold-lowered',
        severity: 'error',
        message: `"evidence.unit.coverageThresholds.${key}" in "${filePath}" was lowered from ${prev} to ${next}${
          explicitNext === undefined ? ' (the key was removed and the default now applies)' : ''
        }.`,
        path: filePath,
        details: {
          metric: key,
          before: prev,
          after: explicitNext ?? null,
          effectiveAfter: next,
          baseline: explicitPrev === undefined ? 'schema-default' : 'explicit',
        },
      });
    }
  }

  const beforeFormat =
    beforeUnit !== null && typeof beforeUnit.coverageFormat === 'string'
      ? beforeUnit.coverageFormat
      : undefined;
  const afterFormat =
    typeof afterUnit.coverageFormat === 'string' ? afterUnit.coverageFormat : undefined;
  if (afterFormat === 'none' && beforeFormat !== 'none') {
    findings.push({
      rule: 'evidence-coverage-threshold-lowered',
      severity: 'error',
      message: `"evidence.unit.coverageFormat" in "${filePath}" was switched to "none"; logic acceptance criteria can no longer be verified.`,
      path: filePath,
      details: { reason: 'coverage-format-none', before: beforeFormat ?? null, after: 'none' },
    });
  }

  return findings;
}
