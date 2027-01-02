import { describe, expect, it } from 'vitest';
import {
  SpecValidationError,
  assertValidSpecDraft,
  validateSpecDraft,
} from '../../src/ui/spec-validate.js';

const VALID_SPEC = `# Order Export

## Summary

Export the currently filtered order list as CSV.

## Acceptance Criteria

- **AC-1**: Users export the current filtered order list as CSV.
- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.

## Frozen Contract

- \`GET /api/orders\` returns \`{ items: Order[] }\`.

## Out of Scope

- Scheduled exports.
`;

function issueCodes(input: string | Uint8Array): string[] {
  const result = validateSpecDraft(input);
  return result.ok ? [] : result.issues.map((issue) => issue.code);
}

describe('spec-validate', () => {
  it('accepts a complete template and returns parsed criteria, contract, and scope', () => {
    const result = validateSpecDraft(VALID_SPEC, { sourcePath: 'docs/specs/order-export.md' });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.spec.title).toBe('Order Export');
    expect(result.spec.slug).toBe('order-export');
    expect(result.spec.acceptanceCriteria).toEqual([
      {
        id: 'AC-1',
        description: 'Users export the current filtered order list as CSV.',
        evidenceMode: 'ui',
        sourceFiles: [],
      },
      {
        id: 'AC-2',
        description: 'CSV escaping handles commas, quotes, and newlines.',
        evidenceMode: 'logic',
        sourceFiles: ['src/orders/export.ts'],
      },
    ]);
    expect(result.spec.contractSection).toContain('GET /api/orders');
    expect(result.spec.outOfScope).toEqual(['Scheduled exports.']);
    expect(result.spec.counts).toEqual({ total: 2, ui: 1, logic: 1 });
  });

  it('accepts UTF-8 bytes with Unicode content and CRLF line endings', () => {
    const crlf = VALID_SPEC.replace(/\n/g, '\r\n').replace(
      'Users export the current filtered order list as CSV.',
      '用户导出订单（含中文与 emoji 📦）。',
    );
    const result = validateSpecDraft(new TextEncoder().encode(crlf));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.title).toBe('Order Export');
      expect(result.spec.acceptanceCriteria[0]?.description).toContain('中文');
    }
  });

  it('rejects a draft without a title and rejects empty input', () => {
    expect(issueCodes('## Acceptance Criteria\n- AC-1: Works\n')).toContain('MISSING_TITLE');
    expect(issueCodes('   \n')).toEqual(expect.arrayContaining(['MISSING_TITLE']));
  });

  it('rejects duplicate AC ids case-insensitively across bullets and tables', () => {
    const duplicateBullet = `${VALID_SPEC}- ac-1: A second definition.\n`;
    expect(issueCodes(duplicateBullet)).toContain('DUPLICATE_AC');

    const duplicateTable = `${VALID_SPEC}\n| AC | Requirement |\n| --- | --- |\n| AC-2 | Duplicate table row. |\n`;
    expect(issueCodes(duplicateTable)).toContain('DUPLICATE_AC');
  });

  it('rejects an empty AC line even when a later same-id line supplies a valid description', () => {
    const emptyThenValid = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.',
      '- **AC-1**:\n- **AC-1**: Users export the current filtered order list as CSV.',
    );
    const codes = issueCodes(emptyThenValid);
    expect(codes).toContain('EMPTY_AC_DESCRIPTION');
    expect(codes).toContain('DUPLICATE_AC');

    const emptyWithSpaces = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.',
      '- **AC-1**:   \nAC-1：Users export the current filtered order list as CSV.',
    );
    const spacedCodes = issueCodes(emptyWithSpaces);
    expect(spacedCodes).toContain('EMPTY_AC_DESCRIPTION');
    expect(spacedCodes).toContain('DUPLICATE_AC');
  });

  it('rejects mixed-format duplicates and empty declarations across bullets and tables', () => {
    const bulletThenTable = VALID_SPEC.replace(
      '## Out of Scope',
      '| AC | Requirement |\n| --- | --- |\n| AC-1 | Table duplicate. |\n\n## Out of Scope',
    );
    expect(issueCodes(bulletThenTable)).toContain('DUPLICATE_AC');

    const tableThenBullet = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.',
      '- **AC-1**: Users export the current filtered order list as CSV.\n| AC | Requirement |\n| --- | --- |\n| AC-1 | Table duplicate. |',
    );
    expect(issueCodes(tableThenBullet)).toContain('DUPLICATE_AC');

    const emptyTableThenBullet = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.',
      '| AC | Requirement |\n| --- | --- |\n| AC-1 |   |\n\n- **AC-1**: Users export the current filtered order list as CSV.',
    );
    const emptyTableCodes = issueCodes(emptyTableThenBullet);
    expect(emptyTableCodes).toContain('EMPTY_AC_DESCRIPTION');
    expect(emptyTableCodes).toContain('DUPLICATE_AC');

    const mixedValid = VALID_SPEC.replace(
      '- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.',
      '| AC | Requirement | Evidence | Source Files |\n| --- | --- | --- | --- |\n| AC-2 | CSV escaping handles commas, quotes, and newlines. | logic | src/orders/export.ts |',
    );
    expect(issueCodes(mixedValid)).toEqual([]);
  });

  it('rejects ACs with empty descriptions and drafts with no ACs', () => {
    const emptyDescription = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.\n',
      '',
    );
    expect(issueCodes(`${emptyDescription}\nMentions AC-1 without a definition.\n`)).toContain(
      'EMPTY_AC_DESCRIPTION',
    );

    const noCriteria = `# Title\n\n## Frozen Contract\n- GET /x\n\n## Out of Scope\n- Nothing\n`;
    expect(issueCodes(noCriteria)).toContain('MISSING_ACCEPTANCE_CRITERIA');
  });

  it('requires sources for logic criteria and validates source paths stay repo-relative', () => {
    const logicWithoutSources = VALID_SPEC.replace(' [sources: src/orders/export.ts]', '');
    expect(issueCodes(logicWithoutSources)).toContain('LOGIC_SOURCES_REQUIRED');

    for (const badSource of ['/etc/passwd', '../secret.ts', 'src\\orders.ts', 'C:/tmp/a.ts']) {
      const invalid = VALID_SPEC.replace('src/orders/export.ts', badSource);
      expect(issueCodes(invalid)).toContain('INVALID_SOURCE_PATH');
    }

    const globSource = VALID_SPEC.replace('src/orders/export.ts', 'src/orders/**/*.ts');
    expect(issueCodes(globSource)).toEqual([]);
  });

  it('rejects unsupported explicit evidence modes instead of silently treating them as ui', () => {
    const inlineInvalid = VALID_SPEC.replace(
      '- **AC-1**:',
      '- **AC-1** [evidence: e2e]:',
    );
    expect(issueCodes(inlineInvalid)).toContain('INVALID_EVIDENCE_MODE');

    const tableInvalid = `${VALID_SPEC}\n| AC | Requirement | Evidence |\n| --- | --- | --- |\n| AC-3 | Runs somewhere. | manual |\n`;
    expect(issueCodes(tableInvalid)).toContain('INVALID_EVIDENCE_MODE');
  });

  it('requires a frozen contract section and an out-of-scope section', () => {
    const withoutContract = VALID_SPEC.replace(
      '## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
      '',
    );
    expect(issueCodes(withoutContract)).toContain('MISSING_FROZEN_CONTRACT');

    const withoutOutOfScope = VALID_SPEC.replace('## Out of Scope\n\n- Scheduled exports.\n', '');
    expect(issueCodes(withoutOutOfScope)).toContain('MISSING_OUT_OF_SCOPE');
  });

  it('rejects invalid UTF-8 bytes and NUL control characters', () => {
    expect(issueCodes(new Uint8Array([0xff, 0xfe, 0x00]))).toContain('INVALID_UTF8');
    expect(issueCodes(`${VALID_SPEC}\u0000`)).toContain('CONTROL_CHARACTER');
  });

  it('throws SpecValidationError from assertValidSpecDraft with structured issues', () => {
    expect(() => assertValidSpecDraft('# Only a title\n')).toThrow(SpecValidationError);
    try {
      assertValidSpecDraft('# Only a title\n');
    } catch (error) {
      expect(error).toBeInstanceOf(SpecValidationError);
      const validationError = error as SpecValidationError;
      expect(validationError.code).toBe('SPEC_VALIDATION_FAILED');
      expect(validationError.issues.length).toBeGreaterThan(0);
    }

    const valid = assertValidSpecDraft(VALID_SPEC, { sourcePath: 'docs/specs/order-export.md' });
    expect(valid.title).toBe('Order Export');
  });
});

