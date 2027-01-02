import { resolveWorktreeScope } from '../../src/ui/scope.js';
import {
  EVIDENCE_DIR,
  git,
  gitHead,
  initGitRepo,
  makeTempDir,
  sha256,
  writeFileAt,
} from './helpers.js';

export const ORDER_SPEC = String.raw`# Order Export

## Summary

Export the currently filtered order list as CSV.

## Acceptance Criteria

- **AC-1** [ui]: Summary bar shows visible row count and total including local additions and the active filter.
- **AC-2** [ui]: Export downloads rows.csv with a header in visible row order.
- **AC-3** [ui]: CSV fields with commas, quotes, and newlines are escaped and parsed round-trip.
- **AC-4** [ui]: Empty, loading, 403 and 500 states render deterministically without export.

## Frozen Contract

- ` + '`GET /api/orders`' + String.raw` returns { items: Order[] }.

## Out of Scope

- Server-side export scheduling.
`;

export const ORDER_TEST_FILE = String.raw`import test from 'node:test';
import assert from 'node:assert/strict';
import { exportCsv, renderOrderPage, renderPanel, summarizeOrders, triggerOrderExportDownload } from '../src/order-export.mjs';

const VIEWPORT = process.env.VIEWPORT ?? '';
const ORDERS = [
  { id: 'A-1', status: 'open', amount: 10, local: false },
  { id: 'A-2', status: 'paid', amount: 20, local: false },
  { id: 'L-9', status: 'open', amount: 5, local: true },
];

function assertViewportLayout(html, expectExport = true) {
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<main\b[^>]*lang="en"/);
  const layout = VIEWPORT === '390x844' ? 'cards' : 'table';
  assert.ok(html.includes('data-layout="' + layout + '"'));
  assert.ok(html.includes('data-viewport="' + VIEWPORT + '"'));
  assert.match(html, /<h1>\s*Order Export\s*<\/h1>/);
  assert.match(html, /<h2[^>]*>\s*Summary\s*<\/h2>/);
  if (layout === 'table') {
    assert.ok(html.includes('<table data-layout="table" data-viewport="' + VIEWPORT + '">'));
    assert.match(html, /<th\b[^>]*scope="col"/);
  } else {
    assert.ok(html.includes('<ul data-layout="cards" data-viewport="' + VIEWPORT + '"'));
    assert.match(html, /<li\b[^>]*>[^<]+<\/li>/);
  }
  if (expectExport) {
    assert.match(html, /<button id="export-csv" type="button" aria-label="Export rows\.csv" data-download-filename="rows\.csv">Export rows\.csv<\/button>/);
  } else {
    assert.doesNotMatch(html, /<button\b/);
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inQuotes) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

test('AC-1 summary counts visible orders including local additions and total', () => {
  assert.deepEqual(summarizeOrders(ORDERS, 'open'), { count: 2, total: 15 });
  const html = renderOrderPage(ORDERS, { filter: 'open', state: 'loaded', viewport: VIEWPORT });
  assert.match(html, /id="summary-count">2</);
  assert.match(html, /id="summary-total">Total 15</);
  assertViewportLayout(html);
});

test('AC-2 export downloads rows.csv with header and visible row order', () => {
  assert.equal(exportCsv(ORDERS, 'paid'), 'id,amount\nA-2,20\nL-9,5\n');
  const descriptor = triggerOrderExportDownload(ORDERS, 'paid');
  assert.equal(descriptor.filename, 'rows.csv');
  assert.equal(descriptor.mimeType, 'text/csv;charset=utf-8');
  assert.equal(descriptor.content, 'id,amount\nA-2,20\nL-9,5\n');
  const html = renderOrderPage(ORDERS, { filter: 'paid', state: 'loaded', viewport: VIEWPORT });
  assert.ok(html.includes('id="export-csv"'));
  assert.ok(html.includes('data-download-filename="rows.csv"'));
  assert.ok(html.includes('new Blob(["id,amount\\nA-2,20\\nL-9,5\\n"],{type:"text/csv;charset=utf-8"})'));
  assert.ok(html.includes('a.download="rows.csv"'));
  assert.ok(html.includes('a.click()'));
  assertViewportLayout(html);
});

test('AC-3 CSV escapes commas, quotes and embedded newlines', () => {
  const csv = exportCsv([{ id: 'A,1', status: 'open', amount: 'say "hi"\nnext', local: false }], 'open');
  assert.equal(csv, 'id,amount\n"A,1","say ""hi""\nnext"\n');
  assert.deepEqual(parseCsv(csv), [['id', 'amount'], ['A,1', 'say "hi"\nnext']]);
  const html = renderOrderPage(ORDERS, { filter: 'all', state: 'loaded', viewport: VIEWPORT });
  assertViewportLayout(html);
});

test('AC-4 empty loading 403 and 500 states render without export', () => {
  for (const [state, text] of [['empty', 'No orders'], ['loading', 'Loading orders…'], ['403', 'Access denied (403)'], ['500', 'Server error (500)']]) {
    const panel = renderPanel(state);
    assert.equal(panel.text, text);
    assert.equal(panel.canExport, false);
    const html = renderOrderPage(ORDERS, { filter: 'all', state, viewport: VIEWPORT });
    assert.ok(html.includes(text));
    assertViewportLayout(html, false);
  }
});
`;

