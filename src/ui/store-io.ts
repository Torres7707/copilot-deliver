import { UiProtocolError } from './protocol.js';

// A filesystem failure is only safe to retry when a concurrent actor removed the directory
// or the temporary file the ui store was about to use. Every other failure has to fail
// closed with an explicit reason code instead of leaking a raw node error to the caller.
export const UI_FS_RACE_CODES = new Set(['ENOENT']);

export interface UiFsErrorInfo {
  code?: string;
  syscall?: string;
  path?: string;
}

export function describeUiFsError(err: unknown): UiFsErrorInfo {
  if (typeof err !== 'object' || err === null) {
    return {};
  }
  const source = err as { code?: unknown; syscall?: unknown; path?: unknown };
  const info: UiFsErrorInfo = {};
  if (typeof source.code === 'string') {
    info.code = source.code;
  }
  if (typeof source.syscall === 'string') {
    info.syscall = source.syscall;
  }
  if (typeof source.path === 'string') {
    info.path = source.path;
  }
  return info;
}

// The ui protocol error carries its own reason code, so the underlying filesystem code only
// shows up in the cause chain.
export function fsErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === undefined || current === null) {
      return undefined;
    }
    if (current instanceof UiProtocolError) {
      current = (current as { cause?: unknown }).cause;
      continue;
    }
    const source = current as { code?: unknown; cause?: unknown };
    if (typeof source.code === 'string') {
      return source.code;
    }
    current = source.cause;
  }
  return undefined;
}

export function isUiFsRaceError(err: unknown): boolean {
  const code = fsErrorCode(err);
  return code !== undefined && UI_FS_RACE_CODES.has(code);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Generic ui store boundary: an unexpected filesystem failure fails closed as IO_ERROR.
export function toUiIoError(
  err: unknown,
  label: string,
  extra?: Record<string, unknown>,
): UiProtocolError {
  if (err instanceof UiProtocolError) {
    return err;
  }
  return new UiProtocolError(`${label} failed: ${errorMessage(err)}`, {
    reasonCode: 'IO_ERROR',
    exitCode: 1,
    details: { label, ...describeUiFsError(err), ...(extra ?? {}) },
    cause: err,
  });
}

// Lock boundary: the lock state is unknown after a filesystem failure, so the operation
// fails closed as a lock conflict instead of pretending the lock was taken.
export function toUiLockConflictError(
  err: unknown,
  label: string,
  extra?: Record<string, unknown>,
): UiProtocolError {
  if (err instanceof UiProtocolError) {
    if (err.reasonCode !== 'IO_ERROR') {
      return err;
    }
    return new UiProtocolError(`${label} failed: ${err.message}`, {
      reasonCode: 'LOCK_CONFLICT',
      exitCode: 2,
      details: { label, ...(err.details ?? {}), ...(extra ?? {}) },
      cause: err,
    });
  }
  return new UiProtocolError(`${label} failed: ${errorMessage(err)}`, {
    reasonCode: 'LOCK_CONFLICT',
    exitCode: 2,
    details: { label, ...describeUiFsError(err), ...(extra ?? {}) },
    cause: err,
  });
}
