import { describe, expect, it } from 'vitest';
import { extractAcIds, parseSpecMarkdown } from '../../src/core/spec-parser.js';

describe('spec-parser', () => {
  it('extracts and numerically sorts deduplicated AC IDs', () => {
    const content = `
      See AC-10 and AC-2, plus ac-1 and AC-2 again.
      Ignore MY_AC-3 and AC-4X tokens.
      Table references | AC-11 | and AC-3.
    `;

    expect(extractAcIds(content)).toEqual(['AC-1', 'AC-2', 'AC-3', 'AC-10', 'AC-11']);
  });

  it('parses AC definitions from colon, full-width colon, bold bullet, dash bullet, and table rows', () => {
    const markdown = `# User Profile Settings

## Acceptance Criteria
AC-10: Displays validation banner on server error
AC-1：Loads existing profile fields from API
- **AC-2**: Allows updating display name
* AC-3 - Persists timezone selection
| ID | Description | Status |
| --- | --- | --- |
| AC-4 | Shows empty state when bio is unset | Pending |
| **AC-11** | Disables save button while submitting | Pending |
- **AC-2**: Duplicate line ignored once description exists

## Out of Scope
- SSO / MFA login flow
- Avatar image cropping

## API Contract
- GET /api/profile
- PATCH /api/profile
`;

    const parsed = parseSpecMarkdown(markdown, 'docs/specs/User Profile.md');

    expect(parsed.title).toBe('User Profile Settings');
    expect(parsed.slug).toBe('user-profile');
    expect(parsed.sourcePath).toBe('docs/specs/User Profile.md');
    expect(parsed.acceptanceCriteria).toEqual([
      {
        id: 'AC-1',
        description: 'Loads existing profile fields from API',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
      {
        id: 'AC-2',
        description: 'Allows updating display name',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
      {
        id: 'AC-3',
        description: 'Persists timezone selection',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
      {
        id: 'AC-4',
        description: 'Shows empty state when bio is unset',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
      {
        id: 'AC-10',
        description: 'Displays validation banner on server error',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
      {
        id: 'AC-11',
        description: 'Disables save button while submitting',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
    ]);
    expect(parsed.outOfScope).toEqual(['SSO / MFA login flow', 'Avatar image cropping']);
    expect(parsed.contractSection).toContain('GET /api/profile');
    expect(parsed.contractSection).toContain('PATCH /api/profile');
  });

  it('supports inline Chinese out-of-scope lists and falls back cleanly without headings', () => {
    const markdown = `- 范围外（明确不做什么）：
  - 导出 PDF
  - 历史版本回滚
- AC-1: Works cleanly
`;
    const parsed = parseSpecMarkdown(markdown);

    expect(parsed.title).toBe('untitled');
    expect(parsed.slug).toBe('untitled');
    expect(parsed.outOfScope).toEqual(['导出 PDF', '历史版本回滚']);
    expect(parsed.contractSection).toBe('');
    expect(parsed.acceptanceCriteria).toEqual([
      { id: 'AC-1', description: 'Works cleanly', evidenceMode: 'ui', sourceFiles: [] },
    ]);
  });

  it('defaults every AC without annotation to the ui mode with no source files', () => {
    const markdown = `## Acceptance Criteria
- AC-1: Renders the dashboard table
- AC-2: Shows the empty state
| AC | Requirement |
| --- | --- |
| AC-3 | Validates the payload |
`;

    const parsed = parseSpecMarkdown(markdown);

    expect(parsed.acceptanceCriteria).toEqual([
      { id: 'AC-1', description: 'Renders the dashboard table', evidenceMode: 'ui', sourceFiles: [] },
      { id: 'AC-2', description: 'Shows the empty state', evidenceMode: 'ui', sourceFiles: [] },
      { id: 'AC-3', description: 'Validates the payload', evidenceMode: 'ui', sourceFiles: [] },
    ]);
  });

  it('reads the evidence mode from inline tags in every accepted spelling', () => {
    const markdown = `## Acceptance Criteria
- **AC-1**: The dashboard renders the summary table.
- **AC-2** [logic]: Currency amounts are rounded half-up.
- **AC-3** [evidence: logic]: Ledger entries reject negative amounts.
- **AC-4** [evidence: ui]: The banner is visible.
- **AC-5** [界面]: The toolbar stays visible.
- **AC-6** [逻辑]: The sum matches the ledger total.
- **AC-7** [LOGIC]: Case-insensitive tags are supported.
- **AC-8** [Evidence: Logic]: The prefix is case-insensitive too.
- **AC-9** [证据: 逻辑]: The Chinese prefix is supported too.
- **AC-11** [evidence mode: logic]: The prompt notation is accepted too.
- **AC-10** [证据：界面]: The Chinese prefix with a full-width colon is supported.
`;

    const parsed = parseSpecMarkdown(markdown);
    const byId = new Map(parsed.acceptanceCriteria.map((ac) => [ac.id, ac]));

    expect(byId.get('AC-1')?.evidenceMode).toBe('ui');
    expect(byId.get('AC-2')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-3')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-4')?.evidenceMode).toBe('ui');
    expect(byId.get('AC-5')?.evidenceMode).toBe('ui');
    expect(byId.get('AC-6')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-7')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-8')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-9')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-11')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-10')?.evidenceMode).toBe('ui');
  });

  it('strips mode tags from the AC description', () => {
    const markdown = `## Acceptance Criteria
- **AC-1** [logic]: Currency amounts are rounded half-up.
- **AC-2** [evidence: logic] [sources: src/money.ts]: Ledger entries reject negative amounts.
- **AC-3**: Rounds the [ui] total.
`;

    const parsed = parseSpecMarkdown(markdown);
    const byId = new Map(parsed.acceptanceCriteria.map((ac) => [ac.id, ac]));

    expect(byId.get('AC-1')?.description).toBe('Currency amounts are rounded half-up.');
    expect(byId.get('AC-2')?.description).toBe('Ledger entries reject negative amounts.');
    expect(byId.get('AC-3')?.description).toBe('Rounds the total.');
  });

  it('normalizes an unrecognized mode to ui and never to logic', () => {
    const markdown = `## Acceptance Criteria
- **AC-1** [evidence: e2e]: Runs the end-to-end flow.
- **AC-2** [integration]: Talks to the remote service.
`;

    const parsed = parseSpecMarkdown(markdown);
    const byId = new Map(parsed.acceptanceCriteria.map((ac) => [ac.id, ac]));

    expect(byId.get('AC-1')?.evidenceMode).toBe('ui');
    expect(byId.get('AC-2')?.evidenceMode).toBe('ui');
  });

  it('reads source files from every accepted source tag and splits on all separators', () => {
    const markdown = `## Acceptance Criteria
- **AC-1** [sources: src/money.ts, src/ledger.ts]: Rounds amounts.
- **AC-2** [source: src/one.ts]: Single source.
- **AC-3** [sourceFiles: src/a.ts; src/b.ts]: Semicolon separated.
- **AC-4** [源文件: src/c.ts、src/d.ts]: Ideographic comma separated.
- **AC-5** [sources: src/e.ts src/f.ts]: Whitespace separated.
- **AC-6** [sources: src/g.ts，src/h.ts]: Full-width comma separated.
- **AC-7** [sources: , ,]: Empty entries are dropped.
`;

    const parsed = parseSpecMarkdown(markdown);
    const byId = new Map(parsed.acceptanceCriteria.map((ac) => [ac.id, ac]));

    expect(byId.get('AC-1')?.sourceFiles).toEqual(['src/money.ts', 'src/ledger.ts']);
    expect(byId.get('AC-2')?.sourceFiles).toEqual(['src/one.ts']);
    expect(byId.get('AC-3')?.sourceFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(byId.get('AC-4')?.sourceFiles).toEqual(['src/c.ts', 'src/d.ts']);
    expect(byId.get('AC-5')?.sourceFiles).toEqual(['src/e.ts', 'src/f.ts']);
    expect(byId.get('AC-6')?.sourceFiles).toEqual(['src/g.ts', 'src/h.ts']);
    expect(byId.get('AC-7')?.sourceFiles).toEqual([]);
  });

  it('reads the evidence mode and source files from a table with an Evidence column', () => {
    const markdown = `## Acceptance Criteria
| AC | Requirement | Evidence | Source Files |
| --- | --- | --- | --- |
| AC-1 | The dashboard renders the summary table. | ui | |
| AC-2 | Currency amounts are rounded half-up. | logic | src/money.ts |
`;

    const parsed = parseSpecMarkdown(markdown);

    expect(parsed.acceptanceCriteria).toEqual([
      {
        id: 'AC-1',
        description: 'The dashboard renders the summary table.',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
      {
        id: 'AC-2',
        description: 'Currency amounts are rounded half-up.',
        evidenceMode: 'logic',
        sourceFiles: ['src/money.ts'],
      },
    ]);
  });

  it('detects the Evidence column by the Evidence Mode and Chinese header spellings', () => {
    const markdown = `## Acceptance Criteria
| AC | Requirement | Evidence Mode | Sources |
| --- | --- | --- | --- |
| AC-1 | Rounds amounts. | logic | src/money.ts, src/ledger.ts |

| AC | Requirement | 证据模式 | 源文件 |
| --- | --- | --- | --- |
| AC-2 | Rejects negatives. | 逻辑 | src/ledger.ts |
`;

    const parsed = parseSpecMarkdown(markdown);
    const byId = new Map(parsed.acceptanceCriteria.map((ac) => [ac.id, ac]));

    expect(byId.get('AC-1')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-1')?.sourceFiles).toEqual(['src/money.ts', 'src/ledger.ts']);
    expect(byId.get('AC-2')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-2')?.sourceFiles).toEqual(['src/ledger.ts']);
  });

  it('keeps every AC at the default mode when the table has no Evidence column', () => {
    const markdown = `## Acceptance Criteria
| AC | Requirement | Status | Source Files |
| --- | --- | --- | --- |
| AC-1 | Rounds amounts. | Pending | src/money.ts |
| AC-2 | Rejects negatives. | Pending | |
`;

    const parsed = parseSpecMarkdown(markdown);
    const byId = new Map(parsed.acceptanceCriteria.map((ac) => [ac.id, ac]));

    expect(byId.get('AC-1')?.evidenceMode).toBe('ui');
    expect(byId.get('AC-1')?.sourceFiles).toEqual(['src/money.ts']);
    expect(byId.get('AC-2')?.evidenceMode).toBe('ui');
    expect(byId.get('AC-2')?.sourceFiles).toEqual([]);
  });

  it('normalizes an unknown table evidence value to ui', () => {
    const markdown = `## Acceptance Criteria
| AC | Requirement | Evidence |
| --- | --- | --- |
| AC-1 | Runs somewhere. | manual |
`;

    const parsed = parseSpecMarkdown(markdown);

    expect(parsed.acceptanceCriteria[0]?.evidenceMode).toBe('ui');
  });

  it('does not leak the Evidence column of one table into the next table', () => {
    const markdown = `## Acceptance Criteria
| AC | Requirement | Evidence | Source Files |
| --- | --- | --- | --- |
| AC-1 | Rounds amounts. | logic | src/money.ts |

| AC | Requirement | Status |
| --- | --- | --- |
| AC-2 | Rejects negatives. | Pending |
`;

    const parsed = parseSpecMarkdown(markdown);
    const byId = new Map(parsed.acceptanceCriteria.map((ac) => [ac.id, ac]));

    expect(byId.get('AC-1')?.evidenceMode).toBe('logic');
    expect(byId.get('AC-1')?.sourceFiles).toEqual(['src/money.ts']);
    expect(byId.get('AC-2')?.evidenceMode).toBe('ui');
    expect(byId.get('AC-2')?.sourceFiles).toEqual([]);
  });

  it('lets an inline tag on the AC line win over the table Evidence column', () => {
    const markdown = `## Acceptance Criteria
| AC | Requirement | Evidence |
| --- | --- | --- |
| AC-1 | Rounds amounts. [logic] | ui |
`;

    const parsed = parseSpecMarkdown(markdown);

    expect(parsed.acceptanceCriteria[0]?.evidenceMode).toBe('logic');
  });

  it('keeps bracket text that is not an evidence tag in the description', () => {
    const parsed = parseSpecMarkdown('- **AC-1**: The [Note] button toggles the panel.');

    expect(parsed.acceptanceCriteria[0]?.description).toBe('The [Note] button toggles the panel.');
    expect(parsed.acceptanceCriteria[0]?.evidenceMode).toBe('ui');
  });

  it('keeps bare AC mentions at the default mode with an empty description', () => {
    const parsed = parseSpecMarkdown('The spec mentions AC-7 somewhere in prose.');

    expect(parsed.acceptanceCriteria).toEqual([
      { id: 'AC-7', description: '', evidenceMode: 'ui', sourceFiles: [] },
    ]);
  });
});
