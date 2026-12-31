import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  isE2eDirectoryPattern,
  isTestFile,
  matchesPathPattern,
  normalizeRepoPath,
} from '../../audit/protected-paths.js';
import { ExecGitClient } from '../../core/git.js';
import { readOptionalStdin } from '../stdin.js';
import {
  ARRAY_PATH_KEYS,
  READ_ONLY_TOOL_NAMES,
  SEARCH_FIELD_KEYS,
  SHELL_TOOL_NAMES,
  SINGLE_PATH_KEYS,
} from './constants.js';
import { recordPreToolAudit, sanitizeEnvPath } from './audit-log.js';
import { evaluateShellCommand } from './shell-eval.js';
import { resolveDeliveryBaseRef } from './git-policy.js';
import {
  decodeCandidatePath,
  findForbiddenEnvRef,
  isForbiddenEnvPath,
  loadProtectedPaths,
  matchesAnyProtectedPath,
  resolveRepoRoot,
  resolveWithExistingParent,
  toRepoRelativeCandidates,
  buildProtectedAncestors,
} from './paths.js';
import { toResult } from './result.js';
import { formatArgvCommand } from './shell-wrappers.js';
import type { HookPreToolOptions, HookPreToolResult } from './types.js';

function extractLeadingQuotedToken(raw: string): string | null {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith('"')) {
    return null;
  }
  let escaped = false;
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      return trimmed.slice(0, i + 1);
    }
  }
  return null;
}

function decodeGitEscapes(inner: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\') {
      const codePoint = inner.codePointAt(i) ?? 0;
      const literal = String.fromCodePoint(codePoint);
      for (const byte of Buffer.from(literal, 'utf8')) {
        bytes.push(byte);
      }
      if (codePoint > 0xffff) {
        i += 1;
      }
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    i += 1;
    switch (next) {
      case '\\':
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case 'a':
        bytes.push(0x07);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'v':
        bytes.push(0x0b);
        break;
      default: {
        if (next >= '0' && next <= '7') {
          let octal = next;
          while (octal.length < 3) {
            const peek = inner[i + 1];
            if (peek === undefined || peek < '0' || peek > '7') {
              break;
            }
            i += 1;
            octal += peek;
          }
          bytes.push(Number.parseInt(octal, 8) & 0xff);
        } else {
          const codePoint = inner.codePointAt(i) ?? 0;
          const escaped = String.fromCodePoint(codePoint);
          if (codePoint > 0xffff) {
            i += 1;
          }
          for (const byte of Buffer.from(escaped, 'utf8')) {
            bytes.push(byte);
          }
        }
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return trimmed;
  }
  return decodeGitEscapes(trimmed.slice(1, -1));
}

export function parseDiffHeaderPath(rawPath: string, prefix: 'a/' | 'b/'): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  let unquoted: string;
  if (trimmed.startsWith('"')) {
    const quoted = extractLeadingQuotedToken(trimmed);
    if (quoted !== null) {
      unquoted = unquoteGitPath(quoted);
    } else {
      const inner = trimmed.slice(1).split('\t')[0]?.trim() ?? '';
      unquoted = decodeGitEscapes(inner);
    }
  } else {
    const token = trimmed.split('\t')[0]?.trim() ?? '';
    unquoted = unquoteGitPath(token);
  }
  if (unquoted === '/dev/null') {
    return '/dev/null';
  }
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function isMalformedQuotedHeaderValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith('"')) {
    return false;
  }
  const quoted = extractLeadingQuotedToken(trimmed);
  if (quoted === null) {
    return true;
  }
  const trailing = trimmed.slice(quoted.length);
  if (trailing.length > 0 && !trailing.startsWith('\t') && trailing.trim().length > 0) {
    return true;
  }
  return false;
}

function unquoteHeaderValueWithMalformedFallback(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith('"')) {
    return unquoteGitPath(trimmed);
  }
  const quoted = extractLeadingQuotedToken(trimmed);
  if (quoted !== null) {
    return unquoteGitPath(quoted);
  }
  const inner = trimmed.slice(1).split('\t')[0]?.trim() ?? '';
  return decodeGitEscapes(inner);
}

