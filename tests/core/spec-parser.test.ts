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
      { id: 'AC-1', description: 'Loads existing profile fields from API' },
      { id: 'AC-2', description: 'Allows updating display name' },
      { id: 'AC-3', description: 'Persists timezone selection' },
      { id: 'AC-4', description: 'Shows empty state when bio is unset' },
      { id: 'AC-10', description: 'Displays validation banner on server error' },
      { id: 'AC-11', description: 'Disables save button while submitting' },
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
    expect(parsed.acceptanceCriteria).toEqual([{ id: 'AC-1', description: 'Works cleanly' }]);
  });
});
