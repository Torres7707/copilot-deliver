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
import { recordPreToolAudit } from './audit-log.js';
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

function extractPatchPaths(text: string): string[] {
  const paths: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const codexMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/i.exec(line);
    if (codexMatch && codexMatch[1]) {
      paths.push(codexMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move to:\s*(.+)$/i.exec(line);
    if (moveMatch && moveMatch[1]) {
      paths.push(moveMatch[1].trim());
      continue;
    }
    const renameMatch = /^(?:rename from|rename to)[ \t]+(.+)$/i.exec(line);
    if (renameMatch && renameMatch[1]) {
      paths.push(renameMatch[1].trim());
      continue;
    }
    const unifiedMatch = /^(?:\+\+\+|---)\s+(.+)$/.exec(line);
    if (unifiedMatch && unifiedMatch[1]) {
      const target = unifiedMatch[1].trim().split('\t')[0]?.trim() ?? '';
      if (target.length > 0 && target !== '/dev/null') {
        paths.push(target.replace(/^[ab]\//, ''));
      }
      continue;
    }
    const diffGitMatch = /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(line);
    if (diffGitMatch) {
      if (diffGitMatch[1]) paths.push(diffGitMatch[1].trim());
      if (diffGitMatch[2]) paths.push(diffGitMatch[2].trim());
    }
  }
  return paths;
}

function parseDiffHeaderPath(rawPath: string, prefix: 'a/' | 'b/'): string {
  const withoutTimestamp = rawPath.split('\t')[0]?.trim() ?? '';
  if (withoutTimestamp.length === 0) {
    return '';
  }
  if (withoutTimestamp === '/dev/null') {
    return '/dev/null';
  }
  return withoutTimestamp.startsWith(prefix)
    ? withoutTimestamp.slice(prefix.length)
    : withoutTimestamp;
}

function extractDeleteOrMovePatchPaths(
  input: Record<string, unknown>,
  normalizedTool: string,
): string[] {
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
      const diffGitMatch = /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(line);
      if (diffGitMatch) {
        flushPendingMinus();
        const p1 = diffGitMatch[1]?.trim() ?? '';
        const p2 = diffGitMatch[2]?.trim() ?? '';
        currentDiffPaths = [];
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
        currentUpdatePath = null;
        continue;
      }
      const codexUpdateMatch = /^\*\*\*\s+Update\s+File:\s*(.+)$/i.exec(line);
      if (codexUpdateMatch && codexUpdateMatch[1]) {
        currentUpdatePath = codexUpdateMatch[1].trim();
        continue;
      }
      const codexDeleteMatch = /^\*\*\*\s+Delete\s+File:\s*(.+)$/i.exec(line);
      if (codexDeleteMatch && codexDeleteMatch[1]) {
        paths.push(codexDeleteMatch[1].trim());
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
        paths.push(moveMatch[1].trim());
        if (currentUpdatePath !== null) {
          paths.push(currentUpdatePath);
        }
        currentUpdatePath = null;
        continue;
      }
      const renameMatch = /^(?:rename from|rename to)[ \t]+(.+)$/i.exec(line);
      if (renameMatch && renameMatch[1]) {
        const renamePath = renameMatch[1].trim();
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
        const minusPath = parseDiffHeaderPath(minusMatch[1], 'a/');
        if (minusPath.length > 0 && minusPath !== '/dev/null') {
          pendingMinusPath = minusPath;
        }
        continue;
      }
      const plusMatch = /^\+\+\+[ \t]+(.+)$/.exec(line);
      if (plusMatch && plusMatch[1]) {
        const plusPath = parseDiffHeaderPath(plusMatch[1], 'b/');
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
  return paths;
}

async function isAllowedNewE2eTestMutation(params: {
  realCwd: string;
  realRepoRoot: string;
  target: string;
  normalizedTool: string;
  protectedPaths: readonly string[];
  deleteOrMovePatchRelPaths: Set<string>;
}): Promise<boolean> {
  const {
    realCwd,
    realRepoRoot,
    target,
    normalizedTool,
    protectedPaths,
    deleteOrMovePatchRelPaths,
  } = params;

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
          `Blocked access to secret environment file "${target}" (.env.example is allowed).`,
        ),
      );
    }
    const envInPath = findForbiddenEnvRef(target);
    if (envInPath) {
      return finish(
        toResult(
          'deny',
          `Blocked access matching secret environment pattern "${envInPath}" (.env.example is allowed).`,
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
          `Blocked search/query referencing secret environment file "${envRef}" (.env.example is allowed).`,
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
  for (const input of toolInputs) {
    deleteOrMovePatchPaths.push(...extractDeleteOrMovePatchPaths(input, normalizedTool));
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
