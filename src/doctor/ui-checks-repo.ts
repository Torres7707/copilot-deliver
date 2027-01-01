import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG_FILENAME, type DeliverConfig, loadConfig, parseConfigJson } from '../core/config.js';
import { isEnoentError } from './checks-env.js';
import type { UiPreflightCheck } from './ui.js';
import {
  DEFAULT_PLAYWRIGHT_REPORT_PATH,
  errorMessage,
  fileExists,
  isPlainRecord,
} from './ui-checks-common.js';

const TEST_CONFIG_CANDIDATES = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
  'playwright.config.mts',
  'playwright.config.cts',
  'vitest.config.ts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
  'vitest.config.mts',
  'vitest.config.cts',
  'jest.config.ts',
  'jest.config.js',
  'jest.config.mjs',
  'jest.config.cjs',
  'jest.config.json',
] as const;

const GRILL_SPEC_ASSET_CANDIDATES = [
  '.github/skills/grill-spec/SKILL.md',
  '.github/prompts/grill-spec.prompt.md',
] as const;

export async function checkUiReportAdapter(cwd: string): Promise<UiPreflightCheck> {
  const fullPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  const base = {
    id: 'ui-report-adapter',
    category: 'report_adapter' as const,
    name: `UI evidence report config (${DEFAULT_CONFIG_FILENAME})`,
    blocking: true,
  };
  let raw: string;
  try {
    raw = await readFile(fullPath, 'utf8');
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        ...base,
        status: 'warn',
        summary: `Missing report config: ${DEFAULT_CONFIG_FILENAME} not found.`,
        remediation: `Run \`copilot-deliver init\` or add ${DEFAULT_CONFIG_FILENAME} with an evidence block (outputDir, viewports, requireAxe, report paths).`,
        downgrade:
          'Without report config UI evidence cannot be bound; configure it before delivery instead of claiming evidence.',
        details: { path: DEFAULT_CONFIG_FILENAME, exists: false, hasEvidenceConfig: false },
      };
    }
    const message = errorMessage(err);
    return {
      ...base,
      status: 'fail',
      summary: `Unable to read ${DEFAULT_CONFIG_FILENAME}: ${message}`,
      remediation: `Ensure ${DEFAULT_CONFIG_FILENAME} is readable and valid.`,
      downgrade: 'Do not bypass report config; fix it before delivery.',
      details: {
        path: DEFAULT_CONFIG_FILENAME,
        exists: true,
        hasEvidenceConfig: false,
        error: message,
      },
    };
  }

  let config: DeliverConfig;
  try {
    config = parseConfigJson(raw, DEFAULT_CONFIG_FILENAME);
  } catch (err) {
    const message = errorMessage(err);
    return {
      ...base,
      status: 'fail',
      summary: `Invalid report config in ${DEFAULT_CONFIG_FILENAME}: ${message}`,
      remediation: `Fix JSON/schema errors in ${DEFAULT_CONFIG_FILENAME}; run \`copilot-deliver init\` for a valid baseline.`,
      downgrade: 'Do not bypass report config; fix config before delivery.',
      details: {
        path: DEFAULT_CONFIG_FILENAME,
        exists: true,
        hasEvidenceConfig: false,
        error: message,
      },
    };
  }

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(raw);
  } catch {
    rawParsed = null;
  }
  const hasEvidenceConfig = isPlainRecord(rawParsed) && isPlainRecord(rawParsed.evidence);
  const playwrightReportPath =
    config.evidence.playwrightReportPath ?? DEFAULT_PLAYWRIGHT_REPORT_PATH;
  const details: Record<string, unknown> = {
    path: DEFAULT_CONFIG_FILENAME,
    exists: true,
    hasEvidenceConfig,
    outputDir: config.evidence.outputDir,
    viewports: config.evidence.viewports,
    requireAxe: config.evidence.requireAxe,
    playwrightReportPath,
    playwrightReportPathConfigured: config.evidence.playwrightReportPath !== undefined,
    axeReportPath: config.evidence.axeReportPath ?? null,
    axeReportPathConfigured: config.evidence.axeReportPath !== undefined,
    unitReportCommand: config.evidence.unit.reportCommand ?? null,
    unitReportFormat: config.evidence.unit.reportFormat,
    coverageFormat: config.evidence.unit.coverageFormat,
  };

  if (!hasEvidenceConfig) {
    return {
      ...base,
      status: 'warn',
      summary: `Missing report config: evidence block is not configured in ${DEFAULT_CONFIG_FILENAME}.`,
      remediation: `Add an evidence block (outputDir, viewports, requireAxe, report paths) or run \`copilot-deliver init\`.`,
      downgrade:
        'Without an evidence block reports cannot be bound per round; configure it instead of fabricating evidence.',
      details,
    };
  }

  return {
    ...base,
    status: 'pass',
    summary: `Report config present (viewports=${config.evidence.viewports.join(', ')}, requireAxe=${config.evidence.requireAxe}, playwrightReport=${playwrightReportPath}).`,
    details,
  };
}

interface PackageInfo {
  exists: boolean;
  scripts: Record<string, unknown>;
  dependencyNames: string[];
  error?: string;
}

