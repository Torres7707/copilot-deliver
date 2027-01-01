# copilot-deliver

English | [简体中文](./README.zh-CN.md)

Tutorial site (English / 中文): https://torres7707.github.io/copilot-deliver-guide/

**copilot-deliver turns GitHub Copilot Agent work into a gated delivery pipeline for software teams: spec → controlled implementation → read-only verification → pull request.**

```text
spec / issue
  -> Stage 0: clarify blockers
  -> Stage 1: check the contract and add failing AC tests
  -> Stage 2: guarded implementation (3 identical failures -> BLOCKED.md)
  -> Stage 3: evidence + fresh, cross-model read-only verifier
  -> PR traceability: AC <-> Test <-> Evidence <-> Status
```

**Why it’s different**
- Fail-closed gates reject ambiguity and explain how to proceed.
- Safety does not depend on an agent choosing to behave.
- A distinct-model verifier reviews evidence read-only.
- No MCP server or VS Code extension is required.

## Quickstart

Requires Node.js `>= 22` and Git.

```sh
# In your project directory: initialize it in place (recommended)
cd /path/to/your-app
npx copilot-deliver init

# Or install globally and initialize
npm install -g copilot-deliver
cd /path/to/your-app
copilot-deliver init --yes

# Or share a pinned project devDependency
npm install -D copilot-deliver
npx copilot-deliver init
```

For the latest unreleased `main`:

```sh
pnpm add -D github:Torres7707/copilot-deliver
```

`--cwd` defaults to the current directory; pass it explicitly only when running from elsewhere. `init` scaffolds the config, governance hooks, and VS Code agent assets. It does not install app dependencies or overwrite a custom `.vscode/settings.json`. Use `--dry-run` to preview. Run `copilot-deliver doctor` to see readiness for each mode; missing optional CLIs are reported without blocking UI mode.

### Run Mode 1: VS Code Agent UI

Open the initialized project in VS Code, select the `deliver` custom agent in normal interactive mode (not Autopilot), then run:

```text
/deliver docs/specs/my-feature.md
```

Enable `chat.agentHost.handoffs.enabled` and start a fresh chat after changing it. The implementation stops at `Pending read-only verifier`; hand off to a fresh `deliver-verifier` session using a different model.

### Run Mode 2: Local Auto-Runner

```sh
copilot-deliver run docs/specs/my-feature.md
copilot-deliver run #42 --driver copilot-cli
copilot-deliver watch --once --label ready-for-ai
```

Headless runs require distinct `runner.implementerModel` and `runner.verifierModel` values in `.copilot-deliver.json`. The default `vscode-agent` driver uses `code chat`; `copilot-cli` is optional.

## Two First-Class Modes

| | VS Code Agent UI (`vscode-ui`) | Local Auto-Runner (`vscode-agent` / `copilot-cli`) |
| --- | --- | --- |
| Entry | Select `deliver`, run `/deliver <spec>` | `copilot-deliver run <spec-or-issue>` or `watch` |
| Workspace | Current checkout and branch | Isolated worktree under `.copilot-deliver/worktrees/` |
| Model setup | Choose a separate verifier model in the UI | Configure distinct implementer and verifier models |
| Handoff | Human starts `/deliver` and confirms verifier handoff | `code chat` dispatches stages; verifier gets a fresh session |

## Driver Table

| Driver | Use | Requirement |
| --- | --- | --- |
| `vscode-agent` (default) | Runs stages through `code chat` | VS Code CLI and `.github/hooks/hooks.json` |
| `copilot-cli` | Optional headless alternative | `copilot` CLI |
| `mock` | Offline test simulation | None |

## Trust Boundaries

- **Fail-closed:** uncertain or malformed actions are denied with actionable guidance.
- **Base-ref governance:** protected paths, config, and waivers are evaluated against the trusted delivery base.
- **Distinct-model verifier:** the verifier is read-only, fresh, and separate from the implementer.
- **No shipped model ID:** users select available models; headless runs require two distinct choices.
- **PreToolUse enforcement:** a quote-aware shell parser and audited allow-lists enforce policy; this is not an LLM judgment.
- **Audit trail:** sanitized local logs are available; a deny webhook is optional and off by default.