export function parseDiffGitHeader(line: string): { p1: string; p2: string } | null {
  const trimmed = line.trim();
  const headerPrefix = 'diff --git ';
  if (!trimmed.startsWith(headerPrefix)) {
    return null;
  }
  const rest = trimmed.slice(headerPrefix.length).trim();
  if (rest.length === 0) {
    return null;
  }
  let p1Raw: string;
  let p2Raw: string;
  if (rest.startsWith('"')) {
    const firstQuoted = extractLeadingQuotedToken(rest);
    if (firstQuoted === null) {
      return null;
    }
    const afterFirst = rest.slice(firstQuoted.length);
    if (afterFirst.length === 0 || !/^[ \t]+/.test(afterFirst)) {
      return null;
    }
    const remainder = afterFirst.trimStart();
    if (remainder.length === 0) {
      return null;
    }
    p1Raw = firstQuoted;
    if (remainder.startsWith('"')) {
      const secondQuoted = extractLeadingQuotedToken(remainder);
      if (secondQuoted === null) {
        return null;
      }
      if (remainder.slice(secondQuoted.length).trim().length !== 0) {
        return null;
      }
      p2Raw = secondQuoted;
    } else {
      p2Raw = remainder.trim();
    }
  } else {
    const quoteIdx = rest.indexOf('"');
    if (quoteIdx !== -1) {
      const before = rest.slice(0, quoteIdx);
      const p1Candidate = before.trimEnd();
      if (
        p1Candidate.length === 0 ||
        before.length === p1Candidate.length ||
        !/^[ \t]+$/.test(before.slice(p1Candidate.length))
      ) {
        return null;
      }
      const secondQuoted = extractLeadingQuotedToken(rest.slice(quoteIdx));
      if (secondQuoted === null) {
        return null;
      }
      if (rest.slice(quoteIdx + secondQuoted.length).trim().length !== 0) {
        return null;
      }
      p1Raw = p1Candidate;
      p2Raw = secondQuoted;
    } else {
      const match = /^(.*?)[ \t]+b\/(.*)$/.exec(rest);
      if (!match || !match[1] || match[2] === undefined) {
        return null;
      }
      p1Raw = match[1].trim();
      p2Raw = `b/${match[2]}`;
      if (p1Raw.length === 0 || match[2].length === 0) {
        return null;
      }
    }
  }
  const p1Unquoted = unquoteGitPath(p1Raw);
  const p2Unquoted = unquoteGitPath(p2Raw);
  if (p1Unquoted.length === 0 || p2Unquoted.length === 0) {
    return null;
  }
  const p1 = p1Unquoted.startsWith('a/') ? p1Unquoted.slice(2) : p1Unquoted;
  const p2 = p2Unquoted.startsWith('b/') ? p2Unquoted.slice(2) : p2Unquoted;
  return { p1, p2 };
}

function extractDiffHeaderFallbackPaths(line: string): string[] {
  const remainder = line.replace(/^diff --git[ \t]*/i, '');
  const rawTokens: string[] = [];
  let idx = 0;
  while (idx < remainder.length) {
    while (idx < remainder.length && /[ \t]/.test(remainder[idx] ?? '')) {
      idx += 1;
    }
    if (idx >= remainder.length) {
      break;
    }
    if (remainder[idx] === '"') {
      let escaped = false;
      let end = -1;
      for (let i = idx + 1; i < remainder.length; i += 1) {
        const ch = remainder[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          end = i;
          break;
        }
      }
      if (end === -1) {
        rawTokens.push(`"${remainder.slice(idx + 1)}"`);
        idx = remainder.length;
      } else {
        rawTokens.push(remainder.slice(idx, end + 1));
        idx = end + 1;
      }
    } else {
      let end = idx;
      while (end < remainder.length && !/[ \t]/.test(remainder[end] ?? '')) {
        end += 1;
      }
      rawTokens.push(remainder.slice(idx, end));
      idx = end;
    }
  }
  const candidates = new Set<string>();
  const addCandidate = (value: string): void => {
    const unquoted = unquoteGitPath(value);
    if (unquoted.length === 0) {
      return;
    }
    const normalized =
      unquoted.startsWith('a/') || unquoted.startsWith('b/')
        ? unquoted.slice(2)
        : unquoted;
    if (normalized.length > 0) {
      candidates.add(normalized);
    }
  };
  for (const token of rawTokens) {
    addCandidate(token);
    const unquoted = unquoteGitPath(token);
    const separatorMatch = /^(.*?)[ \t]+b\/(.*)$/.exec(unquoted);
    if (separatorMatch && separatorMatch[1] && separatorMatch[2] !== undefined) {
      addCandidate(separatorMatch[1]);
      addCandidate(`b/${separatorMatch[2]}`);
    }
  }
  return [...candidates];
}

