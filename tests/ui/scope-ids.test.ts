import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { UiProtocolError } from '../../src/ui/protocol.js';
import {
  UI_MAX_ID_LENGTH,
  assertSafeUiToken,
  uiDraftDir,
  uiOpFilePath,
  uiRunFilePath,
  uiRunOpsDir,
} from '../../src/ui/scope.js';

const repoRoot = path.resolve('/repo');
const stateDir = '.copilot-deliver/state';
const scope = 's-0123456789abcdef';

describe('ui token validation', () => {
  it('accepts 128-char ascii identifiers', () => {
    expect(UI_MAX_ID_LENGTH).toBe(128);
    const runId = `run-${'a'.repeat(124)}`;
    const opId = `op-${'b'.repeat(125)}`;
    expect(runId).toHaveLength(128);
    expect(opId).toHaveLength(128);
    expect(assertSafeUiToken(runId, 'runId')).toBe(runId);
    expect(assertSafeUiToken(opId, 'opId')).toBe(opId);
  });

  it('rejects identifiers longer than the documented limit', () => {
    const tooLong = 'a'.repeat(UI_MAX_ID_LENGTH + 1);
    expect(() => assertSafeUiToken(tooLong, 'runId')).toThrow(UiProtocolError);
    try {
      assertSafeUiToken(tooLong, 'runId');
      throw new Error('expected throw');
    } catch (err) {
      expect((err as UiProtocolError).reasonCode).toBe('UNSAFE_PATH');
    }
  });

  it('treats a leading-dot name such as ..cache as a plain name, not a parent path', () => {
    expect(assertSafeUiToken('..cache', 'runId')).toBe('..cache');
    expect(assertSafeUiToken('a..b', 'runId')).toBe('a..b');
    expect(assertSafeUiToken('.hidden', 'runId')).toBe('.hidden');

    const runPath = uiRunFilePath(repoRoot, stateDir, scope, '..cache');
    expect(path.basename(runPath)).toBe('..cache.json');
    expect(path.dirname(runPath)).toBe(path.join(repoRoot, stateDir, 'ui-v1', scope));
    expect(path.resolve(runPath).startsWith(path.resolve(repoRoot, stateDir))).toBe(true);

    const opsDir = uiRunOpsDir(repoRoot, stateDir, scope, '..cache');
    expect(path.basename(path.dirname(opsDir))).toBe('..cache');
    expect(path.basename(opsDir)).toBe('ops');
    const opPath = uiOpFilePath(repoRoot, stateDir, scope, '..cache', '..cache');
    expect(path.basename(opPath)).toBe('..cache.json');
    expect(path.dirname(opPath)).toBe(opsDir);

    const draftDir = uiDraftDir(repoRoot, stateDir, '..cache');
    expect(path.basename(draftDir)).toBe('..cache');
    expect(path.dirname(draftDir)).toBe(path.join(repoRoot, stateDir, 'ui-v1', 'drafts'));
  });

  it('rejects current, parent, and dot-only directory references', () => {
    for (const value of ['.', '..', '...', '....', '']) {
      expect(() => assertSafeUiToken(value, 'runId')).toThrow(UiProtocolError);
    }
    expect(() => assertSafeUiToken('../escape', 'runId')).toThrow(UiProtocolError);
    expect(() => assertSafeUiToken('..\\escape', 'runId')).toThrow(UiProtocolError);
    expect(() => assertSafeUiToken('a/b', 'runId')).toThrow(UiProtocolError);
    expect(() => assertSafeUiToken('a\u0000b', 'runId')).toThrow(UiProtocolError);
    expect(() => assertSafeUiToken('run id', 'runId')).toThrow(UiProtocolError);
  });

  it('rejects identifiers reserved for atomic temporary files', () => {
    expect(() => assertSafeUiToken('.tmp-run', 'runId')).toThrow(UiProtocolError);
    expect(() => assertSafeUiToken('.tmp-', 'runId')).toThrow(UiProtocolError);
    expect(assertSafeUiToken('tmp-run', 'runId')).toBe('tmp-run');
  });
});
