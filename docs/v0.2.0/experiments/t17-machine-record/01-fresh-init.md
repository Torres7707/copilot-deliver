# Scenario 1 — Fresh init

- **A (automated isolated fixture): `PASS`** — 2/2 tests in `tests/e2e-ui-flow/scenarios-01-03.test.ts`:
  - `packaged init --yes writes the governance baseline and a second --dry-run produces zero diff`
  - `missing code/copilot CLIs do not block the doctor vscode-ui readiness or runUiPreflight`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P0
  `FAIL` (`p0-approval.md`), P1 `BLOCKED` (`p1-handoff.md`) and P2 `BLOCKED` (`p2-identity.md`): no live
  chat session was opened for T17.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-01-03.test.ts
# 4 passed (4) for the file (S1 = 2, S2 = 1, S3 = 1)
# S1 observed: both cases passed; CLI subprocess exit 0 for init/dry-run; doctor exit 1 overall
# because `gh` is absent, while modes[vscode-ui].ready === true and vscode-cli=warn, copilot-cli=skip.
```

## Automated evidence

- Packaged CLI `init --cwd <temp> --yes --json`: 20 managed files written (config, deliver/verifier
  agents, prompt, skills including optional `grill-spec`, hooks, `_template`, feature map, `verify.sh`,
  CI workflow, `CODEOWNERS`, `.vscode/settings.json`, `.gitignore`); no `trusted-specs.json` approval.
- `.copilot-deliver.json`: `mode= "enforce"`, empty `implementerModel`/`verifierModel`, `maxRepairRounds=3`,
  no waivers. `.vscode/settings.json` auto-approve has no `copilot-deliver ui` / `approve` / `trust` keys.
- `.github/hooks/hooks.json` has exactly one `preToolUse`, one legacy `stop`, one `agentStop`.
- Every written file scanned: no vendor model names (`gpt-*`, `claude-*`, `gemini-*`, `deepseek-*`, ...),
  no `model:` frontmatter, no host/user absolute paths.
- Second `init --dry-run`: 0 non-skip actions, empty `writtenFiles`, tree snapshot excluding the ignored
  `.copilot-deliver/` diagnostic area identical.
- Isolated PATH with `git` only (no `code`, no `copilot`): `doctor --json` reports
  `modes[id="vscode-ui"].ready === true` and `missingChecks: []`; `vscode-cli` is `warn`, `copilot-cli`
  is `skip`; `runUiPreflight` is `ready` with no static blockers and both `nativeHandoffCard` and
  `independentPass` disabled.
- Note: current `doctor` has no `--mode ui` flag; `vscode-ui` readiness is the JSON mode above. See
  README observations.

## Target-machine gap (`V`)

No VS Code 1.151.x chat was launched; system auth prompts, fresh-chat discovery of both entries, and
interview draft-only/read-only adopt interaction are unproven on the host. Fixtures prove only the
program branches. Reference: `p0-approval.md` (`FAIL`), `p1-handoff.md` (`BLOCKED`),
`p2-identity.md` (`BLOCKED`).
