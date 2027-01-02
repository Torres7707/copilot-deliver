# copilot-deliver

English | [简体中文](./README.zh-CN.md)

Tutorial site (English / 中文): https://torres7707.github.io/copilot-deliver-guide/

**copilot-deliver turns GitHub Copilot Agent work into a gated delivery pipeline for software teams: spec → controlled implementation → instructed read-only verification (host read-only enforcement unverified) → pull request.**

See [CHANGELOG.md](./CHANGELOG.md) for release notes.

```text
spec / issue
  -> Stage 0: clarify blockers
  -> Stage 1: check the contract and add failing AC tests
  -> Stage 2: guarded implementation (3 identical failures -> BLOCKED.md)
  -> Stage 3: evidence + fresh, cross-model verifier instructed to work read-only
  -> PR traceability: AC <-> Test <-> Evidence <-> Status
```

**Why it’s different**
- Fail-closed gates reject ambiguity and explain how to proceed.
- Safety does not depend on an agent choosing to behave.
- Verification is instructed to work read-only in a fresh chat on a distinct concrete model; host-level read-only tool enforcement remains unverified while P1 is `BLOCKED` and P2 records `readOnly: "unknown"`; the default UI never claims `independent_pass`.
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

`--cwd` defaults to the current directory; pass it explicitly only when running from elsewhere. `init` scaffolds the config, governance hooks, and VS Code agent assets. It does not install app dependencies or overwrite a custom `.vscode/settings.json`. Use `--dry-run` to preview. Run `copilot-deliver doctor` to see readiness for each mode; it reports `vscode-ui` readiness inside `modes` (there is no separate doctor mode flag), and missing optional CLIs are reported without blocking UI mode.

## v0.2.0 VS Code Agent UI Flow

```text
/grill-spec <need>   -> optional draft-only interview; ui draft never writes docs/specs
/deliver             -> no-arg single-candidate auto-resolution in State A
/deliver <spec-path> -> explicit docs/specs/<slug>.md delivery in State C
ui next / ui step    -> Stage 0 -> Stage 1 red tests -> implementation -> gates -> commit -> finalize
ui report            -> pure read-only report plus sealed round packet path and digest
```

- Optional `/grill-spec` draft-only interview: `copilot-deliver ui draft` validates and freezes an ignored draft only and never writes `docs/specs/**` or creates approval.
- `/deliver` with no argument auto-resolves a single candidate in §5.2 State A (read-only adopt of a trusted-baseline registered spec); in State C an explicit `/deliver docs/specs/<slug>.md` enters explicit `legacy_unverified`. Resuming an unfinished run reuses the same unresolved action and never reopens completed work.
- Each finalized round seals an immutable `round-<n>/{packet.json,report.md,attachments/,evidence.json}` directory. The SHA-256 of `packet.json` is computed over the final sealed bytes and recorded outside `packet.json` (in `ui report` facts and run metadata/`report.md`); handoff parameters are generated transiently from local model-only preferences.
- Persisted review state stays `pending_verifier`; the support matrix below lists every closed gate.

## v0.2.0 Support Matrix & Conservative Downgrade Paths

No feasibility gate is `PASS`, so the conservative downgrade applies:

| Gate | Decision | Experiment record |
| --- | --- | --- |
| P0 approval source | `FAIL` | [p0-approval.md](./docs/v0.2.0/experiments/p0-approval.md) |
| P1 native card + read-only | `BLOCKED` | [p1-handoff.md](./docs/v0.2.0/experiments/p1-handoff.md) |
| P2 identity + receipt | `BLOCKED` | [p2-identity.md](./docs/v0.2.0/experiments/p2-identity.md) |
| P3 evidence binding | `FAIL` | [p3-evidence.md](./docs/v0.2.0/experiments/p3-evidence.md) |

