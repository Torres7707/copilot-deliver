# Scenario 6 — Recovery and idempotency

- **A (automated isolated fixture): `PASS`** — 3/3 tests in `tests/e2e-ui-flow/scenarios-06-recovery.test.ts`:
  - `replays Stage 0 answer and post-red ops without duplicates; mismatched input is refused`
  - `recovers pre/post-commit, mid-finalize and pre/post-handoff interruptions without repeating side effects`
  - `stops on contract conflict, lock conflict and exhausted repair breakers with BLOCKED.md and exit 3`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P1
  `BLOCKED` (`p1-handoff.md`), P2 `BLOCKED` (`p2-identity.md`) and P0 `FAIL` (`p0-approval.md`); live
  chat close/reopen and auth-denial flows were not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-06-recovery.test.ts
# 3 passed (3)
```

## Automated evidence

- Stage 0 clarification → `answer_clarification`: same `opId` + same input returns `IDEMPOTENT_REPLAY`,
  same rev, state unchanged; same `opId` + different answer throws `OP_INPUT_MISMATCH` exit 2.
- Post-red: same `record_red` op replays (`IDEMPOTENT_REPLAY`), one binding remains, rev unchanged; changed
  input on the same op is refused exit 2.
- Pre-commit: a pending op journal applies the commit once with `IDEMPOTENT_REPLAY`; replaying the same op
  keeps HEAD and yields exactly one commit in `startHead..HEAD`.
- Post-commit: state already advanced with a pending op; re-calling the step returns recovered
  `IDEMPOTENT_REPLAY` at the existing rev without a duplicate commit.
- Mid-finalize: pending finalize op + already sealed state; step returns recovered `IDEMPOTENT_REPLAY`,
  packet bytes identical, only `current.json` + `round-1` exist (no `round-2`).
- Pre/post-handoff: pending op applies once (`IDEMPOTENT_REPLAY`), card params/facts returned transiently
  with `cardShown: false`; replay returns identical facts at same rev; state file contains neither model id
  nor prompt.
- Contract conflict: `stage0_verdict contract_conflict` writes `BLOCKED.md` and returns `blocked`, exit 3.
  Lock conflict: active lock causes `LOCK_CONFLICT` exit 2. Repair breaker: same error ×3 → `blocked`,
  `CIRCUIT_BREAKER_TRIPPED`, exit 3, `BLOCKED.md` contains `max-repair-rounds`, subsequent `next`
  refuses `REPAIR_BUDGET_EXHAUSTED` exit 3.

## Target-machine gap (`V`)

No live VS Code chat was closed/reopened or auth-denied/resumed; the user-visible continue point was not
observed. Reference: `p1-handoff.md` (`BLOCKED`), `p2-identity.md` (`BLOCKED`), `p0-approval.md` (`FAIL`).
