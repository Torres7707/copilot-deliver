import path from 'node:path';

export type EvidenceMode = 'ui' | 'logic';

export interface AcceptanceCriterion {
  id: string;
  description: string;
  /** Evidence contract required for this criterion. Always populated; defaults to 'ui'. */
  evidenceMode: EvidenceMode;
  /** Declared coverage scope (repo-relative source files). Empty when unspecified. */
  sourceFiles: string[];
}

export interface ParsedSpec {
  slug: string;
  title: string;
  sourcePath?: string;
  acceptanceCriteria: AcceptanceCriterion[];
  outOfScope: string[];
  contractSection: string;
  raw: string;
}

const AC_ID_GLOBAL_PATTERN = /(?<![A-Za-z0-9_])AC-(\d+)(?![A-Za-z0-9_])/gi;
const AC_TABLE_ROW_PATTERN = /^\s*\|\s*(?:\*\*)?(AC-\d+)(?:\*\*)?\s*\|\s*([^|]+?)\s*(?:\|.*)?$/i;
const AC_LINE_PATTERN =
  /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)?(?:\*\*)?(AC-\d+)(?:\*\*)?\s*(?:[:：\-–—]\s*|\s+[:：\-–—]\s*)(.+?)\s*$/i;
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*$/;
const OUT_OF_SCOPE_HEADING_PATTERN = /(out of scope|non-goals?|范围外)/i;
const CONTRACT_HEADING_PATTERN = /(contract|api|interface|schema|接口|契约)/i;
const INLINE_OUT_OF_SCOPE_PATTERN =
  /^\s*[-*+]\s*(?:\*\*)?(?:out of scope|non-goals?|范围外)(?:（[^）]*）|\([^)]*\))?(?:\*\*)?\s*[:：]\s*(.*)$/i;
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+\.)\s+(.+?)\s*$/;

/** [ui], [logic], [evidence: ui], [evidence: logic], [界面], [逻辑] (case-insensitive). */
const MODE_TAG_PATTERN =
  /\[\s*(?:(?:evidence|证据)(?:\s*mode|模式)?\s*[:：]\s*)?(ui|logic|界面|逻辑)\s*\]/gi;
/** Any [evidence: ...] / [证据: ...] tag with an unrecognized value still normalizes to 'ui'. */
const GENERIC_EVIDENCE_TAG_PATTERN =
  /\[\s*(?:evidence|证据)(?:\s*mode|模式)?\s*[:：]\s*([^\]]*)\]/gi;
/** [sources: ...], [source: ...], [sourceFiles: ...], [源文件: ...] */
const SOURCE_TAG_PATTERN = /\[\s*(?:sources?|sourceFiles|源文件)\s*[:：]\s*([^\]]*)\]/gi;

const EVIDENCE_COLUMN_HEADERS: ReadonlySet<string> = new Set([
  'evidence',
  'evidence mode',
  '证据',
  '证据模式',
]);

const SOURCE_COLUMN_HEADERS: ReadonlySet<string> = new Set([
  'source files',
  'sources',
  'source',
  '源文件',
  '覆盖范围',
  '覆盖文件',
]);

function compareAcIds(a: string, b: string): number {
  const numA = Number.parseInt(a.replace(/^AC-/i, ''), 10);
  const numB = Number.parseInt(b.replace(/^AC-/i, ''), 10);
  if (numA !== numB) {
    return numA - numB;
  }
  return a.localeCompare(b);
}

function slugify(value: string): string {
  const ascii = value
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii.length > 0 ? ascii : 'spec';
}

function isSeparatorRow(line: string): boolean {
  return /^\s*\|?[\s:-]+\|[\s|:-]+\s*$/.test(line);
}

function normalizeDescription(text: string): string {
  return text.replace(/^\*\*|\*\*$/g, '').replace(/\s+/g, ' ').trim();
}

