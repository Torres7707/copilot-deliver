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

- Strict fixture is genuine: `scripts/run-unit-tests.mjs` executes `tests/export.unit.test.mjs` with
  `node:test` and collects real V8 execution coverage of `src/export.mjs` via `node:inspector`
  (`Profiler.startPreciseCoverage`), writing `reports/unit-results.json` and
  `reports/coverage-summary.json` from real outcomes and exiting non-zero on failure.
  `src/export.mjs` implements `summarizeOrders(rows)` returning real `{ count, total }`,
  `exportRowsCsv(rows)`, `triggerExportDownload(rows)` (`filename: 'rows.csv'`) and
  `renderSummaryHtml(rows, viewport)` rendering count/total (`data-count`, `data-total`) plus the wired
  `#export-csv` button and download script. The unit (AC-1) and UI (AC-2) tests assert both count and
  total, the export control/download descriptor, and exact CSV header/visible row order for both
  viewports. `scripts/produce-report.mjs` spawns `node --test --test-reporter=tap tests/export.ui.test.mjs`
  separately for `VIEWPORT=1440x900` and `VIEWPORT=390x844`, runs a real programmatic HTML accessibility
  audit over each rendered viewport and writes fresh `axe/case-ac2-{desktop,mobile}.json`, generates
  runtime **dimensioned contract PNG artifacts** (`1440x900` vs `390x844`, offline Node byte artifacts,
  not browser captures), derives entry statuses from TAP output, and exits non-zero on any failure.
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
- **Real must-fail before H₂ (broken total, count intact):** after round 1 sealed `pending_verifier`, a
  pre-fix commit breaks only the AC-1 total computation (`summarizeOrders` returns `total: 0` while
  `count` remains accurate). `runUiGates` returns `ok: false` with a `verify-test` finding and
  `reports/unit-results.json` records the AC-1 assertion as failed; moving state to stage3/round 2 on
  that commit and calling `finalizeUiRun` returns `phase: "repair"`, `reasonCode: "REPAIR_REQUIRED"`,
  `packet: undefined`, includes the `verify-test` finding, writes no `round-2/packet.json`, and persists
  phase `repair` — it cannot produce verified ACs or `pending_verifier`.
- H₂: the real fix restores the AC-1 total computation in `src/export.mjs` as commit H₂ (child of the
  pre-fix commit); `finalizeUiRun` on H₂ re-invokes gates (wrapper count strictly increases),
  `reports/unit-results.json` records AC-1 passed, produces
  `round-2/{packet.json,report.md,attachments,evidence.json}`, packet/evidence bound to H₂ and round 2,
  all 5 gate entries `ok`, both ACs genuinely verified from real unit/UI evidence, `report.md` cites
  external packet SHA-256, and `round-1/packet.json` bytes are unchanged.
- Breakers: three identical errors trip `same_fingerprint` (`CIRCUIT_BREAKER_TRIPPED`, exit 3); three
  alternating errors trip `total_budget` (`REPAIR_BUDGET_EXHAUSTED`, exit 3); both write `BLOCKED.md`
  containing `max-repair-rounds`. Afterwards `next`, `next --spec`, and explicit `--redeliver` all refuse
  `REPAIR_BUDGET_EXHAUSTED` exit 3 and no new run escapes the exhausted scope budget.

## Target-machine gap (`V`)

No VS Code implementer repair turn, second user handoff confirmation, or rendered residual-risk/rollback
report was observed. Reference: `p3-evidence.md` (`FAIL`), `p1-handoff.md` (`BLOCKED`),
`p2-identity.md` (`BLOCKED`).
