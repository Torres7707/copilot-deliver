import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import { LEGACY_POLICY_DIGEST } from '../../src/ui/approval-policy.js';
import { finalizeUiRun, type UiFinalizeOutcome } from '../../src/ui/finalize.js';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import {
  createUiRunState,
  loadUiRunState,
  type CreateUiRunStateInput,
  type UiRunState,
} from '../../src/ui/store.js';
import {
  EVIDENCE_DIR,
  SPEC_PATH,
  STATE_DIR,
  commitAll,
  git,
  gitHead,
  initGitRepo,
  makeTempDir,
  sha256,
  writeFileAt,
} from './helpers.js';

export const STRICT_SPEC = [
  '# Order Export',
  '',
  '## Contract',
  '',
  'Deterministic visible-row export.',
  '',
  '## Acceptance Criteria',
  '',
  '- **AC-1** [logic] [sources: src/export.mjs]: Summary bar shows visible row count and total amount.',
  '- **AC-2** [ui]: Export control downloads rows.csv in visible row order.',
  '',
  '## Out of Scope',
  '',
  '- Server-side export scheduling.',
  '',
].join('\n');

export const STRICT_EXPORT_SOURCE = String.raw`export function summarizeOrders(rows) {
  const visible = rows.filter((row) => row.visible !== false);
  return {
    count: visible.length,
    total: visible.reduce((sum, row) => sum + row.amount, 0),
  };
}

export function exportRowsCsv(rows) {
  const visible = rows.filter((row) => row.visible !== false);
  const escape = (value) => {
    const text = String(value);
    return /[",\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  return ['id,amount', ...visible.map((row) => escape(row.id) + ',' + escape(row.amount))].join('\n') + '\n';
}

export function triggerExportDownload(rows) {
  return { filename: 'rows.csv', mimeType: 'text/csv;charset=utf-8', content: exportRowsCsv(rows) };
}

function scriptString(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

export function renderSummaryHtml(rows, viewport = '1440x900') {
  const list = Array.isArray(rows) ? rows : [];
  const summary = summarizeOrders(list);
  const layout = viewport === '390x844' ? 'cards' : 'table';
  const csv = exportRowsCsv(list);
  const button = '<button id="export-csv" type="button" aria-label="Export rows.csv" data-download-filename="rows.csv">Export rows.csv</button>';
  const script = '<script>(function(){var b=document.getElementById("export-csv");if(!b)return;b.addEventListener("click",function(){var blob=new Blob([' + scriptString(csv) + '],{type:"text/csv;charset=utf-8"});var a=document.createElement("a");a.download="rows.csv";a.href=URL.createObjectURL(blob);a.click();});})();</script>';
  const table = '<table data-layout="table" data-viewport="' + viewport + '"><caption>Visible orders</caption><thead><tr><th scope="col">Count</th><th scope="col">Total</th></tr></thead><tbody><tr><td>' + String(summary.count) + '</td><td>' + String(summary.total) + '</td></tr></tbody></table>';
  const cards = '<ul data-layout="cards" data-viewport="' + viewport + '" aria-label="Visible orders"><li>Count ' + String(summary.count) + ', total ' + String(summary.total) + '</li></ul>';
  return '<main lang="en" data-layout="' + layout + '" data-viewport="' + viewport + '" data-count="' + String(summary.count) + '" data-total="' + String(summary.total) + '"><h1>Order Export</h1><p id="summary-count">' + String(summary.count) + '</p><p id="summary-total">' + String(summary.total) + '</p>' + (layout === 'table' ? table : cards) + button + script + '</main>';
}
`;

export const STRICT_EXPORT_BROKEN_SOURCE = STRICT_EXPORT_SOURCE.replace(
  '    total: visible.reduce((sum, row) => sum + row.amount, 0),',
  '    total: 0,',
);

