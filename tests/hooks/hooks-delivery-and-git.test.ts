import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runHookPreTool } from '../../src/hooks/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDirs, makeTempDir } from './hooks-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempDirs();
});

async function createDeliveryRepoWithOriginMain(): Promise<string> {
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
  await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');
  await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
  await writeFile(path.join(repo, 'tests', 'e2e', 'helpers.ts'), 'export {};\n', 'utf8');
  await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}\n', 'utf8');
  await writeFile(path.join(repo, '.env.example'), 'EXAMPLE=1\n', 'utf8');
  await git.addAllAndCommit(repo, 'base');
  await runner.run('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo });
  await runner.run('git', ['checkout', '-b', 'feat/order-export'], { cwd: repo });
  return repo;
}

function blockedCheckoutOrSwitchReason(subcommand: 'checkout' | 'switch'): string {
  return `Blocked mutating "git ${subcommand}" inside agent tool execution (switching branches, passing a start-point, or restoring files is disallowed; only creating a new branch from HEAD with "git checkout -b <new-branch>" or "git switch -c <new-branch>" is allowed).`;
}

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
      'copilot-deliver logs',
      './node_modules/.bin/copilot-deliver logs --json',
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
      bin + ' logs',
      bin + ' logs --json',
      bin + ' logs --export --output /tmp/diagnostic-report.md',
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
      bin + ' logs --output .github/hooks/hooks.json',
      bin + ' logs -o .github/hooks/hooks.json',
      bin + ' logs -o.github/hooks/hooks.json',
      bin + ' logs --cwd .github/hooks',
      bin + ' logs --cwd=.git',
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

  it('runHookPreTool allows shell redirects that create or append to new tests/e2e/ tests and keeps base-ref tests denied', async () => {
    const repo = await createDeliveryRepoWithOriginMain();
    const newSpecRel = 'tests/e2e/order-sort.spec.ts';
    const heredocCommand = `cat > ${newSpecRel} << 'EOF'\nimport { test, expect } from '@playwright/test';\n\ntest('sorts orders', async ({ page }) => {\n  await page.goto('/orders');\n  await expect(page.getByRole('heading')).toHaveText(/orders/i);\n});\nEOF`;

    // 1. Heredoc whole-file write of a spec that does not exist on origin/main creates it.
    let res = await runHookPreTool({ cwd: repo, tool: 'bash', command: heredocCommand });
    expect(res.decision, 'expected allow for heredoc new spec (reason: ' + res.reason + ')').toBe('allow');
    expect(res.exitCode).toBe(0);
    res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: `cat > tests/e2e/incomplete.spec.ts << 'EOF'\ntest('incomplete', () => {});`,
    });
    expect(res.decision, 'expected deny for unterminated heredoc (reason: ' + res.reason + ')').toBe('deny');

    // 1b. Unterminated heredocs fail closed when the input ends before the delimiter line, including
    // when the command ends right at the heredoc declaration with no newline at all.
    for (const command of [
      `cat > tests/e2e/new.spec.ts << EOF`,
      `cat > tests/e2e/new.spec.ts << 'EOF'`,
      `cat > tests/e2e/new.spec.ts <<- EOF`,
      `cat > tests/e2e/new.spec.ts << EOF\ntest('x', () => {});`,
      `cat > tests/e2e/new.spec.ts <<- EOF\n\ttest('x', () => {});`,
    ]) {
      res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(
        res.decision,
        'expected deny for unterminated heredoc: ' + JSON.stringify(command) + ' (reason: ' + res.reason + ')',
      ).toBe('deny');
      expect(res.exitCode, 'expected exit 2 for unterminated heredoc: ' + JSON.stringify(command)).toBe(2);
    }

    // 1c. Control: a delimiter line closes the heredoc, both with and without a trailing newline.
    for (const command of [
      `cat > tests/e2e/heredoc-new.spec.ts << EOF\ntest('x', () => {});\nEOF`,
      `cat > tests/e2e/heredoc-new.spec.ts << EOF\ntest('x', () => {});\nEOF\n`,
    ]) {
      res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(
        res.decision,
        'expected allow for terminated heredoc: ' + JSON.stringify(command) + ' (reason: ' + res.reason + ')',
      ).toBe('allow');
      expect(res.exitCode).toBe(0);
    }

    // 2. Plain `>` creates the same new spec.
    res = await runHookPreTool({ cwd: repo, tool: 'bash', command: `echo 'x' > ${newSpecRel}` });
    expect(res.decision, 'expected allow for > new spec (reason: ' + res.reason + ')').toBe('allow');

    // 3. `>>` appends to the new spec once it is on disk (new to this delivery, absent at base).
    await writeFile(path.join(repo, newSpecRel), "test('sorts orders', () => {});\n", 'utf8');
    res = await runHookPreTool({ cwd: repo, tool: 'bash', command: `echo "// more" >> ${newSpecRel}` });
    expect(res.decision, 'expected allow for >> new spec (reason: ' + res.reason + ')').toBe('allow');

    // 4. `>>` on a not-yet-created new spec is equivalent to creation and is allowed.
    res = await runHookPreTool({ cwd: repo, tool: 'bash', command: `echo 'x' >> tests/e2e/another-new.spec.ts` });
    expect(res.decision, 'expected allow for >> not-yet-created spec (reason: ' + res.reason + ')').toBe('allow');

    // 5. A test that already exists on the base ref stays fully protected from redirect writes.
    for (const command of [
      'cat > tests/e2e/orders-console.spec.ts',
      'cat > tests/e2e/orders-console.spec.ts << \'EOF\'\nexport {};\nEOF',
      `echo 'x' >> tests/e2e/orders-console.spec.ts`,
      `echo 'x' >| tests/e2e/orders-console.spec.ts`,
    ]) {
      const r = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(r.decision, 'expected deny for: ' + command.split('\n')[0] + ' (reason: ' + r.reason + ')').toBe('deny');
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain('Use a create/edit tool to write the new test, or confirm the file is newly created by this delivery');
    }

    // 6. Every other protected path keeps its unconditional redirect deny (no guidance suffix).
    for (const command of [
      'echo x > .github/hooks/x',
      'echo x > docs/specs/x.md',
      'echo x > .env',
      'echo x > schemas/x.yaml',
      'echo x > scripts/verify.sh',
      'echo x > .copilot-deliver.json',
    ]) {
      const r = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(r.decision, 'expected deny for: ' + command + ' (reason: ' + r.reason + ')').toBe('deny');
      expect(r.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(r.stderr, 'expected no e2e guidance for: ' + command).not.toContain('newly created by this delivery');
    }

    // 7. Substitution, glob and quote-confusion targets never reach the allowance.
    for (const command of [
      `echo 'x' > tests/e2e/$(echo order-sort).spec.ts`,
      `echo 'x' > tests/e2e/\`echo order-sort\`.spec.ts`,
      `echo 'x' > tests/e2e/*.spec.ts`,
      `echo 'x' > "tests/e2e/order-sort.spec.ts; rm -rf /"`,
      `echo 'x' > 'tests/e2e/order-sort.spec.ts'`,
      `echo 'x' > tests/e2e/order-sort.spec.ts.extra`,
    ]) {
      const r = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(r.decision, 'expected deny for: ' + command + ' (reason: ' + r.reason + ')').toBe('deny');
      expect(r.exitCode, 'expected exit 2 for: ' + command).toBe(2);
    }

    // 8. A heredoc body stays opaque but subsequent shell segments are still fully guarded.
    const chainedHeredoc = `cat > ${newSpecRel} << 'EOF' && echo x > docs/specs/x.md\nimport { test } from '@playwright/test';\ntest('x', () => {});\nEOF`;
    res = await runHookPreTool({ cwd: repo, tool: 'bash', command: chainedHeredoc });
    expect(res.decision, 'expected deny for protected redirect after heredoc (reason: ' + res.reason + ')').toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('docs/specs/x.md');
  });

  it('runHookPreTool allows creating a new branch from HEAD with git checkout -b and git switch -c', async () => {
    const repo = await createDeliveryRepoWithOriginMain();

    const allowedCommands = [
      'git checkout -b feat/order-export',
      'git checkout -q -b feat/order-export',
      'git checkout --quiet -b feat/order-export',
      'git switch -c feat/order-export',
      'git switch -q -c feat/order-export',
      'git switch --quiet --create feat/order-export',
      'git switch -q --create=feat/order-export',
      'git switch --create=feat/order-export',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${command}`).toBe(0);
      expect(res.stderr, `expected empty stderr for: ${command}`).toBe('');
    }
  });

  it('runHookPreTool denies unsafe checkout and switch forms with an actionable single-line reason', async () => {
    const repo = await createDeliveryRepoWithOriginMain();

    const deniedCommands: Array<{ command: string; subcommand: 'checkout' | 'switch' }> = [
      { command: 'git checkout feat/order-export-csv', subcommand: 'checkout' },
      { command: 'git checkout -b feat/x origin/main', subcommand: 'checkout' },
      { command: 'git checkout -B feat/x', subcommand: 'checkout' },
      { command: 'git checkout -- tests/e2e/orders-console.spec.ts', subcommand: 'checkout' },
      { command: 'git switch main', subcommand: 'switch' },
      { command: 'git switch -C feat/x', subcommand: 'switch' },
      { command: 'git checkout -b main', subcommand: 'checkout' },
      { command: 'git -C /tmp checkout -b feat/x', subcommand: 'checkout' },
    ];

    for (const { command, subcommand } of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny for: ${command} (reason: ${res.reason})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${command}`).toBe(2);
      expect(res.stderr, `expected actionable reason for: ${command}`).toContain(
        blockedCheckoutOrSwitchReason(subcommand),
      );
      expect(res.stderr, `expected single-line stderr for: ${command}`).not.toMatch(/[\r\n]/);
    }

    // A protected-path branch name stays blocked, at minimum by the protected-path rule.
    const protectedBranch = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'git checkout -b docs/specs/foo',
    });
    expect(protectedBranch.decision, 'expected deny for protected branch name').toBe('deny');
    expect(protectedBranch.exitCode).toBe(2);
    expect(protectedBranch.stderr.length).toBeGreaterThan(0);
    expect(protectedBranch.stderr).not.toMatch(/[\r\n]/);
  }, 20000);

  it('runHookPreTool allows git add --dry-run/-n for new tests/e2e specs and reports differentiated deny reasons', async () => {
    const repo = await createDeliveryRepoWithOriginMain();
    const newSpecRel = 'tests/e2e/order-export.spec.ts';
    const newSpecAbs = path.join(repo, newSpecRel);
    const existingSpecRel = 'tests/e2e/orders-console.spec.ts';
    const existingSpecAbs = path.join(repo, existingSpecRel);
    const notOnDiskMessage = `Blocked "git add" targeting "${newSpecRel}": file does not exist on disk yet (create the new tests/e2e/ test file first, or use "git add --dry-run" to probe; staging deletions or modifying tests that already exist on the base ref is blocked).`;
    const existsAtBaseMessage = `Blocked "git add" targeting existing protected test "${existingSpecRel}" (matched "tests/e2e/"; modifying or deleting tests that already exist on the base ref is blocked).`;

    // Before creating the new spec on disk, dry-run probing is allowed.
    for (const command of [
      `git add --dry-run ${newSpecRel}`,
      `git add -n ${newSpecRel}`,
      `git add -n -- ${newSpecRel}`,
    ]) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${command}`).toBe(0);
      expect(res.stderr, `expected empty stderr for: ${command}`).toBe('');
    }

    // Real git add of a not-yet-created spec is denied with the not-on-disk reason.
    let res = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: `git add ${newSpecRel}`,
    });
    expect(res.decision, `expected deny for real git add (reason: ${res.reason})`).toBe('deny');
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain(notOnDiskMessage);
    expect(res.stderr).not.toMatch(/[\r\n]/);

    // --dry-run must never leak into git commit pathspec validation.
    for (const command of [
      `git commit -m "msg" ${newSpecRel}`,
      `git commit --dry-run -m "msg" ${newSpecRel}`,
    ]) {
      const commitRes = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(commitRes.decision, `expected deny for: ${command} (reason: ${commitRes.reason})`).toBe('deny');
      expect(commitRes.exitCode, `expected exit 2 for: ${command}`).toBe(2);
    }

    // After creating the file on disk, both real git add and dry-run are allowed.
    await writeFile(newSpecAbs, "test('exports csv', () => {});\n", 'utf8');
    for (const command of [`git add ${newSpecRel}`, `git add --dry-run ${newSpecRel}`]) {
      res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow after creation for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
    }

    // A base-ref protected e2e test stays denied on disk and after deletion.
    for (const command of [
      `git add ${existingSpecRel}`,
      `git add --dry-run ${existingSpecRel}`,
      `git add -n ${existingSpecRel}`,
    ]) {
      res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny for: ${command} (reason: ${res.reason})`).toBe('deny');
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain(existsAtBaseMessage);
      expect(res.stderr).not.toMatch(/[\r\n]/);
    }

    await rm(existingSpecAbs);
    for (const command of [
      `git add ${existingSpecRel}`,
      `git add --dry-run ${existingSpecRel}`,
      `git add -n ${existingSpecRel}`,
    ]) {
      res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny after deletion for: ${command} (reason: ${res.reason})`).toBe('deny');
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain(existsAtBaseMessage);
      expect(res.stderr).not.toMatch(/[\r\n]/);
    }
  }, 20000);

  it('runHookPreTool keeps commit heredoc message text out of protected-path matching while dangerous substitutions stay denied', async () => {
    const repo = await createDeliveryRepoWithOriginMain();
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');

    const allowedCommands = [
      // GUI regression: standard multiline commit message built with a quoted heredoc.
      `git add src/a.ts && git commit -m "$(cat <<'EOF'\nfeat(orders): add client-side sorting with persistent selection\n\nImplements docs/specs/order-sort.md: four-option sort control\nEOF\n)"`,
      'git commit -m "single line message"',
      `git commit -F - <<'EOF'\nmsg mentioning docs/specs/order-sort.md\nEOF`,
      `git commit -m "$(cat <<'EOF'\nRefs docs/specs/order-sort.md, tests/e2e/, .github/hooks/ and schemas/order.yaml\nEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nLiteral $(rm -rf /) text inside a quoted heredoc must not execute\nEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nBody with unbalanced ) and it's apostrophe\nEOF\n)"`,
    ];
    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode, `expected exit 0 for: ${command}`).toBe(0);
      expect(res.stderr, `expected empty stderr for: ${command}`).toBe('');
    }

    const deniedCommands = [
      // Unquoted delimiter expands body substitutions at runtime: real command execution syntax.
      `git commit -m "$(cat <<EOF\n$(rm -rf /)\nEOF\n)"`,
      `git commit -m "docs/specs update $(node -e 'console.log(1)')"`,
      `git commit -m "docs/specs update $(echo x > docs/specs/y.md)"`,
      'git add docs/specs/order-export.md && git commit -m "ok"',
      'git commit -m "ok" -- docs/specs/order-export.md',
      'git commit --no-verify -m "ok"',
      'git commit --all -m "ok"',
      'git commit --pathspec-from-file=/tmp/list -m "ok"',
      'cat .env',
      'git push origin main',
      'echo x > docs/specs/order-export.md',
    ];
    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny for: ${command} (reason: ${res.reason})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${command}`).toBe(2);
      expect(res.stderr.length, `expected non-empty stderr for: ${command}`).toBeGreaterThan(0);
    }
  }, 20000);

  it('parseGitCommitFlags keeps commit message text out of pathspecs', async () => {
    const { parseGitCommitFlags } = await import('../../src/hooks/pre-tool/git-policy.js');
    expect(parseGitCommitFlags(['-m', 'feat: docs/specs/order-sort.md']).pathspecs).toEqual([]);
    expect(parseGitCommitFlags(['--message', 'docs/specs/order-sort.md']).pathspecs).toEqual([]);
    expect(parseGitCommitFlags(['--message=docs/specs/order-sort.md']).pathspecs).toEqual([]);
    expect(parseGitCommitFlags(['-F', '-']).pathspecs).toEqual([]);
    expect(parseGitCommitFlags(['-m', 'msg', '--', 'docs/specs/order-export.md']).pathspecs).toEqual([
      'docs/specs/order-export.md',
    ]);
    expect(parseGitCommitFlags(['--no-verify', '-m', 'msg']).hasNoVerify).toBe(true);
    expect(parseGitCommitFlags(['--all', '-m', 'msg']).hasAll).toBe(true);
    expect(parseGitCommitFlags(['--pathspec-from-file', '/tmp/list', '-m', 'msg']).hasPathspecFromFile).toBe(true);
    expect(parseGitCommitFlags(['--pathspec-from-file=/tmp/list']).hasPathspecFromFile).toBe(true);
  });

  it('runHookPreTool denies dry-run git add for non-e2e protected paths and keeps the .env redline intact', async () => {
    const repo = await createDeliveryRepoWithOriginMain();

    const protectedDenied = [
      'git add --dry-run docs/specs/order-export.md',
      'git add --dry-run docs/specs/brand-new.md',
      'git add -n .github/hooks/hooks.json',
      'git add --dry-run .github/hooks/new.json',
      'git add --dry-run tests/e2e/helpers.ts',
      'git add --dry-run tests/e2e/new-helper.ts',
    ];
    for (const command of protectedDenied) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny for: ${command} (reason: ${res.reason})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${command}`).toBe(2);
      expect(res.stderr, `expected general protected-path reason for: ${command}`).toContain(
        'targeting protected path or ancestor',
      );
      expect(res.stderr, `must not report not-on-disk for: ${command}`).not.toContain(
        'file does not exist on disk yet',
      );
      expect(res.stderr).not.toMatch(/[\r\n]/);
    }

    const envDenied = [
      'ls -a .env*',
      'ls -la .env.*',
      'cat .env',
      'cat .env.local',
      'git add --dry-run .env',
      'git checkout -b .env',
    ];
    for (const command of envDenied) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected deny for: ${command} (reason: ${res.reason})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${command}`).toBe(2);
      expect(res.stderr.length, `expected non-empty stderr for: ${command}`).toBeGreaterThan(0);
      expect(res.stderr, `expected single-line stderr for: ${command}`).not.toMatch(/[\r\n]/);
    }

    const envExample = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'cat .env.example',
    });
    expect(envExample.decision, `expected allow for .env.example (reason: ${envExample.reason})`).toBe('allow');
    expect(envExample.exitCode).toBe(0);
    expect(envExample.stderr).toBe('');
  }, 20000);
});
