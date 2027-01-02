# Scenario 3 — Demo order export (headless Node contract fixture + local Chromium E2E)

- **A (automated isolated fixture): `PASS`** — 1/1 default test in `tests/e2e-ui-flow/scenarios-01-03.test.ts`:
  - `State A read-only adopts the registered spec, runs red->green, whitelist commit H and seals immutable round-1 with external digest`
- **Local real Chromium + Playwright + axe-core E2E: `PASS`** — 1/1 test in
  `tests/e2e-ui-flow/scenario-03-playwright.e2e.ts` via its explicit Vitest config (not part of default
  `vitest.config.ts`, which includes only `*.test.ts`; Ubuntu CI does not install browser dependencies).
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P3
  `FAIL` (`p3-evidence.md`), P0 `FAIL` (`p0-approval.md`), P1 `BLOCKED` (`p1-handoff.md`) and P2
  `BLOCKED` (`p2-identity.md`). No external demo repo or tutorial site was touched; each fixture is an
  isolated temporary Git repository constructed inside the test.

## Commands run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-01-03.test.ts
# File: 4 passed (4); S3 case passed (~9.2s), including partial-viewport must-fail

pnpm exec vitest run --config tests/e2e-ui-flow/e2e-playwright.vitest.config.ts
# Test Files  1 passed (1)
#      Tests  1 passed (1)
#   Start at  21:59:14
#   Duration  17.36s
```

## Default headless Node dual-viewport contract fixture (CI-runnable, zero browser deps)

- Baseline fixture `B` contains the 4-AC order-export spec, governance registry SHA-256, config with dual
  viewports + axe + trusted report command, `src/order-export.mjs`, real `tests/order-export.unit.test.mjs`,
  and `scripts/ui-report.mjs`. No static contract PNG is copied and no static `{"violations":[]}` axe JSON
  is pre-written.
- `src/order-export.mjs` exports `renderOrderPage(orders, { filter, state, viewport })`: desktop
  `1440x900` renders `<main lang="en">` with `<table data-layout="table" data-viewport="1440x900">`, mobile
  `390x844` renders `<main lang="en">` with `<ul data-layout="cards" data-viewport="390x844">`, plus
  accessible `<h1>`/`<h2>` headings and an accessible `#export-csv` control for loaded states. The green
  page wires `#export-csv` (`aria-label="Export rows.csv"`, `data-download-filename="rows.csv"`) with an
  inline script that builds `new Blob([csv], { type: 'text/csv;charset=utf-8' })`, creates an anchor with
  `download="rows.csv"`, and calls `.click()`; `triggerOrderExportDownload(orders, filter)` returns
  `{ filename: 'rows.csv', mimeType: 'text/csv;charset=utf-8', content: exportCsv(...) }`. The baseline
  stays broken for both business logic and viewport layout.
- `tests/order-export.acceptance.spec.mjs` reads `process.env.VIEWPORT` and tests AC-1..AC-4 business logic
  plus viewport-specific layout/landmark/ARIA markup for the active viewport. AC-2 asserts the download
  descriptor and wired HTML click/download script markers; AC-3 exports comma/quote/newline fields and
  round-trips them through an independent RFC-4180 `parseCsv()` (`[['id','amount'],['A,1','say "hi"\nnext']]`).
- `scripts/ui-report.mjs` spawns `node --test --test-reporter=tap tests/order-export.acceptance.spec.mjs`
  separately for `VIEWPORT=1440x900` (desktop) and `VIEWPORT=390x844` (mobile), parses each viewport's TAP
  independently, runs a programmatic accessibility audit over each viewport's actual rendered HTML,
  writes real violation objects to `axe/<ac>-<project>.json`, generates fresh **dimensioned contract PNG
  artifacts** whose IHDR width/height bytes encode `1440x900` vs `390x844` (offline Node byte artifacts,
  not browser screen captures), and exits non-zero on any failure.
- `commands.test` is the real `node --test tests/order-export.unit.test.mjs`, asserting `exportCsv`,
  `triggerOrderExportDownload`, `summarizeOrders`, `renderPanel`, and both viewport layouts of
  `renderOrderPage`.
- State A policy (internal DI reader) pins `B` from `refs/remotes/origin/main`. `ui next` returns
  `stage0` with `trust { approvalSource: "trusted_registry", provenance: "verified_registry",
  writeMode: "none", independentPassEnabled: false }`, `reasonCode: TRUSTED_SPEC_REGISTERED`.