async function readPackageInfo(cwd: string): Promise<PackageInfo> {
  const fullPath = path.join(cwd, 'package.json');
  let raw: string;
  try {
    raw = await readFile(fullPath, 'utf8');
  } catch (err) {
    if (isEnoentError(err)) {
      return { exists: false, scripts: {}, dependencyNames: [] };
    }
    return { exists: false, scripts: {}, dependencyNames: [], error: errorMessage(err) };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      return {
        exists: true,
        scripts: {},
        dependencyNames: [],
        error: 'package.json is not a JSON object',
      };
    }
    const scripts = isPlainRecord(parsed.scripts) ? parsed.scripts : {};
    const dependencyNames: string[] = [];
    for (const key of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ]) {
      const block = parsed[key];
      if (isPlainRecord(block)) {
        dependencyNames.push(...Object.keys(block));
      }
    }
    return { exists: true, scripts, dependencyNames };
  } catch (err) {
    return { exists: true, scripts: {}, dependencyNames: [], error: errorMessage(err) };
  }
}

export async function checkUiTests(cwd: string): Promise<UiPreflightCheck> {
  const packageInfo = await readPackageInfo(cwd);
  let config: DeliverConfig | null = null;
  try {
    config = await loadConfig(cwd);
  } catch {
    config = null;
  }
  const testConfigFiles: string[] = [];
  for (const candidate of TEST_CONFIG_CANDIDATES) {
    if (await fileExists(path.join(cwd, candidate))) {
      testConfigFiles.push(candidate);
    }
  }
  const packageTestScript = packageInfo.scripts.test;
  const configTestCommand = config?.commands.test;
  const hasTestScript =
    (typeof packageTestScript === 'string' && packageTestScript.trim().length > 0) ||
    (typeof configTestCommand === 'string' && configTestCommand.trim().length > 0);
  const unitReportCommand = config?.evidence.unit.reportCommand;
  const hasUnitReportCommand =
    typeof unitReportCommand === 'string' && unitReportCommand.trim().length > 0;
  const hasPlaywrightDependency =
    packageInfo.dependencyNames.includes('@playwright/test') ||
    packageInfo.dependencyNames.includes('playwright');
  const details: Record<string, unknown> = {
    path: 'package.json',
    packageJsonExists: packageInfo.exists,
    hasTestScript,
    hasUnitReportCommand,
    hasPlaywrightDependency,
    testConfigFiles,
    ...(packageInfo.error !== undefined ? { error: packageInfo.error } : {}),
  };
  const base = {
    id: 'ui-tests',
    category: 'tests' as const,
    name: 'UI test and report tooling',
    blocking: false,
  };
  if (hasTestScript || hasUnitReportCommand || testConfigFiles.length > 0) {
    return {
      ...base,
      status: 'pass',
      summary: hasPlaywrightDependency
        ? 'Test setup detected (test script/config/unit report) and @playwright/test is listed in package.json.'
        : 'Test setup detected, but @playwright/test is not listed in package.json; UI AC evidence needs the Playwright reporter.',
      ...(hasPlaywrightDependency
        ? {}
        : {
            downgrade:
              'Logic-only ACs can proceed; UI ACs stay unverified until @playwright/test and the Playwright reporter are installed.',
          }),
      details,
    };
  }
  return {
    ...base,
    status: 'warn',
    summary:
      'No test runner or report command configured (package.json scripts.test, commands.test, evidence.unit.reportCommand, or a test config file).',
    remediation:
      'Configure a test runner and machine-readable report (package.json scripts.test, commands.test, or evidence.unit.reportCommand) before Stage 1.',
    downgrade:
      'Only Stage 0 can proceed; do not claim AC evidence until tests and report config exist.',
    details,
  };
}

export async function checkUiGrillSpecAsset(cwd: string): Promise<UiPreflightCheck> {
  const found: string[] = [];
  for (const candidate of GRILL_SPEC_ASSET_CANDIDATES) {
    if (await fileExists(path.join(cwd, candidate))) {
      found.push(candidate);
    }
  }
  const base = {
    id: 'ui-grill-spec',
    category: 'static_assets' as const,
    name: 'Optional grill-spec asset (v0.2.0)',
    blocking: false,
  };
  if (found.length > 0) {
    return {
      ...base,
      status: 'pass',
      summary: `New v0.2.0 grill-spec asset present (${found[0]}).`,
      details: {
        candidates: [...GRILL_SPEC_ASSET_CANDIDATES],
        present: true,
        foundPath: found[0],
      },
    };
  }
  return {
    ...base,
    status: 'warn',
    summary:
      'New v0.2.0 grill-spec asset not found; existing projects can upgrade to add /grill-spec.',
    remediation:
      'Upgrade the project assets (for example with the v0.2.0 init or upgrade flow) to add the optional grill-spec skill; legacy explicit /deliver <path> remains available.',
    downgrade:
      'Continue using legacy explicit spec paths; /grill-spec remains unavailable until the asset is added.',
    details: {
      candidates: [...GRILL_SPEC_ASSET_CANDIDATES],
      present: false,
      foundPath: null,
    },
  };
}
