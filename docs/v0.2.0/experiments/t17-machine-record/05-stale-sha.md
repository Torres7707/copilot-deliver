# Scenario 5 — Stale SHA invalidation

- **A (automated isolated fixture): `PASS`** — 2/2 tests in `tests/e2e-ui-flow/scenarios-04-06.test.ts`:
  - `spec edit, post-commit amend, new HEAD and attachment replace each persist stale via finalize`
  - `§5.4 State B baseline move persists stale with exit 2; restoring the ref stays stale; ui report is pure read-only`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P3
  `FAIL` (`p3-evidence.md`) and P2 `BLOCKED` (`p2-identity.md`); reopened-chat behavior was not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-04-06.test.ts
# File: 4 passed (4); both Scenario 5 cases passed
```

## Automated evidence

- Starting from a real sealed `pending_verifier` round (strict v2 report, attachments, packet), each
  mutation separately triggers `finalize` stale refusal (`STALE`, exit 2, `details.persisted: true`) and
  persists `phase: "stale"`, `status: "failed"`, non-empty `invalidation[]`:
  1. worktree spec byte edit;
  2. post-commit amend (commit SHA changes);
  3. new HEAD commit after seal;
  4. attachment bytes replacement inside the sealed round directory (packet attachments mismatch).
- Old report relabel: with a no-op trusted report command and an expired report already present,
  production finalize returns `phase: "repair"`, no packet, and findings include stale/archive/integrity;
  state stays `repair` (no packet sealed).
- §5.4 State B: a `pending_verifier` trusted run with `baseRef: refs/remotes/origin/main` pinned to
  `reviewedCommit`; advancing `origin/main` makes locked `ui next` persist `stale` (review deleted,
  `receiptRefs: []`, `expectedHead` deleted, invalidation recorded) and refuse with `POLICY_REFUSED`
  exit 2. Restoring the ref makes the next call refuse with `ACTIVE_RUN` exit 2 while phase remains
  `stale`, rev and invalidation unchanged, receipts still empty — no reuse.
- Pure read-only `ui report`: after spec-byte drift, `report` returns a valid non-success envelope, the
  entire repository snapshot (excluding `.git`) and run state file bytes are identical before/after.
  Restoring spec bytes yields `pending_verifier` with `facts.invalidation: []`; state bytes still original
  — restored drift was never remembered.

## Target-machine gap (`V`)

No VS Code reopened chat displayed invalidation explanations or rejected a late card for an old round.
Reference: `p3-evidence.md` (`FAIL`), `p2-identity.md` (`BLOCKED`).