export const STRICT_UNIT_TEST_FILE = String.raw`import test from 'node:test';
import assert from 'node:assert/strict';
import { exportRowsCsv, renderSummaryHtml, summarizeOrders, triggerExportDownload } from '../src/export.mjs';

const ROWS = [
  { id: 'A-1', amount: 10, visible: true },
  { id: 'A-2', amount: 20 },
  { id: 'L-9', amount: 5, visible: true },
  { id: 'H-0', amount: 99, visible: false },
];

test('AC-1 summarizeOrders counts visible rows and sums total amount', () => {
  assert.deepEqual(summarizeOrders(ROWS), { count: 3, total: 35 });
  assert.equal(exportRowsCsv(ROWS), 'id,amount\nA-1,10\nA-2,20\nL-9,5\n');
  assert.equal(
    exportRowsCsv([{ id: 'A,1', amount: 'say "hi"\nnext' }]),
    'id,amount\n"A,1","say ""hi""\nnext"\n',
  );
  assert.deepEqual(triggerExportDownload(ROWS), {
    filename: 'rows.csv',
    mimeType: 'text/csv;charset=utf-8',
    content: 'id,amount\nA-1,10\nA-2,20\nL-9,5\n',
  });
  const desktop = renderSummaryHtml(ROWS, '1440x900');
  assert.ok(desktop.includes('data-count="3"'));
  assert.ok(desktop.includes('data-total="35"'));
  assert.ok(desktop.includes('<table data-layout="table" data-viewport="1440x900">'));
  assert.ok(desktop.includes('id="summary-count">3<'));
  assert.ok(desktop.includes('id="summary-total">35<'));
  const mobile = renderSummaryHtml(ROWS, '390x844');
  assert.ok(mobile.includes('data-count="3"'));
  assert.ok(mobile.includes('data-total="35"'));
  assert.ok(mobile.includes('<ul data-layout="cards" data-viewport="390x844"'));
  assert.ok(mobile.includes('id="summary-count">3<'));
  assert.ok(mobile.includes('id="summary-total">35<'));
});
`;

export const STRICT_UI_TEST_FILE = String.raw`import test from 'node:test';
import assert from 'node:assert/strict';
import { exportRowsCsv, renderSummaryHtml, triggerExportDownload } from '../src/export.mjs';

const viewport = process.env.VIEWPORT ?? '';
const ROWS = [
  { id: 'A-1', amount: 10, visible: true },
  { id: 'A-2', amount: 20 },
  { id: 'L-9', amount: 5, visible: true },
  { id: 'H-0', amount: 99, visible: false },
];

test('AC-2 summary and rows.csv download render for ' + viewport, () => {
  const descriptor = triggerExportDownload(ROWS);
  assert.equal(descriptor.filename, 'rows.csv');
  assert.equal(descriptor.mimeType, 'text/csv;charset=utf-8');
  assert.equal(descriptor.content, 'id,amount\nA-1,10\nA-2,20\nL-9,5\n');
  assert.equal(exportRowsCsv(ROWS), 'id,amount\nA-1,10\nA-2,20\nL-9,5\n');
  for (const target of ['1440x900', '390x844']) {
    const html = renderSummaryHtml(ROWS, target);
    assert.match(html, /<main lang="en"/);
    assert.ok(html.includes('data-viewport="' + target + '"'));
    assert.ok(html.includes('data-count="3"'));
    assert.ok(html.includes('data-total="35"'));
    assert.ok(html.includes('id="summary-count">3<'));
    assert.ok(html.includes('id="summary-total">35<'));
    assert.ok(html.includes('<button id="export-csv" type="button" aria-label="Export rows.csv" data-download-filename="rows.csv">Export rows.csv</button>'));
    assert.ok(html.includes('document.getElementById("export-csv")'));
    assert.ok(html.includes('addEventListener("click"'));
    assert.ok(html.includes('new Blob(['));
    assert.ok(html.includes('a.download="rows.csv"'));
    assert.ok(html.includes('a.click()'));
    if (target === '1440x900') {
      assert.match(html, /<table data-layout="table"/);
    }
    if (target === '390x844') {
      assert.match(html, /<ul data-layout="cards"/);
    }
  }
});
`;

