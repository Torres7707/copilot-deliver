import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram, runCli } from '../../src/cli/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CLI version single source of truth', () => {
  it('reads the version from package.json at runtime instead of a hardcoded literal', async () => {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string;
    };
    const source = await readFile(path.join(repoRoot, 'src/cli/index.ts'), 'utf8');

    // The CLI resolves package.json relative to its own module URL, which works from both
    // src/cli/index.ts and the built dist/cli/index.js.
    expect(source).toContain(
      "readFileSync(new URL('../../package.json', import.meta.url), 'utf8')",
    );
    expect(source).toMatch(/import\s*\{\s*readFileSync\s*\}\s*from\s*'node:fs'/);

    // Guard against reintroducing the hardcoded literal or a static JSON import (TS6059 under
    // tsconfig.build.json's rootDir: "src").
    expect(source).not.toMatch(/const\s+PACKAGE_VERSION\s*=\s*['"`]\d+\.\d+\.\d+['"`]/);
    expect(source).not.toMatch(/from\s+['"][^'"]*package\.json['"]/);

    // The exact URL expression used by the CLI resolves to the repository root package.json.
    const resolved = fileURLToPath(
      new URL('../../package.json', pathToFileURL(path.join(repoRoot, 'src/cli/index.ts'))),
    );
    expect(resolved).toBe(path.join(repoRoot, 'package.json'));
    expect(JSON.parse(await readFile(resolved, 'utf8')).version).toBe(pkg.version);
  });

  it('reports the package.json version from createProgram() and the --version flag', async () => {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(createProgram().version()).toBe(pkg.version);

    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const exitCode = await runCli(['node', 'copilot-deliver', '--version']);
    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${pkg.version}\n`);
  });

  it(
    'compiles the CLI into a temporary directory and reads the version dynamically from the compiled binary',
    async () => {
      const pkgSource = await readFile(path.join(repoRoot, 'package.json'), 'utf8');
      const pkg = JSON.parse(pkgSource) as { version: string; type?: string };
      expect(pkg.type).toBe('module');

      const tmpDir = await mkdtemp(path.join(tmpdir(), 'copilot-deliver-cli-version-'));
      try {
        await writeFile(path.join(tmpDir, 'package.json'), pkgSource, 'utf8');
        await symlink(
          path.join(repoRoot, 'node_modules'),
          path.join(tmpDir, 'node_modules'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );

        execFileSync(
          process.execPath,
          [
            path.join(repoRoot, 'node_modules/typescript/bin/tsc'),
            '-p',
            path.join(repoRoot, 'tsconfig.build.json'),
            '--outDir',
            path.join(tmpDir, 'dist'),
            '--declaration',
            'false',
            '--declarationMap',
            'false',
            '--sourceMap',
            'false',
          ],
          { stdio: 'pipe' },
        );

        const binary = path.join(tmpDir, 'dist/bin/copilot-deliver.js');
        expect(execFileSync(process.execPath, [binary, '--version'], { encoding: 'utf8' })).toBe(
          `${pkg.version}\n`,
        );

        // Prove the compiled binary reads package.json at runtime with zero hardcoding: the same
        // already-compiled artifact must report a synthetic version after package.json changes.
        const syntheticVersion = '9.9.9';
        await writeFile(
          path.join(tmpDir, 'package.json'),
          `${JSON.stringify({ ...pkg, version: syntheticVersion }, null, 2)}\n`,
          'utf8',
        );
        expect(execFileSync(process.execPath, [binary, '--version'], { encoding: 'utf8' })).toBe(
          `${syntheticVersion}\n`,
        );
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
