import { readFile } from 'node:fs/promises';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DeliverConfig } from '../core/config.js';
import { createDefaultConfig } from '../core/config.js';
import { NodeCommandRunner, type CommandRunner } from '../core/exec.js';
import { ExecGitClient } from '../core/git.js';
import {
  parsePlaywrightReportDocument,
  type ParsedPlaywrightReport,
} from '../evidence/playwright-parser.js';
import {
  serializeUiExecutionContext,
  UI_EXECUTION_ENV,
} from '../evidence/playwright-reporter.js';
import { loadVerifyConfig } from '../verify/frozen-config.js';
import { UiProtocolError } from './protocol.js';
import { parseTapReport } from './red-tap.js';
import { changedTestFiles } from './stage1-snapshot.js';
import type { RedCaseObservation } from './red.js';
import { mapBoundUiCases } from './stage1-binding.js';

export type Stage1EvidenceMode = 'ui' | 'logic';

export interface Stage1RunnerRequest {
  /** Canonical project root; relative evidence paths resolve against `cwd`. */
  repoRoot: string;
  /** Directory the controlled command runs in (replay runs in an isolated copy). */
  cwd?: string;
  runId: string;
  round: number;
  acIds: string[];
  acModes: Record<string, Stage1EvidenceMode>;
  specPath: string;
  specSha: string;
  commitSha: string;
  baseSha?: string;
  /** Working-tree config; the frozen baseline config wins when present. */
  config: DeliverConfig;
  frozenConfig?: DeliverConfig;
  commandRunner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  /** Explicit Playwright report location (defaults to the config/default path). */
  reportPath?: string;
  /** Test files to run; the replay passes them explicitly because it runs outside the worktree. */
  testFiles?: string[];
}

export interface Stage1RunnerResult {
  cases: RedCaseObservation[];
  commandExitCode: number;
  commands: string[];
  reportPath?: string;
}

/** Report status codes surfaced to Stage 1 when a UI report cannot be trusted. */
export type UiReportStatus =
  | 'REPORT_MISSING'
  | 'REPORT_UNREADABLE'
  | 'REPORT_FORMAT_UNSUPPORTED'
  | 'REPORT_NOT_V2'
  | 'REPORT_RUN_MISMATCH'
  | 'REPORT_ROUND_MISMATCH'
  | 'REPORT_SPEC_MISMATCH'
  | 'REPORT_COMMIT_MISMATCH'
  | 'REPORT_MODE_MISMATCH'
  | 'REPORT_STALE';

const FORBIDDEN_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /--pass-?with-?no-?tests\b/i, label: '--passWithNoTests' },
  { pattern: /\|\|\s*true\b/, label: '|| true' },
  { pattern: /--no-verify\b/i, label: '--no-verify' },
];

const SKIP_ENV_VARS: readonly string[] = [
  'SKIP_TESTS',
  'SKIP_E2E',
  'SKIP_LINT',
  'SKIP_VERIFY',
  'SKIP_TYPECHECK',
  'NO_VERIFY',
];

const DEFAULT_PLAYWRIGHT_REPORT = path.join('.copilot-deliver', 'evidence', 'playwright-raw.json');

/** The offline controlled UI report declares this spec so binding is exercised without a browser. */
const SPEC_FIXTURE_PATH = 'docs/specs/order-export.md';
const SPEC_FIXTURE_SHA = 'a'.repeat(64);

function refuse(
  status: UiReportStatus | string,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new UiProtocolError(message, {
    reasonCode: 'PRECONDITION_FAILED',
    exitCode: 2,
    details: { status, ...(details ?? {}) },
  });
}

export function assertControlledCommandAllowed(command: string): string {
  for (const rule of FORBIDDEN_COMMAND_PATTERNS) {
    if (rule.pattern.test(command)) {
      refuse('CONTROLLED_COMMAND_FORBIDDEN', `Controlled command uses a forbidden bypass: ${rule.label}`);
    }
  }
  return command;
}

/** The controlled command comes from the frozen baseline config, never from the working tree. */
export function selectControlledCommand(
  config: DeliverConfig,
  mode: Stage1EvidenceMode,
): string {
  const command =
    mode === 'ui'
      ? (config.commands.e2e ?? config.commands.test)
      : config.commands.test;
  if (command === undefined || command.trim().length === 0) {
    refuse(
      'CONTROLLED_COMMAND_MISSING',
      `Frozen config defines no ${mode === 'ui' ? 'e2e' : 'test'} command for ${mode} evidence`,
    );
  }
  return assertControlledCommandAllowed(command);
}

