# Trust Boundaries

This page records the enforcement details behind the short design summary in the README.

## Base-ref governance and bootstrap

`audit` and `verify`, locally and in CI, load `.copilot-deliver.json` and time-bounded waivers from the trusted base ref (`origin/main` or the merge-base). In `enforce` mode, `audit` includes uncommitted working-tree changes by default and rejects working-tree-only self-waivers and `mode: observe` overrides. On the first delivery PR, before the config exists at the base ref, `audit --bootstrap` (alias `--allow-missing-base-config`) downgrades `config-not-at-base-ref` and newly added (`A`) governance files to warnings; anti-cheat findings remain fatal. Bootstrap is a no-op after the base ref contains the config. Reports expose `antiCheatOk`, `governanceOk`, and `findingsByClass` (`antiCheat` / `governance`); `evaluateAuditGate(report, { allowGovernanceOnly })` remains fail-closed on non-finding failures.

## New E2E test handling

New tests under `tests/e2e/**` are exempt from `protected-path-modified` in `audit` and `hook-pre-tool`. Tests new relative to the delivery base ref can be iteratively edited with `edit`, `edit_file`, `write_file`, or non-delete `apply_patch` updates. Base-ref tests, deletions, renames, moves, non-test files, and symlink targets or escapes remain blocked. AST checks still detect `.skip`, `.only`, `.todo`, and suppressions in new E2E tests; generated `**/mockServiceWorker.js` files are excluded from `suppression-comments-increased`. The exception applies only if every matching `protectedPaths` pattern is an E2E directory pattern (`tests/e2e` or `tests/e2e/**`); an additional broader pattern such as `tests/` keeps the new file protected.

## Heredocs and command substitutions

Heredoc bodies, including bodies nested in command substitutions, are opaque when protected-path candidates are extracted. Thus path-like text in a multiline commit message such as `git commit -m "$(cat <<'EOF' ... EOF)"` or `git commit -F - <<'EOF' ... EOF` is not treated as a path. Command substitutions embedded in an unquoted-delimiter heredoc are still evaluated. On a segment referencing a protected path, a substitution is ignored only if the outer command is audited-safe and every substitution fully parses as read-only, without interpreters or nested shells, dangerous environment variables, write redirects, process substitutions, protected-path references, or excessive nesting. Subshell grouping, `.env*` reads, `git push`, protected redirects, `git commit --no-verify` / `--all` / `--pathspec-from-file`, real protected pathspecs, and existing bypass defenses remain denied.

## E2E shell redirects

`>` and `>>`, including quoted-delimiter heredoc writes, may create or append only a test file absent from the delivery base ref. The rule uses the same fail-closed path and base-ref checks as `git add`. Existing base-ref tests and all other protected paths stay blocked; ambiguous targets involving substitutions, globbing, or quoting are denied.

## IDE `preToolUse` hook

`.github/hooks/hooks.json` invokes `copilot-deliver hook-pre-tool` using local-first resolution: `./node_modules/.bin/copilot-deliver`, `pnpm exec`, `npx --no-install`, then the global binary. Probes preserve stdin by redirecting `</dev/null >/dev/null 2>&1`. Denials return exit `2`; malformed input fails closed.

The hook enforces a strict read-only allow-list. It blocks non-read tools on protected paths (including `apply_patch`, `uri`, `..` traversal, and `file://` URIs), `.env*` reads/searches (except `.env.example`), dangerous Git commands (`push`, `reset --hard`, `branch -f/-D`, `apply`, `stash pop/drop/clear`), removal of protected ancestors, and shell/interpreter commands that touch protected paths.

Provably read-only inline `node -e`, `-p`, `--print`, or `--eval` is permitted only for whitelisted `fs` / `node:fs` / `fs/promises` reads using literal, non-protected, non-`.env*` paths; pure `JSON` / `Object` / `Array` / `Math` helpers; and `console.*` or `process.stdout` / `stderr.write`. Read-only `for-of`, `for-in`, and safe traditional `for (let i = ...; ...; i++)` loops with bound-value `arr[i]` indexing are supported. Writes, spawns, network, dynamic `require` / `import`, and unknown flags are not. Read-only inline Node may chain with audited read commands, such as parsing `copilot-deliver evidence --json` output redirected to `/tmp`, without object keys causing false ancestor matches. Loop scopes are isolated; unsupported statements or unsafe loop bodies fail closed and loop bindings never become path candidates. Out-of-repository absolute paths are excluded from protected-ancestor matching, but symlinks resolving into the repository remain blocked. Unverified inline Node denials use neutral wording and suggest a single read-only `node -e` or `copilot-deliver logs --json`.

