import { describe, expect, it } from 'vitest';
import {
  findAdoptSpecPathProblem,
  findRepoRelativePathProblem,
  isSafeRepoRelativePath,
} from '../../src/core/safe-path.js';
import { DraftError } from '../../src/ui/draft-types.js';
import { validateAdoptTarget, validateCreateTarget } from '../../src/ui/draft-paths.js';

function acceptByAdoptEntry(target: unknown): boolean {
  try {
    validateAdoptTarget(target);
    return true;
  } catch (error) {
    expect(error).toBeInstanceOf(DraftError);
    expect((error as DraftError).code).toBe('POLICY_INVALID_TARGET');
    expect((error as DraftError).exitCode).toBe(2);
    return false;
  }
}

const LONG_SPEC_TARGET = `docs/specs/${'a'.repeat(600)}.md`;
const MAX_LENGTH_SPEC_TARGET = `docs/specs/${'a'.repeat(1024 - 'docs/specs/'.length - '.md'.length)}.md`;

describe('adopt spec path validation equivalence', () => {
  it.each([
    ['docs/specs/order-export.md', true],
    ['docs/specs/订单 导出.md', true],
    ['docs/specs/订单\u00A0导出.md', true],
    ['docs/specs/订单\u3000导出.md', true],
    ['docs/specs/订单（导出）.md', true],
    ['docs/specs/订单📦导出.md', true],
    ['docs/specs/👍🏽-导出.md', true],
    ['docs/specs/👨‍👩‍👧-导出.md', true],
    ['a/b-c_d.1/@scope/pkg.md', true],
    [LONG_SPEC_TARGET, true],
    [MAX_LENGTH_SPEC_TARGET, true],
    ['', false],
    ['   ', false],
    ['/abs/spec.md', false],
    ['../escape.md', false],
    ['docs/../spec.md', false],
    ['docs/specs/../../x.md', false],
    ['C:/spec.md', false],
    ['docs/specs/', false],
    ['docs/specs/a\\b.md', false],
    ['docs/specs/a"b.md', false],
    ["docs/specs/a'b.md", false],
    ['docs/specs/a$b.md', false],
    ['docs/specs/a`b.md', false],
    ['docs/specs/a;b.md', false],
    ['docs/specs/a|b.md', false],
    ['docs/specs/a&b.md', false],
    ['docs/specs/a<b.md', false],
    ['docs/specs/a>b.md', false],
    ['docs/specs/a(b).md', false],
    ['docs/specs/a*b.md', false],
    ['docs/specs/a?b.md', false],
    ['docs/specs/a[b].md', false],
    ['docs/specs/a{b}.md', false],
    ['docs/specs/a~b.md', false],
    ['docs/specs/a%b.md', false],
    ['docs/specs/a\nb.md', false],
    ['docs/specs/a\tb.md', false],
    ['docs/specs/a\rb.md', false],
    ['docs/specs/a\u0000b.md', false],
    ['docs/specs/a\u007Fb.md', false],
    ['docs/specs/./spec.md', false],
    ['docs/specs/.. /spec.md', false],
    ['docs/specs/order.txt', false],
    ['.git/config.md', false],
    ['.copilot-deliver/state.md', false],
    ['node_modules/pkg/readme.md', false],
    [`docs/specs/${'a'.repeat(1025)}.md`, false],
  ])('treats %j consistently across both entry points (accepted=%s)', (target, accepted) => {
    const adoptAccepted = acceptByAdoptEntry(target);
    const coreAccepted = isSafeRepoRelativePath(target);
    const problem = findRepoRelativePathProblem(target);
    expect(problem).toBe(findAdoptSpecPathProblem(target));
    expect(adoptAccepted, String(target)).toBe(accepted);
    expect(coreAccepted, String(target)).toBe(accepted);
    expect(adoptAccepted).toBe(coreAccepted);
    expect(problem === undefined).toBe(coreAccepted);
  });

  it('keeps create targets on the strict lowercase ASCII slug rule', () => {
    expect(validateCreateTarget('docs/specs/order-export.md')).toBe('docs/specs/order-export.md');
    for (const target of [
      'docs/specs/订单（导出）.md',
      'docs/specs/order-📦.md',
      'docs/specs/Order.md',
      'docs/specs/nested/order.md',
    ]) {
      expect(() => validateCreateTarget(target), target).toThrow(DraftError);
    }
  });
});