describe('ui-specific required section validation', () => {
  const ordersApiIntro = `# Orders API

This document introduces the orders API overview and general context.

## Acceptance Criteria

- **AC-1**: Users export the current filtered order list as CSV.

## Out of Scope

- Scheduled exports.
`;

  it('does not treat an H1 title with intro text as the frozen contract', () => {
    expect(issueCodes(ordersApiIntro)).toContain('MISSING_FROZEN_CONTRACT');
  });

  it('requires an exact independent frozen contract heading in English or Chinese', () => {
    for (const heading of [
      '## API Overview',
      '## Contract Notes',
      '## Schema Changes',
      '## Interface Design',
      '## 接口说明',
      '## 契约草稿',
    ]) {
      expect(issueCodes(VALID_SPEC.replace('## Frozen Contract', heading))).toContain(
        'MISSING_FROZEN_CONTRACT',
      );
    }
    for (const heading of [
      '## Frozen Contract',
      '## API Contract',
      '## 冻结契约',
      '## 接口契约',
    ]) {
      expect(issueCodes(VALID_SPEC.replace('## Frozen Contract', heading))).toEqual([]);
    }
  });

  it('treats code blocks and visible bilingual text as content but rejects comment-only contracts', () => {
    const codeContract = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '```yaml\n# Orders API\nGET /api/orders:\n  response: Order[]\n```',
    );
    expect(issueCodes(codeContract)).toEqual([]);

    const chineseContract = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '- 导出接口返回订单列表与冻结字段。',
    );
    expect(issueCodes(chineseContract)).toEqual([]);

    const commentOnly = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '<!-- TODO: add frozen contract -->',
    );
    expect(issueCodes(commentOnly)).toContain('MISSING_FROZEN_CONTRACT');
  });

  it('rejects adjacent empty sections and returns only the real section body', () => {
    const emptyContract = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
      '',
    );
    expect(issueCodes(emptyContract)).toContain('MISSING_FROZEN_CONTRACT');

    const withRealContract = `${ordersApiIntro}\n## Frozen Contract\n\n- \`GET /api/orders\` returns \`{ items: Order[] }\`.\n`;
    const result = validateSpecDraft(withRealContract);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.contractSection).toContain('GET /api/orders');
      expect(result.spec.contractSection).not.toContain('introduces the orders API overview');
      expect(result.spec.outOfScope).toEqual(['Scheduled exports.']);
    }
  });

  it('requires an exact independent non-empty out-of-scope section', () => {
    const outOfScopeBlock = '## Out of Scope\n\n- Scheduled exports.\n';
    for (const replacement of [
      '## Out of Scope Notes\n\n- Scheduled exports.\n',
      '## 范围外说明\n\n- 定时导出。\n',
      '- Out of Scope: Scheduled exports.\n',
      '## Out of Scope\n\n<!-- TODO: list non-goals -->\n',
      '## Out of Scope\n\n## Notes\n- Unrelated note.\n',
    ]) {
      expect(issueCodes(VALID_SPEC.replace(outOfScopeBlock, replacement))).toContain(
        'MISSING_OUT_OF_SCOPE',
      );
    }
    for (const heading of ['## Out of Scope', '## 范围外', '## 非目标']) {
      expect(issueCodes(VALID_SPEC.replace('## Out of Scope', heading))).toEqual([]);
    }
  });

  it('does not treat an H1 out-of-scope title as a required section', () => {
    const titleOnly = `# Out of Scope

This document introduces excluded work.

## Acceptance Criteria

- **AC-1**: Users export the current filtered order list as CSV.

## Frozen Contract

- \`GET /api/orders\` returns \`{ items: Order[] }\`.
`;
    expect(issueCodes(titleOnly)).toContain('MISSING_OUT_OF_SCOPE');
  });
});