- **Read-only adopt:** before/after spec bytes, inode, mode, `nlink === 1`, and `docs/specs/` listing are
  identical; regular file at `B` and worktree both hash to registry SHA; no write/copy occurs.
- Stage 0 clear enters Stage 1 on `main`; `prepare_tests` creates `deliver/order-export` exactly once.
  The Stage 1 report carries 8 dual-viewport cases (4 ACs × desktop/mobile), all failed; `record_red`
  reports `real_red`. `implement_slice` then runs the same 8 cases all passing and the strict
  `verifySliceGreen` (base `8808441b`, PR #35 final head `4e4a7286`) accepts every bound case, reaching
  `run_gates`; whitelist `commit` produces `H` whose parent is `B` and whose changed paths are only
  `src/order-export.mjs` + the acceptance test (spec unchanged).
- **Partial-viewport must-fail:** breaking only mobile (`390x844`) rendering while desktop (`1440x900`)
  passes makes desktop 4/4 pass and mobile 4/4 fail; `implement_slice` returns `phase: repair`,
  `reasonCode: PRECONDITION_FAILED`, `facts.status: GREEN_CASE_NOT_PASSED` (exit code 1 in facts).
  Reverting to baseline, re-recording red, and applying both viewport fixes then reaches `run_gates`.
- `ui step finalize` runs clean-`H` gates/evidence and seals canonical immutable
  `<evidence>/ui-v1/<scope>/<runId>/round-1/{packet.json,report.md,attachments/,evidence.json}` plus
  `current.json`. Packet has 4 verified ACs; strict manifest has both viewports, two dimensioned contract
  PNG artifacts and two axe attachments per AC; sealed contract-PNG artifacts have distinct
  desktop/mobile SHA-256 digests and IHDR dimensions (`1440x900` vs `390x844`). Packet external SHA-256
  equals final bytes, is not embedded in
  `packet.json`, and is present in `report.md`, run state metadata and `current.json`. State stays
  `pending_verifier` with `reviewOpinion/receipt: missing` and `modelIdentity/context/readOnly: unknown`.

## Local real Chromium + Playwright + axe-core E2E (not CI browser-installed)

- `tests/e2e-ui-flow/scenario-03-playwright.e2e.ts` uses `@playwright/test` 1.66.1 and `axe-core` 4.14.0
  installed in the isolated fixture with `npm install --prefer-offline --no-audit --no-fund
  --no-package-lock`, the real `src/evidence/playwright-reporter.ts`, and real Chromium projects `desktop`
  (`1440x900`) and `mobile` (`390x844`). It uses unconditional `it(...)` (no `skipIf`); the explicit
  config `e2e-playwright.vitest.config.ts` selects only that file while default `vitest.config.ts` runs
  only `*.test.ts`.
- Exercises all 4 ACs in real Chromium: baseline broken -> Stage 1 `record_red` (`real_red`, 8 Chromium
  cases fail cleanly/fast across both projects) -> implementation fixed -> Stage 1 `implement_slice`
  (8 Chromium cases pass) -> `run_gates` -> whitelist commit `H` -> `finalize` -> immutable `round-1`
  packet with 8 real `page.screenshot()` captures (desktop/mobile SHA-256 hashes and viewport dimensions
  distinct), 8 real `axe.run()` JSON attachments with empty `violations`, 5 passing gates, and external
  packet SHA-256.
- Real browser behavior for AC-2 across both `desktop` and `mobile`: click `#export-csv` while awaiting
  Playwright `download`, assert `download.suggestedFilename() === 'rows.csv'`, read the downloaded file
  bytes from `await download.path()`, and assert exact `id,amount\nA-2,20\nL-9,5\n`. Real browser behavior
  for AC-3 across both projects: click `#export-csv` on the comma/quote/newline fixture, read the actual
  downloaded `rows.csv`, and assert the independent RFC-4180 parser recovers
  `[['id','amount'], ['A,1','say "hi"\nnext']]`.
- Honest scope: this local Chromium E2E proves real browser/axe execution on this machine only; Ubuntu CI
  does not install browsers and skips this explicit config by default. It does **not** prove live VS Code
  1.151.x host capability; every `V` cell remains `BLOCKED` / `NOT_RUN`.

## Target-machine gap (`V`)

No VS Code 1.151.x chat opened the existing spec, ran the three-step natural-language flow, or displayed
per-AC evidence/risk/rollback. Reference: `p3-evidence.md` (`FAIL`), `p0-approval.md` (`FAIL`),
`p1-handoff.md` (`BLOCKED`), `p2-identity.md` (`BLOCKED`).
