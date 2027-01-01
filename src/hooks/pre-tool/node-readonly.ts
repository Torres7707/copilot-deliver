import { extractCommandBasename } from './shell-wrappers.js';

export interface ReadOnlyNodeAnalysis {
  readOnly: true;
  fsPaths: string[];
}

const MAX_INLINE_CODE_LENGTH = 8192;
const MAX_TOKENS = 2048;
const MAX_PARSE_DEPTH = 64;

const FS_SYNC_READ_METHODS: ReadonlySet<string> = new Set([
  'readFileSync',
  'readFile',
  'existsSync',
  'statSync',
  'lstatSync',
  'readdirSync',
  'accessSync',
]);

const FS_PROMISE_READ_METHODS: ReadonlySet<string> = new Set([
  'readFile',
  'stat',
  'readdir',
  'access',
]);

const FS_SYNC_MODULES: ReadonlySet<string> = new Set(['fs', 'node:fs']);
const FS_PROMISE_MODULES: ReadonlySet<string> = new Set(['fs/promises', 'node:fs/promises']);

const CONSOLE_METHODS: ReadonlySet<string> = new Set(['log', 'error', 'warn', 'info', 'dir']);
const PROCESS_STREAMS: ReadonlySet<string> = new Set(['stdout', 'stderr']);
const JSON_METHODS: ReadonlySet<string> = new Set(['parse', 'stringify']);
const OBJECT_METHODS: ReadonlySet<string> = new Set(['keys', 'values', 'entries']);
const ARRAY_METHODS: ReadonlySet<string> = new Set(['isArray']);
const NUMBER_METHODS: ReadonlySet<string> = new Set(['isFinite', 'isInteger', 'isNaN']);
const MATH_METHODS: ReadonlySet<string> = new Set([
  'min',
  'max',
  'round',
  'floor',
  'ceil',
  'abs',
]);
const PROMISE_CHAIN_METHODS: ReadonlySet<string> = new Set(['then', 'catch', 'finally']);

const SAFE_VALUE_NO_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  'includes',
  'indexOf',
  'lastIndexOf',
  'slice',
  'join',
  'concat',
  'flat',
  'split',
  'trim',
  'trimStart',
  'trimEnd',
  'toLowerCase',
  'toUpperCase',
  'startsWith',
  'endsWith',
  'replace',
  'replaceAll',
  'padStart',
  'padEnd',
  'repeat',
  'at',
  'keys',
  'values',
  'entries',
  'toFixed',
]);

const SAFE_VALUE_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  'map',
  'filter',
  'find',
  'findIndex',
  'some',
  'every',
  'flatMap',
  'reduce',
  'forEach',
]);

const FORBIDDEN_MEMBER_NAMES: ReadonlySet<string> = new Set([
  'constructor',
  'prototype',
  '__proto__',
  'caller',
  'callee',
  'arguments',
  'then',
  'catch',
  'finally',
  'toJSON',
  'valueOf',
  'toString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
]);

const RESERVED_BINDING_NAMES: ReadonlySet<string> = new Set([
  'require',
  'process',
  'console',
  'JSON',
  'Object',
  'Array',
  'Number',
  'String',
  'Boolean',
  'Math',
  'undefined',
  'null',
  'true',
  'false',
  'const',
  'let',
  'var',
  'return',
  'eval',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'globalThis',
  'global',
  'this',
  'super',
  'arguments',
  'import',
  'export',
  'new',
  'delete',
  'typeof',
  'void',
  'in',
  'instanceof',
  'class',
  'function',
  'async',
  'await',
  'yield',
  'throw',
  'try',
  'catch',
  'finally',
  'while',
  'for',
  'do',
  'switch',
  'case',
  'with',
  'debugger',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'Buffer',
  'Proxy',
  'Reflect',
  'WebAssembly',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  ...FORBIDDEN_MEMBER_NAMES,
]);

const ENCODING_REGEX = /^[a-z0-9-]+$/i;

const MULTI_CHAR_PUNCT: readonly string[] = [
  '===',
  '!==',
  '==',
  '!=',
  '<=',
  '>=',
  '=>',
  '&&',
  '||',
  '??',
  '?.',
  '++',
];

const SINGLE_CHAR_PUNCT: ReadonlySet<string> = new Set([
  '.',
  ',',
  ';',
  ':',
  '?',
  '(',
  ')',
  '{',
  '}',
  '[',
  ']',
  '=',
  '!',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '/',
]);