Inline `jq` is checked by a fail-closed validator. It accepts only a direct program and read-only formatting flags: `-n`, `-R`, `-s`, `-c`, `-r`, `--raw-output0`, `-j`, `-a`, `-S`, `-C`, `-M`, `--tab`, `--indent`, `--unbuffered`, `--stream`, `--stream-errors`, `--seq`, `-e`, and long equivalents. It rejects `-f` / `--from-file` (including attached and `=` forms), `-L` / `--library-path`, `--rawfile`, `--slurpfile`, `--argfile`, `--args`, `--jsonargs`, `--output` / `-o`, unknown flags, stdin operands (`-`, `/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`, and normalized aliases), and all `/proc` operands. Programs using external input, environment/system access, module loading, path write/delete helpers, or assignment/update operators are rejected (`input`, `inputs`, `input_filename`, `input_line_number`, `env`, `$ENV`, `include`, `import`, `modulemeta`, `getpath`, `setpath`, `delpaths`, `del`, and assignment/update operators). Validated read-only `jq` can query protected specification files; direct operands on base-ref E2E tests or governance files remain denied. Path-like text inside a `jq` program does not trigger false path denials; `.env*`, test/governance, redirect, and non-`jq` checks remain in force.

Inside the repository, safe branch creation from `HEAD` is allowed with `git checkout -b <new-branch>` or `git switch -c <new-branch>` / `--create` / `--create=<new-branch>`, optionally with `-q` / `--quiet`. Switching to an existing branch, specifying a start point, force/orphan/restore flags, invalid or reserved names, and repository overrides (`-C`, `--git-dir`, `--work-tree`, etc.) remain blocked. `git add --dry-run` / `-n` can probe a new E2E test before it exists on disk and never propagates to `git commit`; denials distinguish `not-on-disk` from a protected test existing at the base ref.

## Sanitized hook audit and webhook

When `.copilot-deliver.json` or `.copilot-deliver/` exists, sanitized JSONL decisions are appended to `.copilot-deliver/hooks/pre-tool.jsonl`. `COPILOT_DELIVER_HOOK_LOG=1` forces logging; `=0` or `false` disables it. Each record includes timestamp, decision, exit code, tool, primary path/command, reason, cwd, and readable current branch. `.env*` paths and commands, inline secrets, bearer tokens, patch bodies, and raw tool arguments are redacted; commands are truncated to 300 characters. The optional `COPILOT_DELIVER_DENY_WEBHOOK` is off by default. When set to an `http://` or `https://` endpoint, each denial POSTs the same sanitized JSON with a 1.5-second timeout. Logging and network failures are isolated and cannot change the hook decision or exit code.

## Issue replies and deployment boundaries

`watch` auto-resumes clarified issue runs only for authors in `runner.allowedAnswerAuthors` (when configured) or the issue author; untrusted third-party comments are ignored. Local hooks prevent accidental mutations, but production enforcement requires GitHub Rulesets or `main` branch protection, `CODEOWNERS` review on governance paths, and CI-pinned checks.

## Model separation and Stage 3

No model ID is shipped. `runner.implementerModel` and `runner.verifierModel` start empty because catalogs vary by user, provider, and subscription. UI mode needs no config; headless `run` / `watch` requires two configured models that differ ignoring case and surrounding whitespace, otherwise it raises `TrustBoundaryError`.

The distinct verifier model is checked before Stage 0. In `vscode-agent`, the `.github/agents/deliver-verifier.agent.md` profile is checked against the base ref for `strict-tools-list: true`, read-only tools, and a distinct model. Its `model-policy: required` is retained without a `model:` field because a retired pinned ID can make the agent unselectable. Verification must not run through `runSubagent`, a background sub-agent, inline in the implementer session, or in Autopilot, since these can inherit the implementer model. Select a different available model for the interactive verifier; the headless runner uses `.copilot-deliver.json`'s `runner.verifierModel`.

Stage 3 opens a formal PR only for explicit `Verdict: APPROVE`. `CHANGES_REQUESTED` creates a blocked Draft PR; a missing verdict falls back to a Draft PR awaiting human sign-off. Clean-tree snapshots hash symlink targets with `readlink` and check non-IPC ignored files, ignoring only `.copilot-deliver/{stages,signals,state}/`. Any mutation raises `TrustBoundaryError`.
