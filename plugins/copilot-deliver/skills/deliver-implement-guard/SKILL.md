---
name: deliver-implement-guard
description: Implement features with outer AC acceptance tests, inner vertical-slice TDD, strict anti-cheat boundaries, and a 3-round circuit breaker.
---

# Guarded Implementation & Repair Loop

Use this skill after Stage 0 reports `clear` and the contract is frozen.

## Outer & Inner Loop
- **Branch from `HEAD`**: if still on `main`, create a new delivery branch from `HEAD` with `git switch -c feat/<slug>` or `git checkout -b feat/<slug>` (switching to an existing branch, passing a start-point, or restoring files is blocked by `preToolUse`).
- **Stage and iterate on new `tests/e2e/` tests**: create the new test file on disk first, then stage it with `git add <path>` (use `git add --dry-run <path>` to probe before creation); newly created `tests/e2e/` test files for the current delivery can be iteratively edited during development, while tests that already exist on the base ref remain unmodifiable and undeletable.
1. **Outer acceptance tests (`AC-1..N`)**: Write failing acceptance tests covering every `AC-N` requirement before changing production code. Confirm each test fails for the right behavioral reason, then record:
   `copilot-deliver checkpoint --run <runId> --stage 1 --status done --summary "<tests added>"`
2. **Inner vertical-slice TDD**: Implement one slice at a time (one failing test, minimal production code to pass, keep changes narrow). Do not batch speculative abstractions.
3. **Verification gate**: Run `copilot-deliver verify`, `copilot-deliver audit`, and `./scripts/verify.sh` after completing the slices.
4. **Checkpoint completion or failure**:
   - On green checks: `copilot-deliver checkpoint --run <runId> --stage 2 --status done --summary "<summary>"`
   - On failure: `copilot-deliver checkpoint --run <runId> --stage 2 --status failed --error "<output>" --spec <specPath>`
   - On frozen contract conflict: `copilot-deliver checkpoint --run <runId> --stage 2 --status contract_conflict --reason "<reason>" --spec <specPath>`

## Evidence Modes
- A `(ui)` acceptance criterion is proven by a Playwright test, a screenshot, and an axe accessibility check.
- A `(logic)` acceptance criterion is proven by a unit/component test written for the unit-test runner configured in `.copilot-deliver.json` (`evidence.unit`), whose full test title contains the token `AC-n`, plus the machine-readable report and the coverage report produced by the configured `evidence.unit.reportCommand`.
- The evidence mode belongs to the frozen spec: never change it, and never downgrade a `(ui)` criterion to `(logic)` to escape screenshots or axe checks.

4. **Evidence mode discipline**: a criterion that describes pure logic (parsing, escaping, rounding, validation) must be declared `logic` in the spec and covered by a unit test whose full title contains the `AC-n` token. Never let a pre-existing, unrelated test that happens to contain the same `AC-n` number stand in for the new behavior: the assertions of the new test must exercise the wording of that criterion.
5. **Single audit command**: run `copilot-deliver audit` (the one audit command; do not add a second, project-specific wrapper for the same check).

## Forbidden Mutations
- Never modify frozen specs (`docs/specs/**`), API schemas (`schemas/**`), or generated contract artifacts by hand.
- Never alter existing acceptance tests, weaken assertions, or add `.skip`, `.only`, or `.todo`.
- Never edit `.copilot-deliver.json`, `scripts/verify.sh`, `.github/**`, lint rules, or `tsconfig*.json` to make failing gates pass.
- Never read, log, or commit `.env*` files or secrets.

## 3-Round Circuit Breaker
- The `checkpoint` CLI tracks normalized SHA-256 error fingerprints across failed rounds.
- When the same normalized error repeats `maxRepairRounds` times (default **3**) or a `contract_conflict` occurs, `checkpoint` writes `BLOCKED.md` at the repo root and exits with code **`3`**.
- Stop immediately when exit code `3` is returned and surface `BLOCKED.md` for human review.