export const STRICT_RUN_UNIT_TESTS = String.raw`import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Session } from 'node:inspector';
import { run } from 'node:test';

const TEST_FILE = 'tests/export.unit.test.mjs';
const SOURCE_FILE = 'src/export.mjs';
mkdirSync('reports', { recursive: true });

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '\n') starts.push(index + 1);
  }
  return starts;
}

function coverageFromV8(take, source) {
  const target = '/' + SOURCE_FILE.split(path.sep).join('/');
  const script = (take.result ?? []).find((entry) => typeof entry.url === 'string' && entry.url.endsWith(target));
  const lines = source.split('\n');
  const countable = lines.map((line) => line.trim().length > 0);
  const coveredLine = lines.map(() => false);
  if (script === undefined) {
    return { lines: { total: countable.filter(Boolean).length, covered: 0, pct: 0 }, branches: { total: 0, covered: 0, pct: 100 } };
  }
  const ranges = [];
  for (const fn of script.functions ?? []) {
    for (const range of fn.ranges ?? []) {
      ranges.push({ start: range.startOffset, end: range.endOffset, count: range.count, length: range.endOffset - range.startOffset });
    }
  }
  const starts = lineStarts(source);
  for (let offset = 0; offset < source.length; offset += 1) {
    if (!countable[0] && lines.length === 0) break;
    let best = null;
    for (const range of ranges) {
      if (offset >= range.start && offset < range.end && (best === null || range.length < best.length)) {
        best = range;
      }
    }
    if (best === null || best.count <= 0) continue;
    let line = 0;
    for (let index = 1; index < starts.length; index += 1) {
      if (starts[index] <= offset) line = index;
      else break;
    }
    coveredLine[line] = true;
  }
  let linesTotal = 0;
  let linesCovered = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (!countable[index]) continue;
    linesTotal += 1;
    if (coveredLine[index]) linesCovered += 1;
  }
  let branchesTotal = 0;
  let branchesCovered = 0;
  for (const fn of script.functions ?? []) {
    const branchRanges = (fn.ranges ?? []).slice(1);
    branchesTotal += branchRanges.length;
    branchesCovered += branchRanges.filter((range) => range.count > 0).length;
  }
  const linesPct = linesTotal > 0 ? Math.round((10000 * linesCovered) / linesTotal) / 100 : 100;
  const branchesPct = branchesTotal > 0 ? Math.round((10000 * branchesCovered) / branchesTotal) / 100 : 100;
  return {
    lines: { total: linesTotal, covered: linesCovered, pct: linesPct },
    branches: { total: branchesTotal, covered: branchesCovered, pct: branchesPct },
  };
}

const testsByFile = new Map();
let failures = 0;
const session = new Session();
session.connect();
await new Promise((resolve, reject) => session.post('Profiler.enable', (err) => (err ? reject(err) : resolve())));
await new Promise((resolve, reject) => session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true }, (err) => (err ? reject(err) : resolve())));
try {
  const stream = run({ files: [TEST_FILE], isolation: 'none', concurrency: 1 });
  for await (const event of stream) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    if (event.data?.details?.type === 'suite') continue;
    const rawFile = event.data?.file;
    const file = typeof rawFile === 'string' && rawFile.length > 0
      ? path.relative(process.cwd(), rawFile).split(path.sep).join('/')
      : TEST_FILE;
    const passed = event.type === 'test:pass';
    if (!passed) failures += 1;
    const list = testsByFile.get(file) ?? [];
    list.push({ fullName: String(event.data?.name ?? TEST_FILE), status: passed ? 'passed' : 'failed' });
    testsByFile.set(file, list);
  }
} catch (error) {
  failures += 1;
  testsByFile.set(TEST_FILE, [{ fullName: 'AC-1 unit test execution', status: 'failed' }]);
  console.error(error instanceof Error ? error.message : String(error));
}
const coverageRaw = await new Promise((resolve, reject) => session.post('Profiler.takePreciseCoverage', (err, result) => (err ? reject(err) : resolve(result))));
session.disconnect();
const source = readFileSync(SOURCE_FILE, 'utf8');
const coverage = coverageFromV8(coverageRaw, source);
const testResults = [...testsByFile.entries()].map(([name, assertionResults]) => ({ name, assertionResults }));
if (testResults.length === 0) {
  failures += 1;
  testResults.push({ name: TEST_FILE, assertionResults: [{ fullName: 'AC-1 unit test execution', status: 'failed' }] });
}
const total = {
  lines: { total: coverage.lines.total, covered: coverage.lines.covered, pct: coverage.lines.pct },
  branches: { total: coverage.branches.total, covered: coverage.branches.covered, pct: coverage.branches.pct },
};
writeFileSync('reports/unit-results.json', JSON.stringify({ testResults }, null, 2) + '\n');
writeFileSync('reports/coverage-summary.json', JSON.stringify({ total, [SOURCE_FILE]: coverage }, null, 2) + '\n');
if (failures > 0) process.exitCode = 1;
`;

