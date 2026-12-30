import { access, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_COVERAGE_THRESHOLDS } from '../core/config.js';
import type {
  CommandsConfig,
  ContractConfig,
  ContractType,
  PackageManager,
  UnitCoverageFormat,
  UnitReportFormat,
  UnitTestRunner,
} from '../core/config.js';
import { ConfigError } from '../core/errors.js';

interface RawPackageJson {
  name?: unknown;
  packageManager?: unknown;
  workspaces?: unknown;
  scripts?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
}

export interface DetectedUnitTest {
  runner: UnitTestRunner;
  reportFormat: UnitReportFormat;
  reportCommand?: string;
  reportPath?: string;
  coverageFormat: UnitCoverageFormat;
  coverageReportPath?: string;
  coverageThresholds: { lines: number; branches: number };
}

export interface DetectedProject {
  hasPackageJson: true;
  packageManager: PackageManager;
  monorepo: boolean;
  workspacePackages: string[];
  commands: CommandsConfig;
  scriptBodies?: Partial<Record<keyof CommandsConfig, string>>;
  contract: ContractConfig;
  unitTest: DetectedUnitTest;
  warnings: string[];
}

export interface MissingProject {
  hasPackageJson: false;
  warnings: string[];
}

export type ProjectDetection = DetectedProject | MissingProject;

type CommandSlot = Exclude<keyof CommandsConfig, 'verify'>;

const SCRIPT_CANDIDATES: Readonly<Record<CommandSlot, readonly string[]>> = {
  typecheck: ['typecheck', 'type-check', 'check-types'],
  lint: ['lint'],
  test: ['test:unit', 'test'],
  build: ['build'],
  e2e: ['test:e2e', 'e2e'],
  apiGen: ['api:gen', 'openapi:gen', 'codegen'],
};

const SCHEMA_CANDIDATES = [
  'schemas/openapi.yaml',
  'schemas/openapi.yml',
  'schemas/openapi.json',
  'openapi.yaml',
  'openapi.json',
  'swagger.json',
  'schema.graphql',
] as const;

const GENERATED_DIR_CANDIDATES = ['src/api/generated', 'src/generated', 'generated'] as const;
const MANUAL_ENDPOINTS_DIR_CANDIDATES = ['src/mocks', 'src/api'] as const;
const SHARED_PACKAGE_BASENAME = /^(?:types|shared|contracts|api-types|shared-types)$/;
const SHARED_PACKAGE_NAME_SUFFIX = /\/(?:types|shared|contracts)$/;
const PLACEHOLDER_TEST_SCRIPT = /Error:\s*no test specified/i;

const EMPTY_DIR_WARNINGS: readonly string[] = [
  'No package.json found in the target directory. copilot-deliver init does not pick a framework, install dependencies, or write config in an empty directory.',
  'Initialize a project first using an official starter command:',
  '  - Vite: npm create vite@latest (or pnpm create vite)',
  '  - Next.js: npx create-next-app@latest',
  '  - Nuxt: npx nuxi@latest init <project-name>',
  '  - SvelteKit: npx sv create <project-name>',
  '  - Open-WC: npm init @open-wc',
];

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

function toPosixRelative(cwd: string, targetPath: string): string {
  return path.relative(cwd, targetPath).split(path.sep).join('/');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return result;
}

