import path from 'node:path';
import {
  AWK_ALLOWED_LONG_FLAGS,
  AWK_ALLOWED_SHORT_FLAGS,
  AWK_UNSAFE_PROGRAM_REGEX,
  FIND_DANGEROUS_FLAGS,
  INLINE_COMMAND_INTERPRETERS,
  NESTED_POSIX_SHELLS,
  NESTED_PWSH_SHELLS,
  READ_ONLY_FILTER_BASES,
  SED_ADDRESS_REGEX,
  SED_SAFE_COMMAND_LETTERS,
} from './constants.js';
import { extractCommandBasename } from './shell-wrappers.js';

export function isSafeSedScript(script: string): boolean {
  if (script.trim().length === 0) {
    return false;
  }
  const parts = script
    .split(/[;\n{}]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return false;
  }
  for (const part of parts) {
    if (part.startsWith('#')) {
      continue;
    }
    let rest = part;
    const addr = SED_ADDRESS_REGEX.exec(rest);
    if (addr) {
      rest = rest.slice(addr[0].length).trim();
    }
    if (rest.length === 0) {
      // Address-only fragment produced by splitting a `{ ... }` block opener.
      continue;
    }
    const cmd = rest.charAt(0);
    if (cmd === 's' || cmd === 'y') {
      const delim = rest.charAt(1);
      if (!delim || /[\s\\]/.test(delim)) {
        return false;
      }
      let i = 2;
      let sections = 0;
      while (i < rest.length && sections < 2) {
        const ch = rest.charAt(i);
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === delim) {
          sections += 1;
        }
        i += 1;
      }
      if (sections < 2) {
        return false;
      }
      const flags = rest.slice(i);
      if (!/^[A-Za-z0-9]*$/.test(flags) || /[wWeE]/.test(flags)) {
        return false;
      }
      continue;
    }
    if (!SED_SAFE_COMMAND_LETTERS.has(cmd)) {
      return false;
    }
  }
  return true;
}

export function isSafeFindInvocation(tokens: readonly string[]): boolean {
  for (const arg of tokens.slice(1)) {
    const flag = arg.split('=')[0] ?? arg;
    if (FIND_DANGEROUS_FLAGS.has(flag)) {
      return false;
    }
  }
  return true;
}

export function findTargetsProtectedPathCheck(tokens: readonly string[]): string[] {
  const paths: string[] = [];
  for (const arg of tokens.slice(1)) {
    if (arg === '--') {
      continue;
    }
    if (arg.startsWith('-') || arg === '!' || arg === '(' || arg === ')') {
      break;
    }
    paths.push(arg);
  }
  return paths.length > 0 ? paths : ['.'];
}

