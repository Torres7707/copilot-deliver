# Scenario 8 — Unprovable approval source (P0 FAIL)

- **A (automated isolated fixture): `PASS`** — 2/2 tests in `tests/e2e-ui-flow/scenarios-07-08.test.ts`:
  - `refuses handwritten/fake approvals, reused challenges, wrong dirs, symlink races and draft-to-approval conversion`
  - `State A read-only adopt blocks missing in B/worktree or SHA mismatch without write; State B refuses all downgrade; State C explicit only`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. P0 is `FAIL`
  (`docs/v0.2.0/experiments/p0-approval.md`); no live human approval, handoff-generated message, auto-reply,
  hook timeout or ordinary auth flow was observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-07-08.test.ts
# File: 5 passed (5); both Scenario 8 cases passed
```

## Automated evidence

- `evaluateApprovalSource({})` is explicit `no_decision`/`APPROVAL_SOURCE_UNVERIFIED`. Handwritten approval,
  fake event, `autoApprove`, `trusted_event`+`sign`, reused draft challenge, camel-case `Approved`, and
  verdict/success claims all throw `UNTRUSTED_APPROVAL` exit 2 and `hasApprovalClaim` is true.
- `ui draft create` returns `awaiting_approval`, `approvalSource: "none"`, `unverified_draft`,
  `writeMode: "draft_only"`, nextAction null; target `docs/specs/new-e2e.md` is absent; ignored draft file
  exists. No public `approve` step exists (`POLICY_FORBIDDEN_ACTION` exit 2). State A selects only the
  pinned registry spec, never the draft target; wrong create/adopt directories (outside `docs/specs/`,
  `..` escape) are refused with `POLICY_INVALID_TARGET` exit 2.
- Worktree-planted `trusted-specs.json` pointing at another spec is ignored; the pinned `B` registry is
  used (`specPath` remains the registered spec, `provenance: verified_registry`).
- Path race: replacing the worktree spec with a symlink to matching bytes is refused exit 2; symlink stays
  intact (no read/write/copy).
- State A read-only adopt:
  - missing worktree file → refused exit 2; file still absent (no copy from `B`);
  - missing at `B` (registry entry kept, worktree has bytes) → refused exit 2; worktree file untouched;
  - worktree SHA mismatch → refused exit 2 with `SHA_MISMATCH`; tampered bytes untouched; no run state
    directory created.
- State B (policy present but invalid/unverifiable, no worktree entry): `next` and `next --spec` both
  refuse exit 2 (`TRUST_ANCHOR_MISMATCH`/`POLICY_REFUSED`); no run state created.
- State C (fixed policy path confirmed absent via DI reader): no-spec `next` refuses `NO_CANDIDATE` exit 2;
  explicit `--spec` enters `stage0` with `result: legacy_unverified`, `approvalSource: none`,
  `provenance: legacy_unverified`, `writeMode: none`, no `approvalRef`.
- All approval-source checks used the internal DI seam only; no env var or CLI flag selects it.

## Target-machine gap (`V`)

The real VS Code 1.151.1 experiment already established P0 `FAIL` (no human-only event; forged stdin,
same-UID writes, handoff/auto-reply indistinguishability). T17 did not rerun live VS Code. Reference:
`p0-approval.md` (`FAIL`).
