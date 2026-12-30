import { chmodSync, writeFileSync } from 'node:fs';
import { chmod, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CONFIG_FILENAME,
  type DeliverConfig,
  loadConfig,
  parseConfigJson,
} from '../core/config.js';
import { type CommandRunner, NodeCommandRunner } from '../core/exec.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { parseTestRunOutput } from './test-output-parser.js';

export interface VerifyOptions {
  cwd?: string;
  canary?: boolean;
  canaryFile?: string;
  configPath?: string;
  commandRunner?: CommandRunner;
  git?: GitClient;
  env?: NodeJS.ProcessEnv;
}

export interface VerifyStageResult {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  skipped?: boolean;
  reason?: string;
  stdout?: string;
  stderr?: string;
}

export interface VerifyReport {
  ok: boolean;
  cwd: string;
  configSource?: 'base-ref' | 'working-tree';
  stages: VerifyStageResult[];
  canary?: {
    enabled: boolean;
    file?: string;
    caughtFailure: boolean;
    restored: boolean;
    reason?: string;
  };
  testsRun?: number;
}

interface PlannedStage {
  name: string;
  command: string;
}

const SKIP_ENV_VARS: readonly string[] = [
  'SKIP_TESTS',
  'SKIP_E2E',
  'SKIP_LINT',
  'SKIP_VERIFY',
  'SKIP_TYPECHECK',
  'NO_VERIFY',
];

const FORBIDDEN_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /--pass-?with-?no-?tests\b/i, label: '--passWithNoTests' },
  { pattern: /\|\|\s*true\b/, label: '|| true' },
  { pattern: /--no-verify\b/i, label: '--no-verify' },
];

const CANARY_PREFIX = "throw new Error('__COPILOT_DELIVER_CANARY__');\n";
const CANARY_SOURCE_EXT_PATTERN = /\.(?:ts|tsx|js|jsx)$/i;
const CANARY_EXCLUDED_FILE_PATTERN = /(?:\.d\.(?:ts|mts|cts)|(?:\.test|\.spec)\.[^.]+)$/i;
const SKIPPED_DISCOVERY_DIRS = new Set(['node_modules', 'dist']);

function isCiEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CI?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function findCiBypassEnvVars(env: NodeJS.ProcessEnv): string[] {
  const violations: string[] = [];

  for (const name of SKIP_ENV_VARS) {
    const raw = env[name]?.trim().toLowerCase();
    if (raw !== undefined && raw.length > 0 && raw !== '0' && raw !== 'false') {
      violations.push(`${name}=${env[name]}`);
    }
  }

  if (env.HUSKY?.trim() === '0') {
    violations.push('HUSKY=0');
  }

  return violations;
}

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

async function resolveWithExistingParent(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    const parent = path.dirname(targetPath);
    if (parent === targetPath) {
      return targetPath;
    }
    const resolvedParent = await resolveWithExistingParent(parent);
    return path.join(resolvedParent, path.basename(targetPath));
  }
}

async function toRepoRelativePath(
  cwd: string,
  repoRoot: string,
  targetPath: string,
): Promise<string | null> {
  const realCwd = await realpath(cwd).catch(() => cwd);
  const realRepoRoot = await realpath(repoRoot).catch(() => repoRoot);
  const absTarget = path.isAbsolute(targetPath) ? targetPath : path.resolve(realCwd, targetPath);
  const resolvedTarget = await resolveWithExistingParent(absTarget);
  const rel = path.relative(realRepoRoot, resolvedTarget);
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return toPosixPath(rel);
}

async function loadVerifyConfig(
  cwd: string,
  _env: NodeJS.ProcessEnv,
  git: GitClient,
  configPath?: string,
): Promise<{ config: DeliverConfig; configSource: 'base-ref' | 'working-tree' }> {
  if (await git.isGitRepo(cwd)) {
    const repoRoot = await git.getRepoRoot(cwd).catch(() => cwd);
    const relPath = await toRepoRelativePath(
      cwd,
      repoRoot,
      configPath ?? DEFAULT_CONFIG_FILENAME,
    );
    if (relPath !== null) {
      for (const ref of ['origin/main', 'main']) {
        const resolved = await git.resolveRef(cwd, ref);
        if (resolved !== null) {
          const raw = await git.getFileAtRef(cwd, ref, relPath);
          if (raw !== null) {
            return {
              config: parseConfigJson(raw, `${ref}:${relPath}`),
              configSource: 'base-ref',
            };
          }
        }
      }
    }
  }

  return {
    config: await loadConfig(cwd, configPath),
    configSource: 'working-tree',
  };
}