export function isReadOnlySedInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  const flagScripts: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--in-place' || arg.startsWith('--in-place=')) {
      return false;
    }
    if (arg === '--file' || arg.startsWith('--file=')) {
      return false;
    }
    if (arg === '--expression') {
      const value = args[i + 1];
      if (value === undefined) {
        return false;
      }
      flagScripts.push(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--expression=')) {
      flagScripts.push(arg.slice('--expression='.length));
      continue;
    }
    if (arg.startsWith('--')) {
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      if (cluster.includes('i') || cluster.includes('f')) {
        return false;
      }
      const eIdx = cluster.indexOf('e');
      if (eIdx !== -1) {
        const attached = cluster.slice(eIdx + 1);
        if (attached.length > 0) {
          flagScripts.push(attached);
        } else {
          const value = args[i + 1];
          if (value === undefined) {
            return false;
          }
          flagScripts.push(value);
          i += 1;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  const scripts = [...flagScripts];
  if (flagScripts.length === 0) {
    const first = positionals.shift();
    if (first === undefined) {
      return false;
    }
    scripts.push(first);
  }
  if (scripts.length === 0) {
    return false;
  }
  return scripts.every((script) => isSafeSedScript(script));
}

export function isReadOnlyAwkInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  const programs: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const base = arg.split('=')[0] ?? arg;
      if (!AWK_ALLOWED_LONG_FLAGS.has(base)) {
        return false;
      }
      if (!arg.includes('=') && (base === '--field-separator' || base === '--assign')) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1);
      const first = cluster.charAt(0);
      if (first === 'F' || first === 'v') {
        // -F: / -v x=1: the remainder is an attached value, otherwise the next arg is.
        if (cluster.length === 1) {
          i += 1;
        }
        continue;
      }
      for (const ch of cluster) {
        if (!AWK_ALLOWED_SHORT_FLAGS.has(ch)) {
          return false;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  if (programs.length === 0) {
    const first = positionals.shift();
    if (first === undefined) {
      return false;
    }
    programs.push(first);
  }
  return programs.every((program) => !AWK_UNSAFE_PROGRAM_REGEX.test(program));
}

export function hasSedInPlaceFlag(tokens: readonly string[]): boolean {
  return tokens.slice(1).some(
    (arg) =>
      arg === '--in-place' ||
      arg.startsWith('--in-place=') ||
      (arg.startsWith('-') && !arg.startsWith('--') && /i/.test(arg.slice(1))),
  );
}

export function usesExternalScriptFile(base: string, tokens: readonly string[]): boolean {
  if (base !== 'sed' && base !== 'awk' && base !== 'gawk' && base !== 'mawk') {
    return false;
  }
  return tokens.slice(1).some(
    (arg) =>
      arg === '-f' ||
      arg === '--file' ||
      arg.startsWith('--file=') ||
      (arg.startsWith('-') && !arg.startsWith('--') && /f/.test(arg.slice(1))),
  );
}

const PYTHON_STRING_LITERAL_REGEX = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;

function isSafePythonPrintStatement(statement: string): boolean {
  const match = /^print\s*\(([\s\S]*)\)$/.exec(statement.trim());
  if (!match) {
    return false;
  }
  const rest = (match[1] ?? '').replace(PYTHON_STRING_LITERAL_REGEX, '');
  if (/[A-Za-z_]/.test(rest)) {
    return false;
  }
  if (/[[\]{}<>=|$;:\\]/.test(rest)) {
    return false;
  }
  return true;
}

export function isReadOnlyXxdInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  let positionals = 0;
  for (const arg of args) {
    if (arg === '--') {
      continue;
    }
    if (arg === '-r' || arg === '--reverse' || /^-[a-zA-Z]*r/.test(arg)) {
      return false;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    positionals += 1;
  }
  return positionals <= 1;
}

export function hasInlineCommandFlag(base: string, tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  if (NESTED_POSIX_SHELLS.has(base) || NESTED_PWSH_SHELLS.has(base)) {
    return args.some(
      (arg) =>
        /^-[a-zA-Z]*c$/.test(arg) ||
        /^-[a-zA-Z]*c[^a-zA-Z]/.test(arg) ||
        /^-(?:command|encodedcommand)$/i.test(arg),
    );
  }
  if (INLINE_COMMAND_INTERPRETERS.has(base)) {
    return args.some(
      (arg) =>
        /^-[a-zA-Z]*[ep]$/.test(arg) ||
        arg === '--eval' ||
        arg.startsWith('--eval=') ||
        arg === '--execute',
    );
  }
  return false;
}

export function isReadOnlyPythonInvocation(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  if (args.length !== 2 || args[0] !== '-c') {
    return false;
  }
  const code = args[1];
  if (code === undefined || code.trim().length === 0) {
    return false;
  }
  const statements = code
    .split(/[;\n]/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  if (statements.length === 0) {
    return false;
  }
  return statements.every((statement) => isSafePythonPrintStatement(statement));
}

const JQ_ALLOWED_SHORT_FLAGS: ReadonlySet<string> = new Set([
  'n',
  'R',
  's',
  'c',
  'r',
  'j',
  'a',
  'S',
  'C',
  'M',
  'e',
]);

const JQ_ALLOWED_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--null-input',
  '--raw-input',
  '--slurp',
  '--compact-output',
  '--raw-output',
  '--raw-output0',
  '--join-output',
  '--ascii-output',
  '--sort-keys',
  '--color-output',
  '--monochrome-output',
  '--tab',
  '--unbuffered',
  '--stream',
  '--stream-errors',
  '--seq',
  '--exit-status',
]);

const JQ_MAX_PROGRAM_LENGTH = 8192;
const JQ_MAX_NESTING_DEPTH = 8;

const JQ_FORBIDDEN_IDENTIFIERS: ReadonlySet<string> = new Set([
  'input',
  'inputs',
  'input_filename',
  'input_line_number',
  'env',
  'getenv',
  'getpath',
  'setpath',
  'delpaths',
  'del',
  'include',
  'import',
  'module',
  'modulemeta',
  'builtins',
  'debug',
  'stderr',
  'halt',
  'halt_error',
  'now',
  'gmtime',
  'localtime',
  'mktime',
  'strftime',
  'strflocaltime',
]);

const JQ_FORBIDDEN_VARIABLE_NAMES: ReadonlySet<string> = new Set([
  'ENV',
  'ARGS',
]);

const JQ_ASSIGNMENT_PUNCTUATION: ReadonlySet<string> = new Set([
  '=',
  '|=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '//=',
]);

function normalizeJqPathArgument(arg: string): string {
  let normalized = path.posix.normalize(arg);
  normalized = normalized.replace(/^\/+/, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function isJqStdinInputOperand(arg: string): boolean {
  if (arg === '-') {
    return true;
  }
  if (!arg.includes('/')) {
    return false;
  }
  const normalized = normalizeJqPathArgument(arg);
  const relative = normalized.replace(/^\/+/, '');
  if (relative === 'dev/stdin') {
    return true;
  }
  if (relative.startsWith('dev/fd/')) {
    const fd = relative.slice('dev/fd/'.length);
    return /^\d+$/.test(fd) && Number(fd) === 0;
  }
  // Fail closed on every `/proc` operand (absolute or cwd-relative): proc-root,
  // task, cwd, and fd symlinks cannot be audited reliably by lexical inspection.
  return /^(?:\.\.\/)*proc(?:\/|$)/.test(relative);
}

const JQ_MULTI_CHAR_PUNCTUATION: readonly string[] = [
  '//=',
  '|=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '==',
  '!=',
  '<=',
  '>=',
  '//',
  '..',
];

const JQ_SINGLE_CHAR_PUNCTUATION: ReadonlySet<string> = new Set([
  '|',
  ',',
  ';',
  ':',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '.',
  '?',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
  '=',
]);

interface JqToken {
  kind: 'ident' | 'variable' | 'number' | 'string' | 'format' | 'punct';
  value: string;
  start: number;
  end: number;
}

interface JqExpressionScan {
  tokens: JqToken[];
  next: number;
}

function scanJqExpression(
  source: string,
  startIndex: number,
  stopAtClosingParen: boolean,
  depth: number,
): JqExpressionScan | null {
  if (depth > JQ_MAX_NESTING_DEPTH) {
    return null;
  }
  const tokens: JqToken[] = [];
  let parenDepth = 0;
  let i = startIndex;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < source.length && source.charAt(i) !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      const next = scanJqString(source, i, depth);
      if (next === null) {
        return null;
      }
      tokens.push({ kind: 'string', value: '', start: i, end: next });
      i = next;
      continue;
    }
    if (ch === '$') {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(source.slice(i));
      if (!match || !match[1]) {
        return null;
      }
      tokens.push({ kind: 'variable', value: match[1], start: i, end: i + match[0].length });
      i += match[0].length;
      continue;
    }
    if (ch === '@') {
      const match = /^@([A-Za-z_][A-Za-z0-9_]*)/.exec(source.slice(i));
      if (!match || !match[1]) {
        return null;
      }
      tokens.push({ kind: 'format', value: match[1], start: i, end: i + match[0].length });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
      if (!match) {
        return null;
      }
      const end = i + match[0].length;
      if (source.startsWith('::', end)) {
        return null;
      }
      tokens.push({ kind: 'ident', value: match[0], start: i, end });
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const match = /^(?:0[xX][0-9A-Fa-f]+|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(
        source.slice(i),
      );
      if (!match) {
        return null;
      }
      tokens.push({ kind: 'number', value: match[0], start: i, end: i + match[0].length });
      i += match[0].length;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) {
        if (stopAtClosingParen) {
          return { tokens, next: i + 1 };
        }
        return null;
      }
      parenDepth -= 1;
      tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ':' && source.startsWith('::', i)) {
      return null;
    }
    let matchedOperator: string | null = null;
    for (const operator of JQ_MULTI_CHAR_PUNCTUATION) {
      if (source.startsWith(operator, i)) {
        matchedOperator = operator;
        break;
      }
    }
    if (matchedOperator !== null) {
      tokens.push({
        kind: 'punct',
        value: matchedOperator,
        start: i,
        end: i + matchedOperator.length,
      });
      i += matchedOperator.length;
      continue;
    }
    if (JQ_SINGLE_CHAR_PUNCTUATION.has(ch)) {
      tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    return null;
  }
  if (stopAtClosingParen) {
    return null;
  }
  return { tokens, next: i };
}

function scanJqString(source: string, start: number, depth: number): number | null {
  let i = start + 1;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch === '"') {
      return i + 1;
    }
    if (ch === '\\') {
      if (i + 1 >= source.length) {
        return null;
      }
      if (source.charAt(i + 1) === '(') {
        const inner = scanJqExpression(source, i + 2, true, depth + 1);
        if (inner === null || !areSafeJqTokens(inner.tokens)) {
          return null;
        }
        i = inner.next;
        continue;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return null;
}

function areSafeJqTokens(tokens: readonly JqToken[]): boolean {
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx];
    if (!token) {
      continue;
    }
    if (token.kind === 'punct' && JQ_ASSIGNMENT_PUNCTUATION.has(token.value)) {
      return false;
    }
    if (token.kind === 'variable') {
      const upper = token.value.toUpperCase();
      if (
        JQ_FORBIDDEN_VARIABLE_NAMES.has(upper) ||
        token.value.toLowerCase() === 'env' ||
        token.value.startsWith('__')
      ) {
        return false;
      }
      continue;
    }
    if (token.kind === 'ident' && JQ_FORBIDDEN_IDENTIFIERS.has(token.value)) {
      const prev = tokens[idx - 1];
      const next = tokens[idx + 1];
      const isFieldAccess =
        prev !== undefined && prev.kind === 'punct' && prev.value === '.' && prev.end === token.start;
      const isObjectKey =
        next !== undefined && next.kind === 'punct' && next.value === ':';
      if (!isFieldAccess && !isObjectKey) {
        return false;
      }
    }
  }
  return true;
}

export function isSafeJqProgram(program: string): boolean {
  if (program.length === 0 || program.length > JQ_MAX_PROGRAM_LENGTH) {
    return false;
  }
  if (program.trim().length === 0) {
    return false;
  }
  const scanned = scanJqExpression(program, 0, false, 0);
  if (scanned === null || scanned.tokens.length === 0) {
    return false;
  }
  return areSafeJqTokens(scanned.tokens);
}

export interface ReadOnlyJqInvocationAnalysis {
  operands: string[];
}

export function analyzeReadOnlyJqInvocation(
  tokens: readonly string[],
): ReadOnlyJqInvocationAnalysis | null {
  const args = tokens.slice(1);
  if (args.length === 0) {
    return null;
  }
  let program: string | null = null;
  let optionsEnded = false;
  const operands: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (isJqStdinInputOperand(arg)) {
      return null;
    }
    if (program === null) {
      if (!optionsEnded && arg === '--') {
        optionsEnded = true;
        continue;
      }
      if (!optionsEnded && arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=');
        const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
        if (flag === '--indent') {
          let raw = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);
          if (raw === undefined) {
            raw = args[i + 1];
            if (raw === undefined) {
              return null;
            }
            i += 1;
          }
          if (!/^[0-7]$/.test(raw)) {
            return null;
          }
          continue;
        }
        if (eqIdx !== -1 || !JQ_ALLOWED_LONG_FLAGS.has(flag)) {
          return null;
        }
        continue;
      }
      if (!optionsEnded && arg.startsWith('-') && arg.length > 1) {
        const cluster = arg.slice(1);
        for (const flag of cluster) {
          if (!JQ_ALLOWED_SHORT_FLAGS.has(flag)) {
            return null;
          }
        }
        continue;
      }
      program = arg;
      continue;
    }
    if (arg.startsWith('-')) {
      return null;
    }
    operands.push(arg);
  }
  if (program === null || program.trim().length === 0) {
    return null;
  }
  if (!isSafeJqProgram(program)) {
    return null;
  }
  return { operands };
}

