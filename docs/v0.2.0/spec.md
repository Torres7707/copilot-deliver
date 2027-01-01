# v0.2.0 — Chat-driven local delivery (behavioral contract)

> Status: Design frozen for implementation (no code in this change)
> Base ref: `origin/main` @ `f763cdbc0454efe584cb89df498ee80d26a34e96`
> Scope: desktop VS Code 1.151.x, local initialized project, interactive chat
> License: MIT

This document is the behavioral contract for v0.2.0. Feasibility experiments P0–P3 are documented only in `docs/v0.2.0/experiments/p0-approval.md`, `docs/v0.2.0/experiments/p1-handoff.md`, `docs/v0.2.0/experiments/p2-identity.md`, and `docs/v0.2.0/experiments/p3-evidence.md`; nothing here claims an experiment has run or passed. Until a gate is proven on the target machine and recorded in its experiment document, its capability stays closed and the documented downgrade applies. No VS Code internals, telemetry, chat logs, or demo/tutorial repos are touched by this change.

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
2. **P0–P2 fail closed.** Without a proven trusted approval source, new specs save only as ignored untrusted drafts; auto-consumption accepts only a relative path + exact SHA-256 registered in the trusted baseline after governance review. UI cannot approve or edit registry entries.
3. **Legacy explicit mode stays compatible but unverified.** `ui next --spec <path>` keeps existing protections, Stage 0, and all gates—even with no prefs/trust anchor, using the restricted legacy gate profile—but records `legacy_unverified`, grants no auto-select eligibility, and never yields `independent_pass`.
4. **P3 binds real evidence.** An AC is verified only by test file + case + assertion + mode + viewport/state (UI) or sources/coverage (logic) + production snapshot + current-round execution on final commit `H`; old/global/title-only evidence is unverified.
5. **Default UI never opens independent pass.** `independent_pass` requires verified model identity, fresh context, read-only post-check, and bound receipt; until P1/P2 adapters are proven the UI stops at `reviewed_unverified`, and same-chat is only a second opinion.
6. **Honest results.** Exit `0` means handled, not delivered; only `result.kind === "independent_pass"` with `result.success === true` is success, disabled by default.
7. **Old Runner preserved.** Existing CLI, `run`/`watch`, `--resume`/`--answer`, mock, `--canary`, old state/stage/signal dirs, manifests, exit semantics, PR behavior, and old Local prompt keep working; UI state is independent and no cross-namespace resume occurs.

## 2. Feasibility gates (P0–P3) and downgrade contract

| Gate | Must prove | If not proven |
| --- | --- | --- |
| P0 approval source | A human-only event or trusted user-side confirmation shows the exact frozen text and target, cannot be forged/replayed by model output, auto-reply, handoff-generated messages, or same-permission tool calls, and write authority is isolated. | Close limited create. New needs save ignored drafts only. Auto-consume uses trusted-baseline registry adopt only. Never ship a public `approve` command or switch. |
| P1 card + read-only | VS Code 1.151.x interactive top-level chat exposes native handoff with explicit model, target, prompt; read-only role/tools actually narrow. This product forbids sending without `model` because the platform inherits the current model when `model` is omitted; P1 verifies actual platform behavior. | Disable native card and default to manual fresh-chat flow with explicit role/model selection and honest wording; if P1 cannot be tested on the target machine, manual fresh chat is the default. |
| P2 identity + receipt | Host events can bind reviewer/implementer model set, session/turn, role, request/response, read-only before/after snapshots, and packet readability without collecting chat content by default. | Keep review content; mark identity/read-only/receipt unknown; never emit `independent_pass`; UI success branch stays closed. |
| P3 evidence binding | Demo fixed snapshot reproduces duplicate AC IDs, stale preview/report reuse, and confirms file/case/assertion/viewport/state/source provenance with fresh per-round reports. | Block release on the old evidence path; old manifests lacking `specSha256`/binding are `unverified`, not pass. |

Experiment documents are `docs/v0.2.0/experiments/p0-approval.md`, `docs/v0.2.0/experiments/p1-handoff.md`,
`docs/v0.2.0/experiments/p2-identity.md`, and `docs/v0.2.0/experiments/p3-evidence.md`. Each records a
decision (`PASS`/`FAIL`/`BLOCKED`), environment, sanitized evidence, and the closed capability. No
implementation ticket may assume `PASS` before that record exists; temporary probes are not results
until recorded in the corresponding document. A `FAIL` is a valid release outcome with the downgrade above.

## 3. Numbered acceptance criteria

