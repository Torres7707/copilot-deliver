# copilot-deliver MVP Specification

> Status: v0.1 MVP (Wave 3 Integrated)
> License: MIT

## 1. Positioning & Core Thesis

`copilot-deliver` is a **GitHub Copilot-native, frontend-stack-agnostic automated delivery pipeline** built around one principle: **do not let the athlete grade their own exam**.

It turns a frozen specification or GitHub Issue into an evidence-backed pull request through a deterministic, guarded workflow:

```text
spec / issue in
  -> isolated git worktree (auto-runner) or current branch (VS Code UI)
  -> Stage 0: disambiguation (escalate only on blocker)
  -> Stage 1: contract check & failing AC-annotated acceptance tests
  -> Stage 2: guarded implementation & repair loop (hard 3-round breaker -> BLOCKED.md, exit 3)
  -> Stage 3: deterministic evidence manifest + single fresh cross-model read-only Verifier
  -> PR traceability table out
```

Two first-class execution modes share the exact same gates, hooks, and evidence engine:

1. **Mode 1 — Pure VS Code Agent UI (`vscode-ui`)**: Runs directly inside VS Code Agent Chat by selecting the `deliver` custom agent in normal interactive mode (**do not use `Autopilot`**, which suppresses interactive handoff buttons and `request_agent_handoff`, and ensure `chat.agentHost.handoffs.enabled` is enabled with a fresh chat session after toggling), then running `/deliver` (VS Code 1.151+ loads `.github/skills/deliver/SKILL.md`; older VS Code loads `.github/prompts/deliver.prompt.md` -> `deliver.agent.md`). Uses integrated-terminal standalone gates (`audit`, `verify`, `checkpoint`, `evidence`), stops Stage 3 at `Pending read-only verifier` (forbidding `runSubagent`/subagent or inline same-model self-verification and self-reported `APPROVE`), and hands off to the strictly read-only `deliver-verifier` agent via `request_agent_handoff`, the native `handoffs` button, or a fresh interactive `deliver-verifier` session on a distinct model. Requires only Node `>= 22`, `git`, and the initialized `.github/` assets — works even when neither `code` nor `copilot` is on `PATH`.
2. **Mode 2 — Local Auto-Runner (`vscode-agent` default / optional `copilot-cli` / `mock` tests)**: `copilot-deliver run` and `watch` orchestrate isolated git worktrees, dispatch stages automatically through `VsCodeAgentDriver` (`code chat` + `.github/hooks/hooks.json` dual-channel handshake), or optionally through `CliCopilotDriver` (`copilot`) or `MockCopilotDriver` (`mock`).

Honest UX boundary: pure UI mode requires invoking `/deliver` once in VS Code Agent UI and clicking the Handoff button to `deliver-verifier`. Zero-click auto-ignition requires the `code chat` Local Auto-Runner (or a future optional lightweight VS Code companion extension).

## 2. Official GitHub Copilot & VS Code Alignment

| Artifact | Path | Contract |
| --- | --- | --- |
| Repository instructions | `.github/copilot-instructions.md` | Concise (`<= 100` lines): commands, delivery modes, boundaries, and red lines. |
| Scoped instructions | `.github/instructions/deliver-protected.instructions.md` | YAML frontmatter with `applyTo` protecting specs, schemas, hooks, CI, and config. |
| Orchestrator agent | `.github/agents/deliver.agent.md` | Embeds Stage 0–3 workflow, standalone gates, checkpoint breaker, explicit prohibition against `runSubagent`/same-model self-verification (`Pending read-only verifier`), interactive non-`Autopilot` + `chat.agentHost.handoffs.enabled` prerequisites, and native `handoffs` button targeting `deliver-verifier`. |
| Orchestrator skill | `.github/skills/deliver/SKILL.md` | Mirrors the `deliver` Stage 0–3 workflow for VS Code 1.151+ slash commands, warns that `/deliver` in generic `Autopilot` loads only a Skill, and shares the same anti-self-verification and handoff guardrails. |
| Verifier agent | `.github/agents/deliver-verifier.agent.md` | `tools: [read, search]`, `strict-tools-list: true`, `model-policy: required`, `handoffs: []`, and **no** pinned `model:` field (copilot-deliver ships none; forbids `runSubagent`/same-model/`Autopilot` execution and refuses to emit `APPROVE` if invoked inline/as a subagent). |
| Slash prompt | `.github/prompts/deliver.prompt.md` | `agent: deliver`, `mode: agent` so typing `/deliver <spec>` starts the full UI workflow with interactive non-`Autopilot`, `chat.agentHost.handoffs.enabled`, and anti-subagent self-verification guardrails. |
| VS Code Agent hooks | `.github/hooks/hooks.json` | `version: 1`: `preToolUse` runs `copilot-deliver hook-pre-tool` (exit `2` on deny); `stop` runs `copilot-deliver hook-stop` (always exits `0`, silent when no runner is active). |
| Safe terminal defaults | `.vscode/settings.json` (or `.vscode/settings.copilot-deliver.recommended.json`) | Allows only reversible verification commands and explicitly denies `git push`, `rm -rf`, and `.env`. Existing `.vscode/settings.json` is never overwritten. |
| Reusable skills | `.github/skills/deliver-{spec-seams,implement-guard,pr-verifier}/SKILL.md` | Original MIT-licensed `agentskills.io` `SKILL.md` workflows with `checkpoint` guidance. |

