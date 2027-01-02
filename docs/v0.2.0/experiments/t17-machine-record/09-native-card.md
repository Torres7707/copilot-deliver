# Scenario 9 — Native card (P1 BLOCKED)

- **A (automated isolated fixture): `PASS`** — 2/2 tests in `tests/e2e-ui-flow/scenarios-09-11.test.ts`:
  - `builds transient post-seal card params with model/H/round/packet/SHA, never inside packet.json, and keeps card hidden`
  - `suppresses card params for missing/ambiguous/compound/empty-catalog/same-model preferences and platform denials`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. P1 is `BLOCKED`
  (`docs/v0.2.0/experiments/p1-handoff.md`): native card toggle/render/confirm/refuse targets and
  immediate-send behavior were not exercised on 1.151.x.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-09-11.test.ts
# File: 5 passed (5) (S9 = 2, S10 = 2, S11 = 1); both Scenario 9 cases passed
```

## Automated evidence

- After sealing a strict round, `ui step prepare_handoff` with an isolated temp HOME preference for
  `deliver-verifier` + `Vendor-B/Model-2` returns transient `cardParams` with exactly
  `{label, agent, model, prompt}` (no `send` key): label `只读复核 · B`, agent `deliver-verifier`, concrete
  model, prompt containing run ID, `Round: 1`, commit `H`, canonical packet relative path and external
  packet SHA-256, plus read-only/source-only instructions.
- P1 `BLOCKED` truth: `P1_HANDOFF_DECISION === "BLOCKED"`, `isNativeHandoffCardAvailable` false even with
  forged flags, API metadata `nativeCardEnabled: false` / `manualFreshChat: true`; `nativeCard` is
  `{cardShown: false, sent: false, status: "disabled_p1_blocked"}`, `delivery` never sends, and fallback is
  `manual_fresh_chat` naming the distinct model.
- Sealed `packet.json` bytes are unchanged; neither packet nor persisted state contains model id,
  `Read-only review request`, `cardParams` or handoff payload. Persisted review remains
  `unknown`/`missing` with `overall: pending`.
- Card params are suppressed (`cardParams: null`, `cardShown: false`) for: missing preference
  (`HANDOFF_PREFS_MISSING`, ask-once metadata), omitted model, empty catalog (`candidates: []`),
  ambiguous candidate list, compound/multi-candidate list, dynamic models (`Auto`, `Fusion`,
  `dynamic routing`, wildcard, whitespace), and same model as implementer (`SAME_MODEL`).
- Platform denials `no_button`, `policy_denied`, `tool_denied`, `model_removed` suppress card params and
  degrade to `manual_fresh_chat`; forged `nativeCardEnabled`/`p1Decision: PASS` cannot show the card.
- Defect status in README: the multi-viewport Stage 1 green binding gap was fixed in base `8808441b`
  (PR #35 final head `4e4a7286`, strict exact `viewport`/`projectName` matching and bound
  non-passing-case precedence); Scenario 3 exercises dual-viewport cases through Stage 1 red, Stage 1
  green and gate/finalize.

## Target-machine gap (`V`)

No VS Code 1.151.x card was shown, toggled, confirmed, refused, or recorded. Static findings from P1 are
not host proof. Reference: `p1-handoff.md` (`BLOCKED`), `p2-identity.md` (`BLOCKED`).
