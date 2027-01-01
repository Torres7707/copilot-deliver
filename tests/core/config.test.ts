import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_COVERAGE_THRESHOLDS,
  DEFAULT_PROTECTED_PATHS,
  UnitCoverageFormatSchema,
  UnitEvidenceConfigSchema,
  UnitReportFormatSchema,
  UnitTestRunnerSchema,
  createDefaultConfig,
  loadConfig,
  parseConfigJson,
  serializeConfig,
} from '../../src/core/config.js';
import { ConfigError } from '../../src/core/errors.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('config', () => {
  it('creates valid defaults with expected protected paths and runner settings', () => {
    const config = createDefaultConfig();

    expect(config.version).toBe(1);
    expect(config.mode).toBe('enforce');
    expect(config.protectedPaths).toEqual([...DEFAULT_PROTECTED_PATHS]);
    expect(config.contract.type).toBe('none');
    expect(config.runner.worktreeDir).toBe('.copilot-deliver/worktrees');
    expect(config.runner.stateDir).toBe('.copilot-deliver/state');
    expect(config.runner.branchPrefix).toBe('deliver/');
    expect(config.runner.maxRepairRounds).toBe(3);
    // No model id is shipped by default: the available catalog differs per user and provider.
    expect(config.runner.implementerModel).toBe('');
    expect(config.runner.verifierModel).toBe('');
    expect(config.runner.issueLabel).toBe('ready-for-ai');
    expect(config.runner.pollIntervalSeconds).toBe(60);
    expect(config.runner.runtime).toBe('local');
    expect(config.runner.driver).toBe('vscode-agent');
    expect(config.runner.vscode).toEqual({
      executable: 'code',
      reuseWindow: true,
      stageTimeoutSeconds: 600,
      pollIntervalMs: 250,
      heartbeatIntervalMs: 5000,
    });
    expect(config.protectedPaths).toContain('.github/hooks/');
    expect(config.evidence.viewports).toEqual(['1440x900', '390x844']);
    expect(config.evidence.requireAxe).toBe(true);
    expect(config.waivers).toEqual([]);
  });

  it('fills sibling defaults when nested partial overrides are provided', () => {
    const config = parseConfigJson(
      JSON.stringify({
        mode: 'observe',
        runner: { maxRepairRounds: 5 },
        evidence: { requireAxe: false },
      }),
    );

    expect(config.mode).toBe('observe');
    expect(config.runner.maxRepairRounds).toBe(5);
    expect(config.runner.branchPrefix).toBe('deliver/');
    expect(config.runner.pollIntervalSeconds).toBe(60);
    expect(config.evidence.requireAxe).toBe(false);
    expect(config.evidence.viewports).toEqual(['1440x900', '390x844']);
  });

  it('rejects waivers with invalid until format, invalid calendar date, or blank reason', () => {
    const baseWaiver = {
      id: 'w-1',
      rule: 'protected-path',
      reason: 'Temporary migration window',
      until: '2027-01-15',
    };

    expect(() =>
      parseConfigJson(JSON.stringify({ waivers: [{ ...baseWaiver, until: '2027/01/15' }] })),
    ).toThrow(ConfigError);

    expect(() =>
      parseConfigJson(JSON.stringify({ waivers: [{ ...baseWaiver, until: '2027-02-30' }] })),
    ).toThrow(ConfigError);

    expect(() =>
      parseConfigJson(JSON.stringify({ waivers: [{ ...baseWaiver, reason: '   ' }] })),
    ).toThrow(ConfigError);

    expect(() =>
      parseConfigJson(JSON.stringify({ version: 2 })),
    ).toThrow(ConfigError);

    expect(() =>
      parseConfigJson(JSON.stringify({ evidence: { viewports: ['desktop'] } })),
    ).toThrow(ConfigError);
  });

  it('accepts valid time-bounded waivers and roundtrips through serialize/parse', () => {
    const original = createDefaultConfig({
      mode: 'enforce',
      contract: {
        type: 'generated-from-schema',
        schemaPath: 'schemas/openapi.yaml',
        generatedDir: 'src/api/generated',
      },
      workspace: {
        packageManager: 'pnpm',
        monorepo: true,
        packages: ['apps/web', 'packages/ui'],
      },
      waivers: [
        {
          id: 'waive-legacy-e2e',
          rule: 'missing-e2e',
          target: 'packages/ui',
          reason: 'Component library covered by visual stories until Q1 migration',
          until: '2027-03-31',
          approvedBy: 'maintainer',
        },
      ],
    });

    const serialized = serializeConfig(original);
    expect(serialized.endsWith('\n')).toBe(true);
    expect(parseConfigJson(serialized)).toEqual(original);
  });

  it('loads configuration from disk and raises ConfigError when missing or malformed', async () => {
    const dir = await makeTempDir();
    await expect(loadConfig(dir)).rejects.toBeInstanceOf(ConfigError);

    const configPath = path.join(dir, DEFAULT_CONFIG_FILENAME);
    await writeFile(configPath, '{ not valid json', 'utf8');
    await expect(loadConfig(dir)).rejects.toBeInstanceOf(ConfigError);

    const expected = createDefaultConfig({
      commands: { typecheck: 'pnpm typecheck', test: 'pnpm test' },
    });
    await writeFile(configPath, serializeConfig(expected), 'utf8');
    const loaded = await loadConfig(dir);
    expect(loaded).toEqual(expected);

    const customPath = path.join(dir, 'custom.json');
    await writeFile(customPath, serializeConfig(createDefaultConfig({ mode: 'observe' })), 'utf8');
    const customLoaded = await loadConfig(dir, 'custom.json');
    expect(customLoaded.mode).toBe('observe');
  });
});