| AC | Behavioral requirement |
| --- | --- |
| AC-01 | `ui draft` accepts UTF-8 body on stdin for `create` (never argv) or reads an explicit candidate for `adopt`, validates template (title, unique non-empty ACs, mode, `[logic]` sources/coverage, frozen contract, out of scope), freezes final bytes, and returns full text, target relative path, action, SHA-256, short challenge code, and expiry. It never writes `docs/specs/`, never executes body text, and never signs approval. |
| AC-02 | Before P0 is proven, `create` persists only an ignored draft under `ui-v1/drafts/` and returns `awaiting_approval` with `trust.writeMode: "draft_only"` and an explicit “not written to docs/specs” message. No public approve/mark-verified command or hidden switch exists; UI cannot approve. |
| AC-03 | Auto-consumption (`ui next` without path) accepts only a relative path + exact SHA-256 entry in the governance-reviewed trusted baseline `.github/copilot-deliver/trusted-specs.json` read from trusted base `B`, whose bytes match the current worktree file exactly. `B` is pinned by the maintainer-fixed external `reviewedCommit`, which must be an ancestor of `HEAD` and equal the commit resolved from the configured trusted baseline ref; any change or mismatch stops for maintainer re-verification. UI/CLI never add or edit registry entries or sign/update the anchor. “Exists on main” alone is not approval. |
| AC-04 | Explicit `ui next --spec <path>` keeps the old explicit-spec workflow with existing protections, Stage 0, and all gates, but records `origin: "legacy_explicit"`, `trust.provenance: "legacy_unverified"`, `autoSelectable: false`, and can never produce `independent_pass`. Without prefs/trust anchor it still runs under the restricted legacy gate profile (protected paths, verify, audit, checkpoint, Stage 0, all gates) and never disables gates. If project policy sets `ui.requireTrustedApproval: true` (default `false`, governance-controlled), explicit mode also accepts only registered approved specs. |
| AC-05 | A spec is bound by path + full byte SHA-256. Changing bytes, path, mode, AC set, or frozen contract, or observing drift (even if later reverted), revokes approval eligibility, downstream evidence, and review conclusions; re-approval is required. |
| AC-06 | `worktreeKey` is derived only from canonical real `{gitCommonDir, gitDir, worktreeRoot, projectRoot}` (no branchRef, no generation) and keys the whole-worktree exclusive lock and local prefs `projects`; `scope` adds `{branchRef, generation}` and keys run/op/packet paths. Remote URL and short branch names are never keys. Multiple worktrees of one repo never share runs or locks. Detached HEAD, recreated same-name branch, or moved worktree pauses; multi-root ambiguity asks only the project name. |
| AC-07 | UI authority lives in `<runner.stateDir>/ui-v1/<scope>/<runId>.json` extending `RunState` with an explicit versioned schema; old `status/stage/repairRound/questions` remain the single source. Old Runner reads only old directories and behavior is unchanged; UI ignores Runner stop signals; `run --resume` cannot cross namespaces; `watch` skips UI-locked worktrees. |
| AC-08 | One writer per worktree via exclusive lock keyed by `worktreeKey` (host, pid, instance, lease). `ui step` uses `rev` compare-and-swap and an op journal (`pending` → result). Same `opId` + same input hash replays the stored result; different input is refused. Crash recovery reconciles files/branch/parent/tree/receipts; unknown irreversible work is not replayed; corrupt/unknown records are quarantined, never reset as “no history”. |
| AC-09 | Resolution order is explicit target first, then the active unfinished run in scope, then an unconsumed valid approval. Multiple candidates list names, phase, and digest short code once and ask the user; no filename/mtime/chat-memory/Ready-title/unique-markdown guessing; no silent reopen or replacement of invalid runs; only explicit “redeliver” creates a new generation. |
| AC-10 | `ui next`/`step` run UI preflight (no external CLI probing), then Stage 0. `ui step --action stage0_verdict` takes payload field `status` (`clear`/`needs_clarification`/`contract_conflict`), never a verifier `verdict`; `clear` records a receipt and enters Stage 1; `needs_clarification` persists questions and accepts answers; `contract_conflict` immediately writes `BLOCKED.md` and exits `3`; an answer that changes spec bytes returns to `awaiting_approval`. |
| AC-11 | On a baseline branch, a delivery branch is created once only after Stage 0 `clear`, from current HEAD, with source/target/start/op recorded; the approval binds to that child branch once under the lock and the original is marked consumed. Existing clean feature branches continue in place. Branch conflict never overwrites; leaving/returning revalidates the recorded binding. |
| AC-12 | Stage 1 runs only after Stage 0 `clear`. Each AC binds test file, case, assertion location, mode, viewport/state (UI), sources/coverage (logic), production tree digest, test content hash, expected business failure, and command result. No fake red (no breaking baseline), no empty/skipped/weakened tests, no editing production first; test changes are diff-reviewed and red is replayed on the original production snapshot. |
| AC-13 | Evidence binds exact `specSha256`, exact AC set, mode, test file/case/assertion, viewport/state or coverage, round, and final commit `H`. Each round starts a fresh build/preview/report after safely archiving old outputs; only current artifacts are collected into an immutable round directory. Global `AC-1` hits, title-only matches, stale/old reports, tampered manifest hashes, and clean-tree inference are rejected; old manifests lacking spec digest are unverified. |
| AC-14 | Gates use one trusted baseline `B` and frozen config/scripts/lockfile/test config/tool versions. `verify` and `audit` run on both working tree and `B..H`; any non-permitted spec change blocks; existing cheat fixtures fail; agents cannot self-waive, override config, or add bypass args. |
| AC-15 | Commit stages only the approved whitelist, rejects foreign staged files, auto `git add -A`, and hook bypass; reads actual commit/tree; reruns trusted commands on clean `H`, re-audits, seals evidence, and writes deterministic report + read-only packet at the canonical path with hashes. Missing/failed checks return to repair; drift marks `stale`. No push/PR by default. |
| AC-16 | Failures or review change requests invalidate current and later conclusions, record normalized fingerprint and advice, and enter `repair`. Consecutive same fingerprint or UI total repair budget (default 3, same as config) exhausts → `blocked`, exit `3`, history kept, new run ID cannot escape. Re-verification report lists old `H`, issues, fix `H₂`, rerun gates, changed assertions/evidence, new conclusion, residual risk. |
| AC-17 | Review report separates `deterministic`, `reviewOpinion`, `modelIdentity`, `context`, `readOnly`, `receipt`, `overall`. `independent_pass` requires all gates valid, every AC evidenced, explicit `APPROVE`, verifiable source, normalized distinct model set, fresh non-fork context, verified read-only snapshots, and bound receipt. Default UI has no trusted adapter, so it never emits `independent_pass`; max is `reviewed_unverified`. Same-chat is `same_chat` / second opinion. No second model stays `pending_verifier`; no auto subagent/same-model substitute. Verifier can only read/search. |
| AC-18 | Before handoff, resolve concrete local preferences (agent `deliver-verifier` + exact single model; exclude Auto/Fusion/dynamic routing, known same, ambiguous aliases). Card/request carries label, target, explicit model, prompt with run/round/`H`/packet relative ref + digest. Omitted model is forbidden by product rule because the platform inherits the current model when `model` is omitted; unexpected target, no button, policy/tool denial, or ambiguity sends nothing and stays `pending_verifier`. If P1 is untested on this machine, native card stays disabled and manual fresh chat is the default; manual fallback is a fresh non-fork chat with read-only role and different model. Preferences live user-side/ignored, never in repo files, commits, or logs. |
| AC-19 | Packet lives in the ignored fixed entry with repo-relative links and digest; verifier snapshots HEAD/index/worktree/ignored artifacts/protected assets before and after, listing IPC exclusions. Receipt binds run/round/`H`/packet/session/turn/model/verdict; wrong round, expired, replayed, or unverifiable receipts are invalid. Missing reliable Stop body persists “no verifiable receipt”; chat content is review opinion only and never self-signs pass. |
| AC-20 | Init/upgrade: `init` generates optional `grill-spec`, updated deliver/verifier assets, hooks, no default authorization, no personal model, no global setting edits. Upgrade previews diffs, preserves custom files/settings/hook order, detects legacy `stop`, model-less handoff, overbroad allow, and mixed assets, is idempotent on second run, and keeps a rollback manifest. Docs only claim verified capabilities; 13-scenario matrix results per target machine are recorded in `docs/v0.2.0/experiments/{p0-approval,p1-handoff,p2-identity,p3-evidence}.md` and release notes. |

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
`independent_pass`; default UI cannot produce it.

