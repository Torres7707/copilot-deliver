import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuditReport } from '../../src/audit/index.js';
import {
  type DeliverConfigInput,
  serializeConfig,
} from '../../src/core/config.js';
import { MockCopilotDriver } from '../../src/core/copilot-driver.js';
import { TrustBoundaryError } from '../../src/core/errors.js';
import { type CommandResult, type CommandRunner, NodeCommandRunner } from '../../src/core/exec.js';
import { ExecGitClient } from '../../src/core/git.js';
import {
  type CreatePrOptions,
  MockGitHubClient,
  type PullRequestInfo,
} from '../../src/core/github-client.js';
import { LocalWorktreeRuntime } from '../../src/core/runtime-adapter.js';
import type { EvidenceResult } from '../../src/evidence/index.js';
import { runCheckpoint, runHookStop } from '../../src/hooks/index.js';
import {
  QUESTION_COMMENT_MARKER,
  findActiveStateByInput,
  listRunStates,
  loadRunState,
  runDelivery,
  saveRunState,
} from '../../src/runner/index.js';
import type { VerifyReport } from '../../src/verify/index.js';

const ESC = String.fromCharCode(0x1b);
const tempDirs: string[] = [];
const commandRunner = new NodeCommandRunner();
const git = new ExecGitClient(commandRunner);

class RecordingGitHubClient extends MockGitHubClient {
  readonly createdPrRequests: CreatePrOptions[] = [];

  override async createPullRequest(opts: CreatePrOptions): Promise<PullRequestInfo> {
    this.createdPrRequests.push(opts);
    return super.createPullRequest(opts);
  }
}

