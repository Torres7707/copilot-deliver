import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { createProgram } from '../../src/cli/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const OWNED_DOCS = [
  'README.md',
  'README.zh-CN.md',
  'docs/trust-boundaries.md',
  'CHANGELOG.md',
] as const;

function readDoc(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function markdownLinkTargets(markdown: string): string[] {
  const targets: string[] = [];
  for (const match of markdown.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const raw = match[1];
    if (raw === undefined) continue;
    if (/^(?:https?:|mailto:|#)/i.test(raw)) continue;
    const withoutAnchor = raw.split('#')[0] ?? '';
    if (withoutAnchor.length === 0) continue;
    targets.push(withoutAnchor.replace(/^\.\//, ''));
  }
  return targets;
}

function headings(markdown: string, level: number): string[] {
  const marker = '#'.repeat(level);
  return [...markdown.matchAll(new RegExp(`^${marker} .+$`, 'gm'))].map((match) => match[0]);
}

function countFences(markdown: string): number {
  return (markdown.match(/^```/gm) ?? []).length;
}

/** Splits prose into sentence-like claims (English and Chinese punctuation). */
function claims(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .flatMap((line) => line.split(/(?<=[.!?。！？])\s*/))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

const NEGATED =
  /(?:^|[^A-Za-z])(?:no|not|never|without|cannot|can't|won't|nor|none|disabled|unreachable|closed|forbid|forbidden|refus\w*|blocked|inactive|off|isn't|aren't|doesn't|don't)(?:[^A-Za-z]|$)|不|未|无|绝|勿|禁/i;

function positiveClaims(markdown: string, patterns: readonly RegExp[]): string[] {
  return claims(markdown).filter(
    (unit) => patterns.some((pattern) => pattern.test(unit)) && !NEGATED.test(unit),
  );
}

function findCommand(parent: Command, name: string): Command {
  const found = parent.commands.find((command) => command.name() === name);
  expect(found, `missing command ${name}`).toBeDefined();
  if (found === undefined) {
    throw new Error(`missing command ${name}`);
  }
  return found;
}

function longOptions(command: Command): string[] {
  return command.options
    .map((option) => option.long)
    .filter((value): value is string => typeof value === 'string');
}

const TOP_LEVEL_COMMANDS = [
  'doctor',
  'init',
  'audit',
  'verify',
  'evidence',
  'run',
  'watch',
  'hook-stop',
  'hook-pre-tool',
  'checkpoint',
  'logs',
  'ui',
] as const;

describe('v0.2.0 T18 documentation alignment', () => {
  it('ships all four owned documents', () => {
    for (const doc of OWNED_DOCS) {
      expect(existsSync(path.join(repoRoot, doc)), doc).toBe(true);
      expect(readDoc(doc).trim().length, doc).toBeGreaterThan(200);
    }
  });

  it('keeps the English and Chinese READMEs structurally aligned', () => {
    const en = readDoc('README.md');
    const zh = readDoc('README.zh-CN.md');
    expect(headings(en, 2).length).toBeGreaterThanOrEqual(12);
    expect(headings(zh, 2).length).toBe(headings(en, 2).length);
    expect(countFences(zh)).toBe(countFences(en));
    const requiredTargets = [
      'docs/trust-boundaries.md',
      'docs/v0.2.0/experiments/p0-approval.md',
      'docs/v0.2.0/experiments/p1-handoff.md',
      'docs/v0.2.0/experiments/p2-identity.md',
      'docs/v0.2.0/experiments/p3-evidence.md',
      'docs/v0.2.0/experiments/t17-machine-record/README.md',
      'CHANGELOG.md',
      'LICENSE',
    ];
    const enTargets = new Set(markdownLinkTargets(en));
    const zhTargets = new Set(markdownLinkTargets(zh));
    for (const target of requiredTargets) {
      expect(enTargets.has(target), `README.md -> ${target}`).toBe(true);
      expect(zhTargets.has(target), `README.zh-CN.md -> ${target}`).toBe(true);
    }
  });

  it('covers the support matrix, §5.2 states, UI flow, T17 honesty, UX gap, and legacy CLI in both READMEs', () => {
    const requiredTokens = [
      'P0',
      'P1',
      'P2',
      'P3',
      'FAIL',
      'BLOCKED',
      'NOT_RUN',
      '§5.2',
      'State A',
      'State B',
      'State C',
      'legacy_unverified',
      'pending_verifier',
      'approvalSource: "none"',
      'ui draft',
      'ui next',
      'ui step',
      'ui report',
      '/grill-spec',
      '/deliver',
      'init --upgrade',
      'init --rollback',
      '--prepare-input',
      '--redeliver',
      'doctor',
      'vscode-ui',
      'modes',
      '27',
      '13',
      'Chromium',
      'Playwright',
      'axe-core',
      'page.screenshot()',
      'packet.json',
      'report.md',
      'attachments/',
      'evidence.json',
      'round-<n>',
      'SHA-256',
      'cardShown: false',
      'deliver-verifier',
      'Gap to Ideal 3-Step UX',
      'run',
      'watch',
      'mock',
      '--resume',
      '--answer',
      'evidence',
      'audit',
      'verify',
      'logs',
      'checkpoint',
      'hook-pre-tool',
      'hook-stop',
    ];
    for (const doc of ['README.md', 'README.zh-CN.md']) {
      const text = readDoc(doc);
      for (const token of requiredTokens) {
        expect(text, `${doc} missing ${token}`).toContain(token);
      }
      expect(text, doc).toMatch(/P0[^\n]{0,30}FAIL/);
      expect(text, doc).toMatch(/P1[^\n]{0,30}BLOCKED/);
      expect(text, doc).toMatch(/P2[^\n]{0,30}BLOCKED/);
      expect(text, doc).toMatch(/P3[^\n]{0,30}FAIL/);
      expect(text, doc).toMatch(/P0[^\n]{0,60}FAIL/);
      expect(text, doc).toMatch(/`A`[^\n]{0,40}PASS/);
      expect(text, doc).toMatch(/`V`[^\n]{0,160}NOT_RUN/);
    }
    expect(readDoc('README.md')).toContain('no public `ui approve` command');
    expect(readDoc('README.zh-CN.md')).toContain('不存在公开的 `ui approve` 命令');
  });

  it('documents the v0.2.0 trust boundaries while preserving every v0.1.2 section', () => {
    const text = readDoc('docs/trust-boundaries.md');
    const preservedSections = [
      '## Base-ref governance & bootstrap',
      '## New `tests/e2e/**` test exemption, iterative editing & MSW ignore',
      '## Heredoc commit messages and read-only command substitutions',
      '## Shell redirects for new `tests/e2e/` tests',
      '## IDE `preToolUse` hook',
      '## Local sanitized `preToolUse` audit log & optional deny webhook',
      '## Authorized issue replies',
      '## Single-repo limits vs GitHub Rulesets',
      '## No shipped model id',
      '## Pre-flight Verifier profile, explicit verdict & clean-tree check',
    ];
    for (const section of preservedSections) {
      expect(text, `missing preserved section ${section}`).toContain(section);
    }
    const requiredTokens = [
      '/etc/copilot-deliver/trust.json',
      '/private/etc/copilot-deliver/trust.json',
      'lstat',
      'uid 0',
      '0o022',
      'nlink === 1',
      'State A',
      'State B',
      'State C',
      'legacy_unverified',
      'verified_registry',
      'worktreeKey',
      'scope',
      '<realGitDir>/copilot-deliver/ui-v1/worktree.lock',
      'specPath',
      'specSha256',
      'archiv',
      'fresh',
      'legacy',
      'round-<n>/packet.json',
      'SHA-256',
      'ui report',
      'pure read-only',
      'pending_verifier',
      'ui-policy',
      'compound',
      'wrapper',
      'watch',
      'rollback',
      'manifest',
    ];
    for (const token of requiredTokens) {
      expect(text, `trust-boundaries missing ${token}`).toContain(token);
    }
  });

  it('keeps all v0.2.0 work under Unreleased and covers Batches A-H', () => {
    const changelog = readDoc('CHANGELOG.md');
    expect(changelog).not.toMatch(/^## \[0\.2\.0\]/m);
    const start = changelog.indexOf('## [Unreleased]');
    const end = changelog.indexOf('## [0.1.2]');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const unreleased = changelog.slice(start, end);
    const sectionHeadings = ['### Added', '### Changed', '### Fixed', '### Notes'];
    const positions = sectionHeadings.map((heading) => unreleased.indexOf(heading));
    for (const position of positions) {
      expect(position).toBeGreaterThan(-1);
    }
    const sortedPositions = [...positions].sort((a, b) => a - b);
    expect(positions).toEqual(sortedPositions);
    for (let index = 0; index < sectionHeadings.length; index += 1) {
      const sectionStart = positions[index] ?? -1;
      const sectionEnd = positions[index + 1] ?? unreleased.length;
      const sectionBody = unreleased.slice(sectionStart, sectionEnd);
      expect(sectionBody, `${sectionHeadings[index]} needs an entry`).toMatch(/^- \S/m);
    }
    const requiredTokens = [
      'P0',
      'P1',
      'P2',
      'P3',
      'FAIL',
      'BLOCKED',
      'ui-v1',
      '/grill-spec',
      'legacy_unverified',
      'verified_registry',
      'worktreeKey',
      'worktree.lock',
      'verifySliceGreen',
      'specSha256',
      'ui-policy',
      'pending_verifier',
      'round-<n>',
      'SHA-256',
      '--upgrade',
      '--rollback',
      'hazard',
      'T17',
      'NOT_RUN',
      'T18',
      '13',
      '27',
    ];
    for (const token of requiredTokens) {
      expect(unreleased, `CHANGELOG [Unreleased] missing ${token}`).toContain(token);
    }
    const pkg = JSON.parse(readDoc('package.json')) as { version: string };
    expect(pkg.version).toBe('0.1.2');
  });

  it('resolves every relative Markdown link in the four owned documents', () => {
    const broken: string[] = [];
    for (const doc of OWNED_DOCS) {
      const text = readDoc(doc);
      for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const raw = match[1];
        if (raw === undefined) continue;
        if (/^(?:https?:|mailto:|#)/i.test(raw)) continue;
        const target = raw.split('#')[0] ?? '';
        if (target.length === 0) continue;
        const resolved = path.resolve(repoRoot, path.dirname(doc), target);
        if (!existsSync(resolved)) {
          broken.push(`${doc} -> ${raw}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});

describe('v0.2.0 anti-overclaim guards', () => {
  it('never claims independent_pass is active, enabled, or reachable', () => {
    const patterns = [
      /\bindependent_pass\b[^.;]*\b(?:is|are|becomes?)\s+(?:active|enabled|available|supported|the default)\b/i,
      /\bindependentPassEnabled\b[^.;]*:\s*true\b/i,
      /\b(?:enable|enables|enabled|activate|activates|turn on|turns on)\b[^.;]*\bindependent_pass\b/i,
    ];
    for (const doc of OWNED_DOCS) {
      expect(positiveClaims(readDoc(doc), patterns), doc).toEqual([]);
    }
  });

  it('never claims the native handoff card is enabled by default', () => {
    const patterns = [
      /\bnative\s+(?:handoff\s+)?card\b[^.;]*\b(?:is|are)\s+(?:enabled|active|available|on)\b/i,
      /\bcardShown\b[^.;]*:\s*true\b/i,
      /\bEnable\s+`?chat\.agentHost\.handoffs\.enabled`?/i,
      /\bchat\.agentHost\.handoffs\.enabled\b[^.;]*\benabled\s+by\s+default\b/i,
    ];
    for (const doc of OWNED_DOCS) {
      expect(positiveClaims(readDoc(doc), patterns), doc).toEqual([]);
    }
  });

  it('never claims ui draft or /grill-spec writes docs/specs', () => {
    const violations = (text: string): string[] =>
      claims(text).filter(
        (unit) =>
          /(?:ui draft|\/grill-spec)/i.test(unit) &&
          /docs\/specs/.test(unit) &&
          /(?:writes?|saves?|creates?|persists?|adds?|写入|写|创建|保存|生成)/i.test(unit) &&
          !NEGATED.test(unit),
      );
    for (const doc of OWNED_DOCS) {
      expect(violations(readDoc(doc)), doc).toEqual([]);
    }
    expect(readDoc('README.md')).toMatch(/ui draft[^\n]*never writes? `?docs\/specs/);
    expect(readDoc('README.zh-CN.md')).toMatch(/ui draft[^\n]*(?:绝不|从不|never)[^\n]*docs\/specs/);
  });

  it('never claims simulated fixtures prove live VS Code 1.151.x host capability', () => {
    const proofAndHost = (unit: string): boolean =>
      /(?:\bfixtures?\b|\bsimulat\w*\b|\bmocked\b|夹具|模拟)/i.test(unit) &&
      /(?:host capability|live VS Code|1\.151|宿主能力|真实 VS Code)/i.test(unit) &&
      /(?:\bprove\w*\b|\bconfirms?\b|\bdemonstrat\w*\b|证明|证实)/i.test(unit);
    for (const doc of OWNED_DOCS) {
      const violations = claims(readDoc(doc)).filter(
        (unit) => proofAndHost(unit) && !NEGATED.test(unit),
      );
      expect(violations, doc).toEqual([]);
    }
    expect(readDoc('README.md')).toContain('never prove live host capability');
    expect(readDoc('README.zh-CN.md')).toContain('绝不能证明真实 VS Code 1.151.x 宿主能力');
  });

  it('never documents nonexistent doctor --mode ui or public ui approve commands', () => {
    for (const doc of OWNED_DOCS) {
      const text = readDoc(doc);
      expect(text, doc).not.toMatch(/doctor[^\n]{0,80}--mode\b/);
      expect(text, doc).not.toMatch(/--mode\s+ui\b/);
      expect(text, doc).not.toMatch(/copilot-deliver\s+ui\s+approve\b/);
      const approveClaims = claims(text).filter(
        (unit) => /\bui approve\b/.test(unit) && !NEGATED.test(unit),
      );
      expect(approveClaims, doc).toEqual([]);
    }
    expect(readDoc('README.md')).toContain('no public `ui approve` command');
  });

  it('contains no shipped, personal, or vendor model IDs', () => {
    const modelId = /\b(?:claude-|gpt-|gemini-|o1-|o3-|o4-|deepseek-|sonnet\b|opus\b|codex\b)/i;
    for (const doc of ['README.md', 'README.zh-CN.md', 'docs/trust-boundaries.md']) {
      expect(readDoc(doc), doc).not.toMatch(modelId);
    }
    const changelog = readDoc('CHANGELOG.md');
    const start = changelog.indexOf('## [Unreleased]');
    const end = changelog.indexOf('## [0.1.2]');
    expect(changelog.slice(start, end)).not.toMatch(modelId);
  });
});

describe('v0.2.0 live CLI drift check', () => {
  it('registers every documented command, ui subcommand, and flag', () => {
    const program = createProgram();
    expect(program.commands.map((command) => command.name()).sort()).toEqual(
      [...TOP_LEVEL_COMMANDS].sort(),
    );

    const ui = findCommand(program, 'ui');
    expect(ui.commands.map((command) => command.name())).toEqual(['draft', 'next', 'step', 'report']);
    expect(ui.commands.some((command) => command.name() === 'approve')).toBe(false);

    const doctor = findCommand(program, 'doctor');
    expect(longOptions(doctor)).toEqual(expect.arrayContaining(['--cwd', '--json']));
    expect(longOptions(doctor)).not.toContain('--mode');

    const expectedFlags: Record<string, string[]> = {
      init: ['--cwd', '--yes', '--dry-run', '--force', '--upgrade', '--rollback', '--contract', '--json'],
      audit: ['--cwd', '--base', '--bootstrap', '--json'],
      verify: ['--cwd', '--canary', '--json'],
      evidence: ['--cwd', '--spec', '--check', '--json'],
      run: ['--cwd', '--resume', '--answer', '--driver', '--config', '--dry-run', '--json'],
      watch: ['--cwd', '--once', '--label', '--driver', '--config', '--json'],
      'hook-stop': ['--cwd', '--run', '--json'],
      'hook-pre-tool': ['--cwd', '--tool', '--path', '--command', '--json'],
      checkpoint: ['--run', '--stage', '--cwd', '--json'],
      logs: ['--cwd', '--errors', '--hooks', '--export', '--json'],
    };
    for (const [name, flags] of Object.entries(expectedFlags)) {
      expect(longOptions(findCommand(program, name)), name).toEqual(expect.arrayContaining(flags));
    }

    const uiFlags: Record<string, string[]> = {
      draft: ['--cwd', '--prepare-input', '--target', '--action', '--input', '--json'],
      next: ['--cwd', '--spec', '--run', '--redeliver', '--json'],
      step: ['--cwd', '--run', '--rev', '--action', '--op', '--input', '--json'],
      report: ['--cwd', '--run', '--json'],
    };
    for (const [name, flags] of Object.entries(uiFlags)) {
      expect(longOptions(findCommand(ui, name)), `ui ${name}`).toEqual(
        expect.arrayContaining(flags),
      );
    }

    const documentedFlags = [
      '--prepare-input',
      '--target',
      '--action',
      '--input',
      '--spec',
      '--run',
      '--rev',
      '--op',
      '--redeliver',
      '--upgrade',
      '--rollback',
      '--dry-run',
      '--contract',
      '--force',
      '--yes',
      '--json',
      '--cwd',
      '--resume',
      '--answer',
      '--once',
      '--label',
      '--driver',
      '--errors',
      '--hooks',
      '--export',
      '--check',
    ];
    for (const doc of ['README.md', 'README.zh-CN.md']) {
      const text = readDoc(doc);
      for (const command of TOP_LEVEL_COMMANDS) {
        expect(text, `${doc} missing command ${command}`).toContain(`\`${command}`);
      }
      for (const flag of documentedFlags) {
        expect(text, `${doc} missing flag ${flag}`).toContain(flag);
      }
    }
  });
});
