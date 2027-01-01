# copilot-deliver

English | [简体中文](./README.zh-CN.md)

**GitHub Copilot-native, frontend-stack-agnostic automated delivery pipeline** built on one rule: **do not let the athlete grade their own exam**.

Turn a frozen Markdown spec or GitHub Issue into a verified, evidence-backed pull request across React, Vue, Svelte, Next.js, Nuxt, Vite, or monorepo apps (`pnpm`, `npm`, `yarn`, `bun`).

```text
spec / issue
  -> Stage 0: disambiguation (escalate only on blocker)
  -> Stage 1: contract check & failing AC-annotated tests
  -> Stage 2: guarded implementation & repair loop (3-round identical-error breaker -> BLOCKED.md, exit 3)
  -> Stage 3: deterministic evidence manifest + single fresh cross-model read-only Verifier
  -> PR traceability table (AC <-> Test <-> Screenshot sha256 <-> Status)
```

## Two First-Class Modes

| | Mode 1: VS Code Agent UI Only (`vscode-ui`) | Mode 2: Local Auto-Runner (`vscode-agent` / `copilot-cli`) |
| --- | --- | --- |
| **Entry point** | Select the **`deliver` custom agent** in normal interactive mode (**do not use `Autopilot`**), then run `/deliver <spec>`. **VS Code 1.151+** loads `.github/skills/deliver/SKILL.md`; **older VS Code** loads `.github/prompts/deliver.prompt.md` -> `deliver.agent.md`. Both entry points are scaffolded by `init`. | `copilot-deliver run <spec-or-issue>` or `copilot-deliver watch` |
| **Prerequisites** | Node `>= 22`, `git`, `.github/` assets (**works even if both `code` and `copilot` are absent from `PATH`**), normal interactive mode with the `deliver` custom agent (not `Autopilot`), VS Code setting `chat.agentHost.handoffs.enabled` enabled (fresh chat session after toggling), and no model configuration | Node `>= 22`, `git`, `gh`, `.github/hooks/hooks.json`, plus `code` (`vscode-agent`) or optional `copilot` (`copilot-cli`), plus two distinct models in `runner.implementerModel` / `runner.verifierModel` |
| **Workspace** | Current checkout/branch | Isolated git worktree under `.copilot-deliver/worktrees/` |
| **Gates & breaker** | Standalone `audit`, `verify`, `checkpoint` (exit `3` + `BLOCKED.md`), `evidence` in integrated terminal | Automated Stage 0–3 loop with same gates, dual-channel `checkpoint` + `stop` handshake, and `BLOCKED.md` draft PR |
| **Independent Verifier** | Stage 3 stops at `Pending read-only verifier` (never via `runSubagent`/subagent or inline self-verification) and hands off via `request_agent_handoff` (VS Code 1.151+), the native **Hand off to read-only deliver-verifier** button, or a fresh interactive `deliver-verifier` session on a distinct model | Fresh `code chat -m deliver-verifier` (no session resume) + hash/status clean-tree check |
| **Honest UX boundary** | **Requires manually typing `/deliver` once and clicking the Handoff button.** | **Zero-click stage dispatch via `code chat`** (or optional `copilot` CLI). |

> Pure UI mode avoids external CLI runners completely; zero-click auto-ignition requires the `code chat` Local Auto-Runner (or a future optional lightweight VS Code companion extension).

## Driver Table

| Driver | Default? | How it runs | Requirements |
| --- | --- | --- | --- |
| `vscode-agent` | **Yes** (`runner.driver`) | Opens worktree via `code -r/-n`, sends prompt via `code chat -m <mode> -a <file> -` stdin, awaits `.copilot-deliver/stages/` checkpoint or `.copilot-deliver/signals/` stop hook | VS Code CLI (`code chat --mode`) + `.github/hooks/hooks.json` |
| `copilot-cli` | Optional (`--driver copilot-cli`, alias `cli`) | Headless `copilot -p <prompt> -s --agent --model --allow-tool --deny-tool --resume=<id>` | Optional `copilot` binary (`doctor` reports `skip` if absent, never fails) |
| `mock` | Offline tests (`--driver mock`) | Built-in Stage 0–3 responses in `MockCopilotDriver` / `MockAgentDriver`, simulated verify/evidence, real `audit`, no GitHub/push calls | None |

