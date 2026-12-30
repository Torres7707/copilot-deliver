import { describe, expect, it } from 'vitest';
import {
  CliCopilotDriver,
  MockCopilotDriver,
  Stage0VerdictSchema,
  buildCopilotArgs,
} from '../../src/core/copilot-driver.js';
import type { CommandResult, CommandRunner } from '../../src/core/exec.js';

describe('copilot-driver', () => {
  it('builds exact headless copilot CLI flags', () => {
    const args = buildCopilotArgs({
      prompt: 'Audit diff',
      cwd: '/tmp/repo',
      agent: 'verifier',
      model: 'local-model',
      allowTools: ['read_file', 'search'],
      denyTools: ['edit_file', 'shell'],
      resumeSessionId: 'sess-123',
    });

    expect(args).toEqual([
      '-p',
      'Audit diff',
      '-s',
      '--agent',
      'verifier',
      '--model',
      'local-model',
      '--allow-tool',
      'read_file',
      '--allow-tool',
      'search',
      '--deny-tool',
      'edit_file',
      '--deny-tool',
      'shell',
      '--resume=sess-123',
    ]);
  });

  it('omits -s only when silent is explicitly false', () => {
    expect(buildCopilotArgs({ prompt: 'Hello', cwd: '/tmp', silent: false })).toEqual([
      '-p',
      'Hello',
    ]);
  });

  it('records calls and returns queued responses in MockCopilotDriver', async () => {
    const driver = new MockCopilotDriver({
      responses: [
        { exitCode: 0, stdout: '{"status":"clear"}', sessionId: 's-1' },
        { exitCode: 1, stderr: 'boom' },
      ],
    });

    expect(await driver.isAvailable()).toBe(true);
    driver.available = false;
    expect(await driver.isAvailable()).toBe(false);

    const first = await driver.invoke({ prompt: 'first', cwd: '/a', model: 'm1' });
    const second = await driver.invoke({
      prompt: 'second',
      cwd: '/b',
      resumeSessionId: 's-1',
    });

    expect(driver.calls).toHaveLength(2);
    expect(driver.calls[0]?.prompt).toBe('first');
    expect(first.sessionId).toBe('s-1');
    expect(first.stdout).toBe('{"status":"clear"}');
    expect(second.exitCode).toBe(1);
    expect(second.stderr).toBe('boom');
    expect(second.args).toContain('--resume=s-1');
  });

  it('supports handler callback in MockCopilotDriver', async () => {
    const driver = new MockCopilotDriver({
      handler: (opts, idx) => ({ stdout: `${idx}:${opts.agent ?? 'none'}` }),
    });

    const result = await driver.invoke({ prompt: 'go', cwd: '/repo', agent: 'verifier' });
    expect(result.stdout).toBe('0:verifier');
  });

  it('emits valid Stage 0-3 default responses out of the box when no responses or handler are provided', async () => {
    const driver = new MockCopilotDriver();

    const s0 = await driver.invoke({ prompt: 'deliver-spec-seams', cwd: '/repo', runId: 'r1', stage: 0 });
    expect(Stage0VerdictSchema.parse(JSON.parse(s0.stdout)).status).toBe('clear');
    expect(s0.checkpoint?.status).toBe('clear');
    expect(s0.sessionId).toBe('mock-session-r1');

    const s1 = await driver.invoke({ prompt: 'stage 1', cwd: '/repo', runId: 'r1', stage: 1 });
    expect(s1.checkpoint?.status).toBe('done');
    expect(JSON.parse(s1.stdout)).toMatchObject({ status: 'done', stage: 1 });

    const s2 = await driver.invoke({ prompt: 'stage 2', cwd: '/repo', runId: 'r1', stage: 2 });
    expect(s2.checkpoint?.status).toBe('done');
    expect(JSON.parse(s2.stdout)).toMatchObject({ status: 'done', stage: 2 });

    const s3 = await driver.invoke({
      prompt: 'verify',
      cwd: '/repo',
      runId: 'r1',
      agent: 'deliver-verifier',
    });
    expect(s3.stdout).toContain('Verdict: APPROVE');
    expect(s3.checkpoint?.verifierSummary).toContain('Verdict: APPROVE');

    // defaultResponses: false restores empty stdout behavior
    const silentDriver = new MockCopilotDriver({ defaultResponses: false });
    const empty = await silentDriver.invoke({ prompt: 'stage 0', cwd: '/repo', stage: 0 });
    expect(empty.stdout).toBe('');
  });

  it('F5: keeps programmatic responses, handler, and enqueue() fully compatible with built-in defaults', async () => {
    // 1. Explicit `responses` queue wins; built-in defaults must NOT override it.
    const queued = new MockCopilotDriver({
      responses: [{ exitCode: 0, stdout: '{"status":"clear"}', sessionId: 'q-1' }],
    });
    const firstQueued = await queued.invoke({ prompt: 'deliver-spec-seams', cwd: '/repo', stage: 0 });
    expect(firstQueued.stdout).toBe('{"status":"clear"}');
    expect(firstQueued.sessionId).toBe('q-1');
    expect(firstQueued.checkpoint).toBeUndefined();

    // 2. A handler takes precedence over both the queue and built-in defaults.
    const handled = new MockCopilotDriver({
      handler: (opts, idx) => ({ stdout: `${idx}:${opts.stage ?? 'none'}` }),
    });
    expect((await handled.invoke({ prompt: 'p', cwd: '/repo', stage: 2 })).stdout).toBe('0:2');
    expect((await handled.invoke({ prompt: 'p', cwd: '/repo', stage: 3 })).stdout).toBe('1:3');

    // 3. enqueue() is still consumed first and falls back to built-in defaults when drained.
    const mixed = new MockCopilotDriver();
    mixed.enqueue({ exitCode: 0, stdout: 'queued-stage-0', sessionId: 'e-1' });
    const enqueued = await mixed.invoke({ prompt: 'deliver-spec-seams', cwd: '/repo', stage: 0 });
    expect(enqueued.stdout).toBe('queued-stage-0');
    expect(enqueued.sessionId).toBe('e-1');
    const fallback = await mixed.invoke({ prompt: 'stage 1', cwd: '/repo', runId: 'r2', stage: 1 });
    expect(fallback.checkpoint?.stage).toBe(1);
    expect(fallback.checkpoint?.status).toBe('done');
    expect(fallback.sessionId).toBe('mock-session-r2');
  });

  it('F5 MINOR: infers Stage 3 for verifier prompts and Stage 0 for spec-seams prompts when options.stage is omitted', async () => {
    const driver = new MockCopilotDriver();

    // Verifier identity via prompt marker only (no stage, no agent, no mode).
    const verifier = await driver.invoke({
      prompt: 'You are the independent `deliver-verifier` agent performing a single end-of-run review.',
      cwd: '/repo',
      runId: 'r-infer',
    });
    expect(verifier.stdout).toContain('Verdict: APPROVE');
    expect(verifier.checkpoint?.stage).toBe(3);
    expect(verifier.checkpoint?.verifierSummary).toContain('Verdict: APPROVE');

    // Stage 0 inferred from the skill marker alone.
    const stage0 = await driver.invoke({
      prompt: 'Use the `deliver-spec-seams` skill to evaluate this specification.',
      cwd: '/repo',
      runId: 'r-infer',
    });
    expect(stage0.checkpoint?.stage).toBe(0);
    expect(Stage0VerdictSchema.parse(JSON.parse(stage0.stdout)).status).toBe('clear');

    // An explicit stage always wins over inference.
    const explicit = await driver.invoke({
      prompt: 'You are the independent `deliver-verifier` agent performing a single end-of-run review.',
      cwd: '/repo',
      runId: 'r-infer',
      stage: 1,
    });
    expect(explicit.checkpoint?.stage).toBe(1);
    expect(explicit.checkpoint?.verifierSummary).toBeUndefined();

    // A Stage 0 prompt whose spec body merely mentions the verifier name must not route to Stage 3.
    const stage0WithVerifierMention = await driver.invoke({
      prompt:
        'Use the `deliver-spec-seams` skill to evaluate this specification.\n\n### Full Specification\nThe deliver-verifier agent reviews the PR.',
      cwd: '/repo',
      runId: 'r-infer',
    });
    expect(stage0WithVerifierMention.checkpoint?.stage).toBe(0);

    // Unrecognized prompts still fall back to the generic response.
    const generic = await driver.invoke({ prompt: 'noop', cwd: '/repo' });
    expect(generic.checkpoint).toBeUndefined();
    expect(JSON.parse(generic.stdout)).toMatchObject({ status: 'ok' });
  });

  it('extracts sessionId and checks version in CliCopilotDriver via CommandRunner', async () => {
    const seen: Array<{ cmd: string; args: string[] }> = [];
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        seen.push({ cmd, args });
        if (args[0] === '--version') {
          return { command: cmd, args, stdout: 'copilot 1.0.0\n', stderr: '', exitCode: 0, durationMs: 5 };
        }
        return {
          command: cmd,
          args,
          stdout: 'Done. session_id: abc-999\n',
          stderr: '',
          exitCode: 0,
          durationMs: 25,
        };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };

    const driver = new CliCopilotDriver(fakeRunner);
    expect(await driver.isAvailable()).toBe(true);

    const res = await driver.invoke({ prompt: 'check', cwd: '/repo', model: 'local-model' });
    expect(res.sessionId).toBe('abc-999');
    expect(seen[1]).toEqual({
      cmd: 'copilot',
      args: ['-p', 'check', '-s', '--model', 'local-model'],
    });
  });

  it('validates Stage0VerdictSchema', () => {
    expect(
      Stage0VerdictSchema.parse({
        status: 'clear',
        summary: 'Spec and contract are complete',
        blindspots: [],
      }).status,
    ).toBe('clear');

    expect(
      Stage0VerdictSchema.safeParse({
        status: 'needs_clarification',
        summary: 'Missing error state handling',
      }).success,
    ).toBe(false);

    const validClarification = Stage0VerdictSchema.safeParse({
      status: 'needs_clarification',
      summary: 'Need confirmation on 403 behavior',
      questions: [
        {
          id: 'q1',
          question: 'How should 403 errors render?',
          options: [
            { label: 'Inline banner', value: 'banner', recommended: true },
            { label: 'Redirect to /forbidden', value: 'redirect' },
          ],
        },
      ],
    });
    expect(validClarification.success).toBe(true);
  });
});
