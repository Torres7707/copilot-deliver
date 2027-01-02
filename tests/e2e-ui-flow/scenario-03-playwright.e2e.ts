import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { UiEnvelopeSchema } from '../../src/ui/protocol.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import { runUiCommand } from '../../src/ui/transition.js';
import {
  EVIDENCE_DIR,
  cleanupTempDirs,
  git,
  gitHead,
  initGitRepo,
  makePolicyDependencies,
  makeTempDir,
  readFileAt,
  readJsonAt,
  readyPreflight,
  sha256,
  writeFileAt,
} from './helpers.js';
import {
  ORDER_BASELINE_SRC,
  ORDER_GREEN_SRC,
  ORDER_SPEC,
  ORDER_UNIT_TEST_FILE,
} from './order-export-fixture.js';

afterEach(cleanupTempDirs);

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PW_REPORTER = path.join(REPO_ROOT, 'src', 'evidence', 'playwright-reporter.ts');
const SPEC_PATH = 'docs/specs/order-export.md';
const TEST_FILE = 'tests/order-export.acceptance.spec.ts';
const RAW_REPORT = `${EVIDENCE_DIR}/playwright-raw.json`;

const PW_PLAYWRIGHT_CONFIG = `import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  testMatch: 'order-export.acceptance.spec.ts',
  reporter: [[${JSON.stringify(PW_REPORTER)}]],
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },
  ],
});
`;

const PW_DELIVER_CONFIG = {
  version: 1,
  mode: 'enforce',
  commands: {
    test: 'node --test tests/order-export.unit.test.mjs',
    e2e: 'node node_modules/playwright/cli.js test',
  },
  evidence: {
    outputDir: EVIDENCE_DIR,
    viewports: ['1440x900', '390x844'],
    requireAxe: true,
    playwrightReportPath: RAW_REPORT,
  },
};