> Offline simulation (`MockGitHubClient`, simulated `verify`/`evidence`) activates only for the CLI-equivalent path where no programmatic `copilotDriver` is supplied. Programmatic callers that pass their own `copilotDriver` together with `driver: 'mock'` still run the real `verify`, `evidence`, and `GhCliGitHubClient` unless they also inject `runVerifyFn` / `runEvidenceFn` / `github`.

## Trust Boundaries

- **Base-ref governance & bootstrap**: `audit` and `verify` (both locally and in CI) load `.copilot-deliver.json` and time-bounded `waivers` from the trusted base ref (`origin/main` or merge-base). Under `enforce`, `audit` audits uncommitted working-tree edits by default and refuses working-tree-only self-waivers or `mode: observe` overrides. For a repository's first delivery PR before `.copilot-deliver.json` exists on the base ref, pass `audit --bootstrap` (alias `--allow-missing-base-config`) to downgrade `config-not-at-base-ref` and newly added (`A`) governance files to warnings while keeping every anti-cheat rule fatal; once `.copilot-deliver.json` exists at the base ref, `--bootstrap` is a no-op. Consumers can inspect `antiCheatOk`, `governanceOk`, `findingsByClass` (`antiCheat` / `governance`), or call `evaluateAuditGate(report, { allowGovernanceOnly })` (fail-closed on non-finding failures).
- **New `tests/e2e/**` test exemption, iterative editing & MSW ignore**: Newly added test files under `tests/e2e/**` are exempt from `protected-path-modified` in `audit` and `hook-pre-tool`, and test files under `tests/e2e/**` that are new relative to the delivery base ref can be iteratively edited (`edit`, `edit_file`, `write_file`, and non-delete `apply_patch` updates) during implementation (while tests already existing on the base ref and all deletions, renames, moves, non-test files, and symlink targets/escapes remain strictly blocked, and AST 5-metric checks still catch `.skip`, `.only`, `.todo`, and suppressions inside new E2E tests). Generated `**/mockServiceWorker.js` files are excluded from `suppression-comments-increased`. The exemption is deliberately fail-closed: it only applies when **every** configured `protectedPaths` pattern matching the new file is an e2e directory pattern (`tests/e2e` / `tests/e2e/**`); if you additionally protect a broader directory such as `tests/`, newly added e2e test files remain blocked by design.
- **Heredoc commit messages and read-only command substitutions**: heredoc bodies are treated as opaque data when extracting protected-path candidates, including heredocs nested inside command substitutions, so a standard multiline commit message such as `git commit -m "$(cat <<'EOF' ... docs/specs/... EOF)"` or `git commit -F - <<'EOF' ... EOF` no longer matches protected paths from message text. Unquoted-delimiter heredoc bodies still have embedded command substitutions evaluated. On a segment that references a protected path, a command substitution is ignored only when the outer command is on the audited-safe allowlist and every substitution parses completely into read-only commands without interpreters/nested shells, dangerous environment variables, write redirects, process substitutions, protected-path references, or over-depth nesting; subshell grouping, dangerous environment variables, `.env*` reads, `git push`, protected redirects, `git commit --no-verify`/`--all`/`--pathspec-from-file`, real protected pathspecs, and every existing bypass defense remain denied.
- **Shell redirects for new `tests/e2e/` tests**: `>` and `>>` (including heredoc writes with a quoted delimiter) may create or append a test file only when it is absent from the delivery base ref. This uses the same fail-closed path and base-ref checks as `git add`; base-ref tests and all other protected paths remain blocked, and ambiguous targets with shell substitutions, globbing, or quoting are denied. For denied writes, use a create/edit tool or confirm the test is new to this delivery.
- **IDE `preToolUse` hook**: `.github/hooks/hooks.json` runs `copilot-deliver hook-pre-tool` via local-first binary resolution (`./node_modules/.bin/copilot-deliver`, `pnpm exec`, `npx --no-install`, then global `copilot-deliver`; stdin-safe probes redirect `</dev/null >/dev/null 2>&1`) returning exit `2` on deny and failing closed on malformed stdin. It enforces a strict read-only allow-list: non-read tools touching protected paths (including `apply_patch`, `uri`, `..` traversals, and `file://` URIs), `.env*` reads/searches (allowing `.env.example`), dangerous `git` commands (`push`, `reset --hard`, `branch -f/-D`, `apply`, `stash pop/drop/clear`), protected ancestor `rm`, and shell commands/interpreters touching protected paths are blocked. Provably read-only inline `node -e` / `-p` / `--print` / `--eval` commands (whitelisted `fs`/`node:fs`/`fs/promises` read calls with literal non-protected paths outside `.env*`, pure `JSON`/`Object`/`Array`/`Math` helpers, `console.*` or `process.stdout`/`stderr.write`, read-only `for-of` / `for-in` loops and traditional `for (let i = <safe value>; <value condition>; i++)` counters with `arr[i]` indexing of bound value identifiers, and no writes, spawns, network, dynamic `require`/`import`, or unknown flags) are allowed when chained with audited read commands (for example parsing `/tmp` JSON output from `copilot-deliver evidence --json`) without false ancestor hits on JS object keys; loop bindings are scope-isolated, fail closed on any unsupported statement or unsafe loop body, and can never become path candidates; out-of-repo absolute paths are excluded from protected-ancestor matching (while symlinks resolving into the repository remain blocked), and unverified inline `node` denials use neutral wording and guide callers to use a single read-only `node -e` or `copilot-deliver logs --json`. Read-only inline `jq` queries pass a fail-closed validator that allows only a direct inline program with a bounded set of read-only formatting flags (`-n`, `-R`, `-s`, `-c`, `-r`, `--raw-output0`, `-j`, `-a`, `-S`, `-C`, `-M`, `--tab`, `--indent`, `--unbuffered`, `--stream`, `--stream-errors`, `--seq`, `-e`, and their long equivalents), while rejecting `-f`/`--from-file` (including attached and `=` forms), `-L`/`--library-path`, `--rawfile`/`--slurpfile`/`--argfile`, `--args`/`--jsonargs`, `--output`/`-o`, unknown flags, positional `-` or normalized stdin/descriptor-zero aliases (`/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`, including repeated-slash, dot-segment, leading-zero, and cwd-relative forms; all `/proc` operands, including proc-root aliases such as `/proc/self/root/dev/stdin`, are rejected fail-closed), and programs that use external input or environment/system access (`input`, `inputs`, `input_filename`, `input_line_number`, `env`, `$ENV`, `include`/`import`/`modulemeta`, `getpath`/`setpath`/`delpaths`/`del`, or assignment/update operators), so read-only `jq` queries of protected specification files work (direct `jq` file operands on baseline `tests/e2e/` or governance paths remain denied) and path-like text inside a `jq` program does not trigger false protected-path denials without weakening `.env*`, protected test/governance, redirect, or non-`jq` checks. Safe `HEAD`-based new-branch creation is allowed inside the repository via `git checkout -b <new-branch>` or `git switch -c <new-branch>` / `--create` / `--create=<new-branch>` (with optional `-q`/`--quiet`), while switching to existing branches, passing a start-point, force/orphan/restore flags, invalid or reserved branch names, and repo overrides (`-C`, `--git-dir`, `--work-tree`, etc.) stay blocked. `git add --dry-run` / `-n` may probe a brand-new `tests/e2e/` test file before it exists on disk (never leaking to `git commit`), with differentiated deny messages for `not-on-disk` versus base-ref existing protected tests.
- **Local sanitized `preToolUse` audit log & optional deny webhook**: sanitized JSONL records are appended to `.copilot-deliver/hooks/pre-tool.jsonl` when `.copilot-deliver.json` or a `.copilot-deliver/` directory exists (force on with `COPILOT_DELIVER_HOOK_LOG=1`, disable with `COPILOT_DELIVER_HOOK_LOG=0`/`false`); each entry records timestamp, decision, exit code, tool, primary path/command, reason, cwd, and current branch when readable, with `.env*` paths/commands, inline secrets, bearer tokens, patch bodies, and raw tool arguments redacted and commands truncated to 300 characters. The optional `COPILOT_DELIVER_DENY_WEBHOOK` is off by default; when set to an `http://` or `https://` endpoint, each deny POSTs the same sanitized JSON with a 1.5s timeout, and logging or network failures are silently isolated with no effect on the hook decision or exit code.
- **Authorized issue replies**: `watch` auto-resumes clarified issue runs only from `runner.allowedAnswerAuthors` (when configured) or the issue author, ignoring untrusted third-party comments.
- **Single-repo limits vs GitHub Rulesets**: Local hooks catch accidental agent mutations; production enforcement requires GitHub Rulesets / branch protection on `main`, `CODEOWNERS` reviews on governance paths, and CI-pinned checks.
- **No shipped model id**: copilot-deliver never hard-codes a model name. `runner.implementerModel` and `runner.verifierModel` start empty, because the available model catalog differs per user, provider and subscription. **Mode 1** (VS Code Agent UI) needs no model configuration at all — you pick the models in the UI. A **headless run** (`copilot-deliver run` / `watch`, any driver) refuses to start until both models are configured in `.copilot-deliver.json` and differ from each other (comparison ignores case and padding); the identical-model case raises a `TrustBoundaryError`.
- **Pre-flight Verifier profile, explicit verdict & clean-tree check**: `verifierModel !== implementerModel` is checked before Stage 0. Under `vscode-agent`, `.github/agents/deliver-verifier.agent.md` is verified against the base ref for `strict-tools-list: true`, read-only `tools`, and a distinct model. The agent file deliberately keeps `model-policy: required` with **no** `model:` field: a retired model id makes the agent unselectable in newer VS Code agent runtimes. Because no model is pinned, `deliver` explicitly forbids invoking `deliver-verifier` via `runSubagent` / background sub-agent or running verification inline inside the implementer's session or an `Autopilot` run — doing so inherits the implementer's model and silently defeats distinct-model verification. Pick a different available model in the agent picker for the verification run; the headless runner uses `runner.verifierModel` from `.copilot-deliver.json`. Stage 3 opens a formal PR only on explicit `Verdict: APPROVE` (`CHANGES_REQUESTED` opens a blocked Draft PR; missing verdict falls back to a Draft PR awaiting human sign-off). Clean-tree snapshots hash symlink targets via `readlink` and check non-IPC ignored files (ignoring only `.copilot-deliver/{stages,signals,state}/`). Any mutation throws `TrustBoundaryError`.