async function readPackageJson(filePath: string): Promise<RawPackageJson> {
  const raw = await readFile(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Failed to parse JSON in ${filePath}: ${message}`,
      { path: filePath },
      { cause: err },
    );
  }
  if (!isRecord(parsed)) {
    throw new ConfigError(`Expected JSON object in ${filePath}`, { path: filePath });
  }
  return parsed as RawPackageJson;
}

function parsePackageManagerField(value: unknown): PackageManager | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = /^(pnpm|yarn|bun|npm)(?:@|$)/.exec(value.trim());
  if (!match || !match[1]) {
    return null;
  }
  return match[1] as PackageManager;
}

async function detectPackageManager(
  cwd: string,
  rootPkg: RawPackageJson,
): Promise<PackageManager> {
  if (await pathExists(path.join(cwd, 'pnpm-lock.yaml'))) {
    return 'pnpm';
  }
  if (await pathExists(path.join(cwd, 'yarn.lock'))) {
    return 'yarn';
  }
  if (
    (await pathExists(path.join(cwd, 'bun.lock'))) ||
    (await pathExists(path.join(cwd, 'bun.lockb')))
  ) {
    return 'bun';
  }
  if (await pathExists(path.join(cwd, 'package-lock.json'))) {
    return 'npm';
  }
  return parsePackageManagerField(rootPkg.packageManager) ?? 'npm';
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parsePnpmWorkspacePackages(yamlContent: string): string[] | null {
  const lines = yamlContent.split(/\r?\n/);
  let foundPackagesKey = false;
  let inPackagesBlock = false;
  const patterns: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const isTopLevel = rawLine.length > 0 && rawLine[0] !== ' ' && rawLine[0] !== '\t';
    if (isTopLevel) {
      if (inPackagesBlock && trimmed.startsWith('- ')) {
        const cleaned = stripYamlQuotes(trimmed.slice(2).replace(/#.*$/, ''));
        if (cleaned.length > 0) {
          patterns.push(cleaned);
        }
        continue;
      }
      if (inPackagesBlock) {
        break;
      }
      const keyMatch = /^packages\s*:(.*)$/.exec(trimmed);
      if (keyMatch) {
        foundPackagesKey = true;
        const remainder = (keyMatch[1] ?? '').replace(/#.*$/, '').trim();
        if (remainder.length === 0) {
          inPackagesBlock = true;
          continue;
        }
        if (remainder.startsWith('[') && remainder.endsWith(']')) {
          const inner = remainder.slice(1, -1).trim();
          if (inner.length > 0) {
            for (const item of inner.split(',')) {
              const cleaned = stripYamlQuotes(item);
              if (cleaned.length > 0) {
                patterns.push(cleaned);
              }
            }
          }
          break;
        }
        const single = stripYamlQuotes(remainder);
        if (single.length > 0) {
          patterns.push(single);
        }
        break;
      }
      continue;
    }

    if (inPackagesBlock) {
      const itemMatch = /^-\s+(.*)$/.exec(trimmed);
      if (itemMatch) {
        const cleaned = stripYamlQuotes((itemMatch[1] ?? '').replace(/#.*$/, ''));
        if (cleaned.length > 0) {
          patterns.push(cleaned);
        }
      }
    }
  }

  return foundPackagesKey ? patterns : null;
}

function parsePackageJsonWorkspaces(workspaces: unknown): string[] | null {
  if (Array.isArray(workspaces)) {
    return workspaces
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (isRecord(workspaces) && Array.isArray(workspaces.packages)) {
    return workspaces.packages
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return null;
}

function escapeRegexChar(char: string): string {
  return char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function workspacePatternToRegex(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  let source = '^';
  let index = 0;

  while (index < normalized.length) {
    const ch = normalized[index] ?? '';
    if (ch === '*') {
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') {
          source += '(?:.*/)?';
          index += 3;
          continue;
        }
        source += '.*';
        index += 2;
        continue;
      }
      source += '[^/]+';
      index += 1;
      continue;
    }
    if (ch === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }
    source += escapeRegexChar(ch);
    index += 1;
  }

  source += '$';
  return new RegExp(source);
}

async function expandSingleWorkspacePattern(cwd: string, pattern: string): Promise<string[]> {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (normalized.length === 0) {
    return [];
  }

  if (!normalized.includes('*') && !normalized.includes('?')) {
    const candidate = path.resolve(cwd, normalized);
    if (
      (await isDirectory(candidate)) &&
      (await pathExists(path.join(candidate, 'package.json')))
    ) {
      return [toPosixRelative(cwd, candidate)];
    }
    return [];
  }

  const segments = normalized.split('/');
  const results: string[] = [];

  const walk = async (currentDir: string, segIndex: number): Promise<void> => {
    if (segIndex >= segments.length) {
      if (
        currentDir !== cwd &&
        (await pathExists(path.join(currentDir, 'package.json')))
      ) {
        results.push(toPosixRelative(cwd, currentDir));
      }
      return;
    }

    const segment = segments[segIndex] ?? '';
    if (segment === '**') {
      await walk(currentDir, segIndex + 1);
      const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) {
          continue;
        }
        await walk(path.join(currentDir, entry.name), segIndex);
      }
      return;
    }

    if (!segment.includes('*') && !segment.includes('?')) {
      if (segment === 'node_modules' || segment.startsWith('.')) {
        return;
      }
      const nextDir = path.join(currentDir, segment);
      if (await isDirectory(nextDir)) {
        await walk(nextDir, segIndex + 1);
      }
      return;
    }

    const segmentRegex = workspacePatternToRegex(segment);
    const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) {
        continue;
      }
      if (segmentRegex.test(entry.name)) {
        await walk(path.join(currentDir, entry.name), segIndex + 1);
      }
    }
  };

  await walk(cwd, 0);
  return results;
}

async function detectWorkspaces(
  cwd: string,
  rootPkg: RawPackageJson,
): Promise<{ monorepo: boolean; packages: string[] }> {
  const pnpmWorkspacePath = path.join(cwd, 'pnpm-workspace.yaml');
  let hasWorkspaceConfig = false;
  const rawPatterns: string[] = [];

  if (await pathExists(pnpmWorkspacePath)) {
    const yamlContent = await readFile(pnpmWorkspacePath, 'utf8');
    const pnpmPatterns = parsePnpmWorkspacePackages(yamlContent);
    if (pnpmPatterns !== null) {
      hasWorkspaceConfig = true;
      rawPatterns.push(...pnpmPatterns);
    }
  }

  const pkgPatterns = parsePackageJsonWorkspaces(rootPkg.workspaces);
  if (pkgPatterns !== null) {
    hasWorkspaceConfig = true;
    rawPatterns.push(...pkgPatterns);
  }

  if (!hasWorkspaceConfig) {
    return { monorepo: false, packages: [] };
  }

  const positivePatterns = rawPatterns.filter((p) => !p.startsWith('!'));
  const negativeRegexes = rawPatterns
    .filter((p) => p.startsWith('!'))
    .map((p) => workspacePatternToRegex(p.slice(1)));

  const matched = new Set<string>();
  for (const pattern of positivePatterns) {
    const expanded = await expandSingleWorkspacePattern(cwd, pattern);
    for (const relPath of expanded) {
      if (relPath.length === 0) {
        continue;
      }
      if (negativeRegexes.some((regex) => regex.test(relPath))) {
        continue;
      }
      matched.add(relPath);
    }
  }

  const packages = [...matched].sort();
  const monorepo = packages.length > 0 || positivePatterns.length > 0;
  return { monorepo, packages };
}

function findMatchingScript(
  scripts: Record<string, string>,
  slot: CommandSlot,
): string | null {
  for (const candidate of SCRIPT_CANDIDATES[slot]) {
    const value = scripts[candidate];
    if (typeof value !== 'string' || value.trim().length === 0) {
      continue;
    }
    if (slot === 'test' && candidate === 'test' && PLACEHOLDER_TEST_SCRIPT.test(value)) {
      continue;
    }
    return candidate;
  }
  return null;
}

function formatPackageManagerCommand(pm: PackageManager, scriptName: string): string {
  return `${pm} run ${scriptName}`;
}

function collectDeps(pkg: RawPackageJson): Set<string> {
  const deps = new Set<string>();
  for (const key of Object.keys(extractStringRecord(pkg.dependencies))) {
    deps.add(key);
  }
  for (const key of Object.keys(extractStringRecord(pkg.devDependencies))) {
    deps.add(key);
  }
  return deps;
}

function hasAnyDep(deps: ReadonlySet<string>, names: readonly string[]): boolean {
  return names.some((name) => deps.has(name));
}

function hasGraphqlCodegenDep(deps: ReadonlySet<string>): boolean {
  for (const dep of deps) {
    if (dep.startsWith('@graphql-codegen/')) {
      return true;
    }
  }
  return false;
}

async function firstExistingRelative(
  cwd: string,
  candidates: readonly string[],
  requireDirectory: boolean,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    const fullPath = path.join(cwd, candidate);
    if (requireDirectory ? await isDirectory(fullPath) : await pathExists(fullPath)) {
      return candidate;
    }
  }
  return undefined;
}

function hasSharedWorkspacePackage(
  workspaceInfos: ReadonlyArray<{ relPath: string; name?: string }>,
): boolean {
  return workspaceInfos.some((info) => {
    const basename = path.posix.basename(info.relPath);
    if (SHARED_PACKAGE_BASENAME.test(basename)) {
      return true;
    }
    if (info.name && SHARED_PACKAGE_NAME_SUFFIX.test(info.name)) {
      return true;
    }
    return false;
  });
}

const UNIT_REPORT_COMMAND: Readonly<Record<Exclude<UnitTestRunner, 'custom'>, string>> = {
  vitest:
    'vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=.copilot-deliver/coverage',
  jest: 'jest --json --outputFile=.copilot-deliver/unit-results.json --coverage --coverageReporters=json-summary --coverageDirectory=.copilot-deliver/coverage',
  mocha:
    'mocha --reporter mocha-junit-reporter --reporter-options output=.copilot-deliver/unit-results.xml',
  node: 'node --test --test-reporter=junit --test-reporter-destination=.copilot-deliver/unit-results.xml',
};

const JSON_UNIT_REPORT_PATH = '.copilot-deliver/unit-results.json';
const JUNIT_UNIT_REPORT_PATH = '.copilot-deliver/unit-results.xml';
const JSON_COVERAGE_REPORT_PATH = '.copilot-deliver/coverage/coverage-summary.json';

type UnitTestDefaults = Omit<DetectedUnitTest, 'runner'>;

const UNIT_TEST_DEFAULTS: Readonly<Record<UnitTestRunner, UnitTestDefaults>> = {
  vitest: {
    reportFormat: 'jest-json',
    reportCommand: UNIT_REPORT_COMMAND.vitest,
    reportPath: JSON_UNIT_REPORT_PATH,
    coverageFormat: 'istanbul-json-summary',
    coverageReportPath: JSON_COVERAGE_REPORT_PATH,
    coverageThresholds: { ...DEFAULT_COVERAGE_THRESHOLDS },
  },
  jest: {
    reportFormat: 'jest-json',
    reportCommand: UNIT_REPORT_COMMAND.jest,
    reportPath: JSON_UNIT_REPORT_PATH,
    coverageFormat: 'istanbul-json-summary',
    coverageReportPath: JSON_COVERAGE_REPORT_PATH,
    coverageThresholds: { ...DEFAULT_COVERAGE_THRESHOLDS },
  },
  mocha: {
    reportFormat: 'junit',
    reportCommand: UNIT_REPORT_COMMAND.mocha,
    reportPath: JUNIT_UNIT_REPORT_PATH,
    coverageFormat: 'none',
    coverageThresholds: { ...DEFAULT_COVERAGE_THRESHOLDS },
  },
  node: {
    reportFormat: 'junit',
    reportCommand: UNIT_REPORT_COMMAND.node,
    reportPath: JUNIT_UNIT_REPORT_PATH,
    coverageFormat: 'none',
    coverageThresholds: { ...DEFAULT_COVERAGE_THRESHOLDS },
  },
  custom: {
    reportFormat: 'junit',
    coverageFormat: 'istanbul-json-summary',
    coverageThresholds: { ...DEFAULT_COVERAGE_THRESHOLDS },
  },
};

function buildDetectedUnitTest(runner: UnitTestRunner): DetectedUnitTest {
  const defaults = UNIT_TEST_DEFAULTS[runner];
  return {
    runner,
    reportFormat: defaults.reportFormat,
    ...(defaults.reportCommand !== undefined ? { reportCommand: defaults.reportCommand } : {}),
    ...(defaults.reportPath !== undefined ? { reportPath: defaults.reportPath } : {}),
    coverageFormat: defaults.coverageFormat,
    ...(defaults.coverageReportPath !== undefined
      ? { coverageReportPath: defaults.coverageReportPath }
      : {}),
    coverageThresholds: { ...defaults.coverageThresholds },
  };
}

/** Precise runner matching on the raw script body; null means "nothing recognizable". */
function detectRunnerFromScript(script: string): UnitTestRunner | null {
  const text = script.toLowerCase();
  if (/(?<![\w@/-])vitest(?![\w-])/.test(text)) {
    return 'vitest';
  }
  if (/(?<![\w@/-])jest(?![\w-])/.test(text)) {
    return 'jest';
  }
  if (/(?<![\w@/-])mocha(?![\w-])/.test(text)) {
    return 'mocha';
  }
  if (/node\s+--test\b/.test(text) || /node:test/.test(text) || /--test-reporter\b/.test(text)) {
    return 'node';
  }
  return null;
}

const UNIT_RUNNER_CONFIG_FILES: ReadonlyArray<{
  runner: UnitTestRunner;
  files: readonly string[];
  requiresTestSection: boolean;
}> = [
  {
    runner: 'vitest',
    files: [
      'vitest.config.ts',
      'vitest.config.mts',
      'vitest.config.cts',
      'vitest.config.js',
      'vitest.config.mjs',
      'vitest.config.cjs',
    ],
    requiresTestSection: false,
  },
  {
    runner: 'vitest',
    files: [
      'vite.config.ts',
      'vite.config.mts',
      'vite.config.cts',
      'vite.config.js',
      'vite.config.mjs',
      'vite.config.cjs',
    ],
    requiresTestSection: true,
  },
  {
    runner: 'jest',
    files: [
      'jest.config.ts',
      'jest.config.mts',
      'jest.config.cts',
      'jest.config.js',
      'jest.config.mjs',
      'jest.config.cjs',
      'jest.config.json',
    ],
    requiresTestSection: false,
  },
  {
    runner: 'mocha',
    files: [
      '.mocharc.json',
      '.mocharc.jsonc',
      '.mocharc.js',
      '.mocharc.cjs',
      '.mocharc.mjs',
      '.mocharc.yaml',
      '.mocharc.yml',
    ],
    requiresTestSection: false,
  },
];

const VITE_TEST_SECTION_PATTERN = /(?:^|[\s,{])test\s*:/m;

async function detectRunnerFromConfigFile(cwd: string): Promise<UnitTestRunner | null> {
  for (const candidate of UNIT_RUNNER_CONFIG_FILES) {
    for (const fileName of candidate.files) {
      const fullPath = path.join(cwd, fileName);
      if (!(await pathExists(fullPath))) {
        continue;
      }
      if (!candidate.requiresTestSection) {
        return candidate.runner;
      }
      let content: string;
      try {
        content = await readFile(fullPath, 'utf8');
      } catch {
        continue;
      }
      if (VITE_TEST_SECTION_PATTERN.test(content)) {
        return candidate.runner;
      }
    }
  }
  return null;
}

function detectRunnerFromDependencies(deps: ReadonlySet<string>): UnitTestRunner | null {
  if (deps.has('vitest')) {
    return 'vitest';
  }
  if (deps.has('jest')) {
    return 'jest';
  }
  if (deps.has('mocha')) {
    return 'mocha';
  }
  return null;
}

async function detectUnitTest(
  cwd: string,
  rootScripts: Record<string, string>,
  workspaceInfos: ReadonlyArray<{ relPath: string; scripts: Record<string, string> }>,
  allDeps: ReadonlySet<string>,
  warnings: string[],
): Promise<DetectedUnitTest> {
  const scriptBodies: string[] = [];
  for (const scriptName of ['test:unit', 'test'] as const) {
    const body = rootScripts[scriptName];
    if (typeof body === 'string' && body.trim().length > 0) {
      scriptBodies.push(body);
    }
  }
  for (const info of workspaceInfos) {
    for (const scriptName of ['test:unit', 'test'] as const) {
      const body = info.scripts[scriptName];
      if (typeof body === 'string' && body.trim().length > 0) {
        scriptBodies.push(body);
      }
    }
  }

  let runner: UnitTestRunner | null = null;
  for (const body of scriptBodies) {
    runner = detectRunnerFromScript(body);
    if (runner !== null) {
      break;
    }
  }
  if (runner === null) {
    runner = await detectRunnerFromConfigFile(cwd);
  }
  if (runner === null) {
    runner = detectRunnerFromDependencies(allDeps);
  }

  const resolved: UnitTestRunner = runner ?? 'custom';
  if (resolved === 'custom') {
    warnings.push(
      'Could not detect a known unit-test runner (vitest / jest / mocha / node --test). Set evidence.unit.reportFormat and evidence.unit.reportCommand in .copilot-deliver.json; JUnit XML is the most portable interchange format.',
    );
  }
  if (resolved === 'vitest' && !allDeps.has('@vitest/coverage-v8')) {
    warnings.push(
      'Vitest was detected, but @vitest/coverage-v8 is not a dependency; coverage evidence for logic acceptance criteria needs @vitest/coverage-v8.',
    );
  }

  return buildDetectedUnitTest(resolved);
}

export async function detectProject(
  cwd: string,
  overrideContractType?: ContractType,
): Promise<ProjectDetection> {
  const rootPkgPath = path.join(cwd, 'package.json');
  if (!(await pathExists(rootPkgPath))) {
    return {
      hasPackageJson: false,
      warnings: [...EMPTY_DIR_WARNINGS],
    };
  }

  const rootPkg = await readPackageJson(rootPkgPath);
  const packageManager = await detectPackageManager(cwd, rootPkg);
  const { monorepo, packages } = await detectWorkspaces(cwd, rootPkg);
  const rootScripts = extractStringRecord(rootPkg.scripts);
  const allDeps = collectDeps(rootPkg);
  const warnings: string[] = [];

  const workspaceInfos: Array<{ relPath: string; name?: string; scripts: Record<string, string> }> =
    [];
  for (const relPath of packages) {
    const wsPkgPath = path.join(cwd, relPath, 'package.json');
    try {
      const wsPkg = await readPackageJson(wsPkgPath);
      const wsDeps = collectDeps(wsPkg);
      for (const dep of wsDeps) {
        allDeps.add(dep);
      }
      workspaceInfos.push({
        relPath,
        name: typeof wsPkg.name === 'string' ? wsPkg.name : undefined,
        scripts: extractStringRecord(wsPkg.scripts),
      });
    } catch {
      // Skip unreadable workspace package manifests without mutating or failing detection.
    }
  }

  const commands: CommandsConfig = {};
  const scriptBodies: Partial<Record<keyof CommandsConfig, string>> = {};
  const slots: readonly CommandSlot[] = ['typecheck', 'lint', 'test', 'build', 'e2e', 'apiGen'];
  for (const slot of slots) {
    const rootScript = findMatchingScript(rootScripts, slot);
    if (rootScript !== null) {
      commands[slot] = formatPackageManagerCommand(packageManager, rootScript);
      const body = rootScripts[rootScript];
      if (body !== undefined) {
        scriptBodies[slot] = body;
      }
      continue;
    }

    const wsWithScript = workspaceInfos
      .filter((info) => findMatchingScript(info.scripts, slot) !== null)
      .map((info) => info.relPath);
    if (wsWithScript.length > 0) {
      warnings.push(
        `No root "${slot}" script found; detected "${slot}" script in workspace package(s): ${wsWithScript.join(', ')}. Configure root scripts explicitly if you want them in .copilot-deliver.json.`,
      );
    }
  }

  // Tool-present-but-off warnings
  if (allDeps.has('typescript') && !commands.typecheck) {
    warnings.push(
      'TypeScript is installed, but no root "typecheck" / "type-check" / "check-types" script was found.',
    );
  }
  if (allDeps.has('eslint') && !commands.lint) {
    warnings.push('ESLint is installed, but no root "lint" script was found.');
  }
  if (hasAnyDep(allDeps, ['vitest', 'jest']) && !commands.test) {
    warnings.push('A unit test runner (vitest/jest) is installed, but no root "test" script was found.');
  }
  if (allDeps.has('@playwright/test') && !commands.e2e) {
    warnings.push('@playwright/test is installed, but no root "test:e2e" / "e2e" script was found.');
  }
  if (
    hasAnyDep(allDeps, ['openapi-typescript', 'orval', '@graphql-codegen/cli']) &&
    !commands.apiGen
  ) {
    warnings.push(
      'An API codegen tool (openapi-typescript/orval/@graphql-codegen/cli) is installed, but no root "api:gen" / "openapi:gen" / "codegen" script was found.',
    );
  }

  const unitTest = await detectUnitTest(cwd, rootScripts, workspaceInfos, allDeps, warnings);

  // Contract detection
  const schemaPath = await firstExistingRelative(cwd, SCHEMA_CANDIDATES, false);
  const generatedDir = await firstExistingRelative(cwd, GENERATED_DIR_CANDIDATES, true);
  const manualEndpointsDir = await firstExistingRelative(cwd, MANUAL_ENDPOINTS_DIR_CANDIDATES, true);
  const hasSchemaGenTool =
    hasAnyDep(allDeps, ['openapi-typescript', 'orval']) || hasGraphqlCodegenDep(allDeps);
  const hasTypeSharedTool =
    hasAnyDep(allDeps, ['@trpc/server', '@trpc/client', '@trpc/react-query']) ||
    hasSharedWorkspacePackage(workspaceInfos);
  const hasManualContract = allDeps.has('msw') || manualEndpointsDir !== undefined;

  let contractType: ContractType;
  if (overrideContractType !== undefined) {
    contractType = overrideContractType;
  } else if (schemaPath !== undefined || hasSchemaGenTool) {
    contractType = 'generated-from-schema';
  } else if (hasTypeSharedTool) {
    contractType = 'type-shared';
  } else if (hasManualContract) {
    contractType = 'manual';
  } else {
    contractType = 'none';
  }

  const contract: ContractConfig = { type: contractType };
  if (contractType === 'generated-from-schema') {
    if (schemaPath !== undefined) {
      contract.schemaPath = schemaPath;
    }
    if (generatedDir !== undefined) {
      contract.generatedDir = generatedDir;
    }
    if (commands.apiGen !== undefined) {
      contract.apiGenCommand = commands.apiGen;
    }
  } else if (contractType === 'manual' && manualEndpointsDir !== undefined) {
    contract.manualEndpointsDir = manualEndpointsDir;
  }

  return {
    hasPackageJson: true,
    packageManager,
    monorepo,
    workspacePackages: packages,
    commands,
    scriptBodies,
    contract,
    unitTest,
    warnings,
  };
}