function extractPatchPaths(text: string): string[] {
  const paths: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const codexMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/i.exec(line);
    if (codexMatch && codexMatch[1]) {
      const target = unquoteHeaderValueWithMalformedFallback(codexMatch[1]);
      if (target.length > 0) {
        paths.push(target);
      }
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move to:\s*(.+)$/i.exec(line);
    if (moveMatch && moveMatch[1]) {
      const target = unquoteHeaderValueWithMalformedFallback(moveMatch[1]);
      if (target.length > 0) {
        paths.push(target);
      }
      continue;
    }
    const renameMatch = /^(?:rename from|rename to)[ \t]+(.+)$/i.exec(line);
    if (renameMatch && renameMatch[1]) {
      const target = unquoteHeaderValueWithMalformedFallback(renameMatch[1]);
      if (target.length > 0) {
        paths.push(target);
      }
      continue;
    }
    const minusMatch = /^---[ \t]+(.+)$/.exec(line);
    if (minusMatch && minusMatch[1]) {
      const target = parseDiffHeaderPath(minusMatch[1], 'a/');
      if (target.length > 0 && target !== '/dev/null') {
        paths.push(target);
      }
      continue;
    }
    const plusMatch = /^\+\+\+[ \t]+(.+)$/.exec(line);
    if (plusMatch && plusMatch[1]) {
      const target = parseDiffHeaderPath(plusMatch[1], 'b/');
      if (target.length > 0 && target !== '/dev/null') {
        paths.push(target);
      }
      continue;
    }
    if (/^diff --git(?:\s|$)/i.test(line)) {
      const parsed = parseDiffGitHeader(line);
      if (parsed) {
        if (parsed.p1.length > 0) {
          paths.push(parsed.p1);
        }
        if (parsed.p2.length > 0) {
          paths.push(parsed.p2);
        }
      } else {
        paths.push(...extractDiffHeaderFallbackPaths(line));
      }
    }
  }
  return paths;
}