function normalizeModeToken(value: string): EvidenceMode | null {
  const token = value.replace(/[*`]/g, '').trim().toLowerCase();
  if (token === 'ui' || token === '界面') {
    return 'ui';
  }
  if (token === 'logic' || token === '逻辑') {
    return 'logic';
  }
  return null;
}

function splitSourceFiles(value: string): string[] {
  return value
    .split(/[,;，、\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

interface InlineTags {
  mode?: EvidenceMode;
  sourceFiles: string[];
}

/**
 * Removes evidence-mode and source-file tags from a line and reports what they declared.
 * Unrecognized [evidence: ...] values normalize to 'ui' (the strict default).
 */
function extractInlineTags(line: string): { cleaned: string; tags: InlineTags } {
  const sourceFiles: string[] = [];
  let mode: EvidenceMode | undefined;

  let cleaned = line.replace(SOURCE_TAG_PATTERN, (_full, content: string) => {
    sourceFiles.push(...splitSourceFiles(content ?? ''));
    return ' ';
  });

  cleaned = cleaned.replace(MODE_TAG_PATTERN, (_full, token: string) => {
    const normalized = normalizeModeToken(token ?? '');
    if (normalized !== null && mode === undefined) {
      mode = normalized;
    }
    return ' ';
  });

  cleaned = cleaned.replace(GENERIC_EVIDENCE_TAG_PATTERN, ' ');

  return { cleaned, tags: { mode, sourceFiles } };
}

function isTableRow(line: string): boolean {
  return /^\s*\|/.test(line);
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function normalizeHeaderCell(cell: string): string {
  return cell.replace(/[*`]/g, '').trim().toLowerCase();
}

export function extractAcIds(content: string): string[] {
  const seen = new Set<string>();
  AC_ID_GLOBAL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AC_ID_GLOBAL_PATTERN.exec(content)) !== null) {
    const digits = match[1];
    if (digits !== undefined) {
      seen.add(`AC-${Number.parseInt(digits, 10)}`);
    }
  }
  return [...seen].sort(compareAcIds);
}

interface TableColumnContext {
  evidenceIndex: number | null;
  sourceIndex: number | null;
}

/**
 * Maps every row of a table that declares an Evidence / Source Files header column to the
 * column indexes of that header. Tables without such a header keep the default mode.
 */
function buildTableColumnContexts(lines: string[]): Map<number, TableColumnContext> {
  const contexts = new Map<number, TableColumnContext>();
  let index = 0;

  while (index < lines.length) {
    if (!isTableRow(lines[index] ?? '')) {
      index += 1;
      continue;
    }

    const start = index;
    while (index < lines.length && isTableRow(lines[index] ?? '')) {
      index += 1;
    }
    const end = index;

    let headerRow = -1;
    for (let row = start; row < end && row < start + 3; row += 1) {
      const candidate = lines[row] ?? '';
      if (isSeparatorRow(candidate)) {
        continue;
      }
      headerRow = row;
      break;
    }
    if (headerRow < 0) {
      continue;
    }

    const headerCells = splitTableCells(lines[headerRow] ?? '');
    const evidenceIndex = headerCells.findIndex((cell) =>
      EVIDENCE_COLUMN_HEADERS.has(normalizeHeaderCell(cell)),
    );
    const sourceIndex = headerCells.findIndex((cell) =>
      SOURCE_COLUMN_HEADERS.has(normalizeHeaderCell(cell)),
    );
    if (evidenceIndex < 0 && sourceIndex < 0) {
      continue;
    }

    const context: TableColumnContext = {
      evidenceIndex: evidenceIndex >= 0 ? evidenceIndex : null,
      sourceIndex: sourceIndex >= 0 ? sourceIndex : null,
    };
    for (let row = headerRow + 1; row < end; row += 1) {
      contexts.set(row, context);
    }
  }

  return contexts;
}

