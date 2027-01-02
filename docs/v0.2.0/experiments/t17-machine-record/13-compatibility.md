# Scenario 13 — Compatibility and other projects

- **A (automated isolated fixture): `PASS`** — 3/3 tests in `tests/e2e-ui-flow/scenarios-12-13.test.ts`:
  - `supports explicit legacy, pure logic delivery and mixed UI+logic evidence`
  - `degrades old manifests without digest/binding to unverified instead of pass`
  - `preserves legacy CLI commands, hook semantics, logs/checkpoint, --resume/--answer and mock driver`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P0
  `FAIL` (`p0-approval.md`), P1 `BLOCKED` (`p1-handoff.md`), P2 `BLOCKED` (`p2-identity.md`) and P3 `FAIL`
  (`p3-evidence.md`); legacy Local path and enterprise policy combinations on the host were not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-12-13.test.ts
# File: 5 passed (5); all 3 Scenario 13 cases passed
```

## Automated evidence

- Explicit legacy under State C: `ui next --spec` enters `stage0` with
  `result.kind: "legacy_unverified"`, `approvalSource: "none"`, `provenance: "legacy_unverified"`,
  `writeMode: "none"`, `facts.origin: "legacy_explicit"` and no `approvalRef`.
- Pure logic project: single `[logic] [sources: src/csv.ts]` AC runs `next` → Stage 0 clear →
  `prepare_tests` → real red → green implementation → `run_gates` reaching `pending_commit`/`commit`.
- Mixed UI+logic fixture: strict manifest verifies `AC-1` logic (real `src/export.mjs`, coverage
  `linesPct: 100` from real V8 inspector coverage) and `AC-2` UI (both `1440x900` and `390x844` viewports
  from real per-viewport TAP runs + rendered HTML audit + runtime PNG/axe artifacts) in the same sealed
  packet/round.
- Old standalone v1 manifest lacking spec digest/binding: `verifyStrictEvidenceRound` returns `ok: false`,
  `degraded: true`, `reasonCodes` includes `LEGACY_MANIFEST` — never a pass.
- Legacy CLI subprocess checks against the built `dist/bin/copilot-deliver.js`:
  `doctor --json` (3 modes incl. `vscode-ui`; exit 0/1 accepted), `audit --json` → exit 0 `ok:true`,
  `verify --json` → exit 0 `ok:true`, `evidence --spec ... --json` → JSON manifest and exit matches
  `ok`, `logs --json` → exit 0, `checkpoint --stage 0 --status clear --json` → exit 0 + checkpoint file,
  `hook-stop --json` → exit 0 `ok:true`, `hook-pre-tool` read allow exit 0 / protected write deny exit 2,
  `watch --once --specs-dir <empty> --driver mock --json` → exit 0 `ok:true` empty processed,
  `run --driver mock --dry-run --json` → exit 0 `ok:true status:"succeeded"`,
  `run --resume <id> --answer "Use CSV" --driver mock --dry-run --json` → exit 0 and persisted
  `resolvedAnswers[0].answer === "Use CSV"`, missing resume → exit 1 with `Run state not found`,
  `--version` → semver.

## Target-machine gap (`V`)

No live VS Code legacy Local path, unavailable version, enterprise policy combination, or real Runner
handoff was exercised. Fixtures prove program branches only. Reference: `p0-approval.md` (`FAIL`),
`p1-handoff.md` (`BLOCKED`), `p2-identity.md` (`BLOCKED`), `p3-evidence.md` (`FAIL`).