function extractDeleteOrMovePatchPaths(
  input: Record<string, unknown>,
  normalizedTool: string,
): { paths: string[]; hasMalformedHeader: boolean } {
  const texts: string[] = [];
  for (const patchKey of ['patch', 'diff']) {
    const raw = input[patchKey];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      texts.push(raw);
    }
  }
  if (/patch|diff/.test(normalizedTool)) {
    for (const key of ['input', 'text', 'rawPatch', 'content']) {
      const raw = input[key];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        texts.push(raw);
      }
    }
  }

  const paths: string[] = [];
  let hasMalformedHeader = false;
  for (const text of texts) {
    let currentUpdatePath: string | null = null;
    let pendingMinusPath: string | null = null;
    let currentDiffPaths: string[] = [];
    const flushPendingMinus = (): void => {
      if (pendingMinusPath !== null) {
        paths.push(pendingMinusPath);
        pendingMinusPath = null;
      }
    };

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (/^diff --git(?:\s|$)/i.test(line)) {
        flushPendingMinus();
        currentDiffPaths = [];
        const parsed = parseDiffGitHeader(line);
        if (parsed) {
          const { p1, p2 } = parsed;
          if (p1.length > 0) {
            currentDiffPaths.push(p1);
          }
          if (p2.length > 0 && p2 !== p1) {
            currentDiffPaths.push(p2);
          }
          if (p1.length > 0 && p2.length > 0 && p1 !== p2) {
            paths.push(p1);
            paths.push(p2);
          }
        } else {
          hasMalformedHeader = true;
          for (const candidate of extractDiffHeaderFallbackPaths(line)) {
            currentDiffPaths.push(candidate);
            paths.push(candidate);
          }
        }
        currentUpdatePath = null;
        continue;
      }
      const codexUpdateMatch = /^\*\*\*\s+Update\s+File:\s*(.+)$/i.exec(line);
      if (codexUpdateMatch && codexUpdateMatch[1]) {
        const updatePath = unquoteHeaderValueWithMalformedFallback(codexUpdateMatch[1]);
        currentUpdatePath = updatePath.length > 0 ? updatePath : null;
        continue;
      }
      const codexDeleteMatch = /^\*\*\*\s+Delete\s+File:\s*(.+)$/i.exec(line);
      if (codexDeleteMatch && codexDeleteMatch[1]) {
        const deletePath = unquoteHeaderValueWithMalformedFallback(codexDeleteMatch[1]);
        if (deletePath.length > 0) {
          paths.push(deletePath);
        }
        currentUpdatePath = null;
        continue;
      }
      const codexAddMatch = /^\*\*\*\s+Add\s+File:\s*(.+)$/i.exec(line);
      if (codexAddMatch) {
        currentUpdatePath = null;
        continue;
      }
      const moveMatch = /^\*\*\*\s+Move to:\s*(.+)$/i.exec(line);
      if (moveMatch && moveMatch[1]) {
        const movePath = unquoteHeaderValueWithMalformedFallback(moveMatch[1]);
        if (movePath.length > 0) {
          paths.push(movePath);
        }
        if (currentUpdatePath !== null) {
          paths.push(currentUpdatePath);
        }
        currentUpdatePath = null;
        continue;
      }
      const renameMatch = /^(?:rename from|rename to)[ \t]+(.+)$/i.exec(line);
      if (renameMatch && renameMatch[1]) {
        if (isMalformedQuotedHeaderValue(renameMatch[1])) {
          hasMalformedHeader = true;
        }
        const renamePath = unquoteHeaderValueWithMalformedFallback(renameMatch[1]);
        if (renamePath.length > 0) {
          paths.push(renamePath);
        }
        continue;
      }
      if (/^deleted file mode\b/i.test(line)) {
        for (const diffPath of currentDiffPaths) {
          paths.push(diffPath);
        }
        continue;
      }
      const minusMatch = /^---[ \t]+(.+)$/.exec(line);
      if (minusMatch && minusMatch[1]) {
        flushPendingMinus();
        const malformed = isMalformedQuotedHeaderValue(minusMatch[1]);
        if (malformed) {
          hasMalformedHeader = true;
        }
        const minusPath = parseDiffHeaderPath(minusMatch[1], 'a/');
        if (minusPath.length > 0 && minusPath !== '/dev/null') {
          if (malformed) {
            paths.push(minusPath);
          }
          pendingMinusPath = minusPath;
        }
        continue;
      }
      const plusMatch = /^\+\+\+[ \t]+(.+)$/.exec(line);
      if (plusMatch && plusMatch[1]) {
        const plusPath = parseDiffHeaderPath(plusMatch[1], 'b/');
        if (isMalformedQuotedHeaderValue(plusMatch[1])) {
          hasMalformedHeader = true;
          if (plusPath.length > 0 && plusPath !== '/dev/null') {
            paths.push(plusPath);
          }
        }
        if (plusPath === '/dev/null') {
          if (pendingMinusPath !== null) {
            paths.push(pendingMinusPath);
            pendingMinusPath = null;
          }
        } else if (pendingMinusPath !== null) {
          if (plusPath.length === 0) {
            paths.push(pendingMinusPath);
          } else if (plusPath !== pendingMinusPath) {
            paths.push(pendingMinusPath);
            paths.push(plusPath);
          }
          pendingMinusPath = null;
        }
        continue;
      }
    }
    flushPendingMinus();
  }
  return { paths, hasMalformedHeader };
}

