# Scenario 11 — Unverifiable model identity (P2 BLOCKED)

- **A (automated isolated fixture): `PASS`** — 1/1 test in `tests/e2e-ui-flow/scenarios-09-11.test.ts`:
  - `never yields independent_pass from self-report, missing sides, aliases/Auto, same chat, writable tool or digest mismatch`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. P2 is `BLOCKED`
  (`docs/v0.2.0/experiments/p2-identity.md`): no real reviewer session, host event binding, or read-only
  tool observation exists on the target machine.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-09-11.test.ts
# File: 5 passed (5); Scenario 11 case passed
```

## Automated evidence

- `P2_IDENTITY_DECISION === "BLOCKED"`; even a schema-valid bounded receipt throws
  `INDEPENDENT_PASS_DISABLED` at `resolveReviewFromReceipt`; no receipt returns only
  `NO_RECEIPT_REVIEW_DIMENSIONS` (`deterministic: pass`, `reviewOpinion/receipt: missing`,
  `modelIdentity/context/readOnly: unknown`, `overall: pending`).
- Reserved validator rejects: missing implementer side (`[]`), missing reviewer side (`""`), missing
  verdict/body, bare-alias punctuation (`alias?`), `Auto`, `Fusion`, dynamic routing, same chat
  (`SAME_CHAT`), same model (`SAME_MODEL`), non-fresh/forked context, read-only false or before/after
  differ (`READONLY_VIOLATION`), packet digest mismatch, wrong commit, wrong round (`RECEIPT_INVALID`).
- Self-reported/chat opinions (`"APPROVE"` with model, reviewOpinion/overall claims, same-chat text) are
  always classified as `repair_input` → `request_repair`; review stays pending and `independentPassEnabled`
  false. `assertNoIndependentPass({kind:"independent_pass",success:true})` throws.
- Writable-tool snapshot evidence: modifying a worktree file makes comparison unequal and lists the
  changed path, but `readOnly` remains `unknown`; `resolveReadOnlyFromSnapshots` returns `unknown` even
  with forged `{verified: true}` arguments.
- Sealed persisted state remains `pending_verifier` with `reviewOpinion: missing`,
  `modelIdentity/context/readOnly: unknown`, `receipt: missing`, `overall: pending`; `ui report` returns
  the same `facts.review` and `result.success: false`.
- `ui step` rejects every verifier verdict/forbidden payload (`verdict`, `reviewOpinion`, `receipt`,
  `overall`, `independentPass`, `reviewedUnverified`, `approved`, `model`, `success`, `commitSha`, `path`,
  `shell`) with `POLICY_FORBIDDEN_FIELD` exit 2; state bytes remain unchanged.

## Target-machine gap (`V`)

Actual observable model identity, read-only tool permissions, and persisted receipt behavior on VS Code
1.151.x are unverified; P2 stays `BLOCKED`. Reference: `p2-identity.md` (`BLOCKED`), `p1-handoff.md`
(`BLOCKED`).
