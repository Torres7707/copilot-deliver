# v0.2.0 — TDD vertical tickets

> Design: [`spec.md`](./spec.md)
> Base ref: `origin/main` @ `f763cdbc0454efe584cb89df498ee80d26a34e96`
> Status: planned work after independent review (`CHANGES_REQUESTED`); P0 `FAIL`, P1 `BLOCKED`, P2 `BLOCKED`, P3 `FAIL` in `docs/v0.2.0/experiments/{p0-approval,p1-handoff,p2-identity,p3-evidence}.md`
> License: MIT

Each ticket is a small vertical slice: write the failing test/fixture first, implement the behavior,
keep the old behavior green, then commit once. No ticket may edit a file owned by another ticket. If a
ticket appears to need a foreign file, report back instead of editing. Batches are conservative merge
order; within a batch, disjoint tickets may run in parallel.

## 1. Batches and dependency graph

~~~text
A  P0 approval → P1 card/read-only → P2 identity/receipt   (serial: shared VS Code user settings)
   P3 evidence fixture (parallel)
     │
B  T01 store/scope/protocol   T02 draft+grill-spec   T03 UI preflight   T04 P3 evidence binding
     │
C  T05 approval/spec-store    T06 resolve/next/branch  T07 stage0/repair   T08 strict evidence
     │
D  T09 red/slices/stage1      T10 gates/spec-audit     T11 hook compat     T12 review policy/receipt/snapshot
     │
E  T13 commit/finalize/packet  T14 handoff/review-report
     │
F  T15 ui CLI + transition table (cli/index.ts split first)
     │
G  T16 init/upgrade (templates.ts split first; sole public registration point)
     │
H  T17 13-scenario acceptance (automated fixtures + target-machine record)
     │
I  T18 docs, support statement, release note
~~~

Dependency rules:

- **A**: P0 → P1 → P2 serial on one machine because they share VS Code user settings; P3 runs in
  parallel in its own temporary copy. Each gate records `PASS`/`FAIL`/`BLOCKED` in its document:
  `docs/v0.2.0/experiments/p0-approval.md` (`FAIL`), `p1-handoff.md` (`BLOCKED`),
  `p2-identity.md` (`BLOCKED`), `p3-evidence.md` (`FAIL`); none is `PASS`. P0 `FAIL` keeps create
  closed (draft never approval) and allows only read-only auto-consume adopt with a verified root-owned
  external policy, else `legacy_unverified` explicit; P1 `BLOCKED` closes native card and defaults to
  manual fresh chat; P2 `BLOCKED` keeps persisted state (written only by `finalize` or locked
  `next`/`step`) at `pending_verifier` with `unknown`/`missing` review fields (chat opinions are repair
  input, `reviewed_unverified` reserved; `ui report` writes nothing); P3 `FAIL` blocks that evidence chain.
- **B**: T01–T04 are parallel. T04 consumes P3 fixture facts but must pass its own fixtures regardless.
- **C**: T05, T06, T07, T08 are parallel after B. T05 and T06 share only the frozen approval-ref shape
  in spec §5.2 and `ui/approval.ts` exported types; T06 must not import T05 implementation internals.
- **D**: T09–T12 are parallel. T11 uses a new `hooks/pre-tool/ui-policy.ts` route instead of appending
  to the 484-line `delivery-policy.ts`. T12 consumes only T01 scope/state and P1/P2 gate results.
- **E**: T13–T14 are parallel. T14 owns the handoff agent/prompt templates but does not register them;
  T16 performs public registration. T13 consumes T08/T10/T12 outputs.
- **F**: T15 is the only ticket that wires `copilot-deliver ui`; it splits `cli/index.ts` mechanically
  first and keeps every old command/exit code intact.
- **G**: T16 is the only public template/registration owner; it imports T02/T14 assets and tests
  fresh install, 0.1.2 upgrade, idempotent second run, and rollback manifest.