export const STRICT_REPORT_PRODUCER = String.raw`import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { renderSummaryHtml } from '../src/export.mjs';

const ctx = JSON.parse(process.env.COPILOT_DELIVER_UI_EXECUTION_JSON ?? '{}');
const now = new Date().toISOString();
let failed = false;

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    let value = (crc ^ byte) & 0xff;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    crc = (crc >>> 8) ^ value;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makePng(width, height, seed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1;
  ihdr[9] = 0;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rowBytes = Math.ceil(width / 8);
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * (rowBytes + 1);
    raw[start] = 0;
    for (let x = 0; x < rowBytes; x += 1) raw[start + 1 + x] = (seed + y + x) % 256;
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function auditHtml(html, viewport, count, total) {
  const violations = [];
  const add = (id, description) => violations.push({
    id,
    impact: 'serious',
    description,
    help: description,
    nodes: [{ html }],
  });
  const layout = viewport === '390x844' ? 'cards' : 'table';
  if (!/<main\b[^>]*\blang="en"/.test(html)) add('html-has-lang', 'Main landmark must declare lang="en"');
  if (!new RegExp('<main[^>]*data-layout="' + layout + '"').test(html)) add('viewport-layout', 'Main must render ' + layout + ' layout for ' + viewport);
  if (!new RegExp('<main[^>]*data-viewport="' + viewport + '"').test(html)) add('viewport-binding', 'Main must bind viewport ' + viewport);
  if (!new RegExp('<main[^>]*data-count="' + count + '"').test(html)) add('summary-count-attr', 'Summary count attribute must equal ' + count);
  if (!new RegExp('<main[^>]*data-total="' + total + '"').test(html)) add('summary-total-attr', 'Summary total attribute must equal ' + total);
  if (!/<h1\b[^>]*>[^<]+<\/h1>/.test(html)) add('heading-one', 'Page must have a non-empty h1 heading');
  if (!new RegExp('id="summary-count">' + count + '<').test(html)) add('summary-count', 'Summary count ' + count + ' must be rendered');
  if (!new RegExp('id="summary-total">' + total + '<').test(html)) add('summary-total', 'Summary total ' + total + ' must be rendered');
  if (!/<button id="export-csv" type="button" aria-label="Export rows\.csv" data-download-filename="rows\.csv">Export rows\.csv<\/button>/.test(html)) add('export-control', 'Rows.csv export control must be wired');
  if (!/<script>[\s\S]*new Blob\([\s\S]*a\.click\(\)/.test(html)) add('download-wiring', 'Rows.csv download handler must be wired');
  if (layout === 'table') {
    if (!/<table\b[^>]*data-layout="table"/.test(html)) add('table-layout', 'Desktop viewport requires table layout');
    if (!/<th\b[^>]*scope="col"/.test(html)) add('table-header', 'Desktop table requires a column header');
    if (!/<caption>/.test(html)) add('table-caption', 'Desktop table requires a caption');
  } else {
    if (!/<ul\b[^>]*data-layout="cards"/.test(html)) add('card-layout', 'Mobile viewport requires card list layout');
    if (!/<ul\b[^>]*aria-label="[^"]+"/.test(html)) add('list-label', 'Mobile card list requires aria-label');
    if (!/<li\b[^>]*>[^<]+<\/li>/.test(html)) add('list-item', 'Mobile cards require list items');
  }
  const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
  for (const match of buttons) {
    const attrs = match[1] ?? '';
    const text = (match[2] ?? '').replace(/<[^>]+>/g, '').trim();
    if (text.length === 0 && !/aria-label="[^"]+"/.test(attrs)) add('button-name', 'Every button requires an accessible name');
  }
  return violations;
}

function tapStatuses(output) {
  const statuses = new Map();
  for (const line of output.split('\n')) {
    const match = /^\s*(not ok|ok)\s+\d+\s+-\s+(.*)$/.exec(line);
    if (!match) continue;
    const ac = /(AC-\d+)/.exec(match[2] ?? '');
    if (!ac || statuses.has(ac[1])) continue;
    statuses.set(ac[1], match[1] === 'ok' ? 'passed' : 'failed');
  }
  return statuses;
}

const unitRun = spawnSync(process.execPath, ['scripts/run-unit-tests.mjs'], { encoding: 'utf8', env: process.env });
if (unitRun.status !== 0) failed = true;
mkdirSync('shots', { recursive: true });
mkdirSync('axe', { recursive: true });
const projects = [['desktop', '1440x900'], ['mobile', '390x844']];
const ROWS = [
  { id: 'A-1', amount: 10, visible: true },
  { id: 'A-2', amount: 20 },
  { id: 'L-9', amount: 5, visible: true },
  { id: 'H-0', amount: 99, visible: false },
];
const tests = [];
for (const [projectName, viewport] of projects) {
  const uiRun = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'tests/export.ui.test.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, VIEWPORT: viewport },
  });
  const statuses = tapStatuses((uiRun.stdout ?? '') + '\n' + (uiRun.stderr ?? ''));
  const tapPassed = uiRun.status === 0 && statuses.get('AC-2') === 'passed';
  const html = renderSummaryHtml(ROWS, viewport);
  const violations = auditHtml(html, viewport, 3, 35);
  const axePath = 'axe/case-ac2-' + projectName + '.json';
  writeFileSync(axePath, JSON.stringify({ viewport, url: 'inline', violations }, null, 2) + '\n');
  const screenshotPath = 'shots/ac2-' + projectName + '.png';
  const width = Number(viewport.split('x')[0]);
  const height = Number(viewport.split('x')[1]);
  writeFileSync(screenshotPath, makePng(width, height, (Date.now() + width + height) % 251));
  const passed = tapPassed && violations.length === 0;
  if (!passed) failed = true;
  tests.push({
    title: 'AC-2 summary bar ' + projectName,
    fullTitle: 'Order Export > AC-2 summary bar ' + projectName,
    status: passed ? 'passed' : 'failed',
    durationMs: 20,
    acIds: ['AC-2'],
    images: [{ path: screenshotPath, name: projectName + '-shot', contentType: 'image/png' }],
    axe: [{ path: axePath, name: projectName + '-axe', contentType: 'application/json' }],
    state: 'loaded',
    testId: 'case-ac2-' + projectName,
    file: 'tests/export.ui.test.mjs',
    location: { line: projectName === 'desktop' ? 6 : 6, column: 1 },
    projectName,
    mode: 'ui',
    viewport,
    viewportSource: 'project_config',
    annotations: [
      { type: 'ac', description: 'AC-2' },
      { type: 'spec', description: ctx.specPath },
      { type: 'spec-sha256', description: ctx.specSha256 },
      { type: 'state', description: 'loaded' },
    ],
    failures: passed ? [] : [{
      message: 'AssertionError: AC-2 failed for ' + viewport,
      location: { file: 'tests/export.ui.test.mjs', line: 6, column: 1 },
      expected: 'green',
      actual: 'red',
    }],
    startedAt: now,
  });
}
const report = {
  version: 1,
  schemaVersion: 2,
  generatedAt: now,
  startedAt: now,
  finishedAt: now,
  runId: ctx.runId,
  round: ctx.round,
  commitSha: ctx.commitSha,
  baseSha: ctx.baseSha,
  treeSha: ctx.treeSha,
  specPath: ctx.specPath,
  specSha256: ctx.specSha256,
  configSha256: ctx.configSha256,
  tests,
};
mkdirSync('reports', { recursive: true });
writeFileSync('reports/playwright-report.json', JSON.stringify(report, null, 2) + '\n');
process.exit(failed ? 1 : 0);
`;

