import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { resolveWorktreeScope } from '../../src/ui/scope.js';
import {
  EVIDENCE_DIR,
  FIXTURE_PNG,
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
import { exportCsv, renderPanel, summarizeOrders } from '../src/order-export.mjs';

const ORDERS = [
  { id: 'A-1', status: 'open', amount: 10, local: false },
  { id: 'A-2', status: 'paid', amount: 20, local: false },
  { id: 'L-9', status: 'open', amount: 5, local: true },
];

test('AC-1 summary counts visible orders including local additions and total', () => {
  assert.deepEqual(summarizeOrders(ORDERS, 'open'), { count: 2, total: 15 });
});

test('AC-2 export downloads rows.csv with header and visible row order', () => {
  assert.equal(exportCsv(ORDERS, 'paid'), 'id,amount\nA-2,20\nL-9,5\n');
});

test('AC-3 CSV escapes commas, quotes and embedded newlines', () => {
  const csv = exportCsv([{ id: 'A,1', status: 'open', amount: 'say "hi"\nnext', local: false }], 'open');
  assert.equal(csv, 'id,amount\n"A,1","say ""hi""\nnext"\n');
});

test('AC-4 empty loading 403 and 500 states render without export', () => {
  for (const [state, text] of [['empty', 'No orders'], ['loading', 'Loading orders…'], ['403', 'Access denied (403)'], ['500', 'Server error (500)']]) {
    const panel = renderPanel(state);
    assert.equal(panel.text, text);
    assert.equal(panel.canExport, false);
  }
});
`;

export const ORDER_BASELINE_SRC = String.raw`export function visibleOrders(orders) {
  return orders;
}

export function summarizeOrders(orders, filter = 'all') {
  return { count: visibleOrders(orders, filter).length, total: 0 };
}

export function exportCsv(orders, filter = 'all') {
  return 'id\n' + visibleOrders(orders, filter).map((order) => String(order.id)).join('\n');
}

export function renderPanel() {
  return { text: '', canExport: true };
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

export function exportCsv(orders, filter = 'all') {
  const lines = ['id,amount'];
  for (const order of visibleOrders(orders, filter)) {
    lines.push(escapeCsv(order.id) + ',' + escapeCsv(order.amount));
  }
  return lines.join('\n') + '\n';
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
`;

export const ORDER_REPORT_SCRIPT = String.raw`import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const ctxRaw = process.env.COPILOT_DELIVER_UI_EXECUTION_JSON;
const ctx = ctxRaw ? JSON.parse(ctxRaw) : {};
const testFile = 'tests/order-export.acceptance.spec.mjs';
const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', testFile], { encoding: 'utf8' });
const output = (run.stdout || '') + '\n' + (run.stderr || '');
const results = new Map();
for (const line of output.split('\n')) {
  const match = /^\s*(not ok|ok)\s+\d+\s+-\s+(.*)$/.exec(line);
  if (!match) continue;
  const ac = /(AC-\d+)/.exec(match[2] || '');
  if (!ac || results.has(ac[1])) continue;
  results.set(ac[1], { passed: match[1] === 'ok' });
}
const source = readFileSync(testFile, 'utf8').split('\n');
const lineOf = (ac) => {
  const index = source.findIndex((line) => line.includes("test('" + ac));
  return index >= 0 ? index + 1 : 1;
};
// Stage 1 binds one case per AC (the current green verifier picks the first passed case);
// clean-H gate/finalize execution carries treeSha and emits both required viewports.
const finalEvidence = typeof ctx.treeSha === 'string' && ctx.treeSha.length > 0;
const projects = finalEvidence ? [['desktop', '1440x900'], ['mobile', '390x844']] : [['desktop', '1440x900']];
const tests = [];
for (const ac of ['AC-1', 'AC-2', 'AC-3', 'AC-4']) {
  const result = results.get(ac) ?? { passed: false };
  for (const [projectName, viewport] of projects) {
    const line = lineOf(ac);
    const stateName = ac === 'AC-4' ? 'states' : 'loaded';
    tests.push({
      title: ac + ' ' + projectName,
      fullTitle: ac + ' ' + projectName,
      status: result.passed ? 'passed' : 'failed',
      durationMs: 10,
      acIds: [ac],
      images: [{ path: 'shots/' + ac + '-' + projectName + '.png', name: ac + '-' + projectName, contentType: 'image/png' }],
      axe: [{ path: 'axe/' + ac + '-' + projectName + '.json', name: ac + '-' + projectName, contentType: 'application/json' }],
      state: stateName,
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
        { type: 'state', description: stateName },
      ],
      failures: result.passed ? [] : [{
        message: 'AssertionError: ' + ac + ' failed',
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
mkdirSync('reports', { recursive: true });
writeFileSync('reports/playwright-report.json', JSON.stringify(report, null, 2) + '\n');
process.exit(run.status === 0 ? 0 : 1);
`;

export const ORDER_CONFIG = {
  version: 1,
  mode: 'enforce',
  commands: {
    test: "node -e \"console.log('Tests  1 passed (1)')\"",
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
  await writeFileAt(dir, '.gitignore', '.copilot-deliver/\nnode_modules/\n');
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
  await writeFileAt(dir, 'scripts/ui-report.mjs', ORDER_REPORT_SCRIPT);
  for (const ac of ['AC-1', 'AC-2', 'AC-3', 'AC-4']) {
    for (const project of ['desktop', 'mobile']) {
      const shot = path.join(dir, 'shots', `${ac}-${project}.png`);
      await mkdir(path.dirname(shot), { recursive: true });
      await copyFile(FIXTURE_PNG, shot);
      await writeFileAt(dir, `axe/${ac}-${project}.json`, '{"violations":[]}');
    }
  }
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