async function isAllowedNewE2eTestMutation(params: {
  realCwd: string;
  realRepoRoot: string;
  target: string;
  normalizedTool: string;
  protectedPaths: readonly string[];
  deleteOrMovePatchRelPaths: Set<string>;
  hasMalformedPatchHeader: boolean;
}): Promise<boolean> {
  const {
    realCwd,
    realRepoRoot,
    target,
    normalizedTool,
    protectedPaths,
    deleteOrMovePatchRelPaths,
    hasMalformedPatchHeader,
  } = params;

  if (hasMalformedPatchHeader) {
    return false;
  }

  // 1. Disallow delete/remove/unlink tools.
  if (/delete|remove|unlink/i.test(normalizedTool)) {
    return false;
  }

  // 2. Guard symlinks and non-regular files at the raw target path before resolving.
  const decoded = decodeCandidatePath(target);
  if (decoded.length === 0) {
    return false;
  }
  const abs = path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(realCwd, decoded);
  let existsOnDisk = false;
  try {
    const stat = await lstat(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return false;
    }
    existsOnDisk = true;
  } catch (err) {
    if (
      typeof err !== 'object' ||
      err === null ||
      !('code' in err) ||
      err.code !== 'ENOENT'
    ) {
      return false;
    }
    existsOnDisk = false;
  }

  // 3. Resolve strictly inside realRepoRoot.
  const resolvedAbsPath = await resolveWithExistingParent(abs);
  const relRaw = path.relative(realRepoRoot, resolvedAbsPath).replaceAll('\\', '/');
  if (
    relRaw.length === 0 ||
    relRaw === '..' ||
    relRaw.startsWith('../') ||
    path.isAbsolute(relRaw)
  ) {
    return false;
  }
  const relPath = normalizeRepoPath(relRaw);
  if (relPath.length === 0) {
    return false;
  }

  // Also block if patch/diff input deletes or moves this path.
  const normalizedRawCandidate = normalizeRepoPath(decoded);
  if (
    deleteOrMovePatchRelPaths.has(relPath) ||
    (normalizedRawCandidate.length > 0 &&
      deleteOrMovePatchRelPaths.has(normalizedRawCandidate))
  ) {
    return false;
  }

  // 4. Path must be a test file under tests/e2e/.
  if (!matchesPathPattern(relPath, 'tests/e2e/') || !isTestFile(relPath)) {
    return false;
  }

  // 5. Every matching pattern in protectedPaths (and raw candidate paths) must be an e2e dir pattern.
  const matchedPatterns = protectedPaths.filter((pattern) =>
    matchesPathPattern(relPath, pattern),
  );
  if (matchedPatterns.length === 0 || !matchedPatterns.every((p) => isE2eDirectoryPattern(p))) {
    return false;
  }
  const rawCandidates = await toRepoRelativeCandidates(realCwd, realRepoRoot, target);
  for (const candidate of rawCandidates) {
    for (const pattern of protectedPaths) {
      if (matchesPathPattern(candidate, pattern) && !isE2eDirectoryPattern(pattern)) {
        return false;
      }
    }
  }

  // 6. Base-ref guard: tests that already exist on the delivery base ref stay unmodifiable,
  //    while newly created tests for the current delivery can be iterated on and committed.
  const git = new ExecGitClient();
  if (await git.isGitRepo(realRepoRoot)) {
    const baseRef = await resolveDeliveryBaseRef(git, realRepoRoot);
    const comparisonRef =
      baseRef ??
      ((await git.resolveRef(realRepoRoot, 'HEAD')) !== null ? 'HEAD' : null);
    if (comparisonRef !== null) {
      const existingAtBase = await git.getFileAtRef(realRepoRoot, comparisonRef, relPath);
      if (existingAtBase !== null) {
        return false;
      }
    }
  } else if (existsOnDisk) {
    // Not inside a git repo: fail closed to creation-only.
    return false;
  }

  return true;
}

