const FENCE_MARKER_SOURCE = '`{3,}|~{3,}';
const LIST_MARKER_SOURCE = '(?:[-*+]|\\d{1,9}[.)])';
/** A fence marker may follow blockquote markers, list markers, and up to three spaces. */
const FENCE_MARKER_PATTERN = new RegExp(`^[ \\t]{0,3}(${FENCE_MARKER_SOURCE})`);
/** A closing fence marker stands alone after its containers. */
const FENCE_CLOSER_PATTERN = new RegExp(`^(${FENCE_MARKER_SOURCE})[ \\t]*$`);
const LIST_MARKER_PATTERN = new RegExp(`^(${LIST_MARKER_SOURCE})([ \\t]+)`);
const QUOTE_PREFIX_PATTERN = /^(?:[ \t]*>[ \t]?)*/;
const LEADING_WHITESPACE_PATTERN = /^[ \t]*/;
const HEADING_START_PATTERN = /^#{1,6}\s+\S/;
const INDENTED_CODE_INDENT = 4;
const FENCE_CLOSER_MAX_INDENT = 3;

const STRUCTURAL_LINE_PATTERNS: readonly RegExp[] = [
  /^#{1,6}\s+\S/,
  /^\s*\|\s*(?:\*\*)?AC-\d+(?:\*\*)?\s*\|/i,
  /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)?(?:\*\*)?AC-\d+(?:\*\*)?(?:\s*\[[^\]]*\])*\s*(?:[:：\-–—]|\s+[:：\-–—]|$)/i,
  /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)?(?:\*\*)?(AC-\d+)(?:\*\*)?\s*$/i,
];

type ScanMode = 'visible' | 'fence' | 'comment';

export interface MarkdownLine {
  /** Line text with HTML comment content removed. */
  text: string;
  /** True when the line belongs to a fenced or indented code block. */
  code: boolean;
}

interface ScanState {
  mode: ScanMode;
  fence: string;
  quoteDepth: number;
  /** Content indents of the list items that are still open, outermost first. */
  listStack: number[];
  indentedCode: boolean;
  paragraphOpen: boolean;
}

interface LineContainers {
  quoteDepth: number;
  indent: number;
  /** Text after the quote prefix, the list marker, and the leading whitespace. */
  content: string;
  listMarker: string | null;
  /** Column where the content of a list item starts. */
  contentIndent: number;
}

/** Width of a whitespace run, expanding tabs to four-column tab stops. */
function widthOfWhitespace(value: string): number {
  let width = 0;
  for (const char of value) {
    width += char === '\t' ? 4 - (width % 4) : 1;
  }
  return width;
}

/** Content indent of the innermost open list item, or zero when none is open. */
function listBaseIndent(listStack: number[]): number {
  return listStack.length > 0 ? listStack[listStack.length - 1] ?? 0 : 0;
}

function matchesFence(marker: string, fence: string): boolean {
  return fence.length > 0 && marker[0] === fence[0] && marker.length >= fence.length;
}

/**
 * Splits a line into its Markdown containers: blockquote markers, indentation, and an
 * optional list marker.
 */
function parseContainers(line: string): LineContainers {
  const quotePrefix = QUOTE_PREFIX_PATTERN.exec(line)?.[0] ?? '';
  const quoteDepth = (quotePrefix.match(/>/g) ?? []).length;
  const afterQuote = line.slice(quotePrefix.length);
  const whitespace = LEADING_WHITESPACE_PATTERN.exec(afterQuote)?.[0] ?? '';
  const indent = widthOfWhitespace(whitespace);
  const afterIndent = afterQuote.slice(whitespace.length);
  const listMatch = LIST_MARKER_PATTERN.exec(afterIndent);
  if (!listMatch) {
    return {
      quoteDepth,
      indent,
      content: afterIndent,
      listMarker: null,
      contentIndent: 0,
    };
  }
  const marker = listMatch[1] ?? '';
  const spacing = listMatch[2] ?? ' ';
  const contentIndent = indent + marker.length + Math.max(1, Math.min(widthOfWhitespace(spacing), 4));
  return {
    quoteDepth,
    indent,
    content: afterIndent.slice(listMatch[0].length),
    listMarker: marker,
    contentIndent,
  };
}

