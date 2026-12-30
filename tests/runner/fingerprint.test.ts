import { describe, expect, it } from 'vitest';
import { fingerprintError, normalizeErrorText } from '../../src/runner/index.js';

const ESC = String.fromCharCode(0x1b);

describe('fingerprintError', () => {
  it('produces identical 16-char hex fingerprints across ANSI codes, timestamps, durations, temp paths, line:col, and whitespace', () => {
    const first = [
      `${ESC}[31mFAIL${ESC}[0m 2026-12-30T10:15:30.123Z /tmp/copilot-deliver-wt-a/src/components/profile.ts:42:10`,
      `  Duration  123ms`,
      `  ${ESC}[1mTypeError:${ESC}[22m   Property 'avatarUrl'   does not exist on type 'ProfileDto'  (1.25s)`,
      `  Start at 10:15:30`,
    ].join('\n');

    const second = [
      `FAIL   2026-12-31T23:59:59Z   /Users/dev/workspace/repo/src/components/profile.ts:108:4`,
      `Duration 4.82s`,
      `TypeError: Property 'avatarUrl' does not exist on type 'ProfileDto' 999ms`,
      `Time: 23:59:59.450`,
    ].join('\n');

    const fp1 = fingerprintError(first);
    const fp2 = fingerprintError(second);

    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(fp1).toBe(fp2);
    expect(normalizeErrorText(first)).toBe(normalizeErrorText(second));
  });

  it('normalizes bare temp directories and Windows workspace paths consistently', () => {
    const unixError = 'Error: ENOENT at /private/var/folders/tmp/run-123/src/index.ts:12:3 in /tmp/copilot-deliver-abc';
    const windowsError =
      'Error: ENOENT at C:\\work\\repo\\src\\index.ts(99,7) in C:\\Users\\dev\\tempdir';

    expect(fingerprintError(unixError)).toBe(fingerprintError(windowsError));
  });

  it('produces distinct fingerprints for distinct errors or files', () => {
    const errorA = "TypeError: Property 'avatarUrl' does not exist on type 'ProfileDto' at /tmp/a/src/profile.ts:10:2";
    const errorB = "TypeError: Property 'displayName' does not exist on type 'ProfileDto' at /tmp/a/src/profile.ts:10:2";
    const errorC = "TypeError: Property 'avatarUrl' does not exist on type 'ProfileDto' at /tmp/a/src/settings.ts:10:2";

    expect(fingerprintError(errorA)).not.toBe(fingerprintError(errorB));
    expect(fingerprintError(errorA)).not.toBe(fingerprintError(errorC));
  });
});