describe('HTML comment hiding in UI spec validation', () => {
  it('rejects a complete hidden contract section even if the comment starts within another section', () => {
    const hiddenContract = VALID_SPEC.replace(
      '## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
      '<!--\n## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n-->\n\n',
    );
    expect(issueCodes(hiddenContract)).toContain('MISSING_FROZEN_CONTRACT');

    const hiddenContractInline = VALID_SPEC.replace(
      '## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
      '<!-- ## Frozen Contract\n- `GET /api/orders` returns `{ items: Order[] }`.\n-->\n\n',
    );
    expect(issueCodes(hiddenContractInline)).toContain('MISSING_FROZEN_CONTRACT');
  });

  it('rejects hidden AC declarations, visible AC descriptions, out-of-scope items, and title headings', () => {
    const hiddenAc = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.\n- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.\n',
      '<!--\n- **AC-1**: Users export the current filtered order list as CSV.\n- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.\n-->\n',
    );
    const hiddenAcCodes = issueCodes(hiddenAc);
    expect(hiddenAcCodes).toContain('MISSING_ACCEPTANCE_CRITERIA');

    const hiddenAcDescription = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.',
      '- **AC-1**:\n<!-- hidden description -->',
    );
    expect(issueCodes(hiddenAcDescription)).toContain('EMPTY_AC_DESCRIPTION');

    const hiddenOutOfScope = VALID_SPEC.replace(
      '## Out of Scope\n\n- Scheduled exports.\n',
      '<!--\n## Out of Scope\n\n- Scheduled exports.\n-->\n',
    );
    expect(issueCodes(hiddenOutOfScope)).toContain('MISSING_OUT_OF_SCOPE');

    const hiddenTitle = VALID_SPEC.replace(
      '# Order Export',
      '<!--\n# Order Export\n-->',
    );
    expect(issueCodes(hiddenTitle)).toContain('MISSING_TITLE');
  });

  it('preserves code fences and visible siblings while ignoring comments inside fenced code', () => {
    const fenced = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '```yaml\n# Orders API\n# <!--\nGET /api/orders:\n  response: Order[]\n```',
    );
    expect(issueCodes(fenced)).toEqual([]);
    const fencedResult = validateSpecDraft(fenced);
    if (fencedResult.ok) {
      expect(fencedResult.spec.contractSection).toContain('GET /api/orders');
    }

    const withVisibleContract = `${VALID_SPEC.replace(
      '## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
      '## Frozen Contract\n\n<!--\n- hidden note\n-->\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
    )}`;
    expect(issueCodes(withVisibleContract)).toEqual([]);

    const withVisibleOutOfScope = `${VALID_SPEC.replace(
      '## Out of Scope\n\n- Scheduled exports.\n',
      '## Out of Scope\n\n- Scheduled exports.\n<!-- removed note -->\n',
    )}`;
    expect(issueCodes(withVisibleOutOfScope)).toEqual([]);
  });

  it('rejects hidden headings, content, and list items', () => {
    const nearMissHeading = VALID_SPEC.replace('## Frozen Contract', '## Hidden Contract');
    expect(issueCodes(nearMissHeading)).toContain('MISSING_FROZEN_CONTRACT');

    const hiddenTitle = VALID_SPEC.replace('# Order Export', '<!-- hidden --> # Order Export');
    expect(issueCodes(hiddenTitle)).toContain('MISSING_TITLE');

    const hiddenText = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '<!--\n- `GET /api/orders` returns `{ items: Order[] }`.\n-->',
    );
    expect(issueCodes(hiddenText)).toContain('MISSING_FROZEN_CONTRACT');

    const hiddenList = VALID_SPEC.replace('- Scheduled exports.', '<!-- - Scheduled exports. -->');
    expect(issueCodes(hiddenList)).toContain('MISSING_OUT_OF_SCOPE');
  });
});

