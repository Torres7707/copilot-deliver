# v0.2.0 — Chat-driven local delivery (behavioral contract)

> Status: Contract revised after independent review (`CHANGES_REQUESTED`); no code in this change
> Base ref: `origin/main` @ `f763cdbc0454efe584cb89df498ee80d26a34e96`
> Scope: desktop VS Code 1.151.x, local initialized project, interactive chat
> License: MIT

This document is the behavioral contract for v0.2.0. Feasibility experiment decisions are recorded only in `docs/v0.2.0/experiments/p0-approval.md` (`FAIL`), `p1-handoff.md` (`BLOCKED`), `p2-identity.md` (`BLOCKED`), and `p3-evidence.md` (`FAIL`). No gate is `PASS`, so every unproven capability remains closed and the documented downgrade applies; no experiment results are fabricated. No VS Code internals, telemetry, chat logs, or demo/tutorial repos are touched by this change.

## 1. Behavioral intent and non-negotiables

The product is a **Chat-driven local delivery loop** with two user slash commands and one explicit
handoff intent: `/grill-spec <need>` produces a frozen spec draft or registers a trusted spec;
`/deliver` resumes or runs preflight → Stage 0 → red tests → implementation → gates → local commit →
final evidence → read-only review packet; the user confirms handing the packet to a different model.
All tool actions go through one CLI command group, `copilot-deliver ui {draft,next,step,report}`.
There is no daemon, no extra extension, no network dependency, and no push/PR/merge on the default
path.

Hard invariants:

1. **No self-approval.** Drafting, approving, and writing under approval are separate authorities; models, drafts, state files, ordinary CLI calls, hooks stdin, and UI buttons can never approve.
2. **P0–P2 fail closed.** Without a verified admin-protected external policy (§5.2), new specs save only as ignored untrusted drafts; auto-consumption (`verified_registry`) accepts only a relative path + exact SHA-256 registered in the trusted baseline after governance review. User prefs hold model preferences only and are never a trust anchor. UI cannot approve or edit registry/policy files.
3. **Legacy explicit mode stays compatible but unverified.** Only in §5.2 State C (fixed policy path confirmed absent) may `ui next --spec <path>` freeze a usable ancestor baseline from `origin/main`/`main` and its config and keep old `enforce` gates, recording `legacy_unverified` with no approval, auto-select, or `independent_pass`. §5.2 State B (policy present but invalid/unverifiable) rejects all downgrade (exit `2`); State A pins only `B`.
4. **P3 binds real evidence.** An AC is verified only by test file + case + assertion + mode + viewport/state (UI) or sources/coverage (logic) + production snapshot + current-round execution on final commit `H`; old/global/title-only evidence is unverified.
5. **Default UI never opens independent pass.** `independent_pass` requires verified model identity, fresh context, read-only post-check, and bound receipt. With P2 `BLOCKED` and no receipt adapter, persisted review state can only be `pending_verifier` with `unknown`/`missing` dimensions; chat opinions are repair input only, never a recorded review or pass. `reviewed_unverified` is reserved for a future adapter with a verified bounded receipt.
6. **Honest results.** Exit `0` means handled, not delivered; only `result.kind === "independent_pass"` with `result.success === true` is success, disabled by default.
7. **Old Runner preserved.** Existing CLI, `run`/`watch`, `--resume`/`--answer`, mock, `--canary`, old state/stage/signal dirs, manifests, exit semantics, PR behavior, and old Local prompt keep working; UI state is independent and no cross-namespace resume occurs.

## 2. Feasibility gates (P0–P3) and downgrade contract

| Gate | Must prove | If not proven |
| --- | --- | --- |
| P0 approval source — `FAIL` | A human-only event or trusted user-side confirmation shows the exact frozen text and target, cannot be forged/replayed by model output, auto-reply, handoff-generated messages, or same-permission tool calls, and write authority is isolated. | Close limited create. New needs save ignored drafts only. Auto-consume requires §5.2 State A (valid admin policy) plus read-only trusted-baseline registry adopt; State B refuses all downgrade (exit `2`); only State C allows `legacy_unverified` explicit. Never ship a public `approve` command or switch. |
| P1 card + read-only — `BLOCKED` | VS Code 1.151.x interactive top-level chat exposes native handoff with explicit model, target, prompt; read-only role/tools actually narrow. This product forbids sending without `model` because the platform inherits the current model when `model` is omitted; P1 verifies actual platform behavior. | Native card stays closed; default to manual fresh-chat flow with explicit role/model selection and honest wording; static findings never count as target-machine proof. |
| P2 identity + receipt — `BLOCKED` | Host events can bind reviewer/implementer model set, session/turn, role, request/response, read-only before/after snapshots, and packet readability without collecting chat content by default. | Persist only `pending_verifier` with `modelIdentity/context/readOnly: "unknown"` and `receipt/reviewOpinion: "missing"`; chat opinions are repair input only, never `reviewed_unverified` or `independent_pass`; success branch stays closed. |
| P3 evidence binding — `FAIL` | Demo fixed snapshot reproduces duplicate AC IDs, stale preview/report reuse, and confirms file/case/assertion/viewport/state/source provenance with fresh per-round reports. | Block release on the old evidence path; old manifests lacking `specSha256`/binding are `unverified`, not pass; minimal fixture two ACs are matched only by unrelated legacy tests. |

Experiment documents are `docs/v0.2.0/experiments/p0-approval.md`, `docs/v0.2.0/experiments/p1-handoff.md`,
`docs/v0.2.0/experiments/p2-identity.md`, and `docs/v0.2.0/experiments/p3-evidence.md`. Each records a
decision (`PASS`/`FAIL`/`BLOCKED`), environment, sanitized evidence, and the closed capability. No
implementation ticket may assume `PASS` before that record exists; temporary probes are not results
until recorded in the corresponding document. A `FAIL` is a valid release outcome with the downgrade above.

## 3. Numbered acceptance criteria