function collectNestedPaths(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim().length > 0) {
      out.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNestedPaths(item, out);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of SINGLE_PATH_KEYS) {
      const val = record[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        out.push(val);
      }
    }
    for (const key of ARRAY_PATH_KEYS) {
      if (key in record) {
        collectNestedPaths(record[key], out);
      }
    }
  }
}

function extractStringPaths(input: Record<string, unknown>, normalizedTool: string): string[] {
  const paths: string[] = [];
  collectNestedPaths(input, paths);

  for (const patchKey of ['patch', 'diff']) {
    const raw = input[patchKey];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      paths.push(...extractPatchPaths(raw));
    }
  }

  if (/patch|diff/.test(normalizedTool)) {
    for (const key of ['input', 'text', 'rawPatch', 'content']) {
      const raw = input[key];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        paths.push(...extractPatchPaths(raw));
      }
    }
  }

  return paths;
}

function extractSearchFields(input: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const key of SEARCH_FIELD_KEYS) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      values.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim().length > 0) {
          values.push(item);
        }
      }
    }
  }
  return values;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseToolInputField(
  fieldName: string,
  value: unknown,
  allowJsonString: boolean,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  if (isPlainObject(value)) {
    return { ok: true, value };
  }
  if (allowJsonString && typeof value === 'string') {
    if (value.trim().length === 0) {
      return { ok: true, value: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return {
        ok: false,
        reason: `Blocked tool invocation: malformed JSON in ${fieldName}.`,
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        reason: `Blocked tool invocation: ${fieldName} JSON must decode to a JSON object.`,
      };
    }
    return { ok: true, value: parsed };
  }
  return {
    ok: false,
    reason: `Blocked tool invocation: ${fieldName} must be a JSON object${allowJsonString ? ' or JSON-encoded object string' : ''}.`,
  };
}

function parsePayloadToolName(
  payload: Record<string, unknown>,
): { ok: true; toolName: string | undefined } | { ok: false; reason: string } {
  const nonEmpty: string[] = [];
  for (const key of ['tool_name', 'toolName'] as const) {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) {
      continue;
    }
    const val = payload[key];
    if (typeof val !== 'string') {
      return {
        ok: false,
        reason: `Blocked tool invocation: ${key} must be a string.`,
      };
    }
    if (val.trim().length > 0) {
      nonEmpty.push(val);
    }
  }
  const first = nonEmpty[0];
  const second = nonEmpty[1];
  if (
    first !== undefined &&
    second !== undefined &&
    first.trim().toLowerCase() !== second.trim().toLowerCase()
  ) {
    return {
      ok: false,
      reason: 'Blocked tool invocation: conflicting tool_name and toolName values.',
    };
  }
  return { ok: true, toolName: first };
}

function parseHookPayloadInputs(
  payload: Record<string, unknown>,
): { ok: true; inputs: Record<string, unknown>[] } | { ok: false; reason: string } {
  const fields: ReadonlyArray<readonly [string, boolean]> = [
    ['tool_input', false],
    ['input', false],
    ['toolArgs', true],
    ['tool_args', true],
  ];
  const inputs: Record<string, unknown>[] = [];
  for (const [fieldName, allowJsonString] of fields) {
    if (!Object.hasOwn(payload, fieldName) || payload[fieldName] === undefined) {
      continue;
    }
    const parsed = parseToolInputField(fieldName, payload[fieldName], allowJsonString);
    if (!parsed.ok) {
      return parsed;
    }
    inputs.push(parsed.value);
  }
  return { ok: true, inputs };
}