type Token =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: string; isNonNegativeInt: boolean }
  | { kind: 'punct'; value: string };

type BindingKind = 'value' | 'fs-sync' | 'fs-promises';

type ExprKind =
  | 'value'
  | 'fs-sync'
  | 'fs-promises'
  | 'fs-promise-value'
  | 'require-ns'
  | 'console'
  | 'process'
  | 'process-stream'
  | 'json'
  | 'object-ns'
  | 'array-ns'
  | 'number-ns'
  | 'math-ns'
  | 'string-fn'
  | 'boolean-fn';

function extractInlineNodeCode(tokens: readonly string[]): string | null {
  if (tokens.length === 0) {
    return null;
  }
  const base = extractCommandBasename(tokens[0] ?? '');
  if (base !== 'node') {
    return null;
  }
  const args = tokens.slice(1);
  if (args.length === 1) {
    const arg = args[0] ?? '';
    if (arg.startsWith('--eval=')) {
      return arg.slice('--eval='.length);
    }
    if (arg.startsWith('--print=')) {
      return arg.slice('--print='.length);
    }
    return null;
  }
  if (args.length === 2) {
    const flag = args[0] ?? '';
    const code = args[1] ?? '';
    if (
      flag === '-e' ||
      flag === '-p' ||
      flag === '-pe' ||
      flag === '-ep' ||
      flag === '--eval' ||
      flag === '--print'
    ) {
      return code;
    }
  }
  return null;
}

function tokenizeInlineJs(code: string): Token[] | null {
  if (code.length === 0 || code.length > MAX_INLINE_CODE_LENGTH) {
    return null;
  }
  const tokens: Token[] = [];
  let i = 0;

  while (i < code.length) {
    if (tokens.length >= MAX_TOKENS) {
      return null;
    }
    const ch = code.charAt(i);
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    // Reject comments explicitly so nothing can hide inside them.
    if (ch === '/' && (code.charAt(i + 1) === '/' || code.charAt(i + 1) === '*')) {
      return null;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let value = '';
      i += 1;
      let closed = false;
      while (i < code.length) {
        const cur = code.charAt(i);
        if (cur === '\\') {
          const next = code.charAt(i + 1);
          if (i + 1 >= code.length) {
            return null;
          }
          if (next === 'n') {
            value += '\n';
          } else if (next === 'r') {
            value += '\r';
          } else if (next === 't') {
            value += '\t';
          } else if (next === '0') {
            return null;
          } else if (next === '\\' || next === "'" || next === '"') {
            value += next;
          } else {
            return null;
          }
          i += 2;
          continue;
        }
        if (cur === '\n' || cur === '\r') {
          return null;
        }
        if (cur === quote) {
          i += 1;
          closed = true;
          break;
        }
        value += cur;
        i += 1;
      }
      if (!closed) {
        return null;
      }
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      const start = i;
      while (i < code.length && code.charAt(i) >= '0' && code.charAt(i) <= '9') {
        i += 1;
      }
      let isFloat = false;
      if (code.charAt(i) === '.' && code.charAt(i + 1) >= '0' && code.charAt(i + 1) <= '9') {
        isFloat = true;
        i += 1;
        while (i < code.length && code.charAt(i) >= '0' && code.charAt(i) <= '9') {
          i += 1;
        }
      }
      const next = code.charAt(i);
      if (
        (next >= 'a' && next <= 'z') ||
        (next >= 'A' && next <= 'Z') ||
        next === '_' ||
        next === '$' ||
        next === '.'
      ) {
        return null;
      }
      tokens.push({
        kind: 'number',
        value: code.slice(start, i),
        isNonNegativeInt: !isFloat,
      });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i;
      i += 1;
      while (i < code.length) {
        const cur = code.charAt(i);
        if (
          (cur >= 'a' && cur <= 'z') ||
          (cur >= 'A' && cur <= 'Z') ||
          (cur >= '0' && cur <= '9') ||
          cur === '_'
        ) {
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: 'ident', value: code.slice(start, i) });
      continue;
    }
    let matchedMulti: string | null = null;
    for (const op of MULTI_CHAR_PUNCT) {
      if (code.startsWith(op, i)) {
        matchedMulti = op;
        break;
      }
    }
    if (matchedMulti !== null) {
      tokens.push({ kind: 'punct', value: matchedMulti });
      i += matchedMulti.length;
      continue;
    }
    if (SINGLE_CHAR_PUNCT.has(ch)) {
      tokens.push({ kind: 'punct', value: ch });
      i += 1;
      continue;
    }
    // Any other character (backticks, $, \, @, ~, ^, single & or |, etc.) fails closed.
    return null;
  }

  return tokens.length > 0 ? tokens : null;
}

