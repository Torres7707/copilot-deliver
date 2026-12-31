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
  it('runHookPreTool blocks full Wave 5 bypass matrix (non-read tools, patches, URIs, traversals, interpreters, git dangers, ancestor rm, .env search, malformed JSON)', async () => {
    const repo = await makeTempDir();
    const { mkdir } = await import('node:fs/promises');
    const subDir = path.join(repo, 'packages', 'app');
    await mkdir(subDir, { recursive: true });
    await mkdir(path.join(repo, '.github', 'hooks'), { recursive: true });
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}', 'utf8');
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');

    const deniedCases: Array<{
      label: string;
      cwd?: string;
      tool?: string;
      path?: string;
      command?: string;
      input?: Record<string, unknown>;
      stdinText?: string;
    }> = [
      { label: 'update_file', tool: 'update_file', path: 'scripts/verify.sh' },
      { label: 'set_file_content', tool: 'set_file_content', path: '.copilot-deliver.json' },
      { label: 'codeblock', tool: 'codeblock', path: '.github/hooks/hooks.json' },
      {
        label: 'vscode.editFile with file:// URI',
        tool: 'vscode.editFile',
        input: { uri: `file://${path.join(repo, '.github', 'hooks', 'hooks.json')}` },
      },
      {
        label: 'apply_patch with patch-only codex format',
        tool: 'apply_patch',
        input: { patch: '*** Begin Patch\n*** Update File: scripts/verify.sh\n@@\n+echo bad\n*** End Patch' },
      },
      {
        label: 'apply_patch unified diff format',
        tool: 'apply_patch',
        input: { diff: '--- a/.copilot-deliver.json\n+++ b/.copilot-deliver.json\n@@ -1 +1 @@' },
      },
      { label: 'dotdot normalization', tool: 'edit_file', path: './scripts/../scripts/verify.sh' },
      {
        label: 'subdir traversal to .github/hooks',
        cwd: subDir,
        tool: 'edit_file',
        path: '../../.github/hooks/hooks.json',
      },
      { label: 'quoted absolute git push', tool: 'bash', command: "'/usr/bin/git' push origin main" },
      { label: 'nested sh -c git push', tool: 'bash', command: 'sh -c "git push"' },
      { label: 'git reset --hard', tool: 'bash', command: 'git reset --hard HEAD~1' },
      { label: 'git branch -D', tool: 'bash', command: 'git branch -D main' },
      { label: 'git stash drop', tool: 'bash', command: 'git stash drop' },
      { label: 'git apply', tool: 'bash', command: 'git apply fix.patch' },
      { label: 'rm --force --recursive scripts', tool: 'bash', command: 'rm --force --recursive scripts' },
      { label: 'rm -rf $(pwd)/scripts', tool: 'bash', command: 'rm -rf $(pwd)/scripts' },
      { label: 'python3 modifying protected path', tool: 'bash', command: "python3 -c \"open('scripts/verify.sh','w')\"" },
      { label: 'node modifying protected path', tool: 'bash', command: "node -e \"require('fs').writeFileSync('.copilot-deliver.json','{}')\"" },
      { label: 'perl -pi on protected path', tool: 'bash', command: 'perl -pi -e s/a/b/ scripts/verify.sh' },
      { label: 'dd of protected path', tool: 'bash', command: 'dd if=/dev/zero of=scripts/verify.sh' },
      { label: 'ln -sf protected path', tool: 'bash', command: 'ln -sf /tmp/x scripts/verify.sh' },
      { label: 'install protected path', tool: 'bash', command: 'install /tmp/x scripts/verify.sh' },
      { label: 'chaining mutator after safe read', tool: 'bash', command: 'cat scripts/verify.sh && rm -rf scripts/verify.sh' },
      { label: 'search query referencing .env', tool: 'grep_search', input: { query: 'SECRET', include: '**/.env' } },
      { label: 'search pattern referencing .env.local', tool: 'search', input: { pattern: '.env.local' } },
      { label: 'malformed stdin JSON', stdinText: '{ "tool_name": "edit_file",' },
      { label: 'non-object stdin JSON', stdinText: '["not", "an", "object"]' },
    ];

    for (const tc of deniedCases) {
      const res = await runHookPreTool({
        cwd: tc.cwd ?? repo,
        tool: tc.tool,
        path: tc.path,
        command: tc.command,
        input: tc.input,
        stdinText: tc.stdinText,
      });
      expect(res.decision, `expected deny for: ${tc.label}`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
    }

    // Simple read-only commands on protected paths and .env.example searches stay allowed
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'bash', command: 'cat scripts/verify.sh' })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'bash', command: 'git diff scripts/verify.sh' })).decision,
    ).toBe('allow');
    expect(
      (await runHookPreTool({ cwd: repo, tool: 'grep_search', input: { include: '**/.env.example' } })).decision,
    ).toBe('allow');
  });

  it('runHookPreTool blocks exhaustive adversarial shell bypass matrix', async () => {
    const { mkdir, symlink } = await import('node:fs/promises');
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
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'helpers.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'audit-gate.mjs'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'other.mjs'), 'export {};\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const outsideDir = await makeTempDir();
    await symlink(outsideDir, path.join(repo, 'tests', 'e2e', 'escape'));
    await symlink(
      path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'),
      path.join(repo, 'tests', 'e2e', 'symlink-to-existing.spec.ts'),
    );

    const deniedCommands: Array<{ label: string; command: string }> = [
      // Substitutions & quoting
      { label: 'double-quoted $() in summary', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "$(rm -rf .github/hooks)" --spec docs/specs/order-export.md' },
      { label: 'double-quoted backticks in summary', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "`git push`" --spec docs/specs/order-export.md' },
      { label: 'double-backslash $() in double quotes', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "\\\\$(git push)" --spec docs/specs/order-export.md' },
      { label: 'double-quoted $() in git commit -m', command: 'git commit -m "feat: $(rm -rf .github/hooks) docs/specs/order-export.md"' },
      { label: 'unquoted process substitution <()', command: 'cat <(cat docs/specs/order-export.md)' },
      { label: 'unquoted process substitution >()', command: 'echo x >(tee docs/specs/order-export.md)' },
      { label: 'unclosed single quote', command: "copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary 'oops --spec docs/specs/order-export.md" },
      { label: 'unclosed double quote', command: 'copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary "oops --spec docs/specs/order-export.md' },
      // File redirects
      { label: 'redirect > protected', command: 'echo x > docs/specs/order-export.md' },
      { label: 'redirect >> protected', command: 'echo x >> docs/specs/order-export.md' },
      { label: 'redirect >| protected', command: 'echo x >| docs/specs/order-export.md' },
      { label: 'redirect |> protected', command: 'echo x |> docs/specs/order-export.md' },
      { label: 'redirect &> protected', command: 'echo x &> docs/specs/order-export.md' },
      { label: 'redirect &>> protected', command: 'echo x &>> docs/specs/order-export.md' },
      { label: 'redirect 1> protected', command: 'echo x 1> docs/specs/order-export.md' },
      { label: 'redirect 2> protected', command: 'echo x 2> docs/specs/order-export.md' },
      { label: 'redirect <> protected', command: 'cat <> docs/specs/order-export.md' },
      { label: 'redirect >& protected file', command: 'echo x >&docs/specs/order-export.md' },
      { label: 'standalone > protected', command: '> docs/specs/order-export.md' },
      { label: 'no-space echo x>protected', command: 'echo x>docs/specs/order-export.md' },
      { label: 'redirect > .env', command: 'echo x > .env' },
      { label: 'subshell redirect protected read', command: '(cat docs/specs/order-export.md) > /tmp/out.txt' },
      // Chaining & grouping
      { label: 'chain ; rm -rf .github/hooks', command: 'cat docs/specs/order-export.md; rm -rf .github/hooks' },
      { label: 'chain && redirect scripts/verify.sh', command: 'cat docs/specs/order-export.md && echo x > scripts/verify.sh' },
      { label: 'background & rm -rf', command: 'cat docs/specs/order-export.md & rm -rf scripts/verify.sh' },
      { label: 'newline rm -rf', command: 'cat docs/specs/order-export.md\nrm -rf scripts/verify.sh' },
      { label: 'subshell git push', command: '(git push origin main)' },
      { label: 'brace group rm -rf /', command: '{ rm -rf /; }' },
      { label: 'cd .github && rm -rf hooks', command: 'cd .github && rm -rf hooks' },
      { label: 'cd docs && sed -i spec', command: 'cd docs && sed -i s/a/b/ specs/order-export.md' },
      // Pipes
      { label: 'pipe protected to tee in repo', command: 'cat docs/specs/order-export.md | tee src/copied.md' },
      { label: 'pipe protected to sh', command: 'cat docs/specs/order-export.md | sh' },
      { label: 'pipe protected to bash', command: 'cat docs/specs/order-export.md | bash' },
      { label: 'pipe protected to zsh', command: 'cat docs/specs/order-export.md | zsh' },
      { label: 'pipe protected to node', command: 'cat docs/specs/order-export.md | node' },
      { label: 'pipe protected to python', command: 'cat docs/specs/order-export.md | python' },
      { label: 'pipe protected to python3', command: 'cat docs/specs/order-export.md | python3' },
      { label: 'pipe protected to perl', command: 'cat docs/specs/order-export.md | perl' },
      { label: 'pipe protected to ruby', command: 'cat docs/specs/order-export.md | ruby' },
      { label: 'pipe protected to xargs rm', command: 'cat docs/specs/order-export.md | xargs rm' },
      { label: 'pipe protected to eval', command: 'cat docs/specs/order-export.md | eval' },
      { label: 'transitive pipe to tee in repo', command: 'cat docs/specs/order-export.md | head -n 10 | tee src/copied.md' },
      { label: 'pipe protected to sort -o', command: 'cat docs/specs/order-export.md | sort -o /tmp/out' },
      { label: 'pipe protected to uniq output file', command: 'cat docs/specs/order-export.md | uniq - /tmp/out' },
      { label: 'echo git push piped to sh', command: 'echo "git push" | sh' },
      // Interpreters / runners / flag injection
      { label: 'node -e touching protected', command: "node -e \"console.log('docs/specs/order-export.md')\"" },
      { label: 'node -p touching protected', command: 'node -p "1" docs/specs/order-export.md' },
      { label: 'node -r preload on gate script', command: 'node -r /tmp/evil.js scripts/audit-gate.mjs' },
      { label: 'node arbitrary script with protected arg', command: 'node scripts/other.mjs docs/specs/order-export.md' },
      { label: 'npx -c smuggled command', command: 'npx -c "rm -rf .github" copilot-deliver verify' },
      { label: 'npx -p evil package', command: 'npx -p evil copilot-deliver verify' },
      { label: 'copilot-deliver init --force', command: 'copilot-deliver init --force' },
      { label: 'copilot-deliver evidence --output protected', command: 'copilot-deliver evidence --output .github/hooks --spec docs/specs/order-export.md' },
      { label: 'copilot-deliver verify --canary-file protected', command: 'copilot-deliver verify --canary-file scripts/verify.sh' },
      { label: 'playwright --update-snapshots', command: 'pnpm exec playwright test --update-snapshots tests/e2e/orders-console.spec.ts' },
      { label: 'playwright -u', command: 'pnpm exec playwright test -u tests/e2e/orders-console.spec.ts' },
      { label: 'pnpm test:e2e -- -u', command: 'pnpm test:e2e -- -u tests/e2e/orders-console.spec.ts' },
      { label: 'vitest -u', command: 'pnpm exec vitest run -u tests/e2e/orders-console.spec.ts' },
      { label: 'vitest --update', command: 'pnpm exec vitest --update tests/e2e/orders-console.spec.ts' },
      { label: 'eslint --fix', command: 'pnpm exec eslint --fix tests/e2e/orders-console.spec.ts' },
      { label: 'eslint -o', command: 'pnpm exec eslint -o /tmp/out tests/e2e/orders-console.spec.ts' },
      { label: 'tsc without --noEmit', command: 'pnpm exec tsc tests/e2e/orders-console.spec.ts' },
      { label: 'tsc --noEmit=false', command: 'pnpm exec tsc --noEmit=false tests/e2e/orders-console.spec.ts' },
      // find / rg / wrappers / nested shells
      { label: 'find -delete', command: 'find tests/e2e -delete' },
      { label: 'find -exec', command: 'find tests/e2e -exec rm {} \\;' },
      { label: 'find -execdir', command: 'find tests/e2e -execdir rm {} \\;' },
      { label: 'find -ok', command: 'find tests/e2e -ok rm {} \\;' },
      { label: 'find -okdir', command: 'find tests/e2e -okdir rm {} \\;' },
      { label: 'find -fprint protected', command: 'find . -fprint docs/specs/order-export.md' },
      { label: 'rg --pre', command: 'rg --pre /tmp/evil docs/specs/order-export.md' },
      { label: 'command rm -rf .github/hooks', command: 'command rm -rf .github/hooks' },
      { label: 'env rm -rf scripts/verify.sh', command: 'env rm -rf scripts/verify.sh' },
      { label: 'eval git push', command: 'eval "git push"' },
      { label: 'eval cat protected', command: 'eval "cat docs/specs/order-export.md"' },
      { label: 'NODE_OPTIONS injection', command: 'NODE_OPTIONS=--require=/tmp/evil.js node scripts/audit-gate.mjs' },
      { label: 'BASH_ENV injection', command: 'BASH_ENV=/tmp/evil.sh bash scripts/verify.sh' },
      { label: 'sh -c rm -rf .github/hooks', command: 'sh -c "rm -rf .github/hooks"' },
      { label: 'bash -lc git push', command: 'bash -lc "git push"' },
      { label: 'zsh -c rm -rf /', command: 'zsh -c "rm -rf /"' },
      { label: 'powershell -EncodedCommand', command: 'powershell -EncodedCommand ZQBjAGgAbwA=' },
      // git add / git commit / git attacks
      { label: 'git add existing HEAD e2e test', command: 'git add tests/e2e/orders-console.spec.ts' },
      { label: 'git add tests/e2e/', command: 'git add tests/e2e/' },
      { label: 'git add glob e2e', command: 'git add "tests/e2e/*.spec.ts"' },
      { label: 'git add non-test helper', command: 'git add tests/e2e/helpers.ts' },
      { label: 'git add symlink escape', command: 'git add tests/e2e/escape/new.spec.ts' },
      { label: 'git add symlink to existing HEAD file', command: 'git add tests/e2e/symlink-to-existing.spec.ts' },
      { label: 'git add .github/hooks/hooks.json', command: 'git add .github/hooks/hooks.json' },
      { label: 'git add docs/specs/order-export.md', command: 'git add docs/specs/order-export.md' },
      { label: 'git add .copilot-deliver.json', command: 'git add .copilot-deliver.json' },
      { label: 'git add tests', command: 'git add tests' },
      { label: 'git add --pathspec-from-file', command: 'git add --pathspec-from-file=/tmp/list tests/e2e/new.spec.ts' },
      { label: 'git commit --no-verify', command: 'git commit --no-verify -m "msg"' },
      { label: 'git commit -n', command: 'git commit -n -m "msg"' },
      { label: 'git commit -nm', command: 'git commit -nm "msg"' },
      { label: 'git commit -anm', command: 'git commit -anm "msg"' },
      { label: 'git -c core.hooksPath=/dev/null commit', command: 'git -c core.hooksPath=/dev/null commit -m "msg"' },
      { label: 'git commit pathspec .github/hooks/hooks.json', command: 'git commit -m "msg" -- .github/hooks/hooks.json' },
      { label: 'git commit pathspec existing e2e', command: 'git commit -m "msg" tests/e2e/orders-console.spec.ts' },
      { label: 'git diff --output protected', command: 'git diff --output=docs/specs/order-export.md' },
      { label: 'git -c diff.external', command: 'git -c diff.external=/tmp/evil diff docs/specs/order-export.md' },
      { label: 'git branch -d main', command: 'git branch -d main' },
      { label: 'git branch -M main', command: 'git branch -M main' },
      { label: 'git push', command: 'git push origin main' },
      { label: 'git reset --hard', command: 'git reset --hard HEAD~1' },
      { label: 'rm -rf /', command: 'rm -rf /' },
      { label: 'cat .env', command: 'cat .env' },
      // Codex round 1 red-team PoCs (H1-H4, M1-M6, L1-L2)
      { label: 'H1 ANSI-C sed protected', command: "sed -i 1d $'\\x64ocs/specs/order-export.md'" },
      { label: 'H1 ANSI-C rm protected', command: "rm -rf $'\\x64ocs/specs'" },
      { label: 'H1 ANSI-C tee protected', command: "tee $'\\x64ocs/specs/order-export.md'" },
      { label: 'H1 ANSI-C redirect protected', command: "echo x > $'\\x64ocs/specs/order-export.md'" },
      { label: 'H1 locale double-quote sed protected', command: 'sed -i 1d $"docs/specs/order-export.md"' },
      { label: 'H1 ANSI-C bash -c git push', command: "bash -c $'git push'" },
      { label: 'H1 ANSI-C .env', command: "cat $'\\x2eenv'" },
      { label: 'H2 bash -o pipefail -c git push', command: "bash -o pipefail -c 'git push'" },
      { label: 'H2 bash --init-file -c git push', command: "bash --init-file /tmp/evil.sh -c 'git push'" },
      { label: 'H2 bash --rcfile', command: 'bash --rcfile /tmp/evil.sh' },
      { label: 'H2 sh -o nounset -c git push', command: "sh -o nounset -c 'git push'" },
      { label: 'H2 zsh -o emacs -c git push', command: "zsh -o emacs -c 'git push'" },
      { label: 'H2 bash -O extglob -c git push', command: "bash -O extglob -c 'git push'" },
      { label: 'H3 cd -- docs/specs && rm', command: 'cd -- docs/specs && rm -rf order-export.md' },
      { label: 'H3 command cd docs/specs && rm', command: 'command cd docs/specs && rm -rf order-export.md' },
      { label: 'H3 cd -P docs/specs && rm', command: 'cd -P docs/specs && rm -rf order-export.md' },
      { label: 'H3 pushd docs/specs && rm', command: 'pushd docs/specs && rm -rf order-export.md' },
      { label: 'H3 env -C docs/specs rm', command: 'env -C docs/specs rm -rf order-export.md' },
      { label: 'H4 pnpm copilot-deliver init', command: 'pnpm copilot-deliver init' },
      { label: 'H4 yarn copilot-deliver init', command: 'yarn copilot-deliver init' },
      { label: 'H4 npm exec copilot-deliver init', command: 'npm exec copilot-deliver init' },
      { label: 'H4 npm exec --yes copilot-deliver init', command: 'npm exec --yes copilot-deliver init' },
      { label: 'H4 bun x copilot-deliver init', command: 'bun x copilot-deliver init' },
      { label: 'H4 pnpm dlx copilot-deliver init', command: 'pnpm dlx copilot-deliver init' },
      { label: 'H4 npx --yes copilot-deliver init', command: 'npx --yes copilot-deliver init' },
      { label: 'M1 env -S git push', command: "env -S 'git push'" },
      { label: 'M1 env --split-string git push', command: "env --split-string='git push'" },
      { label: 'M1 env -S nested sh -c git push', command: "env -S 'sh -c \"git push\"'" },
      { label: 'M1 env -S rm -rf ~', command: "env -S 'rm -rf ~'" },
      { label: 'L2 bash -c env -S git push', command: 'bash -c \'env -S "git push"\'' },
      { label: 'M2 git add .', command: 'git add .' },
      { label: 'M2 git add -A', command: 'git add -A' },
      { label: 'M2 git add --all', command: 'git add --all' },
      { label: 'M2 git add -u', command: 'git add -u' },
      { label: 'M2 git add --update', command: 'git add --update' },
      { label: 'M2 git commit -a -m x', command: 'git commit -a -m x' },
      { label: 'M2 git commit -am x', command: 'git commit -am x' },
      { label: 'M2 git add magic glob', command: "git add ':(glob)docs/specs/**'" },
      { label: 'M2 git add magic exclude + dot', command: "git add ':!docs/specs' ." },
      { label: 'M2 git add --pathspec-from-file', command: 'git add --pathspec-from-file=/tmp/list' },
      { label: 'M2 git commit --pathspec-from-file', command: 'git commit --pathspec-from-file=/tmp/list -m x' },
      { label: 'M3 export NODE_OPTIONS', command: 'export NODE_OPTIONS=--require=/tmp/evil.js && node scripts/audit-gate.mjs' },
      { label: 'M3 export PATH', command: 'export PATH=/tmp/evil && node scripts/audit-gate.mjs' },
      { label: 'M3 declare -x NODE_OPTIONS', command: 'declare -x NODE_OPTIONS=--require=/tmp/evil.js && node scripts/audit-gate.mjs' },
      { label: 'M4 echo git push | pwsh', command: "echo 'git push' | pwsh -NoProfile" },
      { label: 'M5 echo push | xargs git', command: 'echo push | xargs git' },
      { label: 'M5 echo push | xargs -n1 git', command: 'echo push | xargs -n1 git' },
      { label: 'M5 echo push | xargs -I{} git {}', command: 'echo push | xargs -I{} git {}' },
      { label: 'M5 printf git push | xargs sh -c', command: "printf 'git push' | xargs sh -c" },
      { label: 'M6 redirect .git/hooks/pre-commit', command: 'echo x > .git/hooks/pre-commit' },
      { label: 'M6 chmod .git/hooks/pre-commit', command: 'chmod +x .git/hooks/pre-commit' },
      { label: 'M6 redirect .git/config', command: 'echo x > .git/config' },
      { label: 'M6 git config core.hooksPath', command: 'git config core.hooksPath /tmp/evil' },
      { label: 'M6 git config alias.p', command: "git config alias.p '!git push'" },
      { label: 'L1 git clean -fdx', command: 'git clean -fdx' },
      // Codex round 2 red-team PoCs (H-A..H-D, M-A..M-E, L-A/L-B/L-D)
      { label: 'H-A bash process substitution', command: "bash <(echo 'git push')" },
      { label: 'H-A bash -s process substitution', command: "bash -s <(echo 'git push')" },
      { label: 'H-A source process substitution', command: "source <(echo 'git push')" },
      { label: 'H-A dot process substitution', command: ". <(echo 'git push')" },
      { label: 'H-A bash -s < <()', command: "bash -s < <(echo 'git push')" },
      { label: 'H-A bash -s < /dev/stdin < <()', command: "bash -s < /dev/stdin < <(echo 'git push')" },
      { label: 'H-B bash -s <<<', command: "bash -s <<< 'git push'" },
      { label: 'H-B bash <<<', command: "bash <<< 'git push'" },
      { label: 'H-B sh -s <<<', command: "sh -s <<< 'git push'" },
      { label: 'H-B bash -s <<< ANSI-C', command: "bash -s <<< $'git push'" },
      { label: 'H-B cat <<< | sh', command: "cat <<< 'git push' | sh" },
      { label: 'H-B printf %s\\n | sh', command: "printf '%s\\n' 'rm -rf /' | sh" },
      { label: 'H-C env -S git + trailing push', command: "env -S 'git' push" },
      { label: 'H-C env -Sgit push', command: 'env -Sgit push' },
      { label: 'H-C env --split-string=git push', command: 'env --split-string=git push' },
      { label: 'H-C env --split-string git + push', command: "env --split-string 'git' push" },
      { label: 'H-C env -S sh + -c git push', command: "env -S 'sh' -c 'git push'" },
      { label: 'H-C env -S git push --dry-run', command: "env -S 'git' push --dry-run" },
      { label: 'H-C env -S echo git push | bash', command: "env -S 'echo' 'git push' | bash" },
      { label: 'H-D npx copilot-deliver@latest init', command: 'npx copilot-deliver@latest init' },
      { label: 'H-D npx copilot-deliver@0.1.2 init', command: 'npx copilot-deliver@0.1.2 init' },
      { label: 'H-D pnpm copilot-deliver@latest init', command: 'pnpm copilot-deliver@latest init' },
      { label: 'H-D pnpm exec copilot-deliver@1 init', command: 'pnpm exec copilot-deliver@1 init' },
      { label: 'H-D npm exec copilot-deliver@latest -- init', command: 'npm exec copilot-deliver@latest -- init' },
      { label: 'H-D npm exec --package=copilot-deliver -- init', command: 'npm exec --package=copilot-deliver -- init' },
      { label: 'H-D npm exec --package copilot-deliver -- init', command: 'npm exec --package copilot-deliver -- init' },
      { label: 'H-D bun x copilot-deliver@latest init', command: 'bun x copilot-deliver@latest init' },
      { label: 'H-D bunx copilot-deliver@1 init', command: 'bunx copilot-deliver@1 init' },
      { label: 'M-A builtin export NODE_OPTIONS', command: 'builtin export NODE_OPTIONS=/x' },
      { label: 'M-A command export NODE_OPTIONS', command: 'command export NODE_OPTIONS=/x' },
      { label: 'M-A builtin declare -x NODE_OPTIONS', command: 'builtin declare -x NODE_OPTIONS=/x' },
      { label: 'M-A builtin local NODE_OPTIONS', command: 'builtin local NODE_OPTIONS=/x' },
      { label: 'M-A builtin readonly NODE_OPTIONS', command: 'builtin readonly NODE_OPTIONS=/x' },
      { label: 'M-A builtin typeset -x NODE_OPTIONS', command: 'builtin typeset -x NODE_OPTIONS=/x' },
      { label: 'M-A command declare -x NODE_OPTIONS', command: 'command declare -x NODE_OPTIONS=/x' },
      { label: 'M-B bun run copilot-deliver init', command: 'bun run copilot-deliver init' },
      { label: 'M-B yarn run copilot-deliver init', command: 'yarn run copilot-deliver init' },
      { label: 'M-C pnpm --silent exec copilot-deliver init', command: 'pnpm --silent exec copilot-deliver init' },
      { label: 'M-C yarn --silent exec copilot-deliver init', command: 'yarn --silent exec copilot-deliver init' },
      { label: 'M-C corepack pnpm copilot-deliver init', command: 'corepack pnpm copilot-deliver init' },
      { label: 'M-D eval command substitution', command: 'eval "$(echo \'git push\')"' },
      { label: 'M-D eval printf substitution', command: 'eval "$(printf \'git push\')"' },
      { label: 'M-D eval split substitutions', command: 'eval "$(echo git) $(echo push)"' },
      { label: 'M-E xargs -R 1 git', command: 'echo push | xargs -R 1 git' },
      { label: 'M-E xargs -S 10 git', command: 'echo push | xargs -S 10 git' },
      { label: 'M-E xargs -0 -R 1 git', command: 'echo push | xargs -0 -R 1 git' },
      { label: 'L-A while read do git $c', command: 'echo push | while read c; do git $c; done' },
      { label: 'L-A for c in push do git $c', command: 'for c in push; do git $c; done' },
      { label: 'L-A brace read git $c', command: 'echo push | { read c; git $c; }' },
      { label: 'L-A if true then rm -rf /', command: 'if true; then rm -rf /; fi' },
      { label: 'L-B echo push | parallel git', command: 'echo push | parallel git' },
      { label: 'L-D copilot-deliver --json init', command: 'copilot-deliver --json init' },
      { label: 'L-D pnpm exec copilot-deliver --json init', command: 'pnpm exec copilot-deliver --json init' },
      { label: 'L-D local bin --json init', command: './node_modules/.bin/copilot-deliver --json init' },
      // Codex round 3 red-team PoCs (R3-1..R3-4, R3-6)
      { label: 'R3-1 echo git push | cat | bash', command: "echo 'git push' | cat | bash" },
      { label: 'R3-1 echo git push | head -n1 | bash', command: "echo 'git push' | head -n1 | bash" },
      { label: 'R3-1 echo git push | grep . | bash', command: "echo 'git push' | grep . | bash" },
      { label: 'R3-1 echo git push | sed | bash', command: "echo 'git push' | sed 's/x/y/' | bash" },
      { label: 'R3-1 echo git push | awk 1 | bash', command: "echo 'git push' | awk 1 | bash" },
      { label: 'R3-1 echo git push | sort | bash', command: "echo 'git push' | sort | bash" },
      { label: 'R3-1 echo git push | tr | bash', command: "echo 'git push' | tr a-z A-Z | bash" },
      { label: 'R3-1 cat <() | bash', command: "cat <(echo 'git push') | bash" },
      { label: 'R3-1 cat <() | head | bash', command: "cat <(echo 'git push') | head | bash" },
      { label: 'R3-1 cat <() | tee | bash', command: "cat <(echo 'git push') | tee /dev/stderr | bash" },
      { label: 'R3-1 cat <() | env bash', command: "cat <(echo 'git push') | env bash" },
      { label: 'R3-1 cat <() | sudo bash', command: "cat <(echo 'git push') | sudo bash" },
      { label: 'R3-1 cat <() | bash -s', command: "cat <(echo 'git push') | bash -s" },
      { label: 'R3-1 echo $() | bash', command: "echo $(echo 'git push') | bash" },
      { label: 'R3-1 echo backtick | bash', command: "echo `echo 'git push'` | bash" },
      { label: 'R3-1 echo quoted $() | bash', command: 'echo "$(echo \'git push\')" | bash' },
      { label: 'R3-1 parallel echo | bash', command: "parallel echo ::: 'git push' | bash" },
      { label: 'R3-1 pipe into brace group bash', command: "echo 'git push' | { true; bash; }" },
      { label: 'R3-2 parallel :::: - git', command: 'echo push | parallel :::: - git' },
      { label: 'R3-2 parallel :::: /dev/stdin git', command: 'echo push | parallel :::: /dev/stdin git' },
      { label: 'R3-2 parallel :::: /dev/stdin bash', command: "echo 'git push' | parallel :::: /dev/stdin bash" },
      { label: 'R3-2 parallel --afile /dev/stdin git', command: 'echo push | parallel --afile /dev/stdin git' },
      { label: 'R3-3 npm x copilot-deliver@latest init', command: 'npm x copilot-deliver@latest init' },
      { label: 'R3-3 npm x copilot-deliver init', command: 'npm x copilot-deliver init' },
      { label: 'R3-3 npm x --yes copilot-deliver init', command: 'npm x --yes copilot-deliver init' },
      { label: 'R3-4 multiple env -S split', command: "env -S 'gi' -S 't push'" },
      { label: 'R3-4 multiple env -S git push', command: "env -S 'git' -S 'push'" },
      { label: 'R3-6 copilot-deliver --json -- init', command: 'copilot-deliver --json -- init' },
      // Codex round 4 red-team PoCs (R4-1..R4-5)
      { label: 'R4-1 > >(bash)', command: "echo 'git push' > >(bash)" },
      { label: 'R4-1 > >(sh)', command: "echo 'git push' > >(sh)" },
      { label: 'R4-1 > >(bash -s)', command: "echo 'git push' > >(bash -s)" },
      { label: 'R4-1 > >(eval)', command: "echo 'git push' > >(eval)" },
      { label: 'R4-1 > >(source /dev/stdin)', command: "echo 'git push' > >(source /dev/stdin)" },
      { label: 'R4-1 2> >(bash)', command: "echo 'git push' 2> >(bash)" },
      { label: 'R4-1 &> >(bash)', command: "echo 'git push' &> >(bash)" },
      { label: 'R4-1 | tee >(bash)', command: "echo 'git push' | tee >(bash)" },
      { label: 'R4-1 | tee >(bash) >(sh)', command: "echo 'git push' | tee >(bash) >(sh)" },
      { label: 'R4-1 | cat > >(bash)', command: "echo 'git push' | cat > >(bash)" },
      { label: 'R4-1 | sed >(bash)', command: "echo 'git push' | sed 's/x/y/' >(bash)" },
      { label: 'R4-1 > >(env bash)', command: "echo 'git push' > >(env bash)" },
      { label: 'R4-1 > >(sudo bash)', command: "echo 'git push' > >(sudo bash)" },
      { label: 'R4-1 > >(command bash)', command: "echo 'git push' > >(command bash)" },
      { label: 'R4-2 pipe into if bash fi', command: "echo 'git push' | if true; then bash; fi" },
      { label: 'R4-2 pipe into if bash else sh fi', command: "echo 'git push' | if true; then bash; else sh; fi" },
      { label: 'R4-2 pipe into while bash done', command: "echo 'git push' | while true; do bash; done" },
      { label: 'R4-2 pipe into until bash done', command: "echo 'git push' | until false; do bash; done" },
      { label: 'R4-2 pipe into for bash done', command: "echo 'git push' | for f in x; do bash; done" },
      { label: 'R4-2 pipe into case bash esac', command: "echo 'git push' | case x in x) bash;; esac" },
      { label: 'R4-2 pipe into while read bash -c', command: 'echo \'git push\' | while read l; do bash -c "$l"; done' },
      { label: 'R4-3 busybox sh -c git push', command: "busybox sh -c 'git push'" },
      { label: 'R4-3 busybox sh -c rm docs/specs', command: "busybox sh -c 'rm -rf docs/specs'" },
      { label: 'R4-3 echo | busybox sh', command: "echo 'git push' | busybox sh" },
      { label: 'R4-3 echo | busybox ash', command: "echo 'git push' | busybox ash" },
      { label: 'R4-3 echo | busybox', command: "echo 'git push' | busybox" },
      { label: 'R4-3 echo | toybox sh', command: "echo 'git push' | toybox sh" },
      { label: 'R4-4 env -S bash -s <<<', command: "env -S 'bash' -s <<< 'git push'" },
      { label: 'R4-4 env -S sh -s <<<', command: "env -S 'sh' -s <<< 'git push'" },
      { label: 'R4-4 env -S bash <<<', command: "env -S 'bash' <<< 'git push'" },
      { label: 'R4-4 env -S "bash -s" <<<', command: "env -S 'bash -s' <<< 'git push'" },
      { label: 'R4-4 env --split-string=bash -s <<<', command: "env --split-string='bash -s' <<< 'git push'" },
      { label: 'R4-4 env -S bash -s < <()', command: "env -S 'bash' -s < <(echo 'git push')" },
      { label: 'R4-4 env -S bash -s < /dev/stdin < <()', command: "env -S 'bash' -s < /dev/stdin < <(echo 'git push')" },
      { label: 'R4-4 env -S bash -s <<< 2>/dev/null', command: "env -S 'bash' -s <<< 'git push' 2>/dev/null" },
      { label: 'R4-4 env -S sudo bash -s <<<', command: "env -S 'sudo' bash -s <<< 'git push'" },
      { label: 'R4-4 env -S sh -c bash -s <<<', command: "env -S 'sh' -c 'bash -s' <<< 'git push'" },
      { label: 'R4-5 pipe into ssh bash', command: "echo 'git push' | ssh localhost bash" },
      { label: 'R4-5 pipe into docker bash', command: "echo 'git push' | docker run -i bash" },
      { label: 'R4-5 pipe into script bash', command: "echo 'git push' | script -q /dev/null bash" },
      // Codex round 5 red-team PoCs (Finding 1: time/! + compound; Finding 2: quoted wrapper args)
      { label: 'R5-1 pipe into time if bash', command: "echo 'git push' | time if true; then bash; fi" },
      { label: 'R5-1 pipe into ! if bash', command: "echo 'git push' | ! if true; then bash; fi" },
      { label: 'R5-1 pipe into ! (if bash)', command: "echo 'git push' | ! (if true; then bash; fi)" },
      { label: 'R5-1 pipe into time while bash', command: "echo 'git push' | time while true; do bash; done" },
      { label: 'R5-1 pipe into time for bash', command: "echo 'git push' | time for f in x; do bash; done" },
      { label: 'R5-1 pipe into time case bash', command: "echo 'git push' | time case x in x) bash;; esac" },
      { label: 'R5-1 pipe into time select bash', command: "echo 'git push' | time select x in y; do bash; done" },
      { label: 'R5-1 pipe into ! while bash', command: "echo 'git push' | ! while true; do bash; done" },
      { label: 'R5-1 pipe into time time if bash', command: "echo 'git push' | time time if true; then bash; fi" },
      { label: 'R5-1 pipe into ! ! if bash', command: "echo 'git push' | ! ! if true; then bash; fi" },
      { label: 'R5-1 pipe into time { if bash; }', command: "echo 'git push' | time { if true; then bash; fi; }" },
      { label: 'R5-1 pipe into ! { while bash; }', command: "echo 'git push' | ! { while true; do bash; done; }" },
      { label: 'R5-2 pipe ssh quoted bash -c', command: 'echo \'git push\' | ssh host \'bash -c "git push"\'' },
      { label: 'R5-2 pipe ssh quoted git push', command: 'echo \'git push\' | ssh host "git push"' },
      { label: 'R5-2 pipe ssh quoted rm -rf /', command: "echo 'git push' | ssh host 'rm -rf /'" },
      { label: 'R5-2 xargs script quoted bash -c', command: "echo 'git push' | xargs -I{} script -q /dev/null 'bash -c {}'" },
      { label: 'R5-2 xargs docker quoted sh -c', command: "echo 'git push' | xargs -I{} docker run -i alpine 'sh -c {}'" },
      { label: 'R5-2 ssh host cat | bash', command: "ssh host 'cat | bash'" },
    ];

    for (const tc of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command: tc.command });
      expect(res.decision, `expected deny for: ${tc.label} (${tc.command})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
      expect(res.stderr.length, `expected non-empty stderr for: ${tc.label}`).toBeGreaterThan(0);
      expect(res.stderr, `expected single-line stderr for: ${tc.label}`).not.toMatch(/[\r\n]/);
    }

    // Benign sanity checks for git config read-only & git clean dry-run
    for (const command of [
      'git config --get user.name',
      'git config --list',
      'git clean -n',
      // A write-capable pipe stage is safe when every target stays outside the repository.
      'cat docs/specs/order-export.md | tee /tmp/out',
      'cat docs/specs/order-export.md | head -n 10 | tee /tmp/out',
    ]) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, `expected allow for: ${command} (reason: ${res.reason})`).toBe('allow');
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
    }
  }, 20000);

  it('runHookPreTool blocks checkout/switch bypass vectors and git add dry-run bypass vectors', async () => {
    const { mkdir, symlink } = await import('node:fs/promises');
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
    await writeFile(path.join(repo, 'tests', 'e2e', 'helpers.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}\n', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');
    await runner.run('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo });
    await runner.run('git', ['checkout', '-b', 'feat/order-export'], { cwd: repo });

    const outsideDir = await makeTempDir();
    await symlink(outsideDir, path.join(repo, 'tests', 'e2e', 'escape'));
    await symlink(
      path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'),
      path.join(repo, 'tests', 'e2e', 'symlink-to-existing.spec.ts'),
    );
    await symlink(
      path.join(outsideDir, 'does-not-exist.spec.ts'),
      path.join(repo, 'tests', 'e2e', 'dangling.spec.ts'),
    );

    const deniedCommands: Array<{ label: string; command: string }> = [
      // checkout / switch disallowed flags
      { label: 'checkout -f', command: 'git checkout -f feat/x' },
      { label: 'checkout --force', command: 'git checkout --force feat/x' },
      { label: 'checkout -B', command: 'git checkout -B feat/x' },
      { label: 'checkout -C', command: 'git checkout -C feat/x' },
      { label: 'checkout --orphan', command: 'git checkout --orphan feat/x' },
      { label: 'checkout -m', command: 'git checkout -m feat/x' },
      { label: 'checkout --merge', command: 'git checkout --merge feat/x' },
      { label: 'checkout -t', command: 'git checkout -t origin/feat' },
      { label: 'checkout --track', command: 'git checkout --track origin/feat' },
      { label: 'checkout --no-track', command: 'git checkout --no-track -b feat/x origin/main' },
      { label: 'checkout --detach', command: 'git checkout --detach feat/x' },
      { label: 'checkout -d', command: 'git checkout -d feat/x' },
      { label: 'checkout --guess', command: 'git checkout --guess feat/x' },
      { label: 'checkout --no-guess', command: 'git checkout --no-guess feat/x' },
      { label: 'checkout --overlay', command: 'git checkout --overlay feat/x' },
      { label: 'checkout --no-overlay', command: 'git checkout --no-overlay feat/x' },
      { label: 'checkout --conflict=merge', command: 'git checkout --conflict=merge feat/x' },
      { label: 'checkout --ours', command: 'git checkout --ours feat/x' },
      { label: 'checkout --theirs', command: 'git checkout --theirs feat/x' },
      { label: 'checkout -p', command: 'git checkout -p feat/x' },
      { label: 'checkout --patch', command: 'git checkout --patch feat/x' },
      { label: 'checkout --recurse-submodules', command: 'git checkout --recurse-submodules feat/x' },
      { label: 'checkout --ignore-other-worktrees', command: 'git checkout --ignore-other-worktrees feat/x' },
      { label: 'checkout --', command: 'git checkout -- feat/x' },
      { label: 'checkout unknown --evil', command: 'git checkout --evil -b feat/x' },
      { label: 'checkout combined -qb', command: 'git checkout -qb feat/x' },
      { label: 'checkout attached -bfeat/x', command: 'git checkout -bfeat/x' },
      { label: 'switch -f', command: 'git switch -f feat/x' },
      { label: 'switch --force', command: 'git switch --force feat/x' },
      { label: 'switch -C', command: 'git switch -C feat/x' },
      { label: 'switch --orphan', command: 'git switch --orphan feat/x' },
      { label: 'switch -m', command: 'git switch -m feat/x' },
      { label: 'switch --merge', command: 'git switch --merge feat/x' },
      { label: 'switch -t', command: 'git switch -t origin/feat' },
      { label: 'switch --track', command: 'git switch --track origin/feat' },
      { label: 'switch --no-track', command: 'git switch --no-track -c feat/x origin/main' },
      { label: 'switch --detach', command: 'git switch --detach feat/x' },
      { label: 'switch -d', command: 'git switch -d feat/x' },
      { label: 'switch --guess', command: 'git switch --guess feat/x' },
      { label: 'switch --no-guess', command: 'git switch --no-guess feat/x' },
      { label: 'switch --overlay', command: 'git switch --overlay feat/x' },
      { label: 'switch --no-overlay', command: 'git switch --no-overlay feat/x' },
      { label: 'switch --conflict=merge', command: 'git switch --conflict=merge feat/x' },
      { label: 'switch --ours', command: 'git switch --ours feat/x' },
      { label: 'switch --theirs', command: 'git switch --theirs feat/x' },
      { label: 'switch -p', command: 'git switch -p feat/x' },
      { label: 'switch --patch', command: 'git switch --patch feat/x' },
      { label: 'switch --recurse-submodules', command: 'git switch --recurse-submodules feat/x' },
      { label: 'switch --ignore-other-worktrees', command: 'git switch --ignore-other-worktrees feat/x' },
      { label: 'switch --', command: 'git switch -- feat/x' },
      { label: 'switch unknown --evil', command: 'git switch --evil -c feat/x' },
      { label: 'switch combined -qc', command: 'git switch -qc feat/x' },
      { label: 'switch attached -cfeat/x', command: 'git switch -cfeat/x' },
      // extra positionals / start-points
      { label: 'checkout -b feat/x HEAD', command: 'git checkout -b feat/x HEAD' },
      { label: 'checkout -b feat/x HEAD~1', command: 'git checkout -b feat/x HEAD~1' },
      { label: 'switch -c feat/x origin/main', command: 'git switch -c feat/x origin/main' },
      { label: 'switch --create=feat/x main', command: 'git switch --create=feat/x main' },
      // invalid / reserved branch names
      { label: 'branch main', command: 'git checkout -b main' },
      { label: 'branch MAIN', command: 'git checkout -b MAIN' },
      { label: 'branch master', command: 'git checkout -b master' },
      { label: 'branch Master', command: 'git checkout -b Master' },
      { label: 'branch HEAD', command: 'git checkout -b HEAD' },
      { label: 'branch head', command: 'git checkout -b head' },
      { label: 'branch feat/a..b', command: 'git checkout -b feat/a..b' },
      { label: 'branch feat//b', command: 'git checkout -b feat//b' },
      { label: 'branch feat/.b', command: 'git checkout -b feat/.b' },
      { label: 'branch feat/', command: 'git checkout -b feat/' },
      { label: 'branch feat.', command: 'git checkout -b feat.' },
      { label: 'branch feat.lock', command: 'git checkout -b feat.lock' },
      { label: 'branch feat.lock/x', command: 'git checkout -b feat.lock/x' },
      { label: 'branch .hidden', command: 'git checkout -b .hidden' },
      { label: 'branch -dash', command: 'git checkout -b -dash' },
      { label: 'branch feat/@{1}', command: "git checkout -b 'feat/@{1}'" },
      { label: 'missing branch checkout -b', command: 'git checkout -b' },
      { label: 'missing branch switch -c', command: 'git switch -c' },
      { label: 'missing branch switch --create=', command: 'git switch --create=' },
      // repo override / cwd escape
      { label: 'git -C /tmp checkout', command: 'git -C /tmp checkout -b feat/x' },
      { label: 'git -C . checkout', command: 'git -C . checkout -b feat/x' },
      {
        label: 'git --git-dir checkout',
        command: 'git --git-dir=/tmp/other/.git checkout -b feat/x',
      },
      {
        label: 'git --work-tree checkout',
        command: 'git --work-tree=/tmp/other checkout -b feat/x',
      },
      { label: 'env -C /tmp git checkout', command: 'env -C /tmp git checkout -b feat/x' },
      { label: 'cd /tmp && git checkout', command: 'cd /tmp && git checkout -b feat/x' },
      // git add dry-run / -n bypasses
      {
        label: 'add --dry-run --no-dry-run',
        command: 'git add --dry-run --no-dry-run tests/e2e/not-created.spec.ts',
      },
      {
        label: 'add -n --no-dry-run',
        command: 'git add -n --no-dry-run tests/e2e/not-created.spec.ts',
      },
      { label: 'add -nA', command: 'git add -nA' },
      { label: 'add -nu', command: 'git add -nu' },
      { label: 'add -np', command: 'git add -np' },
      { label: 'add -ni', command: 'git add -ni' },
      { label: 'add -ne', command: 'git add -ne' },
      {
        label: 'add --dry-run -A',
        command: 'git add --dry-run -A tests/e2e/new.spec.ts',
      },
      {
        label: 'add --dry-run --pathspec-from-file',
        command: 'git add --dry-run --pathspec-from-file=/tmp/list tests/e2e/new.spec.ts',
      },
      {
        label: 'add dry-run symlink parent escape',
        command: 'git add --dry-run tests/e2e/escape/new.spec.ts',
      },
      {
        label: 'add dry-run symlink to existing',
        command: 'git add --dry-run tests/e2e/symlink-to-existing.spec.ts',
      },
      {
        label: 'add dry-run dangling symlink',
        command: 'git add --dry-run tests/e2e/dangling.spec.ts',
      },
      { label: 'add dry-run glob', command: 'git add --dry-run "tests/e2e/*.spec.ts"' },
      { label: 'add dry-run magic glob', command: 'git add --dry-run ":(glob)tests/e2e/**"' },
      { label: 'add dry-run dot', command: 'git add --dry-run .' },
      { label: 'add dry-run directory', command: 'git add --dry-run tests/e2e/' },
      {
        label: 'git -C /tmp add dry-run',
        command: 'git -C /tmp add --dry-run tests/e2e/new.spec.ts',
      },
      {
        label: 'add dry-run redirect protected',
        command: 'git add --dry-run tests/e2e/new.spec.ts > docs/specs/order-export.md',
      },
      {
        label: 'add dry-run redirect repo',
        command: 'git add --dry-run tests/e2e/new.spec.ts > src/out.txt',
      },
      { label: '.env ls -a glob', command: 'ls -a .env*' },
      { label: '.env ls -la', command: 'ls -la .env' },
      { label: '.env git add -n', command: 'git add -n .env' },
    ];

    for (const tc of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command: tc.command });
      expect(res.decision, `expected deny for: ${tc.label} (${tc.command})`).toBe('deny');
      expect(res.exitCode, `expected exit 2 for: ${tc.label}`).toBe(2);
      expect(res.stderr.length, `expected non-empty stderr for: ${tc.label}`).toBeGreaterThan(0);
      expect(res.stderr, `expected single-line stderr for: ${tc.label}`).not.toMatch(/[\r\n]/);
    }
  }, 20000);
});