function extractCommands(
  input: Record<string, unknown>,
  normalizedTool: string,
): { ok: true; commands: string[] } | { ok: false; reason: string } {
  const commands: string[] = [];
  for (const key of ['command', 'CommandLine', 'cmd', 'script'] as const) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) {
      continue;
    }
    const val = input[key];
    if (typeof val === 'string') {
      if (val.trim().length > 0) {
        commands.push(val);
      }
      continue;
    }
    if (Array.isArray(val)) {
      if (!val.every((entry): entry is string => typeof entry === 'string')) {
        return {
          ok: false,
          reason: `Blocked tool invocation: ${key} array must contain only strings.`,
        };
      }
      const formatted = formatArgvCommand(val);
      if (formatted.length > 0) {
        commands.push(formatted);
      }
      continue;
    }
    return {
      ok: false,
      reason: `Blocked tool invocation: ${key} must be a string or string array.`,
    };
  }

  if (normalizedTool === 'run_program' && Object.hasOwn(input, 'program') && input.program !== undefined) {
    if (typeof input.program !== 'string' || input.program.trim().length === 0) {
      return {
        ok: false,
        reason: 'Blocked tool invocation: run_program program must be a non-empty string.',
      };
    }
    let extraArgs: string[] = [];
    if (Object.hasOwn(input, 'args') && input.args !== undefined) {
      if (
        !Array.isArray(input.args) ||
        !input.args.every((entry): entry is string => typeof entry === 'string')
      ) {
        return {
          ok: false,
          reason: 'Blocked tool invocation: run_program args must be a string array.',
        };
      }
      extraArgs = input.args;
    }
    const formatted = formatArgvCommand([input.program, ...extraArgs]);
    if (formatted.length > 0) {
      commands.push(formatted);
    }
  }

  return { ok: true, commands };
}