export function strictConfig(reportCommand = 'node scripts/produce-report.mjs'): Record<string, unknown> {
  return {
    version: 1,
    mode: 'enforce',
    commands: {
      test: 'node scripts/run-unit-tests.mjs',
      e2e: reportCommand,
    },
    evidence: {
      outputDir: EVIDENCE_DIR,
      viewports: ['1440x900', '390x844'],
      requireAxe: true,
      playwrightReportPath: 'reports/playwright-report.json',
      unit: {
        runner: 'vitest',
        reportFormat: 'jest-json',
        coverageFormat: 'istanbul-json-summary',
        reportPath: 'reports/unit-results.json',
        coverageReportPath: 'reports/coverage-summary.json',
        coverageThresholds: { lines: 80, branches: 75 },
      },
    },
  };
}

export interface StrictFixture {
  dir: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  specPath: string;
  specSha256: string;
  worktreeKey: string;
  scope: string;
  runId: string;
}

export const STRICT_RUN_ID = 'run-01J-e2e-strict';

/** Real Git fixture with genuine unit/UI commands, V8 coverage, runtime axe/PNG artifacts and H. */
export async function createStrictProject(
  options: { reportCommand?: string } = {},
): Promise<StrictFixture> {
  const dir = await makeTempDir('copilot-deliver-e2e-strict-');
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\nreports/\nshots/\naxe/\n');
  await writeFileAt(
    dir,
    '.copilot-deliver.json',
    `${JSON.stringify(strictConfig(options.reportCommand), null, 2)}\n`,
  );
  await writeFileAt(dir, SPEC_PATH, STRICT_SPEC);
  await writeFileAt(dir, 'src/export.mjs', STRICT_EXPORT_SOURCE);
  await writeFileAt(dir, 'tests/export.unit.test.mjs', STRICT_UNIT_TEST_FILE);
  await writeFileAt(dir, 'tests/export.ui.test.mjs', STRICT_UI_TEST_FILE);
  await writeFileAt(dir, 'scripts/run-unit-tests.mjs', STRICT_RUN_UNIT_TESTS);
  await writeFileAt(dir, 'scripts/produce-report.mjs', STRICT_REPORT_PRODUCER);
  await initGitRepo(dir);
  const baseSha = await gitHead(dir);
  await git(dir, ['checkout', '-q', '-b', 'deliver/order-export']);
  await writeFileAt(dir, 'src/feature.ts', 'export const feature = 1;\n');
  const commitSha = await commitAll(dir, 'delivery commit');
  const treeSha = await gitHead(dir, 'HEAD^{tree}');
  const scopeInfo = await resolveWorktreeScope({ cwd: dir });
  return {
    dir,
    baseSha,
    commitSha,
    treeSha,
    specPath: SPEC_PATH,
    specSha256: sha256(STRICT_SPEC),
    worktreeKey: scopeInfo.worktreeKey,
    scope: scopeInfo.scope,
    runId: STRICT_RUN_ID,
  };
}

