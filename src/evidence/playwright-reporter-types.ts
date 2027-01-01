import type { EvidenceMode } from '../core/spec-parser.js';

export type PlaywrightTestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';

export interface PlaywrightAnnotationLike {
  type: string;
  description?: string;
}

export interface PlaywrightAttachmentLike {
  name: string;
  contentType: string;
  path?: string;
  body?: Buffer | Uint8Array | string;
}

export interface PlaywrightSuiteLike {
  title?: string;
}

export interface PlaywrightTestCaseLocationLike {
  file: string;
  line: number;
  column?: number;
}

export interface PlaywrightProjectHandleLike {
  name?: string;
  use?: { viewport?: unknown };
}

export interface PlaywrightProjectLike {
  name?: string;
  use?: { viewport?: unknown };
  viewport?: unknown;
}

export interface PlaywrightTestErrorLike {
  message?: string;
  stack?: string;
  location?: {
    file?: string;
    line?: number;
    column?: number;
  };
  expected?: unknown;
  actual?: unknown;
  matcherResult?: {
    expected?: unknown;
    actual?: unknown;
  };
}

export interface PlaywrightTestCaseLike {
  title: string;
  id?: string;
  testId?: string;
  titlePath?: () => string[];
  annotations?: PlaywrightAnnotationLike[];
  location?: PlaywrightTestCaseLocationLike;
  file?: string;
  projectName?: string;
  parent?: {
    project?: () => PlaywrightProjectHandleLike | undefined;
  };
}

export interface PlaywrightTestResultLike {
  status: string;
  duration?: number;
  startedAt?: string;
  retry?: number;
  attachments?: PlaywrightAttachmentLike[];
  errors?: PlaywrightTestErrorLike[];
}

export interface PlaywrightFullResultLike {
  status?: string;
}

export interface PlaywrightReporterConfigLike {
  rootDir?: string;
  projects?: PlaywrightProjectLike[];
  configFile?: string;
  version?: string;
}

export interface PlaywrightReporterOptions {
  outputFile?: string;
  screenshotsDir?: string;
  rootDir?: string;
  runId?: string;
  round?: number;
  commitSha?: string;
  baseSha?: string;
  treeSha?: string;
  specPath?: string;
  specSha256?: string;
  mode?: EvidenceMode;
  configSha256?: string;
  projectViewports?: Record<string, string>;
}

export interface PlaywrightReporterImageAttachment {
  path: string;
  name: string;
  contentType: string;
}

export interface PlaywrightReporterAxeAttachment {
  name: string;
  path?: string;
  violations?: unknown[];
  violationCount?: number;
}

export interface PlaywrightReporterTestLocation {
  line: number;
  column?: number;
}

export interface PlaywrightReporterFailureLocation {
  file: string;
  line: number;
  column?: number;
}

export interface PlaywrightReporterFailure {
  message: string;
  location?: PlaywrightReporterFailureLocation;
  expected?: string;
  actual?: string;
}

export type PlaywrightViewportSource = 'project_config' | 'annotation' | 'option_fallback';

export interface PlaywrightReporterTestEntry {
  title: string;
  fullTitle: string;
  status: PlaywrightTestStatus;
  durationMs: number;
  acIds: string[];
  state?: string;
  route?: string;
  viewport?: string;
  images: PlaywrightReporterImageAttachment[];
  axe: PlaywrightReporterAxeAttachment[];
  /** v2 provenance fields (omitted for legacy reporter output). */
  testId?: string;
  file?: string;
  location?: PlaywrightReporterTestLocation;
  projectName?: string;
  mode?: EvidenceMode;
  explicitAcIds?: string[];
  specPath?: string;
  specSha256?: string;
  bindingAmbiguous?: boolean;
  viewportSource?: PlaywrightViewportSource;
  annotations?: PlaywrightAnnotationLike[];
  failures?: PlaywrightReporterFailure[];
  retry?: number;
  attempt?: number;
  startedAt?: string;
  finishedAt?: string;
}

export interface PlaywrightRawReport {
  version: 1;
  schemaVersion?: 2;
  generatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  runId?: string;
  round?: number;
  commitSha?: string;
  baseSha?: string;
  treeSha?: string;
  specPath?: string;
  specSha256?: string;
  mode?: EvidenceMode;
  configSha256?: string;
  tests: PlaywrightReporterTestEntry[];
}
