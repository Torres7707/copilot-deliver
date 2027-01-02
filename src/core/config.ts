import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ConfigError } from './errors.js';

export const DEFAULT_CONFIG_FILENAME = '.copilot-deliver.json';

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  '.copilot-deliver.json',
  'scripts/verify.sh',
  '.github/hooks/',
  '.github/',
  'schemas/',
  'tests/e2e/',
  'eslint.config.*',
  'tsconfig*.json',
  '.eslintrc*',
  'playwright.config.*',
  'vitest.config.*',
];

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VIEWPORT_PATTERN = /^\d+x\d+$/;

function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const year = Number.parseInt(parts[0] ?? '', 10);
  const month = Number.parseInt(parts[1] ?? '', 10);
  const day = Number.parseInt(parts[2] ?? '', 10);
  if (Number.isNaN(year) || Number.isNaN(month) || Number.isNaN(day)) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export const PackageManagerSchema = z.enum(['pnpm', 'npm', 'yarn', 'bun']);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

export const ContractTypeSchema = z.enum([
  'generated-from-schema',
  'type-shared',
  'manual',
  'none',
]);
export type ContractType = z.infer<typeof ContractTypeSchema>;

export const WaiverSchema = z.object({
  id: z.string().trim().min(1),
  rule: z.string().trim().min(1),
  target: z.string().trim().min(1).optional(),
  reason: z.string().trim().min(1),
  until: z
    .string()
    .regex(ISO_DATE_PATTERN, 'Expected YYYY-MM-DD date format')
    .refine(isValidIsoCalendarDate, 'Expected a valid calendar date (YYYY-MM-DD)'),
  approvedBy: z.string().trim().min(1).optional(),
});
export type Waiver = z.infer<typeof WaiverSchema>;

export const ContractConfigSchema = z.object({
  type: ContractTypeSchema.default('none'),
  schemaPath: z.string().min(1).optional(),
  generatedDir: z.string().min(1).optional(),
  apiGenCommand: z.string().min(1).optional(),
  manualEndpointsDir: z.string().min(1).optional(),
});
export type ContractConfig = z.infer<typeof ContractConfigSchema>;

export const CommandsConfigSchema = z.object({
  typecheck: z.string().min(1).optional(),
  lint: z.string().min(1).optional(),
  test: z.string().min(1).optional(),
  build: z.string().min(1).optional(),
  e2e: z.string().min(1).optional(),
  apiGen: z.string().min(1).optional(),
  verify: z.string().min(1).optional(),
});
export type CommandsConfig = z.infer<typeof CommandsConfigSchema>;

export const RunnerRuntimeSchema = z.enum(['local', 'github-actions']);
export type RunnerRuntime = z.infer<typeof RunnerRuntimeSchema>;

export const DriverTypeSchema = z.enum(['vscode-agent', 'copilot-cli', 'mock']);
export type DriverType = z.infer<typeof DriverTypeSchema>;

export const DEFAULT_VSCODE_RUNNER_CONFIG = {
  executable: 'code',
  reuseWindow: true,
  stageTimeoutSeconds: 600,
  pollIntervalMs: 250,
  heartbeatIntervalMs: 5000,
};

export const VsCodeRunnerConfigSchema = z.object({
  executable: z.string().min(1).default(DEFAULT_VSCODE_RUNNER_CONFIG.executable),
  profile: z.string().min(1).optional(),
  reuseWindow: z.boolean().default(DEFAULT_VSCODE_RUNNER_CONFIG.reuseWindow),
  stageTimeoutSeconds: z
    .number()
    .int()
    .min(1)
    .default(DEFAULT_VSCODE_RUNNER_CONFIG.stageTimeoutSeconds),
  pollIntervalMs: z
    .number()
    .int()
    .min(10)
    .default(DEFAULT_VSCODE_RUNNER_CONFIG.pollIntervalMs),
  heartbeatIntervalMs: z
    .number()
    .int()
    .min(100)
    .default(DEFAULT_VSCODE_RUNNER_CONFIG.heartbeatIntervalMs),
});
export type VsCodeRunnerConfig = z.infer<typeof VsCodeRunnerConfigSchema>;

