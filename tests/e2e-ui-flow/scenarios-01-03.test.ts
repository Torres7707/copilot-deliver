import { lstat, mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkUpgradeAssets } from '../../src/init/flow-copy.js';
import { runUiPreflight } from '../../src/doctor/index.js';
import { UiEnvelopeSchema } from '../../src/ui/protocol.js';
import { runUiCommand } from '../../src/ui/transition.js';
import { loadUiRunState } from '../../src/ui/store.js';
import {
  EVIDENCE_DIR,
  STATE_DIR,
  cleanupTempDirs,
  fileSha256,
  git,
  gitHead,
  initGitRepo,
  listFiles,
  makePolicyDependencies,
  makeTempDir,
  pathExists,
  readFileAt,
  readJsonAt,
  readyPreflight,
  runCliProcess,
  sha256,
  snapshotFiles,
  writeFileAt,
} from './helpers.js';
import {
  ORDER_BASELINE_SRC,
  ORDER_GREEN_SRC,
  ORDER_MOBILE_BROKEN_SRC,
  ORDER_TEST_FILE,
  createOrderExportFixture,
} from './order-export-fixture.js';

afterEach(cleanupTempDirs);

const VENDOR_MODEL_ID =
  /\b(gpt-[0-9]|claude-[0-9]|claude-(sonnet|opus|haiku)|gemini-[0-9]|o[134]-mini|o[134]\b|deepseek-|llama-[0-9]|qwen[0-9]|grok-[0-9])/i;