### Agent Drivers (`src/core/agent-driver.ts`)

| Driver | Flag / Default | Mechanism | Notes |
| --- | --- | --- | --- |
| `vscode-agent` | Default (`runner.driver`) | `code -r/-n [--profile] <worktree>` + `code chat -m <mode> -a <file> -` (prompt via stdin) + dual-channel completion (`checkpoint` receipt + `stop` hook signal) | Primary driver. Uses `addFiles` + persisted `resolvedAnswers` instead of `copilot --resume`. |
| `copilot-cli` | Optional (`--driver copilot-cli`, alias `cli`) | `copilot -p <prompt> -s --agent --model --allow-tool --deny-tool --resume=<id>` | Optional secondary headless driver. Missing `copilot` is reported as `skip` and never fails `doctor`. |
| `mock` | Testing (`--driver mock`) | `MockCopilotDriver` / `MockAgentDriver` | Deterministic offline execution for tests and dry runs. |

## 3. Core Architecture & Seams

| Module | Responsibility |
| --- | --- |
| `src/core/config.ts` | Zod schemas for `.copilot-deliver.json` (`version: 1`), `DriverTypeSchema`, `VsCodeRunnerConfigSchema`, `DEFAULT_PROTECTED_PATHS` (including `.github/hooks/`), time-bounded waivers. |
| `src/core/checkpoint-schema.ts` | Shared Zod schemas (`Stage0VerdictSchema`, `StageCheckpointSchema`, `StopSignalSchema`) and safe path builders for `.copilot-deliver/stages/` and `.copilot-deliver/signals/`. |
| `src/core/agent-driver.ts` | `AgentDriver` interface, `VsCodeAgentDriver`, `CliCopilotDriver`, `MockCopilotDriver`, pure `buildCodeOpenArgs` / `buildCodeChatArgs` builders. (`src/core/copilot-driver.ts` re-exports aliases.) |
| `src/core/fingerprint.ts` | ANSI/timestamp/duration/path normalization and 16-hex SHA-256 error fingerprinting shared by `hooks/checkpoint` and `runner/`. |
| `src/core/run-state.ts` | Atomic `.copilot-deliver/state/<runId>.json` persistence (`resolvedAnswers`, repair streaks, issue matching). |
| `src/core/blocked.ts` | Shared `BLOCKED.md` renderer and writer (`contract-conflict`, `max-repair-rounds`, `missing-requirement`, `verification-error`). |
| `src/hooks/` | `checkpoint.ts` (atomic receipt + standalone hard 3-round breaker exit `3`), `stop.ts` (non-blocking signal writer, silent exit `0` when idle), `pre-tool.ts` (protected path, `.env*`, and shell mutation guard returning official VS Code `PreToolUse` JSON). |

### CLI Commands (10 total)