- **H–I**: T17 runs all 13 scenarios; T18 documents only what T17 and the four experiment documents actually prove.

## 2. File ownership (hard rule: one owner per file)

| Ticket | Owns (source / assets / docs) | Owns (tests / fixtures) |
| --- | --- | --- |
| P0 | `docs/v0.2.0/experiments/p0-approval.md` | sanitized event/probe fixtures under `experiments/p0-approval/**` |
| P1 | `docs/v0.2.0/experiments/p1-handoff.md` | target-machine probe fixtures under `experiments/p1-handoff/**` |
| P2 | `docs/v0.2.0/experiments/p2-identity.md` | identity/receipt probe fixtures under `experiments/p2-identity/**` |
| P3 | `docs/v0.2.0/experiments/p3-evidence.md` | fixed demo snapshot/fixtures under `experiments/p3-evidence/**` |
| T01 | `src/ui/protocol.ts`, `src/ui/scope.ts`, `src/ui/store.ts`, `src/core/run-state.ts` (explicit extension only; old behavior preserved) | `tests/ui/protocol.test.ts`, `tests/ui/scope.test.ts`, `tests/ui/store.test.ts` |
| T02 | `src/ui/draft.ts`, `src/ui/spec-validate.ts`, `src/init/skills/grill-spec.ts` | `tests/ui/draft.test.ts`, `tests/ui/spec-validate.test.ts` |
| T03 | `src/doctor/ui.ts`, `src/doctor/checks-repo.ts`, `src/doctor/index.ts` | `tests/doctor/doctor-ui.test.ts`, `tests/doctor/doctor.test.ts` |
| T04 | `src/evidence/playwright-reporter.ts`, `src/evidence/playwright-parser.ts`, `src/evidence/schema.ts`, `src/ui/bindings.ts` | `tests/evidence/ui-bindings.test.ts`, `tests/evidence/playwright-reporter.test.ts`, `tests/fixtures/evidence/ui-orders/**` |
| T05 | `src/ui/approval.ts`, `src/ui/spec-store.ts`, `src/hooks/approval-source.ts`, `src/core/config.ts` (optional `ui.requireTrustedApproval` only) | `tests/ui/approval.test.ts`, `tests/hooks/approval-source.test.ts`, `tests/core/config.test.ts` |
| T06 | `src/ui/resolve.ts`, `src/ui/next.ts`, `src/ui/branch.ts` | `tests/ui/resolve.test.ts`, `tests/ui/branch.test.ts` |
| T07 | `src/core/checkpoint-kernel.ts` (new extracted), `src/hooks/checkpoint.ts`, `src/ui/stage0.ts`, `src/ui/repair.ts` | `tests/hooks/hooks-checkpoint-stop.test.ts`, `tests/ui/stage0.test.ts`, `tests/ui/repair.test.ts` |
| T08 | `src/evidence/index.ts`, `src/evidence/integrity.ts`, `src/evidence/manifest.ts` (new split), `src/ui/evidence.ts`, `src/ui/archive.ts` | `tests/ui/evidence.test.ts`, `tests/evidence/evidence-integrity.test.ts`, `tests/evidence/evidence-ui.test.ts`, `tests/evidence/evidence-logic.test.ts` |
| T09 | `src/ui/red.ts`, `src/ui/slices.ts`, `src/ui/stage1.ts` | `tests/ui/red.test.ts`, `tests/ui/stage1.test.ts` |
| T10 | `src/verify/index.ts`, `src/verify/frozen-config.ts` (new split), `src/ui/gates.ts`, `src/ui/spec-audit.ts` | `tests/ui/gates.test.ts`, `tests/verify/verify.test.ts`, `tests/audit/cheat-prs.test.ts` |
| T11 | `src/hooks/pre-tool/ui-policy.ts`, `src/hooks/pre-tool.ts`, `src/hooks/pre-tool/constants.ts`, `src/hooks/pre-tool/result.ts`, `src/hooks/stop.ts`, `src/runner/watch.ts` | `tests/hooks/hooks-ui-policy.test.ts`, `tests/hooks/hooks-delivery-and-git.test.ts`, `tests/runner/watch.test.ts` |
| T12 | `src/ui/review-policy.ts`, `src/ui/review-receipt.ts`, `src/ui/review-snapshot.ts` | `tests/ui/review-policy.test.ts`, `tests/ui/review-receipt.test.ts`, `tests/ui/review-snapshot.test.ts` |
| T13 | `src/ui/commit.ts`, `src/ui/finalize.ts`, `src/ui/packet.ts` | `tests/ui/commit.test.ts`, `tests/ui/finalize.test.ts`, `tests/ui/packet.test.ts` |
| T14 | `src/ui/handoff.ts`, `src/ui/review-report.ts`, `src/init/agents/handoff-templates.ts` | `tests/ui/handoff.test.ts`, `tests/ui/review-report.test.ts`, `tests/ui/handoff-templates.test.ts` |
| T15 | `src/cli/ui.ts`, `src/ui/transition.ts`, `src/cli/index.ts` (split first) | `tests/cli/ui.test.ts`, `tests/cli/compat.test.ts` |
| T16 | `src/init/templates.ts` (split first), `src/init/index.ts`, `src/init/upgrade.ts`, `src/init/flow-copy.ts`, `src/plugin/package.ts` | `tests/init/init.test.ts`, `tests/init/upgrade.test.ts`, `tests/init/plugin-package.test.ts` |
| T17 | none | `tests/e2e-ui-flow/**`, `experiments/t17-machine-record/**` |
| T18 | `README.md`, `README.zh-CN.md`, `docs/trust-boundaries.md`, `CHANGELOG.md` | `tests/docs/v0.2.0-docs.test.ts` |

