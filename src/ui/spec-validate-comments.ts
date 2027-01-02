const FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;
const CLOSING_FENCE_PATTERN = /^\s*(`{3,}|~{3,})\s*$/;
const STRUCTURAL_LINE_PATTERNS: readonly RegExp[] = [
  /^#{1,6}\s+\S/,
  /^\s*\|\s*(?:\*\*)?AC-\d+(?:\*\*)?\s*\|/i,
  /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)?(?:\*\*)?AC-\d+(?:\*\*)?(?:\s*\[[^\]]*\])*\s*(?:[:：\-–—]|\s+[:：\-–—]|$)/i,
  /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)?(?:\*\*)?(AC-\d+)(?:\*\*)?\s*$/i,
];

type ScanMode = 'visible' | 'fence' | 'comment';

function closingFenceMarker(line: string, fence: string): string | null {
  const match = CLOSING_FENCE_PATTERN.exec(line);
  const marker = match?.[1] ?? '';
  return marker[0] === fence[0] && marker.length >= fence.length && fence.length > 0
    ? marker
    : null;
}

function scanLine(line: string, mode: ScanMode, fence: string): {
  text: string;
  mode: ScanMode;
  fence: string;
} {
  if (mode === 'comment') {
    const close = line.indexOf('-->');
    if (close < 0) {
      return { text: '', mode, fence };
    }
    return scanVisible(line.slice(close + 3), fence);
  }
  if (mode === 'fence') {
    if (closingFenceMarker(line, fence) !== null) {
      return { text: line, mode: 'visible', fence: '' };
    }
    return { text: line, mode, fence };
  }
  const fenceMatch = FENCE_PATTERN.exec(line);
  if (fenceMatch) {
    return { text: line, mode: 'fence', fence: fenceMatch[1] ?? '' };
  }
  return scanVisible(line, fence);
}

function scanVisible(line: string, fence: string): { text: string; mode: ScanMode; fence: string } {
  let visible = '';
  let rest = line;
  while (rest.length > 0) {
    const open = rest.indexOf('<!--');
    if (open < 0) {
      visible += rest;
      return { text: visible, mode: 'visible', fence };
    }
    visible += rest.slice(0, open);
    const close = rest.indexOf('-->', open + 4);
    if (close < 0) {
      return { text: visible, mode: 'comment', fence };
    }
    rest = rest.slice(close + 3);
  }
  return { text: visible, mode: 'visible', fence };
}

function scanLines(lines: string[], blankStructuralInFence: boolean): string[] {
  const result: string[] = [];
  let mode: ScanMode = 'visible';
  let fence = '';
  for (const line of lines) {
    const scanned = scanLine(line, mode, fence);
    mode = scanned.mode;
    fence = scanned.fence;
    result.push(
      blankStructuralInFence &&
        mode === 'fence' &&
        fence.length > 0 &&
        STRUCTURAL_LINE_PATTERNS.some((pattern) => pattern.test(scanned.text))
        ? ''
        : scanned.text,
    );
  }
  return result;
}

/**
 * Marks every line that belongs to a fenced code block. The fence opener counts as
 * fenced because it already opens the block; the closing marker does not.
 */
export function fencedLineMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let mode: ScanMode = 'visible';
  let fence = '';
  for (const line of lines) {
    const scanned = scanLine(line, mode, fence);
    mode = scanned.mode;
    fence = scanned.fence;
    mask.push(mode === 'fence');
  }
  return mask;
}

export function blankHtmlComments(lines: string[]): string[] {
  return scanLines(lines, false);
}

export function structuralLines(lines: string[]): string[] {
  return scanLines(lines, true);
}