## Logic Acceptance Criteria (Unit Test + Coverage Evidence)

Since v0.1.2 every acceptance criterion (AC) carries an **evidence mode**. The mode is a property of the *spec*, never of the implementation: an AC that is `ui` in the base ref cannot be silently downgraded to `logic` to escape screenshots and axe checks.

| Mode | Meaning | Required evidence |
| --- | --- | --- |
| `ui` (default) | User-visible behavior | Playwright test passed + screenshot (SHA-256) + axe 0 violations |
| `logic` | Non-visual behavior (parsing, calculation, validation, permission rules) | Unit/component test passed + coverage thresholds met |

### Spec syntax

Inline tags on the AC line:

```markdown
- **AC-1**: The dashboard renders the summary table.
- **AC-2** [logic]: Currency amounts are rounded half-up.
- **AC-3** [evidence: logic] [sources: src/money.ts, src/ledger.ts]: Ledger entries reject negative amounts.
```

Table with an `Evidence` column:

```markdown
| AC | Requirement | Evidence | Source Files |
| --- | --- | --- | --- |
| AC-1 | The dashboard renders the summary table. | ui | |
| AC-2 | Currency amounts are rounded half-up. | logic | src/money.ts |
```

- The `Evidence` column is detected by its header cell (`Evidence`, `Evidence Mode`, `证据`, `证据模式`); the source column by `Source Files`, `Sources`, `Source`, `源文件`, `覆盖范围`, `覆盖文件`.
- An AC without a mode annotation is `ui`. An unrecognized mode value normalizes to `ui`, never to `logic`.
- There is no "both" mode: split the requirement into one `ui` AC and one `logic` AC so each has exactly one evidence contract.