describe('config: evidence.unit', () => {
  it('defaults the unit evidence block for configs that do not declare one', () => {
    const config = parseConfigJson(JSON.stringify({ evidence: { requireAxe: false } }));

    expect(config.evidence.unit).toEqual({
      runner: 'custom',
      reportFormat: 'jest-json',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: { lines: 80, branches: 75 },
      defaultSourceFiles: [],
    });
    expect(DEFAULT_COVERAGE_THRESHOLDS).toEqual({ lines: 80, branches: 75 });
    expect(config.evidence.requireAxe).toBe(false);
    expect(config.evidence.viewports).toEqual(['1440x900', '390x844']);
  });

  it('fills the unit defaults when only part of the unit block is provided', () => {
    const config = parseConfigJson(JSON.stringify({ evidence: { unit: { runner: 'vitest' } } }));

    expect(config.evidence.unit.runner).toBe('vitest');
    expect(config.evidence.unit.reportFormat).toBe('jest-json');
    expect(config.evidence.unit.coverageFormat).toBe('istanbul-json-summary');
    expect(config.evidence.unit.coverageThresholds).toEqual({ lines: 80, branches: 75 });
    expect(config.evidence.unit.defaultSourceFiles).toEqual([]);
  });

  it('accepts a fully specified unit evidence block', () => {
    const config = parseConfigJson(
      JSON.stringify({
        evidence: {
          unit: {
            runner: 'vitest',
            reportFormat: 'jest-json',
            reportCommand: 'vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json',
            reportPath: '.copilot-deliver/unit-results.json',
            coverageFormat: 'istanbul-json-summary',
            coverageReportPath: '.copilot-deliver/coverage/coverage-summary.json',
            coverageThresholds: { lines: 90, branches: 70 },
            defaultSourceFiles: ['src/money.ts'],
          },
        },
      }),
    );

    expect(config.evidence.unit).toEqual({
      runner: 'vitest',
      reportFormat: 'jest-json',
      reportCommand: 'vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json',
      reportPath: '.copilot-deliver/unit-results.json',
      coverageFormat: 'istanbul-json-summary',
      coverageReportPath: '.copilot-deliver/coverage/coverage-summary.json',
      coverageThresholds: { lines: 90, branches: 70 },
      defaultSourceFiles: ['src/money.ts'],
    });
  });

  it('fills a missing coverage threshold and rejects invalid unit values', () => {
    const config = parseConfigJson(
      JSON.stringify({ evidence: { unit: { coverageThresholds: { lines: 95 } } } }),
    );
    expect(config.evidence.unit.coverageThresholds).toEqual({ lines: 95, branches: 75 });

    expect(() =>
      parseConfigJson(JSON.stringify({ evidence: { unit: { runner: 'pytest' } } })),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfigJson(JSON.stringify({ evidence: { unit: { reportFormat: 'xml' } } })),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfigJson(JSON.stringify({ evidence: { unit: { coverageFormat: 'html' } } })),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfigJson(
        JSON.stringify({ evidence: { unit: { coverageThresholds: { lines: 120 } } } }),
      ),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfigJson(
        JSON.stringify({ evidence: { unit: { coverageThresholds: { branches: -1 } } } }),
      ),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfigJson(JSON.stringify({ evidence: { unit: { reportCommand: '' } } })),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfigJson(JSON.stringify({ evidence: { unit: { defaultSourceFiles: [''] } } })),
    ).toThrow(ConfigError);
  });

  it('supports a custom runner with a machine-readable report format', () => {
    const config = parseConfigJson(
      JSON.stringify({
        evidence: { unit: { runner: 'custom', reportFormat: 'junit', coverageFormat: 'none' } },
      }),
    );

    expect(config.evidence.unit.runner).toBe('custom');
    expect(config.evidence.unit.reportFormat).toBe('junit');
    expect(config.evidence.unit.coverageFormat).toBe('none');
  });

  it('exposes the unit schemas and their accepted values', () => {
    expect(UnitTestRunnerSchema.options).toEqual(['vitest', 'jest', 'mocha', 'node', 'custom']);
    expect(UnitReportFormatSchema.options).toEqual(['jest-json', 'junit', 'tap', 'custom']);
    expect(UnitCoverageFormatSchema.options).toEqual([
      'istanbul-json-summary',
      'lcov',
      'none',
      'custom',
    ]);
    expect(UnitEvidenceConfigSchema.parse({})).toEqual({
      runner: 'custom',
      reportFormat: 'jest-json',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: { lines: 80, branches: 75 },
      defaultSourceFiles: [],
    });
  });
});

