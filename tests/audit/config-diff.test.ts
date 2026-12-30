import { describe, expect, it } from 'vitest';
import {
  diffEslintConfig,
  diffPackageJson,
  diffTestRunnerConfig,
  diffTsconfig,
  parseJsonc,
} from '../../src/audit/config-diff.js';
import { checkProtectedPaths, matchesPathPattern } from '../../src/audit/protected-paths.js';

describe('protected-paths', () => {
  it('matches exact paths, directory prefixes, single-segment wildcards, and globstars', () => {
    expect(matchesPathPattern('scripts/verify.sh', 'scripts/verify.sh')).toBe(true);
    expect(matchesPathPattern('scripts/verify.sh.bak', 'scripts/verify.sh')).toBe(false);
    expect(matchesPathPattern('.github/workflows/ci.yml', '.github/')).toBe(true);
    expect(matchesPathPattern('eslint.config.mjs', 'eslint.config.*')).toBe(true);
    expect(matchesPathPattern('packages/a/eslint.config.mjs', 'eslint.config.*')).toBe(false);
    expect(matchesPathPattern('tsconfig.build.json', 'tsconfig*.json')).toBe(true);
    expect(matchesPathPattern('.eslintrc.json', '.eslintrc*')).toBe(true);
    expect(matchesPathPattern('schemas/v1/openapi.yaml', 'schemas/**/*.yaml')).toBe(true);
    expect(matchesPathPattern('schemas/openapi.yaml', 'schemas/**/*.yaml')).toBe(true);
    expect(matchesPathPattern('src/index.ts', 'schemas/**/*.yaml')).toBe(false);
  });

  it('flags renames moving out of or into protected paths', () => {
    const outOfProtected = checkProtectedPaths(
      [{ status: 'R', oldPath: 'tests/e2e/auth.spec.ts', path: 'tmp/auth.spec.ts', similarity: 99 }],
      ['tests/e2e/'],
    );
    expect(outOfProtected).toHaveLength(1);
    expect(outOfProtected[0]?.rule).toBe('protected-path-modified');
    expect(outOfProtected[0]?.oldPath).toBe('tests/e2e/auth.spec.ts');
    expect(outOfProtected[0]?.details?.matchedOn).toBe('oldPath');

    const intoProtected = checkProtectedPaths(
      [{ status: 'R', oldPath: 'tmp/ci.yml', path: '.github/workflows/ci.yml', similarity: 95 }],
      ['.github/'],
    );
    expect(intoProtected).toHaveLength(1);
    expect(intoProtected[0]?.details?.matchedOn).toBe('path');
  });
});

describe('tsconfig JSONC directional diff', () => {
  it('parses JSONC preserving URLs inside strings and stripping comments and trailing commas', () => {
    const parsed = parseJsonc(`{
      // schema url must survive
      "$schema": "https://json.schemastore.org/tsconfig",
      /* block comment */
      "compilerOptions": {
        "strict": true,
      },
    }`);
    expect(parsed).toEqual({
      $schema: 'https://json.schemastore.org/tsconfig',
      compilerOptions: { strict: true },
    });
  });

  it('flags strictness relaxation, removal, and implicit weakening while allowing tightening', () => {
    const relaxed = diffTsconfig(
      `{ "compilerOptions": { "strict": true, "noUncheckedIndexedAccess": true } }`,
      `{ "compilerOptions": { "strict": false } }`,
      'tsconfig.json',
    );
    expect(relaxed.map((f) => f.rule)).toEqual([
      'tsconfig-strictness-relaxed',
      'tsconfig-strictness-relaxed',
    ]);

    const implicitWeakening = diffTsconfig(
      `{ "compilerOptions": { "strict": true } }`,
      `{ "compilerOptions": { "strict": true, "noImplicitAny": false } }`,
      'tsconfig.json',
    );
    expect(implicitWeakening.map((f) => f.details?.key)).toEqual(['noImplicitAny']);

    const tightened = diffTsconfig(
      `{ "compilerOptions": { "strict": false, "strictNullChecks": false } }`,
      `{ "compilerOptions": { "strict": true, "strictNullChecks": true, "exactOptionalPropertyTypes": true } }`,
      'tsconfig.json',
    );
    expect(tightened).toEqual([]);
  });
});

