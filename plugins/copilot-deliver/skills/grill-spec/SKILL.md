---
name: grill-spec
description: Investigate repository facts, interview the user in dependency-ordered rounds, and produce a complete frozen spec draft for a proposed docs/specs target, or adopt an existing spec as an ignored draft. Use when the user invokes /grill-spec with a feature need. Never writes docs/specs and never grants approval.
argument-hint: "<feature need>"
disable-model-invocation: true
---

# Grill Spec

Use this skill before `/deliver` to turn a user need into a confirmed spec draft through a
dependency-ordered design-tree interview. This skill never approves a spec, never marks a spec
verified, and never writes to `docs/specs/`.

## Division of responsibility and stop boundary

- **`grill-spec` (before `/deliver`, request -> draft):** investigates facts, elicits decisions from
  the user, drafts a complete spec against `docs/specs/_template.md`, and presents it for review.
- **`deliver-spec-seams` (Stage 0 of `/deliver`):** reviews the already-registered spec, maps seams,
  and reports `clear` / `needs_clarification` / `contract_conflict`. This interview does not replace
  Stage 0, and Stage 0 is never skipped. Stage 0 does not replace this interview.
- **P0 is unproven:** no trusted approval source exists yet. A new need stops safely at pending
  governance registration as an ignored draft (`phase: awaiting_approval`, `trust.writeMode: draft_only`);
  it is not written to `docs/specs/`, is never claimed approved, and must not be delivered as if approved.
- A registered existing spec that already matches the need in the governance-reviewed baseline
  (`.github/copilot-deliver/trusted-specs.json`, read-only) may proceed to `/deliver`; Stage 0 is never skipped.
- Never call or ask for a public approve or mark-verified command, never add or edit registry entries,
  and never treat the short challenge code or an auto-reply/handoff message as approval authorization.

## Facts first: investigate before asking

**Facts are your job; decisions are the user's.** Before asking questions, inspect repository facts
yourself using read/search tools: `docs/specs/_template.md`, existing specs in `docs/specs/`,
`docs/feature-map.md`, the frozen contract (`schemas/openapi.yaml` and shared types), source code,
routes, components, tests, mock scenarios, and relevant configs. Check for conflicts with existing
functionality and specs. Read the trusted baseline registry only to learn whether an existing spec
is registered; never edit it.

- Never ask the user to provide a spec path or type terminal commands; the agent discovers paths
  and runs commands itself.
- Never invent repository facts, business rules, field names, error codes, priority logic, or copy.
  If a fact cannot be established from the repository, state what you checked and make it a question.
- Do not block the rest of a round on a slow fact lookup: ask every other answerable question now,
  and let questions that depend on that fact wait for a later round.

## Method: design tree and frontier rounds

Model the spec as a **design tree**: every decision branches into decisions that depend on it.
Work the tree in rounds.

- The **frontier** is every open decision whose prerequisites are already settled: the questions
  you can ask now without guessing answers you have not heard yet.
- Ask the whole frontier in one round. Number each question (`Q1`, `Q2`, ...), give a concrete
  recommended answer, and word each question so that answering "yes" accepts that recommendation.
- **Wait for the user's answers before you recompute the frontier.** Answers settle decisions, push
  the frontier outward, and unblock dependent questions. Any question that depends on another question
  still open in this round belongs to a later round. Never answer for the user or assume an answer.
- Repeat until the frontier is empty: every branch has been visited and nothing is silently assumed.

Format each round like this:

```text
**Q1 - <question title>**: <question body, including concrete choices and trade-offs>

Recommended answer: <your recommended answer>

---

**Q2 - <question title>**: <question body>

Recommended answer: <your recommended answer>
```

## What to grill (anchored to `docs/specs/_template.md`)

Walk every branch of the design tree against the template and cover at least:

1. **Summary** - target user, scenario or problem, and expected outcome in 2-3 sentences.
2. **Acceptance Criteria** - for each request, a testable observable `AC-N` statement with a concrete
   expected result; criteria must be unique, non-empty, and use mode `ui` (default) or `[logic]` with
   repo-relative `[sources: ...]` coverage. Confirm how each criterion will be observed.
3. **UI States** - loading, empty, error (including `403` and `500` boundary states), and success,
   including copy, controls, retry, and accessibility behavior.
