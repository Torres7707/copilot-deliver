import type { StrictEvidenceCheckResult, StrictEvidenceReasonCode } from './evidence-manifest.js';

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function failedCheck(
  manifestPath: string,
  reasonCodes: StrictEvidenceReasonCode[],
  mismatches: string[],
): StrictEvidenceCheckResult {
  return {
    ok: false,
    degraded: reasonCodes.includes('LEGACY_MANIFEST'),
    reasonCodes,
    mismatches,
    manifestPath,
    commitMatches: false,
    specMatches: false,
    rawReportMatches: false,
  };
}

