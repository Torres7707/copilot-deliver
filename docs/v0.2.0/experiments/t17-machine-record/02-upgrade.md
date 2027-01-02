# Scenario 2 — 0.1.2 upgrade

- **A (automated isolated fixture): `PASS`** — 1/1 test in `tests/e2e-ui-flow/scenarios-01-03.test.ts`:
  - `refuses hazardous 0.1.2 upgrades even with --yes, then clean upgrade preserves custom files; second dry-run zero diff; rollback restores remediated baseline`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P0
  `FAIL` (`p0-approval.md`) and P1 `BLOCKED` (`p1-handoff.md`); user-setting preservation in the live
  VS Code profile was not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-01-03.test.ts
# File: 4 passed (4); Scenario 2 case passed
```

## Automated evidence

- Seeded hazardous 0.1.2 project: custom `.copilot-deliver.json` (custom flag + team models), personal
  `.vscode/settings.json` (`editor.tabSize` plus overbroad `rm -rf` auto-approve), legacy
  `deliver.agent.md` with `handoffs`/`send: false` and no model, legacy `stop` hook with custom preToolUse
  order, same-name custom `grill-spec` SKILL, custom `deliver-spec-seams`, custom CODEOWNERS/feature
  map/test, old state/signals run files.
- `init --upgrade --dry-run --json` on the hazardous project: exits 0, plans actions, writes nothing, tree
  snapshot unchanged; warnings include mixed assets, legacy stop, model-less handoff, overbroad allow and
  custom skills; custom skills are listed as preserved.
- `checkUpgradeAssets` on the hazardous project reports `legacy-stop`, `model-less-handoff`,
  `overbroad-allow`, `mixed-assets`, `custom-skill`; the blocking hazards are exactly
  `model-less-handoff` + `overbroad-allow`.
- **BR1 refusal:** `init --upgrade --yes --json` on the hazardous project exits `1`, `ok: false`,
  `writtenFiles: []`; warnings name `overbroad-allow` and `model-less-handoff`; the exact tree snapshot is
  unchanged (zero files mutated) and no `.copilot-deliver/upgrade-rollback.json` manifest is created.
- **Remediation of only the blocking hazards:** `.vscode/settings.json` rewritten to
  `{ "editor.tabSize": 4 }` (removes `rm -rf` auto-approve, keeps personal `editor.tabSize`); legacy
  `.github/agents/deliver.agent.md` removed. `checkUpgradeAssets` then reports zero blocking hazards while
  `legacy-stop`, `mixed-assets` and `custom-skill` remain informational.
- Clean `init --upgrade --dry-run --json`: exits 0, `ok: true`, writes nothing, preserved custom skills
  listed, warnings include mixed assets/legacy stop/custom skills but no `overbroad-allow` or
  `model-less-handoff`, and no action would write `.vscode/settings.json` (recommended settings path
  planned instead); tree snapshot unchanged against the remediated baseline.
- Clean `init --upgrade --yes --json`: exits 0, `ok: true`; creates the new `deliver.agent.md` and
  verifier prompt; does not write `.vscode/settings.json` or custom `grill-spec`; preserves byte-for-byte
  custom config, remediated settings, custom skills, old runs, CODEOWNERS, feature map and user test;
  existing preToolUse order and legacy `stop` retained; `agentStop` appended; new deliver agent has no
  legacy `handoffs`/`send`/`model`; verifier prompt includes `{{packetSha256}}` and unverified wording.
- Second clean `--upgrade --dry-run --json`: 0 non-skip actions, empty `writtenFiles`, exact snapshot
  unchanged.
- `init --rollback --yes --json`: restores the exact remediated baseline snapshot (excluding CLI
  diagnostic logs), reports the same changed files as the upgrade, and removes the rollback manifest.

## Target-machine gap (`V`)

No VS Code 1.151.x session verified load of roles/tools, untouched user settings, or legacy explicit path
end-to-end. Fixtures prove only repository-file preservation. Reference: `p0-approval.md` (`FAIL`),
`p1-handoff.md` (`BLOCKED`).
