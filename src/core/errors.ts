export class CopilotDeliverError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code = 'COPILOT_DELIVER_ERROR',
    details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ConfigError extends CopilotDeliverError {
  constructor(message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, 'CONFIG_ERROR', details, options);
  }
}

export class BlockedError extends CopilotDeliverError {
  constructor(message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, 'BLOCKED', details, options);
  }
}

export class TrustBoundaryError extends CopilotDeliverError {
  constructor(message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, 'TRUST_BOUNDARY_VIOLATION', details, options);
  }
}

export interface ExternalToolErrorOptions extends ErrorOptions {
  command?: string;
  exitCode?: number;
  stderr?: string;
  details?: Record<string, unknown>;
}

export class ExternalToolError extends CopilotDeliverError {
  readonly command?: string;
  readonly exitCode?: number;
  readonly stderr?: string;

  constructor(message: string, options?: ExternalToolErrorOptions) {
    super(message, 'EXTERNAL_TOOL_ERROR', options?.details, { cause: options?.cause });
    this.command = options?.command;
    this.exitCode = options?.exitCode;
    this.stderr = options?.stderr;
  }
}

export class NotImplementedError extends CopilotDeliverError {
  constructor(message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, 'NOT_IMPLEMENTED', details, options);
  }
}
