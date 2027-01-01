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