### The `evidence.unit` configuration block

`copilot-deliver init` detects the unit-test runner of the project and writes it into `.copilot-deliver.json`. The unit-test framework is **never hard-coded**: `evidence` reads reports through a format adapter layer (Jest/Vitest JSON, JUnit XML, TAP), so any runner that can emit a supported report format works — including a custom runner with `reportFormat: "junit"`.

A Vitest project:

```json
{
  "evidence": {
    "outputDir": ".copilot-deliver/evidence",
    "viewports": ["1440x900", "390x844"],
    "requireAxe": true,
    "unit": {
      "runner": "vitest",
      "reportFormat": "jest-json",
      "reportCommand": "vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=.copilot-deliver/coverage",
      "reportPath": ".copilot-deliver/unit-results.json",
      "coverageFormat": "istanbul-json-summary",
      "coverageReportPath": ".copilot-deliver/coverage/coverage-summary.json",
      "coverageThresholds": { "lines": 80, "branches": 75 }
    }
  }
}
```

A Jest project that emits JUnit XML (the same shape works for any custom runner with `reportFormat: "junit"`):

```json
{
  "evidence": {
    "unit": {
      "runner": "jest",
      "reportFormat": "junit",
      "reportCommand": "jest --ci --reporters=jest-junit --coverage",
      "reportPath": "junit.xml",
      "coverageFormat": "istanbul-json-summary",
      "coverageReportPath": "coverage/coverage-summary.json",
      "coverageThresholds": { "lines": 80, "branches": 75 }
    }
  }
}
```

