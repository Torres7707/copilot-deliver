# T17 — 13-scenario acceptance record (automated fixtures + honest target-machine gaps)

Recorded: 2027-01-02 (Asia/Shanghai) on this local machine.

## Machine and code under test

| Item | Value |
| --- | --- |
| OS / kernel | macOS 27.0.1 (build 26A434), Darwin 27.0.0 arm64 |
| Node.js | v26.15.0 |
| pnpm | 12.29.0 |
| git | 2.35.3 |
| Repository | `copilot-deliver` 0.1.2, worktree `v02-h-t17` |
| Base commit | `8808441b24f3807751b448c469a9cee607da8e4f` (merge of PR #35 final head `4e4a7286a17bf4f63acf9b64cb957c6232e45852`, strict exact `viewport`/`projectName` binding matching and bound non-passing-case precedence; includes `d49596c1` with PR #34 BR1–BR3/NB6 and supersedes the initial `918b952d` fix) |
| T17 changes | `tests/e2e-ui-flow/**` + `docs/v0.2.0/experiments/t17-machine-record/**` only (committed on `Torres7707/v02-h-t17`) |
| VS Code target | desktop 1.151.x required for `V`; **no live VS Code 1.151.x session was run for T17** |

No external checkout, demo repo, tutorial site, VS Code profile, or user global setting was touched. Every automated fixture created isolated temporary Git repositories and cleaned them in `afterEach`.

## Summary matrix

`A` = isolated automated fixture (this machine, real Git repos + built CLI where CLI behavior is asserted).
`V` = target-machine VS Code 1.151.x manual UI acceptance. `V` was **not run** for any row; every row is
gated by the corresponding feasibility decision (`P0 FAIL`, `P1 BLOCKED`, `P2 BLOCKED`, `P3 FAIL`).

| # | Scenario | A status | A tests | A evidence file | V status | V gate reference |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Fresh init | PASS | 2/2 | `tests/e2e-ui-flow/scenarios-01-03.test.ts` | BLOCKED | P0 `FAIL` (`p0-approval.md`), P1 `BLOCKED` (`p1-handoff.md`), P2 `BLOCKED` (`p2-identity.md`) |
| 2 | 0.1.2 upgrade | PASS | 1/1 | `tests/e2e-ui-flow/scenarios-01-03.test.ts` | BLOCKED | P0 `FAIL`, P1 `BLOCKED` |
| 3 | Demo order export | PASS | 1/1 | `tests/e2e-ui-flow/scenarios-01-03.test.ts` | BLOCKED | P3 `FAIL` (`p3-evidence.md`), P0 `FAIL`, P1 `BLOCKED`, P2 `BLOCKED` |
| 4 | Cheats / false green | PASS | 2/2 | `tests/e2e-ui-flow/scenarios-04-06.test.ts` | BLOCKED | P3 `FAIL`, P2 `BLOCKED` |
| 5 | Stale SHA | PASS | 2/2 | `tests/e2e-ui-flow/scenarios-04-06.test.ts` | BLOCKED | P3 `FAIL`, P2 `BLOCKED` |
| 6 | Recovery / idempotency | PASS | 3/3 | `tests/e2e-ui-flow/scenarios-06-recovery.test.ts` | BLOCKED | P1 `BLOCKED`, P2 `BLOCKED`, P0 `FAIL` |
| 7 | No/multiple specs, branch/scope/lock | PASS | 3/3 | `tests/e2e-ui-flow/scenarios-07-08.test.ts` | BLOCKED | P1 `BLOCKED`, P2 `BLOCKED` |
| 8 | Unprovable approval source (P0) | PASS | 2/2 | `tests/e2e-ui-flow/scenarios-07-08.test.ts` | BLOCKED | P0 `FAIL` |
| 9 | Native card (P1) | PASS | 2/2 | `tests/e2e-ui-flow/scenarios-09-11.test.ts` | BLOCKED | P1 `BLOCKED`, P2 `BLOCKED` |
| 10 | No button / no second model | PASS | 2/2 | `tests/e2e-ui-flow/scenarios-09-11.test.ts` | BLOCKED | P1 `BLOCKED`, P2 `BLOCKED` |
| 11 | Unverifiable model identity (P2) | PASS | 1/1 | `tests/e2e-ui-flow/scenarios-09-11.test.ts` | BLOCKED | P2 `BLOCKED` |
| 12 | Repair / re-verify | PASS | 2/2 | `tests/e2e-ui-flow/scenarios-12-13.test.ts` | BLOCKED | P3 `FAIL`, P1 `BLOCKED`, P2 `BLOCKED` |
| 13 | Compatibility / other projects | PASS | 3/3 | `tests/e2e-ui-flow/scenarios-12-13.test.ts` | BLOCKED | P0 `FAIL`, P1 `BLOCKED`, P2 `BLOCKED`, P3 `FAIL` |

Automated total: **26 tests across 6 Vitest files (all passed, 0 failed, 0 skipped)**.

## Exact commands and observed outputs

Run from `/Users/torreswang/orca/workspaces/copilot-deliver/v02-h-t17`:

```sh
pnpm typecheck        # tsc --noEmit -> exit 0
pnpm lint             # eslint src tests scripts -> exit 0
pnpm build            # tsc -p tsconfig.build.json -> exit 0; dist/bin/copilot-deliver.js built
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/
# Test Files  6 passed (6)
#      Tests  26 passed (26)
#   Start at  21:06:04
#   Duration  78.42s
pnpm test             # full repository suite; see "Final verification" below (0 failed, 0 skipped)
```

Per-file observed runs (all with `pnpm exec vitest run --maxWorkers=1 <file>`):

| File | Tests | Result |
| --- | --- | --- |
| `tests/e2e-ui-flow/scenarios-01-03.test.ts` | 4 (S1: 2, S2: 1, S3: 1) | passed |
| `tests/e2e-ui-flow/scenarios-04-06.test.ts` | 4 (S4: 2, S5: 2) | passed |
| `tests/e2e-ui-flow/scenarios-06-recovery.test.ts` | 3 (S6: 3) | passed |
| `tests/e2e-ui-flow/scenarios-07-08.test.ts` | 5 (S7: 3, S8: 2) | passed |
| `tests/e2e-ui-flow/scenarios-09-11.test.ts` | 5 (S9: 2, S10: 2, S11: 1) | passed |
| `tests/e2e-ui-flow/scenarios-12-13.test.ts` | 5 (S12: 2, S13: 3) | passed |

Final verification (recorded after the last automated-test edit, on base `8808441b`):

```text
pnpm typecheck -> exit 0 (tsc --noEmit)
pnpm lint -> exit 0 (eslint src tests scripts)
pnpm build -> exit 0 (tsc -p tsconfig.build.json; dist/bin/copilot-deliver.js built)
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/ ->
  Test Files  6 passed (6)
       Tests  26 passed (26)
    Start at  21:06:04
    Duration  78.42s
pnpm test ->
  Test Files  114 passed (114)
       Tests  1165 passed (1165)
    Start at  21:07:23
    Duration  84.03s
  (0 failed, 0 skipped)
```

## `A` vs `V` — what this record actually proves

- **`A` (all 13 rows PASS)** proves only the isolated program branches in real temporary Git repositories
  and built CLI subprocesses: init/upgrade/rollback file behavior, UI transition table, schema/gate/evidence
  code paths, scope/lock composition, watcher lock skip, handoff parameter generation, receipt rejection,
  repair breaker, and legacy command dispatch.
- **`V` (all rows BLOCKED / NOT_RUN)** proves **nothing** about host capability. Simulated fixtures are not
  live VS Code 1.151.x execution. No native card was rendered or confirmed, no host event provenance was
  observed, no real model identity/receipt was captured, and no real read-only tool configuration was
  verified. The four feasibility records remain decisive:
  - P0 approval source — **FAIL** (`docs/v0.2.0/experiments/p0-approval.md`): draft-only, no public
    approve/write path; §5.2 State A read-only adopt; State B refuses all downgrade (exit 2); State C
    explicit `legacy_unverified` only.
  - P1 native card — **BLOCKED** (`docs/v0.2.0/experiments/p1-handoff.md`): native card stays closed;
    manual fresh-chat fallback only.
  - P2 identity/receipt — **BLOCKED** (`docs/v0.2.0/experiments/p2-identity.md`): persisted state remains
    `pending_verifier` with `modelIdentity/context/readOnly: "unknown"` and
    `reviewOpinion/receipt: "missing"`; `independent_pass` is unreachable.
  - P3 evidence binding — **FAIL** (`docs/v0.2.0/experiments/p3-evidence.md`): the old evidence chain's
    failures are reproduced in Scenario 4; release is blocked on that legacy chain.

## Release-gate note (honest)

**Do not read the 13 automated PASS rows as release acceptance.** The release gate stays closed:

1. P0 is `FAIL` — trusted human approval is unprovable on the target host; creation is closed to
   read-only State A adopt or explicit State C `legacy_unverified`.
2. P1 is `BLOCKED` — native handoff card remains disabled; manual fresh chat is the only path.
3. P2 is `BLOCKED` — no verified model identity or bounded receipt; `independent_pass` and
   `reviewed_unverified` remain unreachable; `pending_verifier` is the only terminal review state.
4. P3 is `FAIL` — the legacy evidence chain cannot be trusted for release; strict v2 binding is required
   and old manifests degrade to unverified.

Release still needs the target-machine VS Code 1.151.x manual records (all `V` cells), and each gate must
be re-proven on the tested machine/version combination before any capability claim.

## Source defects / observations (status against base `8808441b`)

1. **`src/ui/stage1-green.ts` — `verifySliceGreen` multi-binding gap: FIXED in base `8808441b`
   (PR #35 final head `4e4a7286`, superseding the initial `918b952d` fix).**
   The pre-fix verifier selected `matches.find((item) => item.status === 'passed')` — the first passed
   case for an AC — instead of matching each binding by file/case/testId. With dual-viewport UI runs
   (two cases per AC), the second binding compared against the first case and returned
   `GREEN_CASE_MISMATCH`, sending a valid green slice back to `repair`. The final PR #35 head
   `4e4a7286` (`fix(stage1): enforce strict binding matches and case-failure precedence`) requires exact
   `viewport` and `projectName` matches whenever a binding sets them, requires every bound case to pass,
   and classifies bound non-passing cases (`GREEN_CASE_NOT_PASSED`) before the command-level
   `GREEN_COMMAND_FAILED` fallback. Scenario 3's fixture emits real dual-viewport (`desktop` `1440x900` +
   `mobile` `390x844`) cases during Stage 1 red, Stage 1 green and gate/finalize; the earlier
   single-viewport Stage 1 workaround is removed. No live VS Code execution is claimed by this fix: every
   `V` cell remains `BLOCKED` / `NOT_RUN`.
2. **`doctor` has no `--mode ui` CLI flag (still accurate at `8808441b`).**
   `src/cli/index-commands-audit.ts` registers only `--cwd` and `--json`; UI readiness is available as
   `modes[id="vscode-ui"]` in the doctor JSON report and via `runUiPreflight`. Scenario 1 asserts the ready
   `vscode-ui` mode (with missing `code`/`copilot` CLIs) and `runUiPreflight`, not a nonexistent flag.

## Per-scenario records

- [`01-fresh-init.md`](./01-fresh-init.md)
- [`02-upgrade.md`](./02-upgrade.md)
- [`03-demo-order-export.md`](./03-demo-order-export.md)
- [`04-cheats.md`](./04-cheats.md)
- [`05-stale-sha.md`](./05-stale-sha.md)
- [`06-recovery.md`](./06-recovery.md)
- [`07-selection-scope.md`](./07-selection-scope.md)
- [`08-approval-source.md`](./08-approval-source.md)
- [`09-native-card.md`](./09-native-card.md)
- [`10-no-second-model.md`](./10-no-second-model.md)
- [`11-identity.md`](./11-identity.md)
- [`12-repair.md`](./12-repair.md)
- [`13-compat-other-projects.md`](./13-compat-other-projects.md)
