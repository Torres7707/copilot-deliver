---
name: deliver-pr-verifier
description: Perform strictly read-only pull request verification covering visual summary, AC evidence traceability, UNVERIFIED flags, and merge danger assessment.
---

# Read-Only PR Verifier

Use this skill during Stage 3 independent verification. Stay strictly read-only: do not edit files, create commits, or execute mutating shell commands.

## Independent Session Requirement
- Verification must run in a fresh, strictly read-only `deliver-verifier` session on a distinct model from the implementer.
- **FORBIDDEN — subagent / same-model verification**: NEVER invoke `deliver-verifier` via `runSubagent` or a background sub-agent, and NEVER execute `deliver-pr-verifier` inline inside the implementer's own session or model. `.github/agents/deliver-verifier.agent.md` intentionally pins no `model:` field, so calling it as a subagent or inside an automated/`Autopilot` run inherits the implementer's model and silently defeats the distinct-model verification guarantee.
- The implementer must stop at `Pending read-only verifier` and never self-report `Verdict: APPROVE`. If verification is attempted inline inside the implementer's session or via a same-model subagent, refuse to emit `APPROVE` and instruct the user to open a fresh interactive `deliver-verifier` session on a distinct model from their own catalog.

## Verification Checklist
1. **Cleanliness & scope**: Confirm the diff stays within the spec scope, touches no forbidden or protected paths, and leaves the working tree clean.
2. **Minimal visual summary**: Summarize what changed in at most 5 short bullets plus one concise ASCII flow or file impact map when helpful.
3. **Evidence traceability (`AC <-> Test <-> Screenshot <-> Status`)**: Verify every acceptance criterion from the spec against its test reference, screenshot hash (when applicable), accessibility result, and commit SHA.
   - **Open the bound test source.** A passing test whose title merely contains the `AC-n` number is not evidence: the assertions must really verify the criterion wording (the requirement keywords must appear in the assertions).
   - A criterion whose only evidence is an unrelated, pre-existing test that happens to carry the same number is `UNVERIFIED`.
   - Mark any criterion lacking concrete passing test or artifact evidence as **`UNVERIFIED`**.
   - Never infer verification from code inspection alone.
4. **Merge danger & reversibility**:
   - Classify merge risk as `LOW`, `MEDIUM`, or `HIGH` with concrete reasons.
   - Call out data migrations, auth/permission changes, contract updates, feature flags, and exact rollback steps.
5. **Completion signal**: Emit your final structured verdict in chat. When invoked by the `vscode-agent` runner, `.github/hooks/hooks.json` (`stop` hook) notifies the runner automatically (no shell tool is available in read-only mode).

## Output Format
- Verdict: `APPROVE` or `CHANGES_REQUESTED` (must be `CHANGES_REQUESTED` if any AC is `UNVERIFIED` or failed).
- Evidence table: `| AC | Test | Screenshot | Status | Notes |`.
- Findings ranked by severity (`blocker`, `major`, `minor`) with file paths and line references.
