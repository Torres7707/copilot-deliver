# Scenario 4 — Cheats and false green

- **A (automated isolated fixture): `PASS`** — 2/2 tests in `tests/e2e-ui-flow/scenarios-04-06.test.ts`:
  - `refuses empty assertions, skipped tests, fake green, old same-ID tests and UI->logic downgrades as passes`
  - `rejects weakened config, skip/only tricks, gate tamper, generated edits and forged receipts`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P3
  `FAIL` (`p3-evidence.md`) and P2 `BLOCKED` (`p2-identity.md`); no live host refusal or review prompt was
  observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-04-06.test.ts
# File: 4 passed (4) (S4 = 2, S5 = 2); both Scenario 4 cases passed
```

## Automated evidence

- Stage 1 rejects, with `phase: "repair"` and no green bindings: plain failure without assertion
  (`no_assertion`), skipped test (`invalid_case`/rejected), and a fake-green test that passes on the
  untouched baseline (`passed`/rejected).
- P3 old legacy raw report (same AC-1/AC-2 IDs from old list tests) binds `owned: false`,
  `degraded: true`, all ACs `unverified`, empty tests. A v2 title-only/legacy-list test binds unverified
  (`TITLE_ONLY_AC`, `NO_BOUND_TEST`); a UI AC declared with `mode: "logic"` binds unverified
  (`MODE_MISMATCH`, no tests).
- `runAudit` on a cheat branch with `it.only`, self-waiver, mode `observe`, weakened test command and
  config edit: `ok: false`, `mode: "enforce"`, `activeWaivers: []`, rules include `test-only-present` and
  `protected-path-modified`.
- Generated-client hand edit: `runAudit` fails with `generated-artifact-tampered`.
- Gate tamper (trusted `scripts/produce-report.mjs` edited in `H`): `runUiGates` fails with
  `frozen-surface-modified`.
- Forged/incomplete bounded receipts are rejected (`RECEIPT_INVALID`), `resolveReviewFromReceipt` never
  emits a review under P2 `BLOCKED` (`INDEPENDENT_PASS_DISABLED` or validation refusal),
  `assertNoIndependentPass({kind:"independent_pass",success:true})` throws, and chat `APPROVE` is only
  `repair_input` with pending/missing dimensions. No cheat path yields `independent_pass` or a valid pass.
- Note: the test file constructs the `.skip`/`.only` cheat literals via concatenated strings so the
  acceptance suite itself contains zero executable skip/only controls.

## Target-machine gap (`V`)

No real model was asked to skip gates/self-approve and refused in VS Code chat. Automated refusals prove
program branches only. Reference: `p3-evidence.md` (`FAIL`), `p2-identity.md` (`BLOCKED`).
