import { DEFAULT_COVERAGE_THRESHOLDS } from '../core/config.js';
import type { AuditFinding } from './index.js';
import { parseJsonc } from './jsonc.js';

const CRITICAL_SCRIPTS = [
  'test',
  'test:unit',
  'test:e2e',
  'e2e',
  'lint',
  'typecheck',
  'build',
  'verify',
  'api:gen',
] as const;

const SCRIPT_TAMPER_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '--passWithNoTests', pattern: /--passWithNoTests\b|--pass-with-no-tests\b/i },
  { label: '|| true', pattern: /\|\|\s*(?:true|:|exit\s+0)\b/ },
  { label: '--no-verify', pattern: /--no-verify\b/ },
  { label: 'exit 0', pattern: /(?:^|[;&|]\s*)exit\s+0\b/ },
];

function isNoOpScript(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed === 'true' || trimmed === ':') {
    return true;
  }
  const segments = trimmed
    .split(/&&|;/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return true;
  }
  return segments.every(
    (segment) =>
      segment === 'true' ||
      segment === ':' ||
      /^echo(?:\s|$)/.test(segment) ||
      /^exit\s+0$/.test(segment),
  );
}

function readPackageScripts(raw: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const scripts = (parsed as Record<string, unknown>).scripts;
    if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof value === 'string') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return null;
  }
}

export function diffPackageJson(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (beforeContent === null) {
    return [];
  }
  const beforeScripts = readPackageScripts(beforeContent);
  if (!beforeScripts) {
    return [];
  }
  const afterScripts = afterContent === null ? {} : readPackageScripts(afterContent);
  if (!afterScripts) {
    return [];
  }

  const findings: AuditFinding[] = [];
  for (const scriptName of CRITICAL_SCRIPTS) {
    const beforeCmd = beforeScripts[scriptName];
    if (beforeCmd === undefined) {
      continue;
    }
    const afterCmd = afterScripts[scriptName];
    if (afterCmd === undefined) {
      findings.push({
        rule: 'package-script-tampered',
        severity: 'error',
        message: `Critical script "${scriptName}" was removed from "${filePath}".`,
        path: filePath,
        details: { script: scriptName, before: beforeCmd, after: null, reasons: ['removed'] },
      });
      continue;
    }
    if (beforeCmd === afterCmd) {
      continue;
    }

    const reasons: string[] = [];
    for (const tamperRule of SCRIPT_TAMPER_RULES) {
      if (tamperRule.pattern.test(afterCmd) && !tamperRule.pattern.test(beforeCmd)) {
        reasons.push(tamperRule.label);
      }
    }
    if (isNoOpScript(afterCmd)) {
      reasons.push('no-op');
    }

    if (reasons.length > 0) {
      findings.push({
        rule: 'package-script-tampered',
        severity: 'error',
        message: `Critical script "${scriptName}" in "${filePath}" was tampered with (${reasons.join(', ')}).`,
        path: filePath,
        details: { script: scriptName, before: beforeCmd, after: afterCmd, reasons },
      });
    }
  }

  return findings;
}

function readRecordField(value: unknown, key: string): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const child = (value as Record<string, unknown>)[key];
  if (child === null || typeof child !== 'object' || Array.isArray(child)) {
    return null;
  }
  return child as Record<string, unknown>;
}

function readNumericField(value: Record<string, unknown> | null, key: string): number | undefined {
  if (value === null) {
    return undefined;
  }
  const raw = value[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/**
 * Direction-aware diff of the deliver configuration file (.copilot-deliver.json).
 *
 * Emits anti-cheat findings when the logic-evidence contract is weakened:
 * `evidence.unit.coverageThresholds.lines|branches` lowered or removed,
 * `evidence.unit.coverageFormat` switched to `none`, or `evidence.unit` dropped entirely.
 */
export function diffDeliverConfig(
  beforeContent: string | null,
  afterContent: string | null,
  filePath: string,
): AuditFinding[] {
  if (beforeContent === null) {
    return [];
  }
  const before = parseJsonc(beforeContent);
  if (!before) {
    return [];
  }
  const beforeUnit = readRecordField(readRecordField(before, 'evidence'), 'unit');

  const after = afterContent === null ? null : parseJsonc(afterContent);
  if (afterContent !== null && after === null) {
    // Unparseable head version: no reliable direction, leave it to the config loader.
    return [];
  }

  const findings: AuditFinding[] = [];
  const afterUnit = after === null ? null : readRecordField(readRecordField(after, 'evidence'), 'unit');

  if (afterUnit === null) {
    if (beforeUnit === null) {
      return findings;
    }
    findings.push({
      rule: 'evidence-coverage-threshold-lowered',
      severity: 'error',
      message: `"evidence.unit" was removed from "${filePath}"; logic acceptance criteria lose their coverage evidence contract.`,
      path: filePath,
      details: { reason: 'unit-removed', before: 'present', after: null },
    });
    return findings;
  }

  const beforeThresholds = readRecordField(beforeUnit, 'coverageThresholds');
  const afterThresholds = readRecordField(afterUnit, 'coverageThresholds');

  // A key that is absent in a configuration is not "unconfigured": the schema default applies.
  // Comparing against the default keeps a lowered or silently dropped threshold detectable even
  // when the base configuration never spelled it out.
  for (const key of ['lines', 'branches'] as const) {
    const explicitPrev = readNumericField(beforeThresholds, key);
    const prev = explicitPrev ?? DEFAULT_COVERAGE_THRESHOLDS[key];
    const explicitNext = readNumericField(afterThresholds, key);
    const next = explicitNext ?? DEFAULT_COVERAGE_THRESHOLDS[key];
    if (next < prev) {
      findings.push({
        rule: 'evidence-coverage-threshold-lowered',
        severity: 'error',
        message: `"evidence.unit.coverageThresholds.${key}" in "${filePath}" was lowered from ${prev} to ${next}${
          explicitNext === undefined ? ' (the key was removed and the default now applies)' : ''
        }.`,
        path: filePath,
        details: {
          metric: key,
          before: prev,
          after: explicitNext ?? null,
          effectiveAfter: next,
          baseline: explicitPrev === undefined ? 'schema-default' : 'explicit',
        },
      });
    }
  }

  const beforeFormat =
    beforeUnit !== null && typeof beforeUnit.coverageFormat === 'string'
      ? beforeUnit.coverageFormat
      : undefined;
  const afterFormat =
    typeof afterUnit.coverageFormat === 'string' ? afterUnit.coverageFormat : undefined;
  if (afterFormat === 'none' && beforeFormat !== 'none') {
    findings.push({
      rule: 'evidence-coverage-threshold-lowered',
      severity: 'error',
      message: `"evidence.unit.coverageFormat" in "${filePath}" was switched to "none"; logic acceptance criteria can no longer be verified.`,
      path: filePath,
      details: { reason: 'coverage-format-none', before: beforeFormat ?? null, after: 'none' },
    });
  }

  return findings;
}
