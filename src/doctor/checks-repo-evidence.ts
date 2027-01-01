import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CONFIG_FILENAME,
  type DeliverConfig,
  loadConfig,
  parseConfigJson,
  type UnitEvidenceConfig,
} from '../core/config.js';
import { isEnoentError } from './checks-env.js';
import type { DoctorCheckItem } from './types.js';

async function checkFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

const SUPPORTED_UNIT_RUNNERS: ReadonlySet<string> = new Set(['vitest', 'jest', 'mocha', 'node']);
const PARSEABLE_UNIT_REPORT_FORMATS: ReadonlySet<string> = new Set(['jest-json', 'junit', 'tap']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function checkUnitEvidence(cwd: string): Promise<DoctorCheckItem> {
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        id: 'unit-evidence',
        name: 'Unit-test evidence (evidence.unit)',
        status: 'skip',
        summary: `Skipped: no ${DEFAULT_CONFIG_FILENAME} in the project`,
        remediation:
          'Run `copilot-deliver init` to create .copilot-deliver.json with an evidence.unit block.',
        details: { path: DEFAULT_CONFIG_FILENAME, exists: false },
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'unit-evidence',
      name: 'Unit-test evidence (evidence.unit)',
      status: 'warn',
      summary: `Unable to read ${DEFAULT_CONFIG_FILENAME}: ${message}`,
      remediation: `Ensure ${DEFAULT_CONFIG_FILENAME} is readable, then configure evidence.unit.reportCommand, evidence.unit.reportFormat, evidence.unit.coverageFormat, and evidence.unit.coverageThresholds.`,
      details: { path: DEFAULT_CONFIG_FILENAME, error: message },
    };
  }

  const remediation =
    'Set evidence.unit.reportCommand, evidence.unit.reportFormat, evidence.unit.coverageFormat, and evidence.unit.coverageThresholds in .copilot-deliver.json (any runner works as long as reportFormat is machine-parseable; runner: "custom" with reportFormat: "junit" is a valid combination).';

  // Parse through the schema so the documented defaults apply: a configuration without an explicit
  // evidence.unit block still resolves to the default block, and that block is what the evidence
  // command will use.
  let unit: UnitEvidenceConfig;
  let hasUnitBlock = false;
  try {
    const config = parseConfigJson(raw, configPath);
    unit = config.evidence.unit;
    const parsedJson = JSON.parse(raw) as { evidence?: { unit?: unknown } };
    hasUnitBlock = isPlainRecord(parsedJson.evidence?.unit);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'unit-evidence',
      name: 'Unit-test evidence (evidence.unit)',
      status: 'warn',
      summary: `Unable to evaluate unit evidence: ${message}`,
      remediation,
      details: { path: DEFAULT_CONFIG_FILENAME, error: message },
    };
  }

  const runner = unit.runner;
  const reportFormat = unit.reportFormat;
  const reportCommand =
    unit.reportCommand !== undefined && unit.reportCommand.trim().length > 0
      ? unit.reportCommand
      : undefined;
  const coverageFormat = unit.coverageFormat;

  const problems: string[] = [];
  if (!PARSEABLE_UNIT_REPORT_FORMATS.has(reportFormat)) {
    problems.push(`reportFormat "${reportFormat}" is not machine-parseable`);
  }
  if (!SUPPORTED_UNIT_RUNNERS.has(runner) && runner !== 'custom') {
    problems.push(`runner "${runner}" is not a known unit-test runner`);
  }
  if (reportCommand === undefined) {
    problems.push('reportCommand is missing');
  }
  if (coverageFormat === 'none') {
    problems.push('coverageFormat is "none" (no coverage evidence)');
  }

  const details: Record<string, unknown> = {
    path: DEFAULT_CONFIG_FILENAME,
    hasUnitBlock,
    runner,
    reportFormat,
    reportCommand: reportCommand ?? null,
    coverageFormat,
    coverageThresholds: unit.coverageThresholds,
  };

  if (problems.length === 0) {
    return {
      id: 'unit-evidence',
      name: 'Unit-test evidence (evidence.unit)',
      status: 'pass',
      summary: `evidence.unit is configured (runner=${runner}, reportFormat=${reportFormat}, coverageFormat=${coverageFormat})`,
      details,
    };
  }

  return {
    id: 'unit-evidence',
    name: 'Unit-test evidence (evidence.unit)',
    status: 'warn',
    summary: `evidence.unit is incomplete: ${problems.join('; ')}`,
    remediation,
    details: { ...details, problems },
  };
}

/**
 * The headless runner needs two explicit, distinct models. copilot-deliver ships none, because the
 * available model catalog differs per user, provider and subscription. Mode 1 (the pure VS Code
 * Agent UI) picks the models in the UI and needs no configuration, so this is a warning, never a
 * failure.
 */
export async function checkRunnerModels(cwd: string): Promise<DoctorCheckItem> {
  const configPath = path.join(cwd, DEFAULT_CONFIG_FILENAME);
  if (!(await checkFileExists(configPath))) {
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'skip',
      summary: `Skipped: no ${DEFAULT_CONFIG_FILENAME} in the project`,
      remediation:
        'Mode 1 (VS Code Agent UI) needs no model configuration. Before a headless `copilot-deliver run`, set runner.implementerModel and runner.verifierModel to two distinct models from your local model catalog.',
      details: { path: DEFAULT_CONFIG_FILENAME, exists: false },
    };
  }

  let config: DeliverConfig;
  try {
    config = await loadConfig(cwd);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'warn',
      summary: `Unable to read the runner models: ${message}`,
      remediation: `Fix ${DEFAULT_CONFIG_FILENAME}, then set runner.implementerModel and runner.verifierModel.`,
      details: { path: DEFAULT_CONFIG_FILENAME, error: message },
    };
  }

  const implementer = config.runner.implementerModel.trim();
  const verifier = config.runner.verifierModel.trim();
  const details: Record<string, unknown> = {
    path: DEFAULT_CONFIG_FILENAME,
    implementerModel: implementer,
    verifierModel: verifier,
  };

  if (implementer.length === 0 || verifier.length === 0) {
    const missing = [
      ...(implementer.length === 0 ? ['runner.implementerModel'] : []),
      ...(verifier.length === 0 ? ['runner.verifierModel'] : []),
    ];
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'warn',
      summary: `Headless runs need two explicit models; ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not configured`,
      remediation:
        `Set ${missing.join(' and ')} in ${DEFAULT_CONFIG_FILENAME} to two models that exist in your local model catalog and differ from each other. Mode 1 (VS Code Agent UI) picks the models in the UI and needs no configuration.`,
      details: { ...details, missing },
    };
  }

  if (implementer.toLowerCase() === verifier.toLowerCase()) {
    return {
      id: 'runner-models',
      name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
      status: 'warn',
      summary: 'runner.verifierModel must differ from runner.implementerModel for an independent Stage 3 verification',
      remediation: `Choose a different verifier model in ${DEFAULT_CONFIG_FILENAME}; the verifier must not be the implementer model.`,
      details: { ...details, distinct: false },
    };
  }

  return {
    id: 'runner-models',
    name: 'Headless runner models (runner.implementerModel / runner.verifierModel)',
    status: 'pass',
    summary: 'Two distinct models are configured for the headless runner',
    details: { ...details, distinct: true },
  };
}
