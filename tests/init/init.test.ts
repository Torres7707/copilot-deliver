import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/core/config.js';
import type { CommandResult, CommandRunner } from '../../src/core/exec.js';
import type { GitClient } from '../../src/core/git.js';
import { MockGitHubClient } from '../../src/core/github-client.js';
import { parseSpecMarkdown } from '../../src/core/spec-parser.js';
import { runDoctor } from '../../src/doctor/index.js';
import { type DetectedUnitTest, detectProject } from '../../src/init/detect.js';
import { planInit, runInit } from '../../src/init/index.js';
import {
  COPILOT_INSTRUCTIONS_END,
  COPILOT_INSTRUCTIONS_START,
} from '../../src/init/templates.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-deliver-init-')));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('init', () => {
  it('refuses to scaffold a pure empty directory without package.json and suggests official starters', async () => {
    const cwd = await makeTempDir();

    const plan = await planInit({ cwd });
    expect(plan.hasPackageJson).toBe(false);
    expect(plan.contractType).toBe('none');
    expect(plan.actions).toEqual([]);
    const combinedWarnings = plan.warnings.join('\n');
    expect(combinedWarnings).toContain('Vite');
    expect(combinedWarnings).toContain('Next.js');
    expect(combinedWarnings).toContain('Nuxt');
    expect(combinedWarnings).toContain('SvelteKit');
    expect(combinedWarnings).toContain('Open-WC');

    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(false);
    expect(result.dryRun).toBe(false);
    expect(result.writtenFiles).toEqual([]);
    expect(result.skippedFiles).toEqual([]);
    expect(await readdir(cwd)).toEqual([]);
  });

  it('detects pnpm, npm, yarn, and bun package managers and records only real scripts', async () => {
    const cases: Array<{
      lockfile?: string;
      packageManagerField?: string;
      expectedPm: 'pnpm' | 'npm' | 'yarn' | 'bun';
      scripts: Record<string, string>;
    }> = [
      {
        lockfile: 'pnpm-lock.yaml',
        expectedPm: 'pnpm',
        scripts: {
          'type-check': 'tsc --noEmit',
          'test:unit': 'vitest run',
          'test:e2e': 'playwright test',
          'openapi:gen': 'openapi-typescript schemas/openapi.yaml',
        },
      },
      {
        lockfile: 'package-lock.json',
        expectedPm: 'npm',
        scripts: {
          lint: 'eslint .',
          build: 'vite build',
          test: 'echo "Error: no test specified" && exit 1',
        },
      },
      {
        lockfile: 'yarn.lock',
        expectedPm: 'yarn',
        scripts: {
          typecheck: 'tsc --noEmit',
          test: 'jest',
        },
      },
      {
        lockfile: 'bun.lock',
        expectedPm: 'bun',
        scripts: {
          build: 'bun build',
          test: 'bun test',
        },
      },
      {
        packageManagerField: 'pnpm@9.15.0',
        expectedPm: 'pnpm',
        scripts: {
          build: 'vite build',
        },
      },
    ];

    for (const tc of cases) {
      const cwd = await makeTempDir();
      const pkgContent = JSON.stringify(
        {
          name: 'fixture-app',
          ...(tc.packageManagerField ? { packageManager: tc.packageManagerField } : {}),
          scripts: tc.scripts,
        },
        null,
        2,
      );
      await writeFile(path.join(cwd, 'package.json'), pkgContent, 'utf8');
      if (tc.lockfile) {
        await writeFile(path.join(cwd, tc.lockfile), '# lock\n', 'utf8');
      }

      const result = await runInit({ cwd, yes: true });
      expect(result.ok).toBe(true);
      expect(result.plan.hasPackageJson).toBe(true);
      expect(result.plan.packageManager).toBe(tc.expectedPm);

      const config = await loadConfig(cwd);
      expect(config.workspace?.packageManager).toBe(tc.expectedPm);
      expect(config.workspace?.monorepo).toBe(false);

      if (tc.lockfile === 'pnpm-lock.yaml') {
        expect(config.commands).toEqual({
          typecheck: 'pnpm run type-check',
          test: 'pnpm run test:unit',
          e2e: 'pnpm run test:e2e',
          apiGen: 'pnpm run openapi:gen',
        });
      } else if (tc.lockfile === 'package-lock.json') {
        expect(config.commands).toEqual({
          lint: 'npm run lint',
          build: 'npm run build',
        });
      } else if (tc.lockfile === 'yarn.lock') {
        expect(config.commands).toEqual({
          typecheck: 'yarn run typecheck',
          test: 'yarn run test',
        });
      } else if (tc.lockfile === 'bun.lock') {
        expect(config.commands).toEqual({
          build: 'bun run build',
          test: 'bun run test',
        });
      } else {
        expect(config.commands).toEqual({
          build: 'pnpm run build',
        });
      }

      // package.json and lockfile remain byte-for-byte identical
      expect(await readFile(path.join(cwd, 'package.json'), 'utf8')).toBe(pkgContent);
      if (tc.lockfile) {
        expect(await readFile(path.join(cwd, tc.lockfile), 'utf8')).toBe('# lock\n');
      }
    }
  });

  it('detects pnpm-workspace and package.json workspaces, ignores allowBuilds-only yaml, and warns on tools without scripts', async () => {
    const pnpmMono = await makeTempDir();
    await writeFile(path.join(pnpmMono, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    await writeFile(
      path.join(pnpmMono, 'pnpm-workspace.yaml'),
      "packages:\n  - 'apps/*'\n  - 'packages/*'\nallowBuilds:\n  esbuild: true\n",
      'utf8',
    );
    await writeFile(
      path.join(pnpmMono, 'package.json'),
      JSON.stringify({
        name: 'mono-root',
        devDependencies: {
          typescript: '^5.9.0',
          eslint: '^9.0.0',
          vitest: '^3.0.0',
          '@playwright/test': '^1.50.0',
          'openapi-typescript': '^7.0.0',
        },
      }),
      'utf8',
    );
    await mkdir(path.join(pnpmMono, 'apps', 'web'), { recursive: true });
    await writeFile(
      path.join(pnpmMono, 'apps', 'web', 'package.json'),
      JSON.stringify({ name: '@mono/web', scripts: { test: 'vitest run' } }),
      'utf8',
    );
    await mkdir(path.join(pnpmMono, 'packages', 'ui'), { recursive: true });
    await writeFile(
      path.join(pnpmMono, 'packages', 'ui', 'package.json'),
      JSON.stringify({ name: '@mono/ui' }),
      'utf8',
    );
    await mkdir(path.join(pnpmMono, 'packages', '.hidden'), { recursive: true });
    await writeFile(
      path.join(pnpmMono, 'packages', '.hidden', 'package.json'),
      JSON.stringify({ name: '@mono/hidden' }),
      'utf8',
    );
    await mkdir(path.join(pnpmMono, 'packages', 'node_modules', 'ignored'), { recursive: true });
    await writeFile(
      path.join(pnpmMono, 'packages', 'node_modules', 'ignored', 'package.json'),
      JSON.stringify({ name: 'ignored' }),
      'utf8',
    );

    const monoRes = await runInit({ cwd: pnpmMono, yes: true });
    expect(monoRes.ok).toBe(true);
    const monoConfig = await loadConfig(pnpmMono);
    expect(monoConfig.workspace).toEqual({
      root: '.',
      packageManager: 'pnpm',
      monorepo: true,
      packages: ['apps/web', 'packages/ui'],
    });
    expect(monoConfig.commands).toEqual({});

    const warningText = monoRes.plan.warnings.join('\n');
    expect(warningText).toMatch(/TypeScript/i);
    expect(warningText).toMatch(/ESLint/i);
    expect(warningText).toMatch(/vitest\/jest/i);
    expect(warningText).toMatch(/@playwright\/test/i);
    expect(warningText).toMatch(/openapi-typescript/i);
    expect(warningText).toContain('apps/web');

    // package.json workspaces object form
    const npmMono = await makeTempDir();
    await writeFile(
      path.join(npmMono, 'package.json'),
      JSON.stringify({ name: 'npm-mono', workspaces: { packages: ['packages/*'] } }),
      'utf8',
    );
    await mkdir(path.join(npmMono, 'packages', 'shared'), { recursive: true });
    await writeFile(
      path.join(npmMono, 'packages', 'shared', 'package.json'),
      JSON.stringify({ name: '@acme/shared' }),
      'utf8',
    );
    const npmPlan = await planInit({ cwd: npmMono });
    expect(npmPlan.contractType).toBe('type-shared');

    // allowBuilds-only pnpm-workspace.yaml is NOT a monorepo
    const singleRepo = await makeTempDir();
    await writeFile(path.join(singleRepo, 'pnpm-workspace.yaml'), 'allowBuilds:\n  esbuild: true\n', 'utf8');
    await writeFile(path.join(singleRepo, 'package.json'), JSON.stringify({ name: 'single' }), 'utf8');
    const singleRes = await runInit({ cwd: singleRepo, yes: true });
    const singleConfig = await loadConfig(singleRepo);
    expect(singleRes.ok).toBe(true);
    expect(singleConfig.workspace?.monorepo).toBe(false);
  });

  it('detects all 4 contract strategies and respects explicit override', async () => {
    const schemaDir = await makeTempDir();
    await mkdir(path.join(schemaDir, 'schemas'), { recursive: true });
    await mkdir(path.join(schemaDir, 'src', 'api', 'generated'), { recursive: true });
    await writeFile(path.join(schemaDir, 'schemas', 'openapi.yaml'), 'openapi: 3.1.0\n', 'utf8');
    await writeFile(
      path.join(schemaDir, 'package.json'),
      JSON.stringify({ name: 'schema-app', scripts: { 'api:gen': 'openapi-typescript schemas/openapi.yaml' } }),
      'utf8',
    );
    await runInit({ cwd: schemaDir, yes: true });
    const schemaConfig = await loadConfig(schemaDir);
    expect(schemaConfig.contract).toEqual({
      type: 'generated-from-schema',
      schemaPath: 'schemas/openapi.yaml',
      generatedDir: 'src/api/generated',
      apiGenCommand: 'npm run api:gen',
    });

    const sharedDir = await makeTempDir();
    await writeFile(
      path.join(sharedDir, 'package.json'),
      JSON.stringify({ name: 'trpc-app', dependencies: { '@trpc/client': '^11.0.0' } }),
      'utf8',
    );
    await runInit({ cwd: sharedDir, yes: true });
    expect((await loadConfig(sharedDir)).contract.type).toBe('type-shared');

    const manualDir = await makeTempDir();
    await mkdir(path.join(manualDir, 'src', 'mocks'), { recursive: true });
    await writeFile(
      path.join(manualDir, 'package.json'),
      JSON.stringify({ name: 'manual-app', devDependencies: { msw: '^2.0.0' } }),
      'utf8',
    );
    await runInit({ cwd: manualDir, yes: true });
    expect((await loadConfig(manualDir)).contract).toEqual({
      type: 'manual',
      manualEndpointsDir: 'src/mocks',
    });

    const noneDir = await makeTempDir();
    await writeFile(path.join(noneDir, 'package.json'), JSON.stringify({ name: 'plain-app' }), 'utf8');
    await runInit({ cwd: noneDir, yes: true });
    expect((await loadConfig(noneDir)).contract.type).toBe('none');

    // Explicit override wins
    const overrideDir = await makeTempDir();
    await writeFile(path.join(overrideDir, 'package.json'), JSON.stringify({ name: 'override-app' }), 'utf8');
    await runInit({ cwd: overrideDir, yes: true, contractType: 'manual' });
    expect((await loadConfig(overrideDir)).contract.type).toBe('manual');
  });

  it('supports dry-run, confirmFn cancellation/approval, and refuses non-interactive writes without --yes', async () => {
    const dryDir = await makeTempDir();
    await writeFile(path.join(dryDir, 'package.json'), JSON.stringify({ name: 'dry-app' }), 'utf8');
    const dryRes = await runInit({ cwd: dryDir, dryRun: true });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.writtenFiles).toEqual([]);
    expect(dryRes.plan.actions).toHaveLength(18);
    expect(await readdir(dryDir)).toEqual(['package.json']);

    const cancelDir = await makeTempDir();
    await writeFile(path.join(cancelDir, 'package.json'), JSON.stringify({ name: 'cancel-app' }), 'utf8');
    const cancelRes = await runInit({
      cwd: cancelDir,
      confirmFn: async () => false,
    });
    expect(cancelRes.ok).toBe(false);
    expect(cancelRes.writtenFiles).toEqual([]);
    expect(await readdir(cancelDir)).toEqual(['package.json']);

    const approveRes = await runInit({
      cwd: cancelDir,
      confirmFn: async () => true,
    });
    expect(approveRes.ok).toBe(true);
    expect(approveRes.writtenFiles).toHaveLength(18);

    const nonInteractiveDir = await makeTempDir();
    await writeFile(
      path.join(nonInteractiveDir, 'package.json'),
      JSON.stringify({ name: 'ci-app' }),
      'utf8',
    );
    const origStdinTty = process.stdin.isTTY;
    const origStdoutTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    try {
      const refused = await runInit({ cwd: nonInteractiveDir });
      expect(refused.ok).toBe(false);
      expect(refused.writtenFiles).toEqual([]);
      expect(refused.plan.warnings.join('\n')).toMatch(/--yes|--dry-run/);
      expect(await readdir(nonInteractiveDir)).toEqual(['package.json']);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: origStdinTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: origStdoutTty, configurable: true });
    }
  });

  it('preserves existing copilot-instructions.md, skips on second run without duplicating, and refreshes only fenced block with --force', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'existing-app' }), 'utf8');
    await mkdir(path.join(cwd, '.github'), { recursive: true });
    const existingText = '# My Team Rules\n\nKeep this paragraph untouched.\n';
    const instructionsPath = path.join(cwd, '.github', 'copilot-instructions.md');
    await writeFile(instructionsPath, existingText, 'utf8');

    const first = await runInit({ cwd, yes: true });
    expect(first.ok).toBe(true);
    expect(first.writtenFiles).toHaveLength(18);

    const merged = await readFile(instructionsPath, 'utf8');
    expect(merged.startsWith(existingText)).toBe(true);
    expect(merged).toContain(COPILOT_INSTRUCTIONS_START);
    expect(merged).toContain(COPILOT_INSTRUCTIONS_END);

    // Second run skips all 18 files and does not duplicate fenced markers
    const second = await runInit({ cwd, yes: true });
    expect(second.ok).toBe(true);
    expect(second.writtenFiles).toEqual([]);
    expect(second.skippedFiles).toHaveLength(18);
    const afterSecond = await readFile(instructionsPath, 'utf8');
    expect(afterSecond).toBe(merged);
    expect(afterSecond.split(COPILOT_INSTRUCTIONS_START)).toHaveLength(2);

    // Force refresh updates the fenced block and 14 other files while never overwriting .vscode/settings.json or .gitignore with .copilot-deliver/
    const trailingNote = '\nFooter note preserved.\n';
    await writeFile(instructionsPath, `${merged}${trailingNote}`, 'utf8');
    const forced = await runInit({ cwd, yes: true, force: true });
    expect(forced.ok).toBe(true);
    expect(forced.writtenFiles).toHaveLength(16);
    expect(forced.skippedFiles).toEqual(['.vscode/settings.json', '.gitignore']);
    const afterForce = await readFile(instructionsPath, 'utf8');
    expect(afterForce.startsWith(existingText)).toBe(true);
    expect(afterForce.endsWith(trailingNote)).toBe(true);
    expect(afterForce.split(COPILOT_INSTRUCTIONS_START)).toHaveLength(2);
  });

  it('generates valid, original, MIT-compliant managed files including doctor-passing CODEOWNERS', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        name: 'clean-app',
        scripts: { typecheck: 'tsc --noEmit', lint: 'eslint .', test: 'vitest run', build: 'vite build' },
      }),
      'utf8',
    );

    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(true);
    expect(result.writtenFiles).toHaveLength(18);

    // No model id is ever written: the available catalog differs per user, provider and
    // subscription, so the runner models stay empty until the project fills them in. The guard is
    // deliberately vendor agnostic: no generated file may declare a `model:` value at all.
    for (const written of result.writtenFiles) {
      const content = await readFile(path.join(cwd, written), 'utf8');
      expect(content).not.toMatch(/^\s*model:\s*\S+/im);
    }
    const generatedConfig = JSON.parse(
      await readFile(path.join(cwd, '.copilot-deliver.json'), 'utf8'),
    ) as { runner: { implementerModel: string; verifierModel: string } };
    expect(generatedConfig.runner.implementerModel).toBe('');
    expect(generatedConfig.runner.verifierModel).toBe('');

    // Fresh copilot-instructions.md <= 100 lines and references /deliver + deliver.agent.md
    const instructions = await readFile(path.join(cwd, '.github', 'copilot-instructions.md'), 'utf8');
    expect(instructions.trimEnd().split(/\r?\n/).length).toBeLessThanOrEqual(100);
    expect(instructions).toContain('/deliver');
    expect(instructions).toContain('deliver.agent.md');

    // deliver.agent.md configures native handoffs -> deliver-verifier
    const deliverAgent = await readFile(
      path.join(cwd, '.github', 'agents', 'deliver.agent.md'),
      'utf8',
    );
    expect(deliverAgent).toContain('name: deliver');
    expect(deliverAgent).toContain('handoffs:');
    expect(deliverAgent).toContain('agent: deliver-verifier');
    expect(deliverAgent).toContain('copilot-deliver checkpoint');

    // deliver.prompt.md slash prompt
    const deliverPrompt = await readFile(
      path.join(cwd, '.github', 'prompts', 'deliver.prompt.md'),
      'utf8',
    );
    expect(deliverPrompt).toContain('agent: deliver');
    expect(deliverPrompt).toContain('mode: agent');

    // .github/hooks/hooks.json configures preToolUse and stop
    const hooksConfig = JSON.parse(
      await readFile(path.join(cwd, '.github', 'hooks', 'hooks.json'), 'utf8'),
    ) as { version: number; hooks: { preToolUse: Array<{ command: string }>; stop: Array<{ command: string }> } };
    expect(hooksConfig.version).toBe(1);
    expect(hooksConfig.hooks.preToolUse[0]?.command).toContain('hook-pre-tool');
    expect(hooksConfig.hooks.stop[0]?.command).toContain('hook-stop');

    // Safe .vscode/settings.json created with reversible autoApprove, explicit deny, and .env search.exclude
    const settings = JSON.parse(
      await readFile(path.join(cwd, '.vscode', 'settings.json'), 'utf8'),
    ) as {
      'chat.tools.terminal.autoApprove': Record<string, boolean>;
      'search.exclude': Record<string, boolean>;
    };
    expect(settings['chat.tools.terminal.autoApprove']['./scripts/verify.sh']).toBe(true);
    expect(settings['chat.tools.terminal.autoApprove']['copilot-deliver checkpoint']).toBe(true);
    expect(
      settings['chat.tools.terminal.autoApprove']['./node_modules/.bin/copilot-deliver checkpoint'],
    ).toBe(true);
    expect(
      settings['chat.tools.terminal.autoApprove']['./node_modules/.bin/copilot-deliver verify'],
    ).toBe(true);
    expect(
      settings['chat.tools.terminal.autoApprove']['./node_modules/.bin/copilot-deliver audit'],
    ).toBe(true);
    expect(
      settings['chat.tools.terminal.autoApprove']['./node_modules/.bin/copilot-deliver evidence'],
    ).toBe(true);
    expect(settings['chat.tools.terminal.autoApprove']['git push']).toBe(false);
    expect(settings['chat.tools.terminal.autoApprove']['rm -rf']).toBe(false);
    expect(settings['chat.tools.terminal.autoApprove']['.env']).toBe(false);
    expect(settings['search.exclude']['**/.env']).toBe(true);
    expect(settings['search.exclude']['**/.env.*']).toBe(true);
    expect(settings['search.exclude']['**/.env.example']).toBe(false);
    expect(await readFile(path.join(cwd, '.gitignore'), 'utf8')).toContain('.copilot-deliver/');

    // scripts/verify.sh is executable
    const verifyStat = await stat(path.join(cwd, 'scripts', 'verify.sh'));
    expect(verifyStat.mode & 0o111).not.toBe(0);

    // Scoped protected instructions frontmatter
    const protectedDoc = await readFile(
      path.join(cwd, '.github', 'instructions', 'deliver-protected.instructions.md'),
      'utf8',
    );
    expect(protectedDoc).toContain(
      'applyTo: "schemas/**,docs/specs/**,.github/**,scripts/verify.sh,.copilot-deliver.json"',
    );

    // Read-only verifier agent frontmatter
    const agent = await readFile(
      path.join(cwd, '.github', 'agents', 'deliver-verifier.agent.md'),
      'utf8',
    );
    expect(agent).toContain('name: deliver-verifier');
    expect(agent).toContain('tools: [read, search]');
    expect(agent).toContain('strict-tools-list: true');
    // No model id is pinned: a retired model id makes the agent unselectable in newer runtimes.
    // The model policy stays, so the runner keeps enforcing a distinct verification model.
    expect(agent).not.toMatch(/^model:\s*\S+/m);
    expect(agent).toContain('model-policy: required');
    expect(agent).toContain('handoffs: []');
    expect(agent).toContain('## Model Selection');

    // The `/deliver` skill exists next to the three workflow skills and carries the same stages.
    const deliverSkill = await readFile(
      path.join(cwd, '.github', 'skills', 'deliver', 'SKILL.md'),
      'utf8',
    );
    expect(deliverSkill.startsWith('---\n')).toBe(true);
    expect(deliverSkill).toContain('name: deliver');
    expect(deliverSkill).toMatch(/^description:\s+.+$/m);
    expect(deliverSkill).toContain('argument-hint:');
    expect(deliverSkill).toContain('## Stage 0: Spec Disambiguation');
    expect(deliverSkill).toContain('request_agent_handoff');

    // The agent and the prompt keep the legacy entry points and the dual-mode handoff guidance.
    expect(agent).toContain('request_agent_handoff');
    const prompt = await readFile(
      path.join(cwd, '.github', 'prompts', 'deliver.prompt.md'),
      'utf8',
    );
    expect(prompt).toContain('agent: deliver');
    expect(prompt).toContain('request_agent_handoff');

    // All 4 SKILL.md files have valid frontmatter (name, description)
    for (const skillName of [
      'deliver',
      'deliver-spec-seams',
      'deliver-implement-guard',
      'deliver-pr-verifier',
    ]) {
      const skill = await readFile(
        path.join(cwd, '.github', 'skills', skillName, 'SKILL.md'),
        'utf8',
      );
      expect(skill.startsWith('---\n')).toBe(true);
      expect(skill).toContain(`name: ${skillName}`);
      expect(skill).toMatch(/^description:\s+.+$/m);
    }

    // CI workflow uses local-first resolution and documents Rulesets trust boundary + devDependency note
    const workflow = await readFile(
      path.join(cwd, '.github', 'workflows', 'copilot-deliver-ci.yml'),
      'utf8',
    );
    expect(workflow).not.toContain('npx --yes copilot-deliver@0.1.0');
    expect(workflow).toContain('./node_modules/.bin/copilot-deliver audit');
    expect(workflow).toContain('pnpm exec copilot-deliver audit');
    expect(workflow).toContain('npx --no-install copilot-deliver audit');
    expect(workflow).toContain('./node_modules/.bin/copilot-deliver verify');
    expect(workflow).toContain('npx --no-install copilot-deliver evidence');
    expect(workflow).toMatch(/Rulesets/i);
    expect(workflow).toContain('devDependency');
    expect(workflow).toContain('github:Torres7707/copilot-deliver');

    // Spec template parses cleanly with AC-1, AC-2, outOfScope, contractSection
    const specRaw = await readFile(path.join(cwd, 'docs', 'specs', '_template.md'), 'utf8');
    const parsedSpec = parseSpecMarkdown(specRaw, 'docs/specs/_template.md');
    expect(parsedSpec.acceptanceCriteria.map((ac) => ac.id)).toEqual(['AC-1', 'AC-2']);
    expect(parsedSpec.outOfScope.length).toBeGreaterThan(0);
    expect(parsedSpec.contractSection.length).toBeGreaterThan(0);
    expect(specRaw).toContain('1440x900');
    expect(specRaw).toContain('390x844');

    // Generated .copilot-deliver.json parses via loadConfig and defaults driver to vscode-agent
    const config = await loadConfig(cwd);
    expect(config.version).toBe(1);
    expect(config.commands.typecheck).toBe('pnpm run typecheck');
    expect(config.runner.driver).toBe('vscode-agent');

    // Generated .github/CODEOWNERS, hooks, and UI assets pass doctor checks
    const fakeRunner: CommandRunner = {
      async run(cmd, args): Promise<CommandResult> {
        if (cmd === 'code' && args[0] === 'chat' && args[1] === '--help') {
          return {
            command: cmd,
            args: [...args],
            stdout: '  -m --mode <mode>  Mode\n',
            stderr: '',
            exitCode: 0,
            durationMs: 1,
          };
        }
        return { command: cmd, args: [...args], stdout: `${cmd} 1.0.0\n`, stderr: '', exitCode: 0, durationMs: 1 };
      },
      async runShell(command): Promise<CommandResult> {
        return { command, args: [], stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };
    const fakeGit: GitClient = {
      isGitRepo: async () => true,
      getRepoRoot: async (dir) => dir,
      getCurrentBranch: async () => 'main',
      getHeadSha: async () => '0'.repeat(40),
      resolveRef: async () => '0'.repeat(40),
      getMergeBase: async () => '0'.repeat(40),
      getDiffNameStatus: async () => [],
      getDiffWorkingTreeNameStatus: async () => [],
      listUntrackedFiles: async () => [],
      listIgnoredFiles: async () => [],
      getFileAtRef: async () => null,
      getDiffPatch: async () => '',
      getStatusPorcelain: async () => [],
      worktreeAdd: async () => undefined,
      worktreeRemove: async () => undefined,
      worktreeList: async () => [],
      addAllAndCommit: async () => '0'.repeat(40),
      pushBranch: async () => undefined,
      getRemoteUrl: async () => null,
    };
    const doctorReport = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: fakeRunner,
      git: fakeGit,
      github: new MockGitHubClient({
        authenticated: true,
        branchProtection: {
          branch: 'main',
          protected: true,
          requiresPullRequest: true,
          requiresStatusChecks: true,
          requiresCodeOwnerReviews: true,
        },
      }),
    });
    const codeownersCheck = doctorReport.checks.find((c) => c.id === 'codeowners');
    expect(codeownersCheck?.status).toBe('warn');
    expect(codeownersCheck?.details?.placeholderOwners).toEqual(['@your-org/maintainers']);
    expect(doctorReport.checks.find((c) => c.id === 'config')?.status).toBe('pass');
    expect(doctorReport.modes.every((m) => m.ready)).toBe(true);
    expect(doctorReport.ok).toBe(true);

    // Replacing placeholder owner with real handle makes CODEOWNERS check pass
    const codeownersPath = path.join(cwd, '.github', 'CODEOWNERS');
    const updatedCodeowners = (await readFile(codeownersPath, 'utf8')).replaceAll(
      '@your-org/maintainers',
      '@acme/maintainers',
    );
    await writeFile(codeownersPath, updatedCodeowners, 'utf8');
    const doctorAfterReplace = await runDoctor({
      cwd,
      nodeVersion: 'v22.14.0',
      commandRunner: fakeRunner,
      git: fakeGit,
      github: new MockGitHubClient({
        authenticated: true,
        branchProtection: {
          branch: 'main',
          protected: true,
          requiresPullRequest: true,
          requiresStatusChecks: true,
          requiresCodeOwnerReviews: true,
        },
      }),
    });
    expect(doctorAfterReplace.checks.find((c) => c.id === 'codeowners')?.status).toBe('pass');
  });

  it('scaffolds Stage 3 anti-subagent/anti-self-verification guardrails and non-Autopilot handoff guidance with zero hardcoded model ids', async () => {
    const cwd = await makeTempDir();
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({ name: 'guardrail-app' }),
      'utf8',
    );

    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(true);

    const deliverAgent = await readFile(
      path.join(cwd, '.github', 'agents', 'deliver.agent.md'),
      'utf8',
    );
    const deliverSkill = await readFile(
      path.join(cwd, '.github', 'skills', 'deliver', 'SKILL.md'),
      'utf8',
    );
    const deliverPrompt = await readFile(
      path.join(cwd, '.github', 'prompts', 'deliver.prompt.md'),
      'utf8',
    );
    const verifierAgent = await readFile(
      path.join(cwd, '.github', 'agents', 'deliver-verifier.agent.md'),
      'utf8',
    );
    const prVerifierSkill = await readFile(
      path.join(cwd, '.github', 'skills', 'deliver-pr-verifier', 'SKILL.md'),
      'utf8',
    );
    const instructions = await readFile(
      path.join(cwd, '.github', 'copilot-instructions.md'),
      'utf8',
    );

    for (const doc of [deliverAgent, deliverSkill, deliverPrompt]) {
      expect(doc).toMatch(/runSubagent/i);
      expect(doc).toMatch(/sub-?agent/i);
      expect(doc).toMatch(/forbid|never\s+invoke/i);
      expect(doc).toContain('Pending read-only verifier');
      expect(doc).toMatch(/never.*APPROVE/i);
      expect(doc).toMatch(/no\s+`?model:`?/i);
      expect(doc).toMatch(/inherits?\s+the\s+implementer/i);
      expect(doc).toMatch(/Autopilot/i);
      expect(doc).toMatch(/interactive/i);
      expect(doc).toContain('chat.agentHost.handoffs.enabled');
      expect(doc).toMatch(/unavailable|suppressed/i);
      expect(doc).toMatch(/distinct model/i);
    }

    expect(verifierAgent).toContain('tools: [read, search]');
    expect(verifierAgent).toContain('strict-tools-list: true');
    expect(verifierAgent).toContain('model-policy: required');
    expect(verifierAgent).toContain('handoffs: []');
    expect(verifierAgent).not.toMatch(/^\s*model:\s*\S+/im);
    expect(verifierAgent).toMatch(/runSubagent/i);
    expect(verifierAgent).toMatch(/sub-?agent/i);
    expect(verifierAgent).toMatch(/Autopilot/i);
    expect(verifierAgent).toMatch(/no\s+`?model:`?/i);
    expect(verifierAgent).toMatch(/inherits?\s+the\s+implementer/i);
    expect(verifierAgent).toMatch(/refuse to emit `?APPROVE`?/i);

    expect(prVerifierSkill).toMatch(/runSubagent/i);
    expect(prVerifierSkill).toMatch(/sub-?agent/i);
    expect(prVerifierSkill).toMatch(/inline/i);
    expect(prVerifierSkill).toContain('Pending read-only verifier');
    expect(prVerifierSkill).toMatch(/never.*APPROVE/i);

    expect(instructions.trimEnd().split(/\r?\n/).length).toBeLessThanOrEqual(100);
    expect(instructions).toMatch(/Autopilot/i);
    expect(instructions).toContain('chat.agentHost.handoffs.enabled');
    expect(instructions).toContain('Pending read-only verifier');
    expect(instructions).toMatch(/runSubagent/i);

    const vendorModelIdRegex =
      /\b(gpt-[0-9]|claude-[0-9]|claude-(sonnet|opus|haiku)|gemini-[0-9]|o[134]-mini|o[134]\b|deepseek-|llama-[0-9]|qwen[0-9]|grok-[0-9])/i;
    for (const written of result.writtenFiles) {
      const content = await readFile(path.join(cwd, written), 'utf8');
      expect(content).not.toMatch(/^\s*model:\s*\S+/im);
      expect(content).not.toMatch(vendorModelIdRegex);
    }
  });

  it('never overwrites an existing custom .vscode/settings.json and writes recommended settings side-by-side', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'custom-vscode' }), 'utf8');
    await mkdir(path.join(cwd, '.vscode'), { recursive: true });
    const originalSettings = JSON.stringify({ 'editor.tabSize': 4 }, null, 2) + '\n';
    await writeFile(path.join(cwd, '.vscode', 'settings.json'), originalSettings, 'utf8');

    const res = await runInit({ cwd, yes: true, force: true });
    expect(res.ok).toBe(true);
    expect(await readFile(path.join(cwd, '.vscode', 'settings.json'), 'utf8')).toBe(
      originalSettings,
    );
    const recommended = await readFile(
      path.join(cwd, '.vscode', 'settings.copilot-deliver.recommended.json'),
      'utf8',
    );
    expect(recommended).toContain('chat.tools.terminal.autoApprove');
    expect(res.plan.warnings.join('\n')).toContain('.vscode/settings.copilot-deliver.recommended.json');
  });

  it('appends .copilot-deliver/ non-destructively to existing .gitignore and excludes metacharacter commands from autoApprove', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, '.gitignore'), 'node_modules/\ndist/\n', 'utf8');
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        name: 'meta-scripts',
        scripts: {
          lint: 'eslint .',
          test: 'vitest run && echo done',
        },
      }),
      'utf8',
    );

    const res = await runInit({ cwd, yes: true });
    expect(res.ok).toBe(true);
    expect(await readFile(path.join(cwd, '.gitignore'), 'utf8')).toBe(
      'node_modules/\ndist/\n.copilot-deliver/\n',
    );
    const settings = JSON.parse(
      await readFile(path.join(cwd, '.vscode', 'settings.json'), 'utf8'),
    ) as { 'chat.tools.terminal.autoApprove': Record<string, boolean> };
    expect(settings['chat.tools.terminal.autoApprove']['npm run lint']).toBe(true);
    expect(settings['chat.tools.terminal.autoApprove']['npm run test']).toBeUndefined();
  });

  it('executes generated verify.sh and hooks.json local-first commands preserving stdin JSON and exit codes', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ name: 'exec-app' }), 'utf8');
    const res = await runInit({ cwd, yes: true });
    expect(res.ok).toBe(true);

    const verifyScript = path.join(cwd, 'scripts', 'verify.sh');
    const hooksConfig = JSON.parse(
      await readFile(path.join(cwd, '.github', 'hooks', 'hooks.json'), 'utf8'),
    ) as { hooks: { preToolUse: Array<{ command: string }> } };
    const preToolCmd = hooksConfig.hooks.preToolUse[0]?.command ?? '';
    expect(preToolCmd).toContain('</dev/null >/dev/null 2>&1');
    expect(await readFile(verifyScript, 'utf8')).not.toContain('npx copilot-deliver');

    // 1. No binary available -> verify.sh exits 127 with clear install error
    let missingCode = 0;
    let missingStderr = '';
    try {
      await execFileAsync('bash', [verifyScript], { cwd, env: { PATH: '/usr/bin:/bin' } });
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      missingCode = e.code ?? 0;
      missingStderr = e.stderr ?? '';
    }
    expect(missingCode).toBe(127);
    expect(missingStderr).toContain('copilot-deliver executable not found');

    // 2. Local ./node_modules/.bin/copilot-deliver -> verify.sh runs audit then verify "$@"
    const binDir = path.join(cwd, 'node_modules', '.bin');
    await mkdir(binDir, { recursive: true });
    const logFile = path.join(cwd, 'calls.log');
    const stubBin = path.join(binDir, 'copilot-deliver');
    await writeFile(
      stubBin,
      [
        '#!/usr/bin/env bash',
        `echo "ARGS:$*" >> "${logFile}"`,
        'if [ "$1" = "hook-pre-tool" ]; then',
        '  INPUT=$(cat)',
        `  echo "STDIN:$INPUT" >> "${logFile}"`,
        '  if [[ "$INPUT" == *"DENY_ME"* ]]; then exit 2; fi',
        '  exit 0',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(stubBin, 0o755);

    await execFileAsync('bash', [verifyScript, '--canary'], { cwd });
    const verifyCalls = await readFile(logFile, 'utf8');
    expect(verifyCalls).toBe('ARGS:audit\nARGS:verify --canary\n');

    // hooks.json preserves stdin JSON and exit codes 0 and 2 via local bin
    const hookAllow = await execFileAsync('sh', ['-c', `printf '{"tool":"edit_file"}' | (${preToolCmd})`], {
      cwd,
    });
    expect(hookAllow.stderr).toBe('');
    let denyCode = 0;
    try {
      await execFileAsync('sh', ['-c', `printf '{"tool":"DENY_ME"}' | (${preToolCmd})`], { cwd });
    } catch (err) {
      denyCode = (err as { code?: number }).code ?? 0;
    }
    expect(denyCode).toBe(2);
    expect(await readFile(logFile, 'utf8')).toContain('STDIN:{"tool":"DENY_ME"}');

    // 3. pnpm exec fallback: --version probe redirects </dev/null >/dev/null 2>&1 so JSON stdin reaches hook-pre-tool intact
    await rm(stubBin);
    const fakePathDir = path.join(cwd, 'fake-path');
    await mkdir(fakePathDir, { recursive: true });
    const pnpmLog = path.join(cwd, 'pnpm-calls.log');
    const fakePnpm = path.join(fakePathDir, 'pnpm');
    await writeFile(
      fakePnpm,
      [
        '#!/usr/bin/env bash',
        'if [ "$1" = "exec" ] && [ "$2" = "copilot-deliver" ] && [ "$3" = "--version" ]; then',
        '  # Read stdin to prove probe redirected </dev/null',
        '  PROBE_IN=$(cat)',
        `  echo "PROBE_STDIN:$PROBE_IN" >> "${pnpmLog}"`,
        '  echo "0.1.1"',
        '  exit 0',
        'fi',
        'if [ "$1" = "exec" ] && [ "$2" = "copilot-deliver" ] && [ "$3" = "hook-pre-tool" ]; then',
        '  HOOK_IN=$(cat)',
        `  echo "HOOK_STDIN:$HOOK_IN" >> "${pnpmLog}"`,
        '  exit 2',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(fakePnpm, 0o755);

    let pnpmDenyCode = 0;
    try {
      await execFileAsync('sh', ['-c', `printf '{"tool_name":"edit_file"}' | (${preToolCmd})`], {
        cwd,
        env: { PATH: `${fakePathDir}:/usr/bin:/bin` },
      });
    } catch (err) {
      pnpmDenyCode = (err as { code?: number }).code ?? 0;
    }
    expect(pnpmDenyCode).toBe(2);
    expect(await readFile(pnpmLog, 'utf8')).toBe(
      'PROBE_STDIN:\nHOOK_STDIN:{"tool_name":"edit_file"}\n',
    );
  });

  it('prints clear refusal and starter guidance in non-JSON empty-dir init and warning summaries otherwise', async () => {
    const emptyDir = await makeTempDir();
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });

    const emptyCode = await runCli(['node', 'copilot-deliver', 'init', '--cwd', emptyDir]);
    expect(emptyCode).toBe(1);
    expect(stdout).toContain(`Refused: no package.json found in ${emptyDir}.`);
    expect(stdout).not.toContain('Applied 0 init action(s).');
    expect(stdout).toContain('Vite');
    expect(stdout).toContain('Next.js');
    expect(stdout).toContain('Nuxt');
    expect(stdout).toContain('SvelteKit');
    expect(stdout).toContain('Open-WC');

    // Non-JSON dry-run prints Planned summary and any warnings
    const appDir = await makeTempDir();
    await writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'warn-app', devDependencies: { typescript: '^5.0.0' } }),
      'utf8',
    );
    stdout = '';
    const dryCode = await runCli(['node', 'copilot-deliver', 'init', '--cwd', appDir, '--dry-run']);
    expect(dryCode).toBe(0);
    expect(stdout).toContain('Planned 18 init action(s).');
    expect(stdout).toContain('Warning:');
    expect(stdout).toMatch(/TypeScript/i);

    // Non-JSON apply reports written and skipped counts
    stdout = '';
    const applyCode = await runCli(['node', 'copilot-deliver', 'init', '--cwd', appDir, '--yes']);
    expect(applyCode).toBe(0);
    expect(stdout).toContain('Applied 18 init action(s) (0 skipped).');

    // Non-JSON aborted init (custom existing .vscode/settings.json without --yes in non-TTY)
    const abortDir = await makeTempDir();
    await writeFile(path.join(abortDir, 'package.json'), JSON.stringify({ name: 'abort-app' }), 'utf8');
    const origStdinTty = process.stdin.isTTY;
    const origStdoutTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    try {
      stdout = '';
      const abortCode = await runCli(['node', 'copilot-deliver', 'init', '--cwd', abortDir]);
      expect(abortCode).toBe(1);
      expect(stdout).toContain('Aborted init (18 action(s) planned, 0 applied).');
      expect(stdout).toContain('Warning:');
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: origStdinTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: origStdoutTty, configurable: true });
    }
  });
});

