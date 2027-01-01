export type ShellSeparator = '&&' | '||' | ';' | '|' | '\n' | '&';

export interface ParsedShellRedirect {
  operator: string;
  fd?: string;
  rawTarget?: string;
  rawTargetQuoted: boolean;
  isBenign: boolean;
  isFileMutating: boolean;
}

export interface ParsedShellToken {
  value: string;
  raw: string;
  wasQuoted: boolean;
}

export interface ParsedProcessSubstitution {
  direction: '<' | '>';
  inner: string;
}

export interface ParsedShellSegment {
  raw: string;
  tokens: ParsedShellToken[];
  redirects: ParsedShellRedirect[];
  commandSubstitutions: string[];
  processSubstitutions: ParsedProcessSubstitution[];
  hasFileRedirect: boolean;
  hasCommandSubstitution: boolean;
  hasUnclosedQuote: boolean;
  hasSubshellGrouping: boolean;
  separatorBefore: ShellSeparator | null;
  separatorAfter: ShellSeparator | null;
  pipesToNext: boolean;
  isPipedTarget: boolean;
}

const REDIRECT_OPERATORS: readonly string[] = [
  '&>>',
  '&>',
  '<<<',
  '<<-',
  '<<',
  '>>',
  '>|',
  '|>',
  '>&',
  '<&',
  '<>',
  '>',
  '<',
];

const OUTPUT_NULL_OPERATORS: ReadonlySet<string> = new Set([
  '>',
  '>>',
  '>|',
  '|>',
  '&>',
  '&>>',
]);

const INPUT_ONLY_OPERATORS: ReadonlySet<string> = new Set([
  '<',
  '<<',
  '<<-',
  '<<<',
  '<&',
]);

const DOUBLE_QUOTE_ESCAPABLE: ReadonlySet<string> = new Set(['"', '\\', '$', '`']);
const BENIGN_OUTPUT_FDS: ReadonlySet<string> = new Set(['1', '2', '-']);
const BENIGN_SOURCE_FDS: ReadonlySet<string> = new Set(['1', '2']);
const BENIGN_NULL_FDS: ReadonlySet<string> = new Set(['1', '2', '&']);
const BENIGN_INPUT_FDS: ReadonlySet<string> = new Set(['0', '-']);

function isHorizontalWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isNewline(ch: string): boolean {
  return ch === '\n' || ch === '\r';
}

function isSeparatorStart(input: string, index: number): boolean {
  const ch = input.charAt(index);
  const next = input.charAt(index + 1);
  if (ch === ';' || isNewline(ch)) {
    return true;
  }
  if (ch === '|') {
    return next !== '>';
  }
  if (ch === '&') {
    return next !== '>';
  }
  return false;
}

/**
 * Locates the end of a heredoc body starting at the first body line. The body ends at the first
 * line matching the delimiter; `<<-` strips leading tabs, while `<<` does not. Delimiters are
 * treated as literal when quoted. Returns null when no terminator line exists.
 */