const PW_ACCEPTANCE_SPEC = [
  "import { expect, test } from '@playwright/test';",
  "import assert from 'node:assert/strict';",
  "import { mkdir, readFile, writeFile } from 'node:fs/promises';",
  "import path from 'node:path';",
  "import { createRequire } from 'node:module';",
  "import { exportCsv, renderOrderPage, renderPanel, summarizeOrders, triggerOrderExportDownload } from '../src/order-export.mjs';",
  '',
  'const require = createRequire(import.meta.url);',
  "const AXE_SOURCE = require.resolve('axe-core/axe.min.js');",
  "const SPEC_PATH = 'docs/specs/order-export.md';",
  "const SPEC_SHA = '__SPEC_SHA__';",
  "const VIEWPORTS = { desktop: '1440x900', mobile: '390x844' };",
  'const ORDERS = [',
  "  { id: 'A-1', status: 'open', amount: 10, local: false },",
  "  { id: 'A-2', status: 'paid', amount: 20, local: false },",
  "  { id: 'L-9', status: 'open', amount: 5, local: true },",
  '];',
  '',
  'function parseCsv(text) {',
  '  const rows = [];',
  '  let row = [];',
  "  let field = '';",
  '  let inQuotes = false;',
  '  for (let index = 0; index < text.length; index += 1) {',
  '    const ch = text[index];',
  '    if (inQuotes) {',
  "      if (ch === '\"') {",
  "        if (text[index + 1] === '\"') {",
  "          field += '\"';",
  '          index += 1;',
  '        } else {',
  '          inQuotes = false;',
  '        }',
  '      } else {',
  '        field += ch;',
  '      }',
  "    } else if (ch === '\"') {",
  '      inQuotes = true;',
  "    } else if (ch === ',') {",
  '      row.push(field);',
  "      field = '';",
  "    } else if (ch === '\\n') {",
  '      row.push(field);',
  '      rows.push(row);',
  '      row = [];',
  "      field = '';",
  "    } else if (ch !== '\\r') {",
  '      field += ch;',
  '    }',
  '  }',
  '  if (field.length > 0 || row.length > 0) {',
  '    row.push(field);',
  '    rows.push(row);',
  '  }',
  '  return rows;',
  '}',
  '',
  'async function assertLayout(page, projectName) {',
  '  const viewport = VIEWPORTS[projectName];',
  "  const layout = viewport === '390x844' ? 'cards' : 'table';",
  "  const main = page.getByRole('main');",
  "  await expect(main).toHaveAttribute('lang', 'en');",
  "  await expect(main).toHaveAttribute('data-layout', layout);",
  "  await expect(main).toHaveAttribute('data-viewport', viewport);",
  "  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Order Export');",
  "  await expect(page.getByRole('heading', { level: 2 })).toHaveText('Summary');",
  "  if (layout === 'table') {",
  "    await expect(page.locator('table[data-layout=\"table\"]')).toHaveAttribute('data-viewport', viewport);",
  "    await expect(page.locator('th[scope=\"col\"]').first()).toBeVisible();",
  '  } else {',
  "    await expect(page.locator('ul[data-layout=\"cards\"]')).toHaveAttribute('aria-label', 'Visible orders');",
  "    await expect(page.locator('ul li').first()).toBeVisible();",
  '  }',
  '}',
  '',
  'async function capture(page, testInfo, ac) {',
  '  const projectName = testInfo.project.name;',
  "  const dir = path.join(process.cwd(), 'artifacts');",
  '  await mkdir(dir, { recursive: true });',
  '  const shotPath = path.join(dir, ac + \'-\' + projectName + \'.png\');',
  '  await page.screenshot({ path: shotPath });',
  "  await testInfo.attach('screenshot-' + ac + '-' + projectName, { path: shotPath, contentType: 'image/png' });",
  "  await page.addScriptTag({ path: AXE_SOURCE });",
  '  const results = await page.evaluate(async () => {',
  "    const axe = (globalThis as { axe?: { run: () => Promise<{ violations: unknown[] }> } }).axe;",
  "    if (axe === undefined) throw new Error('axe-core is not loaded');",
  '    return axe.run();',
  '  });',
  '  await expect(results.violations).toEqual([]);',
  "  const axePath = path.join(dir, 'axe-' + ac + '-' + projectName + '.json');",
  "  await writeFile(axePath, JSON.stringify(results, null, 2), 'utf8');",
  "  await testInfo.attach('axe-' + ac + '-' + projectName, { path: axePath, contentType: 'application/json' });",
  '}',
  '',
  'const CASES = [',
  '  {',
  "    ac: 'AC-1',",
  "    state: 'loaded',",
  "    title: 'AC-1 summary counts visible orders including total',",
    '    run: async (page, projectName) => {',
  '      const viewport = VIEWPORTS[projectName as keyof typeof VIEWPORTS];',
  "      assert.deepEqual(summarizeOrders(ORDERS, 'open'), { count: 2, total: 15 });",
  "      const html = renderOrderPage(ORDERS, { filter: 'open', state: 'loaded', viewport });",
  '      await page.setContent(html);',
  "      await expect(page.locator('#summary-count')).toHaveText('2');",
  "      await expect(page.locator('#summary-total')).toHaveText('Total 15');",
  '      await assertLayout(page, projectName);',
  '    },',
  '  },',
  '  {',
  "    ac: 'AC-2',",
  "    state: 'loaded',",
  "    title: 'AC-2 export downloads rows.csv in visible row order',",
    '    run: async (page, projectName) => {',
  "      assert.equal(exportCsv(ORDERS, 'paid'), 'id,amount\\nA-2,20\\nL-9,5\\n');",
  "      assert.deepEqual(triggerOrderExportDownload(ORDERS, 'paid'), { filename: 'rows.csv', mimeType: 'text/csv;charset=utf-8', content: 'id,amount\\nA-2,20\\nL-9,5\\n' });",
  "      const html = renderOrderPage(ORDERS, { filter: 'paid', state: 'loaded', viewport: VIEWPORTS[projectName as keyof typeof VIEWPORTS] });",
  '      await page.setContent(html);',
  "      await expect(page.locator('#export-csv')).toHaveAttribute('data-download-filename', 'rows.csv');",
  "      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.locator('#export-csv').click()]);",
  "      assert.equal(download.suggestedFilename(), 'rows.csv');",
  '      const downloadPath = await download.path();',
  "      assert.ok(downloadPath, 'download path must exist');",
  "      assert.equal(await readFile(downloadPath, 'utf8'), 'id,amount\\nA-2,20\\nL-9,5\\n');",
  '      await assertLayout(page, projectName);',
  '    },',
  '  },',
  '  {',
  "    ac: 'AC-3',",
  "    state: 'loaded',",
  "    title: 'AC-3 CSV escapes commas, quotes and embedded newlines',",
    '    run: async (page, projectName) => {',
  "      const special = [{ id: 'A,1', status: 'open', amount: 'say \"hi\"\\nnext', local: false }];",
  "      const csv = exportCsv(special, 'open');",
  "      assert.equal(csv, 'id,amount\\n\"A,1\",\"say \"\"hi\"\"\\nnext\"\\n');",
  "      assert.deepEqual(parseCsv(csv), [['id', 'amount'], ['A,1', 'say \"hi\"\\nnext']]);",
  "      const html = renderOrderPage(special, { filter: 'open', state: 'loaded', viewport: VIEWPORTS[projectName as keyof typeof VIEWPORTS] });",
  '      await page.setContent(html);',
  "      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.locator('#export-csv').click()]);",
  "      assert.equal(download.suggestedFilename(), 'rows.csv');",
  '      const downloadPath = await download.path();',
  "      assert.ok(downloadPath, 'download path must exist');",
  "      const downloaded = await readFile(downloadPath, 'utf8');",
  "      assert.equal(downloaded, 'id,amount\\n\"A,1\",\"say \"\"hi\"\"\\nnext\"\\n');",
  "      assert.deepEqual(parseCsv(downloaded), [['id', 'amount'], ['A,1', 'say \"hi\"\\nnext']]);",
  '      await assertLayout(page, projectName);',
  '    },',
  '  },',
  '  {',
  "    ac: 'AC-4',",
  "    state: 'states',",
  "    title: 'AC-4 empty loading 403 and 500 states render without export',",
    '    run: async (page, projectName) => {',
  '      for (const [state, text] of [',
  "        ['empty', 'No orders'],",
  "        ['loading', 'Loading orders…'],",
  "        ['403', 'Access denied (403)'],",
  "        ['500', 'Server error (500)'],",
  '      ] as const) {',
  '        const panel = renderPanel(state);',
  '        assert.equal(panel.text, text);',
  '        assert.equal(panel.canExport, false);',
  '        const html = renderOrderPage(ORDERS, { filter: \'all\', state, viewport: VIEWPORTS[projectName as keyof typeof VIEWPORTS] });',
  '        await page.setContent(html);',
  "        await expect(page.locator('#state-panel')).toHaveText(text);",
  "        await expect(page.getByRole('button')).toHaveCount(0);",
  '        await assertLayout(page, projectName);',
  '      }',
  '    },',
  '  },',
  '];',
  '',
  'for (const item of CASES) {',
  '  test(item.title, {',
  '    annotation: [',
  "      { type: 'ac', description: item.ac },",
  "      { type: 'spec', description: SPEC_PATH },",
  "      { type: 'spec-sha256', description: SPEC_SHA },",
  "      { type: 'state', description: item.state },",
  '    ],',
  '  }, async ({ page }, testInfo) => {',
  '    await item.run(page, testInfo.project.name);',
  '    await capture(page, testInfo, item.ac);',
  '  });',
  '}',
  '',
].join('\n');