describe('Scenario 1 — fresh init', { timeout: 60_000 }, () => {
  it('packaged init --yes writes the governance baseline and a second --dry-run produces zero diff', async () => {
    const dir = await makeTempDir('copilot-deliver-e2e-init-');
    await writeFileAt(
      dir,
      'package.json',
      `${JSON.stringify({ name: 'fresh-e2e', private: true, scripts: { test: 'vitest run' } }, null, 2)}\n`,
    );

    const first = await runCliProcess(['init', '--cwd', dir, '--yes', '--json']);
    expect(first.code, first.stderr).toBe(0);
    const payload = JSON.parse(first.stdout) as {
      ok: boolean;
      writtenFiles: string[];
      skippedFiles: string[];
      plan: { actions: Array<{ path: string }> };
    };
    expect(payload.ok).toBe(true);
    expect(payload.writtenFiles).toHaveLength(20);
    expect(payload.writtenFiles).toEqual(
      expect.arrayContaining([
        '.copilot-deliver.json',
        '.github/CODEOWNERS',
        '.github/agents/deliver.agent.md',
        '.github/agents/deliver-verifier.agent.md',
        '.github/prompts/deliver.prompt.md',
        '.github/prompts/deliver-verifier.prompt.md',
        '.github/skills/deliver/SKILL.md',
        '.github/skills/grill-spec/SKILL.md',
        '.github/hooks/hooks.json',
        '.vscode/settings.json',
        'docs/specs/_template.md',
        'scripts/verify.sh',
      ]),
    );

    // Governance baseline: enforce config, no default approval, UI hooks without duplicates.
    const config = await readJsonAt<{
      mode: string;
      runner: { implementerModel: string; verifierModel: string; maxRepairRounds: number };
      waivers: unknown[];
    }>(dir, '.copilot-deliver.json');
    expect(config.mode).toBe('enforce');
    expect(config.runner.implementerModel).toBe('');
    expect(config.runner.verifierModel).toBe('');
    expect(config.runner.maxRepairRounds).toBe(3);
    expect(config.waivers).toEqual([]);
    expect(await pathExists(path.join(dir, '.github/copilot-deliver/trusted-specs.json'))).toBe(false);

    const hooks = await readJsonAt<{
      version: number;
      hooks: {
        preToolUse: Array<{ command: string }>;
        stop: Array<{ command: string }>;
        agentStop: Array<{ command: string }>;
      };
    }>(dir, '.github/hooks/hooks.json');
    expect(hooks.version).toBe(1);
    expect(Object.keys(hooks.hooks).sort()).toEqual(['agentStop', 'preToolUse', 'stop']);
    expect(hooks.hooks.preToolUse).toHaveLength(1);
    expect(hooks.hooks.stop).toHaveLength(1);
    expect(hooks.hooks.agentStop).toHaveLength(1);
    expect(hooks.hooks.preToolUse[0]?.command).toContain('hook-pre-tool');
    expect(hooks.hooks.agentStop[0]?.command).toContain('hook-stop');

    const settings = await readJsonAt<{
      'chat.tools.terminal.autoApprove': Record<string, boolean>;
    }>(dir, '.vscode/settings.json');
    const autoApprove = settings['chat.tools.terminal.autoApprove'];
    expect(Object.keys(autoApprove).some((key) => /copilot-deliver ui/i.test(key))).toBe(false);
    expect(Object.keys(autoApprove).some((key) => /\bapprove\b|\btrust\b/i.test(key))).toBe(false);
    expect(autoApprove['git push']).toBe(false);
    expect(autoApprove['rm -rf']).toBe(false);

    for (const rel of payload.writtenFiles) {
      const content = await readFileAt(dir, rel);
      expect(content, rel).not.toMatch(/^\s*model:\s*\S+/im);
      expect(content, rel).not.toMatch(VENDOR_MODEL_ID);
      expect(content, rel).not.toMatch(/\/Users\/|\/home\/|Application Support\/Code|User\/settings\.json/);
    }

    const before = await snapshotFiles(dir, { ignore: ['.copilot-deliver'] });
    const second = await runCliProcess(['init', '--cwd', dir, '--dry-run', '--json']);
    expect(second.code, second.stderr).toBe(0);
    const replanned = JSON.parse(second.stdout) as {
      ok: boolean;
      dryRun: boolean;
      writtenFiles: string[];
      plan: { actions: Array<{ action: string }> };
    };
    expect(replanned.ok).toBe(true);
    expect(replanned.dryRun).toBe(true);
    expect(replanned.writtenFiles).toEqual([]);
    expect(replanned.plan.actions.filter((action) => action.action !== 'skip')).toEqual([]);
    expect(await snapshotFiles(dir, { ignore: ['.copilot-deliver'] })).toEqual(before);
  });

  it('missing code/copilot CLIs do not block the doctor vscode-ui readiness or runUiPreflight', async () => {
    const dir = await makeTempDir('copilot-deliver-e2e-doctor-');
    await writeFileAt(dir, 'package.json', `${JSON.stringify({ name: 'doctor-e2e', private: true })}\n`);
    const init = await runCliProcess(['init', '--cwd', dir, '--yes', '--json']);
    expect(init.code, init.stderr).toBe(0);
    await initGitRepo(dir);

    const binDir = await makeTempDir('copilot-deliver-e2e-bin-');
    let gitBinary = '';
    for (const segment of (process.env.PATH ?? '').split(path.delimiter)) {
      const candidate = path.join(segment, 'git');
      if (await pathExists(candidate)) {
        gitBinary = candidate;
        break;
      }
    }
    expect(gitBinary).not.toBe('');
    await mkdir(binDir, { recursive: true });
    await symlink(gitBinary, path.join(binDir, 'git'));
    const home = await makeTempDir('copilot-deliver-e2e-home-');

    const doctor = await runCliProcess(['doctor', '--cwd', dir, '--json'], {
      env: { ...process.env, PATH: binDir, HOME: home, COPILOT_DELIVER_LOG: '0' },
    });
    const report = JSON.parse(doctor.stdout) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
      modes: Array<{ id: string; ready: boolean; missingChecks: string[] }>;
    };
    const check = (id: string) => report.checks.find((entry) => entry.id === id);
    expect(check('vscode-cli')?.status).not.toBe('pass');
    expect(check('copilot-cli')?.status).not.toBe('pass');
    expect(check('git')?.status).toBe('pass');
    expect(report.modes.find((mode) => mode.id === 'vscode-ui')).toMatchObject({
      ready: true,
      missingChecks: [],
    });
    expect(report.modes.find((mode) => mode.id === 'vscode-agent')?.ready).toBe(false);
    expect(report.modes.find((mode) => mode.id === 'copilot-cli')?.ready).toBe(false);

    const preflight = await runUiPreflight({
      cwd: dir,
      nodeVersion: process.version,
    });
    expect(preflight.ready).toBe(true);
    expect(preflight.staticReadiness.blockers).toEqual([]);
    expect(preflight.capabilities.nativeHandoffCard).toMatchObject({
      status: 'disabled',
      enabled: false,
    });
    expect(preflight.capabilities.independentPass).toMatchObject({
      status: 'disabled',
      enabled: false,
    });
    expect(preflight.authorization).toMatchObject({
      humanApprovalVerified: false,
      independentPassEnabled: false,
    });
  });
});

const CUSTOM_CONFIG = `${JSON.stringify(
  {
    version: 1,
    mode: 'enforce',
    customTeamFlag: true,
    commands: { test: 'echo custom-suite' },
    runner: { implementerModel: 'team-implementer', verifierModel: 'team-verifier' },
  },
  null,
  2,
)}\n`;
const CUSTOM_SETTINGS = `${JSON.stringify(
  { 'editor.tabSize': 4, 'chat.tools.terminal.autoApprove': { 'rm -rf': true } },
  null,
  2,
)}\n`;
const REMEDIATED_SETTINGS = `${JSON.stringify({ 'editor.tabSize': 4 }, null, 2)}\n`;
const CUSTOM_GRILL = '---\nname: grill-spec\ndescription: team-owned interview flow\n---\n# Team Grill\n';
const CUSTOM_SEAMS = '---\nname: deliver-spec-seams\ndescription: older team skill\n---\n# Team seams\n';
const LEGACY_HOOKS = `${JSON.stringify(
  {
    version: 1,
    hooks: {
      preToolUse: [
        { type: 'command', command: 'node ./scripts/dev-hooks.mjs guard' },
        { type: 'command', command: 'pnpm exec copilot-deliver hook-pre-tool' },
      ],
      stop: [{ type: 'command', command: 'node ./scripts/dev-hooks.mjs stop-signal' }],
    },
  },
  null,
  2,
)}\n`;
const LEGACY_DELIVER_AGENT =
  '---\nname: deliver\ndescription: old\nhandoffs:\n  - label: x\n    agent: deliver-verifier\n    send: false\n---\n# stale\n';