Unlisted files are integration/parent-owned: do not edit them without the coordinator assigning ownership.
Existing oversized files (`cli/index.ts` 922, `init/templates.ts` 890, `hooks/checkpoint.ts` 535,
`verify/index.ts` 507, `evidence/index.ts` 571, `evidence/integrity.ts` 671) are split mechanically in
their owning ticket with equivalence tests before new logic. Do not append to `delivery-policy.ts` (484).

## 3. Vertical ticket slices (red → green, with a must-fail sample)

| Ticket | Deps | TDD vertical slice (one independently verifiable behavior) | Must-fail sample / edge case |
| --- | --- | --- | --- |
| P0 | — | Record real human input, Q&A tool, manual permission, auto-reply, handoff-generated next message, direct CLI/tool call; prove text visibility, unforgeable source, one-time use, write isolation. Decision: trusted event vs registry-only. | Forged receipt, replayed nonce, same-permission call, auto-reply, handoff-generated approval; any failure closes create. |
| P1 | P0 (serial) | On 1.151.1 test normal/custom agent, both Skills, handoff toggle, fresh/old chat, available/unavailable/omitted model, refuse/confirm, timing, `required` without `model`, actual tool set. Clarify that this product forbids sending without `model` because the platform inherits the current model when omitted; record platform behavior. Output support table in `docs/v0.2.0/experiments/p1-handoff.md`; if untested, default to manual fresh chat. | Card with omitted/ambiguous/same model; premature button; policy-disabled tool; Local/Autopilot contrast; untested machine falls back to manual fresh chat. |
| P2 | P1 (serial) | Check whether host events bind model, session/turn, final text, role, read-only post-check, packet readability; if not, lock success condition. | Same chat, Auto, same model, model switch, missing Stop, privacy default; no content collection by default. |
| P3 | — | Fixed demo snapshot reproduces duplicate AC IDs, stale preview/report reuse; confirm file/case/viewport/state provenance and fresh per-round report policy. | Old list tests all green must not satisfy export ACs; one new assertion red→green must be locatable. |
| T01 | P0, P2 | Red: test project-scoped `worktreeKey` (canonical gitCommonDir/gitDir/worktreeRoot/projectRoot, no branch/generation) keys model-only prefs `projects`, external policy entries, and composes `scope` (adds branchRef/generation) for run/op/packet paths; exclusive lock is separate and fixed at `<realGitDir>/copilot-deliver/ui-v1/worktree.lock` from canonical `git rev-parse --absolute-git-dir`, independent of project/branch/custom `runner.stateDir`, so two projects in one Git worktree share one lock. Green: `ui-v1` namespace, schema extension, rev/op journal, lease, corruption quarantine; old state round-trips unchanged. | Two projects in one Git worktree sharing one lock, concurrent writer across branch switch, custom stateDir/branch not changing lock path, stale rev, same-op replay/mismatch, crash mid-write, corrupt/unknown version, moved worktree/detached HEAD, branch/generation mismatch, trustAnchor in prefs. |
| T02 | P0 | Red: invalid draft rejected; valid `create` freezes full text + SHA + target + challenge without touching `docs/specs/`; draft-to-approval attempt refused. Green: template validation, unique ACs, logic sources/coverage, read-only adopt exact bytes (no write), draft expiry/edit invalidation. | Duplicate AC, missing title/contract, logic without sources, Unicode, reflow/LF for new file, existing bytes preserved, body passed via argv rejected, draft converted to approval. |
| T03 | P1 | Red: fixture with no `code`/`copilot` still yields UI-ready preflight; old modes unchanged. Green: UI-only checks separate static asset, live signal, policy allowance, report adapter, tests, branch; no network install. | Missing external CLI, legacy `stop`, policy disabled, missing report config, unknown runtime signal not treated as allowed. |
| T04 | P3 | Red: two specs reuse `AC-1`; same title in different file/viewport; stale report. Green: reporter/parser emits file, case id, viewport, state, mode; bindings filter exact spec+AC and degrade old format clearly. | Same ID different file, different viewport, title impersonation, old report schema, duplicate test titles. |
| T05 | T01, T02, P0 | Red: unregistered spec cannot auto-consume; registry mismatch SHA rejected; draft cannot be approved by CLI or converted to approval; missing/writable-by-group-or-other/symlinked/non-root/ACL-untrusted `/etc/copilot-deliver/trust.json`, root/elevatable/unsupported execution environment, or `reviewedCommit` not an ancestor of HEAD / not equal to resolved `baseRef` never grants `verified_registry`; missing target in `B` or worktree, non-regular, or byte mismatch blocks read-only adopt. Green: POSIX per-component `lstat` (all ancestors+file root-owned uid 0, group/other write rejected via `mode & 0o022 == 0` with root owner write allowed so 0755/0644 pass, no symlink/non-regular target, `nlink == 1`, macOS `/private/etc` canonical only), effective non-root Agent without elevation/write/replace ability, verified ACL/mount/execution-environment precondition (not mode bits alone), policy reader injected internally in tests with no user-facing override, read-only adopt verifies regular file at `B` and worktree both match registered SHA with zero writes, create stays draft-only (P0 `FAIL`). | Path escape/symlink/hardlink/group-or-other-writable policy, root/elevation/ACL-untrusted/unsupported environment, macOS `/etc` alias abuse, SHA mismatch, missing file in `B` or worktree, draft-to-approval attempt, automatic write/copy attempt, fake event, replay, expiry, duplicate submit, crash mid-write, registry edited in worktree only, reviewedCommit moved/mismatch/non-ancestor, CLI asked to write policy or accept override flag. |
| T06 | T01, T03, T05 types | Red: no-arg resolution with zero/single/multiple candidates, active run, completed run, legacy explicit without verified policy; verified policy pins only `B` (no legacy fallback); no policy resolves `origin/main` then `main`; any available governance config with `ui.requireTrustedApproval: true` forbids downgrade, conflicting configs take strictest, malformed/divergent/unverifiable config refuses, missing usable ancestor refuses. Green: selection order; only when all configs allow does legacy explicit freeze the first usable ancestor baseline + config in priority order and run old `enforce` gates as `legacy_unverified`/`approvalSource: "none"`, one-time branch binding on base after S0 clear, resume, explicit redeliver generation. | Branch collision, foreign dirty tree, repeated `next`, recreated branch, bad index, orphan op, active run plus pending approval, two worktrees, missing baseline, strict/conflicting/malformed/divergent config, verified policy fallback attempt, legacy trying to gain approval/auto-select/skip gates. |
| T07 | T01 | Red: shared kernel preserves old checkpoint behavior; `stage0_verdict` payload uses field `status` (clear/needs/conflict); repair streak and total budget. Green: extracted kernel used by old hook and UI; clarification answers persisted; `contract_conflict` writes `BLOCKED.md` exit 3; same fingerprint streak and alternating failures capped. | Clear/needs/conflict, `verdict` field rejected, same error three times, alternating errors, repeated op, `BLOCKED.md`, exit 3, old checkpoint/signals unchanged. |
| T08 | T04 | Red: missing screenshot/axe, wrong SHA, empty report, old report relabeled, mixed mode. Green: strict manifest verification with exact spec SHA, full AC set, mode, attachments, dual viewport, axe, logic sources/coverage; archive old outputs; old manifest degraded. | Missing image/axe, tampered hash, empty report, stale report backfill, mixed UI/logic, legacy manifest without spec digest. |
| T09 | T05–T07 | Red: test before Stage 0 clear rejected; fake red/sabotaged baseline rejected; production edited before red rejected. Green: Stage 1 binds AC/test file/case/assertion/mode/snapshot/hash, records real business failure, slice handoff to Stage 2, test change replays red on original snapshot. | Real failure, no test case, environment error, fake red, production-first edit, test modification replay, skipped/weakened test. |
| T10 | T03, T05, T07 | Red: existing cheat fixtures fail; config/script/spec drift blocked; external policy `reviewedCommit`/`baseRef` mismatch, permission/ACL/environment failure, or any governance `ui.requireTrustedApproval: true`/conflicting/malformed/divergent config blocks `verified_registry` and legacy downgrade. Green: verified policy freezes only pinned `B`; legacy explicit only when all available configs allow freezes first usable `origin/main`/`main` ancestor + config and enforces; verify+audit on worktree and `B..H`, all non-permitted spec changes block, read-only adopt checks file at `B` and worktree, no self-waiver/override. | Four cheat fixture classes, ignored failure, self-waiver, config/script edit, untracked file, contract drift, moved/group-writable/ACL-untrusted policy, root/elevation environment, mismatched/conflicting/malformed governance config. |
| T11 | P0–P2, T01, T05 | Red: UI policy route rejects self-approval and dangerous wrappers; old hook payloads still work. Green: narrow UI route, explicit no-decision empty object, legacy/camel/Pascal event compat without double fire, Stop not handed to Runner, watch skips UI-locked worktree. | Two payload casings, deny/timeout/concurrent tool calls, F15–F23 cases, legacy Runner signals, watch handoff. |
| T12 | T01, P1, P2 | Red: P2 `BLOCKED` truth table keeps persisted state (written only by `finalize` or locked `next`/`step`) at `pending_verifier` with `modelIdentity/context/readOnly: "unknown"` and `reviewOpinion/receipt: "missing"`; `ui report` writes no files/state and cannot remember drift restored after observation; `ui step` rejects any verifier verdict; chat opinion cannot produce `reviewed_unverified`/`succeeded`/`independent_pass`; untested P1 stays manual fresh chat. Green: per-dimension review policy, reserved bounded-receipt validation bound run/round/H/packet SHA/session/turn, read-only before/after snapshot incl. ignored/protected assets with IPC exclusions; chat opinions may only feed `request_repair`. | Same model, same chat, Auto/alias, wrong round, expired/replayed receipt, hidden file change, missing event, no Stop body, public step verdict payload, fake `reviewed_unverified` without receipt, report write attempt, restored drift after report. |
| T13 | T08–T10, T12 | Red: foreign staged file/auto-add/hook bypass refused; post-commit drift observed by finalize/locked next/step stale; missing attachment unverified; digest embedded in `packet.json` rejected; `ui report` writes nothing and cannot persist/remember restored drift. Green: whitelist commit once, clean-`H` fresh rerun, re-audit/integrity, immutable round artifacts, sealed `packet.json` with final-byte SHA-256 written outside packet (report facts/run metadata), deterministic per-AC report; finalize permanently records pending_verifier or stale; emit packet even with no second model; no push/PR. | Git signing refusal, commit hook mutates tree, crash after commit, old SHA, lost attachment, unexpected commit/tree, self-referential packet digest, handoff params persisted in packet, report writing state or restored drift. |
| T14 | P1, P2, T12 | Red: omitted model (product-forbidden because platform inherits current model), ambiguous/same model, no button, or P1 `BLOCKED` produces no card and defaults to manual fresh chat; same chat is second opinion only; prefs contain model preference only (no trust anchor); missing pref asks once; no second model still emits packet. Green: concrete local model preference resolution keyed by `worktreeKey`, transient post-seal card params (label/agent/model/prompt with run/round/H/packet ref + external SHA) never persisted in `packet.json`, manual fresh-chat fallback, repair input and repair re-verify report. | Omitted model, old `send:false` translation, missing target, unknown identity, same-chat wording, policy/tool denied, model removed, P1 `BLOCKED`, trustAnchor in prefs, branch switch changing prefs key, handoff params leaked into packet. |
| T15 | T05–T14 | Red: black-box JSON for draft/next/step/report and exit codes; `nextAction` equals a step action or null; `stage0_verdict` takes `status`; `ui report` writes no files/state and cannot remember restored drift, while only `finalize` or locked `next`/`step` persist pending/stale; forbidden fields rejected; repeated/out-of-order calls; old CLI compat. Green: register 4 subcommands, full transition table, idempotency/rev/error mapping, repair re-verify; old commands unchanged. | Forbidden `approved`/`verdict`/`model`/`commitSha`/`path`/`shell`, verifier verdict passed to step, `run_stage0`/`await_verifier` synonym, report write attempt, restored drift after report, replay, stale rev, lock conflict, resume at each interruption, old CLI golden output. |
| T16 | T02, T11, T14, T15 | Red: packaged install discovers both entries; 0.1.2 upgrade plan shows diff; second run empty. Green: split templates, optional grill-spec, updated deliver/verifier/hooks, upgrade preserves custom config/settings/hook order/CODEOWNERS/feature-map/tests, rollback manifest, plugin overlap consistent. | Fresh install, 0.1.2, same-name custom Skill, legacy `stop`/model-less handoff/overbroad allow/mixed assets, dry-run, rollback, plugin snapshot. |
| T17 | T16 | Red: automation fails on a seeded stale-SHA/cheat case; full 13-scenario suite green per isolated fixture. Green: run matrix, record PASS/FAIL/BLOCKED and untested machine/version combos; manual target-machine record. | Every scenario §4 row; simulated input only proves program branch, not host capability. |
| T18 | T17 | Red: docs claim an unproven capability or personal model in template; example walk-through mismatch. Green: README/README.zh-CN/trust-boundaries/CHANGELOG align with tested support matrix, downgrade paths, legacy label, migration/rollback; full regression + independent high-risk review record. | Three-step wording vs disabled `independent_pass`, legacy explicit label, P0–P3 downgrade wording, old CLI compatibility, docs examples. |