describe('Markdown visibility state machine and Unicode text', () => {
  it('does not let fenced content opened inside a multiline comment become visible contract text', () => {
    const commentedFence = VALID_SPEC.replace(
      '## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
      '## Frozen Contract\n\n<!--\n```yaml\nGET /api/orders:\n```\n-->\n\n',
    );
    expect(issueCodes(commentedFence)).toContain('MISSING_FROZEN_CONTRACT');

    const commentedFenceWithVisibleText = VALID_SPEC.replace(
      '## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n',
      '## Frozen Contract\n\n<!--\n```yaml\n```\nvisible contract text\n-->\n\n',
    );
    expect(issueCodes(commentedFenceWithVisibleText)).toContain('MISSING_FROZEN_CONTRACT');
  });

  it('ignores comments inside fenced code but keeps fenced contract examples visible', () => {
    const commentMarkerInsideFence = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '```yaml\n# <!-- visible example\nGET /api/orders:\n  response: Order[]\n```',
    );
    const result = validateSpecDraft(commentMarkerInsideFence);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.contractSection).toContain('GET /api/orders');
    }
  });

  it('does not accept structural declarations or headings hidden inside fenced code', () => {
    const fencedTitle = VALID_SPEC.replace(
      '# Order Export\n',
      '```markdown\n# Order Export\n```\n',
    );
    expect(issueCodes(fencedTitle)).toContain('MISSING_TITLE');

    const fencedAc = VALID_SPEC.replace(
      '- **AC-1**: Users export the current filtered order list as CSV.\n- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.\n',
      '```markdown\n- **AC-1**: Users export the current filtered order list as CSV.\n- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.\n```\n',
    );
    expect(issueCodes(fencedAc)).toContain('MISSING_ACCEPTANCE_CRITERIA');

    const fencedSections = VALID_SPEC.replace(
      '## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n## Out of Scope\n\n- Scheduled exports.\n',
      '```markdown\n## Frozen Contract\n\n- `GET /api/orders` returns `{ items: Order[] }`.\n\n## Out of Scope\n\n- Scheduled exports.\n```\n',
    );
    const codes = issueCodes(fencedSections);
    expect(codes).toContain('MISSING_FROZEN_CONTRACT');
    expect(codes).toContain('MISSING_OUT_OF_SCOPE');
  });

  it('accepts valid non-Latin non-CJK contract and out-of-scope content', () => {
    const unicodeSpec = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '- Повертає звіт.',
    ).replace('- Scheduled exports.', '- Експорт за розкладом.');
    const result = validateSpecDraft(unicodeSpec);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.contractSection).toContain('Повертає звіт');
      expect(result.spec.outOfScope).toEqual(['Експорт за розкладом.']);
    }
  });

  it('rejects punctuation-only visible contract and out-of-scope text', () => {
    const punctuationOnly = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '- --- !!!',
    ).replace('- Scheduled exports.', '- ??? ...');
    const codes = issueCodes(punctuationOnly);
    expect(codes).toContain('MISSING_FROZEN_CONTRACT');
    expect(codes).toContain('MISSING_OUT_OF_SCOPE');
  });

  it('treats a comment marker after a valid fence opener as fenced example text', () => {
    const fencedWithMarker = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '```yaml\n# visible example <!-- never closes a fence\nGET /api/orders:\n  response: Order[]\n```',
    ).replace('## Out of Scope\n\n- Scheduled exports.\n', '');
    const codes = issueCodes(fencedWithMarker);
    expect(codes).not.toContain('MISSING_FROZEN_CONTRACT');
    expect(codes).toContain('MISSING_OUT_OF_SCOPE');
  });
});