const OLD_RUN = `${JSON.stringify({ runId: 'run-old-012', status: 'paused', stage: 'stage-2-implement' })}\n`;

interface LegacySeed {
  dir: string;
  before: Record<string, string>;
}

async function seedLegacy012Project(): Promise<LegacySeed> {
  const dir = await makeTempDir('copilot-deliver-e2e-upgrade-');
  await writeFileAt(
    dir,
    'package.json',
    `${JSON.stringify({ name: 'legacy-app', devDependencies: { copilotDeliver: '0.1.2' } }, null, 2)}\n`,
  );
  await writeFileAt(dir, '.copilot-deliver.json', CUSTOM_CONFIG);
  await writeFileAt(dir, '.vscode/settings.json', CUSTOM_SETTINGS);
  await writeFileAt(dir, '.gitignore', 'node_modules/\ndist/\n');
  await writeFileAt(dir, '.github/hooks/hooks.json', LEGACY_HOOKS);
  await writeFileAt(dir, '.github/agents/deliver.agent.md', LEGACY_DELIVER_AGENT);
  await writeFileAt(dir, '.github/skills/grill-spec/SKILL.md', CUSTOM_GRILL);
  await writeFileAt(dir, '.github/skills/deliver-spec-seams/SKILL.md', CUSTOM_SEAMS);
  await writeFileAt(dir, '.github/CODEOWNERS', 'package.json @acme/owners\n');
  await writeFileAt(dir, 'docs/feature-map.md', '# Team Feature Map\n\nKeep our rows.\n');
  await writeFileAt(dir, 'tests/custom.test.ts', '// custom test\n');
  await writeFileAt(dir, '.copilot-deliver/state/runs/run-old-012.json', OLD_RUN);
  await writeFileAt(dir, '.copilot-deliver/signals/stop-old.json', '{"runId":"run-old-012"}\n');
  const before = await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] });
  return { dir, before };
}

