import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runHookPreTool } from '../../src/hooks/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDirs, makeTempDir } from './hooks-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempDirs();
});

describe('hooks', () => {
  it('runHookPreTool allows full Stage 0-3 safe command workflow matrix in a git repo', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'audit-gate.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify-evidence.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'ensure-copilot-deliver.mjs'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    // Uncommitted new test file and source file
    await writeFile(path.join(repo, 'tests', 'e2e', 'new.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'src', 'csv.ts'), 'export const x = 1;\n', 'utf8');

    const allowedCommands = [
      // Direct & wrapped copilot-deliver CLI
      `cd ${repo} && ./node_modules/.bin/copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "ok; done" --spec docs/specs/order-export.md`,
      'pnpm exec copilot-deliver verify',
      'pnpm exec copilot-deliver evidence --spec docs/specs/order-export.md',
      'npx --no-install copilot-deliver audit --base origin/main',
      'npx copilot-deliver doctor',
      'yarn exec copilot-deliver verify',
      'node ./node_modules/copilot-deliver/dist/bin/copilot-deliver.js checkpoint --run r1 --stage 0 --status clear --summary ok --spec docs/specs/order-export.md',
      '/abs/project/node_modules/.bin/copilot-deliver --version',
      'copilot-deliver --help',
      'copilot-deliver -v',
      'copilot-deliver -h',
      // Read-only test / lint / typecheck / build runners
      'pnpm exec playwright test tests/e2e/orders-console.spec.ts',
      'pnpm test:e2e tests/e2e/orders-console.spec.ts',
      './node_modules/.bin/playwright test tests/e2e/orders-console.spec.ts',
      'pnpm exec vitest run tests/e2e/orders-console.spec.ts',
      'pnpm exec eslint tests/e2e/orders-console.spec.ts',
      'pnpm exec tsc --noEmit',
      'pnpm test',
      'npm run lint',
      'yarn run typecheck',
      'bun run build',
      // Deterministic repo gate scripts
      'scripts/verify.sh',
      './scripts/verify.sh',
      'sh scripts/verify.sh',
      'bash scripts/verify.sh',
      'node scripts/audit-gate.mjs',
      'node scripts/verify-evidence.mjs',
      'node scripts/ensure-copilot-deliver.mjs',
      // Safe git commands
      'git add tests/e2e/new.spec.ts',
      'git add src/csv.ts tests/e2e/new.spec.ts',
      'git commit -m "feat: implement docs/specs/order-export.md"',
      'git commit -m "feat: handle -n flag for docs/specs/order-export.md"',
      'git diff origin/main -- tests/e2e/ | head -n 50',
      'cat docs/specs/order-export.md | head -n 50',
      'git status',
      'git log -n 5 -- docs/specs/order-export.md',
      'git show HEAD:docs/specs/order-export.md | wc -l',
      'git branch --show-current',
      'git rev-parse HEAD',
      'git ls-files tests/e2e/',
      'git check-ignore docs/specs/order-export.md',
      'git merge-base origin/main HEAD',
      // Read-only inspection & benign redirects/quoting
      'cat scripts/verify.sh && echo x',
      'echo "docs/specs/order-export.md"',
      "printf '%s\\n' docs/specs/order-export.md",
      "find tests/e2e -name '*.spec.ts'",
      'command -v ./node_modules/.bin/copilot-deliver',
      'test -f docs/specs/order-export.md',
      '[ -f docs/specs/order-export.md ]',
      'cat docs/specs/order-export.md >/dev/null 2>&1',
      'cat docs/specs/order-export.md </dev/null 2>/dev/null',
      'pnpm exec copilot-deliver verify &>/dev/null',
      "copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary 'literal $(not_exec) and `bt`; ok' --spec docs/specs/order-export.md",
      'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "escaped \\$(ok) and \\`ok\\`" --spec docs/specs/order-export.md',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${command}`).toBe(0);
      expect(res.stderr, `expected empty stderr for: ${command}`).toBe('');
    }
  });

  it('runHookPreTool allows the pipeline subcommands and still denies protected guard targets', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const bin = './node_modules/.bin/copilot-deliver';

    const allowedCommands = [
      bin + ' run docs/specs/order-export.md',
      bin + ' run --dry-run docs/specs/order-export.md',
      bin + ' run --json docs/specs/order-export.md',
      bin + ' run 42',
      bin + ' watch',
      bin + ' watch --once --label ready-for-ai',
      bin + ' watch --json',
      bin + ' hook-stop --run feat-20260101-demo',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      bin + ' init',
      bin + ' run --config .copilot-deliver.json docs/specs/order-export.md',
      bin + ' run --config /tmp/loose-governance.json docs/specs/order-export.md',
      bin + ' run --cwd .github/hooks docs/specs/order-export.md',
      bin + ' run --cwd .git docs/specs/order-export.md',
      bin + ' watch --cwd scripts/verify.sh',
      bin + ' run --config=config/local.json docs/specs/order-export.md',
      bin + ' run --cwd=.github/hooks docs/specs/order-export.md',
      bin + ' run --config /tmp/loose-governance.json /tmp/spec.md',
      bin + ' watch --config /tmp/loose-governance.json',
      bin + ' evidence --output docs/specs/order-export.md',
      bin + ' evidence --output .github/hooks/hooks.json',
      bin + ' evidence --manifest .github/hooks/hooks.json',
      bin + ' verify --canary-file docs/specs/order-export.md',
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });

  it('runHookPreTool stages e2e specs that are new relative to the base ref and keeps pre-existing protected tests denied', async () => {
    const { mkdir, rm } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    const repo = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repo });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });

    await mkdir(path.join(repo, 'tests', 'e2e'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    await runner.run('git', ['checkout', '-b', 'feat/order-export'], { cwd: repo });

    const newSpec = path.join(repo, 'tests', 'e2e', 'order-export.spec.ts');
    const existingSpec = path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts');

    // 1. A brand-new e2e spec (new relative to the base ref) may be staged.
    await writeFile(newSpec, "test('exports csv', () => {});\n", 'utf8');
    let res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow for a new e2e spec (reason: ' + res.reason + ')').toBe('allow');
    expect(res.exitCode).toBe(0);

    // 2. The same spec stays stageable after the delivery committed it.
    await git.addAllAndCommit(repo, 'feat: add order export acceptance test');
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow for a committed-but-new e2e spec (reason: ' + res.reason + ')').toBe('allow');

    // 3. Re-staging an edited version of the delivery's own new spec stays allowed.
    await writeFile(newSpec, "test('exports csv', () => {});\ntest('escapes quotes', () => {});\n", 'utf8');
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow for an edited new e2e spec (reason: ' + res.reason + ')').toBe('allow');

    // 4. Staging the deletion of a spec is never allowed.
    await rm(newSpec);
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected deny for a deleted e2e spec (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);

    // 5. A pre-existing protected e2e test may not be modified or deleted.
    await writeFile(existingSpec, 'export {}; // tampered\n', 'utf8');
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/orders-console.spec.ts',
    });
    expect(res.decision, 'expected deny for a modified pre-existing e2e test (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);

    await rm(existingSpec);
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git add tests/e2e/orders-console.spec.ts',
    });
    expect(res.decision, 'expected deny for a deleted pre-existing e2e test (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);

    // 6. Directory, implicit and magic pathspecs stay denied.
    for (const command of [
      'git add tests/e2e/',
      'git add .',
      'git add -A',
      'git commit -m "tamper" tests/e2e/orders-console.spec.ts',
    ]) {
      const r = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(r.decision, 'expected deny for: ' + command + ' (reason: ' + r.reason + ')').toBe('deny');
      expect(r.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(r.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });

  it('runHookPreTool resolves delivery newness against origin/main and falls back to HEAD without a base ref', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { NodeCommandRunner } = await import('../../src/core/exec.js');
    const { ExecGitClient } = await import('../../src/core/git.js');
    const runner = new NodeCommandRunner();
    const git = new ExecGitClient(runner);

    // Repo A: origin/main exists, so newness is judged against the merge-base with origin/main.
    const repoA = await makeTempDir();
    await runner.run('git', ['init', '-b', 'main'], { cwd: repoA });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repoA });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repoA });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoA });
    await mkdir(path.join(repoA, 'tests', 'e2e'), { recursive: true });
    await writeFile(path.join(repoA, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repoA, 'base');
    await runner.run('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repoA });
    await runner.run('git', ['checkout', '-b', 'feat/order-export'], { cwd: repoA });
    await writeFile(path.join(repoA, 'tests', 'e2e', 'order-export.spec.ts'), "test('exports csv', () => {});\n", 'utf8');
    await git.addAllAndCommit(repoA, 'feat: add order export acceptance test');

    let res = await runHookPreTool({
      cwd: repoA,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected allow against origin/main (reason: ' + res.reason + ')').toBe('allow');

    res = await runHookPreTool({
      cwd: repoA,
      tool: 'bash',
      command: 'git add tests/e2e/orders-console.spec.ts',
    });
    expect(res.decision, 'expected deny for a pre-existing test (reason: ' + res.reason + ')').toBe('deny');

    // Repo B: neither origin/main nor main exists, so the stricter HEAD comparison is used.
    const repoB = await makeTempDir();
    await runner.run('git', ['init', '-b', 'master'], { cwd: repoB });
    await runner.run('git', ['config', 'user.name', 'Test'], { cwd: repoB });
    await runner.run('git', ['config', 'user.email', 'test@example.com'], { cwd: repoB });
    await runner.run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoB });
    await mkdir(path.join(repoB, 'tests', 'e2e'), { recursive: true });
    await writeFile(path.join(repoB, 'tests', 'e2e', 'order-export.spec.ts'), "test('exports csv', () => {});\n", 'utf8');
    await git.addAllAndCommit(repoB, 'base');

    res = await runHookPreTool({
      cwd: repoB,
      tool: 'bash',
      command: 'git add tests/e2e/order-export.spec.ts',
    });
    expect(res.decision, 'expected deny without a base ref (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr.length).toBeGreaterThan(0);
  });
});
