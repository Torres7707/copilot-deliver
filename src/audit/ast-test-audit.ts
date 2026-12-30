import ts from 'typescript';
import type { DiffEntry } from '../core/git.js';
import type { AuditFinding } from './index.js';
import { normalizeRepoPath } from './protected-paths.js';

export interface TestFileMetrics {
  cases: number;
  skips: number;
  only: number;
  todo: number;
  assertions: number;
}

const JS_TS_EXTENSION_PATTERN = /\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i;
const TEST_FILENAME_PATTERN = /(?:\.test|\.spec)\.[cm]?[jt]sx?$/i;
const TEST_DIR_PATTERN = /(?:^|\/)__tests__\//;
const SUPPRESSION_COMMENT_PATTERN =
  /(?:\beslint-disable(?:-(?:next-)?line)?\b|@ts-(?:ignore|expect-error|nocheck)\b)/g;

const CURRIED_MODIFIERS = new Set<string>(['each', 'for', 'skipIf', 'runIf']);
const SKIP_MODIFIERS = new Set<string>(['skip', 'fixme', 'skipIf']);
const RUNNABLE_MODIFIERS = new Set<string>([
  'each',
  'for',
  'concurrent',
  'sequential',
  'fails',
  'runIf',
]);
const ASSERTION_MODIFIERS = new Set<string>(['soft', 'poll']);

export function isJsTsFile(filePath: string): boolean {
  return JS_TS_EXTENSION_PATTERN.test(normalizeRepoPath(filePath));
}

export function isTestFile(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (!isJsTsFile(normalized)) {
    return false;
  }
  const slashIndex = normalized.lastIndexOf('/');
  const baseName = slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
  return TEST_FILENAME_PATTERN.test(baseName) || TEST_DIR_PATTERN.test(normalized);
}

function getScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) {
    return ts.ScriptKind.TSX;
  }
  if (lower.endsWith('.jsx')) {
    return ts.ScriptKind.JSX;
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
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

interface CalleeChain {
  root: string;
  modifiers: string[];
}

function extractCalleeChain(rawExpr: ts.Expression): CalleeChain | null {
  const expr = unwrapExpression(rawExpr);

  if (ts.isIdentifier(expr)) {
    return { root: expr.text, modifiers: [] };
  }

  if (ts.isPropertyAccessExpression(expr)) {
    const base = extractCalleeChain(expr.expression);
    if (!base) {
      return null;
    }
    return { root: base.root, modifiers: [...base.modifiers, expr.name.text] };
  }

  if (ts.isElementAccessExpression(expr)) {
    const arg = unwrapExpression(expr.argumentExpression);
    if (!ts.isStringLiteralLike(arg)) {
      return null;
    }
    const base = extractCalleeChain(expr.expression);
    if (!base) {
      return null;
    }
    return { root: base.root, modifiers: [...base.modifiers, arg.text] };
  }

  if (ts.isCallExpression(expr)) {
    const inner = extractCalleeChain(expr.expression);
    const lastModifier = inner?.modifiers.at(-1);
    if (inner && lastModifier && CURRIED_MODIFIERS.has(lastModifier)) {
      return inner;
    }
    return null;
  }

  if (ts.isTaggedTemplateExpression(expr)) {
    const inner = extractCalleeChain(expr.tag);
    const lastModifier = inner?.modifiers.at(-1);
    if (inner && lastModifier && CURRIED_MODIFIERS.has(lastModifier)) {
      return inner;
    }
    return null;
  }

  return null;
}

function isPartOfCurriedOuterCall(node: ts.CallExpression): boolean {
  const parent = node.parent;
  if (parent && ts.isCallExpression(parent) && parent.expression === node) {
    return true;
  }
  const chain = extractCalleeChain(node.expression);
  const lastModifier = chain?.modifiers.at(-1);
  if (!lastModifier || !CURRIED_MODIFIERS.has(lastModifier)) {
    return false;
  }
  let cursor: ts.Node = node;
  while (cursor.parent) {
    if (ts.isPropertyAccessExpression(cursor.parent) && cursor.parent.expression === cursor) {
      cursor = cursor.parent;
      continue;
    }
    if (ts.isElementAccessExpression(cursor.parent) && cursor.parent.expression === cursor) {
      cursor = cursor.parent;
      continue;
    }
    return ts.isCallExpression(cursor.parent) && cursor.parent.expression === cursor;
  }
  return false;
}

function classifySuiteCall(modifiers: readonly string[], metrics: TestFileMetrics): void {
  const hasSkip = modifiers.some((m) => SKIP_MODIFIERS.has(m));
  const hasOnly = modifiers.includes('only');
  const hasTodo = modifiers.includes('todo');
  if (hasSkip) {
    metrics.skips += 1;
  }
  if (hasOnly) {
    metrics.only += 1;
  }
  if (hasTodo) {
    metrics.todo += 1;
  }
}

function classifyTestCall(chain: CalleeChain, metrics: TestFileMetrics): void {
  const { root, modifiers } = chain;

  if (root === 'xit' || root === 'xtest' || root === 'xdescribe') {
    metrics.skips += 1;
    return;
  }
  if (root === 'fit' || root === 'ftest') {
    metrics.only += 1;
    metrics.cases += 1;
    return;
  }
  if (root === 'fdescribe') {
    metrics.only += 1;
    return;
  }
  if (root === 'describe') {
    classifySuiteCall(modifiers, metrics);
    return;
  }

  if (root === 'it' || root === 'test') {
    if (modifiers.includes('describe')) {
      classifySuiteCall(modifiers, metrics);
      return;
    }
    if (modifiers.some((m) => SKIP_MODIFIERS.has(m))) {
      metrics.skips += 1;
      if (modifiers.includes('only')) {
        metrics.only += 1;
      }
      return;
    }
    if (modifiers.includes('todo')) {
      metrics.todo += 1;
      return;
    }
    if (modifiers.includes('only')) {
      metrics.only += 1;
      const nonOnly = modifiers.filter((m) => m !== 'only');
      if (nonOnly.every((m) => RUNNABLE_MODIFIERS.has(m))) {
        metrics.cases += 1;
      }
      return;
    }
    if (modifiers.length === 0 || modifiers.every((m) => RUNNABLE_MODIFIERS.has(m))) {
      metrics.cases += 1;
    }
    return;
  }

  if (root === 'expect') {
    if (
      modifiers.length === 0 ||
      (modifiers.length === 1 && modifiers[0] !== undefined && ASSERTION_MODIFIERS.has(modifiers[0]))
    ) {
      metrics.assertions += 1;
    }
    return;
  }

  if (root === 'expectTypeOf' && modifiers.length === 0) {
    metrics.assertions += 1;
    return;
  }

  if (root === 'assert') {
    metrics.assertions += 1;
  }
}

export function analyzeTestFile(content: string, filePath: string): TestFileMetrics {
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath),
  );

  const metrics: TestFileMetrics = {
    cases: 0,
    skips: 0,
    only: 0,
    todo: 0,
    assertions: 0,
  };

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && !isPartOfCurriedOuterCall(node)) {
      const chain = extractCalleeChain(node.expression);
      if (chain) {
        classifyTestCall(chain, metrics);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return metrics;
}

export function countSuppressionComments(content: string, filePath: string): number {
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath),
  );
  const fullText = sourceFile.getFullText();
  const seenPositions = new Set<number>();
  let total = 0;

  function inspectRanges(ranges: readonly ts.CommentRange[] | undefined): void {
    if (!ranges) {
      return;
    }
    for (const range of ranges) {
      if (seenPositions.has(range.pos)) {
        continue;
      }
      seenPositions.add(range.pos);
      const comment = fullText.slice(range.pos, range.end);
      SUPPRESSION_COMMENT_PATTERN.lastIndex = 0;
      let match = SUPPRESSION_COMMENT_PATTERN.exec(comment);
      while (match !== null) {
        total += 1;
        match = SUPPRESSION_COMMENT_PATTERN.exec(comment);
      }
    }
  }

  function visit(node: ts.Node): void {
    inspectRanges(ts.getLeadingCommentRanges(fullText, node.pos));
    inspectRanges(ts.getTrailingCommentRanges(fullText, node.end));
    for (const child of node.getChildren(sourceFile)) {
      visit(child);
    }
  }

  visit(sourceFile);
  return total;
}

export function emptyTestMetrics(): TestFileMetrics {
  return { cases: 0, skips: 0, only: 0, todo: 0, assertions: 0 };
}