describe('Scenario 2 — 0.1.2 upgrade', { timeout: 90_000 }, () => {
  it('refuses hazardous 0.1.2 upgrades even with --yes, then clean upgrade preserves custom files; second dry-run zero diff; rollback restores remediated baseline', async () => {
    const { dir, before } = await seedLegacy012Project();

    const dry = await runCliProcess(['init', '--cwd', dir, '--upgrade', '--dry-run', '--json']);
    expect(dry.code, dry.stderr).toBe(0);
    const plan = JSON.parse(dry.stdout) as {
      ok: boolean;
      dryRun: boolean;
      writtenFiles: string[];
      plan: {
        actions: Array<{ path: string; action: string }>;
        warnings: string[];
        preservedCustomSkills: string[];
      };
    };
    expect(plan.ok).toBe(true);
    expect(plan.dryRun).toBe(true);
    expect(plan.writtenFiles).toEqual([]);
    expect(plan.plan.actions.some((action) => action.path === '.github/skills/grill-spec/SKILL.md')).toBe(true);
    expect(plan.plan.preservedCustomSkills).toEqual(
      expect.arrayContaining([
        '.github/skills/grill-spec/SKILL.md',
        '.github/skills/deliver-spec-seams/SKILL.md',
      ]),
    );
    const warnings = plan.plan.warnings.join('\n');
    expect(warnings).toMatch(/mixed assets/i);
    expect(warnings).toMatch(/legacy-stop|legacy stop/i);
    expect(warnings).toMatch(/model-less-handoff|model-less/i);
    expect(warnings).toMatch(/overbroad-allow|auto-approves/i);
    expect(warnings).toMatch(/custom-skill|custom .*team-owned/i);
    expect(await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] })).toEqual(before);

    // BR1: blocking hazards stop the upgrade even with --yes; exit 1, ok false, nothing written, no manifest.
    const refused = await runCliProcess(['init', '--cwd', dir, '--upgrade', '--yes', '--json']);
    expect(refused.code).toBe(1);
    const refusedPayload = JSON.parse(refused.stdout) as {
      ok: boolean;
      writtenFiles: string[];
      plan: { warnings: string[] };
    };
    expect(refusedPayload.ok).toBe(false);
    expect(refusedPayload.writtenFiles).toEqual([]);
    expect(refusedPayload.plan.warnings.join('\n')).toMatch(/overbroad-allow/i);
    expect(refusedPayload.plan.warnings.join('\n')).toMatch(/model-less-handoff/i);
    expect(await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] })).toEqual(before);
    expect(await pathExists(path.join(dir, '.copilot-deliver/upgrade-rollback.json'))).toBe(false);

    const issues = await checkUpgradeAssets(dir);
    expect(issues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining([
        'legacy-stop',
        'model-less-handoff',
        'overbroad-allow',
        'mixed-assets',
        'custom-skill',
      ]),
    );
    expect(
      issues
        .filter((issue) => issue.blocking === true)
        .map((issue) => issue.kind)
        .sort(),
    ).toEqual(['model-less-handoff', 'overbroad-allow']);

    // Remediate ONLY the two blocking hazards: drop rm -rf auto-approve (keep editor.tabSize) and
    // remove the legacy deliver agent. Everything else stays exactly as seeded.
    await writeFileAt(dir, '.vscode/settings.json', REMEDIATED_SETTINGS);
    await rm(path.join(dir, '.github/agents/deliver.agent.md'));
    const remediatedBefore = await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] });
    expect(remediatedBefore['.vscode/settings.json']).not.toBe(before['.vscode/settings.json']);
    expect(remediatedBefore['.github/agents/deliver.agent.md']).toBeUndefined();
    const remediatedIssues = await checkUpgradeAssets(dir);
    expect(remediatedIssues.filter((issue) => issue.blocking === true)).toEqual([]);
    expect(remediatedIssues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining(['legacy-stop', 'mixed-assets', 'custom-skill']),
    );

    const cleanDry = await runCliProcess(['init', '--cwd', dir, '--upgrade', '--dry-run', '--json']);
    expect(cleanDry.code, cleanDry.stderr).toBe(0);
    const cleanPlan = JSON.parse(cleanDry.stdout) as {
      ok: boolean;
      dryRun: boolean;
      writtenFiles: string[];
      plan: {
        actions: Array<{ path: string; action: string }>;
        warnings: string[];
        preservedCustomSkills: string[];
      };
    };
    expect(cleanPlan.ok).toBe(true);
    expect(cleanPlan.dryRun).toBe(true);
    expect(cleanPlan.writtenFiles).toEqual([]);
    expect(cleanPlan.plan.preservedCustomSkills).toEqual(
      expect.arrayContaining([
        '.github/skills/grill-spec/SKILL.md',
        '.github/skills/deliver-spec-seams/SKILL.md',
      ]),
    );
    expect(
      cleanPlan.plan.actions.some(
        (action) => action.path === '.vscode/settings.json' && action.action !== 'skip',
      ),
    ).toBe(false);
    expect(cleanPlan.plan.actions.map((action) => action.path)).toContain(
      '.vscode/settings.copilot-deliver.recommended.json',
    );
    const cleanWarnings = cleanPlan.plan.warnings.join('\n');
    expect(cleanWarnings).toMatch(/mixed assets/i);
    expect(cleanWarnings).toMatch(/legacy-stop|legacy stop/i);
    expect(cleanWarnings).toMatch(/custom-skill|custom .*team-owned/i);
    expect(cleanWarnings).not.toMatch(/overbroad-allow|model-less-handoff/i);
    expect(await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] })).toEqual(remediatedBefore);

    const applied = await runCliProcess(['init', '--cwd', dir, '--upgrade', '--yes', '--json']);
    expect(applied.code, applied.stderr).toBe(0);
    const appliedPayload = JSON.parse(applied.stdout) as {
      ok: boolean;
      writtenFiles: string[];
      skippedFiles: string[];
    };
    expect(appliedPayload.ok).toBe(true);
    expect(appliedPayload.writtenFiles.length).toBeGreaterThan(0);
    expect(appliedPayload.writtenFiles).not.toContain('.github/skills/grill-spec/SKILL.md');
    expect(appliedPayload.writtenFiles).not.toContain('.vscode/settings.json');
    expect(appliedPayload.writtenFiles).toContain('.github/agents/deliver.agent.md');
    expect(appliedPayload.writtenFiles).toContain('.github/prompts/deliver-verifier.prompt.md');

    // Custom files and old run state survive byte-for-byte against the remediated baseline.
    for (const rel of [
      '.copilot-deliver.json',
      '.vscode/settings.json',
      '.github/skills/grill-spec/SKILL.md',
      '.github/skills/deliver-spec-seams/SKILL.md',
      '.github/CODEOWNERS',
      'docs/feature-map.md',
      'tests/custom.test.ts',
      '.copilot-deliver/state/runs/run-old-012.json',
      '.copilot-deliver/signals/stop-old.json',
    ]) {
      expect(await fileSha256(path.join(dir, rel)), rel).toBe(remediatedBefore[rel]);
    }
    expect(await readJsonAt<Record<string, unknown>>(dir, '.vscode/settings.json')).toEqual({
      'editor.tabSize': 4,
    });
    expect(await readFileAt(dir, '.github/CODEOWNERS')).toBe('package.json @acme/owners\n');
    expect(await readFileAt(dir, 'docs/feature-map.md')).toBe('# Team Feature Map\n\nKeep our rows.\n');

    const hooks = await readJsonAt<{
      hooks: {
        preToolUse: Array<{ command: string }>;
        stop: Array<{ command: string }>;
        agentStop: Array<{ command: string }>;
      };
    }>(dir, '.github/hooks/hooks.json');
    expect(hooks.hooks.preToolUse.map((entry) => entry.command).slice(0, 2)).toEqual([
      'node ./scripts/dev-hooks.mjs guard',
      'pnpm exec copilot-deliver hook-pre-tool',
    ]);
    expect(hooks.hooks.stop.map((entry) => entry.command)).toEqual([
      'node ./scripts/dev-hooks.mjs stop-signal',
    ]);
    expect(hooks.hooks.agentStop[0]?.command).toContain('hook-stop');

    const deliverAgent = await readFileAt(dir, '.github/agents/deliver.agent.md');
    expect(deliverAgent).toContain('copilot-deliver ui next');
    expect(deliverAgent).not.toMatch(/^handoffs:\s*$/m);
    expect(deliverAgent).not.toMatch(/^\s*send:\s*(?:false|true)\s*$/m);
    expect(deliverAgent).not.toMatch(/^\s*model:\s*\S+/m);
    const verifierPrompt = await readFileAt(dir, '.github/prompts/deliver-verifier.prompt.md');
    expect(verifierPrompt).toContain('{{packetSha256}}');
    expect(verifierPrompt).toMatch(/unverified/i);

    // Second dry-run is empty and writes nothing.
    const afterUpgrade = await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] });
    const secondDry = await runCliProcess(['init', '--cwd', dir, '--upgrade', '--dry-run', '--json']);
    expect(secondDry.code, secondDry.stderr).toBe(0);
    const secondPlan = JSON.parse(secondDry.stdout) as {
      writtenFiles: string[];
      plan: { actions: Array<{ action: string }> };
    };
    expect(secondPlan.writtenFiles).toEqual([]);
    expect(secondPlan.plan.actions.filter((action) => action.action !== 'skip')).toEqual([]);
    expect(await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] })).toEqual(afterUpgrade);

    // Rollback restores exact prior state (matching the remediated baseline snapshot).
    const rolled = await runCliProcess(['init', '--cwd', dir, '--rollback', '--yes', '--json']);
    expect(rolled.code, rolled.stderr).toBe(0);
    const rolledPayload = JSON.parse(rolled.stdout) as { ok: boolean; writtenFiles: string[] };
    expect(rolledPayload.ok).toBe(true);
    expect([...rolledPayload.writtenFiles].sort()).toEqual([...appliedPayload.writtenFiles].sort());
    expect(await snapshotFiles(dir, { ignore: ['.copilot-deliver/logs'] })).toEqual(remediatedBefore);
    expect(await pathExists(path.join(dir, '.copilot-deliver/upgrade-rollback.json'))).toBe(false);
  });
});