async function runOrThrow(cwd: string, cmd: string, args: string[]): Promise<void> {
  const res = await commandRunner.run(cmd, args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
}

/** Two distinct models for the headless runner: copilot-deliver ships no model id. */
const TEST_RUNNER_MODELS = {
  implementerModel: 'test-implementer-model',
  verifierModel: 'test-verifier-model',
} as const;

const SAMPLE_SPEC = [
  '# Profile Avatar Upload',
  '',
  '## Acceptance Criteria',
  '- AC-1: Users can upload a PNG avatar under 2 MB',
  '- AC-2: Oversized files show an inline validation error',
  '',
  '## Out of Scope',
  '- Server-side image cropping',
  '',
].join('\n');

async function createTempRepo(configOverrides?: DeliverConfigInput): Promise<{
  repoRoot: string;
  specFile: string;
  initialSha: string;
}> {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-runner-'));
  const repoRoot = await realpath(raw);
  tempDirs.push(repoRoot);

  await runOrThrow(repoRoot, 'git', ['init', '-b', 'main']);
  await runOrThrow(repoRoot, 'git', ['config', 'user.name', 'Test User']);
  await runOrThrow(repoRoot, 'git', ['config', 'user.email', 'test@example.com']);
  await runOrThrow(repoRoot, 'git', ['config', 'commit.gpgsign', 'false']);

  await writeFile(path.join(repoRoot, '.gitignore'), '.copilot-deliver/\n', 'utf8');
  await mkdir(path.join(repoRoot, 'docs/specs'), { recursive: true });
  const specFile = path.join(repoRoot, 'docs/specs/profile-avatar.md');
  await writeFile(specFile, SAMPLE_SPEC, 'utf8');

  // Every headless run needs two explicit, distinct models: copilot-deliver ships no model id.
  const config: DeliverConfigInput = {
    ...(configOverrides ?? {}),
    runner: {
      ...TEST_RUNNER_MODELS,
      ...(configOverrides?.runner ?? {}),
    },
  };
  await writeFile(
    path.join(repoRoot, '.copilot-deliver.json'),
    serializeConfig(config),
    'utf8',
  );

  await mkdir(path.join(repoRoot, '.github', 'agents'), { recursive: true });
  await writeFile(
    path.join(repoRoot, '.github', 'agents', 'deliver-verifier.agent.md'),
    [
      '---',
      'name: deliver-verifier',
      'tools: [read, search]',
      'strict-tools-list: true',
      `model: ${TEST_RUNNER_MODELS.verifierModel}`,
      'model-policy: required',
      'handoffs: []',
      '---',
      '',
      '# Verifier',
      '',
    ].join('\n'),
    'utf8',
  );

  const initialSha = await git.addAllAndCommit(repoRoot, 'initial commit');
  return { repoRoot, specFile, initialSha };
}

function passingVerify(cwd: string): VerifyReport {
  return {
    ok: true,
    cwd,
    testsRun: 4,
    stages: [
      {
        name: 'test',
        command: 'pnpm test',
        passed: true,
        exitCode: 0,
        durationMs: 120,
      },
    ],
  };
}

function failingVerify(cwd: string, stderr: string): VerifyReport {
  return {
    ok: false,
    cwd,
    testsRun: 4,
    stages: [
      {
        name: 'test',
        command: 'pnpm test',
        passed: false,
        exitCode: 1,
        durationMs: 95,
        stderr,
      },
    ],
  };
}

function passingAudit(): AuditReport {
  return {
    ok: true,
    antiCheatOk: true,
    governanceOk: true,
    bootstrap: false,
    mode: 'enforce',
    baseRef: 'main',
    headRef: 'HEAD',
    mergeBase: 'main',
    configSource: 'default',
    activeWaivers: [],
    expiredWaivers: [],
    findings: [],
    findingsByClass: {
      antiCheat: [],
      governance: [],
    },
  };
}

function passingEvidence(specPath: string, commitSha: string): EvidenceResult {
  const markdownTable = [
    '| AC | Description | Status | Tests | Screenshots |',
    '| --- | --- | --- | --- | --- |',
    '| AC-1 | Upload PNG avatar | VERIFIED | avatar.spec.ts | shot-1.png |',
    '| AC-2 | Inline size error | VERIFIED | avatar.spec.ts | shot-2.png |',
  ].join('\n');

  return {
    ok: true,
    manifestPath: '/tmp/evidence.json',
    markdownTable,
    manifest: {
      version: 1,
      specPath,
      specSlug: 'profile-avatar',
      commitSha,
      generatedAt: '2026-12-30T00:00:00.000Z',
      entries: [
        {
          id: 'AC-1',
          description: 'Upload PNG avatar',
          status: 'verified',
          tests: ['avatar.spec.ts'],
          screenshots: [{ path: 'shot-1.png', sha256: 'abc123' }],
        },
        {
          id: 'AC-2',
          description: 'Inline size error',
          status: 'verified',
          tests: ['avatar.spec.ts'],
          screenshots: [{ path: 'shot-2.png', sha256: 'def456' }],
        },
      ],
      summary: { total: 2, verified: 2, failed: 0, unverified: 0 },
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('runDelivery pipeline', () => {
  it('completes straight-through delivery with one transient verify error and enforces cross-model read-only Stage 3 verifier', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo({
      version: 1,
      runner: {
        ...TEST_RUNNER_MODELS,
        maxRepairRounds: 3,
      },
    });
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);

    let verifyCalls = 0;
    const driver = new MockCopilotDriver({
      handler: async (opts, callIndex) => {
        if (callIndex === 0) {
          return {
            stdout: '```json\n{"status":"clear","summary":"Spec is unambiguous"}\n```',
            sessionId: 'sess-happy',
          };
        }
        if (callIndex === 1) {
          await mkdir(path.join(opts.cwd, 'tests'), { recursive: true });
          await writeFile(
            path.join(opts.cwd, 'tests/avatar.test.ts'),
            '// AC-1 AC-2\n',
            'utf8',
          );
          return { stdout: 'Created failing tests' };
        }
        if (callIndex === 2) {
          await mkdir(path.join(opts.cwd, 'src'), { recursive: true });
          await writeFile(path.join(opts.cwd, 'src/avatar.ts'), 'export const size = 0;\n', 'utf8');
          return { stdout: 'Initial implementation' };
        }
        if (callIndex === 3) {
          await writeFile(path.join(opts.cwd, 'src/avatar.ts'), 'export const size = 2;\n', 'utf8');
          return { stdout: 'Repaired implementation' };
        }
        return { stdout: 'Verifier review: all ACs verified and scoped cleanly.\nVerdict: APPROVE' };
      },
    });

    const result = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          return failingVerify(opts.cwd ?? repoRoot, 'Error: expected 2 received 0');
        }
        return passingVerify(opts.cwd ?? repoRoot);
      },
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('succeeded');
    expect(result.state.repairRound).toBe(1);
    expect(result.verifierSummary).toContain('all ACs verified');
    expect(verifyCalls).toBe(2);

    // Verify Stage 3 fresh cross-model read-only verifier call
    const verifierCall = driver.calls[4];
    expect(verifierCall).toBeDefined();
    expect(verifierCall?.agent).toBe('deliver-verifier');
    expect(verifierCall?.model).toBe(TEST_RUNNER_MODELS.verifierModel);
    expect(verifierCall?.model).not.toBe(TEST_RUNNER_MODELS.implementerModel);
    expect(verifierCall?.resumeSessionId).toBeUndefined();
    expect(verifierCall?.denyTools).toEqual(
      expect.arrayContaining(['edit', 'write', 'shell', 'execute']),
    );

    // Verify formal non-draft PR created with mechanical AC table & sections
    expect(github.createdPrRequests).toHaveLength(1);
    const prReq = github.createdPrRequests[0];
    expect(prReq?.draft).toBe(false);
    expect(prReq?.body).toContain('## Minimal Visual Summary');
    expect(prReq?.body).toContain('| AC-1 | Upload PNG avatar | VERIFIED |');
    expect(prReq?.body).toContain('## Independent Verifier Review');
    expect(prReq?.body).toContain('## Verify & Anti-Cheat Audit Summary');
    expect(prReq?.body).toContain('## Merge Danger Checklist');

    // Main checkout remains completely untouched
    expect(await git.getCurrentBranch(repoRoot)).toBe('main');
    expect(await git.getHeadSha(repoRoot)).toBe(initialSha);
    expect(await git.getStatusPorcelain(repoRoot)).toEqual([]);
  });

  it('pauses on Stage 0 needs_clarification for a GitHub issue and resumes with saved sessionId', async () => {
    const { repoRoot, initialSha } = await createTempRepo();
    const github = new RecordingGitHubClient({
      issues: [
        {
          number: 42,
          title: 'Add avatar upload',
          body: SAMPLE_SPEC,
          url: 'https://github.com/example/repo/issues/42',
          labels: ['ready-for-ai'],
          state: 'open',
        },
      ],
    });
    const runtime = new LocalWorktreeRuntime(git);

    const driver = new MockCopilotDriver({
      responses: [
        {
          sessionId: 'sess-stage0-1',
          stdout: JSON.stringify({
            status: 'needs_clarification',
            summary: 'Need confirmation on rejected file UX',
            questions: [
              {
                id: 'q1',
                question: 'How should oversized files be communicated?',
                options: [
                  { label: 'Inline banner', value: 'inline', recommended: true },
                  { label: 'Modal dialog', value: 'modal' },
                ],
              },
            ],
          }),
        },
        {
          stdout: JSON.stringify({ status: 'clear', summary: 'Clarified inline banner UX' }),
        },
        { stdout: 'Stage 1 tests written' },
        { stdout: 'Stage 2 implementation complete' },
        { stdout: 'Stage 3 verifier approved\nVerdict: APPROVE' },
      ],
    });

    const first = await runDelivery({
      cwd: repoRoot,
      input: '#42',
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(first.ok).toBe(true);
    expect(first.status).toBe('awaiting_clarification');
    expect(first.state.sessionId).toBe('sess-stage0-1');
    expect(first.state.questionCommentId).toBeDefined();
    expect(first.state.issueNumber).toBe(42);

    const persisted = await loadRunState(repoRoot, '.copilot-deliver/state', first.state.runId);
    expect(persisted?.status).toBe('awaiting_clarification');
    expect(persisted?.sessionId).toBe('sess-stage0-1');

    const comments = await github.listIssueComments(repoRoot, 42);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(QUESTION_COMMENT_MARKER);
    expect(comments[0]?.body).toContain('(Recommended)');

    const resumed = await runDelivery({
      cwd: repoRoot,
      input: 'issue:42',
      resumeRunId: first.state.runId,
      answer: 'Use inline banner',
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe('succeeded');
    expect(driver.calls[1]?.resumeSessionId).toBe('sess-stage0-1');
    expect(driver.calls[1]?.prompt).toContain('Use inline banner');
    expect(github.createdPrRequests).toHaveLength(1);
    expect(github.createdPrRequests[0]?.draft).toBe(false);
    expect(github.createdPrRequests[0]?.body).toContain('Closes #42');
  });

  it('writes a local questions markdown file when Stage 0 pauses on a local spec', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo();
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    const driver = new MockCopilotDriver({
      responses: [
        {
          sessionId: 'sess-local-pause',
          stdout: JSON.stringify({
            status: 'needs_clarification',
            summary: 'Clarify avatar aspect ratio',
            questions: [
              {
                id: 'q1',
                question: 'Should avatars stay square?',
                options: [
                  { label: 'Yes, 1:1', value: 'square', recommended: true },
                  { label: 'Preserve original', value: 'original' },
                ],
              },
            ],
          }),
        },
      ],
    });

    const result = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('awaiting_clarification');

    const questionsPath = path.join(
      repoRoot,
      '.copilot-deliver/state',
      `${result.state.runId}-questions.md`,
    );
    const content = await readFile(questionsPath, 'utf8');
    expect(content).toContain('(Recommended)');
    expect(content).toContain('--resume');
  });

  it('trips Stage 2 circuit breaker after 3 consecutive identical normalized errors and opens Draft PR with BLOCKED.md', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo();
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    const driver = new MockCopilotDriver({
      responses: [
        { stdout: JSON.stringify({ status: 'clear', summary: 'Ready' }) },
        { stdout: 'Stage 1 tests' },
        { stdout: 'Stage 2 attempt 1' },
        { stdout: 'Stage 2 attempt 2' },
        { stdout: 'Stage 2 attempt 3' },
      ],
    });

    let verifyRound = 0;
    const errors = [
      `${ESC}[31mTypeError:${ESC}[0m 2026-12-30T10:00:00Z /tmp/wt-1/src/upload.ts:10:2 missing field (110ms)`,
      `TypeError: 2026-12-30T10:01:00Z /Users/dev/repo/src/upload.ts:55:9 missing field (2.1s)`,
      `TypeError: 2026-12-30T10:02:00Z /tmp/wt-3/src/upload.ts:91:4 missing field (350ms)`,
    ];

    const result = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => {
        const msg = errors[verifyRound] ?? errors[0] ?? 'TypeError: missing field';
        verifyRound += 1;
        return failingVerify(opts.cwd ?? repoRoot, msg);
      },
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('blocked');
    expect(result.state.repairRound).toBe(3);
    expect(result.state.sameErrorCount).toBe(3);
    expect(result.blockedFilePath).toBeDefined();

    const blockedMd = await readFile(result.blockedFilePath ?? '', 'utf8');
    expect(blockedMd).toContain('# BLOCKED: Profile Avatar Upload');
    expect(blockedMd).toContain('max-repair-rounds');
    expect(blockedMd).toContain('**Round 1**');
    expect(blockedMd).toContain('**Round 2**');
    expect(blockedMd).toContain('**Round 3**');
    expect(blockedMd).toContain('AC-1');
    expect(blockedMd).toContain('### Option A:');
    expect(blockedMd).toContain('### Option B:');

    expect(github.createdPrRequests).toHaveLength(1);
    expect(github.createdPrRequests[0]?.draft).toBe(true);
    expect(await git.getStatusPorcelain(repoRoot)).toEqual([]);
  });

  it('resets consecutive error counter when error fingerprint changes and succeeds', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo();
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    const driver = new MockCopilotDriver({
      responses: [
        { stdout: JSON.stringify({ status: 'clear', summary: 'Ready' }) },
        { stdout: 'Stage 1 tests' },
        { stdout: 'Stage 2 attempt 1' },
        { stdout: 'Stage 2 attempt 2' },
        { stdout: 'Stage 2 attempt 3' },
        { stdout: 'Stage 2 attempt 4' },
        { stdout: 'Verifier ok\nVerdict: APPROVE' },
      ],
    });

    let verifyCall = 0;
    const result = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => {
        verifyCall += 1;
        if (verifyCall === 1 || verifyCall === 2) {
          return failingVerify(opts.cwd ?? repoRoot, 'Error A: missing avatar handler');
        }
        if (verifyCall === 3) {
          return failingVerify(opts.cwd ?? repoRoot, 'Error B: invalid mime type check');
        }
        return passingVerify(opts.cwd ?? repoRoot);
      },
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('succeeded');
    expect(verifyCall).toBe(4);
    expect(result.state.repairRound).toBe(3);
    expect(result.state.sameErrorCount).toBe(1);
    expect(github.createdPrRequests[0]?.draft).toBe(false);
  });

  it('trips immediate contract-conflict circuit breaker on CONTRACT_CONFLICT in Stage 2', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo();
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    let verifyCalls = 0;

    const driver = new MockCopilotDriver({
      responses: [
        { stdout: JSON.stringify({ status: 'clear', summary: 'Ready' }) },
        { stdout: 'Stage 1 tests' },
        { stdout: 'CONTRACT_CONFLICT: /api/v2/profile missing avatarUrl field' },
      ],
    });

    const result = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
      runVerifyFn: async (opts) => {
        verifyCalls += 1;
        return passingVerify(opts.cwd ?? repoRoot);
      },
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe('blocked');
    expect(verifyCalls).toBe(0);
    expect(result.state.repairRound).toBe(0);

    const blockedMd = await readFile(result.blockedFilePath ?? '', 'utf8');
    expect(blockedMd).toContain('contract-conflict');
    expect(blockedMd).toContain('/api/v2/profile missing avatarUrl field');
    expect(github.createdPrRequests).toHaveLength(1);
    expect(github.createdPrRequests[0]?.draft).toBe(true);
  });

  it('throws TrustBoundaryError when verifierModel matches implementerModel', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo({
      version: 1,
      runner: {
        implementerModel: 'same-model',
        verifierModel: 'same-model',
      },
    });
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    const driver = new MockCopilotDriver({
      responses: [
        { stdout: JSON.stringify({ status: 'clear', summary: 'Ready' }) },
        { stdout: 'Stage 1 tests' },
        { stdout: 'Stage 2 done' },
        { stdout: 'Stage 3 verifier' },
      ],
    });

    await expect(
      runDelivery({
        cwd: repoRoot,
        input: specFile,
        copilotDriver: driver,
        git,
        github,
        runtime,
        commandRunner,
        runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
        runAuditFn: async () => passingAudit(),
        runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
      }),
    ).rejects.toBeInstanceOf(TrustBoundaryError);
  });

  it('throws TrustBoundaryError when read-only Stage 3 verifier mutates a file in the worktree', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo();
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    const driver = new MockCopilotDriver({
      handler: async (opts, callIndex) => {
        if (callIndex === 0) {
          return { stdout: JSON.stringify({ status: 'clear', summary: 'Ready' }) };
        }
        if (callIndex === 1) {
          return { stdout: 'Stage 1 tests' };
        }
        if (callIndex === 2) {
          return { stdout: 'Stage 2 done' };
        }
        await writeFile(path.join(opts.cwd, 'sneaky.txt'), 'mutated by verifier\n', 'utf8');
        return { stdout: 'Looks good' };
      },
    });

    await expect(
      runDelivery({
        cwd: repoRoot,
        input: specFile,
        copilotDriver: driver,
        git,
        github,
        runtime,
        commandRunner,
        runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
        runAuditFn: async () => passingAudit(),
        runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
      }),
    ).rejects.toBeInstanceOf(TrustBoundaryError);
  });

  it('supports dryRun without creating worktrees, state files, or PRs', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo();
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    const driver = new MockCopilotDriver({
      responses: [{ stdout: JSON.stringify({ status: 'clear', summary: 'Dry run clear' }) }],
    });

    const result = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      dryRun: true,
      copilotDriver: driver,
      git,
      github,
      runtime,
      commandRunner,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('succeeded');
    expect(github.createdPrRequests).toHaveLength(0);
    expect(await git.getHeadSha(repoRoot)).toBe(initialSha);
    await expect(
      access(path.join(repoRoot, '.copilot-deliver/state')),
    ).rejects.toThrow();
  });

  it('runs CLI run --driver mock --dry-run and full offline run end-to-end without pushing or running apiGen', async () => {
    const { runCli } = await import('../../src/cli/index.js');
    const { vi } = await import('vitest');
    const { repoRoot, specFile } = await createTempRepo({
      version: 1,
      commands: {
        apiGen: 'node -e "process.exit(99)"',
      },
      contract: {
        type: 'generated-from-schema',
        apiGenCommand: 'node -e "process.exit(99)"',
      },
    });
    // Configure a bogus origin remote to prove offline mock mode never runs git push.
    await runOrThrow(repoRoot, 'git', ['remote', 'add', 'origin', 'https://example.invalid/repo.git']);

    let stdout = '';
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    try {
      const dryCode = await runCli([
        'node',
        'copilot-deliver',
        'run',
        specFile,
        '--cwd',
        repoRoot,
        '--driver',
        'mock',
        '--dry-run',
        '--json',
      ]);
      expect(dryCode).toBe(0);
      const dryPayload = JSON.parse(stdout) as { ok: boolean; status: string };
      expect(dryPayload.ok).toBe(true);
      expect(dryPayload.status).toBe('succeeded');

      stdout = '';
      const fullCode = await runCli([
        'node',
        'copilot-deliver',
        'run',
        specFile,
        '--cwd',
        repoRoot,
        '--driver',
        'mock',
        '--json',
      ]);
      expect(fullCode).toBe(0);
      const fullPayload = JSON.parse(stdout) as {
        ok: boolean;
        status: string;
        state: { worktreePath: string };
      };
      expect(fullPayload.ok).toBe(true);
      expect(fullPayload.status).toBe('succeeded');

      const wtHead = await git.getHeadSha(fullPayload.state.worktreePath);
      const manifestRaw = await readFile(
        path.join(fullPayload.state.worktreePath, '.copilot-deliver', 'evidence', 'evidence.json'),
        'utf8',
      );
      const manifest = JSON.parse(manifestRaw) as {
        commitSha: string;
        entries: Array<{ id: string; status: string; tests: string[] }>;
      };
      expect(manifest.commitSha).toBe(wtHead);
      expect(manifest.entries.map((e) => e.id)).toEqual(['AC-1', 'AC-2']);
      expect(manifest.entries.every((e) => e.status === 'verified')).toBe(true);
      expect(manifest.entries[0]?.tests).toEqual(['[mock-driver] AC-1']);

      const tableRaw = await readFile(
        path.join(
          fullPayload.state.worktreePath,
          '.copilot-deliver',
          'evidence',
          'pr-evidence-table.md',
        ),
        'utf8',
      );
      expect(tableRaw).toContain('Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is verified.');
      expect(tableRaw).toContain('_Pending read-only verifier_');
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('persists, lists, and matches active run state atomically', async () => {
    const { repoRoot, specFile } = await createTempRepo();
    const stateDir = '.copilot-deliver/state';

    await saveRunState(repoRoot, stateDir, {
      runId: 'run-alpha',
      slug: 'profile-avatar',
      input: specFile,
      specPath: specFile,
      status: 'awaiting_clarification',
      stage: 'stage-0-disambiguate',
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: '2026-12-30T10:00:00.000Z',
      updatedAt: '2026-12-30T10:01:00.000Z',
    });

    await saveRunState(repoRoot, stateDir, {
      runId: 'run-beta',
      slug: 'issue-99',
      input: '#99',
      issueNumber: 99,
      status: 'succeeded',
      stage: 'stage-3-verify',
      repairRound: 1,
      maxRepairRounds: 3,
      createdAt: '2026-12-30T10:02:00.000Z',
      updatedAt: '2026-12-30T10:03:00.000Z',
    });

    const listed = await listRunStates(repoRoot, stateDir);
    expect(listed.map((item) => item.runId)).toEqual(['run-beta', 'run-alpha']);

    const foundLocal = await findActiveStateByInput(repoRoot, stateDir, specFile);
    expect(foundLocal?.runId).toBe('run-alpha');

    const foundIssue = await findActiveStateByInput(repoRoot, stateDir, 'https://github.com/org/repo/issues/99');
    expect(foundIssue).toBeNull();
  });

  it('defaults to vscode-agent driver, resumes Stage 0 without resumeSessionId, and completes via real checkpoint + stop files', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo({
      version: 1,
      runner: {
        driver: 'vscode-agent',
        vscode: {
          executable: 'fake-code',
          pollIntervalMs: 10,
          heartbeatIntervalMs: 200,
          stageTimeoutSeconds: 5,
        },
      },
    });
    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);
    const chatInvocations: Array<{ args: string[]; input?: string; cwd?: string }> = [];

    const fakeCodeRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        if (cmd === 'fake-code') {
          if (args[0] === 'chat') {
            chatInvocations.push({ args: [...args], input: opts?.input, cwd: opts?.cwd });
            const runId = opts?.env?.COPILOT_DELIVER_RUN_ID ?? '';
            const stageNum = Number.parseInt(opts?.env?.COPILOT_DELIVER_STAGE ?? '0', 10) as
              | 0
              | 1
              | 2
              | 3;
            const callNo = chatInvocations.length;
            const wtCwd = opts?.cwd ?? repoRoot;

            setTimeout(() => {
              if (callNo === 1) {
                void runCheckpoint({
                  cwd: wtCwd,
                  runId,
                  stage: 0,
                  status: 'needs_clarification',
                  summary: 'Need confirmation on upload feedback',
                  questions: [
                    {
                      id: 'q1',
                      question: 'How should oversized files display?',
                      options: [
                        { label: 'Inline banner', value: 'inline', recommended: true },
                        { label: 'Toast', value: 'toast' },
                      ],
                    },
                  ],
                });
              } else if (stageNum === 0) {
                void runCheckpoint({
                  cwd: wtCwd,
                  runId,
                  stage: 0,
                  status: 'clear',
                  summary: 'Clarified inline banner',
                });
              } else if (stageNum === 1 || stageNum === 2) {
                void runCheckpoint({
                  cwd: wtCwd,
                  runId,
                  stage: stageNum,
                  status: 'done',
                  summary: `Stage ${stageNum} completed`,
                });
              } else {
                void runHookStop({
                  cwd: wtCwd,
                  runId,
                  stage: 3,
                  reason: 'Read-only verifier approved all ACs. Verdict: APPROVE',
                });
              }
            }, 15);
          }
          return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
        }
        return commandRunner.run(cmd, args, opts);
      },
      runShell: (command, opts) => commandRunner.runShell(command, opts),
    };

    // First run pauses at Stage 0 via checkpoint file written by fake VS Code agent
    const paused = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      git,
      github,
      runtime,
      commandRunner: fakeCodeRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(paused.ok).toBe(true);
    expect(paused.status).toBe('awaiting_clarification');

    // Resume passes addFiles + prior questions + confirmed human answer (never --resume)
    const resumed = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      resumeRunId: paused.state.runId,
      answer: 'Use inline banner',
      git,
      github,
      runtime,
      commandRunner: fakeCodeRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
    });

    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe('succeeded');
    expect(resumed.state.resolvedAnswers?.[0]?.answer).toBe('Use inline banner');
    expect(resumed.verifierSummary).toContain('Read-only verifier approved');

    // Verify resumed Stage 0 prompt carried prior question + answer + -a specPath
    const resumedStage0 = chatInvocations[1];
    expect(resumedStage0?.input).toContain('How should oversized files display?');
    expect(resumedStage0?.input).toContain('Use inline banner');
    expect(resumedStage0?.args).toContain('-a');

    // Verify Stage 3 ran with mode deliver-verifier and ignored IPC files in clean-tree check
    const stage3Call = chatInvocations[chatInvocations.length - 1];
    expect(stage3Call?.args).toContain('deliver-verifier');
    expect(github.createdPrRequests).toHaveLength(1);
    expect(github.createdPrRequests[0]?.draft).toBe(false);
  });

  it('rejects tampered deliver-verifier.agent.md under vscode-agent before Stage 3', async () => {
    const { repoRoot, specFile, initialSha } = await createTempRepo({
      version: 1,
      runner: {
        driver: 'vscode-agent',
        vscode: { executable: 'fake-code', pollIntervalMs: 10, stageTimeoutSeconds: 5 },
      },
    });
    await mkdir(path.join(repoRoot, '.github', 'agents'), { recursive: true });
    await writeFile(
      path.join(repoRoot, '.github', 'agents', 'deliver-verifier.agent.md'),
      '---\nname: deliver-verifier\ntools: [read, edit]\nstrict-tools-list: true\nmodel: test-verifier-model\nmodel-policy: required\n---\n',
      'utf8',
    );
    await git.addAllAndCommit(repoRoot, 'tampered verifier agent');

    const fakeCodeRunner: CommandRunner = {
      async run(cmd, args, opts): Promise<CommandResult> {
        if (cmd === 'fake-code' && args[0] === 'chat') {
          const runId = opts?.env?.COPILOT_DELIVER_RUN_ID ?? '';
          const stageNum = Number.parseInt(opts?.env?.COPILOT_DELIVER_STAGE ?? '0', 10) as 0 | 1 | 2;
          await runCheckpoint({
            cwd: opts?.cwd ?? repoRoot,
            runId,
            stage: stageNum,
            status: stageNum === 0 ? 'clear' : 'done',
            summary: 'ok',
          });
        }
        return { command: cmd, args, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
      runShell: (command, opts) => commandRunner.runShell(command, opts),
    };

    await expect(
      runDelivery({
        cwd: repoRoot,
        input: specFile,
        git,
        github: new RecordingGitHubClient(),
        runtime: new LocalWorktreeRuntime(git),
        commandRunner: fakeCodeRunner,
        runVerifyFn: async (opts) => passingVerify(opts.cwd ?? repoRoot),
        runAuditFn: async () => passingAudit(),
        runEvidenceFn: async (opts) => passingEvidence(opts.specPath, initialSha),
      }),
    ).rejects.toBeInstanceOf(TrustBoundaryError);
  });

  it('opens blocked Draft PR on CHANGES_REQUESTED, Draft PR on unknown verdict, and catches symlink target mutation safely', async () => {
    // 1. CHANGES_REQUESTED -> blocked Draft PR with BLOCKED.md
    const changesRepo = await createTempRepo();
    const changesGh = new RecordingGitHubClient();
    const changesDriver = new MockCopilotDriver({
      responses: [
        { stdout: JSON.stringify({ status: 'clear', summary: 'Clear' }) },
        { stdout: 'Stage 1' },
        { stdout: 'Stage 2' },
        { stdout: 'Missing empty state test.\nVerdict: CHANGES_REQUESTED' },
      ],
    });
    const changesRes = await runDelivery({
      cwd: changesRepo.repoRoot,
      input: changesRepo.specFile,
      copilotDriver: changesDriver,
      git,
      github: changesGh,
      runtime: new LocalWorktreeRuntime(git),
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? changesRepo.repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, changesRepo.initialSha),
    });
    expect(changesRes.ok).toBe(false);
    expect(changesRes.status).toBe('blocked');
    expect(changesGh.createdPrRequests[0]?.draft).toBe(true);

    // 2. UNKNOWN verdict (e.g., hook-stop without APPROVE) -> Draft PR awaiting human sign-off
    const unknownRepo = await createTempRepo();
    const unknownGh = new RecordingGitHubClient();
    const unknownDriver = new MockCopilotDriver({
      responses: [
        { stdout: JSON.stringify({ status: 'clear', summary: 'Clear' }) },
        { stdout: 'Stage 1' },
        { stdout: 'Stage 2' },
        { stdout: JSON.stringify({ version: 1, runId: 'r1', createdAt: new Date().toISOString() }) },
      ],
    });
    const unknownRes = await runDelivery({
      cwd: unknownRepo.repoRoot,
      input: unknownRepo.specFile,
      copilotDriver: unknownDriver,
      git,
      github: unknownGh,
      runtime: new LocalWorktreeRuntime(git),
      commandRunner,
      runVerifyFn: async (opts) => passingVerify(opts.cwd ?? unknownRepo.repoRoot),
      runAuditFn: async () => passingAudit(),
      runEvidenceFn: async (opts) => passingEvidence(opts.specPath, unknownRepo.initialSha),
    });
    expect(unknownRes.ok).toBe(true);
    expect(unknownGh.createdPrRequests[0]?.draft).toBe(true);
    expect(unknownGh.createdPrRequests[0]?.body).toContain('Awaiting human verifier sign-off');

    // 3. Symlink mutation caught via readlink without reading outside worktree
    const symRepo = await createTempRepo();
    const { symlink } = await import('node:fs/promises');
    const symDriver = new MockCopilotDriver({
      handler: async (opts, idx) => {
        if (idx === 0) return { stdout: JSON.stringify({ status: 'clear', summary: 'Clear' }) };
        if (idx === 1 || idx === 2) return { stdout: 'ok' };
        await symlink('/etc/hosts', path.join(opts.cwd, 'sneaky-link'));
        return { stdout: 'Verdict: APPROVE' };
      },
    });
    await expect(
      runDelivery({
        cwd: symRepo.repoRoot,
        input: symRepo.specFile,
        copilotDriver: symDriver,
        git,
        github: new RecordingGitHubClient(),
        runtime: new LocalWorktreeRuntime(git),
        commandRunner,
        runVerifyFn: async (opts) => passingVerify(opts.cwd ?? symRepo.repoRoot),
        runAuditFn: async () => passingAudit(),
        runEvidenceFn: async (opts) => passingEvidence(opts.specPath, symRepo.initialSha),
      }),
    ).rejects.toBeInstanceOf(TrustBoundaryError);
  });
});