See [Trust Boundaries: full design](./docs/trust-boundaries.md) for implementation details.

## Logic Acceptance Criteria

Each acceptance criterion declares an evidence mode in the spec. `ui` (default) requires a passing Playwright test, screenshot hash, and zero axe violations. `logic` requires a passing unit/component test with `AC-n` in its full title and configured coverage thresholds. A base-ref `ui` criterion cannot be downgraded to `logic`.

```markdown
- **AC-1**: The dashboard renders the summary table.
- **AC-2** [logic] [sources: src/money.ts]: Currency amounts are rounded half-up.
```

`evidence.unit` supports report adapters such as Jest/Vitest JSON, JUnit XML, and TAP. Generate or verify evidence with:

```sh
copilot-deliver evidence --spec docs/specs/my-feature.md
copilot-deliver evidence --check --spec docs/specs/my-feature.md
```

`--check` re-derives the evidence contract from the spec and config and checks artifact hashes and the delivered commit.

## CLI Reference

| Command | Description | Common options |
| --- | --- | --- |
| `doctor` | Report readiness by mode | `--cwd`, `--json` |
| `init` | Scaffold a repository | `--cwd`, `--yes`, `--dry-run` |
| `run <spec-or-issue>` | Run the four-stage pipeline | `--driver`, `--resume`, `--cwd` |
| `watch` | Poll labeled issues or local specs | `--once`, `--label`, `--cwd` |
| `evidence` | Build or check evidence and traceability | `--spec`, `--check`, `--json` |
| `audit` | Audit changes against the delivery base | `--base`, `--bootstrap`, `--json` |
| `verify` | Run frozen checks and anti-skip guards | `--canary`, `--json` |
| `logs` | Inspect or export redacted diagnostics | `--errors`, `--hooks`, `--export` |

<details>
<summary>Advanced / internal commands</summary>

| Command | Purpose |
| --- | --- |
| `hook-stop` | Signal the runner to stop |
| `hook-pre-tool` | Enforce the VS Code `PreToolUse` policy |
| `checkpoint` | Record stage status and enforce the repair breaker |

</details>

## Explicit Non-Goals

- Automated merge or direct push to `main`.
- Real IdP/SSO/MFA end-to-end testing or cross-machine pixel-diff guarantees.
- Inventing unfrozen backend contracts or bundling third-party skill source.
- Remote GitHub Actions execution or multi-agent parallel worktree orchestration.

## Zero Conflict with Pocock Skills

Generated agents, prompts, hooks, and skills are original MIT assets and do not bundle third-party Pocock or `pstack` source. Personal skills can help plan and code; copilot-deliver enforces delivery contracts, diff gates, and independent evidence review.

## Diagnostic Logging

Redacted JSONL diagnostics live under `.copilot-deliver/logs/` and `.copilot-deliver/hooks/`. Logging starts when `.copilot-deliver.json` or `.copilot-deliver/` exists; `COPILOT_DELIVER_LOG=0` disables it and `=1` enables it. Inspect entries with `copilot-deliver logs`; `--export` creates a redacted issue-ready report.

## Scaffolded Layout

`init` creates the project config, `.github/` agent/skill/prompt/hook/workflow assets, recommended VS Code settings, `docs/specs/_template.md`, and `scripts/verify.sh`. Existing custom `.vscode/settings.json` is preserved.

## GUI Verification Checklist

- [ ] Grant Workspace Trust when VS Code opens an isolated worktree.
- [ ] Confirm safe terminal commands work and risky commands remain blocked.
- [ ] Confirm protected edits are denied by `preToolUse` and session end signals `hook-stop`.
- [ ] Confirm `/deliver` stops for a fresh read-only verifier using a distinct model.

## License

MIT — see [LICENSE](./LICENSE).
