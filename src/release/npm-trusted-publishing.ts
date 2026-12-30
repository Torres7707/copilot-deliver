/**
 * npm trusted publishing requirements.
 *
 * Source: https://docs.npmjs.com/trusted-publishers
 *
 * - the npm CLI must be 11.5.1 or later,
 * - Node must be 22.14.0 or later.
 *
 * The check lives here (and not inline in the release workflow) so the comparison is unit tested:
 * a release job must fail closed, with a clear message, instead of publishing with a runtime that
 * npm does not support.
 */
export const TRUSTED_PUBLISHING_NODE_MINIMUM = '22.14.0';
export const TRUSTED_PUBLISHING_NPM_MINIMUM = '11.5.1';

interface ParsedVersion {
  parts: number[];
  prerelease: string | undefined;
}

/** A version is only accepted when it is exactly `major.minor.patch` with an optional prerelease. */
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function parseVersion(value: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(value.trim().replace(/^v/, ''));
  if (!match) {
    return null;
  }
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4],
  };
}

/**
 * Compares a version against a required minimum.
 *
 * A prerelease of the required version is *lower* than the stable release (22.14.0-rc.1 does not
 * satisfy 22.14.0), while a prerelease of a higher version does (22.15.0-rc.1 satisfies 22.14.0).
 */
export function isAtLeastStableVersion(value: string, required: string): boolean {
  const left = parseVersion(value);
  const right = parseVersion(required);
  if (left === null || right === null) {
    // An unparsable version never satisfies a requirement: the gate has to fail closed.
    return false;
  }
  const length = Math.max(left.parts.length, right.parts.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left.parts[index] ?? 0;
    const rightPart = right.parts[index] ?? 0;
    if (leftPart !== rightPart) {
      return leftPart > rightPart;
    }
  }
  if (left.prerelease !== undefined && right.prerelease === undefined) {
    return false;
  }
  return true;
}

export interface TrustedPublishingEnvironment {
  nodeVersion: string;
  npmVersion: string;
}

/**
 * Returns one message per unmet requirement; an empty list means the environment can publish with
 * npm trusted publishing.
 */
export function findTrustedPublishingProblems(
  environment: TrustedPublishingEnvironment,
): string[] {
  const problems: string[] = [];
  if (!isAtLeastStableVersion(environment.nodeVersion, TRUSTED_PUBLISHING_NODE_MINIMUM)) {
    problems.push(
      `npm trusted publishing requires Node >= ${TRUSTED_PUBLISHING_NODE_MINIMUM} (found ${environment.nodeVersion || 'unknown'})`,
    );
  }
  if (!isAtLeastStableVersion(environment.npmVersion, TRUSTED_PUBLISHING_NPM_MINIMUM)) {
    problems.push(
      `npm trusted publishing requires npm CLI >= ${TRUSTED_PUBLISHING_NPM_MINIMUM} (found ${environment.npmVersion || 'unknown'})`,
    );
  }
  return problems;
}
