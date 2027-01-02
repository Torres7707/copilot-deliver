import { runUiCommand } from '../../src/ui/transition.js';
import {
  ORDER_EXPORT_SPEC,
  SPEC_PATH,
  makePolicyDependencies,
  makeUiRepo,
  readyPreflight,
} from './helpers.js';

export const BASELINE_CSV = 'export function toCsv(rows: string[]): string {\n  return rows.join(",");\n}\n';
export const GREEN_CSV = [
  'export function toCsv(rows: string[]): string {',
  '  return rows.map((row) => (/[",\\n]/.test(row) ? \'"\' + row.replaceAll(\'"\', \'""\') + \'"\' : row)).join(",");',
  '}',
  '',
].join('\n');
export const LOGIC_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { toCsv } from '../src/csv.ts';",
  "test('AC-2 escapes commas', () => { assert.equal(toCsv(['a,b']), '\"a,b\"'); });",
  '',
].join('\n');
export const PURE_LOGIC_SPEC = [
  '# CSV Core',
  '',
  '## Contract',
  '',
  'CSV values are quoted deterministically.',
  '',
  '## Acceptance Criteria',
  '',
  '- AC-1 [logic] [sources: src/csv.ts]: CSV escaping quotes commas and newlines.',
  '',
  '## Out of Scope',
  '',
  '- Network I/O.',
  '',
].join('\n');

export function stateC() {
  return makePolicyDependencies({ state: 'C' });
}

export async function openLogicRun(specBody = ORDER_EXPORT_SPEC) {
  const repo = await makeUiRepo({
    specBody,
    initialFiles: { 'src/csv.ts': BASELINE_CSV, 'README.md': '# Fixture\n' },
  });
  const deps = stateC();
  const next = await runUiCommand('next', {
    cwd: repo.root,
    spec: SPEC_PATH,
    preflight: readyPreflight(),
    approvalDependencies: deps,
  });
  const runId = next.runId;
  if (runId === null) throw new Error('expected run');
  let rev = next.rev;
  let counter = 0;
  const step = async (action: string, payload: unknown) => {
    counter += 1;
    const envelope = await runUiCommand('step', {
      cwd: repo.root,
      run: runId,
      rev,
      action,
      op: `op-s${String(counter).padStart(3, '0')}`,
      input: JSON.stringify(payload),
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    rev = envelope.rev;
    return envelope;
  };
  return { repo, deps, runId, step, next };
}
