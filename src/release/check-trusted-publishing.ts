#!/usr/bin/env node
/**
 * CLI entry for the npm trusted publishing requirement check.
 *
 * Usage: node dist/release/check-trusted-publishing.js --npm <npm version>
 *
 * The npm version is passed in because the npm CLI is upgraded in the same job and the version that
 * `npm --version` reports is the one that will publish.
 */
import process from 'node:process';
import {
  findTrustedPublishingProblems,
  TRUSTED_PUBLISHING_NODE_MINIMUM,
  TRUSTED_PUBLISHING_NPM_MINIMUM,
} from './npm-trusted-publishing.js';

function readNpmVersion(argv: readonly string[]): string {
  const index = argv.indexOf('--npm');
  const value = index >= 0 ? argv[index + 1] : undefined;
  return typeof value === 'string' ? value.trim() : '';
}

const npmVersion = readNpmVersion(process.argv.slice(2));
const nodeVersion = process.versions.node;
console.log(`node version: ${nodeVersion}`);
console.log(`npm version: ${npmVersion || 'unknown'}`);
console.log(
  `required: Node >= ${TRUSTED_PUBLISHING_NODE_MINIMUM}, npm CLI >= ${TRUSTED_PUBLISHING_NPM_MINIMUM}`,
);

const problems = findTrustedPublishingProblems({ nodeVersion, npmVersion });
if (problems.length > 0) {
  for (const problem of problems) {
    console.error(`::error::${problem}`);
  }
  process.exit(1);
}

console.log('npm trusted publishing requirements are satisfied');