export const ORDER_UNIT_TEST_FILE = String.raw`import test from 'node:test';
import assert from 'node:assert/strict';
import { exportCsv, renderOrderPage, renderPanel, summarizeOrders, triggerOrderExportDownload } from '../src/order-export.mjs';

const ORDERS = [
  { id: 'A-1', status: 'open', amount: 10, local: false },
  { id: 'A-2', status: 'paid', amount: 20, local: false },
  { id: 'L-9', status: 'open', amount: 5, local: true },
];

test('order export implements visible rows, CSV, panels and viewport markup', () => {
  assert.deepEqual(summarizeOrders(ORDERS, 'open'), { count: 2, total: 15 });
  assert.equal(exportCsv(ORDERS, 'paid'), 'id,amount\nA-2,20\nL-9,5\n');
  assert.deepEqual(triggerOrderExportDownload(ORDERS, 'paid'), {
    filename: 'rows.csv',
    mimeType: 'text/csv;charset=utf-8',
    content: 'id,amount\nA-2,20\nL-9,5\n',
  });
  assert.equal(
    exportCsv([{ id: 'A,1', status: 'open', amount: 'say "hi"\nnext', local: false }], 'open'),
    'id,amount\n"A,1","say ""hi""\nnext"\n',
  );
  assert.deepEqual(renderPanel('empty'), { text: 'No orders', canExport: false });
  const desktop = renderOrderPage(ORDERS, { filter: 'open', state: 'loaded', viewport: '1440x900' });
  assert.ok(desktop.includes('<table data-layout="table" data-viewport="1440x900">'));
  const mobile = renderOrderPage(ORDERS, { filter: 'open', state: 'loaded', viewport: '390x844' });
  assert.ok(mobile.includes('<ul data-layout="cards" data-viewport="390x844"'));
});
`;

export const ORDER_BASELINE_SRC = String.raw`export function visibleOrders(orders) {
  return orders;
}

export function summarizeOrders(orders, filter = 'all') {
  return { count: 0, total: 0 };
}

export function exportCsv(orders, filter = 'all') {
  return 'id\n' + visibleOrders(orders, filter).map((order) => String(order.id)).join('\n');
}

export function renderPanel() {
  return { text: '', canExport: true };
}

export function triggerOrderExportDownload(orders, filter = 'all') {
  return { filename: 'export.csv', mimeType: 'text/plain', content: exportCsv(orders, filter) };
}

export function renderOrderPage(orders, options = {}) {
  return '<main><h1>Order Export</h1><p id="summary-count">0</p></main>';
}
`;

