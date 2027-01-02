import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  parseUiExecutionContextJson,
  readUiExecutionContextEnv,
  serializeUiExecutionContext,
  UI_EXECUTION_ENV,
} from '../../src/evidence/playwright-reporter.js';

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/ui-orders/specs',
);
const UNICODE_SPEC_PATH = 'docs/specs/订单 导出.md';
const NBSP_SPEC_PATH = 'docs/specs/订单\u00A0导出.md';

const BASE_CONTEXT = {
  runId: 'run-unicode-1',
  round: 3,
  commitSha: 'a'.repeat(40),
  specSha256: 'b'.repeat(64),
};

describe('ui execution context spec path validation', () => {
  it('accepts safe unicode and spaces in repo-relative spec paths', async () => {
    await access(path.join(FIXTURE_DIR, '订单 导出.md'));

    const context = { ...BASE_CONTEXT, specPath: UNICODE_SPEC_PATH };
    expect(parseUiExecutionContextJson(JSON.stringify(context))).toEqual(context);
    expect(
      readUiExecutionContextEnv({ [UI_EXECUTION_ENV]: JSON.stringify(context) }),
    ).toEqual(context);

    const fixturePath = 'tests/fixtures/evidence/ui-orders/specs/订单 导出.md';
    const fixtureContext = { ...BASE_CONTEXT, specPath: fixturePath };
    expect(parseUiExecutionContextJson(JSON.stringify(fixtureContext))).toEqual(
      fixtureContext,
    );
    expect(
      serializeUiExecutionContext({
        ...BASE_CONTEXT,
        specPath: UNICODE_SPEC_PATH,
        mode: 'ui',
      }),
    ).toContain(UNICODE_SPEC_PATH);
  });

  it('accepts an existing spec path that contains a non-breaking space', async () => {
    await access(path.join(FIXTURE_DIR, '订单\u00A0导出.md'));

    const context = { ...BASE_CONTEXT, specPath: NBSP_SPEC_PATH };
    expect(parseUiExecutionContextJson(JSON.stringify(context))).toEqual(context);
    expect(
      readUiExecutionContextEnv({ [UI_EXECUTION_ENV]: JSON.stringify(context) }),
    ).toEqual(context);
  });

  it('still rejects absolute, escaping and unsafe spec paths', () => {
    const rejected = [
      '/abs/spec.md',
      '../escape.md',
      'docs/../spec.md',
      'docs/specs/../../x.md',
      'C:/spec.md',
      'docs/specs/',
      '   ',
      'docs/specs/a\\b.md',
      'docs/specs/a"b.md',
      'docs/specs/a\nb.md',
      'docs/specs/a$b.md',
    ];
    for (const specPath of rejected) {
      expect(() =>
        parseUiExecutionContextJson(JSON.stringify({ ...BASE_CONTEXT, specPath })),
      ).toThrow();
    }
  });
});