## 4. Cross-ticket frozen interfaces

- **Protocol/JSON/exit codes**: T01 `ui/protocol.ts` is the single owner of spec §4 envelope, phase,
  `nextAction` (= step action or `null`), action, reason/result enums, exit mapping, and forbidden-field
  list; `stage0_verdict` payload field is `status`, and verifier verdicts are internal-only. T15 only wires commands.
- **State/scope/lock/op**: T01 exports project-scoped `worktreeKey` (canonical
  gitCommonDir/gitDir/worktreeRoot/projectRoot; keys model-only prefs `projects` and external policy
  entries, composes `scope`) and `scope` (adds branchRef/generation; keys run/op/packet paths), plus
  separate fixed lock at `<realGitDir>/copilot-deliver/ui-v1/worktree.lock` from canonical
  `git rev-parse --absolute-git-dir` (not keyed by worktreeKey/project/branch/stateDir; covers all
  projects in one Git worktree), paths, op journal, atomic save/load. T05–T14 use these functions;
  they do not write `ui-v1` files directly.
- **Approval**: T05 owns root-owned `/etc/copilot-deliver/trust.json` verification (macOS canonical
  `/private/etc/...`, POSIX per-component `lstat`: all ancestors+file root-owned, group/other write
  rejected via `mode & 0o022 === 0` with root owner write allowed, no symlink/non-regular, `nlink===1`;
  effective non-root Agent without elevation/write/replace ability; ACL/mount/execution environment
  trusted, not mode bits alone; internal DI in tests, no user override) and approval-ref read-only
  validation (`trusted:path@sha256`). Read-only adopt requires a regular file at `B` and in the
  worktree both matching the registered SHA; missing/mismatch blocks, no automatic write, draft never
  becomes approval. `reviewedCommit` + `baseRef` are bound by `worktreeKey` in policy, never prefs.
  Missing/failed policy never grants `verified_registry`; AC-04 legacy explicit may apply. No public
  approve command.
