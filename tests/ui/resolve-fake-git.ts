import type { CommandRunner } from '../../src/core/exec.js';
import type { UiApprovalResolution } from '../../src/ui/resolve-types.js';

/**
 * Deterministic git/runner doubles for T06 tests. They model only the command surface T06 uses:
 * branch/HEAD lookups, config from HEAD, status, merge-base ancestry and branch creation.
 */
export interface FakeGitState {
  branchRef: string;
  head: string | null;
  baseSha: string;
  refs: Record<string, string>;
  configRaw: string | null;
  status: string;
  failCheckout?: boolean;
  failStatus?: boolean;
}

export function makeFakeGitState(overrides?: Partial<FakeGitState>): FakeGitState {
  return {
    branchRef: 'refs/heads/main',
    head: 'b'.repeat(40),
    baseSha: 'a'.repeat(40),
    refs: {},
    configRaw: '{"version":1,"mode":"enforce"}\n',
    status: '',
    ...(overrides ?? {}),
  };
}

function result(args: string[], exitCode: number, stdout = '', stderr = '') {
  return { command: 'git', args, exitCode, stdout, stderr, durationMs: 0 };
}

function ok(args: string[], stdout: string) {
  return result(args, 0, stdout);
}

function fail(args: string[], exitCode: number, stderr = '') {
  return result(args, exitCode, '', stderr);
}

export function makeFakeRunner(state: FakeGitState): CommandRunner {
  return {
    async run(_command: string, args: string[]) {
      const [first, ...rest] = args;
      const done = (value: { exitCode: number; stdout: string; stderr: string }) =>
        result(args, value.exitCode, value.stdout, value.stderr);
      if (first === 'symbolic-ref' && rest.join(' ') === '-q HEAD') {
        return done(ok(args, `${state.branchRef}\n`));
      }
      if (first === 'rev-parse') {
        const ref = rest[rest.length - 1] ?? '';
        if (ref === 'HEAD') {
          return done(state.head ? ok(args, `${state.head}\n`) : fail(args, 1));
        }
        const value = state.refs[ref];
        return done(value ? ok(args, `${value}\n`) : fail(args, 1));
      }
      if (first === 'show') {
        const ref = rest[0] ?? '';
        if (ref === 'HEAD:.copilot-deliver.json' && state.configRaw !== null) {
          return done(ok(args, state.configRaw));
        }
        return done(fail(args, 1));
      }
      if (first === 'merge-base' && rest[0] === '--is-ancestor') {
        return done(state.baseSha === (rest[1] ?? '') && state.head ? ok(args, '') : fail(args, 1));
      }
      if (first === 'status' && rest[0] === '--porcelain') {
        return done(state.failStatus ? fail(args, 128, 'status failed') : ok(args, state.status));
      }
      if (first === 'checkout') {
        if (state.failCheckout) {
          return done(fail(args, 128, 'checkout refused'));
        }
        return done(ok(args, ''));
      }
      return done(fail(args, 1, `unsupported: git ${args.join(' ')}`));
    },
    async runShell(command: string) {
      return result([command], 1, '', 'fake runner does not execute shell commands');
    },
  };
}

export function fakeApprovalResolution(overrides?: Partial<UiApprovalResolution>): UiApprovalResolution {
  return {
    baseSha: 'a'.repeat(40),
    policyDigest: 'fake-policy-digest',
    config: {
      $schema: undefined,
      version: 1,
      mode: 'enforce',
      protectedPaths: [],
      commands: {},
      contract: { type: 'none' },
      runner: {
        worktreeDir: '.copilot-deliver/worktrees',
        stateDir: '.copilot-deliver/state',
        branchPrefix: 'deliver/',
        maxRepairRounds: 3,
        implementerModel: '',
        verifierModel: '',
        issueLabel: 'ready-for-ai',
        pollIntervalSeconds: 60,
        runtime: 'local',
        driver: 'vscode-agent',
        vscode: {
          executable: 'code',
          reuseWindow: true,
          stageTimeoutSeconds: 600,
          pollIntervalMs: 250,
          heartbeatIntervalMs: 5000,
        },
      },
      evidence: {
        outputDir: '.copilot-deliver/evidence',
        viewports: ['1440x900'],
        requireAxe: true,
        unit: {
          runner: 'custom',
          reportFormat: 'jest-json',
          coverageFormat: 'istanbul-json-summary',
          coverageThresholds: { lines: 80, branches: 75 },
          defaultSourceFiles: [],
        },
      },
      waivers: [],
      ...(overrides?.config ?? {}),
    } as UiApprovalResolution['config'],
    candidates: [],
    ...(overrides ?? {}),
  };
}
