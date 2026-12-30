export interface PlaywrightReporterOptions {
  outputFile?: string;
  screenshotsDir?: string;
}

export class CopilotDeliverPlaywrightReporter {
  readonly options: PlaywrightReporterOptions;

  constructor(options: PlaywrightReporterOptions = {}) {
    this.options = options;
  }

  onBegin(): void {
    // Scheduled for Wave 2 implementation.
  }

  onTestEnd(): void {
    // Scheduled for Wave 2 implementation.
  }

  onEnd(): Promise<void> {
    // Scheduled for Wave 2 implementation.
    return Promise.resolve();
  }
}

export default CopilotDeliverPlaywrightReporter;
