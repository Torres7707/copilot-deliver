import type { EvidenceAcEntry } from './schema.js';

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replaceAll('|', '\\|');
}

function formatScreenshotsCell(screenshots: EvidenceAcEntry['screenshots']): string {
  if (screenshots.length === 0) {
    return '_None_';
  }
  return screenshots
    .map((shot) => {
      const meta: string[] = [];
      if (shot.viewport) {
        meta.push(escapeMarkdownCell(shot.viewport));
      }
      if (shot.state) {
        meta.push(escapeMarkdownCell(shot.state));
      }
      meta.push(`\`sha256:${shot.sha256}\``);
      return `\`${escapeMarkdownCell(shot.path)}\` (${meta.join(', ')})`;
    })
    .join('<br>');
}

const UI_TABLE_HEADER =
  '| AC | Requirement | Tests | Screenshots (Viewport & SHA-256) | Axe | Status | Verifier Visual Check |';
const UI_TABLE_SEPARATOR = '| --- | --- | --- | --- | --- | --- | --- |';
const LOGIC_TABLE_HEADER =
  '| AC | Requirement | Unit Tests | Coverage | Evidence Artifact | Axe | Status |';
const LOGIC_TABLE_SEPARATOR = '| --- | --- | --- | --- | --- | --- | --- |';

function buildMechanicalNote(entries: readonly EvidenceAcEntry[]): string {
  if (entries.length === 0) {
    return '> **Note:** No acceptance criteria entries were found in the specification. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.';
  }
  if (entries.every((entry) => entry.status === 'verified')) {
    return '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is verified. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.';
  }
  return '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is incomplete or failed for one or more acceptance criteria. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.';
}

function renderUiRow(entry: EvidenceAcEntry): string {
  const testsCell =
    entry.tests.length > 0
      ? entry.tests.map((testName) => escapeMarkdownCell(testName)).join('<br>')
      : '_None_';
  const axeCell =
    entry.axeViolations === undefined
      ? 'N/A'
      : entry.axeViolations === 0
        ? '0 violations'
        : `${entry.axeViolations} violation(s)`;
  return `| ${escapeMarkdownCell(entry.id)} | ${escapeMarkdownCell(entry.description || '_No description_')} | ${testsCell} | ${formatScreenshotsCell(entry.screenshots)} | ${axeCell} | ${entry.status.toUpperCase()} | _Pending read-only verifier_ |`;
}

function formatSha256Prefix(sha256: string): string {
  return `sha256:${sha256.slice(0, 8)}...`;
}

function renderLogicRow(entry: EvidenceAcEntry): string {
  const unit = entry.unitEvidence;
  const boundTests = unit?.boundTests ?? entry.tests;
  const passed = unit?.passed ?? 0;
  const unitCell = [
    `${passed} passed / ${boundTests.length} bound`,
    ...boundTests.map((name) => escapeMarkdownCell(name)),
  ].join('<br>');

  const coverage = entry.coverage;
  const coverageCell = coverage
    ? [
        `lines ${coverage.linesPct}% (>= ${coverage.thresholds.lines}%)`,
        `branches ${coverage.branchesPct}% (>= ${coverage.thresholds.branches}%)`,
        ...coverage.matchedFiles.map((file) => escapeMarkdownCell(file)),
      ].join('<br>')
    : 'N/A (no coverage scope recorded for this logic AC)';

  const artifacts: string[] = [];
  if (unit) {
    artifacts.push(
      `${escapeMarkdownCell(unit.reportPath)} (${formatSha256Prefix(unit.reportSha256)})`,
    );
  }
  if (coverage) {
    artifacts.push(
      `${escapeMarkdownCell(coverage.reportPath)} (${formatSha256Prefix(coverage.reportSha256)})`,
    );
  }
  const artifactCell = artifacts.length > 0 ? artifacts.join('<br>') : '_None_';

  return `| ${escapeMarkdownCell(entry.id)} | ${escapeMarkdownCell(entry.description || '_No description_')} | ${unitCell} | ${coverageCell} | ${artifactCell} | N/A | ${entry.status.toUpperCase()} |`;
}

export function renderEvidenceMarkdownTable(entries: readonly EvidenceAcEntry[]): string {
  const note = buildMechanicalNote(entries);
  const logicEntries = entries.filter((entry) => entry.evidenceMode === 'logic');

  if (logicEntries.length === 0) {
    const lines: string[] = [
      note,
      '',
      UI_TABLE_HEADER,
      UI_TABLE_SEPARATOR,
      ...entries.map((entry) => renderUiRow(entry)),
    ];
    return `${lines.join('\n')}\n`;
  }

  const uiEntries = entries.filter((entry) => entry.evidenceMode !== 'logic');
  const lines: string[] = [
    note,
    '',
    '## UI Acceptance Criteria',
    '',
    UI_TABLE_HEADER,
    UI_TABLE_SEPARATOR,
    ...uiEntries.map((entry) => renderUiRow(entry)),
    '',
    '## Logic Acceptance Criteria',
    '',
    LOGIC_TABLE_HEADER,
    LOGIC_TABLE_SEPARATOR,
    ...logicEntries.map((entry) => renderLogicRow(entry)),
  ];

  return `${lines.join('\n')}\n`;
}