- **Evidence binding**: T04 exports binding fields and exact AC matcher; T08/T13/T14 consume it. Old
  evidence formats remain readable but degrade to unverified when spec digest/binding is missing.
- **Review/receipt**: With P2 `BLOCKED`, T12 exports the no-receipt policy: persisted state written
  only by `finalize` or locked `next`/`step` stays `pending_verifier` plus `unknown`/`missing`
  dimensions; `ui report` is pure read-only (writes no files/state, cannot remember drift restored
  after observation); chat opinions only feed `request_repair`. Bounded/full receipt adapters are
  reserved for future tickets; `independent_pass` and `reviewed_unverified` stay unreachable without
  an actual verified receipt.
- **Packet**: T13 owns canonical packet path/immutable round directory and computes SHA-256 over final
  sealed `packet.json` bytes, writing that digest **outside** the packet (report facts/run metadata).
  T14 generates handoff parameters transiently after sealing from model-only prefs and never mutates
  or writes them into the packet; no second model still emits the packet. `current.json` is a validated cache only.
- **Templates/registration**: T02 and T14 export asset modules; T16 is the sole registrar and owns
  `templates.ts`/`init/index.ts`/`upgrade.ts`. T11 owns hook routing; T16 only wires generated hooks.
- **Legacy preservation**: every ticket keeps old CLI/run/watch/mock/`--resume`/`--answer`/checkpoint/
  manifest/Local prompt behavior. UI does not import `runner/pipeline.ts`; old Runner does not import
  `src/ui/*`; `run --resume` never crosses UI/old namespaces. Verified policy pins only `B`; without
  it, legacy explicit is allowed only when all available governance configs allow (any
  `ui.requireTrustedApproval: true` forbids downgrade, conflicts take strictest, malformed/divergent/
  unverifiable refuses) and then freezes the first usable `origin/main`/`main` ancestor baseline +
  config and runs old `enforce` gates as `legacy_unverified`. P0 `FAIL` adopt is read-only (regular
  file at `B` and worktree matching SHA; no write); it never gains approval or `independent_pass`.