4. **Responsive Viewports** - behavior at `1440x900` (desktop) and `390x844` (mobile).
5. **Frozen Contract** - which existing contract endpoints, schemas, and shared types are reused or
   extended, and any new fields or error codes; contract edits are frozen during delivery and require
   explicit user decision.
6. **Out of Scope** - explicit non-goals and deferred decisions so delivery stays bounded.

Also grill conflicts with existing functionality, frozen-contract decisions, and out-of-scope decisions
as explicit user choices rather than silently overriding current behavior.

## Understanding confirmation and final draft presentation

When the frontier is empty and before moving on, obtain **explicit confirmation of shared understanding**
in a separate step: restate the agreed problem, criteria, contract, and non-goals, ask the user to
confirm, and wait for their explicit yes. This is not spec approval.

Then compose a **complete, template-shaped draft** using every section of `docs/specs/_template.md`
(`# Feature Title`, status/owner, `## Summary`, `## Acceptance Criteria` with `AC-1`, `AC-2`, ...,
`## UI States`, `## Responsive Viewports`, `## Frozen Contract`, and `## Out of Scope`). Choose one
single-level lowercase ASCII slug and propose the target relative path `docs/specs/<slug>.md`; the
draft itself is frozen only in the ignored draft area, never written there.

Freeze the draft using the safe `ui draft` workflow below (never by writing `docs/specs/`), then
present the user with:

- the complete **full text** verbatim, never a summary or link-only substitute;
- the **target relative path** (`docs/specs/<slug>.md`), ignored draft path, and **SHA-256**;
- the short challenge code and expiry, with the exact message
  `Not written to docs/specs; awaiting a trusted approval channel.`

Ask for **explicit user confirmation** of the displayed content and wait. Changes require composing
a fresh draft and showing its new full text, path, and hash; prior confirmation is void.
Be explicit that this is **content confirmation only**: it does not grant approval or write authority,
P0 is unproven so it cannot grant write authority, and the new need remains at pending governance registration.
Stop there: never write `docs/specs/`, never sign or claim approval, and never present the draft as deliverable.

## Safe stdin transfer for `ui draft`

For an existing spec discovered during fact research, adopt it without stdin:
`copilot-deliver ui draft --target <existing-repo-relative-path> --action adopt --json`.
For a new spec, the body must arrive on stdin only; never pass it in argv, a `--body` flag, a shell
string, or logs. Never assume `.copilot-deliver/ui-input/` already exists, and never choose or create
the temp file yourself:

1. Run `copilot-deliver ui draft --prepare-input --json`. The command verifies the worktree Git
   ignore rules and path safety, creates the ignored `.copilot-deliver/ui-input/` directory when
   needed, and returns an exclusively created, restricted (mode 0600) temporary file under that
   directory for the editor tool to write into.
2. Read the returned repo-relative path (`path` in the JSON; also `artifacts.inputPath`). Use only
   that exact path: write the complete UTF-8 draft body into it with the edit/write tool. Never
   overwrite, rename, or reuse an existing path, and never put the draft body in argv, a command
   string, a heredoc, or logs.
3. Run one single command with stdin redirect `< <returned-relative-path>` and fixed itemized
   arguments, never a dangerous wrapper or compound call:
   `copilot-deliver ui draft --target docs/specs/<slug>.md --action create --input - --json < <returned-relative-path>`
   The only stdin source is that returned relative path under `.copilot-deliver/ui-input/`; do not
   pipe or substitute the body in any other way.
4. After the command finishes (success or failure), clean up only the single-use prepared temporary file
   you were given: verify the exact returned path is not a symlink and remove only that file
   (for example with one itemized `rm -- <returned-relative-path>`), never directories or other
   files. If cleanup fails, report it instead of hiding it.
5. If `ui draft --prepare-input --json` fails (for example unignored, negated, or unsafe path), do not create any temp file; display only the draft in chat.
6. If you cannot verify the returned path or lack these safe capabilities, display only the draft in chat; do not create any temp file or run a command, and do not claim it was saved.

## Guardrails

- Never approve, never sign approval, never claim an approved or written spec, and never add or edit a registry entry.
- Never call or ask for any public approve or mark-verified command; trusted approval belongs to a separate authority.
- Never write, create, or modify anything under `docs/specs/`, application code, tests, schemas, generated files, configs, or existing specs.
- Keep questions in frontier rounds; do not pull later-round questions into the current round or silently assume answers.
- Never demand the user supply paths or run terminal commands, never pin a model id, never weaken validation or criteria, and never edit git state.
