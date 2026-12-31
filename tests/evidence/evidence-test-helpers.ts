import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';

const tempDirs: string[] = [];
export const FIXTURE_PNG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/sample.png',
);
export const realRunner = new NodeCommandRunner();
export const realGit = new ExecGitClient(realRunner);
export const execFileAsync = promisify(execFile);

export async function cleanupTempDirs(): Promise<void> {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export async function createTempDir(prefix = 'copilot-deliver-evidence-'): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

export async function createSampleSpec(dir: string, content: string): Promise<string> {
  const specPath = path.join(dir, 'docs', 'feature-spec.md');
  await mkdir(path.dirname(specPath), { recursive: true });
  await writeFile(specPath, content, 'utf8');
  return specPath;
}

export async function copyFixturePng(destPath: string): Promise<{ sha256: string }> {
  await mkdir(path.dirname(destPath), { recursive: true });
  await copyFile(FIXTURE_PNG_PATH, destPath);
  const bytes = await readFile(destPath);
  return { sha256: createHash('sha256').update(bytes).digest('hex') };
}

export const LOGIC_FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/evidence/logic-project',
);

export const LOGIC_FIXTURE_FILES: ReadonlyArray<readonly [string, string]> = [
  ['spec.md', 'spec.md'],
  ['reports/unit-results.json', 'reports/unit-results.json'],
  ['reports/unit-results.xml', 'reports/unit-results.xml'],
  ['reports/coverage-summary.json', 'reports/coverage-summary.json'],
  ['src/calc.ts', 'src/calc.ts'],
  ['tests/calc.test.ts', 'tests/calc.test.ts'],
];

export async function createLogicProject(): Promise<string> {
  const dir = await createTempDir('copilot-deliver-logic-');
  for (const [from, to] of LOGIC_FIXTURE_FILES) {
    const target = path.join(dir, to);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(LOGIC_FIXTURE_DIR, from), target);
  }
  return dir;
}