function findHeredocBodyEnd(
  command: string,
  bodyStart: number,
  rawDelimiter: string,
  delimiterWasQuoted: boolean,
  stripTabs: boolean,
): number | null {
  const delimiter = delimiterWasQuoted
    ? rawDelimiter
    : rawDelimiter.replace(/[\\'"]/g, '');
  if (delimiter.length === 0) {
    return null;
  }
  let lineStart = bodyStart;
  while (lineStart <= command.length) {
    const lineEnd = command.indexOf('\n', lineStart);
    const line = command.slice(lineStart, lineEnd === -1 ? command.length : lineEnd);
    const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
    if (candidate === delimiter || (candidate.endsWith('\r') && candidate.slice(0, -1) === delimiter)) {
      return lineEnd === -1 ? command.length : lineEnd + 1;
    }
    if (lineEnd === -1) {
      return null;
    }
    lineStart = lineEnd + 1;
  }
  return null;
}

function matchRedirectOperator(input: string, index: number): string | null {
  for (const op of REDIRECT_OPERATORS) {
    if (input.startsWith(op, index)) {
      return op;
    }
  }
  return null;
}

function isStandaloneBraceBoundary(input: string, index: number): boolean {
  if (index >= input.length) {
    return true;
  }
  const ch = input.charAt(index);
  return (
    isHorizontalWhitespace(ch) ||
    isSeparatorStart(input, index) ||
    ch === '(' ||
    ch === ')' ||
    ch === '>' ||
    ch === '<'
  );
}

interface ScanResult {
  raw: string;
  inner: string;
  endIndex: number;
  unclosed: boolean;
}

function decodeAnsiCQuote(
  input: string,
  startIndex: number,
): { value: string; raw: string; endIndex: number; unclosed: boolean } {
  let raw = "$'";
  let value = '';
  let i = startIndex + 2;

  while (i < input.length) {
    const ch = input.charAt(i);
    if (ch === "'") {
      raw += ch;
      return { value, raw, endIndex: i + 1, unclosed: false };
    }
    if (ch === '\\' && i + 1 < input.length) {
      const next = input.charAt(i + 1);
      if (next === 'a') {
        raw += '\\a';
        value += String.fromCharCode(0x07);
        i += 2;
        continue;
      }
      if (next === 'b') {
        raw += '\\b';
        value += '\b';
        i += 2;
        continue;
      }
      if (next === 'e' || next === 'E') {
        raw += `\\${next}`;
        value += String.fromCharCode(0x1b);
        i += 2;
        continue;
      }
      if (next === 'f') {
        raw += '\\f';
        value += '\f';
        i += 2;
        continue;
      }
      if (next === 'n') {
        raw += '\\n';
        value += '\n';
        i += 2;
        continue;
      }
      if (next === 'r') {
        raw += '\\r';
        value += '\r';
        i += 2;
        continue;
      }
      if (next === 't') {
        raw += '\\t';
        value += '\t';
        i += 2;
        continue;
      }
      if (next === 'v') {
        raw += '\\v';
        value += '\v';
        i += 2;
        continue;
      }
      if (next === '\\' || next === "'" || next === '"' || next === '?') {
        raw += `\\${next}`;
        value += next;
        i += 2;
        continue;
      }
      if (next === 'x') {
        const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(input.slice(i + 2, i + 4));
        if (hexMatch && hexMatch[0]) {
          raw += `\\x${hexMatch[0]}`;
          value += String.fromCharCode(Number.parseInt(hexMatch[0], 16));
          i += 2 + hexMatch[0].length;
          continue;
        }
      }
      if (next === 'u' || next === 'U') {
        const maxLen = next === 'u' ? 4 : 8;
        const hexMatch = new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`).exec(
          input.slice(i + 2, i + 2 + maxLen),
        );
        if (hexMatch && hexMatch[0]) {
          const cp = Number.parseInt(hexMatch[0], 16);
          raw += `\\${next}${hexMatch[0]}`;
          if (cp >= 0 && cp <= 0x10ffff) {
            value += String.fromCodePoint(cp);
          } else {
            value += `\\${next}${hexMatch[0]}`;
          }
          i += 2 + hexMatch[0].length;
          continue;
        }
      }
      if (next >= '0' && next <= '7') {
        const octMatch = /^[0-7]{1,3}/.exec(input.slice(i + 1, i + 4));
        if (octMatch && octMatch[0]) {
          raw += `\\${octMatch[0]}`;
          value += String.fromCharCode(Number.parseInt(octMatch[0], 8) & 0xff);
          i += 1 + octMatch[0].length;
          continue;
        }
      }
      if (next === 'c' && i + 2 < input.length) {
        const ctrl = input.charAt(i + 2);
        raw += `\\c${ctrl}`;
        value += String.fromCharCode(ctrl.charCodeAt(0) & 0x1f);
        i += 3;
        continue;
      }
      raw += `\\${next}`;
      value += `\\${next}`;
      i += 2;
      continue;
    }
    raw += ch;
    value += ch;
    i += 1;
  }

  return { value, raw, endIndex: input.length, unclosed: true };
}

function scanBacktickSubstitution(
  input: string,
  startIndex: number,
  insideDoubleQuote: boolean,
): ScanResult {
  let raw = '`';
  let inner = '';
  let i = startIndex + 1;

  while (i < input.length) {
    const ch = input.charAt(i);
    if (ch === '\\' && i + 1 < input.length) {
      const next = input.charAt(i + 1);
      if (next === '`' || next === '\\' || next === '$' || (insideDoubleQuote && next === '"')) {
        raw += ch + next;
        inner += next;
        i += 2;
        continue;
      }
    }
    if (ch === '`') {
      raw += ch;
      return { raw, inner, endIndex: i + 1, unclosed: false };
    }
    raw += ch;
    inner += ch;
    i += 1;
  }

  return { raw, inner, endIndex: input.length, unclosed: true };
}

function scanBalancedParen(input: string, openParenIndex: number): ScanResult {
  const prefix = input.charAt(openParenIndex - 1);
  let raw = `${prefix}(`;
  let inner = '';
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let i = openParenIndex + 1;

  while (i < input.length) {
    const ch = input.charAt(i);
    const next = input.charAt(i + 1);

    if (inSingle) {
      raw += ch;
      inner += ch;
      if (ch === "'") {
        inSingle = false;
      }
      i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && i + 1 < input.length) {
        raw += ch + next;
        inner += ch + next;
        i += 2;
        continue;
      }
      if (ch === '`') {
        const sub = scanBacktickSubstitution(input, i, true);
        raw += sub.raw;
        inner += sub.raw;
        i = sub.endIndex;
        if (sub.unclosed) {
          return { raw, inner, endIndex: i, unclosed: true };
        }
        continue;
      }
      if (ch === '$' && next === '(') {
        const nested = scanBalancedParen(input, i + 1);
        raw += nested.raw;
        inner += nested.raw;
        i = nested.endIndex;
        if (nested.unclosed) {
          return { raw, inner, endIndex: i, unclosed: true };
        }
        continue;
      }
      raw += ch;
      inner += ch;
      if (ch === '"') {
        inDouble = false;
      }
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      raw += ch + next;
      inner += ch + next;
      i += 2;
      continue;
    }
    if (ch === '$' && next === "'") {
      const ansi = decodeAnsiCQuote(input, i);
      raw += ansi.raw;
      inner += ansi.raw;
      i = ansi.endIndex;
      if (ansi.unclosed) {
        return { raw, inner, endIndex: i, unclosed: true };
      }
      continue;
    }
    if (ch === '$' && next === '"') {
      raw += '$';
      inner += '$';
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      raw += ch;
      inner += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      raw += ch;
      inner += ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      const sub = scanBacktickSubstitution(input, i, false);
      raw += sub.raw;
      inner += sub.raw;
      i = sub.endIndex;
      if (sub.unclosed) {
        return { raw, inner, endIndex: i, unclosed: true };
      }
      continue;
    }
    if (ch === '(') {
      depth += 1;
      raw += ch;
      inner += ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      raw += ch;
      if (depth === 0) {
        return { raw, inner, endIndex: i + 1, unclosed: false };
      }
      inner += ch;
      i += 1;
      continue;
    }

    raw += ch;
    inner += ch;
    i += 1;
  }

  return { raw, inner, endIndex: input.length, unclosed: true };
}

interface WordReadResult {
  hasWord: boolean;
  value: string;
  raw: string;
  wasQuoted: boolean;
  commandSubstitutions: string[];
  processSubstitutions: ParsedProcessSubstitution[];
  hasCommandSubstitution: boolean;
  hasUnclosedQuote: boolean;
  endIndex: number;
}

function readShellWord(
  input: string,
  startIndex: number,
  stopOnOperators: boolean,
): WordReadResult {
  let i = startIndex;
  let hasWord = false;
  let value = '';
  let raw = '';
  let wasQuoted = false;
  const commandSubstitutions: string[] = [];
  const processSubstitutions: ParsedProcessSubstitution[] = [];
  let hasCommandSubstitution = false;
  let hasUnclosedQuote = false;

  while (i < input.length) {
    const ch = input.charAt(i);
    const next = input.charAt(i + 1);

    if (isHorizontalWhitespace(ch)) {
      break;
    }
    if (stopOnOperators) {
      if (
        isSeparatorStart(input, i) ||
        ch === '(' ||
        ch === ')' ||
        (ch === '$' && next === '(') === false && (ch === '<' || ch === '>') && next !== '('
      ) {
        break;
      }
      if (ch === '&' && next === '>') {
        break;
      }
    }

    if (ch === '$' && next === "'") {
      const ansi = decodeAnsiCQuote(input, i);
      hasWord = true;
      wasQuoted = true;
      raw += ansi.raw;
      value += ansi.value;
      if (ansi.unclosed) {
        hasUnclosedQuote = true;
      }
      i = ansi.endIndex;
      continue;
    }

    if (ch === '$' && next === '"') {
      raw += '$';
      i += 1;
      continue;
    }

    if (ch === "'") {
      hasWord = true;
      wasQuoted = true;
      raw += ch;
      i += 1;
      let closed = false;
      while (i < input.length) {
        const innerCh = input.charAt(i);
        raw += innerCh;
        i += 1;
        if (innerCh === "'") {
          closed = true;
          break;
        }
        value += innerCh;
      }
      if (!closed) {
        hasUnclosedQuote = true;
      }
      continue;
    }

    if (ch === '"') {
      hasWord = true;
      wasQuoted = true;
      raw += ch;
      i += 1;
      let closed = false;
      while (i < input.length) {
        const innerCh = input.charAt(i);
        const innerNext = input.charAt(i + 1);
        if (innerCh === '\\' && i + 1 < input.length) {
          if (innerNext === '\r' && input.charAt(i + 2) === '\n') {
            raw += '\\\r\n';
            i += 3;
            continue;
          }
          if (innerNext === '\n') {
            raw += '\\\n';
            i += 2;
            continue;
          }
          if (DOUBLE_QUOTE_ESCAPABLE.has(innerNext)) {
            raw += innerCh + innerNext;
            value += innerNext;
            i += 2;
            continue;
          }
          raw += innerCh;
          value += innerCh;
          i += 1;
          continue;
        }
        if (innerCh === '$' && innerNext === '(') {
          const sub = scanBalancedParen(input, i + 1);
          raw += sub.raw;
          value += sub.raw;
          commandSubstitutions.push(sub.inner);
          hasCommandSubstitution = true;
          if (sub.unclosed) {
            hasUnclosedQuote = true;
          }
          i = sub.endIndex;
          continue;
        }
        if (innerCh === '`') {
          const sub = scanBacktickSubstitution(input, i, true);
          raw += sub.raw;
          value += sub.raw;
          commandSubstitutions.push(sub.inner);
          hasCommandSubstitution = true;
          if (sub.unclosed) {
            hasUnclosedQuote = true;
          }
          i = sub.endIndex;
          continue;
        }
        raw += innerCh;
        i += 1;
        if (innerCh === '"') {
          closed = true;
          break;
        }
        value += innerCh;
      }
      if (!closed) {
        hasUnclosedQuote = true;
      }
      continue;
    }

    if (ch === '\\') {
      if (next === '\r' && input.charAt(i + 2) === '\n') {
        raw += '\\\r\n';
        i += 3;
        continue;
      }
      if (next === '\n') {
        raw += '\\\n';
        i += 2;
        continue;
      }
      if (i + 1 < input.length) {
        hasWord = true;
        wasQuoted = true;
        raw += ch + next;
        value += next;
        i += 2;
        continue;
      }
      hasWord = true;
      raw += ch;
      value += ch;
      i += 1;
      continue;
    }

    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      hasWord = true;
      const sub = scanBalancedParen(input, i + 1);
      raw += sub.raw;
      value += sub.raw;
      commandSubstitutions.push(sub.inner);
      if (ch === '<' || ch === '>') {
        processSubstitutions.push({ direction: ch, inner: sub.inner });
      }
      hasCommandSubstitution = true;
      if (sub.unclosed) {
        hasUnclosedQuote = true;
      }
      i = sub.endIndex;
      continue;
    }

    if (ch === '`') {
      hasWord = true;
      const sub = scanBacktickSubstitution(input, i, false);
      raw += sub.raw;
      value += sub.raw;
      commandSubstitutions.push(sub.inner);
      hasCommandSubstitution = true;
      if (sub.unclosed) {
        hasUnclosedQuote = true;
      }
      i = sub.endIndex;
      continue;
    }

    hasWord = true;
    raw += ch;
    value += ch;
    i += 1;
  }

  return {
    hasWord,
    value,
    raw,
    wasQuoted,
    commandSubstitutions,
    processSubstitutions,
    hasCommandSubstitution,
    hasUnclosedQuote,
    endIndex: i,
  };
}

function classifyRedirect(
  operator: string,
  fd: string | undefined,
  rawTarget: string | undefined,
  rawTargetQuoted: boolean,
  targetHasSubstitution: boolean,
): { isBenign: boolean; isFileMutating: boolean } {
  if (rawTarget === undefined || rawTarget.length === 0) {
    return { isBenign: false, isFileMutating: true };
  }

  if (
    operator === '>&' &&
    (fd === undefined || BENIGN_SOURCE_FDS.has(fd)) &&
    !rawTargetQuoted &&
    !targetHasSubstitution &&
    BENIGN_OUTPUT_FDS.has(rawTarget)
  ) {
    return { isBenign: true, isFileMutating: false };
  }

  if (
    OUTPUT_NULL_OPERATORS.has(operator) &&
    (fd === undefined || BENIGN_NULL_FDS.has(fd)) &&
    !targetHasSubstitution &&
    rawTarget === '/dev/null'
  ) {
    return { isBenign: true, isFileMutating: false };
  }

  if (
    operator === '<' &&
    (fd === undefined || fd === '0') &&
    !targetHasSubstitution &&
    rawTarget === '/dev/null'
  ) {
    return { isBenign: true, isFileMutating: false };
  }

  if (
    operator === '<&' &&
    !rawTargetQuoted &&
    !targetHasSubstitution &&
    BENIGN_INPUT_FDS.has(rawTarget)
  ) {
    return { isBenign: true, isFileMutating: false };
  }

  if (INPUT_ONLY_OPERATORS.has(operator)) {
    return { isBenign: false, isFileMutating: false };
  }

  return { isBenign: false, isFileMutating: true };
}

function createEmptySegment(
  startIndex: number,
  separatorBefore: ShellSeparator | null,
  hasSubshellGrouping: boolean,
): {
  startIndex: number;
  tokens: ParsedShellToken[];
  redirects: ParsedShellRedirect[];
  commandSubstitutions: string[];
  processSubstitutions: ParsedProcessSubstitution[];
  hasFileRedirect: boolean;
  hasCommandSubstitution: boolean;
  hasUnclosedQuote: boolean;
  hasSubshellGrouping: boolean;
  separatorBefore: ShellSeparator | null;
} {
  return {
    startIndex,
    tokens: [],
    redirects: [],
    commandSubstitutions: [],
    processSubstitutions: [],
    hasFileRedirect: false,
    hasCommandSubstitution: false,
    hasUnclosedQuote: false,
    hasSubshellGrouping,
    separatorBefore,
  };
}

function hasSegmentContent(seg: ReturnType<typeof createEmptySegment>): boolean {
  return (
    seg.tokens.length > 0 ||
    seg.redirects.length > 0 ||
    seg.commandSubstitutions.length > 0 ||
    seg.hasUnclosedQuote
  );
}

export function parseShellCommand(command: string): ParsedShellSegment[] {
  const segments: ParsedShellSegment[] = [];
  let groupDepth = 0;
  let braceDepth = 0;
  let pendingSeparatorBefore: ShellSeparator | null = null;
  let current = createEmptySegment(0, null, false);

  let tokActive = false;
  let tokValue = '';
  let tokRaw = '';
  let tokWasQuoted = false;
  const pendingHeredocs: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }> = [];
  let pendingHeredocSegmentStart: number | null = null;

  const flushToken = (): void => {
    if (!tokActive) {
      return;
    }
    current.tokens.push({ value: tokValue, raw: tokRaw, wasQuoted: tokWasQuoted });
    tokActive = false;
    tokValue = '';
    tokRaw = '';
    tokWasQuoted = false;
  };

  const finishSegment = (endIndex: number, separatorAfter: ShellSeparator | null): void => {
    flushToken();
    if (hasSegmentContent(current)) {
      segments.push({
        raw: command.slice(current.startIndex, endIndex).trim(),
        tokens: current.tokens,
        redirects: current.redirects,
        commandSubstitutions: current.commandSubstitutions,
        processSubstitutions: current.processSubstitutions,
        hasFileRedirect: current.hasFileRedirect,
        hasCommandSubstitution: current.hasCommandSubstitution,
        hasUnclosedQuote: current.hasUnclosedQuote,
        hasSubshellGrouping: current.hasSubshellGrouping,
        separatorBefore: current.separatorBefore,
        separatorAfter,
        pipesToNext: separatorAfter === '|',
        isPipedTarget: current.separatorBefore === '|',
      });
    }
    pendingSeparatorBefore = separatorAfter;
    current = createEmptySegment(endIndex, pendingSeparatorBefore, groupDepth > 0 || braceDepth > 0);
  };

  let i = 0;
  while (i < command.length) {
    const ch = command.charAt(i);
    const next = command.charAt(i + 1);

    // Horizontal whitespace ends the current token.
    if (isHorizontalWhitespace(ch)) {
      flushToken();
      i += 1;
      continue;
    }

    // Word-start `#` starts an unquoted POSIX comment until the next newline.
    if (ch === '#' && !tokActive) {
      while (i < command.length && !isNewline(command.charAt(i))) {
        i += 1;
      }
      continue;
    }

    // Unquoted line continuation (`\` + newline)
    if (ch === '\\' && next === '\r' && command.charAt(i + 2) === '\n') {
      i += 3;
      continue;
    }
    if (ch === '\\' && next === '\n') {
      i += 2;
      continue;
    }

    // Unquoted separators (check `|>` and `&>` first so they are parsed as redirects).
    if (ch === '&' && next === '&') {
      finishSegment(i, '&&');
      i += 2;
      current.startIndex = i;
      continue;
    }
    if (ch === '|' && next === '|') {
      finishSegment(i, '||');
      i += 2;
      current.startIndex = i;
      continue;
    }
    if (ch === '|' && next === '&') {
      finishSegment(i, '|');
      i += 2;
      current.startIndex = i;
      continue;
    }
    if (ch === '|' && next !== '>') {
      finishSegment(i, '|');
      i += 1;
      current.startIndex = i;
      continue;
    }
    if (ch === ';') {
      finishSegment(i, ';');
      i += 1;
      current.startIndex = i;
      continue;
    }
    if (isNewline(ch)) {
      const step = ch === '\r' && next === '\n' ? 2 : 1;
      finishSegment(i, '\n');
      i += step;
      current.startIndex = i;
      while (pendingHeredocs.length > 0) {
        const heredoc = pendingHeredocs.shift();
        if (!heredoc) {
          break;
        }
        const bodyEnd = findHeredocBodyEnd(
          command,
          i,
          heredoc.delimiter,
          heredoc.quoted,
          heredoc.stripTabs,
        );
        if (bodyEnd === null) {
          current.hasUnclosedQuote = true;
          if (pendingHeredocSegmentStart !== null) {
            for (const segment of segments.slice(pendingHeredocSegmentStart)) {
              segment.hasUnclosedQuote = true;
            }
          }
          i = command.length;
          break;
        }
        i = bodyEnd;
        current.startIndex = i;
      }
      if (pendingHeredocs.length === 0) {
        pendingHeredocSegmentStart = null;
      }
      continue;
    }
    if (ch === '&' && next !== '>') {
      finishSegment(i, '&');
      i += 1;
      current.startIndex = i;
      continue;
    }

    // Subshell grouping `(` / `)`
    if (ch === '(') {
      flushToken();
      groupDepth += 1;
      if (hasSegmentContent(current)) {
        current.hasSubshellGrouping = true;
        finishSegment(i, null);
      } else {
        current.hasSubshellGrouping = true;
      }
      i += 1;
      current.startIndex = i;
      continue;
    }
    if (ch === ')') {
      flushToken();
      if (groupDepth > 0) {
        groupDepth -= 1;
      }
      current.hasSubshellGrouping = true;
      i += 1;
      // Attach any trailing redirects/pipe directly to the closing grouped segment.
      let lookahead = i;
      while (lookahead < command.length && isHorizontalWhitespace(command.charAt(lookahead))) {
        lookahead += 1;
      }
      if (
        (command.charAt(lookahead) === '<' || command.charAt(lookahead) === '>') &&
        command.charAt(lookahead + 1) !== '('
      ) {
        i = lookahead;
        continue;
      }
      if (command.startsWith('&>', lookahead) || command.startsWith('|>', lookahead)) {
        i = lookahead;
        continue;
      }
      if (command.charAt(lookahead) === '|' && command.charAt(lookahead + 1) !== '|' && command.charAt(lookahead + 1) !== '>') {
        const sep: ShellSeparator = '|';
        const step = command.charAt(lookahead + 1) === '&' ? 2 : 1;
        finishSegment(lookahead, sep);
        i = lookahead + step;
        current.startIndex = i;
        continue;
      }
      finishSegment(i, null);
      current.startIndex = i;
      continue;
    }

    // Brace grouping `{` / `}` only when standing alone as a shell keyword.
    if (ch === '{' && !tokActive && isStandaloneBraceBoundary(command, i + 1)) {
      braceDepth += 1;
      current.hasSubshellGrouping = true;
      i += 1;
      current.startIndex = i;
      continue;
    }
    if (ch === '}' && !tokActive && braceDepth > 0 && isStandaloneBraceBoundary(command, i + 1)) {
      braceDepth -= 1;
      current.hasSubshellGrouping = true;
      i += 1;
      let lookahead = i;
      while (lookahead < command.length && isHorizontalWhitespace(command.charAt(lookahead))) {
        lookahead += 1;
      }
      if (
        (command.charAt(lookahead) === '<' || command.charAt(lookahead) === '>') &&
        command.charAt(lookahead + 1) !== '('
      ) {
        i = lookahead;
        continue;
      }
      if (command.startsWith('&>', lookahead) || command.startsWith('|>', lookahead)) {
        i = lookahead;
        continue;
      }
      if (command.charAt(lookahead) === '|' && command.charAt(lookahead + 1) !== '|' && command.charAt(lookahead + 1) !== '>') {
        const step = command.charAt(lookahead + 1) === '&' ? 2 : 1;
        finishSegment(lookahead, '|');
        i = lookahead + step;
        current.startIndex = i;
        continue;
      }
      finishSegment(i, null);
      current.startIndex = i;
      continue;
    }

    // Process substitution `<(...)` / `>(...)` and command substitution `$(...)`
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const sub = scanBalancedParen(command, i + 1);
      tokActive = true;
      tokValue += sub.raw;
      tokRaw += sub.raw;
      current.commandSubstitutions.push(sub.inner);
      if (ch === '<' || ch === '>') {
        current.processSubstitutions.push({ direction: ch, inner: sub.inner });
      }
      current.hasCommandSubstitution = true;
      if (sub.unclosed) {
        current.hasUnclosedQuote = true;
      }
      i = sub.endIndex;
      continue;
    }

    // Redirection operators
    const redirectOp = matchRedirectOperator(command, i);
    if (redirectOp !== null) {
      let fd: string | undefined;
      if (
        tokActive &&
        !tokWasQuoted &&
        tokRaw === tokValue &&
        /^[0-9]+$/.test(tokValue) &&
        (redirectOp.startsWith('>') || redirectOp.startsWith('<'))
      ) {
        fd = tokValue;
        tokActive = false;
        tokValue = '';
        tokRaw = '';
        tokWasQuoted = false;
      } else {
        flushToken();
      }

      i += redirectOp.length;
      while (i < command.length && isHorizontalWhitespace(command.charAt(i))) {
        i += 1;
      }
      const targetWord = readShellWord(command, i, true);
      i = targetWord.endIndex;

      if (targetWord.hasCommandSubstitution) {
        current.hasCommandSubstitution = true;
        current.commandSubstitutions.push(...targetWord.commandSubstitutions);
        current.processSubstitutions.push(...targetWord.processSubstitutions);
      }
      if (targetWord.hasUnclosedQuote) {
        current.hasUnclosedQuote = true;
      }

      const rawTarget = targetWord.hasWord ? targetWord.value : undefined;
      const classification = classifyRedirect(
        redirectOp,
        fd,
        rawTarget,
        targetWord.wasQuoted,
        targetWord.hasCommandSubstitution,
      );

      const redirect: ParsedShellRedirect = {
        operator: redirectOp,
        rawTargetQuoted: targetWord.wasQuoted,
        isBenign: classification.isBenign,
        isFileMutating: classification.isFileMutating,
      };
      if (fd !== undefined) {
        redirect.fd = fd;
      }
      if (rawTarget !== undefined) {
        redirect.rawTarget = rawTarget;
      }
      current.redirects.push(redirect);
      if (classification.isFileMutating) {
        current.hasFileRedirect = true;
      }
      // Heredoc bodies are data, not shell. Queue the delimiter and skip the body only after
      // parsing the rest of this command line, preserving same-line `&&` / `;` commands.
      if ((redirectOp === '<<' || redirectOp === '<<-') && rawTarget !== undefined) {
        if (pendingHeredocSegmentStart === null) {
          pendingHeredocSegmentStart = segments.length;
        }
        pendingHeredocs.push({
          delimiter: rawTarget,
          quoted: targetWord.wasQuoted,
          stripTabs: redirectOp === '<<-',
        });
      }
      continue;
    }

    // Read normal shell word chunk (stopping at whitespace or unquoted operators)
    const word = readShellWord(command, i, true);
    if (word.hasWord) {
      tokActive = true;
      tokValue += word.value;
      tokRaw += word.raw;
      if (word.wasQuoted) {
        tokWasQuoted = true;
      }
      if (word.hasCommandSubstitution) {
        current.hasCommandSubstitution = true;
        current.commandSubstitutions.push(...word.commandSubstitutions);
        current.processSubstitutions.push(...word.processSubstitutions);
      }
      if (word.hasUnclosedQuote) {
        current.hasUnclosedQuote = true;
      }
      i = word.endIndex;
      continue;
    }

    // Defensive fallback to guarantee forward progress.
    tokActive = true;
    tokValue += ch;
    tokRaw += ch;
    i += 1;
  }

  // A heredoc declared at the very end of input (no newline ever triggers body scanning) is
  // necessarily unterminated; fail closed on the segment(s) carrying the pending heredoc.
  if (pendingHeredocs.length > 0) {
    current.hasUnclosedQuote = true;
    if (pendingHeredocSegmentStart !== null) {
      for (const segment of segments.slice(pendingHeredocSegmentStart)) {
        segment.hasUnclosedQuote = true;
      }
    }
  }

  finishSegment(command.length, null);
  return segments;
}
