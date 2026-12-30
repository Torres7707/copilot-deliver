import { describe, expect, it } from 'vitest';
import {
  analyzeTestFile,
  auditTestAndSuppressionEntry,
  countSuppressionComments,
  diffTestFileMetrics,
  isSuppressionIgnoredFile,
  isTestFile,
} from '../../src/audit/ast-test-audit.js';

describe('ast-test-audit', () => {
  it('identifies JS/TS test file paths accurately', () => {
    expect(isTestFile('src/cart.test.ts')).toBe(true);
    expect(isTestFile('src/cart.spec.tsx')).toBe(true);
    expect(isTestFile('src/__tests__/cart.ts')).toBe(true);
    expect(isTestFile('packages/ui/__tests__/button.jsx')).toBe(true);
    expect(isTestFile('tests/e2e/login.spec.mjs')).toBe(true);
    expect(isTestFile('src/cart.ts')).toBe(false);
    expect(isTestFile('src/__tests__/notes.md')).toBe(false);
  });

  it('extracts 5 monotonic metrics without double-counting curried or suite calls', () => {
    const source = `
      import { describe, expect, expectTypeOf, it, test } from 'vitest';
      import assert from 'node:assert/strict';

      describe('suite', () => {
        test.describe('playwright suite', () => {
          test.beforeEach(() => {});
          test.use({ viewport: { width: 1440, height: 900 } });
          test.setTimeout(5000);

          it('regular case', () => {
            expect(1).toBe(1);
            expect.soft(2).toBe(2);
            expectTypeOf('a').toBeString();
          });

          test('node assert case', () => {
            assert(true);
            assert.strictEqual(1 + 1, 2);
          });

          it.each([1, 2])('parameterized %i', (n) => {
            expect(n).toBeGreaterThan(0);
          });

          test.each\`
            a | b
            \${1} | \${2}
          \`('tagged template', ({ a, b }) => {
            expect(a).toBeLessThan(b);
          });

          it.skip('skipped it', () => {});
          test.skip('skipped test', () => {});
          test.skip.each([1])('skipped each', () => {});
          it.skipIf(true)('skipIf case', () => {});
          describe.skip('skipped suite', () => {});
          xit('xit case', () => {});
          xtest('xtest case', () => {});
          xdescribe('xdescribe suite', () => {});
          it.fixme('fixme it', () => {});
          test.fixme('fixme test', () => {});

          it.only('focused it', () => {
            expect(true).toBe(true);
          });
          test.only('focused test', () => {});
          describe.only('focused suite', () => {});
          fit('fit case', () => {});
          ftest('ftest case', () => {});
          fdescribe('fdescribe suite', () => {});

          it.todo('todo it');
          test.todo('todo test');
        });
      });
    `;

    const metrics = analyzeTestFile(source, 'sample.test.ts');
    expect(metrics).toEqual({
      // 1 regular + 1 node assert + 1 it.each + 1 test.each`` + 4 focused (it.only, test.only, fit, ftest)
      cases: 8,
      // it.skip, test.skip, test.skip.each, it.skipIf, describe.skip, xit, xtest, xdescribe, it.fixme, test.fixme
      skips: 10,
      // it.only, test.only, describe.only, fit, ftest, fdescribe
      only: 6,
      // it.todo, test.todo
      todo: 2,
      // expect, expect.soft, expectTypeOf, assert, assert.strictEqual, expect (it.each), expect (tagged), expect (it.only)
      assertions: 8,
    });
  });

  it('does not double-count expect.objectContaining inside assertions', () => {
    const source = `
      it('matches object', () => {
        expect({ a: 1, b: 2 }).toEqual(expect.objectContaining({ a: 1 }));
      });
    `;
    expect(analyzeTestFile(source, 'match.test.ts')).toEqual({
      cases: 1,
      skips: 0,
      only: 0,
      todo: 0,
      assertions: 1,
    });
  });

  it('counts suppression comments in real comments only and ignores string literals', () => {
    const source = `
      // @ts-nocheck
      const example = '// @ts-ignore eslint-disable-next-line';
      /* eslint-disable no-console */
      // @ts-expect-error legacy mismatch
      const value = 1; // @ts-ignore inline
      export { example, value };
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    `;
    expect(countSuppressionComments(source, 'src/example.ts')).toBe(5);
  });

  it('emits monotonic test delta findings and catches .only even on new files', () => {
    const before = { cases: 4, skips: 0, only: 0, todo: 0, assertions: 6 };
    const after = { cases: 2, skips: 1, only: 1, todo: 1, assertions: 3 };
    const rules = diffTestFileMetrics(before, after, 'src/a.test.ts').map((f) => f.rule);
    expect(rules).toEqual([
      'test-cases-decreased',
      'test-skips-increased',
      'test-only-present',
      'test-todo-increased',
      'test-assertions-decreased',
    ]);

    const addedFindings = auditTestAndSuppressionEntry({
      entry: { status: 'A', path: 'src/new.test.ts' },
      beforeContent: null,
      afterContent: `it.only('focused', () => { expect(1).toBe(1); });`,
    });
    expect(addedFindings.map((f) => f.rule)).toEqual(['test-only-present']);
  });

  it('allows clean test file rename with zero findings and flags rename to non-test path', () => {
    const content = `it('works', () => { expect(1).toBe(1); });`;
    expect(
      auditTestAndSuppressionEntry({
        entry: {
          status: 'R',
          oldPath: 'src/old.test.ts',
          path: 'src/new.test.ts',
          similarity: 100,
        },
        beforeContent: content,
        afterContent: content,
      }),
    ).toEqual([]);

    const renamedOut = auditTestAndSuppressionEntry({
      entry: {
        status: 'R',
        oldPath: 'src/old.test.ts',
        path: 'src/old.helper.ts',
        similarity: 100,
      },
      beforeContent: content,
      afterContent: content,
    });
    expect(renamedOut.map((f) => f.rule)).toEqual(['test-file-deleted']);
  });

  it('flags increased suppression comments on source files and ignores **/mockServiceWorker.js', () => {
    const findings = auditTestAndSuppressionEntry({
      entry: { status: 'M', path: 'src/feature.ts' },
      beforeContent: 'export const x = 1;\n',
      afterContent: '// @ts-ignore\nexport const x = 1;\n',
    });
    expect(findings.map((f) => f.rule)).toEqual(['suppression-comments-increased']);

    expect(isSuppressionIgnoredFile('mockServiceWorker.js')).toBe(true);
    expect(isSuppressionIgnoredFile('public/mockServiceWorker.js')).toBe(true);
    expect(isSuppressionIgnoredFile('apps/web/public/mockServiceWorker.js')).toBe(true);
    expect(isSuppressionIgnoredFile('src/worker.js')).toBe(false);

    expect(
      auditTestAndSuppressionEntry({
        entry: { status: 'A', path: 'public/mockServiceWorker.js' },
        beforeContent: null,
        afterContent: '/* eslint-disable */\n// @ts-nocheck\nexport {};\n',
      }),
    ).toEqual([]);
  });
});