A `logic` AC is bound to a unit/component test whose **full test title contains the token `AC-n`**, and the coverage scope is the declared `[sources: ...]` list. Reports are produced with the configured `evidence.unit.reportCommand`.

### Generating the evidence

```sh
copilot-deliver evidence --spec docs/specs/my-feature.md \
  --test-report .copilot-deliver/unit-results.json \
  --coverage-report .copilot-deliver/coverage/coverage-summary.json
```

Precedence: **CLI flag > config > auto-discovered default paths** (`.copilot-deliver/unit-results.json`, `.copilot-deliver/coverage/coverage-summary.json`).

### `evidence --check`

```sh
copilot-deliver evidence --check [--manifest <path>] [--cwd <dir>] [--json]
```

`--check` re-verifies an existing manifest instead of generating one. It verifies that every referenced artifact exists, that its SHA-256 matches the hash recorded in the manifest, and that the recorded `commitSha` matches the current HEAD. For unit evidence it re-parses the archived test report and coverage report, recomputes the per-AC test counts, bound test names and coverage percentages, and re-derives every logic AC status. The inputs that decide whether an AC may be verified — its evidence mode, its coverage scope and the coverage thresholds — are re-read from the **specification** and from `.copilot-deliver.json`, never from the manifest, and the manifest must contain exactly the acceptance criteria declared in the spec. A hand-written or tampered `evidence.json` (flipped mode, lowered threshold, edited status or count, dropped AC, stripped unit evidence) therefore fails the check.

Pass `--spec <path>` to pin the specification the check runs against. Unit evidence is **only** verified against a pinned specification: the path recorded in the manifest is under the manifest's own control, so `--check` without `--spec` refuses to verify unit evidence, and a pinned specification that cannot be read fails instead of falling back. The manifest also records the SHA-256 of the specification it was generated from, and a mismatch fails the check.

### Anti-cheat rules for logic evidence

- `ac-evidence-mode-downgraded` (error): an AC that exists as `ui` in the base-ref spec is changed to `logic` at head. Adding a **new** logic AC is allowed.
- `evidence-coverage-threshold-lowered` (error): `.copilot-deliver.json` lowers or removes `evidence.unit.coverageThresholds`, sets `coverageFormat` to `none`, or drops `evidence.unit`.
- `coverage-disabled` (error): a test-runner config sets `coverage.enabled = false`.

`doctor` additionally reports a `unit-evidence` check (`pass` / `warn` / `skip`, never `fail` for a non-Vitest project).

## Explicit Non-Goals (v0.1)

- Live IdP / SSO / MFA E2E tests (mocked auth boundaries only).
- Cross-machine pixel-diff visual gates (screenshots are `sha256`-stamped evidence, not brittle pixel diffs).
- Unfrozen backend contracts or invented API fields.
- Auto-merging or direct pushes to `main`.
- Vendoring third-party skill packs.
- Remote GitHub Actions runner execution (`GitHubActionsRuntimeAdapter` is reserved as a v0.2 seam) or multi-agent parallel worktrees.

