import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseTapReport } from './red-tap.js';
import type { RedCaseObservation } from './red.js';

const execFileAsync = promisify(execFile);

export interface SnapshotState {
  headSha: string;
  statusHash: string;
  indexHash: string;
  tracked: Array<{ path: string; hash: string }>;
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function isTestPath(rel: string): boolean {
  const normalized = rel.replaceAll('\\', '/');
  return (
    /(?:^|\/)(?:tests?|__tests__|e2e)\//i.test(normalized) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized)
  );
}

export async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; exitCode: number }> {
  try {
    const result = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
    });
    return { stdout: result.stdout, exitCode: 0 };
  } catch (err) {
    const error = err as NodeJS.ErrnoException & { code?: number | string; stdout?: string };
    return { stdout: error.stdout ?? '', exitCode: typeof error.code === 'number' ? error.code : 1 };
  }
}

async function hashPath(root: string, rel: string): Promise<string> {
  try {
    const bytes = await readFile(path.join(root, rel));
    return sha256(bytes);
  } catch {
    return '__missing__';
  }
}

export async function captureSnapshot(repoRoot: string): Promise<SnapshotState> {
  const head = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
  const status = await runGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain']);
  const diffNames = (
    await runGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--name-only', 'HEAD'])
  ).stdout
    .split(/\r?\n/)
    .filter((entry) => entry.trim().length > 0);
  const untracked = (
    await runGit(repoRoot, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'])
  ).stdout
    .split(/\r?\n/)
    .filter((entry) => entry.trim().length > 0 && !entry.startsWith('.copilot-deliver/'));
  const paths = [...new Set([...diffNames, ...untracked])].sort();
  const tracked: Array<{ path: string; hash: string }> = [];
  for (const rel of paths) {
    if (rel.startsWith('.copilot-deliver/')) continue;
    tracked.push({ path: rel, hash: await hashPath(repoRoot, rel) });
  }
  const index = (await runGit(repoRoot, ['ls-files', '-s'])).stdout;
  return {
    headSha: head,
    statusHash: sha256(status.stdout),
    indexHash: sha256(index),
    tracked,
  };
}

export function productionEntries(snapshot: SnapshotState): Array<{ path: string; hash: string }> {
  return snapshot.tracked.filter((entry) => !isTestPath(entry.path));
}

export function productionDigest(snapshot: SnapshotState): string {
  return sha256(
    JSON.stringify(
      productionEntries(snapshot)
        .map((entry) => [entry.path, entry.hash])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ),
  );
}

export async function gitTreeDigest(repoRoot: string): Promise<string> {
  const tree = (await runGit(repoRoot, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
  return tree;
}





export function normalizeTapFile(file: string | undefined, repoRoot: string): string | undefined {
  if (file === undefined) return undefined;
  const absolute = path.isAbsolute(file) ? file : path.resolve(repoRoot, file);
  const rel = path.relative(repoRoot, absolute).replaceAll('\\', '/');
  return rel.startsWith('..') ? undefined : rel;
}

export async function defaultRunTests(request: {
  repoRoot: string;
  runId: string;
  round: number;
  acIds: string[];
  specPath: string;
  specSha: string;
}): Promise<{ cases: RedCaseObservation[]; commandExitCode: number }> {
  const env = {
    ...process.env,
    CD_UI_RUN_ID: request.runId,
    CD_UI_ROUND: String(request.round),
    CD_UI_AC_IDS: request.acIds.join(','),
    CD_UI_SPEC_PATH: request.specPath,
    CD_UI_SPEC_SHA: request.specSha,
  };
  let stdout = '';
  let stderr = '';
  let exitCode = 1;
  try {
    const listed = (
      await runGit(request.repoRoot, [
        '-c',
        'core.quotepath=false',
        'ls-files',
        '--others',
        '--modified',
        '--exclude-standard',
        '--',
        'tests',
      ])
    ).stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter(
        (entry) =>
          entry.length > 0 &&
          !entry.startsWith('.copilot-deliver/') &&
          /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry),
      )
      .sort();
    if (listed.length === 0) {
      throw new Error('NO_TEST_FILES');
    }
    const result = await execFileAsync(
      'node',
      ['--test', '--test-reporter=tap', '--test-reporter-destination=stdout', ...listed],
      { cwd: request.repoRoot, env, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
    );
    stdout = result.stdout;
    stderr = result.stderr;
    exitCode = 0;
  } catch (err) {
    const error = err as { stdout?: string; stderr?: string; code?: number | string };
    stdout = error.stdout ?? '';
    stderr = error.stderr ?? '';
    exitCode = typeof error.code === 'number' ? error.code : 1;
  }
  const cases: RedCaseObservation[] = parseTapReport(`${stdout}\n${stderr}`).map((test) => ({
    acId: request.acIds.find((acId) => test.fullName.includes(acId)) ?? request.acIds[0] ?? 'AC-1',
    mode: 'logic',
    file: normalizeTapFile(test.location?.file, request.repoRoot) ?? request.specPath,
    caseName: test.name,
    testId: test.fullName,
    projectName: 'unit',
    status: test.status,
    failures:
      test.status === 'failed'
        ? [
            {
              message: test.error ?? 'failed',
              ...(test.location !== undefined
                ? { location: { file: normalizeTapFile(test.location.file, request.repoRoot) ?? test.location.file, line: test.location.line } }
                : {}),
            },
          ]
        : [],
  }));
  return {
    cases: cases.map((item) => ({
      ...item,
      failures: item.failures.map((failure) => {
        const { message, location } = failure;
        return {
          message,
          ...(location !== undefined ? { location } : {}),
        };
      }),
    })),
    commandExitCode: exitCode,
  };
}