## 5. AC coverage map

| AC | Primary tickets |
| --- | --- |
| AC-01, AC-02 | T02, T05, T15 |
| AC-03 | T05, T06, T15 |
| AC-04 | T05, T06, T15 |
| AC-05 | T05, T06, T08, T12, T13 |
| AC-06 | T01, T06 |
| AC-07 | T01, T11, T15 |
| AC-08 | T01, T15 |
| AC-09 | T06 |
| AC-10 | T07, T15 |
| AC-11 | T06 |
| AC-12 | T04, T09 |
| AC-13 | T04, T08, T13 |
| AC-14 | T10 |
| AC-15 | T13, T15 |
| AC-16 | T07, T12, T15 |
| AC-17 | T12, T14 |
| AC-18 | T14 |
| AC-19 | T12, T13, T14 |
| AC-20 | T16, T17, T18 |

## 6. T17 acceptance ownership (13 scenarios)

Spec §8 is the normative 13-row matrix. T17 maps each row to an isolated automated fixture and a
separate target-machine record; simulated inputs never prove host capability. Only P0–P3 feasibility
experiment documents are the four files in `docs/v0.2.0/experiments/`; T17 target-machine acceptance
records stay under `experiments/t17-machine-record/`.

| Scenario row | Automated fixture owner / ticket | Manual record |
| --- | --- | --- |
| 1 Fresh init | T16 + T17 | `experiments/t17-machine-record/01-fresh-init.md` |
| 2 0.1.2 upgrade | T16 + T17 | `.../02-upgrade.md` |
| 3 Demo order export | P3 fixture + T04/T08/T09/T13/T17 | `.../03-demo-order-export.md` |
| 4 Cheats/false green | T04/T08/T10/T12/T17 | `.../04-cheats.md` |
| 5 Stale SHA | T05/T08/T12/T13/T17 | `.../05-stale-sha.md` |
| 6 Recovery/idempotency | T01/T07/T13/T15/T17 | `.../06-recovery.md` |
| 7 No/multiple/cross-branch | T01/T06/T11/T17 | `.../07-selection-scope.md` |
| 8 Unprovable approval | P0 + T05/T11/T17 | `.../08-approval-source.md` |
| 9 Native card | P1 + T11/T14/T17 | `.../09-native-card.md` |
| 10 No button/no second model | P1/P2 + T12/T14/T17 | `.../10-no-second-model.md` |
| 11 Unverifiable identity | P2 + T12/T14/T17 | `.../11-identity.md` |
| 12 Repair/re-verify | T07/T09/T12/T14/T17 | `.../12-repair.md` |
| 13 Compatibility | T11/T15/T16/T17 | `.../13-compatibility.md` |

## 7. Size, test, and commit rules

- Production file target **300–400 lines**, hard cap **500**; test files hard cap **800**. Generated
  files/existing exceptions follow repo rules. A ticket touching an oversized file splits it
  mechanically first and proves equivalence with existing tests.
- Tests are real Vitest tests or isolated Git/fixture tests; no skipped/only tests, no mocked success
  for a gate, and every ticket includes at least one must-fail sample from §3.
- One commit per ticket/batch slice, conventional commit message, only owned files. Do not touch
  other checkouts/worktrees, do not push, do not open PRs, do not modify demo/tutorial repos.
- No ticket claims an experiment result before its document in `docs/v0.2.0/experiments/{p0-approval,p1-handoff,p2-identity,p3-evidence}.md` exists; `FAIL` and `BLOCKED` are recorded honestly and the spec downgrade applies. No experiment results are prewritten.
- Before release: `pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm test && pnpm build`,
  packaged CLI smoke test, all 13 automated scenarios, target-machine record, and independent high-risk
  review. Old Runner/CLI compatibility tests must stay green throughout.
