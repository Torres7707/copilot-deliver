# copilot-deliver MVP Specification

> Status: Draft v0.1 (Wave 1 Foundation)
> License: MIT

## 1. Positioning & Core Thesis

`copilot-deliver` is a **GitHub Copilot-native, frontend-stack-agnostic automated delivery pipeline** built around one principle: **do not let the athlete grade their own exam**.

It turns a frozen specification or GitHub Issue into an evidence-backed pull request through a deterministic, guarded workflow:

```text
spec / issue in
  -> isolated git worktree
  -> contract check & failing acceptance tests
  -> guarded implementation & repair loop (bounded by maxRepairRounds)
  -> single end-of-run cross-model read-only Verifier
  -> deterministic evidence manifest & PR table out
```

Key design choices:
- **Stack-agnostic**: Works across React, Vue, Svelte, Next.js, Nuxt, Vite, and monorepo setups without locking to a single framework, router, or package manager (`pnpm`, `npm`, `yarn`, `bun`).
- **Local-first with a CI seam**: v0.1 executes locally on Node `>= 22` using isolated git worktrees via `LocalWorktreeRuntime`. A `RuntimeAdapter` seam reserves `GitHubActionsRuntimeAdapter` for v0.2 remote execution.
- **Escalate only on blocker**: Humans participate only at explicit blocker gates — Stage 0 ambiguity (`needs_clarification`), frozen contract conflicts, or exhausted repair rounds (`maxRepairRounds`). Routine build, lint, test, and repair loops run without human micromanagement.
- **Single end-of-run independent Verifier**: Avoids expensive intermediate per-step reviewers. One fresh-context, read-only, distinct-model Verifier runs once after deterministic gates pass.
- **Original MIT assets**: All bundled templates, instructions, agent profiles, and skills are original MIT-licensed files. Third-party skill packs (for example, Pocock or `pstack`) are never vendored.

## 2. Official GitHub Copilot Alignment

`copilot-deliver` aligns with official GitHub Copilot repository customization conventions and CLI flags:

| Artifact | Path | Contract |
| --- | --- | --- |
| Repository instructions | `.github/copilot-instructions.md` | Concise (`<= 100` lines): commands, architecture boundaries, and hard red lines only. |
| Scoped instructions | `.github/instructions/*.instructions.md` | YAML frontmatter with `applyTo` glob patterns targeting relevant files/directories. |
| Custom agents | `.github/agents/*.agent.md` | YAML frontmatter with `name`, `description`, `tools`, `strict-tools-list: true`, `model`, `model-policy: required`, and `handoffs`. The read-only Verifier agent omits write/edit/terminal tools and pins a model distinct from the implementer. |
| Reusable skills | `.github/skills/<skill-name>/SKILL.md` | Follows the open `agentskills.io` `SKILL.md` format. Contains original MIT workflow instructions only. |

### Headless `copilot` CLI Invocation

`CliCopilotDriver` invokes the official `copilot` CLI in headless mode with explicit, repeatable flags built by `buildCopilotArgs`:

- `-p <prompt>` — prompt payload passed as an argument (no shell interpolation).
- `-s` — silent output mode enabled by default (`silent !== false`) to keep stdout machine-readable.
- `--agent <name>` — selects a named `.github/agents/*.agent.md` profile.
- `--model <model>` — pins the model explicitly (enforcing cross-model separation between implementer and verifier).
- `--allow-tool <tool>` — repeatable allowlist entry.
- `--deny-tool <tool>` — repeatable denylist entry.
- `--resume=<sessionId>` — resumes an existing Copilot session when continuing after human clarification.

When `copilot` is not installed locally, `MockCopilotDriver` provides deterministic offline execution for testing and dry runs.

## 3. Architecture & Deep-Module Seams

All shared seams live under `src/core/` and rely on dependency injection so every stage can run cleanly offline in tests.

### 3.1 Core Seams