| AC | Behavioral requirement |
| --- | --- |
| AC-01 | `ui draft` accepts UTF-8 body on stdin for `create` (never argv) or reads an explicit candidate for `adopt`, validates template (title, unique non-empty ACs, mode, `[logic]` sources/coverage, frozen contract, out of scope), freezes final bytes, and returns full text, target relative path, action, SHA-256, short challenge code, and expiry. It never writes `docs/specs/`, never executes body text, and never signs approval. |
| AC-02 | Because P0 is `FAIL`, `create` persists only an ignored draft under `ui-v1/drafts/` and returns `awaiting_approval` with `trust.writeMode: "draft_only"` and an explicit “not written to docs/specs” message. No public approve/mark-verified command or hidden switch exists; UI cannot approve, and a draft can never be converted into an approval. |
| AC-03 | Auto-consumption (`ui next` without path) grants `trust.provenance: "verified_registry"` only with a verified root-owned external policy file `/etc/copilot-deliver/trust.json` (§5.2) keyed by project-scoped `worktreeKey`, binding `reviewedCommit` and `baseRef`, plus a relative path + exact SHA-256 entry in `.github/copilot-deliver/trusted-specs.json` read from trusted base `B`. With P0 `FAIL`, adopt is read-only: the target must be a regular file both at `B` and in the current worktree, and both byte sets must match the registered SHA-256; missing in either place, non-regular, or any byte difference blocks (no automatic write, no copy into `docs/specs/`, no draft-to-approval conversion). `reviewedCommit` must be an ancestor of `HEAD` and equal the commit resolved from `baseRef`; any change, permission failure, or mismatch stops for administrator re-verification and never grants `verified_registry`. UI/CLI never write the policy or registry; tests inject the policy reader internally with no user-facing override flag. “Exists on main” alone is not approval. |
| AC-04 | Policy resolution follows the single normative three-state definition in §5.2. Only State C (fixed policy path confirmed absent) permits explicit `ui next --spec <path>` to enter `legacy_unverified`: after the §5.2 config checks, it freezes the first usable ancestor (`refs/remotes/origin/main`, then `refs/heads/main`) and its `enforce` config, and records `origin: "legacy_explicit"`, `trust.provenance: "legacy_unverified"`, `trust.approvalSource: "none"`, `autoSelectable: false`—no approval, no `independent_pass`. In State A only pinned `B` read-only adopt is allowed (`ui.requireTrustedApproval: true` forbids legacy, not compliant `verified_registry`); in State B all downgrade and auto-consume refuse (exit `2`). |
| AC-05 | A spec is bound by path + full byte SHA-256. Changing bytes, path, mode, AC set, or frozen contract revokes approval eligibility, downstream evidence, and review conclusions; re-approval is required. Drift observed by `finalize` or a locked `next`/`step` is permanently recorded as invalidated; `ui report` is pure read-only and cannot remember a transient drift whose bytes are later restored—only the next locked `next`/`step`/`finalize` re-check records it. |
| AC-06 | `worktreeKey` is project-scoped canonical JSON of `{gitCommonDir, gitDir, worktreeRoot, projectRoot}` (no branchRef, no generation), keyed into model-only prefs `projects` and external policy entries, and composed into `scope` which adds `{branchRef, generation}` for run/op/packet paths. The exclusive writer lock is separate: fixed at `<realGitDir>/copilot-deliver/ui-v1/worktree.lock`, where `realGitDir` is the canonical real path from `git rev-parse --absolute-git-dir`; it is unique per Git worktree regardless of project, branch, or custom `runner.stateDir`, and covers multiple projects in one Git worktree. Remote URL and short branch names are never keys. Detached HEAD, recreated same-name branch, or moved worktree pauses; multi-root ambiguity asks only the project name. |
| AC-07 | UI authority lives in `<runner.stateDir>/ui-v1/<scope>/<runId>.json` extending `RunState` with an explicit versioned schema; old `status/stage/repairRound/questions` remain the single source. Old Runner reads only old directories and behavior is unchanged; UI ignores Runner stop signals; `run --resume` cannot cross namespaces; `watch` skips UI-locked worktrees. |
| AC-08 | One writer per Git worktree via exclusive lock at `<realGitDir>/copilot-deliver/ui-v1/worktree.lock` (host, pid, instance, lease), fixed by `git rev-parse --absolute-git-dir` and independent of project/branch/`runner.stateDir`. `ui step` uses `rev` compare-and-swap and an op journal (`pending` → result). Same `opId` + same input hash replays the stored result; different input is refused. Crash recovery reconciles files/branch/parent/tree/receipts; unknown irreversible work is not replayed; corrupt/unknown records are quarantined, never reset as “no history”. |
| AC-09 | Resolution order is explicit target first, then the active unfinished run in scope, then an unconsumed valid approval. Multiple candidates list names, phase, and digest short code once and ask the user; no filename/mtime/chat-memory/Ready-title/unique-markdown guessing; no silent reopen or replacement of invalid runs; only explicit “redeliver” creates a new generation. |
| AC-10 | `ui next`/`step` run UI preflight (no external CLI probing), then Stage 0. `ui step --action stage0_verdict` takes payload field `status` (`clear`/`needs_clarification`/`contract_conflict`), never a verifier `verdict`; `clear` records a receipt and enters Stage 1; `needs_clarification` persists questions and accepts answers; `contract_conflict` immediately writes `BLOCKED.md` and exits `3`; an answer that changes spec bytes returns to `awaiting_approval`. |
| AC-11 | On a baseline branch, a delivery branch is created once only after Stage 0 `clear`, from current HEAD, with source/target/start/op recorded; the approval binds to that child branch once under the lock and the original is marked consumed. Existing clean feature branches continue in place. Branch conflict never overwrites; leaving/returning revalidates the recorded binding. |
| AC-12 | Stage 1 runs only after Stage 0 `clear`. Each AC binds test file, case, assertion location, mode, viewport/state (UI), sources/coverage (logic), production tree digest, test content hash, expected business failure, and command result. No fake red (no breaking baseline), no empty/skipped/weakened tests, no editing production first; test changes are diff-reviewed and red is replayed on the original production snapshot. |
| AC-13 | Evidence binds exact `specSha256`, exact AC set, mode, test file/case/assertion, viewport/state or coverage, round, and final commit `H`. Each round starts a fresh build/preview/report after safely archiving old outputs; only current artifacts are collected into an immutable round directory. Global `AC-1` hits, title-only matches, stale/old reports, tampered manifest hashes, and clean-tree inference are rejected; old manifests lacking spec digest are unverified. |
| AC-14 | Gates use one frozen baseline `B` and config/scripts/lockfile/test config/tool versions resolved per §5.2 (State A pinned `B`; State C first usable ancestor; State B refuses). `verify` and `audit` run on both working tree and `B..H`; any non-permitted spec change blocks; existing cheat fixtures fail; agents cannot self-waive, override config, or add bypass args. |
| AC-15 | Commit stages only the approved whitelist, rejects foreign staged files, auto `git add -A`, and hook bypass; reads actual commit/tree; reruns trusted commands on clean `H`, re-audits, seals evidence, and writes deterministic report + read-only packet at the canonical path with hashes. Missing/failed checks return to repair; drift marks `stale`. No push/PR by default. |
| AC-16 | Failures or review change requests invalidate current and later conclusions, record normalized fingerprint and advice, and enter `repair`. Consecutive same fingerprint or UI total repair budget (default 3, same as config) exhausts → `blocked`, exit `3`, history kept, new run ID cannot escape. Re-verification report lists old `H`, issues, fix `H₂`, rerun gates, changed assertions/evidence, new conclusion, residual risk. |
| AC-17 | Review report separates `deterministic`, `reviewOpinion`, `modelIdentity`, `context`, `readOnly`, `receipt`, `overall`. `independent_pass` requires all gates valid, every AC evidenced, explicit `APPROVE`, verifiable source, normalized distinct model set, fresh non-fork context, verified read-only snapshots, and bound receipt. With P2 `BLOCKED` no receipt adapter exists: persisted state is only `pending_verifier` with `modelIdentity/context/readOnly: "unknown"` and `reviewOpinion/receipt: "missing"`; chat opinions are repair input only, never a recorded review, `reviewed_unverified`, or `independent_pass`. `reviewed_unverified` is reserved for a future adapter with a verified bounded receipt. No second model stays `pending_verifier`; no auto subagent/same-model substitute. Verifier can only read/search. |
| AC-18 | Before handoff, resolve concrete local model preferences (agent `deliver-verifier` + exact single model; exclude Auto/Fusion/dynamic routing, known same, ambiguous aliases). Handoff parameters (label, target, explicit model, prompt with run/round/`H`/packet relative ref + external digest) are generated **transiently after packet sealing** from user-side model preferences, never persisted inside `packet.json`. Omitted model is forbidden because the platform inherits the current model; unexpected target, no button, policy/tool denial, or ambiguity sends nothing and stays `pending_verifier`. If P1 is `BLOCKED`/untested, native card stays disabled and manual fresh chat is the default; no second model still emits the packet and deterministic report, with no card. Preferences live user-side/ignored, never in repo files, commits, or logs. |
| AC-19 | `packet.json` is a sealed immutable file in the ignored fixed entry with repo-relative links; its SHA-256 is computed over the **final bytes after sealing** and written **outside** `packet.json` (returned in `ui report` facts and recorded in run metadata/report.md). No handoff parameters or digest self-reference are persisted inside the packet. A future bounded receipt binds run/round/`H`/packet SHA/session/turn/model/verdict; wrong round, expired, replayed, or unverifiable receipts are invalid. With P2 `BLOCKED` no verifiable receipt is recorded: persisted review fields stay `unknown`/`missing`, and chat content is repair input only, never a reviewed verdict or pass. |
| AC-20 | Init/upgrade: `init` generates optional `grill-spec`, updated deliver/verifier assets, hooks, no default authorization, no personal model, no global setting edits. Upgrade previews diffs, preserves custom files/settings/hook order, detects legacy `stop`, model-less handoff, overbroad allow, and mixed assets, is idempotent on second run, and keeps a rollback manifest. Docs only claim verified capabilities; P0–P3 feasibility decisions stay in the four experiment documents, and 13-scenario matrix acceptance records are stored under `docs/v0.2.0/experiments/t17-machine-record/` and release notes. |