## Zero Conflict with Matt Pocock Skills / `pstack`

All bundled instructions, agents, prompts, hooks, and skills (`deliver-spec-seams`, `deliver-implement-guard`, `deliver-pr-verifier`) are **100% original MIT-licensed assets** authored for `copilot-deliver`. Zero third-party Pocock or `pstack` source files are vendored. You can use them side by side: personal planning/coding skills shape how you think and author changes, while `copilot-deliver` enforces the mechanical delivery contract, anti-cheat diff audit, circuit breaker, and independent read-only PR evidence.

---

## Quickstart

### Install & Build

`copilot-deliver` defines a package-manager-neutral `prepare` script (`tsc -p tsconfig.build.json`) and conditional exports (including `copilot-deliver/playwright-reporter` with named and default exports for Playwright tuple configs like `['copilot-deliver/playwright-reporter', { outputFile: '.copilot-deliver/evidence/playwright-raw.json' }]`), so it can be installed directly as a `devDependency` from GitHub or npm:

```sh
pnpm add -D github:Torres7707/copilot-deliver
# or build from source:
pnpm install --frozen-lockfile
pnpm build
node dist/bin/copilot-deliver.js doctor
```

`doctor` reports tiered readiness for all three modes: `vscode-ui`, `vscode-agent`, and `copilot-cli`. Missing `code` emits a warning (keeping `vscode-ui` ready and `ok: true`); missing `copilot` is reported as `skip` and never fails `doctor`. `doctor` also warns when `.github/CODEOWNERS` still contains placeholder owners such as `@your-org/maintainers`.

### Initialize a Target Repository

```sh
copilot-deliver init --cwd /path/to/your-app --dry-run
copilot-deliver init --cwd /path/to/your-app --yes
```

`init` refuses to mutate empty directories without `package.json` and never installs dependencies or overwrites an existing custom `.vscode/settings.json` (instead it writes `.vscode/settings.copilot-deliver.recommended.json` and prints a merge warning).

### Run Mode 1: VS Code Agent UI Only (`/deliver`)

#### Prerequisites for native VS Code handoff buttons

1. **Select the `deliver` custom agent in normal interactive mode (do NOT use `Autopilot`)**: `Autopilot` suppresses interactive handoff buttons and `request_agent_handoff`, and typing `/deliver` inside generic `Autopilot` loads only a Skill rather than switching to the `deliver` custom agent.
2. **Enable VS Code setting `chat.agentHost.handoffs.enabled`**: Toggle it on and start a fresh chat session after toggling if handoff buttons or `request_agent_handoff` do not appear.
3. **Keep the no-hardcoded-model principle intact**: `.github/agents/deliver-verifier.agent.md` keeps `model-policy: required` with no `model:` field (never pinning or naming a specific vendor model ID). Because no model is pinned, Stage 3 forbids invoking `deliver-verifier` via `runSubagent` / background sub-agent or running verification inline inside the implementer's session/model — the implementer stops at `Pending read-only verifier` without self-reporting `APPROVE`, and hands off via `request_agent_handoff` (or instructs you to click the handoff button or open a fresh interactive `deliver-verifier` session on a distinct model from your own catalog).

#### Workflow steps

1. Open the initialized repository in VS Code.
2. Open Copilot Chat in normal interactive mode, select the **`deliver` custom agent** (do **not** use `Autopilot`), and run `/deliver docs/specs/my-feature.md` (VS Code 1.151+ loads `.github/skills/deliver/SKILL.md`; older VS Code loads `.github/prompts/deliver.prompt.md`).
3. `deliver` runs Stage 0 -> Stage 1 -> Stage 2 using `copilot-deliver verify`, `copilot-deliver audit`, `checkpoint` (hard 3-round breaker exiting `3` with `BLOCKED.md`), and `evidence`. The audit command has exactly one source: `copilot-deliver audit`.
4. Commit the work locally (when allowed) and re-run `copilot-deliver evidence` so the manifest binds to the delivered commit; evidence generated from an uncommitted tree must be regenerated after the commit.
5. When deterministic checks pass, Stage 3 stops and reports **`Pending read-only verifier`** (never self-reporting `APPROVE` and never invoking `deliver-verifier` via `runSubagent`/subagent or inline self-verification): the agent prefers `request_agent_handoff` (VS Code 1.151+); if unavailable/suppressed or on older VS Code, click **Hand off to read-only deliver-verifier** or open a fresh interactive `deliver-verifier` session on a distinct model from your own catalog.