export const DEFAULT_RUNNER_CONFIG = {
  worktreeDir: '.copilot-deliver/worktrees',
  stateDir: '.copilot-deliver/state',
  branchPrefix: 'deliver/',
  maxRepairRounds: 3,
  // No model id is shipped by default: the available model catalog differs per user,
  // provider and subscription. Mode 1 (pure VS Code Agent UI) needs no model at all, and the
  // headless runner requires both models to be configured explicitly.
  implementerModel: '',
  verifierModel: '',
  issueLabel: 'ready-for-ai',
  pollIntervalSeconds: 60,
  runtime: 'local' as const,
  driver: 'vscode-agent' as const,
  vscode: { ...DEFAULT_VSCODE_RUNNER_CONFIG },
};

export const RunnerConfigSchema = z.object({
  worktreeDir: z.string().min(1).default(DEFAULT_RUNNER_CONFIG.worktreeDir),
  stateDir: z.string().min(1).default(DEFAULT_RUNNER_CONFIG.stateDir),
  branchPrefix: z.string().min(1).default(DEFAULT_RUNNER_CONFIG.branchPrefix),
  maxRepairRounds: z.number().int().min(1).max(10).default(DEFAULT_RUNNER_CONFIG.maxRepairRounds),
  implementerModel: z.string().default(DEFAULT_RUNNER_CONFIG.implementerModel),
  verifierModel: z.string().default(DEFAULT_RUNNER_CONFIG.verifierModel),
  issueLabel: z.string().min(1).default(DEFAULT_RUNNER_CONFIG.issueLabel),
  pollIntervalSeconds: z
    .number()
    .int()
    .min(1)
    .default(DEFAULT_RUNNER_CONFIG.pollIntervalSeconds),
  runtime: RunnerRuntimeSchema.default(DEFAULT_RUNNER_CONFIG.runtime),
  driver: DriverTypeSchema.default(DEFAULT_RUNNER_CONFIG.driver),
  allowedAnswerAuthors: z.array(z.string().trim().min(1)).optional(),
  vscode: VsCodeRunnerConfigSchema.default(() => ({ ...DEFAULT_VSCODE_RUNNER_CONFIG })),
});
export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;

export const DEFAULT_EVIDENCE_CONFIG = {
  outputDir: '.copilot-deliver/evidence',
  viewports: ['1440x900', '390x844'],
  requireAxe: true,
};

export const UnitTestRunnerSchema = z.enum(['vitest', 'jest', 'mocha', 'node', 'custom']);
export type UnitTestRunner = z.infer<typeof UnitTestRunnerSchema>;

export const UnitReportFormatSchema = z.enum(['jest-json', 'junit', 'tap', 'custom']);
export type UnitReportFormat = z.infer<typeof UnitReportFormatSchema>;

export const UnitCoverageFormatSchema = z.enum([
  'istanbul-json-summary',
  'lcov',
  'none',
  'custom',
]);
export type UnitCoverageFormat = z.infer<typeof UnitCoverageFormatSchema>;

export const DEFAULT_COVERAGE_THRESHOLDS = { lines: 80, branches: 75 } as const;

export const UnitEvidenceConfigSchema = z.object({
  runner: UnitTestRunnerSchema.default('custom'),
  reportFormat: UnitReportFormatSchema.default('jest-json'),
  reportCommand: z.string().min(1).optional(),
  reportPath: z.string().min(1).optional(),
  coverageFormat: UnitCoverageFormatSchema.default('istanbul-json-summary'),
  coverageReportPath: z.string().min(1).optional(),
  coverageThresholds: z
    .object({
      lines: z.number().min(0).max(100).default(DEFAULT_COVERAGE_THRESHOLDS.lines),
      branches: z.number().min(0).max(100).default(DEFAULT_COVERAGE_THRESHOLDS.branches),
    })
    .default(() => ({ ...DEFAULT_COVERAGE_THRESHOLDS })),
  defaultSourceFiles: z.array(z.string().min(1)).default([]),
});
export type UnitEvidenceConfig = z.infer<typeof UnitEvidenceConfigSchema>;