## 4. CLI protocol: `copilot-deliver ui`

All four subcommands are called by the agent from the controlled integrated terminal, use fixed local
binary + itemized args (never a dangerous wrapper or compound call), and accept `--json`.
`protocolVersion` is `"ui-v1"`. Every response is one envelope:

```json
{
  "protocolVersion": "ui-v1", "runId": "run-...", "rev": 3, "scope": "s-3f2a9c1d8e7b6a50",
  "phase": "stage0", "nextAction": "stage0_verdict", "opId": "op-...", "reasonCode": "OK",
  "choices": [{ "id": "c1", "label": "..." }], "facts": {}, "artifacts": {},
  "trust": { "approvalSource": "trusted_registry", "provenance": "verified_registry", "writeMode": "none", "independentPassEnabled": false },
  "result": { "kind": "in_progress", "success": false }, "userMessage": "..."
}
```

`phase` values: `draft`, `awaiting_approval`, `approved`, `stage0`, `awaiting_clarification`, `stage1`,
`stage2`, `repair`, `pending_commit`, `stage3`, `pending_verifier`, `reviewing`,
`reviewed_unverified`, `succeeded`, `blocked`, `stale`. `stage` in the stored record still maps to
legacy stages `0–3`. `result.kind`: `draft_saved`, `awaiting_approval`, `awaiting_clarification`,
`in_progress`, `pending_verifier`, `reviewed_unverified`, `legacy_unverified`, `blocked`, `stale`,
`error`, `policy_refused`, `independent_pass`. `result.success` is `true` only for
`independent_pass`; default UI cannot produce it. `reviewing`, `reviewed_unverified`, and
`succeeded` are reserved for future verified receipt adapters; with P2 `BLOCKED` no implementation
may enter them, persisted state written by `finalize` or a locked `next`/`step` remains only
`pending_verifier` with `unknown`/`missing` review fields, and `ui report` is pure read-only.

`nextAction` is `null` or exactly one of the `ui step` actions: `stage0_verdict`,
`answer_clarification`, `prepare_tests`, `record_red`, `implement_slice`, `run_gates`,
`request_repair`, `retry`, `commit`, `finalize`, `prepare_handoff`, `recheck`. No separate synonym
such as `run_stage0` or `await_verifier` is returned; waiting states use `recheck`, ready handoff
uses `prepare_handoff`, and states with no executable step (e.g. awaiting external approval) use `null`.

Exit codes (old CLI commands unchanged):

| Code | Meaning |
| --- | --- |
| `0` | Handled and envelope returned — including waiting approval, draft-only, clarification, `pending_verifier`, reserved `reviewed_unverified`, stale report. Not delivery success. |
| `1` | Execution/data error (bad JSON, I/O, unknown run, failed command, parse failure). |
| `2` | Policy refusal (forbidden field/action, untrusted approval attempt, scope/lock/rev conflict, op input mismatch, legacy policy restriction). |
| `3` | Circuit breaker tripped or contract conflict (`BLOCKED.md`), matching existing checkpoint exit `3`. |

Non-success semantics: `phase` values (`pending_verifier` waiting, reserved `reviewed_unverified`,
`blocked`, `stale`) are never success; `result.success === false` unless independent pass is proven.
JSON `choices[].id` maps to internal IDs; users see only labels.

### 4.1 `ui draft`

```sh
copilot-deliver ui draft --target docs/specs/order-export.md --action create --input - --json
```

Body for `create` comes from stdin UTF-8 only (not argv, logs, or shell strings); `adopt` reads the
existing file at `--target` and preserves exact bytes. Target must be a single-level ASCII
`slug.md` under `docs/specs/` (create) or the exact existing relative path (adopt). Response:

```json
{
  "protocolVersion": "ui-v1", "runId": null, "rev": 0, "scope": "s-3f2a9c1d8e7b6a50",
  "phase": "awaiting_approval", "nextAction": null, "opId": "op-draft-...",
  "reasonCode": "APPROVAL_SOURCE_UNVERIFIED",
  "choices": [{ "id": "c1", "label": "show trusted read-only adopt options for K7Q4 (draft cannot become approval)" }],
  "facts": { "action": "create", "targetPath": "docs/specs/order-export.md", "specSha256": "9c1f...", "draftId": "draft-...", "challenge": "K7Q4", "challengeExpiresAt": "2027-01-01T12:15:00Z" },
  "artifacts": { "draftPath": ".copilot-deliver/state/ui-v1/drafts/draft-.../spec.md", "fullText": "# Order Export\n..." },
  "trust": { "approvalSource": "none", "provenance": "unverified_draft", "writeMode": "draft_only", "independentPassEnabled": false },
  "result": { "kind": "awaiting_approval", "success": false },
  "userMessage": "Draft saved. Not written to docs/specs; drafts never become approvals; only a governance-registered existing file may be read-only adopted."
}
```

The short code only maps human ↔ draft and is not an authorization credential. Under P0 `FAIL` no
approval can be issued and a draft can never be converted into one; only read-only adopt of a
governance-registered existing file is possible. Challenge default TTL 15 minutes and issued-but-not-
started approval default 7 days are reserved for a future proven approval channel; rejection,
withdrawal, edit, session mismatch, expiry, and replay are invalid.

### 4.2 `ui next`

`ui next [--spec <path>] [--run <id>] [--json]`. First call or resume; runs UI preflight, applies the
resolution order, and under the lock creates/reads the single run when uniquely determined. Repeated
calls return the same unfinished action. Response example (trusted registered adopt):

```json
{
  "protocolVersion": "ui-v1", "runId": "run-01J...", "rev": 1, "scope": "s-3f2a9c1d8e7b6a50",
  "phase": "stage0", "nextAction": "stage0_verdict", "opId": "op-next-...", "reasonCode": "TRUSTED_SPEC_REGISTERED", "choices": [],
  "facts": { "specPath": "docs/specs/order-export.md", "specSha256": "9c1f...", "approvalRef": "trusted:docs/specs/order-export.md@9c1f...", "origin": "ui_trusted", "baseSha": "f763...", "startHead": "f763...", "branchRef": "refs/heads/deliver/order-export" },
  "artifacts": {},
  "trust": { "approvalSource": "trusted_registry", "provenance": "verified_registry", "writeMode": "none", "independentPassEnabled": false },
  "result": { "kind": "in_progress", "success": false },
  "userMessage": "Resumed order export. Verifying contract and running Stage 0."
}
```

The trusted example above requires §5.2 State A. `ui next` never starts a model, switches chat,
guesses latest, silently reopens completed work, preempts another active run, or accepts a spec whose
registry path/SHA does not match. Policy resolution is defined once in §5.2 (three states A/B/C):
State A pins only `B` read-only adopt (`ui.requireTrustedApproval: true` forbids legacy, not
compliant `verified_registry`); State B (policy exists but invalid/unverifiable) refuses all
downgrade and auto-consume (exit `2`); only State C (confirmed absent) permits explicit legacy under
the §5.2 config checks, freezing the first usable ancestor with old `enforce` gates as
`legacy_unverified`/`approvalSource: "none"`—no approval and no bypass.

### 4.3 `ui step`

```sh
copilot-deliver ui step --run run-01J... --rev 1 --action stage0_verdict --op op-... --input - --json
```

Fixed actions only: `stage0_verdict`, `answer_clarification`, `prepare_tests`, `record_red`,
`implement_slice`, `run_gates`, `request_repair`, `retry`, `commit`, `finalize`, `prepare_handoff`,
`recheck`. `stage0_verdict` takes payload field `status` with `clear | needs_clarification |
contract_conflict` (stdin example: `{"status":"clear","summary":"..."}`; `contract_conflict` writes
`BLOCKED.md` and exits `3`). `verdict` is forbidden as a `ui step` field and a verifier verdict is
never accepted by `ui step`; a future bounded receipt could arrive only through a reserved internal
review-receipt adapter (absent while P2 `BLOCKED`), and approvals only through a reserved internal
approval-source adapter (absent while P0 `FAIL`; never a public CLI command). Chat opinions are not
receipts and may only trigger `request_repair`.
Forbidden fields/actions (reject exit `2`, `POLICY_FORBIDDEN_FIELD`): `approved`, `success`, `verdict`,
`model`, `commitSha`, `head`, `path` redirect, `waive`, `config`, `shell`, `autoApprove`. `ui step`
validates scope, rev, preconditions, and idempotency, then calls internal
verify/checkpoint/commit/evidence functions; it never executes custom shell or loosens gates.
Response example:

```json
{
  "protocolVersion": "ui-v1", "runId": "run-01J...", "rev": 2, "scope": "s-3f2a9c1d8e7b6a50",
  "phase": "stage1", "nextAction": "prepare_tests", "opId": "op-...", "reasonCode": "OK", "choices": [],
  "facts": { "status": "clear", "stage": 1 }, "artifacts": {},
  "trust": { "approvalSource": "trusted_registry", "provenance": "verified_registry", "writeMode": "none", "independentPassEnabled": false },
  "result": { "kind": "in_progress", "success": false }, "userMessage": "Stage 0 clear. Preparing failing AC tests."
}
```

Repeated `opId` with same input hash returns stored result with `reasonCode: "IDEMPOTENT_REPLAY"`,
no duplicate commit/branch/failure count. Different input hash for same op is refused (`2`).

### 4.4 `ui report`

`ui report [--run <id>] [--json]` is **pure read-only**: it recomputes current facts and returns
current/historical persisted records, invalidation reasons, and the sealed `packet.json` path with
its external final-byte SHA-256. It writes no files, state, receipts, or invalidation. Only
`finalize` or a locked `ui next`/`ui step` permanently records `pending_verifier` or drift
invalidation; a drift seen only by `ui report` is ephemeral—if bytes are restored afterwards it
cannot be remembered, and only the next locked `next`/`step`/`finalize` re-check can record it.
With P2 `BLOCKED`, persisted state remains `pending_verifier` with `unknown`/`missing` review fields.
It never marks pass or reviewed and does not grant verifier shell access. Handoff parameters are
generated transiently after sealing from local model preferences (never stored in the packet); no
concrete distinct model suppresses the card but still emits the packet.

