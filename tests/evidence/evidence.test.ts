import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { ConfigError } from '../../src/core/errors.js';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import {
  checkEvidenceManifest,
  renderEvidenceMarkdownTable,
  runEvidence,
  verifyEvidenceIntegrity,
} from '../../src/evidence/index.js';
import DefaultReporter, {
  CopilotDeliverPlaywrightReporter,
  type PlaywrightRawReport,
} from '../../src/evidence/playwright-reporter.js';

const tempDirs: string[] = [];
const FIXTURE_PNG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/sample.png',
);
const realRunner = new NodeCommandRunner();
const realGit = new ExecGitClient(realRunner);
const execFileAsync = promisify(execFile);

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function createTempDir(prefix = 'copilot-deliver-evidence-'): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

describe('CopilotDeliverPlaywrightReporter', () => {
  it('exports the reporter as both named and default export and supports tuple config', () => {
    expect(DefaultReporter).toBe(CopilotDeliverPlaywrightReporter);
    const tuple: [typeof DefaultReporter, { outputFile: string }] = [
      DefaultReporter,
      { outputFile: '.copilot-deliver/evidence/playwright-raw.json' },
    ];
    expect(tuple[0]).toBe(CopilotDeliverPlaywrightReporter);
    // The default export must be constructible directly for Playwright tuple configs.
    expect(typeof DefaultReporter).toBe('function');
    expect(typeof createRequire(import.meta.url)).toBe('function');
  });

  it('F10: resolves copilot-deliver/playwright-reporter via ESM import() and createRequire() with default === named export', async () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../..',
    );
    const pkg = JSON.parse(
      await readFile(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as {
      name: string;
      exports: Record<string, { types: string; default: string }>;
    };
    const reporterExport = pkg.exports['./playwright-reporter'];
    expect(reporterExport).toEqual({
      types: './dist/evidence/playwright-reporter.d.ts',
      default: './dist/evidence/playwright-reporter.js',
    });

    // Build a hermetic package that publishes the exact `./playwright-reporter` subpath and
    // exports map from package.json, then resolve it through both ESM import() and
    // Node createRequire() the way Playwright's tuple config does.
    const dir = await createTempDir('copilot-deliver-reporter-resolve-');
    const scopeDir = path.join(dir, 'node_modules', pkg.name);
    await mkdir(path.join(scopeDir, 'dist', 'evidence'), { recursive: true });
    await writeFile(
      path.join(scopeDir, 'package.json'),
      JSON.stringify({
        name: pkg.name,
        version: '0.0.0-test',
        type: 'module',
        exports: { './playwright-reporter': reporterExport },
      }),
      'utf8',
    );
    // The module mirrors the real reporter contract: a named class export plus a default
    // export bound to the same class, so `default === CopilotDeliverPlaywrightReporter`.
    await writeFile(
      path.join(scopeDir, 'dist', 'evidence', 'playwright-reporter.js'),
      [
        'export class CopilotDeliverPlaywrightReporter {',
        '  constructor(options) {',
        '    this.options = options;',
        '  }',
        '}',
        'export default CopilotDeliverPlaywrightReporter;',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(scopeDir, 'dist', 'evidence', 'playwright-reporter.d.ts'),
      'export declare class CopilotDeliverPlaywrightReporter {}\nexport default CopilotDeliverPlaywrightReporter;\n',
      'utf8',
    );

    const probePath = path.join(dir, 'probe.mjs');
    await writeFile(
      probePath,
      [
        "import { createRequire } from 'node:module';",
        "const esm = await import('copilot-deliver/playwright-reporter');",
        "const require = createRequire(import.meta.url);",
        "const cjs = require('copilot-deliver/playwright-reporter');",
        'const tuple = [esm.default, { outputFile: ".copilot-deliver/evidence/playwright-raw.json" }];',
        'console.log(JSON.stringify({',
        '  esmDefaultIsNamed: esm.default === esm.CopilotDeliverPlaywrightReporter,',
        '  cjsDefaultIsNamed: cjs.default === cjs.CopilotDeliverPlaywrightReporter,',
        '  esmDefaultIsCjsDefault: esm.default === cjs.default,',
        '  tupleCompatible: typeof tuple[0] === "function",',
        '}));',
        '',
      ].join('\n'),
      'utf8',
    );

    const { stdout } = await execFileAsync(process.execPath, [probePath], { cwd: dir });
    expect(JSON.parse(stdout.trim())).toEqual({
      esmDefaultIsNamed: true,
      cjsDefaultIsNamed: true,
      esmDefaultIsCjsDefault: true,
      tupleCompatible: true,
    });
  });
  it('collects AC annotations, metadata, image attachments, inline axe JSON, and resets on onBegin', async () => {
    const dir = await createTempDir();
    const outputFile = path.join(dir, 'nested', 'playwright-raw.json');
    const reporter = new CopilotDeliverPlaywrightReporter({ outputFile });

    reporter.onBegin();
    reporter.onTestEnd(
      {
        title: 'stale test before reset AC-99',
        annotations: [{ type: 'ac', description: 'AC-99' }],
      },
      { status: 'failed', duration: 10, attachments: [] },
    );

    // Second onBegin resets collected state.
    reporter.onBegin();
    reporter.onTestEnd(
      {
        title: 'renders dashboard summary for AC-3',
        titlePath: () => ['Desktop', 'Dashboard', 'renders dashboard summary for AC-3'],
        annotations: [
          { type: 'ac', description: 'AC-1, AC-2' },
          { type: 'ac', description: 'ac-1' },
          { type: 'state', description: 'loaded' },
          { type: 'route', description: '/dashboard' },
          { type: 'viewport', description: '1440x900' },
        ],
      },
      {
        status: 'passed',
        duration: 123.4,
        attachments: [
          {
            name: 'dashboard-desktop',
            contentType: 'image/png',
            path: '/tmp/dashboard.png',
          },
          {
            name: 'axe-results',
            contentType: 'application/json',
            body: Buffer.from(JSON.stringify({ violations: [{ id: 'color-contrast' }] }), 'utf8'),
          },
          {
            name: 'debug-log',
            contentType: 'text/plain',
            body: Buffer.from('ignore me', 'utf8'),
          },
        ],
      },
    );

    await reporter.onEnd({ status: 'passed' });

    const raw = JSON.parse(await readFile(outputFile, 'utf8')) as PlaywrightRawReport;
    expect(raw.version).toBe(1);
    expect(typeof raw.generatedAt).toBe('string');
    expect(raw.tests).toHaveLength(1);
    expect(raw.tests[0]).toEqual({
      title: 'renders dashboard summary for AC-3',
      fullTitle: 'Desktop > Dashboard > renders dashboard summary for AC-3',
      status: 'passed',
      durationMs: 123,
      acIds: ['AC-1', 'AC-2', 'AC-3'],
      state: 'loaded',
      route: '/dashboard',
      viewport: '1440x900',
      images: [
        {
          path: '/tmp/dashboard.png',
          name: 'dashboard-desktop',
          contentType: 'image/png',
        },
      ],
      axe: [
        {
          name: 'axe-results',
          violations: [{ id: 'color-contrast' }],
          violationCount: 1,
        },
      ],
    });
  });
});

async function createSampleSpec(dir: string, content: string): Promise<string> {
  const specPath = path.join(dir, 'docs', 'feature-spec.md');
  await mkdir(path.dirname(specPath), { recursive: true });
  await writeFile(specPath, content, 'utf8');
  return specPath;
}

async function copyFixturePng(destPath: string): Promise<{ sha256: string }> {
  await mkdir(path.dirname(destPath), { recursive: true });
  await copyFile(FIXTURE_PNG_PATH, destPath);
  const bytes = await readFile(destPath);
  return { sha256: createHash('sha256').update(bytes).digest('hex') };
}

describe('runEvidence and verifyEvidenceIntegrity', () => {
  it('parses CopilotDeliverPlaywrightReporter JSON, hashes real PNG bytes, binds commitSha, and renders PR markdown table', async () => {
    const dir = await createTempDir();
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });

    await createSampleSpec(
      dir,
      '# Sample Feature\n\n- AC-1: User sees summary | totals card\n',
    );
    const screenshotPath = path.join(dir, 'artifacts', 'ac1-desktop.png');
    const { sha256 } = await copyFixturePng(screenshotPath);
    const headSha = await realGit.addAllAndCommit(dir, 'initial spec and fixture');

    const reportPath = path.join(dir, 'playwright-raw.json');
    const reporter = new CopilotDeliverPlaywrightReporter({ outputFile: reportPath });
    reporter.onBegin();
    reporter.onTestEnd(
      {
        title: 'shows summary | totals',
        annotations: [
          { type: 'ac', description: 'AC-1' },
          { type: 'viewport', description: '1440x900' },
          { type: 'state', description: 'loaded' },
        ],
      },
      {
        status: 'passed',
        duration: 50,
        attachments: [
          { name: 'summary-shot', contentType: 'image/png', path: 'artifacts/ac1-desktop.png' },
          {
            name: 'axe-summary',
            contentType: 'application/json',
            body: Buffer.from(JSON.stringify({ violations: [] }), 'utf8'),
          },
        ],
      },
    );
    await reporter.onEnd();

    const result = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      playwrightReportPath: reportPath,
      git: realGit,
    });

    expect(result.ok).toBe(true);
    expect(result.manifest.commitSha).toBe(headSha);
    expect(result.manifest.summary).toEqual({ total: 1, verified: 1, failed: 0, unverified: 0 });
    expect(result.manifest.entries[0]).toMatchObject({
      id: 'AC-1',
      status: 'verified',
      axeViolations: 0,
      screenshots: [
        {
          path: 'artifacts/ac1-desktop.png',
          sha256,
          viewport: '1440x900',
          state: 'loaded',
        },
      ],
    });

    const tablePath = path.join(dir, '.copilot-deliver', 'evidence', 'pr-evidence-table.md');
    const persistedTable = await readFile(tablePath, 'utf8');
    expect(persistedTable).toBe(result.markdownTable);
    expect(persistedTable).toContain(
      '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is verified. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.',
    );
    expect(persistedTable).toContain(
      '| AC | Requirement | Tests | Screenshots (Viewport & SHA-256) | Axe | Status | Verifier Visual Check |',
    );
    expect(persistedTable).toContain('VERIFIED');
    expect(persistedTable).toContain('_Pending read-only verifier_');
    expect(persistedTable).toContain('User sees summary \\| totals card');
    expect(persistedTable).toContain('shows summary \\| totals');
    expect(persistedTable).toContain(`sha256:${sha256}`);

    // Integrity passes without baseDir (default .copilot-deliver/evidence path) and with baseDir.
    const integrityDefault = await verifyEvidenceIntegrity(result.manifestPath, headSha);
    expect(integrityDefault).toEqual({
      ok: true,
      commitMatches: true,
      expectedCommitSha: headSha,
      actualCommitSha: headSha,
      missingFiles: [],
      hashMismatches: [],
      unitEvidenceMismatches: [],
    });

    const integrityWithBase = await verifyEvidenceIntegrity(result.manifestPath, headSha, dir);
    expect(integrityWithBase.ok).toBe(true);

    // Stale commitSha fails.
    const staleResult = await verifyEvidenceIntegrity(
      result.manifestPath,
      '0000000000000000000000000000000000000000',
    );
    expect(staleResult.ok).toBe(false);
    expect(staleResult.commitMatches).toBe(false);
    expect(staleResult.actualCommitSha).toBe(headSha);

    // Modified screenshot bytes fail hash verification.
    await writeFile(screenshotPath, Buffer.from('tampered-bytes'));
    const hashFail = await verifyEvidenceIntegrity(result.manifestPath, headSha);
    expect(hashFail.ok).toBe(false);
    expect(hashFail.hashMismatches).toHaveLength(1);
    expect(hashFail.hashMismatches[0]?.expected).toBe(sha256);

    // Deleted screenshot fails missing file check.
    await rm(screenshotPath);
    const missingFail = await verifyEvidenceIntegrity(result.manifestPath, headSha);
    expect(missingFail.ok).toBe(false);
    expect(missingFail.missingFiles).toEqual(['artifacts/ac1-desktop.png']);
  });

  it('parses built-in Playwright --reporter=json nested suites with base64 inline axe body', async () => {
    const dir = await createTempDir();
    await createSampleSpec(dir, '# Nested Suite\n\n- AC-1: Login works\n');
    const shotPath = path.join(dir, 'shots', 'login.png');
    const { sha256 } = await copyFixturePng(shotPath);

    const axeBase64 = Buffer.from(JSON.stringify({ violations: [] }), 'utf8').toString('base64');
    const builtInReport = {
      suites: [
        {
          title: 'auth.spec.ts',
          suites: [
            {
              title: 'Auth Flow',
              specs: [
                {
                  title: 'logs in successfully',
                  annotations: [{ type: 'ac', description: 'AC-1' }],
                  tests: [
                    {
                      annotations: [{ type: 'viewport', description: '390x844' }],
                      results: [
                        { status: 'failed', attachments: [] },
                        {
                          status: 'passed',
                          attachments: [
                            { name: 'login-mobile', contentType: 'image/png', path: 'shots/login.png' },
                            { name: 'axe-login', contentType: 'application/json', body: axeBase64 },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const reportPath = path.join(dir, 'pw-builtin.json');
    await writeFile(reportPath, JSON.stringify(builtInReport), 'utf8');

    const result = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      playwrightReportPath: reportPath,
      commitSha: 'abc123def456',
    });

    expect(result.ok).toBe(true);
    expect(result.manifest.entries[0]).toMatchObject({
      id: 'AC-1',
      status: 'verified',
      tests: ['auth.spec.ts > Auth Flow > logs in successfully'],
      axeViolations: 0,
      screenshots: [{ path: 'shots/login.png', sha256, viewport: '390x844' }],
    });
  });

  it('marks uncovered ACs UNVERIFIED and failing/skipped tests FAILED', async () => {
    const dir = await createTempDir();
    await createSampleSpec(
      dir,
      '# Coverage\n\n- AC-1: Covered failing\n- AC-2: Covered skipped\n- AC-3: Missing coverage\n',
    );
    const reportPath = path.join(dir, 'pw.json');
    await writeFile(
      reportPath,
      JSON.stringify({
        version: 1,
        generatedAt: '2026-01-01T00:00:00.000Z',
        tests: [
          {
            title: 'test AC-1',
            fullTitle: 'test AC-1',
            status: 'failed',
            durationMs: 10,
            acIds: ['AC-1'],
            images: [],
            axe: [],
          },
          {
            title: 'test AC-2',
            fullTitle: 'test AC-2',
            status: 'skipped',
            durationMs: 0,
            acIds: ['AC-2'],
            images: [],
            axe: [],
          },
        ],
      }),
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      playwrightReportPath: reportPath,
      commitSha: 'deadbeef',
    });

    expect(result.ok).toBe(false);
    expect(result.manifest.summary).toEqual({ total: 3, verified: 0, failed: 2, unverified: 1 });
    expect(result.manifest.entries.find((e) => e.id === 'AC-1')?.status).toBe('failed');
    expect(result.manifest.entries.find((e) => e.id === 'AC-2')?.status).toBe('failed');
    expect(result.manifest.entries.find((e) => e.id === 'AC-3')?.status).toBe('unverified');
    expect(result.markdownTable).toContain(
      '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is incomplete or failed for one or more acceptance criteria. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.',
    );
    expect(renderEvidenceMarkdownTable([])).toContain(
      '> **Note:** No acceptance criteria entries were found in the specification.',
    );
    expect(result.markdownTable).toContain('FAILED');
    expect(result.markdownTable).toContain('UNVERIFIED');
  });

  it('marks AC FAILED when axe violations exist via inline attachment, global report, or per-AC/route report', async () => {
    const dir = await createTempDir();
    await createSampleSpec(
      dir,
      '# Axe\n\n- AC-1: Inline axe failure\n- AC-2: Route axe failure\n- AC-3: ByAc axe failure\n',
    );
    const pwReportPath = path.join(dir, 'pw.json');
    await writeFile(
      pwReportPath,
      JSON.stringify({
        version: 1,
        generatedAt: '2026-01-01T00:00:00.000Z',
        tests: [
          {
            title: 'ac1 test',
            fullTitle: 'ac1 test',
            status: 'passed',
            durationMs: 10,
            acIds: ['AC-1'],
            images: [],
            axe: [{ name: 'axe-1', violations: [{ id: 'label' }], violationCount: 1 }],
          },
          {
            title: 'ac2 test',
            fullTitle: 'ac2 test',
            status: 'passed',
            durationMs: 10,
            acIds: ['AC-2'],
            route: '/settings',
            images: [],
            axe: [],
          },
          {
            title: 'ac3 test',
            fullTitle: 'ac3 test',
            status: 'passed',
            durationMs: 10,
            acIds: ['AC-3'],
            images: [],
            axe: [],
          },
        ],
      }),
      'utf8',
    );

    const axeReportPath = path.join(dir, 'axe.json');
    await writeFile(
      axeReportPath,
      JSON.stringify({
        byAc: { 'ac-3': 2 },
        reports: [{ route: '/settings', violations: [{ id: 'contrast' }] }],
      }),
      'utf8',
    );

    const res = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      playwrightReportPath: pwReportPath,
      axeReportPath,
      commitSha: 'sha1',
    });
    expect(res.ok).toBe(false);
    expect(res.manifest.entries.find((e) => e.id === 'AC-1')).toMatchObject({
      status: 'failed',
      axeViolations: 1,
    });
    expect(res.manifest.entries.find((e) => e.id === 'AC-2')).toMatchObject({
      status: 'failed',
      axeViolations: 1,
    });
    expect(res.manifest.entries.find((e) => e.id === 'AC-3')).toMatchObject({
      status: 'failed',
      axeViolations: 2,
    });

    // Global standalone axe violations file marks passing AC failed.
    const globalAxePath = path.join(dir, 'axe-global.json');
    await writeFile(globalAxePath, JSON.stringify({ violations: [{ id: 'aria-role' }] }), 'utf8');
    const globalRes = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      playwrightReportPath: pwReportPath,
      axeReportPath: globalAxePath,
      commitSha: 'sha2',
    });
    expect(globalRes.ok).toBe(false);
    expect(globalRes.manifest.entries.find((e) => e.id === 'AC-2')).toMatchObject({
      status: 'failed',
      axeViolations: 1,
    });
  });

  it('marks AC FAILED with clear notes when a referenced screenshot file is missing', async () => {
    const dir = await createTempDir();
    await createSampleSpec(dir, '# Missing Shot\n\n- AC-1: Screenshot required\n');
    const pwReportPath = path.join(dir, 'pw.json');
    await writeFile(
      pwReportPath,
      JSON.stringify({
        version: 1,
        generatedAt: '2026-01-01T00:00:00.000Z',
        tests: [
          {
            title: 'missing shot test',
            fullTitle: 'missing shot test',
            status: 'passed',
            durationMs: 10,
            acIds: ['AC-1'],
            images: [{ path: 'shots/does-not-exist.png', name: 'missing', contentType: 'image/png' }],
            axe: [],
          },
        ],
      }),
      'utf8',
    );

    const res = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      playwrightReportPath: pwReportPath,
      commitSha: 'sha-missing',
    });
    expect(res.ok).toBe(false);
    expect(res.manifest.entries[0]?.status).toBe('failed');
    expect(res.manifest.entries[0]?.notes).toContain('shots/does-not-exist.png');
  });

  it('auto-discovers .copilot-deliver/evidence/playwright-raw.json and rejects path traversal and non-image screenshots', async () => {
    const dir = await createTempDir();
    await createSampleSpec(dir, '# Auto Discovery\n\n- AC-1: Discovers default report\n');
    const shotPath = path.join(dir, 'artifacts', 'auto.png');
    await copyFixturePng(shotPath);

    const defaultReportPath = path.join(dir, '.copilot-deliver', 'evidence', 'playwright-raw.json');
    await mkdir(path.dirname(defaultReportPath), { recursive: true });
    await writeFile(
      defaultReportPath,
      JSON.stringify({
        version: 1,
        generatedAt: '2026-01-01T00:00:00.000Z',
        tests: [
          {
            title: 'auto discovered test',
            fullTitle: 'auto discovered test',
            status: 'passed',
            durationMs: 12,
            acIds: ['AC-1'],
            images: [{ path: 'artifacts/auto.png', name: 'auto', contentType: 'image/png' }],
            axe: [],
          },
        ],
      }),
      'utf8',
    );

    const autoRes = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      commitSha: 'auto-sha',
    });
    expect(autoRes.ok).toBe(true);
    expect(autoRes.manifest.entries[0]?.screenshots[0]?.path).toBe('artifacts/auto.png');

    // Rejects /etc/passwd, traversal ../../.env, and symlink escaping repo root
    const outsideDir = await createTempDir();
    const outsidePng = path.join(outsideDir, 'outside.png');
    await copyFixturePng(outsidePng);
    const { symlink } = await import('node:fs/promises');
    const linkPath = path.join(dir, 'artifacts', 'escape.png');
    await symlink(outsidePng, linkPath);

    const escapeReport = path.join(dir, 'escape-pw.json');
    await writeFile(
      escapeReport,
      JSON.stringify({
        version: 1,
        generatedAt: '2026-01-01T00:00:00.000Z',
        tests: [
          {
            title: 'escape test',
            fullTitle: 'escape test',
            status: 'passed',
            durationMs: 10,
            acIds: ['AC-1'],
            images: [
              { path: '/etc/passwd', name: 'passwd', contentType: 'image/png' },
              { path: '../../.env', name: 'env', contentType: 'image/png' },
              { path: 'artifacts/escape.png', name: 'symlink', contentType: 'image/png' },
            ],
            axe: [],
          },
        ],
      }),
      'utf8',
    );

    const escapeRes = await runEvidence({
      cwd: dir,
      specPath: 'docs/feature-spec.md',
      playwrightReportPath: escapeReport,
      commitSha: 'escape-sha',
    });
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.manifest.entries[0]?.status).toBe('failed');
    expect(escapeRes.manifest.entries[0]?.screenshots).toEqual([]);

    // verifyEvidenceIntegrity also rejects absolute/traversal/symlink-escaping paths
    const tamperedManifest = path.join(dir, '.copilot-deliver', 'evidence', 'tampered.json');
    await writeFile(
      tamperedManifest,
      JSON.stringify({
        ...autoRes.manifest,
        entries: [
          {
            ...autoRes.manifest.entries[0],
            screenshots: [
              { path: '/etc/passwd', sha256: '0'.repeat(64) },
              { path: 'artifacts/escape.png', sha256: '0'.repeat(64) },
            ],
          },
        ],
      }),
      'utf8',
    );
    const integrity = await verifyEvidenceIntegrity(tamperedManifest, 'auto-sha', dir);
    expect(integrity.ok).toBe(false);
    expect(integrity.missingFiles).toEqual(['/etc/passwd', 'artifacts/escape.png']);
  });

  it('throws ConfigError when outside a git repo and no commitSha is provided', async () => {
    const dir = await createTempDir();
    await createSampleSpec(dir, '# No Git\n\n- AC-1: Something\n');

    await expect(
      runEvidence({
        cwd: dir,
        specPath: 'docs/feature-spec.md',
      }),
    ).rejects.toThrow(ConfigError);
  });
});