- P0 (`FAIL`): draft-only (`ui draft`), no public approve/auto-write path; §5.2 State A read-only adopt of a registered spec matching SHA-256 at both `B` and the worktree, State B fail-closed refusal (exit `2`), State C explicit `legacy_unverified` (`approvalSource: "none"`) only when `/etc/copilot-deliver/trust.json` is confirmed absent.
- P1 (`BLOCKED`): native handoff card disabled (`cardShown: false`); manual fresh chat with `deliver-verifier` on a distinct concrete local model is the default (omitted, same, or ambiguous model forbidden).
- P2 (`BLOCKED`): persisted state written only by `finalize` or a locked `next`/`step` stays `pending_verifier` with `modelIdentity/context/readOnly: "unknown"` and `reviewOpinion/receipt: "missing"`; `independent_pass` and `reviewed_unverified` remain unreachable; chat opinions only feed `request_repair`; `ui report` is pure read-only (writes nothing, cannot remember restored drift).
- P3 (`FAIL`): legacy evidence chain blocked for UI release; strict v2 binding (exact `specPath` + `specSha256`, file/case/testId/viewport/state provenance, pre-mutation archival/isolation, dual viewports + axe for `ui` ACs, fresh unit/coverage reports for `logic` ACs) is required; legacy manifests missing digest/binding degrade to unverified.

## T17 Acceptance Honesty (A PASS vs V BLOCKED/NOT_RUN)

- All 13 `A` automated rows PASS on isolated fixtures (`27` default Vitest tests across `6` files + `1` gated local Chromium/Playwright/`axe-core` E2E for Scenario 3; offline Node fixtures use dimensioned contract PNG artifacts, distinct from Chromium `page.screenshot()` captures). See [the T17 machine record](./docs/v0.2.0/experiments/t17-machine-record/README.md).
- All 13 `V` live VS Code 1.151.x target-machine manual UI rows remain honestly `BLOCKED` / `NOT_RUN`. Automated fixtures never prove live host capability and the release gate stays closed.

## Gap to Ideal 3-Step UX

The v0.2.0 protocol is not yet the ideal one-step creation plus independent review flow:

- P0 `FAIL`: draft-only (`ui draft`) instead of one-step creation.
- P1 `BLOCKED`: manual fresh chat instead of a native handoff card.
- P2 `BLOCKED`: persisted `pending_verifier` instead of `independent_pass`.
- Live VS Code 1.151.x `V` acceptance tests are `NOT_RUN`, so host capability remains unproven.

## Run Mode 1: VS Code Agent UI

Open the initialized project in VS Code, select the `deliver` custom agent in normal interactive mode (not Autopilot), then run:

```text
/grill-spec order export needs CSV   # optional draft-only interview; never writes docs/specs
/deliver                             # State A no-arg single-candidate auto-resolution
/deliver docs/specs/my-feature.md    # State C explicit legacy_unverified path
```

The implementation stops at `pending_verifier`. Handoff uses a manual fresh chat with `deliver-verifier` on a distinct concrete local model; the native card is disabled (`cardShown: false`), and omitting the model or picking the same or ambiguous model is forbidden. Use `ui report` and the sealed round packet instead of chat memory.

## Run Mode 2: Local Auto-Runner (Legacy, Preserved)

```sh
copilot-deliver run docs/specs/my-feature.md
copilot-deliver run '#42' --driver copilot-cli
copilot-deliver run docs/specs/my-feature.md --resume <runId> --answer "answer"
copilot-deliver watch --once --label ready-for-ai
```

The legacy CLI and Local Auto-Runner are preserved with one intentional exception: `watch` skips a polling cycle when a worktree holds an active UI lock. `run`, `watch`, the `mock` driver, `--resume`, `--answer`, `evidence`, `audit`, `verify`, `logs`, `checkpoint`, `hook-pre-tool`, and `hook-stop` keep their existing behavior and exit semantics. Headless runs require distinct `runner.implementerModel` and `runner.verifierModel` in `.copilot-deliver.json`. The default `vscode-agent` driver uses `code chat`; `copilot-cli` is optional. UI runs never cross namespaces with `run --resume`.

## Two First-Class Modes

| | VS Code Agent UI (`vscode-ui`) | Local Auto-Runner (`vscode-agent` / `copilot-cli`) |
| --- | --- | --- |
| Entry | Select `deliver`, run `/grill-spec` (optional) or `/deliver` | `copilot-deliver run <spec-or-issue>` or `watch` |
| Workspace | Current checkout and branch | Isolated worktree under `.copilot-deliver/worktrees/` |
| Model setup | Local model-only preferences (`deliver-verifier` + exact concrete model) | Configure distinct implementer and verifier models |
| Handoff | Manual fresh chat on a distinct concrete model (`cardShown: false`) | `code chat` dispatches stages; verifier gets a fresh session |

## Driver Table

