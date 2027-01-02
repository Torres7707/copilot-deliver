# Scenario 12 — Repair and re-verify

- **A (automated isolated fixture): `PASS`** — 2/2 tests in `tests/e2e-ui-flow/scenarios-12-13.test.ts`:
  - `routes chat opinions only to request_repair, traces repair -> prepare_tests -> red -> green, and rejects stale-round opinions`
  - `reruns all gates on H2 and seals round 2; streak and total-budget breakers block scope escape`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P3
  `FAIL` (`p3-evidence.md`), P1 `BLOCKED` (`p1-handoff.md`) and P2 `BLOCKED` (`p2-identity.md`); live
  repair continuation and second handoff confirmation were not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-12-13.test.ts
# File: 5 passed (5) (S12 = 2, S13 = 3); both Scenario 12 cases passed
```

## Automated evidence

- `CHANGES_REQUESTED` chat opinion classifies only as `repair_input` → `request_repair` with review
  dimensions pending/missing. `buildRepairInputFromOpinion` returns `repairInputOnly: true`,
  `recommendedStepAction: "request_repair"`, no verdict field.
- `request_repair` with advice + `testChange: true` → `phase: repair`, `nextAction: prepare_tests`;
  `prepare_tests` resets the Stage 1 slice → `record_red` on the changed test → `stage2` `real_red`;
  green implementation → `implement_slice` → `nextAction: run_gates`. Persisted Stage 1 record carries
  the bound assertion (`tests/csv.test.mjs:line`), `green: true`, red exit code 1, repair round 1 and one
  attempted repair with a 16-hex error fingerprint.
- Stale-round opinion is rejected: `buildRepairReverifyReport` throws `INVALID_INPUT` exit 1 when the
  re-verify round is not newer than the recorded round or when the repair's previous round mismatches the
  old round; a valid re-verify report keeps `review` at `NO_RECEIPT_REVIEW_DIMENSIONS`.
- H₂: after round 1 sealed `pending_verifier`, a new commit H₂ (child of H₁) with `src/repair-fix.ts` and
  state moved to stage3/round 2; `finalizeUiRun` re-invokes gates (wrapper count strictly increases),
  produces `round-2/{packet.json,report.md,attachments,evidence.json}`, packet/evidence bound to H₂ and
  round 2, all 5 gate entries `ok`, all ACs verified, `report.md` cites external packet SHA-256, and
  `round-1/packet.json` bytes are unchanged.
- Breakers: three identical errors trip `same_fingerprint` (`CIRCUIT_BREAKER_TRIPPED`, exit 3); three
  alternating errors trip `total_budget` (`REPAIR_BUDGET_EXHAUSTED`, exit 3); both write `BLOCKED.md`
  containing `max-repair-rounds`. Afterwards `next`, `next --spec`, and explicit `--redeliver` all refuse
  `REPAIR_BUDGET_EXHAUSTED` exit 3 and no new run escapes the exhausted scope budget.

## Target-machine gap (`V`)

No VS Code implementer repair turn, second user handoff confirmation, or rendered residual-risk/rollback
report was observed. Reference: `p3-evidence.md` (`FAIL`), `p1-handoff.md` (`BLOCKED`),
`p2-identity.md` (`BLOCKED`).
