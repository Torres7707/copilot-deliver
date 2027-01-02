# Scenario 3 — Demo order export (isolated snapshot fixture)

- **A (automated isolated fixture): `PASS`** — 1/1 test in `tests/e2e-ui-flow/scenarios-01-03.test.ts`:
  - `State A read-only adopts the registered spec, runs red->green, whitelist commit H and seals immutable round-1 with external digest`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P3
  `FAIL` (`p3-evidence.md`), P0 `FAIL` (`p0-approval.md`), P1 `BLOCKED` (`p1-handoff.md`) and P2
  `BLOCKED` (`p2-identity.md`). No external demo repo or tutorial site was touched; the fixture is an
  isolated temporary Git repository constructed inside the test.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-01-03.test.ts
# File: 4 passed (4); Scenario 3 case passed (~6.5s)
```

## Automated evidence

- Isolated fixture baseline `B` has the order-export spec, governance registry SHA-256, config with dual
  viewports + axe + trusted report command, baseline implementation, report producer, screenshots and axe
  fixtures.
- State A policy (internal DI reader) pins `B` from `refs/remotes/origin/main`. `ui next` returns
  `stage0` with `trust { approvalSource: "trusted_registry", provenance: "verified_registry",
  writeMode: "none", independentPassEnabled: false }`, `reasonCode: TRUSTED_SPEC_REGISTERED`.
- **Read-only adopt:** before/after spec bytes, inode, mode, `nlink === 1`, and `docs/specs/` listing are
  identical; regular file at `B` and worktree both hash to registry SHA; no write/copy occurs.
- Stage 0 clear enters Stage 1 on `main`; `prepare_tests` creates `deliver/order-export` exactly once from
  baseline `HEAD`. The Stage 1 report emitted by the fixture already carries real dual-viewport cases:
  8 tests (4 ACs × `desktop` `1440x900` + `mobile` `390x844`), all failed. `record_red` reports
  `real_red` against all 4 ACs (summary/local additions/filter, CSV header/order, comma/quote/newline
  escaping, empty/loading/403/500 states) across both viewports; `implement_slice` then runs the same
  8 dual-viewport cases all passing and the strict `verifySliceGreen` (base `8808441b`, PR #35 final head
  `4e4a7286`) accepts every bound case, reaching `run_gates`; `run_gates` reaches `pending_commit`;
  whitelist `commit` produces `H` whose parent is `B` and whose changed paths are only
  `src/order-export.mjs` + the acceptance test (spec unchanged).
- `ui step finalize` runs clean-`H` gates/evidence and seals canonical immutable
  `<evidence>/ui-v1/<scope>/<runId>/round-1/{packet.json,report.md,attachments/,evidence.json}` plus
  `current.json`.
- `packet.json` carries 4 verified ACs with test file/case/assertion bindings and gate entries; the
  strict manifest records both required viewports (`1440x900`, `390x844`), two screenshots and two axe
  attachments per AC; `attachments/` has ≥16 hashed entries matching the packet.
- Packet external SHA-256 equals SHA-256 of final bytes on disk, is not embedded in `packet.json`, and is
  present in `report.md`, run state metadata and `current.json`. State stays `pending_verifier` with
  `reviewOpinion/receipt: missing` and `modelIdentity/context/readOnly: unknown`.
- Base `8808441b` (PR #35 final head `4e4a7286`) fixes `verifySliceGreen` to require strict exact
  `viewport`/`projectName` matches for every binding per AC, require every bound case to pass, and prefer
  bound non-passing-case classification over the command-level failure fallback; the earlier
  single-viewport Stage 1 workaround is gone, so Stage 1 red, Stage 1 green and gate/finalize all
  exercise the same real dual-viewport report. See README defect status; no live VS Code execution is
  claimed.

## Target-machine gap (`V`)

No VS Code 1.151.x chat opened the existing spec, ran the three-step natural-language flow, or displayed
per-AC evidence/risk/rollback. The automated fixture proves only the local program/evidence branches.
Reference: `p3-evidence.md` (`FAIL`), `p0-approval.md` (`FAIL`), `p1-handoff.md` (`BLOCKED`),
`p2-identity.md` (`BLOCKED`).