| Command | Purpose | Notable Exit Codes |
| --- | --- | --- |
| `doctor` | Tiered 3-mode readiness (`vscode-ui`, `vscode-agent`, `copilot-cli`). Missing `code` is `warn`; missing `copilot` is `skip`. | `0` ok / `1` required check failed |
| `init` | Scaffolds 17 managed files (`.github/` agents, prompt, hooks, skills, workflow, `CODEOWNERS`, `scripts/verify.sh`, `.copilot-deliver.json`, non-destructive `.vscode/settings*.json`, and non-destructive `.gitignore` `.copilot-deliver/` entry). | `0` ok / `1` refused or failed |
| `audit` | Zero-config L0 anti-cheat diff auditor (`<base>...<head>` or working tree when `head === 'HEAD'`) using base-ref config/waivers and rename-safe `-M` diffs. Rejects working-tree-only self-waivers under `enforce`. | `0` pass / `1` violation |
| `verify` | Runs frozen commands (loading base-ref config locally and in CI when available), blocks silent skip flags, verifies non-zero tests ran, and supports signal- and mode-safe `--canary`. | `0` pass / `1` failure |
| `evidence` | Auto-discovers Playwright reports (`.copilot-deliver/evidence/playwright-raw.json`, etc.), enforces repo-contained image paths, binds spec `AC-*` IDs and `commitSha`, and flags missing coverage as `UNVERIFIED`. | `0` all verified / `1` incomplete |
| `run <spec-or-issue>` | Executes the 4-stage pipeline in an isolated worktree using `vscode-agent` (default), `copilot-cli`, or `mock`. Verifies `.github/agents/deliver-verifier.agent.md` before Stage 3 and opens Draft PR if verdict is not explicit `APPROVE`. | `0` ok or paused / `1` blocked or failed |
| `watch` | Polls labeled GitHub Issues and local specs directory, auto-resuming clarified issue runs only from issue author or `runner.allowedAnswerAuthors`. | `0` ok / `1` failure |
| `hook-stop` | Records `.copilot-deliver/signals/<runId>.stop.json` when a runner is active; skips silently otherwise. | Always `0` |
| `hook-pre-tool` | Evaluates VS Code `PreToolUse` JSON policy against protected paths, `.env*`, and destructive/push shell commands. | `0` allow / `2` deny |
| `checkpoint` | Writes stage receipt, tracks normalized error streak, writes `BLOCKED.md` on 3 identical failures or `contract_conflict`. | `0` ok / `3` breaker tripped |

## 4. Trust Boundaries & Threat Model

1. **Base-ref configuration and waiver loading**: `audit` and `verify` load `.copilot-deliver.json` and waivers from the trusted base ref (`origin/main` or merge-base) so PR branches cannot weaken rules or self-waive failures.
2. **GitHub Rulesets + `CODEOWNERS` vs single-repo limits**: Local hooks and scripts guard accidental agent edits, but production enforcement requires GitHub Rulesets (PR required, status checks required, no direct pushes to `main`), `CODEOWNERS` covering `.github/`, `scripts/verify.sh`, `.copilot-deliver.json`, `schemas/`, `tests/e2e/`, and CI-pinned execution.
3. **IDE `preToolUse` hook guard**: Blocks edits/writes to protected paths, blocks any access (including read) to `.env*` except `.env.example`, and blocks `git push`, destructive `rm -rf`, and mutating shell redirections/commands on protected paths.
4. **Read-only Verifier clean-tree & profile check**: copilot-deliver ships no model id, so `runner.implementerModel` and `runner.verifierModel` are empty by default; Mode 1 (VS Code Agent UI) needs no model configuration, while a headless run refuses to start until both models are configured and `runner.verifierModel !== runner.implementerModel` (compared ignoring case and padding) is enforced before Stage 0. Before Stage 3 under `vscode-agent`, `.github/agents/deliver-verifier.agent.md` is verified against base ref and parsed to assert `strict-tools-list: true`, `model-policy: required`, read-only `tools` (`read`/`search` only), and — when explicitly pinned — a distinct `model` (the shipped template intentionally omits `model:`). In Mode 1, `deliver` forbids invoking `deliver-verifier` via `runSubagent`/background sub-agent or inline self-verification (because omitting `model:` causes subagent or `Autopilot` calls to inherit the implementer's model) and stops at `Pending read-only verifier`. Stage 3 requires explicit `Verdict: APPROVE` for a formal PR (`CHANGES_REQUESTED` opens a Draft PR blocker; missing verdict falls back to Draft PR awaiting human sign-off). Clean-tree snapshots hash symlink targets via `readlink` (never following outside the worktree) and track non-IPC ignored files (ignoring only `.copilot-deliver/stages/`, `.copilot-deliver/signals/`, and `.copilot-deliver/state/`). Any mutation raises `TrustBoundaryError`.
5. **Authorized issue replies**: `watch` only auto-resumes paused issue runs when the reply comes from `runner.allowedAnswerAuthors` (when configured) or the issue author.
6. **Secret hygiene**: `.env*` (except `.env.example`) are never read, searched, logged, passed into prompts, or committed. `hook-pre-tool` fails closed (deny, exit `2`) on malformed stdin JSON.

## 5. Explicit Non-Goals (v0.1)

- Live IdP / SSO / MFA E2E tests (mocked auth boundaries only).
- Cross-machine pixel-diff visual gates (screenshots are `sha256`-stamped evidence).
- Unfrozen backend contracts or automated schema invention.
- Auto-merging into `main` or direct pushes to `main`.
- Vendoring third-party skill packs (such as Matt Pocock skills or `pstack`).
- Zero-click auto-ignition inside pure VS Code UI mode without running `code chat` Auto-Runner (or a future optional companion extension).
- Multi-agent parallel worktree orchestration or remote GitHub Actions execution (`GitHubActionsRuntimeAdapter` remains a v0.2 seam).