describe('Out-of-scope structural list items versus fenced examples', () => {
  const OUT_OF_SCOPE_BLOCK = '## Out of Scope\n\n- Scheduled exports.\n';

  it('rejects an out-of-scope section whose only list item sits inside a code fence', () => {
    const fencedItem = VALID_SPEC.replace(
      OUT_OF_SCOPE_BLOCK,
      '## Out of Scope\n\n```markdown\n- Scheduled exports.\n```\n',
    );
    const codes = issueCodes(fencedItem);
    expect(codes).toContain('MISSING_OUT_OF_SCOPE');
    expect(codes).not.toContain('MISSING_FROZEN_CONTRACT');
  });

  it('rejects fenced out-of-scope items for tilde fences and numbered lists', () => {
    for (const fenced of [
      '## Out of Scope\n\n~~~\n- Scheduled exports.\n~~~\n',
      '## Out of Scope\n\n```\n1. Scheduled exports.\n```\n',
    ]) {
      expect(issueCodes(VALID_SPEC.replace(OUT_OF_SCOPE_BLOCK, fenced))).toContain(
        'MISSING_OUT_OF_SCOPE',
      );
    }
  });

  it('keeps a visible out-of-scope list item valid while ignoring a fenced one', () => {
    const mixed = VALID_SPEC.replace(
      OUT_OF_SCOPE_BLOCK,
      '## Out of Scope\n\n```markdown\n- Fenced non-goal.\n```\n\n- Scheduled exports.\n',
    );
    const result = validateSpecDraft(mixed);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.outOfScope).toEqual(['Scheduled exports.']);
    }
  });

  it('does not leak fenced out-of-scope items into the validated scope list', () => {
    const fencedOnly = VALID_SPEC.replace(
      OUT_OF_SCOPE_BLOCK,
      '## Out of Scope\n\n```markdown\n- Scheduled exports.\n```\n',
    );
    const result = validateSpecDraft(fencedOnly);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toEqual(['MISSING_OUT_OF_SCOPE']);
    }
  });

  it('keeps a fenced contract example visible while a fenced out-of-scope item is rejected', () => {
    const fencedContract = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '```yaml\nGET /api/orders:\n  response: Order[]\n```',
    ).replace(
      OUT_OF_SCOPE_BLOCK,
      '## Out of Scope\n\n```markdown\n- Scheduled exports.\n```\n',
    );
    const result = validateSpecDraft(fencedContract);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toEqual(['MISSING_OUT_OF_SCOPE']);
    }
  });
});