### Run Mode 2: Local Auto-Runner (`vscode-agent` / `copilot-cli` / `mock`)

```sh
# Default primary driver: VS Code Agent via `code chat`
copilot-deliver run docs/specs/my-feature.md

# Resume after Stage 0 clarification
copilot-deliver run docs/specs/my-feature.md --resume <run-id> --answer "Use inline banner"

# Optional secondary CLI driver
copilot-deliver run #42 --driver copilot-cli

# Watch labeled GitHub Issues or local docs/specs/
copilot-deliver watch --once --label ready-for-ai
```

## CLI Command Reference (11 Commands)

| Command | Description | Key Options / Exit Codes |
| --- | --- | --- |
| `doctor` | Tiered readiness report for `vscode-ui`, `vscode-agent`, and `copilot-cli` | `--cwd`, `--json` (`0` ok / `1` required check failed) |
| `init` | Plan and scaffold config, `.github/` assets, hooks, and safe `.vscode/settings*.json` | `--cwd`, `--yes`, `--dry-run`, `--force`, `--contract`, `--json` |
| `audit` | Zero-config L0 anti-cheat diff audit against base ref | `--cwd`, `--base`, `--head`, `--mode`, `--bootstrap`, `--allow-missing-base-config`, `--config`, `--json` |
| `verify` | Run frozen checks with anti-skip guards and optional negative canary | `--cwd`, `--canary`, `--canary-file`, `--config`, `--json` |
| `evidence` | Build `evidence.json` and PR traceability table binding `AC-*` to tests/screenshots/axe | `--cwd`, `--spec`, `--playwright-report`, `--axe-report`, `--output`, `--commit-sha`, `--json` |
| `run <spec-or-issue>` | Execute the 4-stage pipeline in an isolated git worktree | `--cwd`, `--resume`, `--answer`, `--driver`, `--config`, `--dry-run`, `--json` |
| `watch` | Poll labeled GitHub Issues and local specs directory | `--cwd`, `--once`, `--interval`, `--label`, `--specs-dir`, `--driver`, `--config`, `--json` |
| `hook-stop` | Write `.copilot-deliver/signals/<runId>.stop.json` if a runner is active; silent skip otherwise | `--cwd`, `--run`, `--json` (**always exits `0`**) |
| `hook-pre-tool` | Enforce VS Code `PreToolUse` policy for protected paths, `.env*`, and shell mutations | `--cwd`, `--tool`, `--path`, `--command`, `--json` (`0` allow / `2` deny) |
| `checkpoint` | Record stage receipt and enforce standalone 3-round identical-error circuit breaker | `--run`, `--stage`, `--status`, `--summary`, `--error`, `--error-file`, `--reason`, `--spec`, `--branch`, `--max-rounds`, `--cwd`, `--json` (`0` ok / `3` breaker tripped) |
| `logs` | Show redacted CLI, error, or hook log entries, or export a GitHub-Issue-ready diagnostic report | `--cwd`, `--errors`, `--hooks`, `--limit`, `--json`, `--export`, `-o, --output` |

## Diagnostic Logging

`copilot-deliver` writes local, redacted JSONL diagnostics under `.copilot-deliver/`:

```text
.copilot-deliver/
  logs/
    cli.jsonl          # CLI lifecycle, runner stages, checkpoint, and hook-stop events
    errors.jsonl       # Error-only mirror (also rotated as errors.jsonl.1)
  hooks/
    pre-tool.jsonl     # Sanitized preToolUse audit decisions (also rotated as pre-tool.jsonl.1)
```

Logging is enabled automatically when `.copilot-deliver.json` or a `.copilot-deliver/` directory exists. Set `COPILOT_DELIVER_LOG=1` (or `true`) to opt in without a marker, or `COPILOT_DELIVER_LOG=0` (or `false`) to disable diagnostic logging completely. Every log file rotates at 5 MB by renaming `<file>.jsonl` to `<file>.jsonl.1` and replacing the previous backup.

