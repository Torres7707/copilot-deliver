/** Detected unit-evidence block for `evidence.unit` (T16, `src/init/templates/unit-evidence.ts`). */
import { UnitEvidenceConfigSchema, type UnitEvidenceConfig } from '../core/config.js';
import type { DetectedProject } from './detect.js';

/** Writes the detected unit-evidence block into the generated `.copilot-deliver.json`. */
export function buildUnitEvidenceConfig(detection: DetectedProject): UnitEvidenceConfig {
  const detected: DetectedProject['unitTest'] = detection.unitTest;

  // Detection always produces enum-backed values; parsing them through the schema keeps the
  // generated configuration identical to what loadConfig() accepts.
  return UnitEvidenceConfigSchema.parse({
    runner: detected.runner,
    reportFormat: detected.reportFormat,
    ...(detected.reportCommand !== undefined ? { reportCommand: detected.reportCommand } : {}),
    ...(detected.reportPath !== undefined ? { reportPath: detected.reportPath } : {}),
    coverageFormat: detected.coverageFormat,
    ...(detected.coverageReportPath !== undefined
      ? { coverageReportPath: detected.coverageReportPath }
      : {}),
    coverageThresholds: { ...detected.coverageThresholds },
    defaultSourceFiles: [],
  });
}
