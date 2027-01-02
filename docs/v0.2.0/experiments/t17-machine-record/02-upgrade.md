# Scenario 2 — 0.1.2 upgrade

- **A (automated isolated fixture): `PASS`** — 1/1 test in `tests/e2e-ui-flow/scenarios-01-03.test.ts`:
  - `preserves custom config, legacy stop, personal settings, same-name Skill and old runs; second dry-run zero diff; rollback restores exact state`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P0
  `FAIL` (`p0-approval.md`) and P1 `BLOCKED` (`p1-handoff.md`); user-setting preservation in the live
  VS Code profile was not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-01-03.test.ts
# File: 4 passed (4); Scenario 2 case passed
```

## Automated evidence

- Seeded 0.1.2 project: custom `.copilot-deliver.json` (custom flag + team models), personal
  `.vscode/settings.json` (`editor.tabSize`, overbroad `rm -rf` auto-approve), legacy `stop` hook with
  custom preToolUse order, same-name custom `grill-spec` SKILL, custom `deliver-spec-seams`, custom
  CODEOWNERS/feature map/test, old state/signals run files.
- `init --upgrade --dry-run --json`: writes nothing; semantics preserved; warnings include mixed assets,
  legacy stop, model-less handoff, overbroad allow, custom skills; custom skills listed as preserved.
- `checkUpgradeAssets` reports `legacy-stop`, `model-less-handoff`, `overbroad-allow`, `mixed-assets`,
  `custom-skill`.
- Unconfirmed `init --upgrade --json` (no `--yes`, non-interactive) exits 1, writes nothing, tree unchanged.
- `init --upgrade --yes --json`: writes new assets; preserves bytes of custom config/settings/skills/old
  runs/CODEOWNERS/feature map/test; existing preToolUse order and legacy `stop` retained; `agentStop`
  appended; new deliver agent has no legacy `handoffs`/`send`/`model`; verifier prompt includes
  `{{packetSha256}}` and unverified wording.
- Second `--upgrade --dry-run`: 0 non-skip actions, empty `writtenFiles`, exact tree snapshot unchanged.
- `init --rollback --yes --json`: restores prior tree snapshot (excluding CLI diagnostic logs) and removes
  the rollback manifest.

## Target-machine gap (`V`)

No VS Code 1.151.x session verified load of roles/tools, untouched user settings, or legacy explicit path
end-to-end. Fixtures prove only repository-file preservation. Reference: `p0-approval.md` (`FAIL`),
`p1-handoff.md` (`BLOCKED`).
