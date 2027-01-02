import { parseSpecMarkdown, type AcceptanceCriterion } from '../core/spec-parser.js';
import { blankHtmlComments, fencedLineMask, structuralLines } from './spec-validate-comments.js';

export interface SpecValidationIssue {
  code: string;
  message: string;
  line?: number;
}

export interface ValidatedSpec {
  title: string;
  slug: string;
  acceptanceCriteria: AcceptanceCriterion[];
  outOfScope: string[];
  contractSection: string;
  counts: { total: number; ui: number; logic: number };
}

export interface SpecValidationOptions {
  sourcePath?: string;
}

export type SpecValidationResult =
  | { ok: true; spec: ValidatedSpec }
  | { ok: false; issues: SpecValidationIssue[] };

export class SpecValidationError extends Error {
  readonly code = 'SPEC_VALIDATION_FAILED';
  readonly issues: SpecValidationIssue[];

  constructor(issues: SpecValidationIssue[]) {
    super(`Spec validation failed: ${issues.map((issue) => issue.code).join(', ')}`);
    this.name = 'SpecValidationError';
    this.issues = issues;
  }
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*$/;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const allowedWhitespace = code === 9 || code === 10 || code === 13;
    if ((code <= 31 && !allowedWhitespace) || code === 127) {
      return true;
    }
  }
  return false;
}
const SEPARATOR_ROW_PATTERN = /^\s*\|?[\s:-]+\|[\s|:-]+\s*$/;
const AC_TABLE_DECLARATION_PATTERN = /^\s*\|\s*(?:\*\*)?(AC-\d+)(?:\*\*)?\s*\|(.*)$/i;
const AC_LINE_DECLARATION_PATTERN =
  /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)?(?:\*\*)?(AC-\d+)(?:\*\*)?\s*(?:[:：\-–—]\s*|\s+[:：\-–—]\s*)(.*)$/i;
const AC_BARE_DECLARATION_PATTERN =
  /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)?(?:\*\*)?(AC-\d+)(?:\*\*)?\s*$/i;
const SOURCE_TAG_PATTERN = /\[\s*(?:sources?|sourceFiles|源文件)\s*[:：]\s*([^\]]*)\]/gi;
const KNOWN_MODE_TAG_PATTERN =
  /\[\s*(?:(?:evidence|证据)(?:\s*mode|模式)?\s*[:：]\s*)?(ui|logic|界面|逻辑)\s*\]/gi;
const GENERIC_EVIDENCE_TAG_PATTERN =
  /\[\s*(?:evidence|证据)(?:\s*mode|模式)?\s*[:：]\s*([^\]]*)\]/gi;
const isTableRow = (line: string): boolean => /^\s*\|/.test(line);
const EVIDENCE_COLUMN_HEADERS: ReadonlySet<string> = new Set([
  'evidence',
  'evidence mode',
  '证据',
  '证据模式',
]);

function decodeInput(
  input: string | Uint8Array,
): { ok: true; text: string } | { ok: false; issue: SpecValidationIssue } {
  if (typeof input === 'string') {
    return { ok: true, text: input };
  }
  if (input instanceof Uint8Array) {
    try {
      return { ok: true, text: utf8Decoder.decode(input) };
    } catch {
      return {
        ok: false,
        issue: { code: 'INVALID_UTF8', message: 'Spec draft must be valid UTF-8.' },
      };
    }
  }
  return {
    ok: false,
    issue: { code: 'INVALID_UTF8', message: 'Spec draft must be a UTF-8 string or Uint8Array.' },
  };
}