function scanVisible(line: string): { text: string; mode: ScanMode } {
  let visible = '';
  let rest = line;
  while (rest.length > 0) {
    const open = rest.indexOf('<!--');
    if (open < 0) {
      visible += rest;
      return { text: visible, mode: 'visible' };
    }
    visible += rest.slice(0, open);
    const close = rest.indexOf('-->', open + 4);
    if (close < 0) {
      return { text: visible, mode: 'comment' };
    }
    rest = rest.slice(close + 3);
  }
  return { text: visible, mode: 'visible' };
}

function scanLine(line: string, state: ScanState): MarkdownLine {
  if (state.mode === 'fence') {
    const containers = parseContainers(line);
    const closer = FENCE_CLOSER_PATTERN.exec(containers.content);
    const relativeIndent = containers.indent - listBaseIndent(state.listStack);
    if (
      closer &&
      containers.listMarker === null &&
      containers.quoteDepth === state.quoteDepth &&
      relativeIndent >= 0 &&
      relativeIndent <= FENCE_CLOSER_MAX_INDENT &&
      matchesFence(closer[1] ?? '', state.fence)
    ) {
      state.mode = 'visible';
      state.fence = '';
    }
    state.paragraphOpen = false;
    return { text: line, code: true };
  }

  if (state.mode === 'comment') {
    const close = line.indexOf('-->');
    if (close < 0) {
      state.paragraphOpen = false;
      return { text: '', code: false };
    }
    const scanned = scanVisible(line.slice(close + 3));
    state.mode = scanned.mode;
    return { text: scanned.text, code: false };
  }

  const containers = parseContainers(line);
  const isBlank = line.trim().length === 0;

  if (state.quoteDepth !== containers.quoteDepth) {
    state.listStack = [];
    state.paragraphOpen = false;
    state.quoteDepth = containers.quoteDepth;
  }

  if (!isBlank) {
    while (state.listStack.length > 0 && containers.indent < listBaseIndent(state.listStack)) {
      state.listStack.pop();
    }
  }
  const listBase = listBaseIndent(state.listStack);
  const effectiveIndent = containers.indent - listBase;

  if (state.indentedCode) {
    if (isBlank || effectiveIndent >= INDENTED_CODE_INDENT) {
      state.paragraphOpen = false;
      return { text: line, code: true };
    }
    state.indentedCode = false;
  }

  if (!isBlank && effectiveIndent >= INDENTED_CODE_INDENT && !state.paragraphOpen) {
    state.indentedCode = true;
    state.paragraphOpen = false;
    return { text: line, code: true };
  }

  const fenceMatch = FENCE_MARKER_PATTERN.exec(containers.content);
  if (fenceMatch) {
    state.mode = 'fence';
    state.fence = fenceMatch[1] ?? '';
    state.paragraphOpen = false;
    if (containers.listMarker !== null) {
      state.listStack.push(containers.contentIndent);
    }
    return { text: line, code: true };
  }

  if (containers.listMarker !== null) {
    state.listStack.push(containers.contentIndent);
    state.paragraphOpen = false;
  } else if (isBlank) {
    state.paragraphOpen = false;
  } else if (HEADING_START_PATTERN.test(line)) {
    state.paragraphOpen = false;
  } else {
    state.paragraphOpen = true;
  }

  const scanned = scanVisible(line);
  state.mode = scanned.mode;
  return { text: scanned.text, code: false };
}

/**
 * Classifies every line of a Markdown document as visible text or code, honouring
 * HTML comments, fenced code blocks (also when they open inside a list item or a
 * blockquote), and indented code blocks.
 */
export function scanMarkdown(lines: string[]): MarkdownLine[] {
  const state: ScanState = {
    mode: 'visible',
    fence: '',
    quoteDepth: 0,
    listStack: [],
    indentedCode: false,
    paragraphOpen: false,
  };
  return lines.map((line) => scanLine(line, state));
}

/** True when the line is a fence marker, optionally behind list or blockquote markers. */
export function isFenceMarkerLine(line: string): boolean {
  return FENCE_MARKER_PATTERN.test(parseContainers(line).content);
}

/** Marks every line that belongs to a fenced or indented code block. */
export function codeLineMask(lines: string[]): boolean[] {
  return scanMarkdown(lines).map((entry) => entry.code);
}

export function blankHtmlComments(lines: string[]): string[] {
  return scanMarkdown(lines).map((entry) => entry.text);
}

export function structuralLines(lines: string[]): string[] {
  return scanMarkdown(lines).map((entry) =>
    entry.code && STRUCTURAL_LINE_PATTERNS.some((pattern) => pattern.test(entry.text)) ? '' : entry.text,
  );
}