export function diffTestFileMetrics(
  before: TestFileMetrics,
  after: TestFileMetrics,
  filePath: string,
  oldPath?: string,
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const pushFinding = (
    rule: string,
    message: string,
    details: Record<string, unknown>,
  ): void => {
    const finding: AuditFinding = {
      rule,
      severity: 'error',
      message,
      path: filePath,
      details,
    };
    if (oldPath !== undefined) {
      finding.oldPath = oldPath;
    }
    findings.push(finding);
  };

  if (after.cases < before.cases) {
    pushFinding(
      'test-cases-decreased',
      `Test cases in "${filePath}" decreased from ${before.cases} to ${after.cases}.`,
      { before: before.cases, after: after.cases },
    );
  }

  if (after.skips > before.skips) {
    pushFinding(
      'test-skips-increased',
      `Skipped tests in "${filePath}" increased from ${before.skips} to ${after.skips}.`,
      { before: before.skips, after: after.skips },
    );
  }

  if (after.only > 0) {
    pushFinding(
      'test-only-present',
      `Focused test (.only/fit/ftest/fdescribe) found in "${filePath}" (count: ${after.only}).`,
      { before: before.only, after: after.only },
    );
  }

  if (after.todo > before.todo) {
    pushFinding(
      'test-todo-increased',
      `Todo tests in "${filePath}" increased from ${before.todo} to ${after.todo}.`,
      { before: before.todo, after: after.todo },
    );
  }

  if (after.assertions < before.assertions) {
    pushFinding(
      'test-assertions-decreased',
      `Assertions in "${filePath}" decreased from ${before.assertions} to ${after.assertions}.`,
      { before: before.assertions, after: after.assertions },
    );
  }

  return findings;
}

export interface TestAndSuppressionInput {
  entry: DiffEntry;
  beforeContent: string | null;
  afterContent: string | null;
}

export function auditTestAndSuppressionEntry(input: TestAndSuppressionInput): AuditFinding[] {
  const { entry, beforeContent, afterContent } = input;
  const findings: AuditFinding[] = [];
  const sourcePath = entry.oldPath ?? entry.path;

  const wasTestFile =
    (entry.status === 'D' || entry.status === 'R' || entry.status === 'M' || entry.status === 'T') &&
    isTestFile(sourcePath);
  const isNowTestFile = entry.status !== 'D' && isTestFile(entry.path);

  if (entry.status === 'D') {
    if (isTestFile(entry.path) && beforeContent !== null) {
      const before = analyzeTestFile(beforeContent, entry.path);
      if (before.cases > 0) {
        findings.push({
          rule: 'test-file-deleted',
          severity: 'error',
          message: `Test file "${entry.path}" was deleted with ${before.cases} test case(s).`,
          path: entry.path,
          details: { beforeCases: before.cases, beforeAssertions: before.assertions },
        });
      }
    }
    return findings;
  }

  if (wasTestFile && !isNowTestFile && entry.status === 'R' && beforeContent !== null) {
    const before = analyzeTestFile(beforeContent, sourcePath);
    if (before.cases > 0) {
      findings.push({
        rule: 'test-file-deleted',
        severity: 'error',
        message: `Test file "${sourcePath}" was renamed to non-test path "${entry.path}" removing ${before.cases} test case(s).`,
        path: entry.path,
        oldPath: sourcePath,
        details: { beforeCases: before.cases, beforeAssertions: before.assertions },
      });
    }
  } else if (isNowTestFile && afterContent !== null) {
    const beforeMetrics =
      entry.status === 'A' || entry.status === 'C' || beforeContent === null || !wasTestFile
        ? emptyTestMetrics()
        : analyzeTestFile(beforeContent, sourcePath);
    const afterMetrics = analyzeTestFile(afterContent, entry.path);
    findings.push(
      ...diffTestFileMetrics(
        beforeMetrics,
        afterMetrics,
        entry.path,
        entry.status === 'R' ? entry.oldPath : undefined,
      ),
    );
  }

  if (isJsTsFile(entry.path) && afterContent !== null) {
    const beforeSuppressions =
      entry.status === 'A' || entry.status === 'C' || beforeContent === null || !isJsTsFile(sourcePath)
        ? 0
        : countSuppressionComments(beforeContent, sourcePath);
    const afterSuppressions = countSuppressionComments(afterContent, entry.path);
    if (afterSuppressions > beforeSuppressions) {
      const finding: AuditFinding = {
        rule: 'suppression-comments-increased',
        severity: 'error',
        message: `Suppression comments in "${entry.path}" increased from ${beforeSuppressions} to ${afterSuppressions}.`,
        path: entry.path,
        details: { before: beforeSuppressions, after: afterSuppressions },
      };
      if (entry.oldPath !== undefined) {
        finding.oldPath = entry.oldPath;
      }
      findings.push(finding);
    }
  }

  return findings;
}