describe('config: runner models', () => {
  it('parses configurations with and without the runner model fields', () => {
    const withoutModels = parseConfigJson(JSON.stringify({ version: 1 }));
    expect(withoutModels.runner.implementerModel).toBe('');
    expect(withoutModels.runner.verifierModel).toBe('');

    const withModels = parseConfigJson(
      JSON.stringify({
        version: 1,
        runner: {
          implementerModel: 'local-implementer-model',
          verifierModel: 'local-verifier-model',
        },
      }),
    );
    expect(withModels.runner.implementerModel).toBe('local-implementer-model');
    expect(withModels.runner.verifierModel).toBe('local-verifier-model');

    // An explicit empty string is accepted too: it means "not configured yet".
    const explicitEmpty = parseConfigJson(
      JSON.stringify({ version: 1, runner: { implementerModel: '', verifierModel: '' } }),
    );
    expect(explicitEmpty.runner.implementerModel).toBe('');
    expect(explicitEmpty.runner.verifierModel).toBe('');
  });
});

describe('config: ui.requireTrustedApproval extension', () => {
  it('stays backward compatible with legacy configs and parses the strict approval flag', () => {
    const legacy = parseConfigJson(JSON.stringify({ version: 1, mode: 'enforce' }));
    expect(legacy.ui.requireTrustedApproval).toBe(false);

    const strict = parseConfigJson(
      JSON.stringify({ version: 1, ui: { requireTrustedApproval: true } }),
    );
    expect(strict.ui.requireTrustedApproval).toBe(true);
    expect(strict.mode).toBe('enforce');

    expect(() =>
      parseConfigJson(JSON.stringify({ ui: { requireTrustedApproval: 'yes' } })),
    ).toThrow(ConfigError);
    expect(() =>
      parseConfigJson(JSON.stringify({ ui: { requireTrustedApproval: true, other: 1 } })),
    ).toThrow(ConfigError);
  });
});