describe('Code containers that cannot impersonate document structure', () => {
  const OUT_OF_SCOPE_BLOCK = '## Out of Scope\n\n- Scheduled exports.\n';

  it('rejects an out-of-scope section whose only list item is a fence inside a list item', () => {
    const fencedInList = VALID_SPEC.replace(
      OUT_OF_SCOPE_BLOCK,
      '## Out of Scope\n\n- ```\n  - Code example only.\n  ```\n',
    );
    const codes = issueCodes(fencedInList);
    expect(codes).toContain('MISSING_OUT_OF_SCOPE');
    expect(codes).not.toContain('MISSING_FROZEN_CONTRACT');
  });

  it('rejects quoted and indented code examples used as the only out-of-scope item', () => {
    for (const replacement of [
      '## Out of Scope\n\n> ```\n> - Code example only.\n> ```\n',
      '## Out of Scope\n\n    - Code example only.\n',
    ]) {
      expect(issueCodes(VALID_SPEC.replace(OUT_OF_SCOPE_BLOCK, replacement))).toContain(
        'MISSING_OUT_OF_SCOPE',
      );
    }
  });

  it('keeps a visible out-of-scope item while dropping code examples around it', () => {
    const mixed = VALID_SPEC.replace(
      OUT_OF_SCOPE_BLOCK,
      '## Out of Scope\n\n- ```\n  - Code example only.\n  ```\n\n- Scheduled exports.\n',
    );
    const result = validateSpecDraft(mixed);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.outOfScope).toEqual(['Scheduled exports.']);
    }
  });

  it('does not let a fenced example declare acceptance criteria', () => {
    const fencedAc = VALID_SPEC.replace(
      '- **AC-2** [logic] [sources: src/orders/export.ts]: CSV escaping handles commas, quotes, and newlines.',
      '- ```\n  - **AC-9**: Fake criterion.\n  ```',
    );
    const result = validateSpecDraft(fencedAc);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.acceptanceCriteria.map((criterion) => criterion.id)).toEqual(['AC-1']);
    }
  });

  it('keeps a fenced contract example visible when it sits inside a list item', () => {
    const fencedContract = VALID_SPEC.replace(
      '- `GET /api/orders` returns `{ items: Order[] }`.',
      '- ```\n  GET /api/orders:\n    response: Order[]\n  ```',
    );
    const result = validateSpecDraft(fencedContract);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.contractSection).toContain('GET /api/orders');
    }
  });
});

