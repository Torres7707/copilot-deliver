import { ConfigError } from '../core/errors.js';
import type { EvidenceMode } from '../core/spec-parser.js';

export const UI_EXECUTION_ENV = 'COPILOT_DELIVER_UI_EXECUTION_JSON';

/** Report-level execution context only: never an anti-forgery credential or per-test AC/spec attribution. */
export interface UiExecutionContext {
  runId: string;
  round: number;
  commitSha: string;
  baseSha?: string;
  treeSha?: string;
  specPath: string;
  specSha256: string;
  configSha256?: string;
  mode?: EvidenceMode;
}

const ALLOWED_KEYS = new Set([
  'runId',
  'round',
  'commitSha',
  'baseSha',
  'treeSha',
  'specPath',
  'specSha256',
  'configSha256',
  'mode',
]);
const REQUIRED_KEYS = ['runId', 'round', 'commitSha', 'specPath', 'specSha256'] as const;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/**
 * Repo-relative POSIX path whitelist: unicode letters, digits, marks, spaces and
 * the safe path punctuation. Control characters, quotes, backslashes and shell
 * metacharacters stay rejected, and traversal is blocked by the segment checks.
 */
const SPEC_PATH_PATTERN = /^[\p{L}\p{N}\p{M} _./@+-]+$/u;

function fail(message: string): never {
  throw new ConfigError(`Invalid ${UI_EXECUTION_ENV}: ${message}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSpecPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    fail('specPath must be a non-empty repo-relative POSIX path');
  }
  if (value.trim().length === 0) {
    fail('specPath must be a non-empty repo-relative POSIX path');
  }
  if (!SPEC_PATH_PATTERN.test(value)) {
    fail('specPath contains unsupported characters');
  }
  const segments = value.split('/');
  if (
    value.startsWith('/') ||
    value.endsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    segments.some((segment) => {
      const trimmed = segment.trim();
      return trimmed.length === 0 || trimmed === '.' || trimmed === '..';
    })
  ) {
    fail('specPath must be a normalized repo-relative POSIX path');
  }
  return value;
}

function validateSha(value: unknown, field: string): string {
  if (typeof value !== 'string' || !GIT_SHA_PATTERN.test(value)) {
    fail(`${field} must be a 40-character lowercase hex SHA`);
  }
  return value;
}

function validateSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    fail(`${field} must be a 64-character lowercase hex SHA-256`);
  }
  return value;
}

function normalizeExecutionContext(value: unknown): UiExecutionContext {
  if (!isPlainRecord(value)) {
    fail('expected a JSON object');
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) {
      fail(`field "${key}" is not allowed`);
    }
  }
  for (const key of REQUIRED_KEYS) {
    if (!(key in value) || value[key] === undefined) {
      fail(`missing required field "${key}"`);
    }
  }
  const runId = value.runId;
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    fail('runId must be a bounded identifier without spaces');
  }
  const round = value.round;
  if (typeof round !== 'number' || !Number.isInteger(round) || round < 0) {
    fail('round must be a non-negative integer');
  }
  const ctx: UiExecutionContext = {
    runId,
    round,
    commitSha: validateSha(value.commitSha, 'commitSha'),
    specPath: validateSpecPath(value.specPath),
    specSha256: validateSha256(value.specSha256, 'specSha256'),
  };
  if (value.baseSha !== undefined) {
    ctx.baseSha = validateSha(value.baseSha, 'baseSha');
  }
  if (value.treeSha !== undefined) {
    ctx.treeSha = validateSha(value.treeSha, 'treeSha');
  }
  if (value.configSha256 !== undefined) {
    ctx.configSha256 = validateSha256(value.configSha256, 'configSha256');
  }
  if (value.mode !== undefined) {
    if (value.mode !== 'ui' && value.mode !== 'logic') {
      fail('mode must be "ui" or "logic"');
    }
    ctx.mode = value.mode;
  }
  return ctx;
}

export function parseUiExecutionContextJson(raw: string): UiExecutionContext {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    fail('expected a non-empty JSON string');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('malformed JSON');
  }
  return normalizeExecutionContext(parsed);
}

export function serializeUiExecutionContext(context: UiExecutionContext): string {
  return JSON.stringify(normalizeExecutionContext(context));
}

export function readUiExecutionContextEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): UiExecutionContext | undefined {
  const raw = env[UI_EXECUTION_ENV];
  if (raw === undefined) {
    return undefined;
  }
  return parseUiExecutionContextJson(raw);
}