export async function runHookPreTool(
  options: HookPreToolOptions = {},
): Promise<HookPreToolResult> {
  const rawCwd = path.resolve(options.cwd ?? process.cwd());
  const realCwd = await realpath(rawCwd).catch(() => rawCwd);
  const realRepoRoot = await resolveRepoRoot(realCwd);
  const protectedPaths = await loadProtectedPaths(realRepoRoot, realCwd);
  const protectedAncestors = buildProtectedAncestors(protectedPaths);

  let toolName = options.tool;
  const toolInputs: Record<string, unknown>[] = options.input ? [{ ...options.input }] : [];
  const candidatePaths: string[] = [];
  const searchFields: string[] = [];
  const commands: string[] = [];

  const finish = async (result: HookPreToolResult): Promise<HookPreToolResult> => {
    await recordPreToolAudit({
      realCwd,
      realRepoRoot,
      tool: toolName,
      path: candidatePaths[0],
      command: commands[0],
      result,
    });
    return result;
  };

  if (
    toolName === undefined &&
    options.path === undefined &&
    options.paths === undefined &&
    options.command === undefined &&
    options.input === undefined
  ) {
    const stdinText =
      options.stdinText !== undefined ? options.stdinText : await readOptionalStdin();
    if (stdinText !== undefined && stdinText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdinText);
      } catch {
        return finish(
          toResult(
            'deny',
            'Blocked tool invocation: malformed or truncated JSON hook payload on stdin.',
          ),
        );
      }
      if (!isPlainObject(parsed)) {
        return finish(
          toResult(
            'deny',
            'Blocked tool invocation: expected JSON object hook payload on stdin.',
          ),
        );
      }
      const parsedToolName = parsePayloadToolName(parsed);
      if (!parsedToolName.ok) {
        return finish(toResult('deny', parsedToolName.reason));
      }
      toolName = parsedToolName.toolName;
      const parsedInputs = parseHookPayloadInputs(parsed);
      if (!parsedInputs.ok) {
        return finish(toResult('deny', parsedInputs.reason));
      }
      toolInputs.push(...parsedInputs.inputs);
    }
  }

  const normalizedTool = toolName?.trim().toLowerCase() ?? '';
  if (options.command !== undefined && options.command.trim().length > 0) {
    commands.push(options.command);
  }
  for (const input of toolInputs) {
    candidatePaths.push(...extractStringPaths(input, normalizedTool));
    if (typeof input.url === 'string' && /^file:\/\//i.test(input.url.trim())) {
      candidatePaths.push(input.url);
    }
    searchFields.push(...extractSearchFields(input));
    const extractedCommands = extractCommands(input, normalizedTool);
    if (!extractedCommands.ok) {
      return finish(toResult('deny', extractedCommands.reason));
    }
    commands.push(...extractedCommands.commands);
  }
  if (options.path) {
    candidatePaths.push(options.path);
  }
  if (options.paths) {
    candidatePaths.push(...options.paths);
  }

  // 1. Secret .env* check applies to EVERY tool (paths AND search/grep fields).
  for (const target of candidatePaths) {
    if (isForbiddenEnvPath(target)) {
      return finish(
        toResult(
          'deny',
          `Blocked access to secret environment file "${sanitizeEnvPath(target)}" (.env.example is allowed).`,
        ),
      );
    }
    const envInPath = findForbiddenEnvRef(target);
    if (envInPath) {
      return finish(
        toResult(
          'deny',
          `Blocked access matching secret environment pattern "${sanitizeEnvPath(envInPath)}" (.env.example is allowed).`,
        ),
      );
    }
  }
  for (const field of searchFields) {
    const envRef = findForbiddenEnvRef(field);
    if (envRef) {
      return finish(
        toResult(
          'deny',
          `Blocked search/query referencing secret environment file "${sanitizeEnvPath(envRef)}" (.env.example is allowed).`,
        ),
      );
    }
  }

  // 2. Hardened shell/terminal safety checks.
  const isShellTool = SHELL_TOOL_NAMES.has(normalizedTool) || commands.length > 0;
  if (isShellTool && commands.length > 0) {
    for (const command of commands) {
      const shellDecision = await evaluateShellCommand(
        realCwd,
        realRepoRoot,
        command,
        protectedPaths,
        protectedAncestors,
      );
      if (shellDecision) {
        return finish(shellDecision);
      }
    }
  }

  // 3. Strict read-only allow-list: ONLY known read-only tools with NO command may skip write checks.
  if (READ_ONLY_TOOL_NAMES.has(normalizedTool) && commands.length === 0) {
    return finish(toResult('allow', `Read-only tool "${toolName ?? ''}" allowed.`));
  }

  // 4. Every non-read-only tool (including unknown/custom tools & patch tools) with any path is checked.
  const deleteOrMovePatchPaths: string[] = [];
  let hasMalformedPatchHeader = false;
  for (const input of toolInputs) {
    const extracted = extractDeleteOrMovePatchPaths(input, normalizedTool);
    deleteOrMovePatchPaths.push(...extracted.paths);
    if (extracted.hasMalformedHeader) {
      hasMalformedPatchHeader = true;
    }
  }
  const deleteOrMovePatchRelPaths = new Set<string>();
  for (const patchPath of deleteOrMovePatchPaths) {
    const decodedPatch = decodeCandidatePath(patchPath);
    if (decodedPatch.length === 0) {
      continue;
    }
    const absPatch = path.isAbsolute(decodedPatch)
      ? path.resolve(decodedPatch)
      : path.resolve(realCwd, decodedPatch);
    const resolvedPatch = await resolveWithExistingParent(absPatch);
    const relPatchRaw = path.relative(realRepoRoot, resolvedPatch).replaceAll('\\', '/');
    if (
      relPatchRaw.length > 0 &&
      relPatchRaw !== '..' &&
      !relPatchRaw.startsWith('../') &&
      !path.isAbsolute(relPatchRaw)
    ) {
      deleteOrMovePatchRelPaths.add(normalizeRepoPath(relPatchRaw));
    }
    const normalizedPatch = normalizeRepoPath(decodedPatch);
    if (normalizedPatch.length > 0) {
      deleteOrMovePatchRelPaths.add(normalizedPatch);
    }
  }

  for (const target of candidatePaths) {
    const matched = await matchesAnyProtectedPath(
      realCwd,
      realRepoRoot,
      target,
      protectedPaths,
    );
    if (matched) {
      const allowedNewE2e = await isAllowedNewE2eTestMutation({
        realCwd,
        realRepoRoot,
        target,
        normalizedTool,
        protectedPaths,
        deleteOrMovePatchRelPaths,
        hasMalformedPatchHeader,
      });
      if (allowedNewE2e) {
        continue;
      }
      return finish(
        toResult(
          'deny',
          `Blocked mutation of protected path "${target}" (matched "${matched}").`,
        ),
      );
    }
  }

  return finish(
    toResult('allow', 'Tool invocation permitted by copilot-deliver preToolUse policy.'),
  );
}