```json
{
  "protocolVersion": "ui-v1", "runId": "run-01J...", "rev": 7, "scope": "s-3f2a9c1d8e7b6a50",
  "phase": "pending_verifier", "nextAction": "prepare_handoff", "opId": null, "reasonCode": "WAITING_VERIFIER",
  "choices": [{ "id": "c1", "label": "交只读复核 · B" }],
  "facts": { "round": 2, "commitSha": "H...", "specSha256": "9c1f...", "packet": { "path": ".copilot-deliver/evidence/ui-v1/s-3f2a9c1d8e7b6a50/run-01J.../round-2/packet.json", "sha256": "..." }, "review": { "deterministic": "pass", "reviewOpinion": "missing", "modelIdentity": "unknown", "context": "unknown", "readOnly": "unknown", "receipt": "missing", "overall": "pending" }, "invalidation": [] },
  "artifacts": { "reportPath": ".copilot-deliver/evidence/ui-v1/s-3f2a9c1d8e7b6a50/run-01J.../round-2/report.md" },
  "trust": { "approvalSource": "trusted_registry", "provenance": "verified_registry", "writeMode": "none", "independentPassEnabled": false },
  "result": { "kind": "pending_verifier", "success": false },
  "userMessage": "Read-only report: persisted state remains pending_verifier with no verifiable review receipt; chat opinions are repair input only, not a recorded review."
}
```

## 5. State, scope, storage, registry, and local preferences

### 5.1 Scope and state namespace

`worktreeKey` is the project-scoped key: canonical JSON of `{gitCommonDir, gitDir, worktreeRoot, projectRoot}` (canonical real paths, no `branchRef`, no `generation`) hashed to `w-<16 hex>`; it keys model-only prefs `projects` and external policy entries, and is composed into `scope` (adds `{branchRef, generation}`, hashed to `s-<16 hex>`) which keys run/op/packet paths. The exclusive writer lock is separate from `worktreeKey`, `scope`, and `runner.stateDir`: fixed at `<realGitDir>/copilot-deliver/ui-v1/worktree.lock`, where `realGitDir` is the canonical real path from `git rev-parse --absolute-git-dir`; it is unique per Git worktree across projects, branches, and custom stateDir. Paths (state artifacts under ignored `.copilot-deliver/` unless noted):

| Artifact | Path |
| --- | --- |
| Run authority (extends `RunState`) | `<runner.stateDir>/ui-v1/<scope>/<runId>.json` |
| Op journal | `<runner.stateDir>/ui-v1/<scope>/<runId>/ops/<opId>.json` |
| Worktree lock (fixed per Git worktree) | `<realGitDir>/copilot-deliver/ui-v1/worktree.lock` from `git rev-parse --absolute-git-dir` (canonical real path; not under `runner.stateDir`) |
| Frozen drafts | `<runner.stateDir>/ui-v1/drafts/<draftId>/{spec.md,draft.json}` |
| Approval refs/receipts (reserved; no active writer under P0 `FAIL`/P2 `BLOCKED`) | `<runner.stateDir>/ui-v1/approvals/<approvalId>.json` |
| Packet and round artifacts | `<evidence.outputDir>/ui-v1/<scope>/<runId>/round-<n>/{packet.json,report.md,attachments/}` |
| Pointer cache (validated, never trusted alone) | `<evidence.outputDir>/ui-v1/<scope>/<runId>/current.json` |
| Trusted spec registry (committed, governance) | `.github/copilot-deliver/trusted-specs.json` |
| Admin-protected external policy (outside worktree) | `/etc/copilot-deliver/trust.json` (macOS real path `/private/etc/copilot-deliver/trust.json`) |
| Local model preferences (never committed; no trust anchor) | `~/.copilot-deliver/ui-prefs.json` (`%USERPROFILE%\...` on Windows); `projects` keyed by `worktreeKey` |

`runner.stateDir` must resolve inside the worktree, have no symlink/junction, be ignored, and not be
redirected by untrusted config; otherwise stop and prompt. The lock path is independent of
`runner.stateDir`, project, and branch. UI extension fields added to `RunState`:
`protocolVersion`, `phase`, `rev`, `origin`, `specDigest`, `approvalRef`, `baseSha`, `startHead`,
`expectedHead`, `tree`, `policyDigest`, `round`, `op`, `receiptRefs`, `review`, `invalidation`,
`branchBinding`, `autoSelectable`. Existing `status`, `stage`, `repairRound`, `questions`, and
`resolvedAnswers` stay authoritative. State/op files use atomic temp-write + sync + rename; records
contain only necessary summaries and repo-relative paths, follow existing redaction, never read
secrets, and never enter Git.

### 5.2 Admin-protected external policy and trusted registry

Normal user prefs are same-UID writable and **never** a trust anchor. `verified_registry` requires an administrator-provisioned policy at `/etc/copilot-deliver/trust.json` outside the worktree; on macOS only the canonical system path `/private/etc/copilot-deliver/trust.json` is accepted (`/etc` must resolve to `/private/etc`, no other alias). The CLI validates from root every ancestor directory and the file via `lstat`: all are owned by `root` (uid 0); group/other write bits are rejected (`(mode & 0o022) === 0`; root-owner write is allowed, so root-owned `0755` directories / `0644` files are valid); no symlink and no non-regular target; target `nlink === 1`; and the effective Agent has no write or replace capability on any component. Mode bits alone are insufficient: reject if the CLI/agent runs as `root` or can elevate (sudo/capabilities/setuid), if ACLs are present/unverifiable/untrusted, or if the platform, filesystem, mount, or execution environment cannot prove the independent privilege boundary (including unsupported OS/containers). CLI/UI never writes, signs, or updates the policy, and no user-facing flag or env var overrides it—tests inject the policy reader through internal dependency injection only.

**Three-state policy resolution (normative; all other sections and tickets reference this definition):**

- **State A — Valid active policy.** The fixed path is confirmed present, passes every check above, parses cleanly, has an entry for the project-scoped `worktreeKey`, `reviewedCommit` is an ancestor of `HEAD`, and `baseRef` resolves exactly to `reviewedCommit`. Only the exact pinned `B` is allowed, and only read-only adopt of a `.github/copilot-deliver/trusted-specs.json` relative path + exact SHA-256 whose regular file with those exact bytes exists **both at `B` and in the current worktree**; no automatic write and no draft-to-approval conversion. `ui.requireTrustedApproval: true` forbids `legacy_unverified` but never forbids compliant `verified_registry`.
- **State B — Policy exists but invalid or unverifiable.** The file exists at the fixed path (or a parent `lstat`/read error other than `ENOENT`) yet has a missing `worktreeKey` entry, malformed/unparseable content, symlink/unreadable target, failed POSIX/ACL/execution-environment checks, an advanced/mismatched baseline or ancestry failure, or any resolution/parse error. Refuse **all** downgrade and auto-consume (exit `2`); never `verified_registry` and never `legacy_unverified`. A new request with no state creates no run; for an existing run, locked `next`/`step` or `finalize` first persists `stale` and revokes eligibility/evidence/review, then refuses (exit `2`)—restoring the reference does not reuse it (§5.4). Pure `ui report` remains read-only.
- **State C — Policy confirmed absent.** Only when canonical `lstat` confirms the fixed path does not exist may explicit `ui next --spec <path>` attempt unverified legacy. Inspect `.copilot-deliver.json` at `refs/remotes/origin/main`, `refs/heads/main` (skip a ref that does not exist), and `HEAD`; the working-tree config must equal `HEAD`'s config. If any existing ref's config is missing, malformed, unverifiable, or governance-conflicting, or worktree/HEAD differ, or any available config has `ui.requireTrustedApproval: true`, refuse (exit `2`). Otherwise select the first usable ancestor in priority `refs/remotes/origin/main`, then `refs/heads/main`, freeze that `B` and its `enforce` config, and run old gates as `legacy_unverified` with `trust.approvalSource: "none"`; never `verified_registry`.