function normalizeModeToken(value: string): 'ui' | 'logic' | null {
  const token = value.replace(/[*`]/g, '').trim().toLowerCase();
  if (token === 'ui' || token === '界面') {
    return 'ui';
  }
  if (token === 'logic' || token === '逻辑') {
    return 'logic';
  }
  return null;
}

function stripInlineTags(line: string): string {
  return line
    .replace(SOURCE_TAG_PATTERN, ' ')
    .replace(KNOWN_MODE_TAG_PATTERN, ' ')
    .replace(GENERIC_EVIDENCE_TAG_PATTERN, ' ');
}

function normalizeAcId(rawId: string): string | null {
  const parsed = Number.parseInt(rawId.replace(/^AC-/i, ''), 10);
  return Number.isNaN(parsed) ? null : `AC-${parsed}`;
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

function collectModeIssues(lines: string[], issues: SpecValidationIssue[]): void {
  lines.forEach((line, index) => {
    GENERIC_EVIDENCE_TAG_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = GENERIC_EVIDENCE_TAG_PATTERN.exec(line)) !== null) {
      if (normalizeModeToken(match[1] ?? '') === null) {
        issues.push({
          code: 'INVALID_EVIDENCE_MODE',
          message: `Unsupported evidence mode "${(match[1] ?? '').trim()}"; use ui or logic.`,
          line: index + 1,
        });
      }
    }
  });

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
      if (SEPARATOR_ROW_PATTERN.test(lines[row] ?? '')) {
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
    if (evidenceIndex < 0) {
      continue;
    }
    for (let row = headerRow + 1; row < end; row += 1) {
      const line = lines[row] ?? '';
      if (SEPARATOR_ROW_PATTERN.test(line)) {
        continue;
      }
      const cell = splitTableCells(line)[evidenceIndex];
      if (cell === undefined || cell.trim().length === 0) {
        continue;
      }
      if (normalizeModeToken(cell) === null) {
        issues.push({
          code: 'INVALID_EVIDENCE_MODE',
          message: `Unsupported evidence mode "${cell.trim()}"; use ui or logic.`,
          line: row + 1,
        });
      }
    }
  }
}

interface AcDeclaration {
  id: string;
  description: string;
}

function parseAcDeclaration(rawLine: string): AcDeclaration | null {
  if (SEPARATOR_ROW_PATTERN.test(rawLine)) {
    return null;
  }
  const cleaned = stripInlineTags(rawLine);
  const tableMatch = AC_TABLE_DECLARATION_PATTERN.exec(cleaned);
  if (tableMatch) {
    const id = normalizeAcId(tableMatch[1] ?? '');
    if (id === null) {
      return null;
    }
    const description = (tableMatch[2] ?? '').split('|')[0]?.trim() ?? '';
    return { id, description };
  }
  const lineMatch = AC_LINE_DECLARATION_PATTERN.exec(cleaned);
  if (lineMatch) {
    const id = normalizeAcId(lineMatch[1] ?? '');
    if (id === null) {
      return null;
    }
    return { id, description: (lineMatch[2] ?? '').trim() };
  }
  const bareMatch = AC_BARE_DECLARATION_PATTERN.exec(cleaned);
  if (bareMatch) {
    const id = normalizeAcId(bareMatch[1] ?? '');
    if (id === null) {
      return null;
    }
    return { id, description: '' };
  }
  return null;
}

function collectAcDeclarationIssues(
  lines: string[],
  issues: SpecValidationIssue[],
): Set<string> {
  const seen = new Map<string, number>();
  const emptyIds = new Set<string>();
  lines.forEach((rawLine, index) => {
    const declaration = parseAcDeclaration(rawLine);
    if (declaration === null) {
      return;
    }
    const firstLine = seen.get(declaration.id);
    if (firstLine !== undefined) {
      issues.push({
        code: 'DUPLICATE_AC',
        message: `Criterion ${declaration.id} is defined more than once (first on line ${firstLine}).`,
        line: index + 1,
      });
    } else {
      seen.set(declaration.id, index + 1);
    }
    if (declaration.description.length === 0) {
      emptyIds.add(declaration.id);
      issues.push({
        code: 'EMPTY_AC_DESCRIPTION',
        message: `Criterion ${declaration.id} must have a non-empty description.`,
        line: index + 1,
      });
    }
  });
  return emptyIds;
}

function isSafeSourcePattern(source: string): boolean {
  if (source.length === 0) {
    return false;
  }
  if (source.includes('\\') || source.includes('\0')) {
    return false;
  }
  if (source.startsWith('/') || source.startsWith('~') || /^[A-Za-z]:/.test(source)) {
    return false;
  }
  if (source.includes('://')) {
    return false;
  }
  const segments = source.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function collectCriteriaIssues(
  criteria: AcceptanceCriterion[],
  issues: SpecValidationIssue[],
  declaredEmptyIds: ReadonlySet<string>,
): void {
  if (criteria.length === 0) {
    issues.push({
      code: 'MISSING_ACCEPTANCE_CRITERIA',
      message: 'Spec must declare at least one acceptance criterion.',
    });
    return;
  }

  for (const criterion of criteria) {
    if (criterion.description.trim().length === 0 && !declaredEmptyIds.has(criterion.id)) {
      issues.push({
        code: 'EMPTY_AC_DESCRIPTION',
        message: `Criterion ${criterion.id} must have a non-empty description.`,
      });
    }
    if (criterion.evidenceMode !== 'logic') {
      continue;
    }
    if (criterion.sourceFiles.length === 0) {
      issues.push({
        code: 'LOGIC_SOURCES_REQUIRED',
        message: `Criterion ${criterion.id} uses logic mode but declares no sources.`,
      });
      continue;
    }
    for (const source of criterion.sourceFiles) {
      if (!isSafeSourcePattern(source)) {
        issues.push({
          code: 'INVALID_SOURCE_PATH',
          message: `Criterion ${criterion.id} has an unsafe source path "${source}".`,
        });
      }
    }
  }
}

interface SectionLine {
  text: string;
  /** True when the line belongs to a fenced code block instead of the visible document. */
  fenced: boolean;
}

interface UiSection {
  level: number;
  heading: string;
  body: SectionLine[];
}

const FROZEN_CONTRACT_HEADINGS: ReadonlySet<string> = new Set([
  'frozen contract', 'contract', 'api contract', 'schema contract', 'interface contract',
  'frozen api contract', 'frozen schema contract', 'frozen interface contract',
  '冻结契约', '冻结的契约', '接口契约', '冻结接口契约', '冻结的接口契约', '契约',
]);
const OUT_OF_SCOPE_HEADINGS: ReadonlySet<string> = new Set([
  'out of scope', 'out-of-scope', 'non-goal', 'non-goals', 'non goals',
  '范围外', '范围外（明确不做什么）', '范围之外', '不在范围内', '非目标',
]);
const FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+\.)\s+(.+?)\s*$/;
const VISIBLE_TEXT_PATTERN = /[\p{L}\p{N}]/u;

function normalizeUiHeading(heading: string): string {
  return heading
    .replace(/[*`_]/g, '')
    .replace(/[:：]\s*$/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function extractUiSections(lines: string[], fenced: boolean[]): UiSection[] {
  const sections: UiSection[] = [];
  let current: UiSection | null = null;
  lines.forEach((line, index) => {
    const isFenced = fenced[index] ?? false;
    const headingMatch = isFenced ? null : HEADING_PATTERN.exec(line);
    if (headingMatch) {
      if (current) sections.push(current);
      current = {
        level: (headingMatch[1] ?? '').length,
        heading: normalizeUiHeading(headingMatch[2] ?? ''),
        body: [],
      };
      return;
    }
    current?.body.push({ text: line, fenced: isFenced });
  });
  if (current) sections.push(current);
  return sections;
}

function visibleBodyLines(body: string[]): string[] {
  return blankHtmlComments(body)
    .join('\n')
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0 || /^[-*_=]{3,}$/.test(trimmed) || FENCE_PATTERN.test(trimmed)) {
        return '';
      }
      return trimmed.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/^>\s*/, '').trim();
    })
    .filter((line) => line.length > 0 && VISIBLE_TEXT_PATTERN.test(line));
}