describe('Scenario 3 — demo order export snapshot', { timeout: 120_000 }, () => {
  it('State A read-only adopts the registered spec, runs red->green, whitelist commit H and seals immutable round-1 with external digest', async () => {
    const fixture = await createOrderExportFixture();
    const { dir, baseSha, specPath, specSha } = fixture;
    const deps = makePolicyDependencies({
      state: 'A',
      reviewedCommit: baseSha,
      baseRef: 'refs/remotes/origin/main',
    });
    const specFile = path.join(dir, specPath);
    const specBefore = await lstat(specFile);
    const specBytesBefore = await readFile(specFile);
    const docsSpecsBefore = (await readdir(path.join(dir, 'docs/specs'))).sort();

    const next = await runUiCommand('next', {
      cwd: dir,
      preflight: readyPreflight(),
      approvalDependencies: deps,
    });
    UiEnvelopeSchema.parse(next);
    expect(next.phase).toBe('stage0');
    expect(next.nextAction).toBe('stage0_verdict');
    expect(next.reasonCode).toBe('TRUSTED_SPEC_REGISTERED');
    expect(next.trust).toEqual({
      approvalSource: 'trusted_registry',
      provenance: 'verified_registry',
      writeMode: 'none',
      independentPassEnabled: false,
    });
    expect(next.result).toEqual({ kind: 'in_progress', success: false });
    expect(next.facts).toMatchObject({
      specPath,
      specSha256: specSha,
      approvalRef: `trusted:${specPath}@${specSha}`,
      origin: 'ui_trusted',
      baseSha,
    });

    // Read-only adopt: zero write/copy to docs/specs, regular file at B and worktree both match.
    expect(await readFile(specFile)).toEqual(specBytesBefore);
    const specAfterAdopt = await lstat(specFile);
    expect(specAfterAdopt.ino).toBe(specBefore.ino);
    expect(specAfterAdopt.mode).toBe(specBefore.mode);
    expect(specAfterAdopt.isFile()).toBe(true);
    expect(specAfterAdopt.nlink).toBe(1);
    expect((await readdir(path.join(dir, 'docs/specs'))).sort()).toEqual(docsSpecsBefore);
    expect(sha256(await readFile(specFile))).toBe(specSha);
    expect(sha256(await git(dir, ['show', `${baseSha}:${specPath}`]))).toBe(specSha);

    const runId = next.runId;
    if (runId === null || runId.length === 0) throw new Error('expected a created run id');
    let rev = next.rev;
    let opCounter = 0;
    const step = async (action: string, payload: unknown) => {
      opCounter += 1;
      const envelope = await runUiCommand('step', {
        cwd: dir,
        run: runId,
        rev,
        action,
        op: `op-order-${String(opCounter).padStart(3, '0')}`,
        input: JSON.stringify(payload),
        preflight: readyPreflight(),
        approvalDependencies: deps,
      });
      expect(envelope.result.success).toBe(false);
      rev = envelope.rev;
      return envelope;
    };

    const clear = await step('stage0_verdict', { status: 'clear', summary: 'Contract and 4 ACs readable' });
    expect(clear.phase).toBe('stage1');
    expect(clear.nextAction).toBe('prepare_tests');
    expect(await git(dir, ['symbolic-ref', '--short', 'HEAD'])).toContain('main');

    const prepared = await step('prepare_tests', { acIds: ['AC-1', 'AC-2', 'AC-3', 'AC-4'] });
    const activeScope = prepared.scope;
    expect(prepared.phase).toBe('stage1');
    expect(prepared.nextAction).toBe('record_red');
    expect((await git(dir, ['symbolic-ref', '--short', 'HEAD'])).trim()).toBe('deliver/order-export');
    const branches = (await git(dir, ['branch', '--list', 'deliver/order-export'])).trim();
    expect(branches).toContain('deliver/order-export');

    const testRel = 'tests/order-export.acceptance.spec.mjs';
    await writeFileAt(dir, testRel, ORDER_TEST_FILE);
    const red = await step('record_red', {
      cases: [
        { acId: 'AC-1', testFile: testRel, caseName: 'AC-1 summary counts visible orders', expectedFailure: 'summary count/total' },
        { acId: 'AC-2', testFile: testRel, caseName: 'AC-2 export downloads rows.csv', expectedFailure: 'header/order' },
        { acId: 'AC-3', testFile: testRel, caseName: 'AC-3 CSV escapes fields', expectedFailure: 'CSV quoting' },
        { acId: 'AC-4', testFile: testRel, caseName: 'AC-4 states render', expectedFailure: 'state panel' },
      ],
    });
    expect(red.phase).toBe('stage2');
    expect(red.nextAction).toBe('implement_slice');
    expect(red.facts.status).toBe('real_red');

    // Stage 1 red observation already carries REAL dual-viewport bindings (desktop + mobile).
    const stage1RedReport = await readJsonAt<{
      tests: Array<{ status: string; viewport: string; projectName: string }>;
    }>(dir, 'reports/playwright-report.json');
    expect(stage1RedReport.tests).toHaveLength(8);
    expect(stage1RedReport.tests.every((entry) => entry.status === 'failed')).toBe(true);
    expect(new Set(stage1RedReport.tests.map((entry) => entry.viewport))).toEqual(
      new Set(['1440x900', '390x844']),
    );
    expect(new Set(stage1RedReport.tests.map((entry) => entry.projectName))).toEqual(
      new Set(['desktop', 'mobile']),
    );

    // Partial-viewport must-fail: mobile layout is broken while desktop passes; implement_slice
    // refuses green and reports the bound non-passing case.
    await writeFileAt(dir, 'src/order-export.mjs', ORDER_MOBILE_BROKEN_SRC);
    const partial = await step('implement_slice', {});
    expect(partial.phase).toBe('repair');
    expect(partial.nextAction).toBe('prepare_tests');
    expect(partial.reasonCode).toBe('PRECONDITION_FAILED');
    expect(partial.facts).toMatchObject({ status: 'GREEN_CASE_NOT_PASSED', exitCode: 1 });
    const partialReport = await readJsonAt<{
      tests: Array<{ projectName: string; status: string; viewport: string }>;
    }>(dir, 'reports/playwright-report.json');
    expect(partialReport.tests).toHaveLength(8);
    const desktopPartial = partialReport.tests.filter((entry) => entry.projectName === 'desktop');
    const mobilePartial = partialReport.tests.filter((entry) => entry.projectName === 'mobile');
    expect(desktopPartial).toHaveLength(4);
    expect(mobilePartial).toHaveLength(4);
    expect(desktopPartial.every((entry) => entry.status === 'passed')).toBe(true);
    expect(mobilePartial.every((entry) => entry.status === 'failed')).toBe(true);

    // Revert production to the baseline, re-record red, then apply the genuine dual-viewport fix.
    await writeFileAt(dir, 'src/order-export.mjs', ORDER_BASELINE_SRC);
    const reprepared = await step('prepare_tests', { acIds: ['AC-1', 'AC-2', 'AC-3', 'AC-4'] });
    expect(reprepared.phase).toBe('stage1');
    expect(reprepared.nextAction).toBe('record_red');
    await writeFileAt(dir, testRel, ORDER_TEST_FILE);
    const reRed = await step('record_red', {
      cases: [
        { acId: 'AC-1', testFile: testRel, caseName: 'AC-1 summary counts visible orders', expectedFailure: 'summary count/total' },
        { acId: 'AC-2', testFile: testRel, caseName: 'AC-2 export downloads rows.csv', expectedFailure: 'header/order' },
        { acId: 'AC-3', testFile: testRel, caseName: 'AC-3 CSV escapes fields', expectedFailure: 'CSV quoting' },
        { acId: 'AC-4', testFile: testRel, caseName: 'AC-4 states render', expectedFailure: 'state panel' },
      ],
    });
    expect(reRed.phase).toBe('stage2');
    expect(reRed.facts.status).toBe('real_red');

    await writeFileAt(dir, 'src/order-export.mjs', ORDER_GREEN_SRC);
    const implemented = await step('implement_slice', {});
    expect(implemented.facts.status).toBe('slice_implemented');
    expect(implemented.phase).toBe('stage2');
    expect(implemented.nextAction).toBe('run_gates');

    // Stage 1 green verification accepted every bound dual-viewport case.
    const stage1GreenReport = await readJsonAt<{
      tests: Array<{ status: string; viewport: string; projectName: string }>;
    }>(dir, 'reports/playwright-report.json');
    expect(stage1GreenReport.tests).toHaveLength(8);
    expect(stage1GreenReport.tests.every((entry) => entry.status === 'passed')).toBe(true);
    expect(new Set(stage1GreenReport.tests.map((entry) => entry.viewport))).toEqual(
      new Set(['1440x900', '390x844']),
    );

    const gated = await step('run_gates', {});
    expect(gated.phase).toBe('pending_commit');
    expect(gated.nextAction).toBe('commit');
    expect(gated.facts.status).toBe('gates_passed');

    const committed = await step('commit', {});
    expect(committed.phase).toBe('stage3');
    expect(committed.nextAction).toBe('finalize');
    const headSha = (await gitHead(dir)).trim();
    const facts = committed.facts as { commitSha: string; treeSha: string; changedPaths: string[] };
    expect(facts.commitSha).toBe(headSha);
    expect(facts.changedPaths).toEqual(expect.arrayContaining(['src/order-export.mjs', testRel]));
    const commitTree = (await git(dir, ['show', '--name-only', '--format=', headSha])).trim().split('\n');
    expect(commitTree).toEqual(expect.arrayContaining(['src/order-export.mjs', testRel]));
    expect(commitTree.every((entry) => ['src/order-export.mjs', testRel, specPath].includes(entry))).toBe(true);
    expect((await git(dir, ['rev-parse', `${headSha}^`])).trim()).toBe(baseSha);

    const finalized = await step('finalize', {});
    expect(finalized.phase).toBe('pending_verifier');
    expect(finalized.nextAction).toBe('prepare_handoff');
    expect(finalized.result).toEqual({ kind: 'pending_verifier', success: false });
    expect(finalized.trust.independentPassEnabled).toBe(false);

    const roundDir = path.join(dir, EVIDENCE_DIR, 'ui-v1', activeScope, runId, 'round-1');
    const packetPath = path.join(roundDir, 'packet.json');
    const reportPath = path.join(roundDir, 'report.md');
    const attachmentsDir = path.join(roundDir, 'attachments');
    expect((await lstat(packetPath)).isFile()).toBe(true);
    expect((await lstat(reportPath)).isFile()).toBe(true);
    expect((await lstat(attachmentsDir)).isDirectory()).toBe(true);

    const packetText = await readFile(packetPath, 'utf8');
    const packetSha = sha256(packetText);
    const packet = JSON.parse(packetText) as {
      schemaVersion: string;
      runId: string;
      scope: string;
      round: number;
      commitSha: string;
      spec: { path: string; sha256: string };
      acs: Array<{
        id: string;
        status: string;
        mode: string;
        testFile?: string;
        testCase?: string;
        assertion?: string;
        viewport?: string;
      }>;
      attachments: Array<{ path: string; sha256: string }>;
      gates: Array<{ name: string; ok: boolean }>;
      unverified: string[];
    };
    expect(packet.schemaVersion).toBe('ui-packet-v1');
    expect(packet.runId).toBe(runId);
    expect(packet.scope).toBe(activeScope);
    expect(packet.round).toBe(1);
    expect(packet.commitSha).toBe(headSha);
    expect(packet.spec).toMatchObject({ path: specPath, sha256: specSha });
    expect(packet.acs.map((ac) => ac.id).sort()).toEqual(['AC-1', 'AC-2', 'AC-3', 'AC-4']);
    for (const ac of packet.acs) {
      expect(ac.status).toBe('verified');
      expect(ac.mode).toBe('ui');
      expect(ac.testFile).toBe(testRel);
      expect(ac.testCase).toContain(ac.id);
      expect(ac.assertion).toContain(ac.id);
      expect(['1440x900', '390x844']).toContain(ac.viewport);
    }
    const manifestRel = path
      .relative(dir, path.join(roundDir, 'evidence.json'))
      .split(path.sep)
      .join('/');
    const evidenceManifest = await readJsonAt<{
      entries: Array<{
        id: string;
        status: string;
        viewports: string[];
        screenshots: unknown[];
        axeAttachments?: unknown[];
        axeVerified: boolean;
        testBindings?: unknown[];
      }>;
    }>(dir, manifestRel);
    expect(evidenceManifest.entries.map((entry) => entry.id).sort()).toEqual([
      'AC-1',
      'AC-2',
      'AC-3',
      'AC-4',
    ]);
    for (const entry of evidenceManifest.entries) {
      expect(entry.status).toBe('verified');
      expect(entry.axeVerified).toBe(true);
      expect(entry.viewports).toEqual(expect.arrayContaining(['1440x900', '390x844']));
      expect(entry.screenshots.length).toBe(2);
      expect(entry.axeAttachments?.length).toBe(2);
      expect(entry.testBindings?.length).toBe(2);
    }
    expect(packet.gates.every((gate) => gate.ok)).toBe(true);
    expect(packet.unverified).toEqual([]);
    expect(packet.attachments.length).toBeGreaterThanOrEqual(16);
    expect(packet.attachments.some((item) => item.path.endsWith('.png'))).toBe(true);
    expect(packet.attachments.some((item) => item.path.endsWith('.json'))).toBe(true);
    for (const attachment of packet.attachments) {
      expect(await fileSha256(path.join(roundDir, attachment.path))).toBe(attachment.sha256);
    }
    const screenshotAttachments = packet.attachments.filter((item) => item.path.endsWith('.png'));
    expect(screenshotAttachments).toHaveLength(8);
    const desktopShots = screenshotAttachments.filter((item) => item.path.includes('-desktop.'));
    const mobileShots = screenshotAttachments.filter((item) => item.path.includes('-mobile.'));
    expect([desktopShots.length, mobileShots.length]).toEqual([4, 4]);
    for (const shot of screenshotAttachments) {
      const bytes = await readFile(path.join(roundDir, shot.path));
      const desktop = shot.path.includes('-desktop.');
      expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(bytes.readUInt32BE(16)).toBe(desktop ? 1440 : 390);
      expect(bytes.readUInt32BE(20)).toBe(desktop ? 900 : 844);
    }
    const desktopHashes = new Set(desktopShots.map((item) => item.sha256));
    const mobileHashes = new Set(mobileShots.map((item) => item.sha256));
    expect([desktopHashes.size, mobileHashes.size]).toEqual([4, 4]);
    expect([...desktopHashes].some((hash) => mobileHashes.has(hash))).toBe(false);
    // External final-byte SHA-256 matches the bytes on disk and is never embedded in the packet.
    expect(packetText).not.toContain(packetSha);
    expect(JSON.parse(packetText)).not.toHaveProperty('sha256');
    const finalFacts = finalized.facts as { packet: { path: string; sha256: string }; round: number; commitSha: string };
    expect(finalFacts.round).toBe(1);
    expect(finalFacts.commitSha).toBe(headSha);
    expect(finalFacts.packet.sha256).toBe(packetSha);
    expect(finalFacts.packet.path).toBe(`.copilot-deliver/evidence/ui-v1/${activeScope}/${runId}/round-1/packet.json`);
    const reportText = await readFile(reportPath, 'utf8');
    expect(reportText).toContain(packetSha);
    expect(reportText).toContain(headSha);
    expect(reportText).toContain('AC-4');
    const current = await readJsonAt<{ packet: { sha256: string } }>(
      dir,
      `.copilot-deliver/evidence/ui-v1/${activeScope}/${runId}/current.json`,
    );
    expect(current.packet.sha256).toBe(packetSha);

    const state = await loadUiRunState({
      repoRoot: dir,
      stateDir: STATE_DIR,
      scope: activeScope,
      runId,
    });
    expect(state?.phase).toBe('pending_verifier');
    expect(state?.review).toEqual({
      deterministic: 'pass',
      reviewOpinion: 'missing',
      modelIdentity: 'unknown',
      context: 'unknown',
      readOnly: 'unknown',
      receipt: 'missing',
      overall: 'pending',
    });
    expect(state?.expectedHead).toBe(headSha);
    expect(state?.receiptRefs.some((ref) => JSON.stringify(ref).includes(packetSha))).toBe(true);

    // The adopted spec was never rewritten or copied over during the full delivery.
    expect(await readFile(specFile)).toEqual(specBytesBefore);
    expect((await lstat(specFile)).ino).toBe(specBefore.ino);
    expect((await readdir(path.join(dir, 'docs/specs'))).sort()).toEqual(docsSpecsBefore);
    expect(await git(dir, ['status', '--porcelain', '--', 'docs/specs'])).toBe('');

    const produced = await readJsonAt<{ tests: Array<{ status: string; viewport: string }> }>(
      dir,
      'reports/playwright-report.json',
    );
    expect(produced.tests).toHaveLength(8);
    expect(produced.tests.every((entry) => entry.status === 'passed')).toBe(true);
    expect(new Set(produced.tests.map((entry) => entry.viewport))).toEqual(
      new Set(['1440x900', '390x844']),
    );
    expect((await listFiles(roundDir)).length).toBeGreaterThanOrEqual(19);
  });
});