function findForbiddenCommand(
  config: DeliverConfig,
  apiGenCmd: string | undefined,
): { stageName: string; command: string; label: string } | null {
  const entries: Array<{ stageName: string; command: string | undefined }> = [
    { stageName: 'apiGen', command: apiGenCmd },
    { stageName: 'typecheck', command: config.commands.typecheck },
    { stageName: 'lint', command: config.commands.lint },
    { stageName: 'test', command: config.commands.test },
    { stageName: 'build', command: config.commands.build },
    { stageName: 'e2e', command: config.commands.e2e },
    { stageName: 'verify', command: config.commands.verify },
  ];

  for (const entry of entries) {
    if (!entry.command) {
      continue;
    }
    for (const rule of FORBIDDEN_COMMAND_PATTERNS) {
      if (rule.pattern.test(entry.command)) {
        return {
          stageName: entry.stageName,
          command: entry.command,
          label: rule.label,
        };
      }
    }
  }

  return null;
}

function parsePorcelainPath(line: string): string {
  const raw = line.slice(3).trim();
  const arrowParts = raw.split(' -> ');
  const target = arrowParts[arrowParts.length - 1] ?? raw;
  const unquoted =
    target.startsWith('"') && target.endsWith('"') ? target.slice(1, -1) : target;
  return toPosixPath(unquoted);
}

async function findDriftedGeneratedFiles(
  cwd: string,
  generatedDir: string,
  git: GitClient,
): Promise<string[]> {
  const repoRoot = await git.getRepoRoot(cwd).catch(() => cwd);
  const normalizedGenDir = (await toRepoRelativePath(cwd, repoRoot, generatedDir))?.replace(
    /\/+$/,
    '',
  );
  if (!normalizedGenDir) {
    return [];
  }

  const statusLines = await git.getStatusPorcelain(cwd);
  const drifted: string[] = [];

  for (const line of statusLines) {
    const filePath = parsePorcelainPath(line);
    if (filePath === normalizedGenDir || filePath.startsWith(`${normalizedGenDir}/`)) {
      drifted.push(filePath);
    }
  }

  return drifted;
}

async function discoverCanaryFile(dir: string): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (entry.name.startsWith('.') || SKIPPED_DISCOVERY_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await discoverCanaryFile(fullPath);
      if (nested !== null) {
        return nested;
      }
    } else if (
      entry.isFile() &&
      CANARY_SOURCE_EXT_PATTERN.test(entry.name) &&
      !CANARY_EXCLUDED_FILE_PATTERN.test(entry.name)
    ) {
      return fullPath;
    }
  }

  return null;
}

function formatDisplayPath(cwd: string, targetPath: string): string {
  const rel = path.relative(cwd, targetPath);
  if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return targetPath;
}