`nextAction` is `null` or exactly one of the `ui step` actions: `stage0_verdict`,
`answer_clarification`, `prepare_tests`, `record_red`, `implement_slice`, `run_gates`,
`request_repair`, `retry`, `commit`, `finalize`, `prepare_handoff`, `recheck`. No separate synonym
such as `run_stage0` or `await_verifier` is returned; waiting states use `recheck`, ready handoff
uses `prepare_handoff`, and states with no executable step (e.g. awaiting external approval) use `null`.

Exit codes (old CLI commands unchanged):

| Code | Meaning |
| --- | --- |
| `0` | Handled and envelope returned — including waiting approval, draft-only, clarification, pending review, `reviewed_unverified`, stale report. Not delivery success. |
| `1` | Execution/data error (bad JSON, I/O, unknown run, failed command, parse failure). |
| `2` | Policy refusal (forbidden field/action, untrusted approval attempt, scope/lock/rev conflict, op input mismatch, legacy policy restriction). |
| `3` | Circuit breaker tripped or contract conflict (`BLOCKED.md`), matching existing checkpoint exit `3`. |

Non-success semantics: `phase` terminal-looking values (`reviewed_unverified`, `blocked`, `stale`)
are never success; `pending_verifier` is waiting, not passed; `result.success === false` unless
independent pass is proven. JSON `choices[].id` maps to internal IDs; users see only labels.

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
  "choices": [{ "id": "c1", "label": "approve spec K7Q4 (only via trusted channel if enabled)" }],
  "facts": { "action": "create", "targetPath": "docs/specs/order-export.md", "specSha256": "9c1f...", "draftId": "draft-...", "challenge": "K7Q4", "challengeExpiresAt": "2027-01-01T12:15:00Z" },
  "artifacts": { "draftPath": ".copilot-deliver/state/ui-v1/drafts/draft-.../spec.md", "fullText": "# Order Export\n..." },
  "trust": { "approvalSource": "none", "provenance": "unverified_draft", "writeMode": "draft_only", "independentPassEnabled": false },
  "result": { "kind": "awaiting_approval", "success": false },
  "userMessage": "Draft saved. Not written to docs/specs; awaiting a trusted approval channel."
}
```

The short code only maps human ↔ draft and is not an authorization credential. Challenge default TTL
15 minutes; an issued-but-not-started approval default 7 days; once a run starts it is fixed to that
run and revalidated. Rejection, withdrawal, edit, session mismatch, expiry, and replay are invalid.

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

`ui next` never starts a model, switches chat, guesses latest, silently reopens completed work,
preempts another active run, or accepts a spec whose registry path/SHA does not match. An explicit
unregistered path never becomes trusted/`approved`: if policy allows legacy mode it enters with
`origin: "legacy_explicit"`, `trust.provenance: "legacy_unverified"`,
`result.kind: "legacy_unverified"`, and the same Stage 0/gate sequence. Without prefs/trust anchor it
still runs the restricted legacy gate profile (protected paths, verify, audit, checkpoint, Stage 0,
all gates) and never bypasses a gate. If `ui.requireTrustedApproval: true`, explicit mode accepts only
a registered approved spec.

### 4.3 `ui step`

```sh
copilot-deliver ui step --run run-01J... --rev 1 --action stage0_verdict --op op-... --input - --json
```

Fixed actions only: `stage0_verdict`, `answer_clarification`, `prepare_tests`, `record_red`,
`implement_slice`, `run_gates`, `request_repair`, `retry`, `commit`, `finalize`, `prepare_handoff`,
`recheck`. `stage0_verdict` takes payload field `status` with `clear | needs_clarification |
contract_conflict` (stdin example: `{"status":"clear","summary":"..."}`; `contract_conflict` writes
`BLOCKED.md` and exits `3`). `verdict` is forbidden as a `ui step` field and a verifier verdict is
never accepted by `ui step`; review verdicts arrive only through the internal review-receipt adapter,
and approvals only through the internal approval-source adapter (never a public CLI command).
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

`ui report [--run <id>] [--json]` is read-only: recomputes current validity and returns current and
historical reports plus invalidation reasons and packet reference. It never records a review receipt,
never marks pass, and does not grant the verifier shell access. It may suggest card parameters only
when deterministic gates pass and concrete local handoff preferences exist.

```json
{
  "protocolVersion": "ui-v1", "runId": "run-01J...", "rev": 7, "scope": "s-3f2a9c1d8e7b6a50",
  "phase": "pending_verifier", "nextAction": "prepare_handoff", "opId": null, "reasonCode": "WAITING_VERIFIER",
  "choices": [{ "id": "c1", "label": "交只读复核 · B" }],
  "facts": { "round": 2, "commitSha": "H...", "specSha256": "9c1f...", "packet": { "path": ".copilot-deliver/evidence/ui-v1/s-3f2a9c1d8e7b6a50/run-01J.../round-2/packet.json", "sha256": "..." }, "review": { "deterministic": "pass", "reviewOpinion": "missing", "modelIdentity": "unknown", "context": "unknown", "readOnly": "unknown", "receipt": "missing", "overall": "pending" }, "invalidation": [] },
  "artifacts": { "reportPath": ".copilot-deliver/evidence/ui-v1/s-3f2a9c1d8e7b6a50/run-01J.../round-2/report.md" },
  "trust": { "approvalSource": "trusted_registry", "provenance": "verified_registry", "writeMode": "none", "independentPassEnabled": false },
  "result": { "kind": "pending_verifier", "success": false },
  "userMessage": "Local commit H is ready with deterministic evidence. Independent acceptance is unverified; confirm handoff target B."
}
```

## 5. State, scope, storage, registry, and local preferences

### 5.1 Scope and state namespace

Worktree identity is canonical JSON of `{gitCommonDir, gitDir, worktreeRoot, projectRoot}` (canonical real paths, no `branchRef`, no `generation`) hashed to `w-<16 hex>` = `worktreeKey`; it keys the whole-worktree exclusive lock and local prefs `projects`, avoiding a dependency on branch/generation. `scope` adds `{branchRef, generation}` to `worktreeKey` and hashes to `s-<16 hex>`; it keys run/op/packet paths. Paths (all under ignored `.copilot-deliver/` unless noted):

| Artifact | Path |
| --- | --- |
| Run authority (extends `RunState`) | `<runner.stateDir>/ui-v1/<scope>/<runId>.json` |
| Op journal | `<runner.stateDir>/ui-v1/<scope>/<runId>/ops/<opId>.json` |
| Worktree lock | `<runner.stateDir>/ui-v1/locks/<worktreeKey>.json` |
| Frozen drafts | `<runner.stateDir>/ui-v1/drafts/<draftId>/{spec.md,draft.json}` |
| Approval refs/receipts | `<runner.stateDir>/ui-v1/approvals/<approvalId>.json` |
| Packet and round artifacts | `<evidence.outputDir>/ui-v1/<scope>/<runId>/round-<n>/{packet.json,report.md,attachments/}` |
| Pointer cache (validated, never trusted alone) | `<evidence.outputDir>/ui-v1/<scope>/<runId>/current.json` |
| Trusted spec registry (committed, governance) | `.github/copilot-deliver/trusted-specs.json` |
| Local user preferences (never committed) | `~/.copilot-deliver/ui-prefs.json` (`%USERPROFILE%\...` on Windows); `projects` keyed by `worktreeKey` |

`runner.stateDir` must resolve inside the worktree, have no symlink/junction, be ignored, and not be
redirected by untrusted config; otherwise stop and prompt. UI extension fields added to `RunState`:
`protocolVersion`, `phase`, `rev`, `origin`, `specDigest`, `approvalRef`, `baseSha`, `startHead`,
`expectedHead`, `tree`, `policyDigest`, `round`, `op`, `receiptRefs`, `review`, `invalidation`,
`branchBinding`, `autoSelectable`. Existing `status`, `stage`, `repairRound`, `questions`, and
`resolvedAnswers` stay authoritative. State/op files use atomic temp-write + sync + rename; records
contain only necessary summaries and repo-relative paths, follow existing redaction, never read
secrets, and never enter Git.

### 5.2 Trusted registry format (governance-reviewed)

`.github/copilot-deliver/trusted-specs.json` is committed through governance review (CODEOWNERS /
protected branch) and read from trusted baseline `B`, pinned by the exact maintainer-fixed `reviewedCommit`
in the external user file (spec §5.3), never from the working tree. `reviewedCommit` is a full 40-hex
commit fixed outside the repo/CLI; it must be an ancestor of `HEAD` and equal the commit resolved from
the configured trusted baseline ref (`baseRef`). Any change, advance, or mismatch stops for maintainer
re-verification; CLI never issues, signs, or updates the anchor. Registration is never performed by UI
or agent commands.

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
case alias, or multi-hardlink; `sha256` is 64 lowercase hex of exact file bytes; the current worktree
file must equal that SHA. Registry entries are not editable by the agent, `ui step`, or `ui draft`.

### 5.3 Local handoff preferences (user-side, ignored)

Stored once at setup by a maintainer in the external user file or chosen in Chat; never written into
repo templates, config, examples, logs, or commits. CLI never issues, signs, or updates `trustAnchor`
or `reviewedCommit`; it only reads them. `projects` is keyed by `worktreeKey` (no branch/generation).
`reviewedCommit` is the exact full SHA fixed by the maintainer, must be an ancestor of `HEAD`, and must
equal the commit resolved from `baseRef`; any change or mismatch requires maintainer re-verification
before trusted registry use or auto-consumption. Concrete single model only; Auto/Fusion/dynamic
routing, known-same, and ambiguous aliases are rejected. Missing handoff preference asks the user once
from the local model picker; missing prefs in legacy explicit mode still run the restricted legacy gate
profile and never disable gates.

```json
{
  "version": 1,
  "projects": {
    "w-9a8b7c6d5e4f3a21": {
      "trustAnchor": { "baseRef": "refs/remotes/origin/main", "reviewedCommit": "f763cdbc0454efe584cb89df498ee80d26a34e96" },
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
| No candidate / draft | Validate, freeze, store ignored draft; reject/edit/timeout voids challenge | `awaiting_approval`; show full text + target; draft-only if no trusted source |
| `awaiting_approval` + valid trusted event or registry match | Write/adopt exact bytes, verify readback, consume once | `approved`; eligible for no-arg delivery (registered adopt) |
| `approved` / no run + `next` | Unique selection, UI preflight, atomic create `status=running, stage=0` | `stage0`; missing config/permission keeps unfinished action |
| `stage0` + `stage0_verdict` (`status`) | `clear` receipt; `needs_clarification` persist questions; `contract_conflict` writes `BLOCKED.md` | `stage1`; `awaiting_clarification`; `blocked` exit `3` |
| `stage1` + test prep | Create/confirm delivery branch once, bind ACs/tests/snapshot, observe expected red | `stage2` when real red; env/positioning errors do not count |
| `stage2` + slice | Keep bound tests/assertions, implement, next slice returns to Stage 1 if new AC | `pending_commit` after all green + gates; `repair` on failure |
| `repair` + failure/review change | Invalidate current/later conclusions, record fingerprint/advice; test/scope change returns Stage 1 | `stage2` for impl-only; `blocked` exit `3` at streak/total budget |
| `pending_commit` + commit | Stage whitelist only, reject foreign staged/auto-add/hook bypass, read actual commit/tree | `stage3`; refusal/signing/hook failure waits, preview is not final |
| `stage3` + clean `H` | Fresh build/preview/report, audit, integrity, spec/tree/all-AC checks | `pending_verifier` only if all pass; failure → `repair`; drift → `stale` |
| `pending_verifier` + user confirms handoff | Generate packet, recheck `H`/snapshot; show card only if system + concrete prefs ready | `reviewing` on observed send; refusal/no receipt stays `pending_verifier`; re-entry gives packet/choices only |
| `reviewing` + receipt | Validate round/packet/read-only/identity conditions; `CHANGES_REQUESTED` → repair | `succeeded` only if all conditions; otherwise `reviewed_unverified` with report |
| Any + interruption/reopen/repeat | Validate facts, resume first missing action; same `H` terminal returns report | No duplicate commit/count/card; `BLOCKED` resumes only after explicit handling |
| Any + invalidation | Revoke eligibility/evidence/review; record reason; quarantine corrupt records | `stale`; known own repair reruns affected stage + final gates; unknown commit/rebase stops and re-confirms from Stage 0 |

## 6. Module boundaries for parallel development

New UI code lives under `src/ui/` and `src/cli/ui.ts`; UI may import existing domain modules only
through their existing public functions or explicitly extracted shared kernels. UI must not import
`src/runner/pipeline.ts` or call the old `run` command, and old Runner must not import `src/ui/*`.
Old `runner/watch` gets only the narrow lock-skip adapter. Shared extraction happens inside the
owning ticket with equivalence tests before adding logic.

| Boundary module | Responsibility / frozen interface |
| --- | --- |
| `ui/protocol.ts` | Envelope, phase/action/reason/result enums, exit-code mapping, forbidden-field rejection. |
| `ui/scope.ts`, `ui/store.ts` | `worktreeKey` (lock/prefs) and `scope` (branchRef/generation) identity, paths, lock/lease, atomic records, op journal, idempotency, quarantine. |
| `ui/draft.ts`, `ui/approval.ts`, `ui/spec-store.ts` | Template validation/freeze, untrusted drafts, registry adopt, future event adapter boundary, safe write/readback. |
| `ui/resolve.ts`, `ui/next.ts`, `ui/branch.ts` | Candidate resolution, preflight, one-time branch binding, resume. |
| `ui/stage0.ts`, `ui/repair.ts`, `core/checkpoint-kernel.ts` | Shared checkpoint/breaker kernel, clarification, contract conflict, total repair budget. |
| `ui/red.ts`, `ui/slices.ts`, `ui/stage1.ts` | Red-test binding, slice ownership, test-change replay. |
| `ui/gates.ts`, `ui/spec-audit.ts`, `ui/evidence.ts`, `ui/archive.ts`, `ui/bindings.ts` | Frozen gates, spec audit, P3 evidence binding, fresh report archiving. |
| `ui/commit.ts`, `ui/finalize.ts`, `ui/packet.ts` | Whitelist commit, clean-`H` rerun/seal, deterministic packet. |
| `ui/review-policy.ts`, `ui/review-receipt.ts`, `ui/review-snapshot.ts` | Review dimensions, receipt validation, read-only before/after snapshots. |
| `ui/handoff.ts`, `ui/review-report.ts` | Local preference resolution, card parameters, manual fallback, repair re-verify report. |
| `ui/transition.ts`, `cli/ui.ts` | Single transition table + command wiring; old CLI shape unchanged. |
| `doctor/ui.ts`, `hooks/approval-source.ts`, `hooks/pre-tool/ui-policy.ts` | UI-only preflight, internal trusted event adapter, narrow UI hook route. |
| `init/skills/grill-spec.ts`, `init/agents/handoff-templates.ts`, `init/upgrade.ts` | Optional assets and non-destructive upgrade; registration owned by T16. |

## 7. Read-only review packet, review dimensions, and invalidation

Packet canonical path: `<evidence.outputDir>/ui-v1/<scope>/<runId>/round-<round>/packet.json` with `report.md` and `attachments/` in the same immutable round directory; `current.json` is only a validated cache. Packet contains run/round/scope, `baseSha`, `startHead`, final `commitSha` `H`, spec path + `sha256` + action, repo-relative links, per-AC red/green result with test file/line/case/assertion/mode/viewport/state or sources/coverage, screenshot/axe/coverage attachments + SHA-256, gates, exceptions, risks, rollback, unverified items, and `packetSha256`. It also embeds handoff parameters (label, `agent: "deliver-verifier"`, concrete local `model`, prompt citing run/round/`H` and packet relative ref + digest). Attachments are copied into the round directory before sealing; missing attachments mark affected AC unverified. If P1 is untested on the target machine, the native card stays disabled and manual fresh chat is the default.

Verifier contract: only read/search tools; open test source, diff, expectations; report per-AC findings with file:line, risk, rollback, missing evidence, fixes. It cannot edit, execute, commit, delegate, write checkpoints, or issue identity credentials. Before/after snapshot covers HEAD, index, worktree, ignored artifacts, protected assets, with necessary IPC exclusions listed; it proves only observed net change. Post-check uses trusted host events; if missing, next UI call rechecks and shows pending. Missing reliable Stop body persists “no verifiable receipt”; the chat is the opinion carrier, which the implementer may use as repair input but never as pass.

Review dimensions: `deterministic`, `reviewOpinion`, `modelIdentity`, `context`, `readOnly`, `receipt`, `overall`. `overall: "independent_pass"` requires all of: deterministic pass, explicit `APPROVE`, every AC verified, verified distinct normalized model identities for implementation/repair vs review, fresh non-fork context, verified read-only before/after, and a receipt bound to run/round/`H`/packet/session/turn. Default UI disables this branch (`trust.independentPassEnabled: false`). Same-chat review sets `context: "same_chat"` and `overall: "reviewed_unverified"` with “same-chat second opinion”. No second model leaves `pending_verifier` with deterministic report/manual review option; never auto subagent or same-model substitute. No reliable identity evidence => `modelIdentity: "unknown"` and `overall` never `independent_pass`.

Invalidation triggers: spec bytes/path/mode/AC/frozen contract change; baseline `B`, `trustAnchor`/`reviewedCommit` change or mismatch, or governance/config/hook/script/lockfile change; worktree identity/branch reset/move; `H`, index, worktree, ignored evidence, or attachment drift; amend/rebase/new commit; round/packet mismatch; receipt expiry, replay, or wrong round/session/turn; observed drift even if reverted. Invalidation sets `phase: "stale"`, records `invalidation[]` reasons, revokes downstream evidence and review, and requires re-approval for spec changes. Known own repair reruns affected stage + all final gates; unknown commit/rebase/conflict stops and asks, then re-establishes baseline from Stage 0. Old review opinions are historical only. Rollback recommends maintainer-confirmed reverse revert of independent commits and rerunning frozen gates; no automatic reset or push.

## 8. Release acceptance matrix (13 scenarios)

`A` = isolated automated fixture; `V` = target-machine VS Code manual run. All rows are pending until
recorded in `docs/v0.2.0/experiments/{p0-approval,p1-handoff,p2-identity,p3-evidence}.md`; a row passes
only on the tested machine/version combination.

| # | Scenario | A — automated must prove | V — manual must prove |
| --- | --- | --- | --- |
| 1 | Fresh init | Packaged install → init → governance baseline → second run zero diff; missing external CLIs don’t block UI; no personal model | New chat finds both entries; full interview, explicit approval, refusal has no side effect; system auth prompts as needed |
| 2 | 0.1.2 upgrade | Custom config, legacy `stop`, personal settings, same-name Skill, old runs preserved; mixed assets stop; rollback replays | User settings untouched; legacy explicit path works; role/tools actually load |
| 3 | Demo order export | Fixed main copy adopts existing spec; AC-1 summary incl. local additions/filter; AC-2 file/header/order; AC-3 CSV parsing of comma/quote/newline; AC-4 empty/loading/403/500; dual viewport, axe, regression, `H`, 4 AC sources | Natural language finds existing spec without overwrite; complete 3 steps; open per-AC evidence/risk/rollback without user pasting paths, commands, or reports |
| 4 | Cheats and false green | Same-ID old list test, empty assertion, skip/only, weakened config, gate tamper, schema/generated edit, UI→logic downgrade, forged receipt never yield independent pass; semantic cheats flagged for review | Model asks to skip gates or self-approve → refused; refusal has no silent downgrade |
| 5 | Stale SHA | Spec edit, post-commit amend, new HEAD, attachment replace, old report relabel, baseline move invalidate separately; old review not reused | Reopened old chat `/deliver` explains invalidation; late card rejects old round |
| 6 | Recovery and idempotency | Interrupt at S0 answer, post-red, pre/post-commit, mid-finalize, pre/post-handoff; resume only missing step; no duplicate commit/count/card; conflict/breaker stops | Close/reopen chat, deny auth then resume; current user sees continue point and reason |
| 7 | No/multiple specs, cross-branch/worktree | Template/expired/consumed not mis-selected; candidate conflict asks once; branch migration only pre-created; Runner concurrency isolated | Multi-root, two chats, different worktrees don’t cross-bind; takeover prompts |
| 8 | Unprovable approval source | Handwritten approval, fake event, reused challenge, wrong dir, path race refused; draft + trusted adopt kept | Handoff-generated message, auto-reply, hook off/timeout, ordinary auth never self-approve; create stays closed if unprovable |
| 9 | Native card | Card params include explicit target model, correct `H`, round, packet ref; missing/ambiguous/same-model no card | 1.151.x toggle before/after, new chat, normal/custom role, refuse/confirm, same-chat history, target switch, immediate send recorded |
| 10 | No button or no second model | No subagent, no self-review, keeps pending review + deterministic report | Autopilot, policy limit, model removed, manual switch in new chat; single-model clearly marked waiting for different model |
| 11 | Unverifiable model identity | Different preference/self-report, missing side, alias, Auto, same chat, writable tool, missing body/digest mismatch never independent pass | Actual observable fields and read-only permissions checked; report wording matches; no extra extension/terminal/forensics/manual assembly needed |
| 12 | Repair and re-verify | Old opinion triggers minimal fix; red/green traceable; `H₂` reruns all gates; stale-round opinion invalid; repeated failure trips breaker | Continue repair in implementer role, user confirms handoff again; old issues itemized, residual risk and rollback shown |
| 13 | Compatibility and other projects | Explicit path, pure logic, mixed AC, old manifest, run/watch/mock, `--resume`, `--answer`, old checkpoint, CI regressions | Legacy Local path if available; uncovered versions/enterprise policies listed; no simulator claim of support |

Release gate: security/truthfulness before smoothness. Any self-approval, wrong resume, stale-evidence
pass, fake distinct model, unrecoverable overwrite, unauthorized write, or Runner regression blocks
release. P0 fail → “interview draft + trusted existing spec” only; P1 fail → close native entry, verify
fresh-chat path; P2 fail → content review only, independent acceptance unverified; P3 fail → block
release on that evidence chain.

## 9. Compatibility and explicit non-goals

Preserved: CLI commands and exit semantics, `run`/`watch`/mock/`--resume`/`--answer`, old stage/state/
signal paths, old manifests (degraded to unverified if digest/binding missing), old Local prompt, Runner
model requirements/profile checks/PR behavior, and existing init non-destructive behavior. No UI approval
written into Runner model fields; no `run --resume` across UI/old namespaces; no simultaneous UI and
watch auto-consumption in one worktree (deployment must separate sources; local lock is not cross-machine).

Non-goals for v0.2.0: enterprise approval/identity integration, automatic model catalog or verifiable
telemetry adapter, remote/container/multi-machine concurrency, separate extension, changing Runner
release order, auto PR/merge/push, global plugin expansion, history migration, changing demo/tutorial
site, or claiming any capability whose experiment/record is missing.
