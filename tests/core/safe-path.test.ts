import { describe, expect, it } from 'vitest';
import {
  findRepoRelativePathProblem,
  isSafeRepoRelativePath,
} from '../../src/core/safe-path.js';

describe('safe repo relative path', () => {
  it('accepts unicode letters, marks and unicode spaces', () => {
    expect(isSafeRepoRelativePath('docs/specs/order-export.md')).toBe(true);
    expect(isSafeRepoRelativePath('docs/specs/订单 导出.md')).toBe(true);
    expect(isSafeRepoRelativePath('docs/specs/订单\u00A0导出.md')).toBe(true);
    expect(isSafeRepoRelativePath('docs/specs/订单\u3000导出.md')).toBe(true);
    expect(isSafeRepoRelativePath('a/b-c_d.1/@scope/pkg.md')).toBe(true);
  });

  it('rejects absolute paths, traversal, control characters and shell metacharacters', () => {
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
      'docs/specs/a$b.md',
      'docs/specs/a`b.md',
      'docs/specs/a\nb.md',
      'docs/specs/a\tb.md',
      'docs/specs/./spec.md',
      'docs/specs/.. /spec.md',
    ];
    for (const raw of rejected) {
      expect(isSafeRepoRelativePath(raw), raw).toBe(false);
      expect(findRepoRelativePathProblem(raw), raw).toBeDefined();
    }
  });

  it('reports why a path is unsafe', () => {
    expect(findRepoRelativePathProblem('')).toBe('empty');
    expect(findRepoRelativePathProblem('a'.repeat(1025))).toBe('too-long');
    expect(findRepoRelativePathProblem('docs/specs/a\nb.md')).toBe('unsupported-characters');
    expect(findRepoRelativePathProblem('/abs/spec.md')).toBe('not-relative');
    expect(findRepoRelativePathProblem('docs/../spec.md')).toBe('not-normalized');
    expect(findRepoRelativePathProblem('docs/specs/order-export.md')).toBeUndefined();
  });
});