class ReadOnlyNodeParser {
  private pos = 0;
  private depth = 0;
  public readonly fsPaths: string[] = [];

  public constructor(private readonly tokens: readonly Token[]) {}

  public parseProgram(): boolean {
    const scope = new Map<string, BindingKind>();
    let sawStatement = false;
    while (this.pos < this.tokens.length) {
      while (this.matchPunct(';')) {
        // Ignore empty semicolons.
      }
      if (this.pos >= this.tokens.length) {
        break;
      }
      if (!this.parseStatement(scope, false)) {
        return false;
      }
      sawStatement = true;
      if (this.pos < this.tokens.length && !this.matchPunct(';')) {
        return false;
      }
    }
    return sawStatement;
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  private consume(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok) {
      this.pos += 1;
    }
    return tok;
  }

  private matchPunct(value: string): boolean {
    const tok = this.peek();
    if (tok && tok.kind === 'punct' && tok.value === value) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private matchIdent(value: string): boolean {
    const tok = this.peek();
    if (tok && tok.kind === 'ident' && tok.value === value) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private enter(): boolean {
    this.depth += 1;
    return this.depth <= MAX_PARSE_DEPTH;
  }

  private exit(): void {
    this.depth -= 1;
  }

  private parseStatement(scope: Map<string, BindingKind>, allowReturn: boolean): boolean {
    if (!this.enter()) {
      return false;
    }
    try {
      const tok = this.peek();
      if (!tok) {
        return false;
      }
      if (tok.kind === 'ident' && tok.value === 'for') {
        this.consume();
        return this.parseForStatement(scope, allowReturn);
      }
      if (tok.kind === 'ident' && (tok.value === 'const' || tok.value === 'let' || tok.value === 'var')) {
        this.consume();
        const nameTok = this.consume();
        if (!nameTok || nameTok.kind !== 'ident') {
          return false;
        }
        if (RESERVED_BINDING_NAMES.has(nameTok.value) || scope.has(nameTok.value)) {
          return false;
        }
        if (!this.matchPunct('=')) {
          return false;
        }
        const rhs = this.parseExpression(scope);
        if (rhs === 'fs-sync' || rhs === 'fs-promises') {
          scope.set(nameTok.value, rhs);
          return true;
        }
        if (rhs === 'value' || rhs === 'fs-promise-value') {
          scope.set(nameTok.value, 'value');
          return true;
        }
        return false;
      }
      if (allowReturn && tok.kind === 'ident' && tok.value === 'return') {
        this.consume();
        const next = this.peek();
        if (!next || (next.kind === 'punct' && (next.value === ';' || next.value === '}'))) {
          return true;
        }
        const kind = this.parseExpression(scope);
        return kind === 'value' || kind === 'fs-promise-value';
      }
      const kind = this.parseExpression(scope);
      return kind === 'value' || kind === 'fs-promise-value';
    } finally {
      this.exit();
    }
  }

  private parseForStatement(scope: Map<string, BindingKind>, allowReturn: boolean): boolean {
    if (!this.matchPunct('(')) {
      return false;
    }
    const keyword = this.peek();
    if (!keyword || keyword.kind !== 'ident' || (keyword.value !== 'const' && keyword.value !== 'let')) {
      return false;
    }
    const isConst = keyword.value === 'const';
    this.consume();
    const nameTok = this.consume();
    if (!nameTok || nameTok.kind !== 'ident') {
      return false;
    }
    if (RESERVED_BINDING_NAMES.has(nameTok.value) || scope.has(nameTok.value)) {
      return false;
    }
    const name = nameTok.value;
    const loopScope = new Map<string, BindingKind>(scope);

    const separator = this.peek();
    if (
      separator &&
      separator.kind === 'ident' &&
      (separator.value === 'of' || separator.value === 'in')
    ) {
      this.consume();
      const iterable = this.parseExpression(scope);
      if (iterable !== 'value' || !this.matchPunct(')')) {
        return false;
      }
      loopScope.set(name, 'value');
      return this.parseLoopBody(loopScope, allowReturn);
    }

    if (isConst) {
      return false;
    }
    if (!this.matchPunct('=')) {
      return false;
    }
    if (this.parseExpression(scope) !== 'value') {
      return false;
    }
    if (!this.matchPunct(';')) {
      return false;
    }
    loopScope.set(name, 'value');
    if (this.parseExpression(loopScope) !== 'value') {
      return false;
    }
    if (!this.matchPunct(';')) {
      return false;
    }
    const updateName = this.consume();
    if (!updateName || updateName.kind !== 'ident' || updateName.value !== name) {
      return false;
    }
    const updateOp = this.consume();
    if (!updateOp || updateOp.kind !== 'punct' || updateOp.value !== '++') {
      return false;
    }
    if (!this.matchPunct(')')) {
      return false;
    }
    return this.parseLoopBody(loopScope, allowReturn);
  }

  private parseLoopBody(scope: Map<string, BindingKind>, allowReturn: boolean): boolean {
    const next = this.peek();
    if (next && next.kind === 'punct' && next.value === '{') {
      return this.parseBlockStatement(scope, allowReturn);
    }
    return this.parseStatement(scope, allowReturn);
  }

  private parseBlockStatement(scope: Map<string, BindingKind>, allowReturn: boolean): boolean {
    if (!this.enter()) {
      return false;
    }
    try {
      if (!this.matchPunct('{')) {
        return false;
      }
      while (true) {
        while (this.matchPunct(';')) {
          // Ignore empty semicolons.
        }
        if (this.matchPunct('}')) {
          return true;
        }
        const next = this.peek();
        if (!next) {
          return false;
        }
        if (next.kind === 'punct' && next.value === '{') {
          if (!this.parseBlockStatement(scope, allowReturn)) {
            return false;
          }
        } else if (!this.parseStatement(scope, allowReturn)) {
          return false;
        }
        if (this.matchPunct(';')) {
          continue;
        }
        return this.matchPunct('}');
      }
    } finally {
      this.exit();
    }
  }

  private parseExpression(scope: Map<string, BindingKind>): ExprKind | null {
    if (!this.enter()) {
      return null;
    }
    try {
      return this.parseConditional(scope);
    } finally {
      this.exit();
    }
  }

  private parseConditional(scope: Map<string, BindingKind>): ExprKind | null {
    const cond = this.parseLogical(scope);
    if (!cond) {
      return null;
    }
    if (!this.matchPunct('?')) {
      return cond;
    }
    if (cond !== 'value') {
      return null;
    }
    const whenTrue = this.parseExpression(scope);
    if (whenTrue !== 'value' || !this.matchPunct(':')) {
      return null;
    }
    const whenFalse = this.parseExpression(scope);
    return whenFalse === 'value' ? 'value' : null;
  }

  private parseLogical(scope: Map<string, BindingKind>): ExprKind | null {
    let left = this.parseComparison(scope);
    if (!left) {
      return null;
    }
    while (true) {
      const tok = this.peek();
      if (
        tok &&
        tok.kind === 'punct' &&
        (tok.value === '&&' || tok.value === '||' || tok.value === '??')
      ) {
        if (left !== 'value') {
          return null;
        }
        this.consume();
        const right = this.parseComparison(scope);
        if (right !== 'value') {
          return null;
        }
        left = 'value';
        continue;
      }
      return left;
    }
  }

  private parseComparison(scope: Map<string, BindingKind>): ExprKind | null {
    let left = this.parseAdditive(scope);
    if (!left) {
      return null;
    }
    while (true) {
      const tok = this.peek();
      if (
        tok &&
        tok.kind === 'punct' &&
        (tok.value === '===' ||
          tok.value === '!==' ||
          tok.value === '==' ||
          tok.value === '!=' ||
          tok.value === '<' ||
          tok.value === '<=' ||
          tok.value === '>' ||
          tok.value === '>=')
      ) {
        if (left !== 'value') {
          return null;
        }
        this.consume();
        const right = this.parseAdditive(scope);
        if (right !== 'value') {
          return null;
        }
        left = 'value';
        continue;
      }
      return left;
    }
  }

  private parseAdditive(scope: Map<string, BindingKind>): ExprKind | null {
    let left = this.parseMultiplicative(scope);
    if (!left) {
      return null;
    }
    while (true) {
      const tok = this.peek();
      if (tok && tok.kind === 'punct' && (tok.value === '+' || tok.value === '-')) {
        if (left !== 'value') {
          return null;
        }
        this.consume();
        const right = this.parseMultiplicative(scope);
        if (right !== 'value') {
          return null;
        }
        left = 'value';
        continue;
      }
      return left;
    }
  }

  private parseMultiplicative(scope: Map<string, BindingKind>): ExprKind | null {
    let left = this.parseUnary(scope);
    if (!left) {
      return null;
    }
    while (true) {
      const tok = this.peek();
      if (
        tok &&
        tok.kind === 'punct' &&
        (tok.value === '*' || tok.value === '/' || tok.value === '%')
      ) {
        if (left !== 'value') {
          return null;
        }
        this.consume();
        const right = this.parseUnary(scope);
        if (right !== 'value') {
          return null;
        }
        left = 'value';
        continue;
      }
      return left;
    }
  }

  private parseUnary(scope: Map<string, BindingKind>): ExprKind | null {
    const tok = this.peek();
    if (
      tok &&
      tok.kind === 'punct' &&
      (tok.value === '!' || tok.value === '-' || tok.value === '+')
    ) {
      this.consume();
      const inner = this.parseUnary(scope);
      return inner === 'value' ? 'value' : null;
    }
    return this.parsePostfix(scope);
  }

  private parsePostfix(scope: Map<string, BindingKind>): ExprKind | null {
    let kind = this.parsePrimary(scope);
    if (!kind) {
      return null;
    }

    while (true) {
      const tok = this.peek();
      if (!tok || tok.kind !== 'punct') {
        break;
      }

      if (tok.value === '(') {
        if (kind === 'require-ns') {
          kind = this.parseRequireCall();
          if (!kind) {
            return null;
          }
          continue;
        }
        if (kind === 'string-fn' || kind === 'boolean-fn') {
          if (!this.parseValueArgs(scope, 0, 1)) {
            return null;
          }
          kind = 'value';
          continue;
        }
        return null;
      }

      if (tok.value === '[') {
        if (kind !== 'value') {
          return null;
        }
        this.consume();
        const idx = this.consume();
        if (!idx) {
          return null;
        }
        const isLiteralIndex = idx.kind === 'number' && idx.isNonNegativeInt;
        const isBoundIndex =
          idx.kind === 'ident' &&
          !RESERVED_BINDING_NAMES.has(idx.value) &&
          scope.get(idx.value) === 'value';
        if (!isLiteralIndex && !isBoundIndex) {
          return null;
        }
        if (!this.matchPunct(']')) {
          return null;
        }
        kind = 'value';
        continue;
      }

      if (tok.value === '.' || tok.value === '?.') {
        const isOptional = tok.value === '?.';
        this.consume();
        const prop = this.consume();
        if (!prop || prop.kind !== 'ident') {
          return null;
        }
        const name = prop.value;

        if (kind === 'fs-sync') {
          if (isOptional) {
            return null;
          }
          if (name === 'promises') {
            kind = 'fs-promises';
            continue;
          }
          if (!FS_SYNC_READ_METHODS.has(name)) {
            return null;
          }
          if (!this.parseFsCallArgs(scope, name === 'readFile')) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'fs-promises') {
          if (isOptional || !FS_PROMISE_READ_METHODS.has(name)) {
            return null;
          }
          if (!this.parseFsCallArgs(scope, false)) {
            return null;
          }
          kind = 'fs-promise-value';
          continue;
        }

        if (kind === 'fs-promise-value') {
          if (isOptional || !PROMISE_CHAIN_METHODS.has(name)) {
            return null;
          }
          if (!this.parsePromiseCallbackArgs(scope)) {
            return null;
          }
          kind = 'fs-promise-value';
          continue;
        }

        if (kind === 'console') {
          if (isOptional || !CONSOLE_METHODS.has(name)) {
            return null;
          }
          if (!this.parseValueArgs(scope, 0, 16)) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'process') {
          if (isOptional || !PROCESS_STREAMS.has(name)) {
            return null;
          }
          kind = 'process-stream';
          continue;
        }

        if (kind === 'process-stream') {
          if (isOptional || name !== 'write') {
            return null;
          }
          if (!this.parseProcessWriteArgs(scope)) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'json') {
          if (isOptional || !JSON_METHODS.has(name)) {
            return null;
          }
          if (name === 'parse') {
            if (!this.parseValueArgs(scope, 1, 1)) {
              return null;
            }
          } else if (!this.parseJsonStringifyArgs(scope)) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'object-ns') {
          if (isOptional || !OBJECT_METHODS.has(name)) {
            return null;
          }
          if (!this.parseValueArgs(scope, 1, 1)) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'array-ns') {
          if (isOptional || !ARRAY_METHODS.has(name)) {
            return null;
          }
          if (!this.parseValueArgs(scope, 1, 1)) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'number-ns') {
          if (isOptional || !NUMBER_METHODS.has(name)) {
            return null;
          }
          if (!this.parseValueArgs(scope, 1, 1)) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'math-ns') {
          if (isOptional || !MATH_METHODS.has(name)) {
            return null;
          }
          if (!this.parseValueArgs(scope, 1, 16)) {
            return null;
          }
          kind = 'value';
          continue;
        }

        if (kind === 'value') {
          if (FORBIDDEN_MEMBER_NAMES.has(name)) {
            return null;
          }
          const next = this.peek();
          if (next && next.kind === 'punct' && next.value === '(') {
            if (isOptional) {
              return null;
            }
            if (SAFE_VALUE_NO_CALLBACK_METHODS.has(name)) {
              if (!this.parseValueArgs(scope, 0, 8)) {
                return null;
              }
              kind = 'value';
              continue;
            }
            if (SAFE_VALUE_CALLBACK_METHODS.has(name)) {
              if (!this.parseCallbackMethodArgs(scope, name === 'reduce')) {
                return null;
              }
              kind = 'value';
              continue;
            }
            return null;
          }
          kind = 'value';
          continue;
        }

        return null;
      }

      break;
    }

    return kind;
  }

  private parsePrimary(scope: Map<string, BindingKind>): ExprKind | null {
    const tok = this.peek();
    if (!tok) {
      return null;
    }
    if (tok.kind === 'string' || tok.kind === 'number') {
      this.consume();
      return 'value';
    }
    if (tok.kind === 'punct') {
      if (tok.value === '(') {
        this.consume();
        const inner = this.parseExpression(scope);
        if (inner !== 'value' || !this.matchPunct(')')) {
          return null;
        }
        return 'value';
      }
      if (tok.value === '[') {
        return this.parseArrayLiteral(scope);
      }
      if (tok.value === '{') {
        return this.parseObjectLiteral(scope);
      }
      return null;
    }
    // Identifier
    this.consume();
    const name = tok.value;
    if (name === 'true' || name === 'false' || name === 'null' || name === 'undefined') {
      return 'value';
    }
    if (name === 'require') {
      return 'require-ns';
    }
    if (name === 'console') {
      return 'console';
    }
    if (name === 'process') {
      return 'process';
    }
    if (name === 'JSON') {
      return 'json';
    }
    if (name === 'Object') {
      return 'object-ns';
    }
    if (name === 'Array') {
      return 'array-ns';
    }
    if (name === 'Number') {
      return 'number-ns';
    }
    if (name === 'Math') {
      return 'math-ns';
    }
    if (name === 'String') {
      return 'string-fn';
    }
    if (name === 'Boolean') {
      return 'boolean-fn';
    }
    if (RESERVED_BINDING_NAMES.has(name)) {
      return null;
    }
    const bound = scope.get(name);
    if (!bound) {
      return null;
    }
    return bound;
  }

  private parseRequireCall(): ExprKind | null {
    if (!this.matchPunct('(')) {
      return null;
    }
    const modTok = this.consume();
    if (!modTok || modTok.kind !== 'string' || !this.matchPunct(')')) {
      return null;
    }
    if (FS_SYNC_MODULES.has(modTok.value)) {
      return 'fs-sync';
    }
    if (FS_PROMISE_MODULES.has(modTok.value)) {
      return 'fs-promises';
    }
    return null;
  }

  private parseFsCallArgs(scope: Map<string, BindingKind>, allowCallback: boolean): boolean {
    if (!this.matchPunct('(')) {
      return false;
    }
    // First argument MUST be a direct string literal so it can be audited against protected paths and .env*.
    const pathTok = this.consume();
    if (!pathTok || pathTok.kind !== 'string' || pathTok.value.length === 0) {
      return false;
    }
    this.fsPaths.push(pathTok.value);

    if (this.matchPunct(')')) {
      return !allowCallback;
    }
    if (!this.matchPunct(',')) {
      return false;
    }

    if (allowCallback && this.isArrowFunctionStart()) {
      if (!this.parseArrowFunction(scope)) {
        return false;
      }
      return this.matchPunct(')');
    }

    if (!this.parseEncodingArg()) {
      return false;
    }
    if (this.matchPunct(')')) {
      return !allowCallback;
    }
    if (!allowCallback || !this.matchPunct(',')) {
      return false;
    }
    if (!this.parseArrowFunction(scope)) {
      return false;
    }
    return this.matchPunct(')');
  }

  private parseEncodingArg(): boolean {
    const tok = this.peek();
    if (!tok) {
      return false;
    }
    if (tok.kind === 'string') {
      this.consume();
      return ENCODING_REGEX.test(tok.value);
    }
    if (tok.kind === 'punct' && tok.value === '{') {
      this.consume();
      const key = this.consume();
      if (!key || !((key.kind === 'ident' || key.kind === 'string') && key.value === 'encoding')) {
        return false;
      }
      if (!this.matchPunct(':')) {
        return false;
      }
      const val = this.consume();
      if (!val || val.kind !== 'string' || !ENCODING_REGEX.test(val.value)) {
        return false;
      }
      this.matchPunct(',');
      return this.matchPunct('}');
    }
    return false;
  }

  private parseProcessWriteArgs(scope: Map<string, BindingKind>): boolean {
    if (!this.matchPunct('(')) {
      return false;
    }
    if (this.parseExpression(scope) !== 'value') {
      return false;
    }
    if (this.matchPunct(')')) {
      return true;
    }
    if (!this.matchPunct(',')) {
      return false;
    }
    const enc = this.consume();
    if (!enc || enc.kind !== 'string' || !ENCODING_REGEX.test(enc.value)) {
      return false;
    }
    return this.matchPunct(')');
  }

  private parseJsonStringifyArgs(scope: Map<string, BindingKind>): boolean {
    if (!this.matchPunct('(')) {
      return false;
    }
    if (this.parseExpression(scope) !== 'value') {
      return false;
    }
    if (this.matchPunct(')')) {
      return true;
    }
    if (!this.matchPunct(',')) {
      return false;
    }
    // Replacer must be null or undefined (never a function).
    if (!this.matchIdent('null') && !this.matchIdent('undefined')) {
      return false;
    }
    if (this.matchPunct(')')) {
      return true;
    }
    if (!this.matchPunct(',')) {
      return false;
    }
    const space = this.consume();
    if (!space || (space.kind !== 'number' && space.kind !== 'string')) {
      return false;
    }
    return this.matchPunct(')');
  }

  private parseValueArgs(scope: Map<string, BindingKind>, minArgs: number, maxArgs: number): boolean {
    if (!this.matchPunct('(')) {
      return false;
    }
    if (this.matchPunct(')')) {
      return minArgs === 0;
    }
    let count = 0;
    while (true) {
      if (count >= maxArgs) {
        return false;
      }
      if (this.parseExpression(scope) !== 'value') {
        return false;
      }
      count += 1;
      if (this.matchPunct(')')) {
        return count >= minArgs;
      }
      if (!this.matchPunct(',')) {
        return false;
      }
    }
  }

  private parsePromiseCallbackArgs(scope: Map<string, BindingKind>): boolean {
    if (!this.matchPunct('(')) {
      return false;
    }
    if (!this.parseArrowFunction(scope)) {
      return false;
    }
    if (this.matchPunct(')')) {
      return true;
    }
    if (!this.matchPunct(',')) {
      return false;
    }
    if (!this.parseArrowFunction(scope)) {
      return false;
    }
    return this.matchPunct(')');
  }

  private parseCallbackMethodArgs(scope: Map<string, BindingKind>, allowInitialValue: boolean): boolean {
    if (!this.matchPunct('(')) {
      return false;
    }
    if (!this.parseArrowFunction(scope)) {
      return false;
    }
    if (this.matchPunct(')')) {
      return true;
    }
    if (!allowInitialValue || !this.matchPunct(',')) {
      return false;
    }
    if (this.parseExpression(scope) !== 'value') {
      return false;
    }
    return this.matchPunct(')');
  }

  private isArrowFunctionStart(): boolean {
    const first = this.peek(0);
    if (!first) {
      return false;
    }
    if (first.kind === 'ident') {
      const second = this.peek(1);
      return Boolean(second && second.kind === 'punct' && second.value === '=>');
    }
    if (first.kind === 'punct' && first.value === '(') {
      let scan = this.pos + 1;
      while (scan < this.tokens.length) {
        const cur = this.tokens[scan];
        if (!cur) {
          return false;
        }
        if (cur.kind === 'punct' && cur.value === ')') {
          const after = this.tokens[scan + 1];
          return Boolean(after && after.kind === 'punct' && after.value === '=>');
        }
        if (cur.kind === 'ident' || (cur.kind === 'punct' && cur.value === ',')) {
          scan += 1;
          continue;
        }
        return false;
      }
    }
    return false;
  }

  private parseArrowFunction(outerScope: Map<string, BindingKind>): boolean {
    if (!this.enter()) {
      return false;
    }
    try {
      const innerScope = new Map<string, BindingKind>(outerScope);
      const first = this.peek();
      if (!first) {
        return false;
      }
      if (first.kind === 'ident') {
        if (RESERVED_BINDING_NAMES.has(first.value)) {
          return false;
        }
        this.consume();
        innerScope.set(first.value, 'value');
      } else if (first.kind === 'punct' && first.value === '(') {
        this.consume();
        if (!this.matchPunct(')')) {
          while (true) {
            const param = this.consume();
            if (!param || param.kind !== 'ident' || RESERVED_BINDING_NAMES.has(param.value)) {
              return false;
            }
            innerScope.set(param.value, 'value');
            if (this.matchPunct(')')) {
              break;
            }
            if (!this.matchPunct(',')) {
              return false;
            }
          }
        }
      } else {
        return false;
      }
      if (!this.matchPunct('=>')) {
        return false;
      }
      if (this.matchPunct('{')) {
        while (true) {
          while (this.matchPunct(';')) {
            // Skip empty semicolons.
          }
          if (this.matchPunct('}')) {
            return true;
          }
          if (!this.parseStatement(innerScope, true)) {
            return false;
          }
          if (!this.matchPunct(';')) {
            return this.matchPunct('}');
          }
        }
      }
      const body = this.parseExpression(innerScope);
      return body === 'value' || body === 'fs-promise-value';
    } finally {
      this.exit();
    }
  }

  private parseArrayLiteral(scope: Map<string, BindingKind>): ExprKind | null {
    if (!this.matchPunct('[')) {
      return null;
    }
    if (this.matchPunct(']')) {
      return 'value';
    }
    while (true) {
      if (this.parseExpression(scope) !== 'value') {
        return null;
      }
      if (this.matchPunct(']')) {
        return 'value';
      }
      if (!this.matchPunct(',')) {
        return null;
      }
      if (this.matchPunct(']')) {
        return 'value';
      }
    }
  }

  private parseObjectLiteral(scope: Map<string, BindingKind>): ExprKind | null {
    if (!this.matchPunct('{')) {
      return null;
    }
    if (this.matchPunct('}')) {
      return 'value';
    }
    while (true) {
      const key = this.consume();
      if (!key || (key.kind !== 'ident' && key.kind !== 'string')) {
        return null;
      }
      if (FORBIDDEN_MEMBER_NAMES.has(key.value)) {
        return null;
      }
      if (this.matchPunct(':')) {
        if (this.parseExpression(scope) !== 'value') {
          return null;
        }
      } else if (key.kind === 'ident') {
        if (RESERVED_BINDING_NAMES.has(key.value) || scope.get(key.value) !== 'value') {
          return null;
        }
      } else {
        return null;
      }
      if (this.matchPunct('}')) {
        return 'value';
      }
      if (!this.matchPunct(',')) {
        return null;
      }
      if (this.matchPunct('}')) {
        return 'value';
      }
    }
  }
}

export function analyzeReadOnlyNodeInvocation(
  tokens: readonly string[],
): ReadOnlyNodeAnalysis | null {
  const code = extractInlineNodeCode(tokens);
  if (code === null || code.trim().length === 0) {
    return null;
  }
  const tokenized = tokenizeInlineJs(code);
  if (!tokenized) {
    return null;
  }
  const parser = new ReadOnlyNodeParser(tokenized);
  if (!parser.parseProgram()) {
    return null;
  }
  return { readOnly: true, fsPaths: parser.fsPaths };
}