export function resolveUiReportPath(config: DeliverConfig, cwd: string): string {
  const declared = config.evidence.playwrightReportPath;
  return declared !== undefined && declared.trim().length > 0
    ? path.resolve(cwd, declared)
    : path.resolve(cwd, DEFAULT_PLAYWRIGHT_REPORT);
}

/** Loads the config frozen at the baseline commit so commands cannot drift with the worktree. */
export async function loadFrozenRunnerConfig(
  repoRoot: string,
  baseSha: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DeliverConfig | undefined> {
  try {
    const loaded = await loadVerifyConfig(repoRoot, env, new ExecGitClient(), undefined, {
      frozenRef: baseSha,
    });
    return loaded.config;
  } catch {
    return undefined;
  }
}

function buildRunnerEnv(request: Stage1RunnerRequest): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(request.env ?? {}) };
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(merged)) {
    if (SKIP_ENV_VARS.includes(key)) continue;
    env[key] = value;
  }
  env[UI_EXECUTION_ENV] = serializeUiExecutionContext({
    runId: request.runId,
    round: request.round,
    commitSha: request.commitSha,
    ...(request.baseSha !== undefined ? { baseSha: request.baseSha } : {}),
    specPath: request.specPath,
    specSha256: request.specSha,
    mode: 'ui',
  });
  return env;
}

function assertUiReportIdentity(
  report: ParsedPlaywrightReport,
  request: Stage1RunnerRequest,
  startedAtMs: number,
): void {
  if (report.format !== 'copilot-reporter') {
    refuse('REPORT_FORMAT_UNSUPPORTED', 'UI evidence report is not a copilot-deliver report');
  }
  if (report.schemaVersion !== 2) {
    refuse('REPORT_NOT_V2', 'UI evidence report is not a v2 binding-capable document');
  }
  const metadata = report.metadata;
  if (metadata.runId !== request.runId) {
    refuse('REPORT_RUN_MISMATCH', 'UI evidence report belongs to another run');
  }
  if (metadata.round !== request.round) {
    refuse('REPORT_ROUND_MISMATCH', 'UI evidence report belongs to another round');
  }
  if (metadata.specPath !== request.specPath) {
    refuse('REPORT_SPEC_MISMATCH', 'UI evidence report was produced for another spec path');
  }
  if (metadata.specSha256 !== request.specSha) {
    refuse('REPORT_SPEC_MISMATCH', 'UI evidence report was produced for another spec revision');
  }
  if (metadata.commitSha !== request.commitSha) {
    refuse('REPORT_COMMIT_MISMATCH', 'UI evidence report was produced for another commit');
  }
  if (metadata.mode !== undefined && metadata.mode !== 'ui') {
    refuse('REPORT_MODE_MISMATCH', 'UI evidence report carries a non-UI evidence mode');
  }
  const finishedAt = metadata.finishedAt ?? metadata.generatedAt;
  const finishedMs = finishedAt !== undefined ? Date.parse(finishedAt) : Number.NaN;
  if (!Number.isFinite(finishedMs) || finishedMs < startedAtMs - 5000) {
    refuse('REPORT_STALE', 'UI evidence report is a stale artifact from an earlier execution');
  }
}

function mapUiCases(
  report: ParsedPlaywrightReport,
  request: Stage1RunnerRequest,
  startedAtMs: number,
): RedCaseObservation[] {
  return mapBoundUiCases(report, request, startedAtMs).cases;
}