| Module | Interface / Functions | Default Implementation | Test / Future Implementation |
| --- | --- | --- | --- |
| `src/core/errors.ts` | `CopilotDeliverError`, `ConfigError`, `BlockedError`, `TrustBoundaryError`, `ExternalToolError`, `NotImplementedError` | Typed error hierarchy with stable `code` and optional `details` | — |
| `src/core/exec.ts` | `CommandRunner` (`run`, `runShell`) | `NodeCommandRunner` (`spawn`, timeout, stdin, exit code capture) | Fake runners in unit tests |
| `src/core/config.ts` | Zod schemas, `createDefaultConfig`, `parseConfigJson`, `loadConfig`, `serializeConfig` | Reads `.copilot-deliver.json` (version `1`) with defaults and strict date-checked waivers | In-memory overrides |
| `src/core/git.ts` | `GitClient` (16 git & worktree operations, `-M` rename detection via `git diff -M --name-status -z`) | `ExecGitClient` | Temp git repos or fakes |
| `src/core/spec-parser.ts` | `parseSpecMarkdown`, `extractAcIds` | Handles `AC-1:`, `AC-1：`, `- **AC-1**:`, `* AC-1 -`, and table rows; deduplicates and sorts numerically | — |
| `src/core/copilot-driver.ts` | `CopilotDriver`, `buildCopilotArgs`, `Stage0VerdictSchema`, `ClarificationQuestionSchema` | `CliCopilotDriver` | `MockCopilotDriver` |
| `src/core/runtime-adapter.ts` | `RuntimeAdapter` (`prepareWorkspace`, `cleanupWorkspace`) | `LocalWorktreeRuntime` (isolated git worktrees) | `GitHubActionsRuntimeAdapter` (v0.2 seam stub) |
| `src/core/github-client.ts` | `GitHubClient` (auth, issues, comments, PRs, branch protection) | `GhCliGitHubClient` (wraps `gh` CLI) | `MockGitHubClient` |

### 3.2 CLI Commands

All 7 commands expose `--json` for machine consumption and exit `0` on success or `1` on failure, block, or error.

| Command | Purpose | Key Options |
| --- | --- | --- |
| `doctor` | Checks local environment readiness (Node version, git repo, `gh` auth, `copilot` CLI availability, branch protection status, config validity). | `--cwd`, `--json` |
| `init` | Plans and writes stack-agnostic `.copilot-deliver.json`, `scripts/verify.sh`, `.github/` templates, original MIT instructions, skills, and read-only Verifier agent. Refuses to auto-install toolchains or mutate empty non-package dirs. | `--cwd`, `--yes`, `--dry-run`, `--force`, `--contract`, `--json` |
| `audit` | Zero-config L0 anti-cheat diff auditor comparing `<base>...<head>`. Detects protected path edits, test count/assertion regressions, new `.skip`/`.only`/`.todo`, weakened lint/tsconfig/retry settings, `package.json` script edits, and generated-artifact drift. Supports `observe` and `enforce` modes and honors only base-ref waivers. | `--cwd`, `--base`, `--head`, `--mode`, `--config`, `--json` |
| `verify` | Executes frozen commands from config (`typecheck`, `lint`, `test`, `build`, `e2e`, `apiGen`, or unified `verify`), rejects silent skip flags, verifies non-zero tests ran, and supports optional `--canary` negative testing to prove the suite fails when code breaks. | `--cwd`, `--canary`, `--canary-file`, `--config`, `--json` |
| `evidence` | Assembles deterministic `evidence.json` binding spec `AC-*` IDs to Playwright annotations, screenshots (with `sha256`), axe accessibility results, and the exact `commitSha`, rendering a PR traceability table. Flags any uncovered AC as `UNVERIFIED` and fails. Ships a zero-dep Playwright reporter export (`copilot-deliver/playwright-reporter`). | `--cwd`, `--spec`, `--playwright-report`, `--axe-report`, `--output`, `--commit-sha`, `--json` |
| `run <spec-or-issue>` | Executes the 4-stage delivery state machine (Stage 0 disambiguation -> Stage 1 contract & failing tests -> Stage 2 guarded implementation/repair loop -> Stage 3 single cross-model read-only Verifier & evidence). Supports resuming paused runs via `--resume` and `--answer`. | `--cwd`, `--resume`, `--answer`, `--driver`, `--config`, `--dry-run`, `--json` |
| `watch` | Polls GitHub Issues matching a configured label (e.g. `ready-for-ai`) or a local specs directory and dispatches `run` for eligible items. | `--cwd`, `--once`, `--interval`, `--label`, `--specs-dir`, `--driver`, `--config`, `--json` |