export const EvidenceConfigSchema = z.object({
  outputDir: z.string().min(1).default(DEFAULT_EVIDENCE_CONFIG.outputDir),
  viewports: z
    .array(z.string().regex(VIEWPORT_PATTERN, 'Expected viewport format WIDTHxHEIGHT'))
    .min(1)
    .default(() => [...DEFAULT_EVIDENCE_CONFIG.viewports]),
  requireAxe: z.boolean().default(DEFAULT_EVIDENCE_CONFIG.requireAxe),
  playwrightReportPath: z.string().min(1).optional(),
  axeReportPath: z.string().min(1).optional(),
  unit: UnitEvidenceConfigSchema.default(
    (): z.input<typeof UnitEvidenceConfigSchema> => ({
      runner: 'custom',
      reportFormat: 'jest-json',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: { ...DEFAULT_COVERAGE_THRESHOLDS },
      defaultSourceFiles: [],
    }),
  ),
});
export type EvidenceConfig = z.infer<typeof EvidenceConfigSchema>;

export const WorkspaceConfigSchema = z.object({
  root: z.string().min(1).optional(),
  packageManager: PackageManagerSchema.optional(),
  monorepo: z.boolean().optional(),
  packages: z.array(z.string().min(1)).optional(),
});
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

export const DeliverModeSchema = z.enum(['enforce', 'observe']);
export type DeliverMode = z.infer<typeof DeliverModeSchema>;

export const UiConfigSchema = z
  .object({
    requireTrustedApproval: z.boolean().default(false),
  })
  .strict()
  .default(() => ({ requireTrustedApproval: false }));
export type UiConfig = z.infer<typeof UiConfigSchema>;

export const DeliverConfigSchema = z.object({
  $schema: z.string().min(1).optional(),
  version: z.literal(1).default(1),
  mode: DeliverModeSchema.default('enforce'),
  protectedPaths: z
    .array(z.string().min(1))
    .default(() => [...DEFAULT_PROTECTED_PATHS]),
  commands: CommandsConfigSchema.default(() => ({})),
  contract: ContractConfigSchema.default(() => ({ type: 'none' as const })),
  runner: RunnerConfigSchema.default(() => ({
    ...DEFAULT_RUNNER_CONFIG,
    vscode: { ...DEFAULT_VSCODE_RUNNER_CONFIG },
  })),
  evidence: EvidenceConfigSchema.default(() => ({
    outputDir: DEFAULT_EVIDENCE_CONFIG.outputDir,
    viewports: [...DEFAULT_EVIDENCE_CONFIG.viewports],
    requireAxe: DEFAULT_EVIDENCE_CONFIG.requireAxe,
  })),
  workspace: WorkspaceConfigSchema.optional(),
  ui: UiConfigSchema,
  waivers: z.array(WaiverSchema).default(() => []),
});
export type DeliverConfig = z.infer<typeof DeliverConfigSchema>;
export type DeliverConfigInput = z.input<typeof DeliverConfigSchema>;

export function createDefaultConfig(overrides?: DeliverConfigInput): DeliverConfig {
  const result = DeliverConfigSchema.safeParse(overrides ?? {});
  if (!result.success) {
    throw new ConfigError('Invalid copilot-deliver configuration overrides', {
      issues: result.error.issues,
    });
  }
  return result.data;
}

export function parseConfigJson(raw: string, source = DEFAULT_CONFIG_FILENAME): DeliverConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Failed to parse JSON in ${source}: ${message}`, { source }, { cause: err });
  }

  const result = DeliverConfigSchema.safeParse(parsed);
  if (!result.success) {
    const summary = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid configuration in ${source}: ${summary}`, {
      source,
      issues: result.error.issues,
    });
  }
  return result.data;
}

export async function loadConfig(
  cwd: string,
  filePath?: string,
): Promise<DeliverConfig> {
  const resolvedPath = filePath
    ? path.resolve(cwd, filePath)
    : path.resolve(cwd, DEFAULT_CONFIG_FILENAME);

  let raw: string;
  try {
    raw = await readFile(resolvedPath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Unable to read configuration file at ${resolvedPath}: ${message}`,
      { path: resolvedPath },
      { cause: err },
    );
  }

  return parseConfigJson(raw, resolvedPath);
}

export function serializeConfig(config: DeliverConfigInput): string {
  const validated = DeliverConfigSchema.safeParse(config);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Cannot serialize invalid configuration: ${summary}`, {
      issues: validated.error.issues,
    });
  }
  return `${JSON.stringify(validated.data, null, 2)}\n`;
}