/** Reads and validates the v2 Playwright report produced by the controlled UI command. */
export async function readUiSuiteCases(
  request: Stage1RunnerRequest,
  reportPath: string,
  startedAtMs: number,
  command?: { exitCode: number; stderr: string; stdout: string },
): Promise<RedCaseObservation[]> {
  let raw: string;
  try {
    raw = await readFile(reportPath, 'utf8');
  } catch {
    refuse(
      'REPORT_MISSING',
      `UI evidence report is missing: ${reportPath}`,
      command === undefined
        ? undefined
        : {
            commandExitCode: command.exitCode,
            commandStderr: command.stderr.slice(-2000),
            commandStdout: command.stdout.slice(-2000),
          },
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    refuse('REPORT_UNREADABLE', `UI evidence report is not valid JSON: ${reportPath}`);
  }
  let report: ParsedPlaywrightReport;
  try {
    report = parsePlaywrightReportDocument(payload, reportPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    refuse('REPORT_UNREADABLE', `UI evidence report is unreadable: ${message}`);
  }
  assertUiReportIdentity(report, request, startedAtMs);
  return mapUiCases(report, request, startedAtMs);
}

/** Writes an offline v2 Playwright report with an explicit execution identity. */
export function writeControlledUiReport(target: string, tests: unknown[]): void {
  const report = {
    schemaVersion: 2,
    runId: 'run-01J-t09',
    round: 1,
    commitSha: 'b'.repeat(40),
    specPath: SPEC_FIXTURE_PATH,
    specSha256: SPEC_FIXTURE_SHA,
    generatedAt: new Date().toISOString(),
    tests,
  };
  writeFileSync(target, JSON.stringify(report));
}

export interface ControlledUiFixture {
  root: string;
  reportPath: string;
  config: DeliverConfig;
  specSha: string;
}

/** Builds the offline controlled UI fixture used by the default test run. */
export function loadControlledRunnerFixture(reportPath?: string): ControlledUiFixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'copilot-deliver-t09-'));
  const target = reportPath ?? path.join(root, 'report.json');
  writeControlledUiReport(target, []);
  return {
    root,
    reportPath: target,
    specSha: SPEC_FIXTURE_SHA,
    config: createDefaultConfig({ commands: { e2e: 'node -e "process.exit(0)"' } }),
  };
}

/** Runs the frozen controlled UI command and binds its v2 report to the requested ACs. */
export async function runUiSuite(
  request: Stage1RunnerRequest,
): Promise<Stage1RunnerResult> {
  const config = request.frozenConfig ?? request.config;
  const cwd = request.cwd ?? request.repoRoot;
  const command = selectControlledCommand(config, 'ui');
  const reportPath = request.reportPath ?? resolveUiReportPath(config, cwd);
  const runner = request.commandRunner ?? new NodeCommandRunner();
  const startedAtMs = Date.now();
  const result = await runner.runShell(command, { cwd, env: buildRunnerEnv(request) });
  const cases = await readUiSuiteCases(request, reportPath, startedAtMs, {
    exitCode: result.exitCode,
    stderr: result.stderr,
    stdout: result.stdout,
  });
  return { cases, commandExitCode: result.exitCode, commands: [command], reportPath };
}

/**
 * Discovers the test files that differ from the baseline commit. The comparison is content
 * based: the git stat cache can hide a test file that was rewritten in the same tick.
 */
async function discoverLogicTestFiles(repoRoot: string): Promise<string[]> {
  const changed = await changedTestFiles(repoRoot);
  return changed.map((entry) => entry.path);
}

/** Turns an absolute (or file://) runner path into a path relative to the suite root. */
function relativeToCwd(file: string | undefined, cwd: string): string | undefined {
  if (file === undefined) return undefined;
  const withoutScheme = file.trim().replace(/^file:\/\//, '');
  if (withoutScheme.length === 0) return undefined;
  const absolute = path.isAbsolute(withoutScheme)
    ? withoutScheme
    : path.resolve(cwd, withoutScheme);
  const relative = path.relative(cwd, absolute).replaceAll('\\', '/');
  return relative.length === 0 || relative.startsWith('..') ? undefined : relative;
}

/**
 * Resolves the controlled logic command. The frozen config decides: an explicit report command
 * wins, a node/TAP unit runner gets the TAP reporter, otherwise the frozen test command runs.
 */
export function resolveLogicCommand(config: DeliverConfig, files: readonly string[]): string {
  const unit = config.evidence.unit;
  if (unit.reportCommand !== undefined && unit.reportCommand.trim().length > 0) {
    return assertControlledCommandAllowed(unit.reportCommand);
  }
  if (unit.runner === 'node' && unit.reportFormat === 'tap') {
    if (files.length === 0) {
      refuse('NO_TEST_FILES', 'No changed test file is available for the logic evidence run');
    }
    return [
      'node',
      '--test',
      '--test-reporter=tap',
      '--test-reporter-destination=stdout',
      ...files,
    ].join(' ');
  }
  return selectControlledCommand(config, 'logic');
}

/**
 * Exact AC tokens recognized in TAP test names. A substring match like `AC-1` inside `AC-10`
 * is never an AC association: only whole `AC-` tokens at token boundaries, as the spec writes
 * them (`AC-1:`, a leading `AC-1 `, or `: AC-1` inside a title).
 */
function acTokensOf(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(/(?:^|[^0-9A-Za-z-])(AC-\d+)(?=$|[^0-9A-Za-z-])/g)) {
    seen.add(match[1] as string);
  }
  return [...seen].sort((left, right) => left.localeCompare(right));
}