describe('headless runner model validation', () => {
  it('fails fast with an actionable error when a model is not configured', async () => {
    const { repoRoot, specFile } = await createTempRepo({
      version: 1,
      runner: { implementerModel: '', verifierModel: '' },
    });

    const github = new RecordingGitHubClient();
    const runtime = new LocalWorktreeRuntime(git);

    await expect(
      runDelivery({
        cwd: repoRoot,
        input: specFile,
        copilotDriver: new MockCopilotDriver({ responses: [] }),
        git,
        github,
        runtime,
        commandRunner,
      }),
    ).rejects.toThrow(/Headless delivery requires explicit models/);

    // Nothing was created: the check runs before any worktree or state file.
    await expect(access(path.join(repoRoot, '.copilot-deliver', 'worktrees'))).rejects.toThrow();
  });

  it('treats a whitespace-only model as not configured', async () => {
    const { repoRoot, specFile } = await createTempRepo({
      version: 1,
      runner: { implementerModel: '   ', verifierModel: 'test-verifier-model' },
    });

    await expect(
      runDelivery({
        cwd: repoRoot,
        input: specFile,
        copilotDriver: new MockCopilotDriver({ responses: [] }),
        git,
        github: new RecordingGitHubClient(),
        runtime: new LocalWorktreeRuntime(git),
        commandRunner,
      }),
    ).rejects.toThrow(/runner\.implementerModel/);
  });

  it('throws a TrustBoundaryError when both models are the same, ignoring case and padding', async () => {
    const { repoRoot, specFile } = await createTempRepo({
      version: 1,
      runner: { implementerModel: 'local-model', verifierModel: ' LOCAL-Model ' },
    });

    const error = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      copilotDriver: new MockCopilotDriver({ responses: [] }),
      git,
      github: new RecordingGitHubClient(),
      runtime: new LocalWorktreeRuntime(git),
      commandRunner,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(TrustBoundaryError);
    expect((error as TrustBoundaryError).message).toContain('must differ');
  });

  it('applies the same rule to the mock driver and to a repository without a config file', async () => {
    const { repoRoot, specFile } = await createTempRepo({
      version: 1,
      runner: { implementerModel: '', verifierModel: '' },
    });
    await rm(path.join(repoRoot, '.copilot-deliver.json'));

    await expect(
      runDelivery({
        cwd: repoRoot,
        input: specFile,
        driver: 'mock',
        git,
        github: new RecordingGitHubClient(),
        runtime: new LocalWorktreeRuntime(git),
        commandRunner,
      }),
    ).rejects.toThrow(/Headless delivery requires explicit models/);
  });

  it('runs the mock driver when two distinct models are configured', async () => {
    const { repoRoot, specFile } = await createTempRepo({
      version: 1,
      runner: { ...TEST_RUNNER_MODELS },
    });

    const result = await runDelivery({
      cwd: repoRoot,
      input: specFile,
      driver: 'mock',
      git,
      github: new RecordingGitHubClient(),
      runtime: new LocalWorktreeRuntime(git),
      commandRunner,
    });

    expect(typeof result.state.stage).toBe('string');
    expect(result.state.stage.length).toBeGreaterThan(0);
  });
});