interface PlaywrightFixture {
  dir: string;
  baseSha: string;
  specSha: string;
  worktreeKey: string;
  scope: string;
}

async function createPlaywrightOrderFixture(): Promise<PlaywrightFixture> {
  const dir = await makeTempDir('copilot-deliver-e2e-pw-order-');
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\nartifacts/\ntest-results/\nplaywright-report/\n');
  await writeFileAt(
    dir,
    'package.json',
    `${JSON.stringify(
      {
        name: 'order-export-playwright-fixture',
        private: true,
        type: 'module',
        devDependencies: { '@playwright/test': '1.66.1', 'axe-core': '4.14.0' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFileAt(dir, 'playwright.config.ts', PW_PLAYWRIGHT_CONFIG);
  await writeFileAt(dir, '.copilot-deliver.json', `${JSON.stringify(PW_DELIVER_CONFIG, null, 2)}\n`);
  const specSha = sha256(ORDER_SPEC);
  await writeFileAt(dir, SPEC_PATH, ORDER_SPEC);
  await writeFileAt(
    dir,
    '.github/copilot-deliver/trusted-specs.json',
    `${JSON.stringify(
      {
        version: 1,
        specs: [
          {
            path: SPEC_PATH,
            sha256: specSha,
            approvedBy: 'maintainers',
            approvedAt: '2027-01-01',
            source: 'governance-e2e',
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  await writeFileAt(dir, 'src/order-export.mjs', ORDER_BASELINE_SRC);
  await writeFileAt(dir, 'tests/order-export.unit.test.mjs', ORDER_UNIT_TEST_FILE);
  await initGitRepo(dir);
  await git(dir, ['remote', 'add', 'origin', dir]);
  await git(dir, ['push', '-q', 'origin', 'main']);
  const baseSha = await gitHead(dir);
  await execFileAsync(
    'npm',
    ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-package-lock'],
    { cwd: dir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const scopeInfo = await resolveWorktreeScope({ cwd: dir });
  return {
    dir,
    baseSha,
    specSha,
    worktreeKey: scopeInfo.worktreeKey,
    scope: scopeInfo.scope,
  };
}

describe('Scenario 3 — real Chromium + Playwright + axe-core E2E', { timeout: 300_000 }, () => {
  it('runs all 4 ACs in real Chromium for desktop and mobile through red, green, gates, commit and sealed round-1', async () => {
    const fixture = await createPlaywrightOrderFixture();
    const { dir, baseSha, specSha } = fixture;
    const deps = makePolicyDependencies({
      state: 'A',
      reviewedCommit: baseSha,
      baseRef: 'refs/remotes/origin/main',
    });
    const next = await runUiCommand('next', {
      cwd: dir,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    UiEnvelopeSchema.parse(next);
    expect(next.phase).toBe('stage0');
    expect(next.reasonCode).toBe('TRUSTED_SPEC_REGISTERED');
    const runId = next.runId;
    if (runId === null || runId.length === 0) throw new Error('expected a created run id');
    let rev = next.rev;
    let opCounter = 0;
    const step = async (action: string, payload: unknown) => {
      opCounter += 1;
      const envelope = await runUiCommand('step', {
        cwd: dir,
        run: runId,
        rev,
        action,
        op: `op-pw-${String(opCounter).padStart(3, '0')}`,
        input: JSON.stringify(payload),
        preflight: readyPreflight(),
        approvalDependencies: deps,
      });
      expect(envelope.result.success).toBe(false);
      rev = envelope.rev;
      return envelope;
    };

    const clear = await step('stage0_verdict', { status: 'clear', summary: 'Contract and 4 ACs readable' });
    expect(clear.phase).toBe('stage1');
    const prepared = await step('prepare_tests', { acIds: ['AC-1', 'AC-2', 'AC-3', 'AC-4'] });
    const activeScope = prepared.scope;
    expect(prepared.nextAction).toBe('record_red');
    expect((await git(dir, ['symbolic-ref', '--short', 'HEAD'])).trim()).toBe('deliver/order-export');

    await writeFileAt(dir, TEST_FILE, PW_ACCEPTANCE_SPEC.replaceAll('__SPEC_SHA__', specSha));
    const red = await step('record_red', {
      cases: [
        { acId: 'AC-1', testFile: TEST_FILE, caseName: 'AC-1 summary counts visible orders including total', expectedFailure: 'summary count/total' },
        { acId: 'AC-2', testFile: TEST_FILE, caseName: 'AC-2 export downloads rows.csv in visible row order', expectedFailure: 'header/order' },
        { acId: 'AC-3', testFile: TEST_FILE, caseName: 'AC-3 CSV escapes commas, quotes and embedded newlines', expectedFailure: 'CSV quoting' },
        { acId: 'AC-4', testFile: TEST_FILE, caseName: 'AC-4 empty loading 403 and 500 states render without export', expectedFailure: 'state panel' },
      ],
    });
    expect(red.phase).toBe('stage2');
    expect(red.facts.status).toBe('real_red');
    const redReport = await readJsonAt<{
      schemaVersion: number;
      tests: Array<{ status: string; projectName: string; viewport: string; explicitAcIds?: string[] }>;
    }>(dir, RAW_REPORT);
    expect(redReport.schemaVersion).toBe(2);
    expect(redReport.tests).toHaveLength(8);
    expect(redReport.tests.every((entry) => entry.status === 'failed')).toBe(true);
    expect(redReport.tests.filter((entry) => entry.projectName === 'desktop')).toHaveLength(4);
    expect(redReport.tests.filter((entry) => entry.projectName === 'mobile')).toHaveLength(4);
    expect(new Set(redReport.tests.map((entry) => entry.viewport))).toEqual(
      new Set(['1440x900', '390x844']),
    );
    expect(new Set(redReport.tests.flatMap((entry) => entry.explicitAcIds ?? []))).toEqual(
      new Set(['AC-1', 'AC-2', 'AC-3', 'AC-4']),
    );

    await writeFileAt(dir, 'src/order-export.mjs', ORDER_GREEN_SRC);
    const implemented = await step('implement_slice', {});
    expect(implemented.facts.status).toBe('slice_implemented');
    expect(implemented.nextAction).toBe('run_gates');
    const greenReport = await readJsonAt<{
      tests: Array<{ status: string; projectName: string }>;
    }>(dir, RAW_REPORT);
    expect(greenReport.tests).toHaveLength(8);
    expect(greenReport.tests.every((entry) => entry.status === 'passed')).toBe(true);

    const gated = await step('run_gates', {});
    expect(gated.phase).toBe('pending_commit');
    expect(gated.facts.status).toBe('gates_passed');

    const committed = await step('commit', {});
    expect(committed.phase).toBe('stage3');
    expect(committed.nextAction).toBe('finalize');
    const headSha = (await gitHead(dir)).trim();
    const commitFacts = committed.facts as { commitSha: string; changedPaths: string[] };
    expect(commitFacts.commitSha).toBe(headSha);
    expect(commitFacts.changedPaths).toEqual(expect.arrayContaining(['src/order-export.mjs', TEST_FILE]));
    expect((await git(dir, ['rev-parse', `${headSha}^`])).trim()).toBe(baseSha);

    const finalized = await step('finalize', {});
    expect(finalized.phase).toBe('pending_verifier');
    expect(finalized.nextAction).toBe('prepare_handoff');
    expect(finalized.result).toEqual({ kind: 'pending_verifier', success: false });

    const roundDir = path.join(dir, EVIDENCE_DIR, 'ui-v1', activeScope, runId, 'round-1');
    const packetPath = path.join(roundDir, 'packet.json');
    const packetText = await readFile(packetPath, 'utf8');
    const packet = JSON.parse(packetText) as {
      commitSha: string;
      spec: { path: string; sha256: string };
      acs: Array<{ id: string; status: string; mode: string }>;
      attachments: Array<{ path: string; sha256: string; kind: string }>;
      gates: Array<{ name: string; ok: boolean }>;
      unverified: string[];
    };
    expect(packet.commitSha).toBe(headSha);
    expect(packet.spec).toMatchObject({ path: SPEC_PATH, sha256: specSha });
    expect(packet.acs.map((ac) => ac.id).sort()).toEqual(['AC-1', 'AC-2', 'AC-3', 'AC-4']);
    expect(packet.acs.every((ac) => ac.status === 'verified' && ac.mode === 'ui')).toBe(true);
    expect(packet.gates).toHaveLength(5);
    expect(packet.gates.every((gate) => gate.ok)).toBe(true);
    expect(packet.unverified).toEqual([]);
    expect(packetText).not.toContain(sha256(packetText));

    const screenshots = packet.attachments.filter((item) => item.kind === 'screenshot');
    const axes = packet.attachments.filter((item) => item.kind === 'axe');
    expect(screenshots).toHaveLength(8);
    expect(axes).toHaveLength(8);
    const desktopShots = screenshots.filter((item) => item.path.includes('-desktop'));
    const mobileShots = screenshots.filter((item) => item.path.includes('-mobile'));
    expect(desktopShots).toHaveLength(4);
    expect(mobileShots).toHaveLength(4);
    for (const shot of desktopShots) {
      const bytes = await readFile(path.join(roundDir, shot.path));
      expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(bytes.readUInt32BE(16)).toBe(1440);
      expect(bytes.readUInt32BE(20)).toBe(900);
    }
    for (const shot of mobileShots) {
      const bytes = await readFile(path.join(roundDir, shot.path));
      expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(bytes.readUInt32BE(16)).toBe(390);
      expect(bytes.readUInt32BE(20)).toBe(844);
    }
    const desktopHashes = new Set(desktopShots.map((item) => item.sha256));
    const mobileHashes = new Set(mobileShots.map((item) => item.sha256));
    expect(desktopHashes.size).toBe(4);
    expect(mobileHashes.size).toBe(4);
    expect([...desktopHashes].some((hash) => mobileHashes.has(hash))).toBe(false);
    for (const axe of axes) {
      const bytes = await readFile(path.join(roundDir, axe.path), 'utf8');
      const parsed = JSON.parse(bytes) as { violations?: unknown[] };
      expect(Array.isArray(parsed.violations)).toBe(true);
      expect(parsed.violations).toEqual([]);
      expect(sha256(bytes)).toBe(axe.sha256);
    }
    for (const attachment of packet.attachments) {
      expect(sha256(await readFile(path.join(roundDir, attachment.path)))).toBe(attachment.sha256);
    }
    const reportText = await readFileAt(
      dir,
      path.relative(dir, path.join(roundDir, 'report.md')).split(path.sep).join('/'),
    );
    const packetSha = sha256(packetText);
    expect(reportText).toContain(packetSha);
    expect(reportText).toContain(headSha);
  });
});