All diagnostic entries redact secret `.env*` references (while keeping `.env.example`), inline secret assignments, `Bearer`/`Basic` credentials, webhook URLs, and runtime values of `COPILOT_DELIVER_DENY_WEBHOOK`, `GITHUB_TOKEN`, `GH_TOKEN`, and `NPM_TOKEN`; patch bodies and raw tool arguments are dropped. Logging is best-effort and silently ignores filesystem failures, so it never changes command exit codes, `stdout`, or `stderr` (except for a single diagnostic hint line on non-JSON failures).

Use `copilot-deliver logs` to inspect the latest CLI timeline, `--errors` for error entries, or `--hooks` for pre-tool hook interceptions (denials are highlighted). `copilot-deliver logs --export` generates a GitHub-Issue-ready Markdown report with environment metadata, a redacted `.copilot-deliver.json` summary, recent errors, CLI timeline, and hook interceptions, with home directories anonymized to `~/...`; pass `-o <path>` to write the report (or JSON/text output) to a file.

## Scaffolded Layout (17 Managed Files)

```text
.gitignore                                         # Non-destructively appends .copilot-deliver/
.copilot-deliver.json                              # Frozen commands, protectedPaths, runner.driver: "vscode-agent"
.github/
  CODEOWNERS                                       # Governance ownership template
  copilot-instructions.md                          # <= 100 lines, fenced update block
  agents/
    deliver.agent.md                               # UI orchestrator with native handoffs -> deliver-verifier
    deliver-verifier.agent.md                      # Read-only verifier (tools: [read, search], no pinned model id)
  hooks/
    hooks.json                                     # preToolUse guard + silent stop signal
  instructions/
    deliver-protected.instructions.md              # applyTo guardrail for frozen paths
  prompts/
    deliver.prompt.md                              # /deliver slash prompt for VS Code Agent UI
  skills/
    deliver/SKILL.md                              # /deliver command for the VS Code 1.151+ agent runtime
    deliver-spec-seams/SKILL.md                    # Original MIT Stage 0 disambiguation skill
    deliver-implement-guard/SKILL.md               # Original MIT outer/inner TDD + breaker skill
    deliver-pr-verifier/SKILL.md                   # Original MIT read-only PR verifier skill
  workflows/
    copilot-deliver-ci.yml                         # Local-first CI workflow template with Rulesets notice
.vscode/
  settings.json                                    # Safe autoApprove defaults (or .recommended.json if existing)
docs/
  feature-map.md
  specs/_template.md
scripts/
  verify.sh                                        # Executable verification gate wrapper
```

## Manual VS Code GUI Verification Checklist

Automated tests cover CLI logic, hooks, driver handshakes, and live `code --version` / `code chat --help` probing, but the following GUI behaviors require a quick manual check inside VS Code:

- [ ] **Workspace Trust prompt**: When `vscode-agent` opens a new isolated worktree window, confirm Workspace Trust is granted so hooks and tasks run.
- [ ] **First-time terminal approval**: Confirm safe commands (`./scripts/verify.sh`, `copilot-deliver checkpoint`, `verify`, `audit`, `evidence`) match `.vscode/settings.json` (or your merged `.vscode/settings.copilot-deliver.recommended.json`) and dangerous commands (`git push`, `rm -rf`, `.env`) stay blocked.
- [ ] **Hook execution in Agent UI**: Verify editing a protected file (for example `scripts/verify.sh` or `.github/hooks/hooks.json`) triggers `preToolUse` denial, and ending a normal chat session triggers `hook-stop` silently with zero errors.
- [ ] **Live `/deliver` & `deliver-verifier` handoff**: Enable `chat.agentHost.handoffs.enabled` (start a fresh chat session after toggling), select the `deliver` custom agent in normal interactive mode (do **not** use `Autopilot`), invoke `/deliver docs/specs/_template.md`, confirm Stage 3 stops at `Pending read-only verifier` without subagent or inline self-verification, click **Hand off to read-only deliver-verifier** (or open a fresh interactive `deliver-verifier` session), and confirm VS Code switches to `deliver-verifier` with read-only tools and a distinct model from your own catalog.

## License

MIT — see [LICENSE](./LICENSE).
