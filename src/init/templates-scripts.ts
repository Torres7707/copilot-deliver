/** Generated scripts and CI workflow owned by T16 (`src/init/templates/scripts.ts`). */
import type { PackageManager } from '../core/config.js';
import type { DetectedProject } from './detect.js';

/** Package-manager-neutral verification gate; passes flags through to verify. */
export function buildVerifyScript(): string {
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    '# Package-manager-neutral verification gate for copilot-deliver.',
    '# Pass optional flags through to verify, for example:',
    '#   ./scripts/verify.sh --canary',
    '',
    'run_copilot_deliver() {',
    '  if [ -x "./node_modules/.bin/copilot-deliver" ]; then',
    '    ./node_modules/.bin/copilot-deliver "$@"',
    '  elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '    pnpm exec copilot-deliver "$@"',
    '  elif command -v npx >/dev/null 2>&1 && npx --no-install copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '    npx --no-install copilot-deliver "$@"',
    '  elif command -v copilot-deliver >/dev/null 2>&1; then',
    '    copilot-deliver "$@"',
    '  else',
    '    echo "Error: copilot-deliver executable not found. Install it as a devDependency (npm/pnpm/yarn add -D copilot-deliver or github:Torres7707/copilot-deliver) or globally on PATH." >&2',
    '    return 127',
    '  fi',
    '}',
    '',
    'run_copilot_deliver audit',
    'run_copilot_deliver verify "$@"',
    '',
  ].join('\n');
}

function buildPackageManagerSetupStep(pm: PackageManager): string[] {
  if (pm === 'pnpm') {
    return [
      '      - uses: pnpm/action-setup@v4',
      '        with:',
      '          version: 9',
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '          cache: pnpm',
      '      - run: pnpm install --frozen-lockfile',
    ];
  }
  if (pm === 'yarn') {
    return [
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '          cache: yarn',
      '      - run: yarn install --frozen-lockfile',
    ];
  }
  if (pm === 'bun') {
    return [
      '      - uses: oven-sh/setup-bun@v2',
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '      - run: bun install --frozen-lockfile',
    ];
  }
  return [
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 22',
    '          cache: npm',
    '      - run: npm ci',
  ];
}

/** CI workflow that resolves the local binary first and documents the trust boundary. */
export function buildWorkflow(detection: DetectedProject): string {
  return [
    '# Trust boundary notice:',
    '# A workflow inside the same repository can be modified by a PR branch with write access.',
    '# For production anti-cheat enforcement, combine this workflow with:',
    '#   1. GitHub Rulesets / branch protection requiring this check on `main`.',
    '#   2. CODEOWNERS reviews on `.github/`, `scripts/verify.sh`, and `.copilot-deliver.json`.',
    '#   3. Organization-level GitHub Rulesets required workflows so PRs cannot edit the judge itself.',
    '#',
    '# Dependency note:',
    '# `copilot-deliver` is expected as a devDependency in package.json (installed from npm or',
    '# `github:Torres7707/copilot-deliver`). Steps resolve the local binary first without downloading.',
    '',
    'name: copilot-deliver CI',
    '',
    'on:',
    '  pull_request:',
    '    branches: [main]',
    '  push:',
    '    branches: [main]',
    '',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    '',
    'jobs:',
    '  deliver-gates:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    ...buildPackageManagerSetupStep(detection.packageManager),
    '      - name: Anti-cheat diff audit',
    '        run: |',
    '          if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    '            ./node_modules/.bin/copilot-deliver audit',
    '          elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '            pnpm exec copilot-deliver audit',
    '          else',
    '            npx --no-install copilot-deliver audit',
    '          fi',
    '      - name: Frozen verification checks',
    '        run: |',
    '          if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    '            ./node_modules/.bin/copilot-deliver verify',
    '          elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '            pnpm exec copilot-deliver verify',
    '          else',
    '            npx --no-install copilot-deliver verify',
    '          fi',
    '      # Optional: generate and post deterministic AC evidence when a spec path is provided.',
    '      # - name: Assemble evidence table',
    "      #   if: github.event_name == 'pull_request'",
    '      #   run: |',
    '      #     if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    '      #       ./node_modules/.bin/copilot-deliver evidence --spec docs/specs/<feature>.md --json',
    '      #     elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '      #       pnpm exec copilot-deliver evidence --spec docs/specs/<feature>.md --json',
    '      #     else',
    '      #       npx --no-install copilot-deliver evidence --spec docs/specs/<feature>.md --json',
    '      #     fi',
    '',
  ].join('\n');
}