## 4. Trust Boundaries & Threat Model

1. **Base-ref configuration and waiver loading**:
   - `audit` and `verify` load `.copilot-deliver.json` and `waivers` from the trusted base ref (`origin/main` or computed merge-base) via `git show <merge-base>:.copilot-deliver.json` whenever available.
   - A PR branch cannot weaken `protectedPaths`, flip `mode` from `enforce` to `observe`, alter frozen verification commands, or add self-approved waivers to make its own check pass.
2. **Time-bounded, explicit waivers**:
   - Every waiver requires `id`, `rule`, a non-empty `reason`, and a valid calendar date `until` (`YYYY-MM-DD`), plus optional `target` and `approvedBy`.
   - Expired waivers are rejected automatically. Active waivers are printed transparently in check summaries.
3. **Single-repo limits vs GitHub Rulesets + `CODEOWNERS`**:
   - Local hooks and single-repo scripts can be bypassed by anyone with write permissions or `--no-verify`.
   - Production enforcement requires GitHub Rulesets / branch protection (disallowing direct pushes to `main`, requiring CI checks), `CODEOWNERS` guarding `.copilot-deliver.json`, `scripts/verify.sh`, `.github/`, `schemas/`, `tests/e2e/`, `eslint.config.*`, and `tsconfig*.json`, and a pinned external CLI/Action in CI so PRs cannot edit the judge itself.
4. **Read-only Verifier clean-tree check**:
   - The Stage 3 Verifier runs with no write/edit/terminal tools and a model distinct from `runner.implementerModel`.
   - After the Verifier completes, the runner checks `git.getStatusPorcelain()`. Any modified, added, deleted, or untracked file triggers a `TrustBoundaryError` and blocks completion.
5. **Secret hygiene**:
   - `.env*` files (except `.env.example`) are gitignored and must never be read, logged, passed into prompts, or committed by any stage.
6. **Rename-safe diffing**:
   - `git diff -M --name-status -z` ensures file moves are tracked accurately with `oldPath`, `path`, and `similarity` instead of misreporting deleted tests or bypassing protected-path rules.

## 5. Explicit Non-Goals (v0.1)

The following are intentionally out of scope for v0.1:

- **Real IdP / SSO / MFA live E2E**: Only mocked auth boundaries (`401`, `403`, authenticated fixture states) are guaranteed.
- **Cross-machine pixel-diff visual gates**: Pixel comparisons across OS/font/GPU setups cause flakiness; screenshots serve as deterministic sha256-stamped evidence for humans and the Verifier.
- **Unfrozen backend contracts**: Stable schemas/types/endpoints are an external prerequisite before automated delivery starts.
- **Global canvas, chart, or design-token regression diffs**: Full-site visual diffing for canvas-heavy UIs is excluded.
- **Auto-merging into `main` or direct pushes to `main`**: The pipeline opens or updates a PR on a feature branch; merging remains a human-gated repository action.
- **Vendoring third-party skills**: External skill packs (such as Pocock or `pstack`) are never copied or redistributed inside this repository.
- **Multi-agent parallel worktree orchestration or custom MCP servers**: Reserved for future exploration after single-worktree delivery proves rock-solid.
- **Remote GitHub Actions execution**: Only the `RuntimeAdapter` seam (`GitHubActionsRuntimeAdapter`) exists in v0.1; execution ships in v0.2.