export function isReadOnlyJqInvocation(tokens: readonly string[]): boolean {
  return analyzeReadOnlyJqInvocation(tokens) !== null;
}

export function isReadOnlyFilterCommand(tokens: readonly string[]): boolean {
  const first = tokens[0];
  if (!first) {
    return false;
  }
  const base = extractCommandBasename(first);
  if (base === 'jq') {
    return isReadOnlyJqInvocation(tokens);
  }
  if (base === 'sed') {
    return isReadOnlySedInvocation(tokens);
  }
  if (base === 'awk' || base === 'gawk' || base === 'mawk') {
    return isReadOnlyAwkInvocation(tokens);
  }
  if (base === 'python' || base === 'python3') {
    return isReadOnlyPythonInvocation(tokens);
  }
  if (base === 'xxd') {
    return isReadOnlyXxdInvocation(tokens);
  }
  if (base === 'base64') {
    return !tokens.slice(1).some(
      (arg) =>
        arg === '-o' ||
        arg === '--output' ||
        arg.startsWith('--output=') ||
        (/^-[a-zA-Z]*o/.test(arg) && arg.length > 2),
    );
  }
  if (!READ_ONLY_FILTER_BASES.has(base)) {
    return false;
  }
  const args = tokens.slice(1);
  if (base === 'rg') {
    return !args.some((arg) => arg === '--pre' || arg.startsWith('--pre='));
  }
  if (base === 'sort') {
    return !args.some(
      (arg) =>
        arg === '-o' ||
        arg === '--output' ||
        arg.startsWith('--output=') ||
        arg === '-T' ||
        arg === '--temporary-directory' ||
        arg.startsWith('--temporary-directory=') ||
        arg === '--compress-program' ||
        arg.startsWith('--compress-program=') ||
        (/^-[a-zA-Z]*[oT]/.test(arg) && arg.length > 2),
    );
  }
  if (base === 'uniq') {
    const nonFlagArgs = args.filter((arg) => arg !== '--' && !arg.startsWith('-'));
    const dashCount = args.filter((arg) => arg === '-').length;
    return nonFlagArgs.length === 0 && dashCount === 0;
  }
  if (base === 'less' || base === 'more') {
    return !args.some((arg) => /^-[oO]/.test(arg) || /^--log-file/i.test(arg));
  }
  return true;
}

export function isSafePipeFilter(tokens: readonly string[]): boolean {
  return isReadOnlyFilterCommand(tokens);
}