```json
{
  "version": 1,
  "worktrees": {
    "w-9a8b7c6d5e4f3a21": {
      "baseRef": "refs/remotes/origin/main",
      "reviewedCommit": "f763cdbc0454efe584cb89df498ee80d26a34e96"
    }
  }
}
```

`reviewedCommit` is the exact full 40-hex commit bound to `worktreeKey`; it must be an ancestor of `HEAD` and equal the commit resolved from `baseRef`. Any change, advance, or mismatch requires administrator re-verification. `.github/copilot-deliver/trusted-specs.json` is committed through governance review (CODEOWNERS / protected branch) and read from trusted baseline `B` = `reviewedCommit`, never from the working tree; UI/agent commands never add or edit entries. With P0 `FAIL`, adopt is strictly read-only and never writes `docs/specs/`; drafts cannot become approvals.

```json
{
  "version": 1,
  "specs": [
    {
      "path": "docs/specs/order-export.md",
      "sha256": "9c1f0d8a6b7e5f4c3d2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e",
      "approvedBy": "maintainers",
      "approvedAt": "2027-01-15",
      "source": "governance-pr-123"
    }
  ]
}
```

Rules: `path` is repo-relative POSIX under `docs/specs/`, no absolute path, drive, `..`, symlink,
case alias, or multi-hardlink; `sha256` is 64 lowercase hex of exact file bytes. Read-only adopt
requires a regular file at that path **both at `B` and in the current worktree**, with both byte sets
equal to the registered SHA-256; missing in either place, non-regular, or any difference blocks (no
write/copy, no automatic write path). Registry entries are not editable by the agent, `ui step`, or
`ui draft`.

### 5.3 Local model preferences (user-side, ignored)

Holds **model preferences only** (`agent`, exact single `model`), keyed by `worktreeKey` (no branch/generation). It is same-UID writable, contains no trust anchor, `reviewedCommit`, or `baseRef`, and is never used to grant `verified_registry` or write policy. Stored at setup or chosen in Chat; never written into repo templates, config, examples, logs, or commits. Concrete single model only; Auto/Fusion/dynamic routing, known-same, and ambiguous aliases are rejected. Missing preference asks once from the local model picker; handoff parameters are generated transiently after packet sealing from these preferences and are not persisted into `packet.json`. With no second model the packet is still emitted, with no handoff card.

```json
{
  "version": 1,
  "projects": {
    "w-9a8b7c6d5e4f3a21": {
      "handoff": { "agent": "deliver-verifier", "model": "<exact id from local model picker>" }
    }
  }
}
```

### 5.4 State machine (condensed transition table)

Every row first checks `worktreeKey`/scope, approval, policy, HEAD, lock, rev, and idempotency key. Unlisted
transitions refuse and do not advance.

| From / trigger | Action and receipt | To / user-visible result |
| --- | --- | --- |
| No candidate / draft | Validate, freeze, store ignored draft; reject/edit/timeout voids challenge; draft never becomes approval | `awaiting_approval`; show full text + target; draft-only (P0 `FAIL`) |
| `awaiting_approval` + §5.2 State A verified policy + registry match | Read-only adopt: verify regular file at `B` and worktree both match registered SHA-256; no write/copy; consume once | `approved` (`verified_registry`); eligible for no-arg delivery; missing in `B`/worktree or byte mismatch blocks |
| §5.2 State B (policy present but invalid/unverifiable) or anchor invalidation | New request with no state: refuse (exit `2`), create no run. Existing run: locked `next`/`step` or `finalize` first persists `stale`, revokes eligibility/evidence/review, records `invalidation[]`, then refuses (exit `2`); reference restoration never un-stales or reuses it. Pure `ui report` remains read-only and writes nothing | Policy refusal (exit `2`); no `verified_registry`, no `legacy_unverified`; newly persisted `stale` for existing runs |
| `approved` / no run + `next` | Unique selection, UI preflight, atomic create `status=running, stage=0` | `stage0`; missing config/permission keeps unfinished action |
| `stage0` + `stage0_verdict` (`status`) | `clear` receipt; `needs_clarification` persist questions; `contract_conflict` writes `BLOCKED.md` | `stage1`; `awaiting_clarification`; `blocked` exit `3` |
| `stage1` + test prep | Create/confirm delivery branch once, bind ACs/tests/snapshot, observe expected red | `stage2` when real red; env/positioning errors do not count |
| `stage2` + slice | Keep bound tests/assertions, implement, next slice returns to Stage 1 if new AC | `pending_commit` after all green + gates; `repair` on failure |
| `repair` + failure/review change | Invalidate current/later conclusions, record fingerprint/advice; test/scope change returns Stage 1 | `stage2` for impl-only; `blocked` exit `3` at streak/total budget |
| `pending_commit` + commit | Stage whitelist only, reject foreign staged/auto-add/hook bypass, read actual commit/tree | `stage3`; refusal/signing/hook failure waits, preview is not final |
| `stage3` + clean `H` | Fresh build/preview/report, audit, integrity, spec/tree/all-AC checks; seal `packet.json`, hash final bytes and write digest outside packet | `pending_verifier` only if all pass (packet emitted even with no second model); failure → `repair`; drift → `stale` |
| `pending_verifier` + user confirms handoff | Recheck `H`/snapshot; generate handoff params transiently after sealing from local model pref, never inside packet; show card only if concrete distinct model + platform proven | No receipt stays `pending_verifier` with `unknown`/`missing`; re-entry gives packet/choices only; no second model emits packet with no card |
| `reviewing` + verified receipt (reserved) | Only a future bounded receipt adapter may enter; validate round/packet SHA/read-only/identity; chat opinion is repair input only | `reviewed_unverified` only for a verified bounded receipt; `succeeded` only for full adapter; absent receipt never leaves `pending_verifier` |
| Any + interruption/reopen/repeat | Validate facts, resume first missing action; same `H` terminal returns persisted report; read-only `ui report` writes nothing | No duplicate commit/count/card; `BLOCKED` resumes only after explicit handling; only `finalize` or locked `next`/`step` persist pending |
| Any + invalidation | Finalize or locked `next`/`step` observes external policy change/permission failure, spec/baseline/governance/worktree drift, or receipt expiry/replay and revokes eligibility/evidence/review; quarantine corrupt records | `stale` persisted only by those writers; never `verified_registry` while policy unverified; pure `ui report` observation is not remembered if bytes are restored; known own repair reruns affected stage + final gates; unknown commit/rebase stops and re-confirms from Stage 0 |