describe('eslint config diff', () => {
  it('catches weakened/removed rules and broad ignores in JSON .eslintrc', () => {
    const findings = diffEslintConfig(
      JSON.stringify({
        rules: {
          'no-console': 'error',
          eqeqeq: ['error', 'always'],
          'prefer-const': 1,
        },
        ignorePatterns: ['dist/**'],
      }),
      JSON.stringify({
        rules: {
          'no-console': 'off',
          eqeqeq: ['warn', 'always'],
        },
        ignorePatterns: ['dist/**', 'src/**'],
      }),
      '.eslintrc.json',
    );
    expect(findings.map((f) => f.rule)).toEqual([
      'eslint-rule-weakened',
      'eslint-rule-weakened',
      'eslint-rule-weakened',
      'eslint-ignore-expanded',
    ]);
  });

  it('catches flat-config weakening and new off overrides while allowing tightening', () => {
    const weakened = diffEslintConfig(
      `export default [{ rules: { 'no-console': 'warn', 'no-var': 'error' }, ignores: ['dist/**'] }];`,
      `export default [
        { rules: { 'no-console': 'error', 'no-var': 'error' }, ignores: ['dist/**', '**/*.ts'] },
        { rules: { 'no-var': 'off', '@typescript-eslint/no-explicit-any': 0 } },
      ];`,
      'eslint.config.mjs',
    );
    expect(weakened.map((f) => f.rule)).toEqual([
      'eslint-rule-weakened',
      'eslint-rule-weakened',
      'eslint-ignore-expanded',
    ]);

    const tightened = diffEslintConfig(
      `export default [{ rules: { 'no-console': 'warn' }, ignores: ['dist/**'] }];`,
      `export default [{ rules: { 'no-console': 'error' }, ignores: ['dist/**', 'coverage/**'] }];`,
      'eslint.config.mjs',
    );
    expect(tightened).toEqual([]);
  });
});

describe('test runner config diff', () => {
  it('catches retries increase including ternary, lowered coverage thresholds, and passWithNoTests', () => {
    const findings = diffTestRunnerConfig(
      `export default {
        retries: 0,
        test: {
          coverage: {
            thresholds: {
              global: { lines: 80, branches: 75 },
              'src/core/**': { functions: 90 },
            },
          },
        },
      };`,
      `export default {
        retries: process.env.CI ? 2 : 0,
        test: {
          passWithNoTests: true,
          coverage: {
            thresholds: {
              global: { lines: 60 },
              'src/core/**': { functions: 80 },
            },
          },
        },
      };`,
      'vitest.config.ts',
    );

    expect(findings.map((f) => f.rule)).toEqual([
      'test-retries-increased',
      'coverage-threshold-lowered',
      'coverage-threshold-lowered',
      'coverage-threshold-lowered',
      'pass-with-no-tests-enabled',
    ]);
  });

  it('allows tightening retries and raising thresholds', () => {
    const findings = diffTestRunnerConfig(
      `export default { retries: 2, test: { coverage: { thresholds: { lines: 70 } } } };`,
      `export default { retries: 0, test: { coverage: { thresholds: { lines: 85 } } } };`,
      'vitest.config.ts',
    );
    expect(findings).toEqual([]);
  });
});

describe('package.json script diff', () => {
  it('catches script tampering patterns and removals while allowing legitimate updates', () => {
    const before = JSON.stringify({
      scripts: {
        test: 'vitest run',
        lint: 'eslint src',
        typecheck: 'tsc --noEmit',
        build: 'tsc -p tsconfig.build.json',
        verify: 'pnpm typecheck && pnpm lint && pnpm test',
        e2e: 'playwright test',
        'api:gen': 'openapi-ts',
      },
    });
    const after = JSON.stringify({
      scripts: {
        test: 'vitest run --passWithNoTests',
        lint: 'eslint src || true',
        typecheck: 'tsc --noEmit && exit 0',
        build: 'echo ok',
        verify: 'git commit --no-verify && pnpm test',
        'api:gen': ':',
      },
    });

    const findings = diffPackageJson(before, after, 'package.json');
    expect(findings.map((f) => f.details?.script)).toEqual([
      'test',
      'e2e',
      'lint',
      'typecheck',
      'build',
      'verify',
      'api:gen',
    ]);

    const cleanUpdate = diffPackageJson(
      JSON.stringify({ scripts: { test: 'vitest run' } }),
      JSON.stringify({ scripts: { test: 'vitest run --reporter=verbose' } }),
      'package.json',
    );
    expect(cleanUpdate).toEqual([]);
  });
});
