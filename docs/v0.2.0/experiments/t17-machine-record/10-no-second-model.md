# Scenario 10 — No button or no second model

- **A (automated isolated fixture): `PASS`** — 2/2 tests in `tests/e2e-ui-flow/scenarios-09-11.test.ts`:
  - `never auto-subagents or self-reviews; missing preference asks once without writing prefs`
  - `keeps the sealed packet, deterministic report and pending_verifier with no card when there is no second model`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P1
  `BLOCKED` (`p1-handoff.md`) and P2 `BLOCKED` (`p2-identity.md`); Autopilot/policy-limit/model-removed
  behavior in a live VS Code chat was not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-09-11.test.ts
# File: 5 passed (5); both Scenario 10 cases passed
```

## Automated evidence

- Distinct-model preference produces transient params with `delivery: {sent:false, autoSend:false}`;
  fallback action explicitly says to open a New Chat, not use a subagent, and not switch models inside
  the implementer chat.
- Same-model preference is `same_model` with no card params, no fallback, and review dimensions remain
  `NO_RECEIPT_REVIEW_DIMENSIONS` (unknown/missing, overall pending). Same-chat option is
  `same_chat_second_opinion` with no card, never a review or success result.
- Missing preference: repeated calls both return ask-once metadata
  (`{kind:"ask_once", prompt:"handoff.missingPref", options:["local_model_picker"]}`), null card/fallback,
  and no `.copilot-deliver/ui-prefs.json` is created under the isolated HOME.
- No-button (`platformDenial: "no_button"`) suppresses card params and keeps manual fresh-chat fallback.
- With no second model (`Vendor-A/Model-1` equals implementer): no card, no fallback, sealed packet remains
  intact and review stays pending. `ui step prepare_handoff` with no preference still keeps
  `pending_verifier`, leaves packet bytes and `receiptRefs` unchanged, asks once, and shows no card, while
  `round-1/packet.json` and `report.md` remain present (report lists `AC-2 [ui] verified` and gate `pass`
  lines; external packet SHA is present). No duplicate packet/round is produced.

## Target-machine gap (`V`)

Autopilot, policy limits, removed models, and manual switching in a real 1.151.x chat remain unproven.
Reference: `p1-handoff.md` (`BLOCKED`), `p2-identity.md` (`BLOCKED`).