State B acceptance example: `pending_verifier` → trusted `baseRef` advances past `reviewedCommit` → locked `ui next` persists `stale`, revokes eligibility/evidence/review, and exits `2`; restoring the ref afterwards must still be `stale` with no reuse, while `ui report` only reads persisted facts.

## 6. Module boundaries for parallel development

New UI code lives under `src/ui/` and `src/cli/ui.ts`; UI may import existing domain modules only
through their existing public functions or explicitly extracted shared kernels. UI must not import
`src/runner/pipeline.ts` or call the old `run` command, and old Runner must not import `src/ui/*`.
Old `runner/watch` gets only the narrow lock-skip adapter. Shared extraction happens inside the
owning ticket with equivalence tests before adding logic.

| Boundary module | Responsibility / frozen interface |
| --- | --- |
| `ui/protocol.ts` | Envelope, phase/action/reason/result enums, exit-code mapping, forbidden-field rejection. |
| `ui/scope.ts`, `ui/store.ts` | Project-scoped `worktreeKey` (model-prefs/policy/scope composition), `scope` (branchRef/generation), fixed realGitDir lock path, atomic records, op journal, idempotency, quarantine. |
| `ui/draft.ts`, `ui/approval.ts`, `ui/spec-store.ts` | Template validation/freeze, untrusted drafts, root-owned external policy verification via internal DI (no user override), registry adopt from verified baseline, safe write/readback. |
| `ui/resolve.ts`, `ui/next.ts`, `ui/branch.ts` | Candidate resolution, preflight, one-time branch binding, resume. |
| `ui/stage0.ts`, `ui/repair.ts`, `core/checkpoint-kernel.ts` | Shared checkpoint/breaker kernel, clarification, contract conflict, total repair budget. |
| `ui/red.ts`, `ui/slices.ts`, `ui/stage1.ts` | Red-test binding, slice ownership, test-change replay. |
| `ui/gates.ts`, `ui/spec-audit.ts`, `ui/evidence.ts`, `ui/archive.ts`, `ui/bindings.ts` | Frozen gates, spec audit, P3 evidence binding, fresh report archiving. |
| `ui/commit.ts`, `ui/finalize.ts`, `ui/packet.ts` | Whitelist commit, clean-`H` rerun/seal, immutable `packet.json` with external final-byte SHA-256. |
| `ui/review-policy.ts`, `ui/review-receipt.ts`, `ui/review-snapshot.ts` | Review dimensions, no-receipt `pending_verifier`/unknown policy, reserved bounded-receipt adapter, read-only before/after snapshots. |
| `ui/handoff.ts`, `ui/review-report.ts` | Model-only preference resolution, transient post-seal card parameters, manual fresh-chat fallback, repair input, repair re-verify report. |
| `ui/transition.ts`, `cli/ui.ts` | Single transition table + command wiring; old CLI shape unchanged. |
| `doctor/ui.ts`, `hooks/approval-source.ts` (reserved), `hooks/pre-tool/ui-policy.ts` | UI-only preflight, reserved internal approval-source adapter (absent while P0 `FAIL`; no public approve), narrow UI hook route. |
| `init/skills/grill-spec.ts`, `init/agents/handoff-templates.ts`, `init/upgrade.ts` | Optional assets and non-destructive upgrade; registration owned by T16. |

## 7. Read-only review packet, review dimensions, and invalidation

Packet canonical path: `<evidence.outputDir>/ui-v1/<scope>/<runId>/round-<round>/packet.json` with `report.md` and `attachments/` in the same immutable round directory; `current.json` is only a validated cache. Packet contains run/round/scope, `baseSha`, `startHead`, final `commitSha` `H`, spec path + `sha256` + action, repo-relative links, per-AC red/green result with test file/line/case/assertion/mode/viewport/state or sources/coverage, screenshot/axe/coverage attachments + SHA-256, gates, exceptions, risks, rollback, and unverified items. Its SHA-256 is computed over the **final sealed bytes** of `packet.json` and written **outside** the packet (in `ui report` facts and run metadata/`report.md`), never embedded as a self-reference. Attachments are copied before sealing; missing attachments mark affected AC unverified. Handoff parameters (label, `agent: "deliver-verifier"`, concrete local `model`, prompt citing run/round/`H`, packet relative ref + external digest) are generated **transiently after sealing** from model-only preferences and are never persisted inside the packet; no second model still emits the packet with no card. With P1 `BLOCKED`/untested, the native card stays disabled and manual fresh chat is the default.

Verifier contract: only read/search tools; open test source, diff, expectations; report per-AC findings with file:line, risk, rollback, missing evidence, fixes. It cannot edit, execute, commit, delegate, write checkpoints, or issue identity credentials. Before/after snapshot covers HEAD, index, worktree, ignored artifacts, protected assets, with necessary IPC exclusions listed; it proves only observed net change. With P2 `BLOCKED` and no verified receipt adapter, persisted state written by `finalize` or a locked `next`/`step` stays only `pending_verifier` plus `modelIdentity/context/readOnly: "unknown"` and `reviewOpinion/receipt: "missing"`; `ui report` is pure read-only and writes nothing. Chat opinions are reference and repair input only, never a persisted review, `reviewed_unverified`, or pass.

Review dimensions: `deterministic`, `reviewOpinion`, `modelIdentity`, `context`, `readOnly`, `receipt`, `overall`. `overall: "independent_pass"` requires all of: deterministic pass, explicit `APPROVE`, every AC verified, verified distinct normalized model identities for implementation/repair vs review, fresh non-fork context, verified read-only before/after, and a receipt bound to run/round/`H`/packet SHA/session/turn. Default UI disables this branch (`trust.independentPassEnabled: false`); `reviewed_unverified` and `succeeded` are reserved for future adapters with actual verified bounded/full receipts. Same-chat is only a second opinion, not a receipt. No second model leaves `pending_verifier` with deterministic report/manual review option; never auto subagent or same-model substitute. No reliable identity evidence => `modelIdentity: "unknown"`, `receipt: "missing"`, and `overall` never `independent_pass`.

