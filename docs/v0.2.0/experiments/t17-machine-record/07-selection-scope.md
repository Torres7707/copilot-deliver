# Scenario 7 — No/multiple specs, branch, scope and lock

- **A (automated isolated fixture): `PASS`** — 4/4 tests in `tests/e2e-ui-flow/scenarios-07-08.test.ts`:
  - `never mis-selects template or draft files, and asks once with MULTIPLE_CANDIDATES`
  - `creates the delivery branch once from the baseline only after Stage 0 clear and replays without a duplicate`
  - `isolates one worktree across a branch switch: changed scope, no run reuse, refused step and shared lock`
  - `shares the fixed gitDir lock across projects in one worktree, keeps scopes/runs isolated, and watch skips UI-locked worktrees`
- **V (target-machine VS Code 1.151.x manual UI): `BLOCKED`** — manual UI run **NOT_RUN**. Gated by P1
  `BLOCKED` (`p1-handoff.md`) and P2 `BLOCKED` (`p2-identity.md`); multi-root/two-chat/takeover behavior
  on the real host was not observed.

## Command run / observed

```sh
pnpm exec vitest run --maxWorkers=1 tests/e2e-ui-flow/scenarios-07-08.test.ts
# File: 6 passed (6) (S7 = 4, S8 = 2); all Scenario 7 cases passed
```

## Automated evidence

- State C repository with `docs/specs/_template.md` and a created draft under ignored drafts: no-spec
  `next` returns `NO_CANDIDATE` (exit 2); draft is `awaiting_approval`/`draft_only`, never selected by
  auto-resolution, `next --spec docs/specs/new-e2e.md` refuses `SPEC_NOT_REGISTERED` (exit 2); fresh draft
  loads valid then expires (`DRAFT_EXPIRED`) at future time; no run state is written by candidate lookup.
- Two-candidate resolver: `next` asks once (`resolver` called once), throws `MULTIPLE_CANDIDATES` with
  exit 0 and two choices containing both spec paths; `.copilot-deliver/state/ui-v1` draft snapshot is
  byte-identical before/after (no guessing, no run created).
- Trusted State A run: no delivery branch before Stage 0; Stage 0 clear leaves `main`; `prepare_tests`
  creates `deliver/order-export` at baseline `HEAD` once; replaying the same op returns
  `IDEMPOTENT_REPLAY` and still exactly one `deliver/*` branch.
- **Same-worktree cross-branch scope/binding:** started `runIdMain` on `main` (captured `worktreeKeyMain`,
  `scopeMain`, `runIdMain`, Stage 0 cleared) and switched the **same Git worktree** to
  `feature/other` (`git checkout -q -b feature/other`). `resolveWorktreeScope` kept the same
  `worktreeKey` while `scopeOther !== scopeMain` because `branchRef` changed. `ui report` without
  `--run` on `feature/other` returned `NO_CANDIDATE` exit 2 (did not reuse `runIdMain`);
  `ui step prepare_tests` referencing `runIdMain` was refused with `UiProtocolError` `SCOPE_MISMATCH`
  exit 2 and left `runIdMain`'s state file under `scopeMain` byte-identical. Holding the fixed
  `<realGitDir>/copilot-deliver/ui-v1/worktree.lock` acquired on `scopeMain` blocked `ui next` on
  `feature/other` with `LOCK_CONFLICT` exit 2. After release, `ui next` created a distinct
  `runIdOther` in `scopeOther` and `ui report` on `feature/other` returned that new run, not
  `runIdMain`; switching back to `main` resolved `runIdMain` under `scopeMain` in phase `stage1` with its
  state file still byte-identical.
- Multi-project in one Git worktree (`apps/a`, `apps/b`): different `worktreeKey`/`scope`, same fixed
  lock path `<repo>/.git/copilot-deliver/ui-v1/worktree.lock`; lock held under custom stateDir A blocks
  project B with `LOCK_CONFLICT` exit 2; releasing allows both projects to create distinct scopes/runs
  with distinct run IDs and separate scope state files.
- Separate Git worktree: different `worktreeKey`, `scope`, canonical gitDir lock path; locks can be held
  simultaneously.
- Legacy `watch --once` with an active UI worktree lock returns `ok: true`, `processed: []`, no mock driver
  calls, and no `.copilot-deliver/signals` directory.

## Target-machine gap (`V`)

No two-chat, multi-root, or takeover prompt was exercised in VS Code 1.151.x. Reference:
`p1-handoff.md` (`BLOCKED`), `p2-identity.md` (`BLOCKED`).