| Driver | Use | Requirement |
| --- | --- | --- |
| `vscode-agent` (default) | Runs stages through `code chat` | VS Code CLI and `.github/hooks/hooks.json` |
| `copilot-cli` | Optional headless alternative | `copilot` CLI |
| `mock` | Offline test simulation | None |

## Trust Boundaries

- **Fail-closed:** uncertain or malformed actions are denied with actionable guidance; P0–P3 gates fail closed.
- **Base-ref governance:** protected paths, config, and waivers are evaluated against the trusted delivery base.
- **§5.2 external policy:** `verified_registry` requires a root-owned `/etc/copilot-deliver/trust.json` (macOS canonical `/private/etc/copilot-deliver/trust.json`); State A allows read-only adopt only, State B refuses all downgrade (exit `2`), and State C permits explicit `legacy_unverified` only.
- **Distinct-model verification:** manual fresh chat on a distinct concrete model; headless runs require two distinct configured models.
- **No shipped model ID:** users select available models; no personal or vendor model ID appears in docs, examples, or templates.
- **PreToolUse enforcement:** quote-aware shell parser, audited allow-lists, and a narrow `ui-policy` route that rejects compound/prefixed shell wrappers; this is not an LLM judgment.
- **Audit trail:** sanitized local logs are available; a deny webhook is optional and off by default.

See [Trust Boundaries: full design](./docs/trust-boundaries.md) for implementation details.

## Logic Acceptance Criteria

Each acceptance criterion declares an evidence mode in the spec. `ui` (default) requires a passing Playwright test, screenshot hash, and zero axe violations. `logic` requires a passing unit/component test with `AC-n` in its full title and configured coverage thresholds. A base-ref `ui` criterion cannot be downgraded to `logic`. For v0.2.0 UI runs, strict v2 evidence binding adds exact `specPath`/`specSha256` provenance and fresh per-round reports; legacy manifests missing digest/binding degrade to unverified.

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
| `doctor` | Report readiness by mode; reports `vscode-ui` readiness inside `modes` | `--cwd`, `--json` |
| `init` | Scaffold or upgrade a repository | `--cwd`, `--yes`, `--dry-run`, `--force`, `--upgrade`, `--rollback`, `--contract`, `--json` |
| `ui {draft,next,step,report}` | Chat-driven local delivery protocol (`ui-v1`) | `--cwd`, `--json`; see below |
| `run <spec-or-issue>` | Run the four-stage legacy pipeline | `--driver`, `--resume`, `--answer`, `--dry-run`, `--cwd` |
| `watch` | Poll labeled issues or local specs | `--once`, `--label`, `--driver`, `--cwd` |
| `evidence` | Build or check evidence and traceability | `--spec`, `--check`, `--json` |
| `audit` | Audit changes against the delivery base | `--base`, `--bootstrap`, `--json` |
| `verify` | Run frozen checks and anti-skip guards | `--canary`, `--json` |
| `logs` | Inspect or export redacted diagnostics | `--errors`, `--hooks`, `--export`, `-o, --output` |

<details>
<summary>Advanced / internal commands</summary>

| Command | Purpose |
| --- | --- |
| `hook-stop` | Signal the runner to stop (`--cwd`, `--run`, `--json`) |
| `hook-pre-tool` | Enforce the VS Code `PreToolUse` policy (`--cwd`, `--tool`, `--path`, `--command`, `--json`) |
| `checkpoint` | Record stage status and enforce the repair breaker (`--run`, `--stage`, `--cwd`, `--json`) |

</details>

### `init --upgrade` and `--rollback`

- Non-destructive v0.1.2 → v0.2.0 upgrade: preview with `copilot-deliver init --upgrade --dry-run`, apply with `copilot-deliver init --upgrade --yes`. A second run is idempotent and writes nothing.
- Preserves custom config, custom skills (same-name team-owned skills are skipped, never overwritten), `.vscode/settings.json`, hook order, user CODEOWNERS lines, feature-map entries, and existing runs/tests.
- Blocking hazard refusal: upgrade apply stops even with `--yes` and performs zero writes when blocking hazards are present — overbroad terminal auto-approve, a legacy `deliver` agent containing any `handoffs:` list item or any `send: false` / `send: true` line (even if the handoff already names a `model:`), a pinned `model:` in an agent template (including `deliver-verifier`), an unsupported `hooks.json` version, or half-migrated mixed v0.1.2/v0.2.0 assets. A plain legacy `stop`-only hook is preserved in order and reported as a non-blocking hazard.
- Rollback: preview with `copilot-deliver init --rollback --dry-run`, restore with `copilot-deliver init --rollback --yes`. Rollback reads `.copilot-deliver/upgrade-rollback.json`, validates the manifest schema and managed-path containment, and distinguishes entry actions: `create` entries require exact `Buffer` byte equality against recorded `afterContent` plus a matching `afterSha256` digest before removal, while `update` entries compare the UTF-8-decoded current text (`toString('utf8')`) against recorded `afterContent` (`afterSha256` is optional for updates) before restoring `beforeContent`; files modified after upgrade are skipped and preserved. It does not cryptographically authenticate the manifest or `beforeContent` against tampering.

