import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runHookPreTool } from '../../src/hooks/index.js';
import { analyzeReadOnlyNodeInvocation } from '../../src/hooks/pre-tool/node-readonly.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDirs, makeTempDir } from './hooks-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempDirs();
});

describe('hooks', () => {
  it('runHookPreTool allows exact VS Code Copilot Stage 0 screenshot commands with quoted semicolons and benign redirects', async () => {
    const { mkdir } = await import('node:fs/promises');
    const repo = await makeTempDir();
    await mkdir(path.join(repo, 'docs', 'specs'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');

    const screenshotCommands = [
      'copilot-deliver checkpoint --run feat-20261231 --stage 0 --status clear --summary "Spec clear: 4 ACs (summary bar aggregates, CSV export of visible rows, CSV escaping, disabled/unavailable export control), all UI states and both viewports defined. Reuses existing GET /api/orders and Order schema; no contract change. New lib module for CSV + new SummaryBar/ExportControl components." --spec docs/specs/order-export.md',
      'node_modules/.bin/copilot-deliver hook-pre-tool --tool bash --command "./node_modules/.bin/copilot-deliver checkpoint --run feat-20261231 --stage 0 --status clear --summary test --spec docs/specs/order-export.md" 2>&1',
      'node_modules/.bin/copilot-deliver hook-pre-tool --tool bash --command "copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary s --spec docs/specs/order-export.md" 2>&1; echo "exit=$?"',
      'node_modules/.bin/copilot-deliver hook-pre-tool --tool bash --command "./node_modules/.bin/copilot-deliver checkpoint --run r1 --stage 0 --status clear --summary s --spec docs/specs/order-export.md" 2>&1; echo "exit=$?"',
    ];

    for (const command of screenshotCommands) {
      const direct = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(direct.decision, `expected allow (direct) for: ${command}`).toBe('allow');
      expect(direct.exitCode, `expected exit 0 (direct) for: ${command}`).toBe(0);
      expect(direct.stderr, `expected empty stderr (direct) for: ${command}`).toBe('');

      for (const form of ['string', 'object'] as const) {
        const toolArgs = form === 'string' ? JSON.stringify({ command }) : { command };
        const res = await runHookPreTool({
          cwd: repo,
          stdinText: JSON.stringify({ toolName: 'bash', toolArgs }),
        });
        expect(res.decision, `expected allow (${form}) for: ${command}`).toBe('allow');
        expect(res.exitCode, `expected exit 0 (${form}) for: ${command}`).toBe(0);
        expect(res.stderr, `expected empty stderr (${form}) for: ${command}`).toBe('');
      }
    }
  });

  it('runHookPreTool allows pure read-only commands on protected paths and blocks every repo mutation', async () => {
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
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};', 'utf8');
    await writeFile(path.join(repo, '.github', 'hooks', 'hooks.json'), '{}', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const spec = 'tests/e2e/orders-console.spec.ts';
    const ref = 'feat/order-export-csv:' + spec;

    const allowedCommands = [
      // The two dogfood false denials
      "git show " + ref + " | sed -n '251,570p'",
      'git show ' + ref + ' > /tmp/export-e2e.txt && wc -l /tmp/export-e2e.txt',
      // read-only git reads on protected paths piped into read-only filters
      'git show ' + ref + ' | head -50',
      'git show ' + ref + ' | tail -20',
      'git show ' + ref + ' | grep -n export',
      'git show ' + ref + ' | wc -l',
      "git show " + ref + " | awk '{print $1}'",
      'git show ' + ref + ' | cut -d: -f1',
      'git show ' + ref + ' | less',
      'git show ' + ref + ' | cat',
      'git show ' + ref + ' | column -t',
      'git show ' + ref + ' | nl',
      'git show ' + ref + ' | od -c',
      'git show ' + ref + ' | xxd',
      'git show ' + ref + ' | tr a-z A-Z',
      'git show ' + ref + ' | sort',
      'git show ' + ref + ' | uniq',
      'git show ' + ref + ' | diff - /dev/null',
      'git show ' + ref + ' | comm - /dev/null',
      'git show ' + ref + ' | jq .',
      "git show " + ref + " | python -c 'print(1)'",
      // redirects outside the repo from a read command
      'git show ' + spec + ' > /tmp/x',
      'git show ' + ref + ' 2> /tmp/err.txt',
      'git cat-file -p HEAD:' + spec + ' | head -20',
      'git diff main...feat/order-export-csv -- ' + spec + ' | head -50',
      'git log -p -- ' + spec,
      'git blame ' + spec + ' | head -20',
      "sed -n '1,50p' " + spec,
      'cat ' + spec + ' | wc -l',
      'cat ' + spec + ' | head -n 10 > /tmp/out',
      'cat ' + spec + ' > /tmp/out.txt',
      'cat ' + spec + ' 2> /tmp/err.txt',
      // read-only forms of otherwise mutating git subcommands
      'git tag -l',
      'git worktree list',
      // read-only forms re-verified after the strict validators
      "awk -F: '{print $1}' " + spec,
      "sed -n '2{s/a/b/;p}' " + spec,
      "cat " + spec + " | python3 -c 'print(1 + 1)'",
      "sed -n '/export/{s/a/b/;p}' " + spec,
      'cat ' + spec + ' && cp /tmp/a /tmp/b',
      // read-only forms confirmed after round 4
      'git show ' + ref + ' | base64',
      'git tag -l v1',
      'git stash show -p',
      'git worktree list --porcelain',
      'cat ' + spec + ' && dd if=/tmp/a of=/tmp/b bs=1m',
      'cat ' + spec + ' > /tmp/a && sed -i s/x/y/ /tmp/a',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      "sed -i 's/a/b/' " + spec,
      "sed -i.bak 's/a/b/' " + spec,
      'echo x > ' + spec,
      'cat ' + spec + ' | tee ' + spec,
      'git show ' + ref + ' | tee ' + spec,
      'git show ' + ref + ' | tee src/csv.ts',
      'git show ' + ref + ' > .github/hooks/x',
      'cp /tmp/x ' + spec,
      'mv /tmp/x ' + spec,
      'git show ' + ref + ' && mv /tmp/x src/csv.ts',
      'rm ' + spec,
      'chmod +x scripts/verify.sh',
      'git checkout -- ' + spec,
      'git restore ' + spec,
      'git switch main',
      'git reset HEAD~1',
      'git clean -fd',
      'git apply /tmp/fix.patch',
      'patch ' + spec + ' /tmp/fix.patch',
      'git show $(echo ' + ref + ')',
      "git show `echo " + ref + "`",
      'sh -c "cat ' + spec + '"',
      'eval "cat ' + spec + '"',
      'cat ' + spec + ' | xargs sh',
      'cat ' + spec + ' | python',
      'git show ' + ref + ' && echo x > src/csv.ts',
      'git show ' + ref + '; rm -rf ' + spec,
      // Codex review round 1 regressions (must stay denied)
      'cd docs && cat specs/order-export.md > src/x.ts',
      "sed '1,5w src/x.ts' " + spec,
      "sed '1e cp /tmp/x src/y.ts' " + spec,
      "sed -e'/x/w src/x.ts' " + spec,
      "sed -f/tmp/evil.sed " + spec,
      "gawk -ii '{print}' " + spec,
      "gawk -iinplace '{print}' " + spec,
      'cat ' + spec + ' | python3 -c \'print(__builtins__.__dict__["op"+"en"]("src/x.ts","w").writelines(["pwn"]))\'',
      'git show HEAD:' + spec + ' > /tmp/a && patch -o src/y.ts /tmp/orig /tmp/fix.patch',
      'git show HEAD:' + spec + ' > /tmp/a && cp --target-directory=src /tmp/x',
      'cat ' + spec + ' | sort -osrc/x.ts',
      'cat ' + spec + ' | less -o /tmp/log',
      'git -C docs show HEAD:specs/order-export.md > src/x.ts',
      'git show HEAD:' + spec + ' > /tmp/a && timeout 5 tee src/x.ts',
      // Codex review round 2 + 3 regressions (must stay denied)
      'git show HEAD:' + spec + ' | xxd -p | xxd -r -p - src/csv.ts',
      'cat ' + spec + ' | base64 -d -o src/newfile.txt',
      "cat " + spec + " && bash -c 'echo x > src/csv.ts'",
      'git show HEAD:' + spec + ' && node -e \'require("fs").writeFileSync("src/csv.ts","x")\'',
      'git stash list drop',
      'git worktree list add /tmp/wt',
      'gawk \'@include "/tmp/e.awk"\' ' + spec,
      'git show ' + ref + ' | gawk \'@load "/tmp/evil.so"\'',
      "cat " + spec + " > /tmp/a && sh -c 'cp /tmp/a src/y.ts'",
      'cat ' + spec + ' > /tmp/a && find /tmp -name a -exec cp {} src/y.ts ;',
      "LESSOPEN='|/tmp/evil %s' less " + spec,
      'cat ' + spec + ' | sort --compress-program=/tmp/evil',
      // Codex review round 4 regressions (must stay denied)
      "cat " + spec + " | awk '{print $0 > (\"src/x.ts\")}'",
      "git show " + ref + " | awk '{print $0 | (\"cat > src/x.ts\")}'",
      "cat " + spec + " | awk '{print $0 |& \"sh\"}'",
      "awk 'NR>1' " + spec,
      "cat " + spec + " > /tmp/a && env -S 'cp /tmp/a src/y.ts'",
      'cat ' + spec + ' > /tmp/a && bash /tmp/evil.sh',
      'cat ' + spec + ' > /tmp/a && sh /tmp/evil.sh',
      'cat ' + spec + ' > /tmp/a && python3 /tmp/evil.py',
      'cat ' + spec + ' > /tmp/a && node /tmp/evil.js',
      'cat ' + spec + ' > /tmp/a && perl /tmp/evil.pl',
      // Codex review round 5 regressions (must stay denied)
      "cat " + spec + " && sudo env -S 'cp /tmp/a src/y.ts'",
      "cat " + spec + " > /tmp/a && FOO=1 env -S 'cp /tmp/a src/y.ts'",
      "cat " + spec + " > /tmp/a && timeout 5 env -S 'cp /tmp/a src/y.ts'",
      'cat ' + spec + ' > /tmp/a && cp /tmp/a 5',
      'cat ' + spec + ' > /tmp/a && tclsh /tmp/evil.tcl',
      'cat ' + spec + ' > /tmp/a && make -f /tmp/evil.mk',
      // Codex review round 6 regressions (must stay denied)
      'cat ' + spec + ' > /tmp/a && chmod -f src/x',
      'cat ' + spec + ' > /tmp/a && rm -f src/x',
      'cat ' + spec + ' > /tmp/a && mkdir -p src/x',
      'cat ' + spec + ' > /tmp/a && sed -i s/x/y/ src/x.ts',
      'cat ' + spec + ' > /tmp/a && cp -T src /tmp/a',
      'cat ' + spec + ' > /tmp/a && mv -T src /tmp/a',
      'cat ' + spec + ' > /tmp/a && cp -t src /tmp/a',
      'cat ' + spec + ' > /tmp/a && sort -o src/x /tmp/a',
      'cat ' + spec + ' > /tmp/a && less -o src/x /tmp/a',
      'cat ' + spec + ' > /tmp/a && awk -f /tmp/evil.awk',
      'cat ' + spec + ' > /tmp/a && sed -f /tmp/evil.sed /tmp/a',
      "cat " + spec + " > /tmp/a && sed 'w src/x' /tmp/a",
      'cat ' + spec + ' > /tmp/a && xxd -r /tmp/a src/x',
      'cat ' + spec + ' > /tmp/a && patch -r src/x -i /tmp/p',
      'cat ' + spec + ' && chmod -R 755 src/x',
      // Codex review round 7 regressions (must stay denied)
      'cat ' + spec + ' && mv src/x /tmp/b',
      'cat ' + spec + ' && rsync -a --backup --backup-dir=src /tmp/a/ /tmp/b/',
      "cat " + spec + " && rsync -a -e \"sh -c 'cp /tmp/a src/x'\" /tmp/a/ /tmp/b/",
      'cat ' + spec + ' && rmdir --ignore-fail-on-non-empty src',
      'cat ' + spec + ' && chown -R u src/x',
      // Codex review round 8 regressions (must stay denied)
      'cat ' + spec + ' && cp /tmp/a -- -victim',
      'cat ' + spec + ' && rsync --remove-source-files src/x /tmp/dest/',
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  }, 20000);

  it('runHookPreTool allows write-capable pipe stages only when every target stays outside the repository', async () => {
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
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const ref = 'feat/order-export-csv:tests/e2e/orders-console.spec.ts';

    const allowedCommands = [
      'git show ' + ref + ' | tee /tmp/x',
      'cat tests/e2e/orders-console.spec.ts | tee /tmp/a',
      'git show ' + ref + ' | tee /tmp/x /tmp/y',
      'cat docs/specs/order-export.md | tee /tmp/spec.txt',
      'cat tests/e2e/orders-console.spec.ts | tee',
      'cat tests/e2e/orders-console.spec.ts | cp /dev/stdin /tmp/x',
      'cat tests/e2e/orders-console.spec.ts | install /dev/stdin /tmp/x',
      'cat tests/e2e/orders-console.spec.ts | dd of=/tmp/x',
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      'git show ' + ref + ' | tee docs/specs/order-export.md',
      'git show ' + ref + ' | tee .github/hooks/hooks.json',
      'git show ' + ref + ' | tee src/csv.ts',
      'git show ' + ref + ' | tee tests/e2e/orders-console.spec.ts',
      'cat tests/e2e/orders-console.spec.ts | tee docs/specs/order-export.md',
      'git show ' + ref + ' | tee /tmp/x src/csv.ts',
      'git show ' + ref + ' | tee /tmp/x docs/specs/order-export.md',
      'cat tests/e2e/orders-console.spec.ts | cp /dev/stdin src/x',
      'cat tests/e2e/orders-console.spec.ts | install /dev/stdin src/x',
      'cat tests/e2e/orders-console.spec.ts | dd of=src/x',
      'cat tests/e2e/orders-console.spec.ts | install -d -m 000 src /tmp/y',
      'cat tests/e2e/orders-console.spec.ts | tee /tmp/$OUT',
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });

  it('runHookPreTool allows provably read-only inline node -e/-p/--print reading out-of-repo files and denies unsafe or protected reads', async () => {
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
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const outsideDir = await makeTempDir();
    const outsideTestsFile = path.join(outsideDir, 'tests', 'evidence-out.json');
    await mkdir(path.dirname(outsideTestsFile), { recursive: true });
    await writeFile(outsideTestsFile, '{"ok":true}\n', 'utf8');
    const symlinkToRepoTests = path.join(outsideDir, 'repo-tests-link');
    await symlink(path.join(repo, 'tests'), symlinkToRepoTests);

    const allowedCommands = [
      // Exact real-world evidence -> /tmp -> node -e JSON summary commands (sanitized)
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; echo "exit=$?"; node -e "const r=JSON.parse(require(\'fs\').readFileSync(\'/tmp/evidence-out.json\',\'utf8\')); console.log(JSON.stringify({ok:r.ok, summary:r.manifest.summary, commitSha:r.manifest.commitSha}))"',
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; echo "exit=$?"; node -e "const r=JSON.parse(require(\'fs\').readFileSync(\'/tmp/evidence-out.json\',\'utf8\')); console.log(JSON.stringify({ok:r.ok, summary:r.manifest.summary, commitSha:r.manifest.commitSha, tests:r.manifest.tests}))"',
      // Object keys & property chains matching protected ancestor names must not false-positive
      'node -e "const r=JSON.parse(require(\'fs\').readFileSync(\'/tmp/evidence-out.json\',\'utf8\')); console.log({tests: r.manifest.acs.map(a => a.evidence.tests), scripts: r.scripts, docs: r.docs})"',
      // Alternate read-only forms: node:fs, fs/promises, callback readFile, stdout.write, -p, --print, --eval=
      'node -e "const fs = require(\'node:fs\'); console.log(JSON.parse(fs.readFileSync(\'/tmp/evidence-out.json\', \'utf8\')).manifest.tests)"',
      'node -e "require(\'fs/promises\').readFile(\'/tmp/evidence-out.json\', \'utf8\').then(s => console.log(JSON.parse(s).ok))"',
      'node -e "require(\'node:fs/promises\').readFile(\'/tmp/evidence-out.json\', { encoding: \'utf8\' }).then(s => process.stdout.write(JSON.stringify({ ok: JSON.parse(s).ok })))"',
      'node -e "require(\'fs\').readFile(\'/tmp/evidence-out.json\', \'utf8\', (err, data) => console.log(err ? \'err\' : JSON.parse(data).ok))"',
      'node -p "JSON.parse(require(\'fs\').readFileSync(\'/tmp/evidence-out.json\',\'utf8\')).manifest.summary"',
      'node --print "JSON.parse(require(\'fs\').readFileSync(\'/tmp/evidence-out.json\',\'utf8\')).manifest.tests?.[0]?.name ?? \'none\'"',
      'node --eval="console.log(JSON.parse(require(\'fs\').readFileSync(\'/tmp/evidence-out.json\',\'utf8\')).ok)"',
      // Out-of-repo absolute path sharing a protected ancestor segment name ("tests")
      `node -e "console.log(JSON.parse(require('fs').readFileSync('${outsideTestsFile}','utf8')).ok)"`,
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      // Write / spawn / network inside evidence chain
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "require(\'fs\').writeFileSync(\'/tmp/evidence-out.json\',\'x\')"',
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "require(\'child_process\').execSync(\'echo hi\')"',
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "fetch(\'https://example.com\')"',
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "require(\'https\').get(\'https://example.com\')"',
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "require(\'http\').request(\'http://example.com\')"',
      // Write / spawn / network touching protected path or protected ancestor
      'node -e "require(\'fs\').writeFileSync(\'tests/e2e/orders-console.spec.ts\',\'x\')"',
      'node -e "require(\'fs\').rmSync(\'tests\')"',
      'node -e "require(\'child_process\').execSync(\'ls tests\')"',
      // Reading protected paths or protected ancestors directly
      'node -e "console.log(require(\'fs\').readFileSync(\'tests/e2e/orders-console.spec.ts\',\'utf8\'))"',
      'node -e "console.log(require(\'fs\').readFileSync(\'docs/specs/order-export.md\',\'utf8\'))"',
      'node -e "console.log(require(\'fs\').readFileSync(\'.copilot-deliver.json\',\'utf8\'))"',
      'node -e "console.log(require(\'fs\').readFileSync(\'scripts/verify.sh\',\'utf8\'))"',
      'node -e "console.log(require(\'fs\').readdirSync(\'tests\'))"',
      'node -e "console.log(require(\'fs\').existsSync(\'scripts\'))"',
      `node -e "console.log(require('fs').readdirSync('${symlinkToRepoTests}'))"`,
      // Secret .env* read
      'node -e "console.log(require(\'fs\').readFileSync(\'.env\',\'utf8\'))"',
      // Obfuscation / escape / flag injection attempts (must fail closed)
      'node -e "const fs=require(\'fs\'); fs[\'write\'+\'FileSync\'](\'tests/e2e/x.spec.ts\',\'y\')"',
      'node -e "const req=require; req(\'child_process\').execSync(\'ls tests\')"',
      'node -e "console.log(({}).constructor.constructor(\'return process\')().version, \'tests\')"',
      'node -e "console.log(process.env, \'tests\')"',
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "process.exit(1)"',
      'node -e "import(\'fs\').then(m => console.log(m.readdirSync(\'tests\')))"',
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "const p=\'te\'+\'sts\'; console.log(require(\'fs\').readdirSync(p))"',
      'node -e "console.log(require(\'fs\').readdirSync(`tests`))"',
      'node -e "JSON.parse(\'{}\', () => \'tests\')"',
      'node -e "JSON.stringify({}, () => \'tests\')"',
      'node -r /tmp/evil.js -e "console.log(\'tests\')"',
      'node -p "1" docs/specs/order-export.md',
      'node -e "/* tests */ console.log(1)"',
      // Piping protected path output into node -e remains tainted & denied
      'cat docs/specs/order-export.md | node -e "console.log(1)"',
      // Repo-write redirect on read-only node -e inside evidence chain remains denied
      './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "console.log(require(\'fs\').readFileSync(\'/tmp/evidence-out.json\',\'utf8\'))" > src/out.json',
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }

    // Deny reason for non-read-only node -e gives actionable guidance.
    const guidedDeny = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command:
        './node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "require(\'fs\').writeFileSync(\'/tmp/x\',\'y\')"',
    });
    expect(guidedDeny.decision).toBe('deny');
    expect(guidedDeny.reason).toContain('node -e');
    expect(guidedDeny.reason).toContain('copilot-deliver logs --json');

    const ancestorGuidedDeny = await runHookPreTool({
      cwd: repo,
      tool: 'bash',
      command: 'node -e "console.log(require(\'fs\').readdirSync(\'tests\'))"',
    });
    expect(ancestorGuidedDeny.decision).toBe('deny');
    expect(ancestorGuidedDeny.reason).toContain('node -e');
    expect(ancestorGuidedDeny.reason).toContain('copilot-deliver logs --json');
  });

  it('allows read-only inline node loop statements and keeps unsafe loop bodies fail-closed', async () => {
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
    await mkdir(path.join(repo, 'scripts'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'docs', 'specs', 'order-export.md'), '# Order Export\n', 'utf8');
    await writeFile(path.join(repo, 'tests', 'e2e', 'orders-console.spec.ts'), 'export {};\n', 'utf8');
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}\n', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh\n', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const manifestCode =
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) { console.log(e.id, e.status, 'axe:'+e.axeViolations, 'tests:'+e.tests.length, 'shots:'+e.screenshots.length); for (const t of e.tests) console.log('   -', t); }";

    const allowedCodes = [
      manifestCode,
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) { for (const t of e.tests) console.log(t); }",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); const arr=d.manifest.entries; for (let i = 0; i < arr.length; i++) console.log(arr[i].id);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const k in d) console.log(k);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); console.log({tests: d.tests, scripts: d.scripts});",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); d.manifest.entries.forEach(e => console.log(e.id, e.tests.length));",
    ];

    for (const code of allowedCodes) {
      const analysis = analyzeReadOnlyNodeInvocation(['node', '-e', code]);
      expect(analysis, 'expected analyzer allow for: ' + code).not.toBeNull();
      expect(analysis?.fsPaths).toEqual(['/tmp/order-sort-evidence.json']);
    }

    for (const code of allowedCodes) {
      const command = `node -e "${code}"`;
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCodes = [
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) { require('fs').writeFileSync('/tmp/evil.txt', e.id); }",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) console.log(e.constructor);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) { process.exit(1); }",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) eval(e.id);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const process of d.manifest.entries) console.log(process);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) { e = 1; }",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) unknownFn(e);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) console.log(require(e));",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) console.log(d[k]);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const a, b of d.manifest.entries) console.log(a);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (const e of d.manifest.entries) { console.log(e.id); e++; }",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (let i = 0; i < d.entries.length; j++) console.log(d);",
      "const d=JSON.parse(require('fs').readFileSync('/tmp/order-sort-evidence.json','utf8')); for (let i = 0; i < d.entries.length; i += 1) console.log(d);",
    ];

    for (const code of deniedCodes) {
      expect(analyzeReadOnlyNodeInvocation(['node', '-e', code]), 'expected analyzer deny for: ' + code).toBeNull();
    }

    for (const code of deniedCodes) {
      const command = `./node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json > /tmp/evidence-out.json; node -e "${code}"`;
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });

  it('runHookPreTool validates jq invocations fail-closed on protected paths and allows read-only jq queries', async () => {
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
    await writeFile(path.join(repo, '.copilot-deliver.json'), '{"version":1}', 'utf8');
    await writeFile(path.join(repo, 'scripts', 'verify.sh'), '#!/bin/sh', 'utf8');
    await git.addAllAndCommit(repo, 'base');

    const spec = 'docs/specs/order-export.md';
    const specAbs = path.join(repo, spec);
    const baselineTest = 'tests/e2e/orders-console.spec.ts';

    const allowedCommands = [
      // Sanitized evidence summary and read-only formatting flags.
      `./node_modules/.bin/copilot-deliver evidence --spec ${spec} --json > /tmp/evidence-out.json; jq '{ok, summary: .manifest.summary, commitSha: .manifest.commitSha}' /tmp/evidence-out.json`,
      "jq -r '.manifest.summary' /tmp/evidence-out.json",
      "jq -c '.acs[] | {id: .id, status: .status}' /tmp/evidence-out.json",
      "jq --tab '.a' /tmp/evidence-out.json",
      "jq --indent 2 '.a' /tmp/evidence-out.json",
      "jq -S '.a' /tmp/evidence-out.json",
      // Protected ancestor names and path-like strings inside the program are data, not file reads.
      "jq '{ok, tests: .manifest.tests, scripts: .scripts, docs: .docs}' /tmp/evidence-out.json",
      `jq '{spec: "${spec}", ok: .ok}' /tmp/evidence-out.json`,
      // Direct read-only queries of a protected spec file.
      `jq . ${spec}`,
      `jq -r '.title' ${spec}`,
      `jq -c '.acceptanceCriteria[] | {id: .id, title: .title}' ${spec}`,
      `cat ${spec} | jq -r '.name'`,
    ];

    for (const command of allowedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected allow for: ' + command + ' (reason: ' + res.reason + ')').toBe('allow');
      expect(res.exitCode, 'expected exit 0 for: ' + command).toBe(0);
      expect(res.stderr, 'expected empty stderr for: ' + command).toBe('');
    }

    const deniedCommands = [
      // File-based program, auxiliary input reads, library path, arg modes, output flags, unknown flags.
      `jq -f /tmp/evil.jq ${spec}`,
      `jq --from-file /tmp/evil.jq ${spec}`,
      `jq --from-file=/tmp/evil.jq ${spec}`,
      `jq -f/tmp/evil.jq ${spec}`,
      `jq -rf /tmp/evil.jq ${spec}`,
      `jq -L /tmp/modules '.a' ${spec}`,
      `jq --library-path=/tmp/modules '.a' ${spec}`,
      `jq --rawfile x /tmp/data.json '.x' ${spec}`,
      `jq --slurpfile x /tmp/data.json '.x' ${spec}`,
      `jq --argfile x /tmp/data.json '.x' ${spec}`,
      `jq --args . ${spec}`,
      `jq --jsonargs . ${spec}`,
      `jq --output /tmp/out.json . ${spec}`,
      `jq -o /tmp/out.json . ${spec}`,
      `jq --unknown-flag . ${spec}`,
      `jq . --args ${spec}`,
      // Stdin input operands and their normalized path/descriptor aliases are rejected in every position and form.
      'jq . -',
      'jq . /dev/stdin',
      'jq . //dev/stdin',
      'jq . /dev/./stdin',
      'jq . /dev//stdin',
      'jq . /dev/fd/00',
      'jq . /proc/self/fd/00',
      'jq . //proc//self/./fd//000',
      `jq . ${spec} -`,
      `jq . - ${spec}`,
      `jq -- . -`,
      `jq . - < ${spec}`,
      `cat ${spec} | jq . -`,
      `git show HEAD:${spec} | jq . -`,
      `cat ${spec} | jq . //dev/stdin`,
      `cat ${spec} | jq . /dev/./stdin`,
      `cat ${spec} | jq . /dev//stdin`,
      `cat ${spec} | jq . /dev/fd/00`,
      `cat ${spec} | jq . /proc/self/fd/00`,
      `cat ${spec} | jq . //proc//self/./fd//000`,
      // Cwd-relative stdin aliases are rejected regardless of cwd.
      'jq . dev/stdin',
      'jq . ./dev/stdin',
      'jq . dev//stdin',
      'jq . dev/./stdin',
      'jq . dev/fd/00',
      'jq . proc/self/fd/00',
      'jq . ./proc/./self//fd//00',
      'jq . proc/thread-self/fd/000',
      'jq . proc/123/fd/0',
      `cat ${spec} | jq . dev/stdin`,
      `cat ${spec} | jq . proc/self/fd/00`,
      'cd /; true | jq . dev/stdin',
      'cd /; true | jq . proc/self/fd/0',
      'cd /; cat /tmp/evidence-out.json | jq . proc/self/fd/0',
      `cd /; cat ${specAbs} | jq . proc/self/fd/0`,
      `cd /; cat ${specAbs} | jq . ./proc/./self//fd//000`,
      // Proc-root and other /proc operands fail closed.
      'jq . /proc/self/root/dev/stdin',
      'jq . proc/self/root/dev/stdin',
      'jq . /proc/123/root/dev/stdin',
      'jq . /proc/self/task/456/root/dev/stdin',
      'jq . /proc/123/task/456/root/dev/stdin',
      'jq . /proc/thread-self/root/dev/stdin',
      'jq . //proc//self/./root/dev//stdin',
      'jq . proc/self/root/dev/fd/0',
      'jq . /proc/self/root/dev/fd/00',
      'jq . /proc/self/cwd/dev/stdin',
      `cat ${spec} | jq . /proc/self/root/dev/stdin`,
      `cat ${spec} | jq . proc/self/root/dev/stdin`,
      `cd /; cat ${specAbs} | jq . proc/self/root/dev/stdin`,
      `cd /; cat ${specAbs} | jq . /proc/123/task/456/root/dev/stdin`,
      // External-input, environment, module, path/write/update, and ambiguous program constructs.
      `jq 'input' ${spec}`,
      `jq 'inputs' ${spec}`,
      `jq 'input_filename' ${spec}`,
      `jq 'input_line_number' ${spec}`,
      `jq 'env' ${spec}`,
      `jq '$ENV' ${spec}`,
      `jq '.a = 1' ${spec}`,
      `jq '.a |= . + 1' ${spec}`,
      `jq '.a += 1' ${spec}`,
      `jq '.a -= 1' ${spec}`,
      `jq '.a *= 2' ${spec}`,
      `jq '.a /= 2' ${spec}`,
      `jq '.a %= 2' ${spec}`,
      `jq '.a //= 1' ${spec}`,
      `jq 'getpath(["a"])' ${spec}`,
      `jq 'setpath(["a"]; 1)' ${spec}`,
      `jq 'delpaths([["a"]])' ${spec}`,
      `jq 'del(.a)' ${spec}`,
      `jq 'include "evil"; .' ${spec}`,
      `jq 'import "evil" as e; .' ${spec}`,
      `jq '"\\(input)"' ${spec}`,
      // Unsafe jq inside an evidence chain that reads a protected spec.
      `./node_modules/.bin/copilot-deliver evidence --spec ${spec} --json > /tmp/evidence-out.json; jq -f /tmp/evil.jq /tmp/evidence-out.json`,
      `./node_modules/.bin/copilot-deliver evidence --spec ${spec} --json > /tmp/evidence-out.json; jq 'env' /tmp/evidence-out.json`,
      // Secret environment file reads.
      'jq . .env',
      `jq . .env ${spec}`,
      // Redirects targeting protected paths remain denied.
      `jq . ${spec} > ${spec}`,
      `jq . ${spec} > .copilot-deliver.json`,
      `jq . /tmp/evidence-out.json > ${baselineTest}`,
      `jq . ${spec} > .github/hooks/hooks.json`,
      // Safe jq queries of baseline tests/e2e and governance files remain denied.
      `jq . ${baselineTest}`,
      `jq -r '.name' ${baselineTest}`,
      'jq . .copilot-deliver.json',
      'jq . .github/hooks/hooks.json',
      'jq . scripts/verify.sh',
      // Unsafe jq reads of baseline tests/e2e and governance files.
      `jq 'input' ${baselineTest}`,
      `jq '$ENV' .copilot-deliver.json`,
      `jq -f ${baselineTest} .`,
      `jq --rawfile x .github/hooks/hooks.json .`,
      `jq 'env' scripts/verify.sh`,
    ];

    for (const command of deniedCommands) {
      const res = await runHookPreTool({ cwd: repo, tool: 'bash', command });
      expect(res.decision, 'expected deny for: ' + command + ' (reason: ' + res.reason + ')').toBe('deny');
      expect(res.exitCode, 'expected deny exit 2 for: ' + command).toBe(2);
      expect(res.stderr.length, 'expected non-empty stderr for: ' + command).toBeGreaterThan(0);
    }
  });
});