describe('Fence closing markers respect relative indentation and containers', () => {
  const OUT_OF_SCOPE_BLOCK = '## Out of Scope\n\n- Scheduled exports.\n';

  function validateReplacement(lines: string[]) {
    return validateSpecDraft(
      VALID_SPEC.replace(OUT_OF_SCOPE_BLOCK, `${lines.join('\n')}\n`),
    );
  }

  function expectOutOfScope(
    result: ReturnType<typeof validateSpecDraft>,
    expected: string[] | null,
  ): void {
    if (expected === null) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.issues.map((issue) => issue.code)).toEqual(['MISSING_OUT_OF_SCOPE']);
      }
    } else {
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.spec.outOfScope).toEqual(expected);
      }
    }
  }

  it('rejects the four-line list-item example with a four-column relative fence closer', () => {
    const result = validateReplacement([
      '## Out of Scope',
      '',
      '- ```text',
      '      ```',
      '  - Example only.',
      '  ```',
    ]);
    expectOutOfScope(result, null);
  });

  it('keeps the four-line list-item example out of the validated scope list', () => {
    const result = validateReplacement([
      '## Out of Scope',
      '',
      '- ```text',
      '      ```',
      '  - Example only.',
      '  ```',
      '',
      '- Scheduled exports.',
    ]);
    expectOutOfScope(result, ['Scheduled exports.']);
  });

  it('closes a plain fence only when indented at most three spaces', () => {
    for (const { closer, expected } of [
      { closer: '   ```', expected: ['Scheduled exports.'] },
      { closer: '    ```', expected: null },
    ]) {
      expectOutOfScope(
        validateReplacement([
          '## Out of Scope',
          '',
          '```text',
          '- Example only.',
          closer,
          '- Scheduled exports.',
        ]),
        expected,
      );
    }
  });

  it('closes a list-item fence relative to the innermost list content column', () => {
    for (const { closer, expected } of [
      { closer: '     ```', expected: ['Scheduled exports.'] },
      { closer: '      ```', expected: null },
    ]) {
      expectOutOfScope(
        validateReplacement([
          '## Out of Scope',
          '',
          '- ```text',
          '  - Example only.',
          closer,
          '- Scheduled exports.',
        ]),
        expected,
      );
    }
  });

  it('closes a nested list-item fence relative to the innermost list item', () => {
    for (const { closer, expected } of [
      { closer: '       ```', expected: ['Outer item', 'Scheduled exports.'] },
      { closer: '        ```', expected: ['Outer item'] },
    ]) {
      expectOutOfScope(
        validateReplacement([
          '## Out of Scope',
          '',
          '- Outer item',
          '  - ```text',
          '    - Example only.',
          closer,
          '- Scheduled exports.',
        ]),
        expected,
      );
    }
  });

  it('closes a quoted fence relative to its quote container', () => {
    for (const { closer, expected } of [
      { closer: '>    ```', expected: ['Scheduled exports.'] },
      { closer: '>     ```', expected: null },
    ]) {
      expectOutOfScope(
        validateReplacement([
          '## Out of Scope',
          '',
          '> ```text',
          '> - Example only.',
          closer,
          '- Scheduled exports.',
        ]),
        expected,
      );
    }
  });
});
