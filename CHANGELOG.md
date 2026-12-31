# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.2] - 2026-12-31

### Added

- **Logic acceptance criteria evidence mode**: every acceptance criterion now carries an evidence mode. `ui` (the default, unchanged v0.1.1 behavior) requires a passing Playwright test, a screenshot with a recorded SHA-256 and an axe report with 0 violations. `logic` requires a passing unit/component test whose full test title contains the token `AC-n`, plus coverage that meets the configured thresholds. The mode is declared in the spec through inline tags (`[logic]`, `[evidence: logic]`, `[逻辑]`) or through an `Evidence` column in an AC table; an unrecognized or missing mode always normalizes to `ui`.
- **Framework-agnostic unit evidence configuration**: the new optional `evidence.unit` block in `.copilot-deliver.json` declares `runner`, `reportFormat`, `reportCommand`, `reportPath`, `coverageFormat`, `coverageReportPath`, `coverageThresholds` and `defaultSourceFiles`. `copilot-deliver init` detects the project unit-test runner and writes the block; the unit-test framework is never hard-coded, and reports are read through a format adapter layer (Jest/Vitest JSON, JUnit XML, TAP), so a custom runner with `reportFormat: "junit"` works as well. Repositories without `evidence.unit` keep working with zero configuration changes.
- **New `copilot-deliver evidence --check` command**: re-verifies an existing evidence manifest instead of generating one. It checks that every referenced artifact exists, that its SHA-256 matches the manifest, that the recorded `commitSha` matches the current HEAD, and that unit evidence hashes are consistent, so a hand-written or tampered `evidence.json` fails the check.
- **Logic evidence in the pipeline prompts and templates**: Stage 1 / Stage 2 prompts list every acceptance criterion with its mode and state the mode-aware evidence contract in framework-agnostic wording; the Stage 3 verifier prompt requires unit tests plus coverage for logic criteria. The scaffolded spec template, `deliver-implement-guard` skill, `deliver.agent.md`, `deliver-verifier.agent.md` and copilot instructions explain both evidence modes.
- **New anti-cheat rules**:
  - `ac-evidence-mode-downgraded` (error) when an acceptance criterion that is `ui` in the base-ref spec is changed to `logic` at head; adding a new logic AC is allowed.
  - `evidence-coverage-threshold-lowered` (error) when `.copilot-deliver.json` lowers or removes `evidence.unit.coverageThresholds`, sets `coverageFormat` to `none`, or drops `evidence.unit`.
  - `coverage-disabled` (error) when a test-runner config sets `coverage.enabled = false`.