export const ORDER_GREEN_SRC = String.raw`export function visibleOrders(orders, filter = 'all') {
  return orders.filter((order) => order.local === true || filter === 'all' || order.status === filter);
}

export function summarizeOrders(orders, filter = 'all') {
  const visible = visibleOrders(orders, filter);
  return {
    count: visible.length,
    total: visible.reduce((sum, order) => sum + order.amount, 0),
  };
}

function escapeCsv(value) {
  const text = String(value);
  return /[",\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function exportCsv(orders, filter = 'all') {
  const lines = ['id,amount'];
  for (const order of visibleOrders(orders, filter)) {
    lines.push(escapeCsv(order.id) + ',' + escapeCsv(order.amount));
  }
  return lines.join('\n') + '\n';
}

export function triggerOrderExportDownload(orders, filter = 'all') {
  return { filename: 'rows.csv', mimeType: 'text/csv;charset=utf-8', content: exportCsv(orders, filter) };
}

function scriptString(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

const PANEL_STATES = {
  empty: { text: 'No orders', canExport: false },
  loading: { text: 'Loading orders…', canExport: false },
  '403': { text: 'Access denied (403)', canExport: false },
  '500': { text: 'Server error (500)', canExport: false },
};

export function renderPanel(state) {
  return PANEL_STATES[state] ?? { text: 'Unknown state', canExport: false };
}

export function renderOrderPage(orders, options = {}) {
  const list = Array.isArray(orders) ? orders : [];
  const filter = options.filter ?? 'all';
  const state = options.state ?? 'loaded';
  const viewport = options.viewport ?? '1440x900';
  const layout = viewport === '390x844' ? 'cards' : 'table';
  const summary = summarizeOrders(list, filter);
  const visible = visibleOrders(list, filter);
  const header = '<tr><th scope="col">Order</th><th scope="col">Amount</th></tr>';
  const rows = visible.map((order) => '<tr><td>' + escapeHtml(order.id) + '</td><td>' + escapeHtml(order.amount) + '</td></tr>').join('');
  const cards = visible.map((order) => '<li>' + escapeHtml(order.id) + ': ' + escapeHtml(order.amount) + '</li>').join('');
  const table = '<table data-layout="table" data-viewport="' + escapeHtml(viewport) + '"><caption>Visible orders</caption><thead>' + header + '</thead><tbody>' + rows + '</tbody></table>';
  const listMarkup = '<ul data-layout="cards" data-viewport="' + escapeHtml(viewport) + '" aria-label="Visible orders">' + cards + '</ul>';
  const panel = renderPanel(state);
  const stateText = state === 'loaded' ? 'Loaded' : escapeHtml(panel.text);
  const descriptor = triggerOrderExportDownload(list, filter);
  const exportButton = state === 'loaded'
    ? '<button id="export-csv" type="button" aria-label="Export rows.csv" data-download-filename="rows.csv">Export rows.csv</button>'
    : '';
  const downloadScript = state === 'loaded'
    ? '<script>(function(){var b=document.getElementById("export-csv");if(!b)return;b.addEventListener("click",function(){var blob=new Blob([' +
      scriptString(descriptor.content) + '],{type:"' + descriptor.mimeType + '"});var a=document.createElement("a");a.download="' +
      descriptor.filename + '";a.href=URL.createObjectURL(blob);a.click();});})();</script>'
    : '';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Order Export</title></head><body>' +
    '<main lang="en" data-layout="' + layout + '" data-viewport="' + escapeHtml(viewport) + '">' +
    '<h1>Order Export</h1>' +
    '<section aria-labelledby="summary-heading"><h2 id="summary-heading">Summary</h2>' +
    '<p id="summary-count">' + String(summary.count) + '</p><p id="summary-total">Total ' + String(summary.total) + '</p></section>' +
    '<p id="state-panel">' + stateText + '</p>' + (layout === 'table' ? table : listMarkup) + exportButton + downloadScript +
    '</main></body></html>';
}
`;

export const ORDER_MOBILE_BROKEN_SRC = ORDER_GREEN_SRC.replace(
  "  const layout = viewport === '390x844' ? 'cards' : 'table';",
  "  const layout = 'table';",
);

