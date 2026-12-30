import path from 'node:path';

export interface AcceptanceCriterion {
  id: string;
  description: string;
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
  return text.replace(/^\*\*|\*\*$/g, '').trim();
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

function extractAcceptanceCriteria(lines: string[]): AcceptanceCriterion[] {
  const criteria = new Map<string, string>();

  const record = (rawId: string, rawDescription: string): void => {
    const num = Number.parseInt(rawId.replace(/^AC-/i, ''), 10);
    if (Number.isNaN(num)) {
      return;
    }
    const id = `AC-${num}`;
    const description = normalizeDescription(rawDescription);
    const existing = criteria.get(id);
    if (existing === undefined || (existing.length === 0 && description.length > 0)) {
      criteria.set(id, description);
    }
  };

  for (const line of lines) {
    if (isSeparatorRow(line)) {
      continue;
    }

    const tableMatch = AC_TABLE_ROW_PATTERN.exec(line);
    if (tableMatch) {
      const id = tableMatch[1];
      const desc = tableMatch[2];
      if (id !== undefined && desc !== undefined) {
        record(id, desc);
      }
      continue;
    }

    const lineMatch = AC_LINE_PATTERN.exec(line);
    if (lineMatch) {
      const id = lineMatch[1];
      const desc = lineMatch[2];
      if (id !== undefined && desc !== undefined) {
        record(id, desc);
      }
    }
  }

  for (const id of extractAcIds(lines.join('\n'))) {
    if (!criteria.has(id)) {
      criteria.set(id, '');
    }
  }

  return [...criteria.entries()]
    .sort(([a], [b]) => compareAcIds(a, b))
    .map(([id, description]) => ({ id, description }));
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
