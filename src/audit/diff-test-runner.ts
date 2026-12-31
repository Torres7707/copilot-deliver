import ts from 'typescript';
import type { AuditFinding } from './index.js';
import {
  getConfigScriptKind,
  getPropertyNameText,
  unwrapAstExpression,
} from './ast-utils.js';
import { parseJsonc } from './jsonc.js';

const COVERAGE_THRESHOLD_KEYS = new Set<string>(['lines', 'branches', 'functions', 'statements']);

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