- **New `doctor` check `unit-evidence`**: reports `pass` / `warn` / `skip` and never fails a non-Vitest project.
- **New `doctor` check `node-path`** (#8): emits a non-blocking warning on POSIX systems when the resolved `node` binary sits outside standard non-interactive `PATH` directories (`/usr/bin`, `/bin`, `/usr/local/bin`, `/opt/homebrew/bin`), helping prevent `exit 127` hook errors under GUI launchers (skipped on Windows).

### Changed

- **copilot-deliver no longer ships any model id**: `runner.implementerModel` and `runner.verifierModel` are empty by default, because the available model catalog differs per user, provider and subscription. Mode 1 (the pure VS Code Agent UI) needs no model configuration at all; a headless `copilot-deliver run` / `watch` (any driver, including `mock`) refuses to start until both models are configured in `.copilot-deliver.json`, and raises a `TrustBoundaryError` when the two models are identical (compared ignoring case and padding). A new `doctor` check (`runner-models`) reports the state without failing a Mode 1 project.

- `copilot-deliver evidence` accepts `--test-report` (alias `--vitest-report`) and `--coverage-report`; precedence is CLI flag > config > auto-discovered default paths.
- The PR traceability table shows the unit-test and coverage cells for logic acceptance criteria; `ui` criteria produce identical markdown and identical statuses as before.
- README and README.zh-CN document the spec syntax, the `evidence.unit` configuration (Vitest and Jest/JUnit examples) and `evidence --check`.
- `copilot-deliver evidence --check` re-derives the evidence contract from the **specification** and from `.copilot-deliver.json` instead of trusting the manifest: the manifest must contain exactly the acceptance criteria declared in the spec, with the same evidence mode, the same coverage scope and the configured thresholds, and every logic status is recomputed from the archived reports. Unit evidence is only verified against an explicitly pinned `--spec`, and the pinned specification must be the version committed at HEAD.
- A logic acceptance criterion whose bound test file was not modified in the current working tree now carries a **stale test warning** in the manifest notes (informational, never a failure): a pre-existing test that merely carries the same `AC-n` number must not stand in for the new behavior.
- `init` also scaffolds `.github/skills/deliver/SKILL.md`, so `/deliver` works on the VS Code 1.151+ agent runtime that ignores prompt files; `.github/prompts/deliver.prompt.md` and `.github/agents/deliver.agent.md` are kept for older runtimes. The handoff prefers the `request_agent_handoff` tool and falls back to the `handoffs` button / agent selector.
- `deliver-verifier.agent.md` no longer pins a model id (a retired id makes the agent unselectable in newer runtimes); the `model-policy: required` contract and the read-only tool list stay, and the distinct-model guarantee moves to `runner.verifierModel` plus the agent instructions.
- The Stage 1 / Stage 3 prompts, the `deliver-implement-guard` skill and the `deliver-pr-verifier` skill now require the verifier to open the bound test source and confirm the assertions really cover the criterion wording, and the Stage 3 order is: commit, then re-run `evidence` so the manifest binds to the delivered commit.
- **npm Trusted Publishing via OIDC and provenance metadata** (#6, #7): switched `.github/workflows/release.yml` to npm Trusted Publishing via GitHub Actions OIDC (no static `NPM_TOKEN`), added normalized `package.json` `repository` metadata for automatic npm provenance attestation, and updated `docs/RELEASING.md`.

### Fixed

- **`hook-pre-tool` `toolArgs` parsing and `stderr` reporting** (#8): fixed `hook-pre-tool` silently bypassing security checks when payloads pass `toolArgs` or `tool_args` (object, JSON-encoded string, or array/non-string command values), failing closed on malformed, conflicting, or shadowed inputs; emits a single-line deny reason to `stderr` alongside structured JSON on `stdout` (`exit 2`), keeping `stderr` empty on `allow`.
- **Handoff and anti-self-verification guardrails** (#9): updated `deliver` and `deliver-verifier` templates, generated plugin files, and Mode 1 documentation to explicitly forbid same-model subagent (`runSubagent`) or inline self-verification and document interactive VS Code handoff prerequisites (`deliver` custom agent in interactive mode rather than `Autopilot`, plus `chat.agentHost.handoffs.enabled`).
- **`hook-pre-tool` Copilot read-only tools and `powershell` guard** (#10): added official GitHub Copilot and VS Code Agent Host strictly read-only inspection tools (`view`, `list_directory`, `copilot_readfile`, `copilot_read_file`, `copilot_listdirectory`, `copilot_findfiles`, `copilot_findtextinfiles`, `view_file_outline`, `view_code_item`, `list_code_usages`, `get_errors`, `get_changed_files`, `read_notebook`, `find_by_name`) to `READ_ONLY_TOOL_NAMES` so reading protected paths is not falsely blocked as a mutation (while keeping `.env*` secret blocking and command checks enforced first), and added `powershell` to `SHELL_TOOL_NAMES`.

### Notes

- Coverage is attributed through **declared** source files only: the coverage scope is an audited declaration, not a proof that a test exercises a specific function.
- `reportFormat: "custom"` is not parseable, so logic acceptance criteria stay unverified by design. JUnit XML is the recommended interchange format for custom runners.