export async function runVerify(options: VerifyOptions = {}): Promise<VerifyReport> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const commandRunner = options.commandRunner ?? new NodeCommandRunner();
  const git = options.git ?? new ExecGitClient(commandRunner);

  if (isCiEnv(env)) {
    const violations = findCiBypassEnvVars(env);
    if (violations.length > 0) {
      return {
        ok: false,
        cwd,
        stages: [
          {
            name: 'trust-boundary',
            command: '',
            passed: false,
            exitCode: 1,
            durationMs: 0,
            reason: `Refusing verify in CI with forbidden bypass environment variable(s): ${violations.join(', ')}`,
          },
        ],
      };
    }
  }

  const { config, configSource } = await loadVerifyConfig(cwd, env, git, options.configPath);
  const apiGenCmd =
    config.contract.type === 'generated-from-schema'
      ? (config.commands.apiGen ?? config.contract.apiGenCommand)
      : undefined;

  const forbidden = findForbiddenCommand(config, apiGenCmd);
  if (forbidden !== null) {
    return {
      ok: false,
      cwd,
      configSource,
      stages: [
        {
          name: 'trust-boundary',
          command: forbidden.command,
          passed: false,
          exitCode: 1,
          durationMs: 0,
          reason: `Forbidden fake-green or bypass pattern "${forbidden.label}" in "${forbidden.stageName}" command`,
        },
      ],
    };
  }

  const plannedStages: PlannedStage[] = [];
  if (apiGenCmd) {
    plannedStages.push({ name: 'apiGen', command: apiGenCmd });
  }
  if (config.commands.typecheck) {
    plannedStages.push({ name: 'typecheck', command: config.commands.typecheck });
  }
  if (config.commands.lint) {
    plannedStages.push({ name: 'lint', command: config.commands.lint });
  }
  if (config.commands.test) {
    plannedStages.push({ name: 'test', command: config.commands.test });
  }
  if (config.commands.build) {
    plannedStages.push({ name: 'build', command: config.commands.build });
  }
  if (config.commands.e2e) {
    plannedStages.push({ name: 'e2e', command: config.commands.e2e });
  }

  const stages: VerifyStageResult[] = [];
  let ok = true;
  let testsRun: number | undefined;

  for (const stage of plannedStages) {
    const res = await commandRunner.runShell(stage.command, { cwd, env });
    const stageResult: VerifyStageResult = {
      name: stage.name,
      command: stage.command,
      passed: res.exitCode === 0,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      stdout: res.stdout,
      stderr: res.stderr,
    };

    if (
      stage.name === 'apiGen' &&
      res.exitCode === 0 &&
      config.contract.generatedDir &&
      (await git.isGitRepo(cwd))
    ) {
      const drifted = await findDriftedGeneratedFiles(cwd, config.contract.generatedDir, git);
      if (drifted.length > 0) {
        stageResult.passed = false;
        stageResult.exitCode = 1;
        stageResult.reason = `Generated artifacts drifted in ${config.contract.generatedDir}: ${drifted.join(', ')}`;
      }
    }

    if (stage.name === 'test') {
      const parsed = parseTestRunOutput(res.stdout, res.stderr);
      if (parsed.testsRun !== undefined) {
        testsRun = parsed.testsRun;
      }
      if (parsed.zeroTestsDetected) {
        stageResult.passed = false;
        stageResult.exitCode = res.exitCode === 0 ? 1 : res.exitCode;
        stageResult.reason =
          'Zero tests executed — possible empty suite or --passWithNoTests bypass';
      }
    }

    stages.push(stageResult);
    if (!stageResult.passed) {
      ok = false;
      break;
    }
  }

  let canary: VerifyReport['canary'];
  if (options.canary === true && ok) {
    const testCommand = config.commands.test;
    if (!testCommand) {
      ok = false;
      canary = {
        enabled: true,
        caughtFailure: false,
        restored: true,
        reason: 'No test command configured',
      };
    } else {
      const targetPath = options.canaryFile
        ? path.resolve(cwd, options.canaryFile)
        : await discoverCanaryFile(path.resolve(cwd, 'src'));

      if (!targetPath) {
        ok = false;
        canary = {
          enabled: true,
          caughtFailure: false,
          restored: true,
          reason: 'No eligible source file found under src/ for canary mutation',
        };
      } else {
        const displayFile = formatDisplayPath(cwd, targetPath);
        let originalBytes: Buffer;
        let originalMode: number;
        try {
          const fileStat = await stat(targetPath);
          originalMode = fileStat.mode;
          originalBytes = await readFile(targetPath);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ok = false;
          canary = {
            enabled: true,
            file: displayFile,
            caughtFailure: false,
            restored: false,
            reason: `Unable to read canary target file ${displayFile}: ${message}`,
          };
          return { ok, cwd, configSource, stages, canary, testsRun };
        }

        const sabotaged = Buffer.concat([Buffer.from(CANARY_PREFIX, 'utf8'), originalBytes]);
        let restored = false;
        let canaryExitCode = 0;

        const restoreOnSignal = (signal: NodeJS.Signals): void => {
          try {
            writeFileSync(targetPath, originalBytes);
            chmodSync(targetPath, originalMode);
          } finally {
            process.removeListener('SIGINT', onSigint);
            process.removeListener('SIGTERM', onSigterm);
            process.kill(process.pid, signal);
          }
        };
        const onSigint = (): void => restoreOnSignal('SIGINT');
        const onSigterm = (): void => restoreOnSignal('SIGTERM');

        process.on('SIGINT', onSigint);
        process.on('SIGTERM', onSigterm);

        try {
          await writeFile(targetPath, sabotaged);
          const canaryRun = await commandRunner.runShell(testCommand, { cwd, env });
          canaryExitCode = canaryRun.exitCode;
        } finally {
          process.removeListener('SIGINT', onSigint);
          process.removeListener('SIGTERM', onSigterm);
          await writeFile(targetPath, originalBytes);
          await chmod(targetPath, originalMode);
          const restoredBytes = await readFile(targetPath);
          const restoredStat = await stat(targetPath);
          restored = restoredBytes.equals(originalBytes) && restoredStat.mode === originalMode;
        }

        if (canaryExitCode === 0) {
          ok = false;
          canary = {
            enabled: true,
            file: displayFile,
            caughtFailure: false,
            restored,
            reason:
              'Fake-green test suite detected: test command still exited 0 after canary sabotage',
          };
        } else {
          ok = restored;
          canary = {
            enabled: true,
            file: displayFile,
            caughtFailure: true,
            restored,
            reason: restored
              ? undefined
              : 'Failed to verify exact restoration of canary target file',
          };
        }
      }
    }
  }

  return {
    ok,
    cwd,
    configSource,
    stages,
    canary,
    testsRun,
  };
}
