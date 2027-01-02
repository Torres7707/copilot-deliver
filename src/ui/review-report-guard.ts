import { UiProtocolError } from './protocol.js';

export const RESERVED_PHASES = ['reviewing', 'reviewed_unverified', 'succeeded'] as const;
/**
 * Forbidden override keys in report payloads. `model` is forbidden; report-owned contract fields
 * (`commitSha`, packet/spec `path`) are accepted only in their typed top-level positions.
 */
export const FORBIDDEN_KEYS = new Set(
  ['approved', 'success', 'verdict', 'model', 'head', 'waive', 'config', 'shell', 'autoApprove'].map((key) =>
    key.toLowerCase(),
  ),
);

export const HANDOFF_KEYS = new Set(['handoff', 'handoffparams', 'cardparams', 'nativecard', 'label', 'prompt']);
/** Sealed contract fields (`commitSha`, `path`) are allowed only at typed report paths. */
export const CONTRACT_KEYS = new Set(['commitsha', 'path']);

export function invalidInput(message: string): never {
  throw new UiProtocolError(message, { reasonCode: 'INVALID_INPUT' });
}

export function policyError(message: string, reasonCode: 'POLICY_FORBIDDEN_FIELD' | 'INDEPENDENT_PASS_DISABLED'): never {
  throw new UiProtocolError(message, { reasonCode, exitCode: 2 });
}

export function collectKeys(
  value: unknown,
  prefix: string[],
  match: (key: string, depth: number) => string | null,
  hits: string[],
): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectKeys(item, [...prefix, String(index)], match, hits));
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const tag = match(key, prefix.length);
    if (tag !== null) {
      hits.push([...prefix, key].join('.'));
    }
    collectKeys(nested, [...prefix, key], match, hits);
  }
}

/** Forbidden report payload fields (approved/verdict/model/configured path/...), anywhere nested. */
export function findForbiddenReviewReportFields(input: unknown): string[] {
  const hits: string[] = [];
  collectKeys(
    input,
    [],
    (key) => {
      const lower = key.toLowerCase();
      if (FORBIDDEN_KEYS.has(lower) || HANDOFF_KEYS.has(lower)) {
        return lower;
      }
      return null;
    },
    hits,
  );
  const walk = (value: unknown, prefix: string[]): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, [...prefix, String(index)]));
      return;
    }
    if (value === null || typeof value !== 'object') {
      return;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const next = [...prefix, key];
      if (CONTRACT_KEYS.has(key.toLowerCase()) && !REPORT_PATHS.includes(next.join('.'))) {
        hits.push(next.join('.'));
      }
      walk(nested, next);
    }
  };
  walk(input, []);
  return hits;
}

type PathEnforce = (path: string) => boolean;

const REPORT_PATHS: readonly string[] = [
  'commitSha',
  'spec.path',
  'packet.path',
  'old.commitSha',
  'old.packet.path',
  'fixed.commitSha',
  'fixed.packet.path',
  'previous.commitSha',
  'previous.packet.path',
  'packetDigest.path',
  'reportPath',
];

function allowlistFor(input: unknown): PathEnforce {
  if (input !== null && typeof input === 'object' && 'reruns' in (input as object)) {
    return (path: string) =>
      REPORT_PATHS.includes(path) ||
      /^(reruns\.\d+\.commitSha|repair\.previous\.(commitSha|packet\.path)|old\.packet\.sha256)$/.test(path);
  }
  if (input !== null && typeof input === 'object' && 'fixed' in (input as object)) {
    return (path: string) => REPORT_PATHS.includes(path) || path === 'repair.previous.commitSha' || path === 'repair.previous.packet.path';
  }
  return (path: string) => REPORT_PATHS.includes(path);
}

export function findForbiddenByEnforce(input: unknown, enforce: PathEnforce): string[] {
  const hits: string[] = [];
  const walk = (value: unknown, prefix: string[]): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, [...prefix, String(index)]));
      return;
    }
    if (value === null || typeof value !== 'object') {
      return;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const next = [...prefix, key];
      const lower = key.toLowerCase();
      const joined = next.join('.');
      if (FORBIDDEN_KEYS.has(lower) || HANDOFF_KEYS.has(lower)) {
        hits.push(joined);
      } else if (CONTRACT_KEYS.has(lower) && !enforce(joined)) {
        hits.push(joined);
      }
      walk(nested, next);
    }
  };
  walk(input, []);
  return hits;
}

export function assertReportPayloadClean(input: unknown): void {
  const enforce = allowlistFor(input);
  const hits = findForbiddenByEnforce(input, enforce);
  if (hits.length > 0) {
    policyError(`Forbidden field(s) in report payload: ${hits.join(', ')}`, 'POLICY_FORBIDDEN_FIELD');
  }
  const value = input as Record<string, unknown>;
  if (value.phase !== undefined && (RESERVED_PHASES as readonly string[]).includes(String(value.phase))) {
    policyError('Reserved review phases are unreachable while P2 is BLOCKED', 'INDEPENDENT_PASS_DISABLED');
  }
  const nested = value.result as { kind?: unknown } | undefined;
  if (nested !== undefined && (nested?.kind === 'independent_pass' || nested?.kind === 'reviewed_unverified')) {
    policyError('independent_pass and reviewed_unverified are disabled while P2 is BLOCKED', 'INDEPENDENT_PASS_DISABLED');
  }
}

// ---------------------------------------------------------------------------
// Per-AC normalization

/** Nested forbidden keys (approved/model/handoff/card shape/...) at any depth, prefixed. */
export function findForbiddenNestedKeys(value: unknown, prefix: string[]): string[] {
  const hits: string[] = [];
  collectKeys(
    value,
    prefix,
    (key) => {
      const lower = key.toLowerCase();
      return FORBIDDEN_KEYS.has(lower) || HANDOFF_KEYS.has(lower) ? key : null;
    },
    hits,
  );
  return hits;
}