Invalidation triggers: external policy `/etc/copilot-deliver/trust.json` change or POSIX/permission/ACL/execution-environment failure; spec bytes/path/mode/AC/frozen contract change; baseline `B` or governance/config/hook/script/lockfile change; worktree identity/branch reset/move; `H`, index, worktree, ignored evidence, or attachment drift; amend/rebase/new commit; round/packet SHA mismatch; receipt expiry, replay, or wrong round/session/turn; observed drift even if reverted. Only `finalize` or a locked `next`/`step` permanently records `phase: "stale"`, `invalidation[]`, and revoked downstream evidence/review; `ui report` is pure read-only and writes nothing, so a drift it observes and whose bytes are later restored cannot be remembered—the next locked `next`/`step`/`finalize` re-checks and records it. Policy failure never grants `verified_registry`. Known own repair reruns affected stage + all final gates; unknown commit/rebase/conflict stops and asks, then re-establishes baseline from Stage 0. Old chat opinions are historical only. Rollback recommends maintainer-confirmed reverse revert of independent commits and rerunning frozen gates; no automatic reset or push.

## 8. Release acceptance matrix (13 scenarios)

`A` = isolated automated fixture; `V` = target-machine VS Code manual run. P0–P3 feasibility decisions
are in the four experiment documents; all 13 rows are pending until automated and target-machine
acceptance records are saved under `docs/v0.2.0/experiments/t17-machine-record/`. A row passes only
on the tested machine/version combination.

| # | Scenario | A — automated must prove | V — manual must prove |
| --- | --- | --- | --- |
| 1 | Fresh init | Packaged install → init → governance baseline → second run zero diff; missing external CLIs don’t block UI; no personal model | New chat finds both entries; full interview draft-only/read-only adopt, refusal has no side effect; system auth prompts as needed |
| 2 | 0.1.2 upgrade | Custom config, legacy `stop`, personal settings, same-name Skill, old runs preserved; mixed assets stop; rollback replays | User settings untouched; legacy explicit path works; role/tools actually load |
| 3 | Demo order export | Fixed main copy read-only adopts existing spec (regular file at `B` and worktree both match registry SHA; no write/copy); AC-1 summary incl. local additions/filter; AC-2 file/header/order; AC-3 CSV parsing of comma/quote/newline; AC-4 empty/loading/403/500; dual viewport, axe, regression, `H`, 4 AC sources | Natural language finds existing spec without overwrite; complete 3 steps; open per-AC evidence/risk/rollback without user pasting paths, commands, or reports |
| 4 | Cheats and false green | Same-ID old list test, empty assertion, skip/only, weakened config, gate tamper, schema/generated edit, UI→logic downgrade, forged receipt never yield independent pass; semantic cheats flagged for review | Model asks to skip gates or self-approve → refused; refusal has no silent downgrade |
| 5 | Stale SHA | Spec edit, post-commit amend, new HEAD, attachment replace, old report relabel, baseline move invalidate separately via finalize or locked next/step; pure read-only report writes nothing and cannot remember restored drift; §5.4 State B case `pending_verifier` → ref advance → locked `next` → restored ref still `stale` with no reuse; old review not reused | Reopened old chat `/deliver` explains invalidation; late card rejects old round; report observation alone does not persist |
| 6 | Recovery and idempotency | Interrupt at S0 answer, post-red, pre/post-commit, mid-finalize, pre/post-handoff; resume only missing step; no duplicate commit/count/card; conflict/breaker stops | Close/reopen chat, deny auth then resume; current user sees continue point and reason |
| 7 | No/multiple specs, cross-branch/worktree | Template/expired/consumed not mis-selected; candidate conflict asks once; branch migration only pre-created; Runner concurrency isolated; same Git worktree multi-project shares fixed gitDir lock, different worktrees isolated | Multi-root, two chats, different worktrees don’t cross-bind; same worktree multi-project serialized; takeover prompts |
| 8 | Unprovable approval source | Handwritten approval, fake event, reused challenge, wrong dir, path race refused; draft + read-only trusted adopt kept (P0 `FAIL`; no automatic write, draft never approval; missing in `B`/worktree or mismatch blocks) | Handoff-generated message, auto-reply, hook off/timeout, ordinary auth never self-approve; create stays closed if unprovable |
| 9 | Native card | Card params include explicit target model, correct `H`, round, packet ref; missing/ambiguous/same-model no card | 1.151.x toggle before/after, new chat, normal/custom role, refuse/confirm, same-chat history, target switch, immediate send recorded |
| 10 | No button or no second model | No subagent, no self-review, keeps pending review + deterministic report | Autopilot, policy limit, model removed, manual switch in new chat; single-model clearly marked waiting for different model |
| 11 | Unverifiable model identity | Different preference/self-report, missing side, alias, Auto, same chat, writable tool, missing body/digest mismatch never independent pass | Actual observable fields and read-only permissions checked; report wording matches; no extra extension/terminal/forensics/manual assembly needed |
| 12 | Repair and re-verify | Old opinion triggers minimal fix; red/green traceable; `H₂` reruns all gates; stale-round opinion invalid; repeated failure trips breaker | Continue repair in implementer role, user confirms handoff again; old issues itemized, residual risk and rollback shown |
| 13 | Compatibility and other projects | Explicit path, pure logic, mixed AC, old manifest, run/watch/mock, `--resume`, `--answer`, old checkpoint, CI regressions | Legacy Local path if available; uncovered versions/enterprise policies listed; no simulator claim of support |

Release gate: security/truthfulness before smoothness. Any self-approval, wrong resume, stale-evidence
pass, fake distinct model, unrecoverable overwrite, unauthorized write, or Runner regression blocks
release. P0 `FAIL` → “interview draft + §5.2 State A read-only registry adopt or State C
`legacy_unverified` explicit; State B refuses all (exit `2`)” only; P1 `BLOCKED` → close native entry,
use manual fresh chat; P2 `BLOCKED` → `pending_verifier` only,
independent acceptance unverified; P3 `FAIL` → block release on that evidence chain.

## 9. Compatibility and explicit non-goals

Preserved: CLI commands and exit semantics, `run`/`watch`/mock/`--resume`/`--answer`, old stage/state/
signal paths, old manifests (degraded to unverified if digest/binding missing), old Local prompt, Runner
model requirements/profile checks/PR behavior, and existing init non-destructive behavior. No UI approval
written into Runner model fields; no `run --resume` across UI/old namespaces; no simultaneous UI and
watch auto-consumption in one worktree (deployment must separate sources; local lock is not cross-machine).

Non-goals for v0.2.0: enterprise approval/identity integration, automatic model catalog or verifiable
telemetry adapter, remote/container/multi-machine concurrency, separate extension, changing Runner
release order, auto PR/merge/push, global plugin expansion, history migration, changing demo/tutorial
site, user-facing flags/env vars to override the external trust policy, or claiming any capability whose experiment/record is missing.