export const ORDER_REPORT_SCRIPT = String.raw`import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { renderOrderPage, summarizeOrders } from '../src/order-export.mjs';

const ctxRaw = process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
const ctx = ctxRaw ? JSON.parse(ctxRaw) : {};
const testFile = 'tests/order-export.acceptance.spec.mjs';
const ORDERS = [
  { id: 'A-1', status: 'open', amount: 10, local: false },
  { id: 'A-2', status: 'paid', amount: 20, local: false },
  { id: 'L-9', status: 'open', amount: 5, local: true },
];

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

function auditHtml(html, viewport, ac, expectedCount, expectExport, expectedText) {
  const violations = [];
  const add = (id, description) => violations.push({
    id,
    impact: 'serious',
    description,
    help: description,
    nodes: [{ html }],
  });
  const layout = viewport === '390x844' ? 'cards' : 'table';
  if (!/<html lang="en">/.test(html)) add('html-has-lang', 'Document must declare lang="en"');
  if (!/<main\b[^>]*\blang="en"/.test(html)) add('main-lang', 'Main landmark must declare lang="en"');
  if (!new RegExp('<main[^>]*data-layout="' + layout + '"').test(html)) add('viewport-layout', 'Main must render ' + layout + ' layout for ' + viewport);
  if (!new RegExp('<main[^>]*data-viewport="' + viewport + '"').test(html)) add('viewport-binding', 'Main must bind viewport ' + viewport);
  if (!/<h1\b[^>]*>\s*Order Export\s*<\/h1>/.test(html)) add('heading-one', 'Page must have an accessible h1 heading');
  if (!/<h2\b[^>]*>\s*Summary\s*<\/h2>/.test(html)) add('heading-two', 'Page must have an accessible Summary h2 heading');
  if (!new RegExp('id="summary-count">' + expectedCount + '<').test(html)) add('summary-count', 'Summary count ' + expectedCount + ' must be rendered');
  if (expectedText !== null && !html.includes(expectedText)) add('state-text', 'State text "' + expectedText + '" must be rendered');
  if (layout === 'table') {
    if (!/<table\b[^>]*data-layout="table"/.test(html)) add('table-layout', 'Desktop viewport requires table layout');
    if (!/<th\b[^>]*scope="col"/.test(html)) add('table-header', 'Desktop table requires column headers');
    if (!/<caption>/.test(html)) add('table-caption', 'Desktop table requires a caption');
  } else {
    if (!/<ul\b[^>]*data-layout="cards"/.test(html)) add('card-layout', 'Mobile viewport requires card list layout');
    if (!/<ul\b[^>]*aria-label="[^"]+"/.test(html)) add('list-label', 'Mobile card list requires aria-label');
    if (!/<li\b[^>]*>[^<]+<\/li>/.test(html)) add('list-item', 'Mobile cards require list items');
  }
  if (expectExport) {
    if (!/<button id="export-csv" type="button" aria-label="Export rows\.csv" data-download-filename="rows\.csv">Export rows\.csv<\/button>/.test(html)) add('button-name', 'Loaded page requires the wired export control');
    if (!/<script>[\s\S]*new Blob\([\s\S]*a\.click\(\)/.test(html)) add('download-wiring', 'Loaded page requires a wired rows.csv download handler');
  } else if (/<button\b/.test(html)) {
    add('export-state', 'Non-loaded state must not render an export control for ' + ac);
  }
  return violations;
}

const source = readFileSync(testFile, 'utf8').split('\n');
const lineOf = (ac) => {
  const index = source.findIndex((line) => line.includes("test('" + ac));
  return index >= 0 ? index + 1 : 1;
};
const projects = [['desktop', '1440x900'], ['mobile', '390x844']];
const AC_PAGES = {
  'AC-1': { filter: 'open', state: 'loaded', expectedText: null, expectExport: true },
  'AC-2': { filter: 'paid', state: 'loaded', expectedText: null, expectExport: true },
  'AC-3': { filter: 'all', state: 'loaded', expectedText: null, expectExport: true },
  'AC-4': { filter: 'all', state: 'empty', expectedText: 'No orders', expectExport: false },
};
let failed = false;
mkdirSync('reports', { recursive: true });
mkdirSync('shots', { recursive: true });
mkdirSync('axe', { recursive: true });
const tests = [];
for (const [projectName, viewport] of projects) {
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', testFile], {
    encoding: 'utf8',
    env: { ...process.env, VIEWPORT: viewport },
  });
  const output = (run.stdout ?? '') + '\n' + (run.stderr ?? '');
  const statuses = tapStatuses(output);
  const width = Number(viewport.split('x')[0]);
  const height = Number(viewport.split('x')[1]);
  for (const [index, ac] of ['AC-1', 'AC-2', 'AC-3', 'AC-4'].entries()) {
    const page = AC_PAGES[ac];
    const html = renderOrderPage(ORDERS, { filter: page.filter, state: page.state, viewport });
    const violations = auditHtml(html, viewport, ac, summarizeOrders(ORDERS, page.filter).count, page.expectExport, page.expectedText);
    const axePath = 'axe/' + ac + '-' + projectName + '.json';
    writeFileSync(axePath, JSON.stringify({ viewport, url: 'inline', violations }, null, 2) + '\n');
    const shotPath = 'shots/' + ac + '-' + projectName + '.png';
    const seed = (Date.now() + index * 31 + width) % 251;
    writeFileSync(shotPath, makePng(width, height, seed));
    const tapPassed = run.status === 0 && statuses.get(ac) === 'passed';
    const passed = tapPassed && violations.length === 0;
    if (!passed) failed = true;
    const line = lineOf(ac);
    tests.push({
      title: ac + ' ' + projectName,
      fullTitle: ac + ' ' + projectName,
      status: passed ? 'passed' : 'failed',
      durationMs: 10,
      acIds: [ac],
      images: [{ path: shotPath, name: ac + '-' + projectName, contentType: 'image/png' }],
      axe: [{ path: axePath, name: ac + '-' + projectName, contentType: 'application/json' }],
      state: ac === 'AC-4' ? 'states' : 'loaded',
      testId: 'case-' + ac + '-' + projectName,
      file: testFile,
      location: { line, column: 1 },
      projectName,
      mode: 'ui',
      viewport,
      viewportSource: 'project_config',
      annotations: [
        { type: 'ac', description: ac },
        { type: 'spec', description: ctx.specPath },
        { type: 'spec-sha256', description: ctx.specSha256 },
        { type: 'state', description: ac === 'AC-4' ? 'states' : 'loaded' },
      ],
      failures: passed ? [] : [{
        message: 'AssertionError: ' + ac + ' failed for ' + viewport + (violations.length > 0 ? ' (' + violations[0].id + ')' : ''),
        location: { file: testFile, line, column: 1 },
        expected: 'green',
        actual: 'red',
      }],
      startedAt: new Date().toISOString(),
    });
  }
}
const now = new Date().toISOString();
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
writeFileSync('reports/playwright-report.json', JSON.stringify(report, null, 2) + '\n');
process.exit(failed ? 1 : 0);
`;