function extractAcceptanceCriteria(lines: string[]): AcceptanceCriterion[] {
  const criteria = new Map<string, AcceptanceCriterion>();

  const record = (
    rawId: string,
    rawDescription: string,
    mode: EvidenceMode,
    sourceFiles: string[],
  ): void => {
    const num = Number.parseInt(rawId.replace(/^AC-/i, ''), 10);
    if (Number.isNaN(num)) {
      return;
    }
    const id = `AC-${num}`;
    const description = normalizeDescription(rawDescription);
    const existing = criteria.get(id);
    if (existing === undefined) {
      criteria.set(id, {
        id,
        description,
        evidenceMode: mode,
        sourceFiles: [...sourceFiles],
      });
      return;
    }
    if (existing.description.length === 0 && description.length > 0) {
      existing.description = description;
      if (existing.evidenceMode === 'ui' && mode !== 'ui') {
        existing.evidenceMode = mode;
      }
      if (existing.sourceFiles.length === 0 && sourceFiles.length > 0) {
        existing.sourceFiles = [...sourceFiles];
      }
    }
  };

  const tableContexts = buildTableColumnContexts(lines);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    if (isSeparatorRow(line)) {
      continue;
    }

    const { cleaned, tags } = extractInlineTags(line);
    const context = tableContexts.get(lineIndex);

    const tableMatch = AC_TABLE_ROW_PATTERN.exec(cleaned);
    if (tableMatch) {
      const id = tableMatch[1];
      const desc = tableMatch[2];
      if (id !== undefined && desc !== undefined) {
        const cells = splitTableCells(line);
        let columnMode: EvidenceMode | undefined;
        let columnSources: string[] = [];
        if (context?.evidenceIndex !== null && context?.evidenceIndex !== undefined) {
          const cell = cells[context.evidenceIndex];
          if (cell !== undefined && cell.trim().length > 0) {
            columnMode = normalizeModeToken(cell) ?? 'ui';
          }
        }
        if (context?.sourceIndex !== null && context?.sourceIndex !== undefined) {
          const cell = cells[context.sourceIndex];
          if (cell !== undefined && cell.trim().length > 0) {
            columnSources = splitSourceFiles(cell);
          }
        }
        const mode = tags.mode ?? columnMode ?? 'ui';
        const sourceFiles = tags.sourceFiles.length > 0 ? tags.sourceFiles : columnSources;
        record(id, desc, mode, sourceFiles);
      }
      continue;
    }

    const lineMatch = AC_LINE_PATTERN.exec(cleaned);
    if (lineMatch) {
      const id = lineMatch[1];
      const desc = lineMatch[2];
      if (id !== undefined && desc !== undefined) {
        record(id, desc, tags.mode ?? 'ui', tags.sourceFiles);
      }
    }
  }

  for (const id of extractAcIds(lines.join('\n'))) {
    if (!criteria.has(id)) {
      criteria.set(id, { id, description: '', evidenceMode: 'ui', sourceFiles: [] });
    }
  }

  return [...criteria.entries()]
    .sort(([a], [b]) => compareAcIds(a, b))
    .map(([, criterion]) => criterion);
}

function extractSections(lines: string[]): Array<{ level: number; heading: string; body: string[] }> {
  const sections: Array<{ level: number; heading: string; body: string[] }> = [];
  let current: { level: number; heading: string; body: string[] } | null = null;

  for (const line of lines) {
    const match = HEADING_PATTERN.exec(line);
    if (match) {
      const hashes = match[1] ?? '#';
      const heading = (match[2] ?? '').trim();
      if (current) {
        sections.push(current);
      }
      current = { level: hashes.length, heading, body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }

  if (current) {
    sections.push(current);
  }
  return sections;
}

function extractOutOfScope(
  lines: string[],
  sections: Array<{ level: number; heading: string; body: string[] }>,
): string[] {
  const items: string[] = [];

  for (const section of sections) {
    if (!OUT_OF_SCOPE_HEADING_PATTERN.test(section.heading)) {
      continue;
    }
    for (const line of section.body) {
      const match = LIST_ITEM_PATTERN.exec(line);
      if (match && match[1]) {
        items.push(match[1].trim());
      }
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const inlineMatch = INLINE_OUT_OF_SCOPE_PATTERN.exec(line);
    if (!inlineMatch) {
      continue;
    }
    const inlineValue = (inlineMatch[1] ?? '').trim();
    if (inlineValue.length > 0) {
      items.push(inlineValue);
    }
    const baseIndent = line.search(/\S/);
    for (let j = i + 1; j < lines.length; j += 1) {
      const child = lines[j] ?? '';
      if (child.trim().length === 0) {
        continue;
      }
      const childIndent = child.search(/\S/);
      if (childIndent <= baseIndent) {
        break;
      }
      const childMatch = LIST_ITEM_PATTERN.exec(child);
      if (childMatch && childMatch[1]) {
        items.push(childMatch[1].trim());
      }
    }
  }

  return [...new Set(items)];
}

function extractContractSection(
  sections: Array<{ level: number; heading: string; body: string[] }>,
): string {
  const match = sections.find((section) => CONTRACT_HEADING_PATTERN.test(section.heading));
  if (!match) {
    return '';
  }
  return match.body.join('\n').trim();
}

export function parseSpecMarkdown(content: string, sourcePath?: string): ParsedSpec {
  const lines = content.split(/\r?\n/);
  const sections = extractSections(lines);
  const firstH1 = sections.find((section) => section.level === 1)?.heading;
  const baseName = sourcePath ? path.basename(sourcePath, path.extname(sourcePath)) : undefined;

  const title = firstH1 ?? baseName ?? 'untitled';
  const slug = slugify(baseName ?? title);

  return {
    slug,
    title,
    sourcePath,
    acceptanceCriteria: extractAcceptanceCriteria(lines),
    outOfScope: extractOutOfScope(lines, sections),
    contractSection: extractContractSection(sections),
    raw: content,
  };
}