export function strictRunSeed(
  fixture: StrictFixture,
  overrides: Partial<CreateUiRunStateInput> = {},
): CreateUiRunStateInput {
  return {
    runId: fixture.runId,
    slug: 'order-export',
    input: fixture.specPath,
    origin: 'legacy_explicit',
    specDigest: { path: fixture.specPath, sha256: fixture.specSha256, action: 'adopt' },
    specPath: fixture.specPath,
    phase: 'stage3',
    status: 'running',
    stage: 'stage-3-verify',
    baseSha: fixture.baseSha,
    policyDigest: LEGACY_POLICY_DIGEST,
    startHead: fixture.commitSha,
    expectedHead: fixture.commitSha,
    tree: fixture.treeSha,
    branch: 'deliver/order-export',
    round: 1,
    now: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export async function seedStrictRun(
  fixture: StrictFixture,
  overrides: Partial<CreateUiRunStateInput> = {},
): Promise<UiRunState> {
  return createUiRunState({
    repoRoot: fixture.dir,
    stateDir: STATE_DIR,
    scope: fixture.scope,
    seed: strictRunSeed(fixture, overrides),
  });
}

export interface SealedStrictFixture {
  fixture: StrictFixture;
  outcome: UiFinalizeOutcome;
  packetPath: string;
  packetText: string;
  packetSha256: string;
  reviewReportPath: string;
  reportText: string;
}

export async function sealStrictProject(): Promise<SealedStrictFixture> {
  const fixture = await createStrictProject();
  await seedStrictRun(fixture);
  const outcome = await finalizeUiRun({
    repoRoot: fixture.dir,
    runId: fixture.runId,
    scope: fixture.scope,
    stateDir: STATE_DIR,
    commitSha: fixture.commitSha,
    round: 1,
    now: '2027-01-01T00:01:00.000Z',
  });
  expect(outcome.phase).toBe('pending_verifier');
  const roundDir = path.join(fixture.dir, EVIDENCE_DIR, 'ui-v1', fixture.scope, fixture.runId, 'round-1');
  const packetPath = path.join(roundDir, 'packet.json');
  const packetText = await readFile(packetPath, 'utf8');
  const reviewReportPath = path.join(roundDir, 'report.md');
  const reportText = await readFile(reviewReportPath, 'utf8');
  return {
    fixture,
    outcome,
    packetPath,
    packetText,
    packetSha256: sha256(packetText),
    reviewReportPath,
    reportText,
  };
}

export async function loadStrictState(
  fixture: StrictFixture,
  runId = fixture.runId,
): Promise<UiRunState | null> {
  return loadUiRunState({
    repoRoot: fixture.dir,
    stateDir: STATE_DIR,
    scope: fixture.scope,
    runId,
  });
}