export const ORDER_CONFIG = {
  version: 1,
  mode: 'enforce',
  commands: {
    test: 'node --test tests/order-export.unit.test.mjs',
    e2e: 'node scripts/ui-report.mjs',
  },
  evidence: {
    outputDir: EVIDENCE_DIR,
    viewports: ['1440x900', '390x844'],
    requireAxe: true,
    playwrightReportPath: 'reports/playwright-report.json',
  },
};

export interface OrderExportFixture {
  dir: string;
  baseSha: string;
  specPath: string;
  specSha: string;
  worktreeKey: string;
  scope: string;
}

export async function createOrderExportFixture(): Promise<OrderExportFixture> {
  const dir = await makeTempDir('copilot-deliver-e2e-order-');
  const specPath = 'docs/specs/order-export.md';
  const specSha = sha256(ORDER_SPEC);
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\nreports/\nshots/\naxe/\n');
  await writeFileAt(dir, 'package.json', `${JSON.stringify({ name: 'order-export-fixture', private: true }, null, 2)}\n`);
  await writeFileAt(dir, '.copilot-deliver.json', `${JSON.stringify(ORDER_CONFIG, null, 2)}\n`);
  await writeFileAt(dir, specPath, ORDER_SPEC);
  await writeFileAt(
    dir,
    '.github/copilot-deliver/trusted-specs.json',
    `${JSON.stringify(
      {
        version: 1,
        specs: [
          {
            path: specPath,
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
  await writeFileAt(dir, 'scripts/ui-report.mjs', ORDER_REPORT_SCRIPT);
  await initGitRepo(dir);
  await git(dir, ['remote', 'add', 'origin', dir]);
  await git(dir, ['push', '-q', 'origin', 'main']);
  const baseSha = await gitHead(dir);
  const scopeInfo = await resolveWorktreeScope({ cwd: dir });
  return {
    dir,
    baseSha,
    specPath,
    specSha,
    worktreeKey: scopeInfo.worktreeKey,
    scope: scopeInfo.scope,
  };
}