function findStrictSection(sections: UiSection[], headings: ReadonlySet<string>): UiSection | null {
  return sections.find((section) => section.level >= 2 && headings.has(section.heading)) ?? null;
}

function extractUiOutOfScopeItems(section: UiSection | null): string[] {
  if (section === null) {
    return [];
  }
  return section.body
    .filter((entry) => !entry.fenced)
    .filter((entry) => LIST_ITEM_PATTERN.test(entry.text))
    .flatMap((entry) => visibleBodyLines([entry.text]))
    .filter((line) => VISIBLE_TEXT_PATTERN.test(line));
}

export function validateSpecDraft(
  input: string | Uint8Array,
  options: SpecValidationOptions = {},
): SpecValidationResult {
  const decoded = decodeInput(input);
  if (!decoded.ok) {
    return { ok: false, issues: [decoded.issue] };
  }

  const withoutBom = decoded.text.startsWith('\uFEFF') ? decoded.text.slice(1) : decoded.text;
  if (hasControlCharacter(withoutBom)) {
    return {
      ok: false,
      issues: [
        {
          code: 'CONTROL_CHARACTER',
          message: 'Spec draft must not contain control characters.',
        },
      ],
    };
  }

  const lines = blankHtmlComments(withoutBom.split(/\r?\n/));
  const issues: SpecValidationIssue[] = [];

  const declarationLines = structuralLines(lines);
  const parsed = parseSpecMarkdown(declarationLines.join('\n'), options.sourcePath);
  const hasTitle = declarationLines.some((line) => {
    const match = HEADING_PATTERN.exec(line);
    return match !== null && (match[1] ?? '').length === 1 && (match[2] ?? '').trim().length > 0;
  });
  if (!hasTitle) {
    issues.push({ code: 'MISSING_TITLE', message: 'Spec must start with a non-empty H1 title.' });
  }

  const declaredEmptyIds = collectAcDeclarationIssues(declarationLines, issues);
  collectModeIssues(declarationLines, issues);
  collectCriteriaIssues(parsed.acceptanceCriteria, issues, declaredEmptyIds);

  const uiSections = extractUiSections(lines, fencedLineMask(lines));
  const contractSection = findStrictSection(uiSections, FROZEN_CONTRACT_HEADINGS);
  const contractBody = contractSection?.body.map((entry) => entry.text) ?? [];
  const contractText = contractBody.join('\n').trim();
  if (contractSection === null || visibleBodyLines(contractBody).length === 0) {
    issues.push({
      code: 'MISSING_FROZEN_CONTRACT',
      message: 'Spec must include a non-empty independent frozen contract section.',
    });
  }
  const uiOutOfScope = extractUiOutOfScopeItems(
    findStrictSection(uiSections, OUT_OF_SCOPE_HEADINGS),
  );
  if (uiOutOfScope.length === 0) {
    issues.push({
      code: 'MISSING_OUT_OF_SCOPE',
      message: 'Spec must include an independent out-of-scope section with at least one item.',
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const uiCount = parsed.acceptanceCriteria.filter((ac) => ac.evidenceMode === 'ui').length;
  const logicCount = parsed.acceptanceCriteria.length - uiCount;
  return {
    ok: true,
    spec: {
      title: parsed.title,
      slug: parsed.slug,
      acceptanceCriteria: parsed.acceptanceCriteria,
      outOfScope: uiOutOfScope,
      contractSection: contractText,
      counts: { total: parsed.acceptanceCriteria.length, ui: uiCount, logic: logicCount },
    },
  };
}

export function assertValidSpecDraft(
  input: string | Uint8Array,
  options: SpecValidationOptions = {},
): ValidatedSpec {
  const result = validateSpecDraft(input, options);
  if (!result.ok) {
    throw new SpecValidationError(result.issues);
  }
  return result.spec;
}