describe('unit test runner detection (evidence.unit)', () => {
  const VITEST_COMMAND =
    'vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=.copilot-deliver/coverage';
  const JEST_COMMAND =
    'jest --json --outputFile=.copilot-deliver/unit-results.json --coverage --coverageReporters=json-summary --coverageDirectory=.copilot-deliver/coverage';
  const MOCHA_COMMAND =
    'mocha --reporter mocha-junit-reporter --reporter-options output=.copilot-deliver/unit-results.xml';
  const NODE_COMMAND =
    'node --test --test-reporter=junit --test-reporter-destination=.copilot-deliver/unit-results.xml';
  const THRESHOLDS = { lines: 80, branches: 75 };

  async function detectFromPackageJson(
    pkg: unknown,
  ): Promise<{ unitTest: DetectedUnitTest; warnings: string[] }> {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');
    const detection = await detectProject(cwd);
    if (!detection.hasPackageJson) {
      throw new Error('expected a detected project');
    }
    return { unitTest: detection.unitTest, warnings: detection.warnings };
  }

  it('detects vitest, jest, mocha, node --test and an unknown custom script with exact defaults', async () => {
    const vitest = await detectFromPackageJson({
      name: 'vitest-app',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '^3.0.0', '@vitest/coverage-v8': '^3.0.0' },
    });
    expect(vitest.unitTest).toEqual({
      runner: 'vitest',
      reportFormat: 'jest-json',
      reportCommand: VITEST_COMMAND,
      reportPath: '.copilot-deliver/unit-results.json',
      coverageFormat: 'istanbul-json-summary',
      coverageReportPath: '.copilot-deliver/coverage/coverage-summary.json',
      coverageThresholds: THRESHOLDS,
    });

    const jest = await detectFromPackageJson({
      name: 'jest-app',
      scripts: { test: 'jest --coverage' },
      devDependencies: { jest: '^29.0.0' },
    });
    expect(jest.unitTest).toEqual({
      runner: 'jest',
      reportFormat: 'jest-json',
      reportCommand: JEST_COMMAND,
      reportPath: '.copilot-deliver/unit-results.json',
      coverageFormat: 'istanbul-json-summary',
      coverageReportPath: '.copilot-deliver/coverage/coverage-summary.json',
      coverageThresholds: THRESHOLDS,
    });

    const mocha = await detectFromPackageJson({
      name: 'mocha-app',
      scripts: { 'test:unit': 'mocha --reporter spec' },
      devDependencies: { mocha: '^11.0.0' },
    });
    expect(mocha.unitTest).toEqual({
      runner: 'mocha',
      reportFormat: 'junit',
      reportCommand: MOCHA_COMMAND,
      reportPath: '.copilot-deliver/unit-results.xml',
      coverageFormat: 'none',
      coverageThresholds: THRESHOLDS,
    });

    const node = await detectFromPackageJson({
      name: 'node-app',
      scripts: { test: 'node --test' },
    });
    expect(node.unitTest).toEqual({
      runner: 'node',
      reportFormat: 'junit',
      reportCommand: NODE_COMMAND,
      reportPath: '.copilot-deliver/unit-results.xml',
      coverageFormat: 'none',
      coverageThresholds: THRESHOLDS,
    });

    const custom = await detectFromPackageJson({
      name: 'custom-app',
      scripts: { test: 'node scripts/run-tests.mjs' },
    });
    expect(custom.unitTest).toEqual({
      runner: 'custom',
      reportFormat: 'junit',
      coverageFormat: 'istanbul-json-summary',
      coverageThresholds: THRESHOLDS,
    });
    const customWarnings = custom.warnings.join('\n');
    expect(customWarnings).toContain('evidence.unit.reportFormat');
    expect(customWarnings).toContain('evidence.unit.reportCommand');
    expect(customWarnings).toContain('JUnit XML');
  });

  it('falls back to config files and then to dependency names, and warns about missing vitest coverage', async () => {
    const configCwd = await makeTempDir();
    await writeFile(
      path.join(configCwd, 'package.json'),
      JSON.stringify({ name: 'config-app', scripts: { test: 'run-tests' } }),
      'utf8',
    );
    await writeFile(path.join(configCwd, 'vitest.config.ts'), 'export default {};\n', 'utf8');
    const fromConfig = await detectProject(configCwd);
    if (!fromConfig.hasPackageJson) {
      throw new Error('expected a detected project');
    }
    expect(fromConfig.unitTest.runner).toBe('vitest');
    expect(fromConfig.warnings.join('\n')).toContain('@vitest/coverage-v8');

    const depCwd = await makeTempDir();
    await writeFile(
      path.join(depCwd, 'package.json'),
      JSON.stringify({ name: 'dep-app', devDependencies: { jest: '^29.0.0' } }),
      'utf8',
    );
    const fromDep = await detectProject(depCwd);
    if (!fromDep.hasPackageJson) {
      throw new Error('expected a detected project');
    }
    expect(fromDep.unitTest.runner).toBe('jest');
    expect(fromDep.unitTest.reportCommand).toBe(JEST_COMMAND);

    // vite.config.* only counts when it declares a test section
    const viteCwd = await makeTempDir();
    await writeFile(
      path.join(viteCwd, 'package.json'),
      JSON.stringify({ name: 'vite-app' }),
      'utf8',
    );
    await writeFile(
      path.join(viteCwd, 'vite.config.ts'),
      'export default { plugins: [] };\n',
      'utf8',
    );
    const noTestSection = await detectProject(viteCwd);
    if (!noTestSection.hasPackageJson) {
      throw new Error('expected a detected project');
    }
    expect(noTestSection.unitTest.runner).toBe('custom');
  });

  it('writes an evidence.unit block into the generated .copilot-deliver.json', async () => {
    const cwd = await makeTempDir();
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        name: 'generated-app',
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '^3.0.0', '@vitest/coverage-v8': '^3.0.0' },
      }),
      'utf8',
    );

    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(true);

    const raw = await readFile(path.join(cwd, '.copilot-deliver.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      evidence?: { unit?: Record<string, unknown> };
    };
    expect(parsed.evidence?.unit).toBeDefined();
    expect(Object.keys(parsed.evidence?.unit ?? {})).toEqual(
      expect.arrayContaining([
        'runner',
        'reportFormat',
        'coverageFormat',
        'coverageThresholds',
      ]),
    );

    const config = await loadConfig(cwd);
    expect(['vitest', 'jest', 'mocha', 'node', 'custom']).toContain(config.evidence.unit.runner);
    expect(['jest-json', 'junit', 'tap', 'custom']).toContain(config.evidence.unit.reportFormat);
    expect(config.evidence.unit.coverageThresholds).toEqual({ lines: 80, branches: 75 });
  });

  it('mirrors the detected runner into the generated configuration', async () => {
    const cases: Array<{ name: string; scripts: Record<string, string>; expected: DetectedUnitTest }> = [
      {
        name: 'vitest-app',
        scripts: { test: 'vitest run' },
        expected: {
          runner: 'vitest',
          reportFormat: 'jest-json',
          reportCommand: VITEST_COMMAND,
          reportPath: '.copilot-deliver/unit-results.json',
          coverageFormat: 'istanbul-json-summary',
          coverageReportPath: '.copilot-deliver/coverage/coverage-summary.json',
          coverageThresholds: THRESHOLDS,
        },
      },
      {
        name: 'jest-app',
        scripts: { test: 'jest' },
        expected: {
          runner: 'jest',
          reportFormat: 'jest-json',
          reportCommand: JEST_COMMAND,
          reportPath: '.copilot-deliver/unit-results.json',
          coverageFormat: 'istanbul-json-summary',
          coverageReportPath: '.copilot-deliver/coverage/coverage-summary.json',
          coverageThresholds: THRESHOLDS,
        },
      },
      {
        name: 'mocha-app',
        scripts: { test: 'mocha' },
        expected: {
          runner: 'mocha',
          reportFormat: 'junit',
          reportCommand: MOCHA_COMMAND,
          reportPath: '.copilot-deliver/unit-results.xml',
          coverageFormat: 'none',
          coverageThresholds: THRESHOLDS,
        },
      },
      {
        name: 'node-app',
        scripts: { test: 'node --test' },
        expected: {
          runner: 'node',
          reportFormat: 'junit',
          reportCommand: NODE_COMMAND,
          reportPath: '.copilot-deliver/unit-results.xml',
          coverageFormat: 'none',
          coverageThresholds: THRESHOLDS,
        },
      },
    ];

    for (const testCase of cases) {
      const cwd = await makeTempDir();
      await writeFile(
        path.join(cwd, 'package.json'),
        JSON.stringify({ name: testCase.name, scripts: testCase.scripts }, null, 2),
        'utf8',
      );

      const result = await runInit({ cwd, yes: true });
      expect(result.ok).toBe(true);

      const config = await loadConfig(cwd);
      expect(config.evidence.unit.runner).toBe(testCase.expected.runner);
      expect(config.evidence.unit.reportFormat).toBe(testCase.expected.reportFormat);
      expect(config.evidence.unit.reportCommand).toBe(testCase.expected.reportCommand);
      expect(config.evidence.unit.reportPath).toBe(testCase.expected.reportPath);
      expect(config.evidence.unit.coverageFormat).toBe(testCase.expected.coverageFormat);
      expect(config.evidence.unit.coverageReportPath).toBe(testCase.expected.coverageReportPath);
      expect(config.evidence.unit.coverageThresholds).toEqual(testCase.expected.coverageThresholds);
    }
  });

  it('documents HEAD-based branch creation and new tests/e2e git add dry-run probing in delivery templates', async () => {
    const cwd = await makeTempDir();
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({ name: 'branch-guidance-app' }),
      'utf8',
    );

    const result = await runInit({ cwd, yes: true });
    expect(result.ok).toBe(true);

    const docs = [
      { label: 'deliver.agent.md', file: path.join(cwd, '.github', 'agents', 'deliver.agent.md') },
      {
        label: 'deliver/SKILL.md',
        file: path.join(cwd, '.github', 'skills', 'deliver', 'SKILL.md'),
      },
      {
        label: 'deliver-implement-guard/SKILL.md',
        file: path.join(cwd, '.github', 'skills', 'deliver-implement-guard', 'SKILL.md'),
      },
    ];

    for (const doc of docs) {
      const content = await readFile(doc.file, 'utf8');
      expect(content, `${doc.label} should mention creating a branch from HEAD`).toMatch(
        /from `HEAD`/i,
      );
      expect(content, `${doc.label} should show git switch -c`).toContain('git switch -c');
      expect(content, `${doc.label} should show git checkout -b`).toContain('git checkout -b');
      expect(content, `${doc.label} should mention tests/e2e/`).toContain('tests/e2e/');
      expect(content, `${doc.label} should show git add --dry-run`).toContain(
        'git add --dry-run',
      );
      expect(content, `${doc.label} should mention iterative editing of new e2e tests`).toContain(
        'iteratively edited',
      );
      expect(content, `${doc.label} should mention base ref test protection`).toContain(
        'base ref',
      );
    }
  });
});
