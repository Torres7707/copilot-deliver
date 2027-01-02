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

/** Extracts long/short option tokens (including `-o, --output` aliases) from prose or tables. */
function optionTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s(（、,`[])(--[a-z][a-z0-9-]*|-[a-zA-Z]\b)/g)) {
    const token = match[1];
    if (token !== undefined) tokens.add(token);
  }
  return [...tokens];
}

const UI_SUBCOMMANDS = ['draft', 'next', 'step', 'report'] as const;

function recordOptions(
  entries: Map<string, Set<string>>,
  command: string,
  options: readonly string[],
): void {
  const existing = entries.get(command) ?? new Set<string>();
  for (const option of options) existing.add(option);
  entries.set(command, existing);
}

/** Parses documented command-to-option pairs from the CLI tables and `ui` sections. */
function documentedCommandOptions(markdown: string): Map<string, Set<string>> {
  const entries = new Map<string, Set<string>>();
  const cliHeading = markdown.search(/^## (?:CLI Reference|CLI 参考)$/m);
  expect(cliHeading, 'missing CLI reference heading').toBeGreaterThan(-1);
  const afterCli = markdown.slice(cliHeading);
  const cliEnd = afterCli.slice(3).search(/\n## /);
  const cliSection = cliEnd === -1 ? afterCli : afterCli.slice(0, cliEnd + 3);
  for (const line of cliSection.split('\n')) {
    const row = line.match(/^\|\s*`([^`]+)`\s*\|(.+)\|\s*$/);
    if (row === null) continue;
    const commandCell = (row[1] ?? '').trim();
    const rest = row[2] ?? '';
    const flags = optionTokens(rest);
    if (commandCell.startsWith('ui ')) {
      const braces = commandCell.match(/\{([^}]+)\}/);
      const names = braces?.[1]?.split(',').map((name) => name.trim()) ?? [];
      for (const name of names) recordOptions(entries, `ui ${name}`, flags);
      continue;
    }
    const name = commandCell.split(/\s+/)[0] ?? '';
    if (name.length > 0 && name !== 'Command') recordOptions(entries, name, flags);
  }
  const uiHeading = markdown.match(/^### `ui` (?:subcommands|子命令)$/m);
  expect(uiHeading, 'missing ui subcommands heading').not.toBeNull();
  const afterUi = markdown.slice(uiHeading?.index ?? 0);
  const uiEnd = afterUi.slice(3).search(/\n(?:## |### )/);
  const uiSection = uiEnd === -1 ? afterUi : afterUi.slice(0, uiEnd + 3);
  for (const line of uiSection.split('\n')) {
    for (const span of line.matchAll(/`(ui (?:draft|next|step|report)[^`]*)`/g)) {
      const spanText = span[1] ?? '';
      const sub = spanText.split(/\s+/).slice(0, 2).join(' ');
      recordOptions(entries, sub, optionTokens(spanText));
    }
    if (!/(?:all four accept|四个子命令都接受)/.test(line)) continue;
    const direct = line.split(/the narrow|窄 IDE/)[0] ?? line;
    const commonMatch = direct.match(
      /(?:all four accept|四个子命令都接受)\s+([\s\S]*?)(?=(?:[,，]\s*(?:and|且)?\s*`ui next`)|[;.。]|$)/,
    );
    const commonFlags = optionTokens(commonMatch?.[1] ?? '');
    for (const sub of UI_SUBCOMMANDS) recordOptions(entries, `ui ${sub}`, commonFlags);
    const nextMatch = direct.match(/`ui next` (?:accepts|接受|还接受) `(--[a-z-]+)`/);
    if (nextMatch?.[1] !== undefined) recordOptions(entries, 'ui next', [nextMatch[1]]);
  }
  return entries;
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

function commandTokenSet(command: Command): Set<string> {
  const tokens = new Set<string>();
  for (const option of command.options) {
    if (typeof option.long === 'string') tokens.add(option.long);
    if (typeof option.short === 'string') tokens.add(option.short);
  }
  return tokens;
}

function resolveDocumentedCommand(program: Command, key: string): Command {
  if (key.startsWith('ui ')) {
    return findCommand(findCommand(program, 'ui'), key.slice(3));
  }
  return findCommand(program, key);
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
    expect(headings(zh, 3).length).toBe(headings(en, 3).length);
    expect(countFences(zh)).toBe(countFences(en));
    const fenceLanguages = (markdown: string): string[] =>
      [...markdown.matchAll(/^```(\S*)$/gm)].map((match) => match[1] ?? '');
    expect(fenceLanguages(zh)).toEqual(fenceLanguages(en));
    expect((zh.match(/^\|/gm) ?? []).length).toBe((en.match(/^\|/gm) ?? []).length);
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

describe('v0.2.0 review hardening (B1-B3, N1-N3)', () => {
  it('qualifies the verifier read-only role as instructed-only while host enforcement is unverified (B1)', () => {
    const en = readDoc('README.md');
    const zh = readDoc('README.zh-CN.md');
    const trust = readDoc('docs/trust-boundaries.md');
    const changelog = readDoc('CHANGELOG.md');
    expect(en).toContain('instructed to work read-only');
    expect(en).toContain('host-level read-only tool enforcement remains unverified');
    expect(en).toContain('readOnly: "unknown"');
    expect(en).not.toMatch(/\bVerification is read-only\b/i);
    expect(en).not.toContain('read-only verification → pull request');
    expect(zh).toContain('按指令以只读方式执行');
    expect(zh).toContain('宿主级只读工具强制仍未验证');
    expect(zh).toContain('readOnly: "unknown"');
    expect(zh).not.toContain('只读完成');
    expect(trust).toContain('host-level read-only tool enforcement remains unverified');
    expect(trust).toContain('readOnly: "unknown"');
    expect(trust).toContain('instructed and intended only');
    expect(changelog).toContain('host-level read-only tool enforcement remains unverified');
    expect(changelog).toContain('readOnly: "unknown"');
  });

  it('documents the actual legacy handoff and send-line upgrade blocker (B2)', () => {
    for (const doc of ['README.md', 'README.zh-CN.md', 'docs/trust-boundaries.md', 'CHANGELOG.md']) {
      const text = readDoc(doc);
      expect(text, `${doc} missing handoffs trigger`).toContain('handoffs:');
      expect(text, `${doc} missing send false`).toContain('send: false');
      expect(text, `${doc} missing send true`).toContain('send: true');
      expect(text, `${doc} missing explicit-model caveat`).toMatch(/even if|即使/);
      expect(text, doc).not.toMatch(/legacy handoff entries without an explicit model/i);
      expect(text, doc).not.toMatch(/缺少显式模型的旧交接条目/);
      expect(text, doc).not.toMatch(/model-less handoff/i);
    }
    for (const doc of ['README.md', 'docs/trust-boundaries.md']) {
      expect(readDoc(doc), doc).toContain('non-blocking hazard');
    }
    expect(readDoc('README.zh-CN.md')).toContain('非阻断风险');
  });

  it('scopes rollback integrity and distinguishes create byte checks from update UTF-8 string checks (B3)', () => {
    for (const doc of ['README.md', 'README.zh-CN.md', 'docs/trust-boundaries.md', 'CHANGELOG.md']) {
      const text = readDoc(doc);
      expect(text, doc).not.toMatch(/forged manifest/i);
      expect(text, doc).not.toMatch(/伪造[^\n]{0,20}manifest|manifest[^\n]{0,20}伪造/i);
      expect(text, doc).not.toMatch(/content\/digest integrity/i);
      expect(text, doc).not.toMatch(/on-disk bytes (?:still )?equal the recorded/i);
      expect(text, doc).not.toMatch(/当前磁盘字节仍等于/);
      expect(text, doc).not.toMatch(/acts only while current on-disk bytes/i);
      expect(text, doc).toMatch(
        /does not cryptographically authenticate|不会对 manifest 或 `beforeContent` 做密码学认证/,
      );
      expect(text, `${doc} missing afterContent`).toContain('afterContent');
      expect(text, `${doc} missing afterSha256`).toContain('afterSha256');
      const units = claims(text);
      const createUnit = units.find(
        (unit) =>
          unit.includes('`create`') && unit.includes('Buffer') && unit.includes('afterSha256'),
      );
      expect(createUnit, `${doc} create Buffer plus afterSha256 check`).toBeDefined();
      expect(createUnit).toMatch(/byte equality|exact `Buffer`|精确 `Buffer`|字节比较/);
      const updateUnit = units.find(
        (unit) =>
          unit.includes('`update`') &&
          unit.includes("toString('utf8')") &&
          unit.includes('afterContent'),
      );
      expect(updateUnit, `${doc} update UTF-8 decoded string check`).toBeDefined();
      expect(updateUnit).toMatch(/optional|可选/);
      expect(updateUnit).toMatch(/string comparison|decoded current text|文本|字符串|UTF-8/);
    }
  });

  it('keeps the run and resume shell examples executable (N1)', () => {
    for (const doc of ['README.md', 'README.zh-CN.md']) {
      const text = readDoc(doc);
      expect(text).toContain("copilot-deliver run '#42' --driver copilot-cli");
      expect(text).toContain(
        'copilot-deliver run docs/specs/my-feature.md --resume <runId> --answer "answer"',
      );
      expect(text, doc).not.toMatch(/copilot-deliver run #42/);
      expect(text, doc).not.toMatch(/copilot-deliver run --resume/);
    }
  });

  it('distinguishes direct CLI flags from the narrow ui-policy hook route (N2)', () => {
    for (const doc of ['README.md', 'README.zh-CN.md', 'docs/trust-boundaries.md']) {
      const text = readDoc(doc);
      expect(text, `${doc} missing UI_ALLOWED_FLAGS`).toContain('UI_ALLOWED_FLAGS');
      const units = claims(text).filter(
        (unit) => unit.includes('UI_ALLOWED_FLAGS') && unit.includes('--redeliver'),
      );
      expect(units.length, doc).toBeGreaterThan(0);
      expect(
        units.some((unit) => /(?:den(?:y|ies|ied)|omit|拒绝|省略)/i.test(unit)),
        doc,
      ).toBe(true);
      expect(text, doc).toMatch(/direct CLI|direct-CLI|直接调用 CLI/);
    }
  });

  it('states the watch lock-skip exception next to legacy preservation (N3)', () => {
    const enLegacy = claims(readDoc('README.md')).find((unit) =>
      unit.includes('legacy CLI and Local Auto-Runner'),
    );
    expect(enLegacy).toBeDefined();
    expect(enLegacy).toContain('watch');
    expect(enLegacy).toContain('active UI lock');
    expect(enLegacy).toContain('skips a polling cycle');
    expect(enLegacy).not.toMatch(/preserved unchanged/i);
    const zhLegacy = claims(readDoc('README.zh-CN.md')).find((unit) =>
      unit.includes('旧 CLI 与本地自动 Runner'),
    );
    expect(zhLegacy).toBeDefined();
    expect(zhLegacy).toContain('活动 UI 锁');
    expect(zhLegacy).toContain('跳过');
    expect(zhLegacy).not.toContain('完全保持不变');
    expect(readDoc('CHANGELOG.md')).toMatch(/`watch` skips a UI-locked worktree/);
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
      logs: ['--cwd', '--errors', '--hooks', '--export', '--output', '--json'],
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
      '--output',
      '-o',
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

  it('maps every documented command-option pair, including short aliases, to Commander', () => {
    const program = createProgram();
    const en = documentedCommandOptions(readDoc('README.md'));
    const zh = documentedCommandOptions(readDoc('README.zh-CN.md'));
    const sortedEntries = (entries: Map<string, Set<string>>): Record<string, string[]> =>
      Object.fromEntries(
        [...entries.entries()]
          .map(([command, options]) => [command, [...options].sort()] as const)
          .sort(([left], [right]) => left.localeCompare(right)),
      );
    expect(sortedEntries(zh)).toEqual(sortedEntries(en));

    const expectedKeys = [
      ...TOP_LEVEL_COMMANDS.filter((name) => name !== 'ui'),
      ...UI_SUBCOMMANDS.map((name) => `ui ${name}`),
    ].sort();
    expect([...en.keys()].sort()).toEqual(expectedKeys);

    for (const [key, options] of en) {
      const command = resolveDocumentedCommand(program, key);
      const registered = commandTokenSet(command);
      expect(options.size, `${key} documents no options`).toBeGreaterThan(0);
      for (const option of options) {
        expect(registered.has(option), `${key} documents unregistered option ${option}`).toBe(true);
      }
    }

    const logsOptions = en.get('logs') ?? new Set<string>();
    expect(logsOptions.has('-o')).toBe(true);
    expect(logsOptions.has('--output')).toBe(true);
    expect(commandTokenSet(findCommand(program, 'logs')).has('-o')).toBe(true);

    const uiDraftOptions = en.get('ui draft') ?? new Set<string>();
    for (const option of ['--prepare-input', '--target', '--action', '--input', '--cwd', '--json']) {
      expect(uiDraftOptions.has(option), `ui draft missing ${option}`).toBe(true);
    }
    const uiNextOptions = en.get('ui next') ?? new Set<string>();
    for (const option of ['--spec', '--run', '--redeliver', '--cwd', '--json']) {
      expect(uiNextOptions.has(option), `ui next missing ${option}`).toBe(true);
    }
    const uiStepOptions = en.get('ui step') ?? new Set<string>();
    for (const option of ['--run', '--rev', '--action', '--op', '--input', '--cwd', '--json']) {
      expect(uiStepOptions.has(option), `ui step missing ${option}`).toBe(true);
    }
    const uiReportOptions = en.get('ui report') ?? new Set<string>();
    for (const option of ['--run', '--cwd', '--json']) {
      expect(uiReportOptions.has(option), `ui report missing ${option}`).toBe(true);
    }
  });
});