/** Takes each TAP case for a requested logic AC, keyed by its test location. */
function mapLogicCases(
  parsed: ReturnType<typeof parseTapReport>,
  request: Stage1RunnerRequest,
): RedCaseObservation[] {
  const byTest = new Map<string, RedCaseObservation>();
  for (const test of parsed) {
    const acId = acTokensOf(test.fullName).find((id) => request.acIds.includes(id));
    if (acId === undefined) continue;
    const key = `${test.location?.file ?? ''}#${test.location?.line ?? 0}:${test.name}`;
    if (byTest.has(key)) continue;
    const file =
      relativeToCwd(test.location?.file, request.cwd ?? request.repoRoot) ??
      relativeToCwd(test.location?.file, request.repoRoot) ??
      onlyFileOf(request) ??
      '';
    const failures: RedCaseObservation['failures'] =
      test.status === 'failed'
        ? [
            {
              message: test.error ?? 'failed',
              ...(test.location !== undefined
                ? {
                    location: {
                      file,
                      line: test.location.line,
                    },
                  }
                : {}),
              ...(test.expected !== undefined ? { expected: test.expected } : {}),
              ...(test.actual !== undefined ? { actual: test.actual } : {}),
            },
          ]
        : [];
    byTest.set(key, {
      acId,
      mode: 'logic',
      file,
      caseName: test.name,
      testId: test.fullName,
      projectName: 'unit',
      status: test.status === 'passed'
        ? ('passed' as const)
        : test.status === 'failed'
          ? ('failed' as const)
          : test.skip
            ? ('skipped' as const)
            : ('todo' as const),
      failures,
    });
  }
  return [...byTest.values()];
}

function onlyFileOf(request: Stage1RunnerRequest): string | undefined {
  const files = request.testFiles;
  return files !== undefined && files.length === 1 ? files[0] : undefined;
}

/** Runs the frozen controlled test command and binds its TAP output to the logic ACs. */
export async function runLogicSuite(
  request: Stage1RunnerRequest,
): Promise<Stage1RunnerResult> {
  const config = request.frozenConfig ?? request.config;
  const cwd = request.cwd ?? request.repoRoot;
  const files = request.testFiles ?? (await discoverLogicTestFiles(cwd));
  const command = resolveLogicCommand(config, files);
  const runner = request.commandRunner ?? new NodeCommandRunner();
  const result = await runner.runShell(command, { cwd, env: buildRunnerEnv(request) });
  const parsed = parseTapReport(`${result.stdout}\n${result.stderr}`);
  const cases = mapLogicCases(parsed, request);
  return { cases, commandExitCode: result.exitCode, commands: [command] };
}

/** The default Stage 1 runner: real UI suite plus logic suite, bound per AC mode. */
export async function defaultStage1Runner(
  request: Stage1RunnerRequest,
): Promise<Stage1RunnerResult> {
  const uiAcs = request.acIds.filter((acId) => (request.acModes[acId] ?? 'ui') === 'ui');
  const logicAcs = request.acIds.filter((acId) => (request.acModes[acId] ?? 'ui') === 'logic');
  const results: Stage1RunnerResult[] = [];
  if (uiAcs.length > 0) {
    results.push(await runUiSuite({ ...request, acIds: uiAcs }));
  }
  if (logicAcs.length > 0) {
    results.push(await runLogicSuite({ ...request, acIds: logicAcs }));
  }
  const cases = results.flatMap((result) => result.cases);
  const commandExitCode = results.reduce((worst, result) => Math.max(worst, result.commandExitCode), 0);
  const reportPath = results.find((result) => result.reportPath)?.reportPath;
  return {
    cases,
    commandExitCode,
    commands: results.flatMap((result) => result.commands),
    ...(reportPath !== undefined ? { reportPath } : {}),
  };
}