### `ui` subcommands

- `ui draft --prepare-input` creates an ignored single-use stdin input file. `ui draft --target <path> --action <create|adopt> [--input -]` validates the template, freezes the bytes, and saves an ignored draft only; `create` reads the body from stdin (`--input -`) and argv bodies are forbidden. A draft never becomes an approval.
- `ui next [--spec <path>] [--run <id>] [--redeliver]` resolves or resumes the single run (explicit target first, then active run, then unconsumed valid approval; no filename/mtime guessing); `--redeliver` starts a new generation after a stale run and is accepted on direct CLI invocations.
- `ui step --run <id> --rev <n> --action <action> --op <opId> [--input -]` applies one fixed, journaled transition under the per-worktree lock; `--rev` is compare-and-swap and `--op` is the idempotent op id.
- `ui report [--run <id>]` is pure read-only: it returns persisted facts plus the sealed round packet path and external final-byte SHA-256, writes nothing, and cannot remember a restored drift.
- When invoking the CLI directly, all four accept `--cwd` and `--json`, and `ui next` accepts `--redeliver`; the narrow IDE `preToolUse` `ui-policy` hook route (`UI_ALLOWED_FLAGS`) omits both `--cwd` and `--redeliver` and denies them fail-closed inside IDE agent tool calls. There is no public `ui approve` command; self-approval or override flags (for example `--approved`, `--verdict`, `--model`, `--waive`, `--config`, `--shell`, `--force`) exit `2`. Exit codes: `0` handled (not success), `1` execution/data error, `2` policy refusal, `3` breaker tripped or contract conflict (`BLOCKED.md`).

## Explicit Non-Goals

- Automated merge or direct push to `main`.
- Real IdP/SSO/MFA end-to-end testing or cross-machine pixel-diff guarantees.
- Inventing unfrozen backend contracts or bundling third-party skill source.
- Remote GitHub Actions execution or multi-agent parallel worktree orchestration.
- Claiming a capability whose experiment record is missing or whose target-machine `V` row is `NOT_RUN`.

## Zero Conflict with Pocock Skills

Generated agents, prompts, hooks, and skills are original MIT assets and do not bundle third-party Pocock or `pstack` source. Personal skills can help plan and code; copilot-deliver enforces delivery contracts, diff gates, and independent evidence review.

## Diagnostic Logging

Redacted JSONL diagnostics live under `.copilot-deliver/logs/` and `.copilot-deliver/hooks/`. Logging starts when `.copilot-deliver.json` or `.copilot-deliver/` exists; `COPILOT_DELIVER_LOG=0` disables it and `=1` enables it. Inspect entries with `copilot-deliver logs`; `--export` creates a redacted issue-ready report.

## Scaffolded Layout

`init` creates the project config, `.github/` agent/skill/prompt/hook/workflow assets (including the optional `grill-spec` skill), recommended VS Code settings, `docs/specs/_template.md`, and `scripts/verify.sh`. Existing custom `.vscode/settings.json` is preserved. `init --upgrade` records rollback state in `.copilot-deliver/upgrade-rollback.json`.

## GUI Verification Checklist

- [ ] Grant Workspace Trust when VS Code opens an isolated worktree.
- [ ] Confirm safe terminal commands work and risky commands remain blocked.
- [ ] Confirm protected edits are denied by `preToolUse` and session end signals `hook-stop`.
- [ ] Confirm `/grill-spec` output stays an ignored draft and `/deliver` stops at `pending_verifier` with manual fresh-chat instructions.
- [ ] Confirm the native handoff card stays disabled (`cardShown: false`) and manual fresh chat uses a distinct concrete model.

## License

MIT — see [LICENSE](./LICENSE).