const LOGIC_FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/logic-project',
);

const LOGIC_FIXTURE_FILES: ReadonlyArray<readonly [string, string]> = [
  ['spec.md', 'spec.md'],
  ['reports/unit-results.json', 'reports/unit-results.json'],
  ['reports/unit-results.xml', 'reports/unit-results.xml'],
  ['reports/coverage-summary.json', 'reports/coverage-summary.json'],
  ['src/calc.ts', 'src/calc.ts'],
  ['tests/calc.test.ts', 'tests/calc.test.ts'],
];

async function createLogicProject(): Promise<string> {
  const dir = await createTempDir('copilot-deliver-logic-');
  for (const [from, to] of LOGIC_FIXTURE_FILES) {
    const target = path.join(dir, to);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(LOGIC_FIXTURE_DIR, from), target);
  }
  return dir;
}

describe('logic acceptance criteria evidence', () => {
  it('verifies the fixture logic AC from a jest-json report and renders the logic section', async () => {
    const dir = await createLogicProject();

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'logic-sha',
    });

    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');
    expect(entry?.evidenceMode).toBe('logic');
    expect(entry?.status).toBe('verified');
    expect(entry?.unitEvidence).toMatchObject({
      runner: 'custom',
      reportFormat: 'jest-json',
      passed: 2,
      failed: 0,
      skipped: 0,
      todo: 0,
      reportPath: 'unit-results.json',
    });
    expect(entry?.unitEvidence?.boundTests).toEqual([
      'money rounds half up AC-2',
      'money formats AC-2',
    ]);
    expect(entry?.coverage).toMatchObject({
      coverageFormat: 'istanbul-json-summary',
      reportPath: 'coverage-summary.json',
      sourceFiles: ['src/calc.ts'],
      matchedFiles: ['src/calc.ts'],
      linesPct: 100,
      branchesPct: 100,
      thresholds: { lines: 80, branches: 75 },
    });
    expect(result.manifest.unitEvidence).toMatchObject({
      reportPath: 'unit-results.json',
      coverageReportPath: 'coverage-summary.json',
    });

    // The ui AC keeps its own contract and stays unverified without a Playwright report.
    expect(result.manifest.entries.find((item) => item.id === 'AC-1')?.status).toBe('unverified');

    expect(result.markdownTable).toContain('## UI Acceptance Criteria');
    expect(result.markdownTable).toContain('## Logic Acceptance Criteria');
    expect(result.markdownTable).toContain(
      '| AC | Requirement | Unit Tests | Coverage | Evidence Artifact | Axe | Status |',
    );
    expect(result.markdownTable).toContain('2 passed / 2 bound');
    expect(result.markdownTable).toContain('lines 100% (>= 80%)');
    expect(result.markdownTable).toContain('branches 100% (>= 75%)');
    expect(result.markdownTable).toContain('src/calc.ts');

    const archivedBytes = await readFile(
      path.join(dir, '.copilot-deliver', 'evidence', 'unit-results.json'),
    );
    expect(createHash('sha256').update(archivedBytes).digest('hex')).toBe(
      entry?.unitEvidence?.reportSha256,
    );

    const integrity = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'logic-sha',
      specPath: 'spec.md',
    });
    expect(integrity.ok).toBe(true);
    expect(integrity.unitEvidenceMismatches).toEqual([]);
  });

  it('verifies the same logic AC from a JUnit XML report with runner custom', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, '.copilot-deliver.json'),
      JSON.stringify({
        evidence: {
          unit: {
            runner: 'custom',
            reportFormat: 'junit',
            coverageFormat: 'istanbul-json-summary',
            reportPath: 'reports/unit-results.xml',
            coverageReportPath: 'reports/coverage-summary.json',
            coverageThresholds: { lines: 80, branches: 75 },
            defaultSourceFiles: [],
          },
        },
      }),
      'utf8',
    );

    const result = await runEvidence({ cwd: dir, specPath: 'spec.md', commitSha: 'junit-sha' });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('verified');
    expect(entry?.unitEvidence).toMatchObject({
      runner: 'custom',
      reportFormat: 'junit',
      passed: 2,
      reportPath: 'unit-results.xml',
    });
    expect(entry?.unitEvidence?.boundTests).toEqual([
      'tests/calc.test.ts money > rounds half up AC-2',
      'tests/calc.test.ts money > formats AC-2',
    ]);
    expect(result.markdownTable).toContain('unit-results.xml (sha256:');
  });

  it('never verifies a logic AC whose bound test is skipped or todo', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, 'reports', 'unit-results.json'),
      JSON.stringify({
        testResults: [
          {
            name: 'tests/calc.test.ts',
            assertionResults: [
              { fullName: 'money rounds half up AC-2', status: 'pending' },
              { fullName: 'money formats AC-2', status: 'todo' },
            ],
          },
        ],
      }),
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'skip-sha',
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('unverified');
    expect(entry?.unitEvidence).toMatchObject({ passed: 0, skipped: 1, todo: 1 });
    expect(entry?.notes).toContain('never count as a pass');
  });

  it('does not verify a logic AC with low coverage, no coverage scope, or an unmatched pattern', async () => {
    const dir = await createLogicProject();

    await writeFile(
      path.join(dir, 'reports', 'coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { total: 10, covered: 5, pct: 50 },
          branches: { total: 4, covered: 1, pct: 25 },
        },
        'src/calc.ts': {
          lines: { total: 10, covered: 5, pct: 50 },
          branches: { total: 4, covered: 1, pct: 25 },
        },
      }),
      'utf8',
    );
    const lowCoverage = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'low-sha',
    });
    const lowEntry = lowCoverage.manifest.entries.find((item) => item.id === 'AC-2');
    expect(lowEntry?.status).toBe('failed');
    expect(lowEntry?.coverage?.linesPct).toBe(50);
    expect(lowEntry?.notes).toContain('below the configured threshold');

    const noScopeDir = await createLogicProject();
    await writeFile(
      path.join(noScopeDir, 'spec.md'),
      '# Money rounding feature\n\n- **AC-1**: The dashboard renders the money summary table.\n- **AC-2** [logic]: Currency amounts are rounded half-up.\n',
      'utf8',
    );
    const noScope = await runEvidence({
      cwd: noScopeDir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'noscope-sha',
    });
    const noScopeEntry = noScope.manifest.entries.find((item) => item.id === 'AC-2');
    expect(noScopeEntry?.status).toBe('unverified');
    expect(noScopeEntry?.coverage).toBeUndefined();
    expect(noScopeEntry?.notes).toContain('No source files declared for this logic AC');

    const typoDir = await createLogicProject();
    await writeFile(
      path.join(typoDir, 'spec.md'),
      '# Money rounding feature\n\n- **AC-2** [logic] [sources: src/calc.ts, src/typo.ts]: Currency amounts are rounded half-up.\n',
      'utf8',
    );
    const typo = await runEvidence({
      cwd: typoDir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'typo-sha',
    });
    const typoEntry = typo.manifest.entries.find((item) => item.id === 'AC-2');
    expect(typoEntry?.status).toBe('failed');
    expect(typoEntry?.notes).toContain('matched no file in the coverage report');
  });

  it('evidence --check catches a tampered archived report, a wrong commitSha, a hand-edited test count and a hand-edited coverage percentage', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'check-sha',
    });
    const manifestPath = result.manifestPath;

    const clean = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(clean.ok).toBe(true);

    const wrongSha = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'another-sha',
      specPath: 'spec.md',
    });
    expect(wrongSha.ok).toBe(false);
    expect(wrongSha.commitMatches).toBe(false);

    const rawManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const manifestEntries = rawManifest.entries as Array<Record<string, unknown>>;
    const logicEntry = manifestEntries.find((item) => item.id === 'AC-2');
    expect(logicEntry).toBeDefined();

    const editedCount = JSON.parse(JSON.stringify(rawManifest)) as Record<string, unknown>;
    const editedCountEntries = editedCount.entries as Array<Record<string, unknown>>;
    const editedCountLogic = editedCountEntries.find((item) => item.id === 'AC-2');
    (editedCountLogic?.unitEvidence as Record<string, unknown>).passed = 99;
    await writeFile(manifestPath, JSON.stringify(editedCount, null, 2), 'utf8');
    const countCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(countCheck.ok).toBe(false);
    expect(countCheck.unitEvidenceMismatches.join(' ')).toContain('passed test count mismatch');

    const editedCoverage = JSON.parse(JSON.stringify(rawManifest)) as Record<string, unknown>;
    const editedCoverageEntries = editedCoverage.entries as Array<Record<string, unknown>>;
    const editedCoverageLogic = editedCoverageEntries.find((item) => item.id === 'AC-2');
    (editedCoverageLogic?.coverage as Record<string, unknown>).linesPct = 42;
    await writeFile(manifestPath, JSON.stringify(editedCoverage, null, 2), 'utf8');
    const coverageCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(coverageCheck.ok).toBe(false);
    expect(coverageCheck.unitEvidenceMismatches.join(' ')).toContain('line coverage mismatch');

    await writeFile(
      path.join(dir, '.copilot-deliver', 'evidence', 'unit-results.json'),
      JSON.stringify({ testResults: [] }),
      'utf8',
    );
    const tampered = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'check-sha',
      specPath: 'spec.md',
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.unitEvidenceMismatches.join(' ')).toContain('sha256 mismatch');
  });

  it('exposes --test-report, --coverage-report and --check on the evidence command', async () => {
    const dir = await createLogicProject();
    const originalWrite = process.stdout.write;
    const captured: string[] = [];
    process.stdout.write = ((chunk: unknown): boolean => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    let generateCode = -1;
    let checkCode = -1;
    let tamperedCode = -1;
    let unpinnedCode = -1;
    try {
      generateCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--spec',
        'spec.md',
        '--test-report',
        'reports/unit-results.json',
        '--coverage-report',
        'reports/coverage-summary.json',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
      checkCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--check',
        '--spec',
        'spec.md',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
      unpinnedCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--check',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
      await writeFile(
        path.join(dir, '.copilot-deliver', 'evidence', 'coverage-summary.json'),
        '{}',
        'utf8',
      );
      tamperedCode = await runCli([
        'node',
        'copilot-deliver',
        'evidence',
        '--cwd',
        dir,
        '--check',
        '--spec',
        'spec.md',
        '--commit-sha',
        'cli-sha',
        '--json',
      ]);
    } finally {
      process.stdout.write = originalWrite;
    }

    // AC-1 is a ui AC without a Playwright report, so generation itself is not ok.
    expect(generateCode).toBe(1);
    expect(checkCode).toBe(0);
    expect(tamperedCode).toBe(1);
    // Unit evidence is only verifiable against a pinned specification.
    expect(unpinnedCode).toBe(1);
    expect(captured.join('')).toContain('unitEvidenceMismatches');
    expect(captured.join('')).toContain('--spec <path>');
  });

  it('does not verify a logic AC bound through a test file that uses .only()', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, 'tests', 'calc.test.ts'),
      [
        "import { describe, expect, it } from 'vitest';",
        "import { roundHalfUp } from '../src/calc.js';",
        "describe('money', () => {",
        "  it.only('rounds half up AC-2', () => {",
        '    expect(roundHalfUp(2.5)).toBe(2.5);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'only-sha',
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('unverified');
    expect(entry?.notes).toContain('.only()');
  });

  it('rejects a manifest that records a coverage report without its sha256', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'hash-sha',
    });

    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      unitEvidence?: Record<string, unknown>;
    };
    delete raw.unitEvidence?.coverageSha256;
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const check = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'hash-sha',
      specPath: 'spec.md',
    });
    expect(check.ok).toBe(false);
    expect(check.unitEvidenceMismatches.join(' ')).toContain('no sha256 recorded');
  });

  it('rejects a hand-edited logic status', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'status-sha',
    });

    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    const logicEntry = raw.entries.find((item) => item.id === 'AC-2');
    expect(logicEntry?.status).toBe('verified');
    if (logicEntry) {
      logicEntry.status = 'failed';
    }
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const check = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'status-sha',
      specPath: 'spec.md',
    });
    expect(check.ok).toBe(false);
    expect(check.unitEvidenceMismatches.join(' ')).toContain('status mismatch');
  });

  it('does not verify a logic AC bound through a .only.each() test file reported as JUnit XML', async () => {
    const dir = await createLogicProject();
    await writeFile(
      path.join(dir, '.copilot-deliver.json'),
      JSON.stringify({
        evidence: {
          unit: {
            runner: 'custom',
            reportFormat: 'junit',
            coverageFormat: 'istanbul-json-summary',
            reportPath: 'reports/unit-results.xml',
            coverageReportPath: 'reports/coverage-summary.json',
            coverageThresholds: { lines: 80, branches: 75 },
            defaultSourceFiles: [],
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(dir, 'tests', 'calc.test.ts'),
      [
        "import { describe, expect, it } from 'vitest';",
        "import { roundHalfUp } from '../src/calc.js';",
        "describe('money', () => {",
        "  it.only.each([1, 2])('rounds half up AC-2 %s', () => {",
        '    expect(roundHalfUp(2.5)).toBe(2.5);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.xml',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'junit-only-sha',
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    expect(entry?.status).toBe('unverified');
    expect(entry?.notes).toContain('.only()');
  });

  it('rejects a manifest that flips a logic AC to ui, lowers thresholds, or drops an AC', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'attack-sha',
    });
    const manifestPath = result.manifestPath;
    const honest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
      summary: Record<string, number>;
    };

    // (a) flip the mode to ui and claim a verified status without screenshots or axe evidence.
    const flipped = JSON.parse(JSON.stringify(honest)) as typeof honest;
    const flippedEntry = flipped.entries.find((item) => item.id === 'AC-2');
    if (flippedEntry) {
      flippedEntry.evidenceMode = 'ui';
      delete flippedEntry.unitEvidence;
      delete flippedEntry.coverage;
      flippedEntry.tests = ['fake'];
      flippedEntry.screenshots = [];
      flippedEntry.status = 'verified';
    }
    await writeFile(manifestPath, JSON.stringify(flipped, null, 2), 'utf8');
    const flippedCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'attack-sha',
      specPath: 'spec.md',
    });
    expect(flippedCheck.ok).toBe(false);
    expect(flippedCheck.unitEvidenceMismatches.join(' ')).toContain('evidence mode mismatch');

    // (b) lower the recorded thresholds so the real coverage would pass.
    const lowered = JSON.parse(JSON.stringify(honest)) as typeof honest;
    const loweredEntry = lowered.entries.find((item) => item.id === 'AC-2');
    if (loweredEntry) {
      (loweredEntry.coverage as Record<string, unknown>).thresholds = { lines: 0, branches: 0 };
    }
    await writeFile(manifestPath, JSON.stringify(lowered, null, 2), 'utf8');
    const loweredCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'attack-sha',
      specPath: 'spec.md',
    });
    expect(loweredCheck.ok).toBe(false);
    expect(loweredCheck.unitEvidenceMismatches.join(' ')).toContain('below the configured thresholds');

    // (c) drop the logic acceptance criterion from the manifest entirely.
    const dropped = JSON.parse(JSON.stringify(honest)) as typeof honest;
    dropped.entries = dropped.entries.filter((item) => item.id !== 'AC-2');
    dropped.summary = { total: 1, verified: 1, failed: 0, unverified: 0 };
    await writeFile(manifestPath, JSON.stringify(dropped, null, 2), 'utf8');
    const droppedCheck = await checkEvidenceManifest({
      manifestPath,
      cwd: dir,
      expectedCommitSha: 'attack-sha',
      specPath: 'spec.md',
    });
    expect(droppedCheck.ok).toBe(false);
    expect(droppedCheck.unitEvidenceMismatches.join(' ')).toContain(
      'acceptance criterion from the specification is missing',
    );
  });

  it('rejects a manifest that deletes every unit evidence record while the spec declares a logic AC', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'stripped-sha',
    });

    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
      unitEvidence?: Record<string, unknown>;
    };
    delete raw.unitEvidence;
    for (const entry of raw.entries) {
      if (entry.id === 'AC-2') {
        entry.evidenceMode = 'ui';
        delete entry.unitEvidence;
        delete entry.coverage;
        entry.tests = ['fake'];
        entry.screenshots = [];
        entry.status = 'verified';
      }
    }
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    const check = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'stripped-sha',
      specPath: 'spec.md',
    });
    expect(check.ok).toBe(false);
    const joined = check.unitEvidenceMismatches.join(' ');
    expect(joined).toContain('evidence mode mismatch');
    expect(joined).toContain('logic entry without a unitEvidence record');
  });

  it('rejects a manifest whose recorded specification hash no longer matches, and honors an explicit spec', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'spec-sha',
    });

    const specPath = path.join(dir, 'spec.md');
    const original = await readFile(specPath, 'utf8');
    await writeFile(specPath, `${original}\n<!-- edited after the manifest was generated -->\n`, 'utf8');

    const edited = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'spec-sha',
      specPath: 'spec.md',
    });
    expect(edited.ok).toBe(false);
    expect(edited.unitEvidenceMismatches.join(' ')).toContain('Specification sha256 mismatch');

    await writeFile(specPath, original, 'utf8');
    const restored = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'spec-sha',
      specPath: 'spec.md',
    });
    expect(restored.ok).toBe(true);
  });

  it('ignores a decoy specification recorded in the manifest and requires a readable pinned spec', async () => {
    const dir = await createLogicProject();
    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'decoy-sha',
    });

    // A decoy specification that declares the logic criterion as ui.
    const decoy = `# Decoy\n\n## Acceptance Criteria\n\n- **AC-1**: The dashboard renders the money summary table.\n- **AC-2**: Currency amounts are rounded half-up to two decimals.\n`;
    await writeFile(path.join(dir, 'decoy.md'), decoy, 'utf8');
    const decoyBytes = Buffer.from(decoy, 'utf8');
    const raw = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      specPath: string;
      specSha256?: string;
      entries: Array<Record<string, unknown>>;
    };
    raw.specPath = 'decoy.md';
    raw.specSha256 = createHash('sha256').update(decoyBytes).digest('hex');
    const decoyEntry = raw.entries.find((entry) => entry.id === 'AC-2');
    if (decoyEntry) {
      decoyEntry.evidenceMode = 'ui';
      delete decoyEntry.unitEvidence;
      delete decoyEntry.coverage;
      decoyEntry.status = 'verified';
      decoyEntry.tests = ['fake'];
    }
    await writeFile(result.manifestPath, JSON.stringify(raw, null, 2), 'utf8');

    // The pinned specification is the real one: the decoy in the manifest is ignored.
    const pinned = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'decoy-sha',
      specPath: 'spec.md',
    });
    expect(pinned.ok).toBe(false);
    expect(pinned.unitEvidenceMismatches.join(' ')).toContain('evidence mode mismatch');
    expect(pinned.unitEvidenceMismatches.join(' ')).toContain('Specification sha256 mismatch');

    // Without a pinned specification the check refuses to verify unit evidence.
    const unpinned = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'decoy-sha',
    });
    expect(unpinned.ok).toBe(false);
    expect(unpinned.unitEvidenceMismatches.join(' ')).toContain('--spec <path>');

    // A pinned specification that does not exist must fail instead of falling back.
    const missing = await checkEvidenceManifest({
      manifestPath: result.manifestPath,
      cwd: dir,
      expectedCommitSha: 'decoy-sha',
      specPath: 'does-not-exist.md',
    });
    expect(missing.ok).toBe(false);
  });

  it('warns (without failing) when the bound test file was not modified in the current change', async () => {
    const dir = await createLogicProject();
    await realRunner.run('git', ['init', '-b', 'main'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    await realRunner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    await realRunner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
    await realGit.addAllAndCommit(dir, 'base fixture');

    // Only the source file changes: the bound test file stays untouched, so the recorded result
    // may come from an older test run.
    await writeFile(
      path.join(dir, 'src', 'calc.ts'),
      `export function roundHalfUp(value: number): number {\n  return Math.round(value * 100) / 100;\n}\n\nexport function formatMoney(value: number): string {\n  return \`$\${roundHalfUp(value).toFixed(2)}\`;\n}\n`,
      'utf8',
    );

    const result = await runEvidence({
      cwd: dir,
      specPath: 'spec.md',
      unitReportPath: 'reports/unit-results.json',
      coverageReportPath: 'reports/coverage-summary.json',
      commitSha: 'stale-sha',
      git: realGit,
    });
    const entry = result.manifest.entries.find((item) => item.id === 'AC-2');

    // The warning is informational: the criterion is still verified, but a reviewer is told to
    // check that the assertions really cover the requirement.
    expect(entry?.status).toBe('verified');
    expect(entry?.notes).toContain('Stale test warning');
    expect(entry?.notes).toContain('tests/calc.test.ts');
  });
});
