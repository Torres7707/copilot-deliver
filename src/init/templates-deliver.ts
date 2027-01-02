/** Deliver agent/skills/prompt entry-point assets owned by T16 (`src/init/templates/deliver.ts`). */

/**
 * Stage 0-3 instructions shared by the `/deliver` skill (VS Code 1.151+ agent runtime, which loads
 * `SKILL.md` as a slash command) and the `deliver` agent (older VS Code, which loads
 * `deliver.agent.md`): one source of truth so the two entry points cannot drift apart.
 */
function buildDeliverStageInstructions(): string[] {
  return [
    '## Stage 0: Spec Disambiguation',
    '1. Follow `.github/skills/deliver-spec-seams/SKILL.md`.',
    '2. Generate a short run ID (for example `feat-YYYYMMDD`) and record Stage 0 status:',
    '   `copilot-deliver checkpoint --run <runId> --stage 0 --status clear --summary "<summary>" --spec <specPath>`',
    '3. Ask the user ONLY if there is a genuine blocking ambiguity or frozen-contract conflict.',
    '4. If you are still on `main`, create a new delivery branch from `HEAD` with `git switch -c feat/<slug>` or `git checkout -b feat/<slug>` (switching to an existing branch, passing a start-point, or restoring files is blocked by `preToolUse`).',
    '',
    '## Stage 1: Failing Acceptance Tests',
    '1. Follow `.github/skills/deliver-implement-guard/SKILL.md` to write failing tests annotated with every `AC-N` ID: `(ui)` criteria get a Playwright test (plus screenshot and axe evidence), `(logic)` criteria get a unit/component test written for the unit-test runner configured in `.copilot-deliver.json` (`evidence.unit`) whose full test title contains the token `AC-n`.',
    '2. New `tests/e2e/` test files can be staged with `git add <path>` after being created on disk and iteratively edited during development (use `git add --dry-run <path>` to probe before creation; tests that already exist on the base ref remain unmodifiable and undeletable).',
    '3. Record completion:',
    '   `copilot-deliver checkpoint --run <runId> --stage 1 --status done --summary "<tests added>" --spec <specPath>`',
    '',
    '## Stage 2: Guarded Implementation & Repair Loop',
    '1. Implement minimal production code to satisfy every acceptance criterion without weakening tests or touching protected paths.',
    '2. Run the standalone gates in the integrated terminal:',
    '   - `copilot-deliver verify`',
    '   - `copilot-deliver audit`',
    '3. On failure, record the failure through the hard 3-round circuit breaker:',
    '   `copilot-deliver checkpoint --run <runId> --stage 2 --status failed --error "<error output>" --spec <specPath>`',
    '   - Exit code `3` means the breaker tripped (`3` consecutive identical normalized error fingerprints) or a `contract_conflict` was recorded. **`BLOCKED.md` has been generated — stop immediately and ask the user how to proceed.**',
    '4. When `verify` and `audit` both pass, record completion:',
    '   `copilot-deliver checkpoint --run <runId> --stage 2 --status done --summary "<summary>" --spec <specPath>`',
    '',
    '## Stage 3: Evidence & Independent Verifier Handoff',
    '1. Generate Playwright report evidence (for example `.copilot-deliver/evidence/playwright-raw.json` using `copilot-deliver/playwright-reporter`). For `(logic)` criteria, run the configured `evidence.unit.reportCommand` so the machine-readable unit-test report and the coverage report exist, then run `copilot-deliver evidence --spec <specPath> --test-report <reportPath> --coverage-report <coverageReportPath> --json` in the integrated terminal and confirm every `AC-N` is verified.',
    '2. **Commit before the final evidence run**: the manifest binds the evidence to `commitSha`. Commit the work locally (when committing is allowed) and then re-run `copilot-deliver evidence` so the recorded SHA matches the delivered commit. If the evidence had to be generated from an uncommitted working tree, say so explicitly and regenerate the evidence after the commit.',
    '3. **Stop here and hand off — NEVER self-verify**: once deterministic gates and evidence are confirmed, stop and report Stage 3 status as **`Pending read-only verifier`**, **never** self-report a verifier `APPROVE` verdict, and hand off to the independent read-only verifier (see the handoff section below).',
    '   - **FORBIDDEN — subagent / same-model verification**: NEVER invoke `deliver-verifier` via `runSubagent`, a background sub-agent, or any delegated tool call, and NEVER execute verification (`deliver-pr-verifier`) inline inside the implementer\'s own session or model.',
    '   - **Why**: `.github/agents/deliver-verifier.agent.md` intentionally pins no `model:` field so it stays portable across user model catalogs; invoking it as a subagent or inside an automated/`Autopilot` run inherits the implementer\'s model and silently defeats the distinct-model verification guarantee.',
    '',
    '## Redlines',
    '- Never weaken tests, lint rules, TypeScript config, or retry settings.',
    '- Never edit `.github/hooks/`, `.github/workflows/`, `schemas/`, `scripts/verify.sh`, `.copilot-deliver.json`, or `docs/specs/`.',
    '- Never read, print, or commit `.env*` secrets.',
    '- Never self-verify, never self-report verifier `APPROVE`, and never invoke `deliver-verifier` via `runSubagent` or another background sub-agent.',
  ];
}

/**
 * v0.2.0 UI flow guidance shared by the deliver agent, `/deliver` skill and prompt.
 * The old checkpoint commands stay documented for Runner compatibility and manual fallback.
 */
function buildUiFlowInstructions(): string[] {
  return [
    '## UI Delivery Mode (v0.2.0 default)',
    '- New feature needs start with `/grill-spec` (when scaffolded): it investigates facts, interviews in frontier rounds, and freezes only an ignored draft. It never writes `docs/specs/` and never approves; a draft can never become approval.',
    '- Start or resume delivery with `copilot-deliver ui next --json` (explicit legacy path: `copilot-deliver ui next --spec <specPath> --json`). Follow the returned `nextAction` exactly, one itemized command at a time; never use a shell wrapper or forbidden flags.',
    '- Record the next step with `copilot-deliver ui step --run <runId> --rev <rev> --action <nextAction> --op <opId> --input - --json`. `stage0_verdict` uses the payload field `status` (`clear`, `needs_clarification`, or `contract_conflict`), never `verdict`; exit code `3` writes `BLOCKED.md` and stops immediately.',
    '- Read status, packet path, external SHA-256 and review facts with `copilot-deliver ui report --run <runId> --json`. It is pure read-only and never marks pass or reviewed.',
    '- Never call or ask for an approve/mark-verified command; none exists. Never edit policy, registry, specs, hooks or config to change decisions.',
    '- Legacy/headless Runner compatibility: `copilot-deliver checkpoint`, `verify`, `audit`, `evidence`, `run`, `watch`, `--resume` and `--answer` remain supported for the old Runner and manual fallback; UI and old Runner state/resume namespaces never cross.',
  ];
}

/**
 * Dual-mode handoff guidance: the VS Code 1.151+ agent runtime exposes the `request_agent_handoff`
 * tool, older runtimes only offer the agent `handoffs` button or the agent selector.
 */
const DELIVER_HANDOFF_GUIDANCE: readonly string[] = [
  '## Handoff to the Independent Verifier',
  '',
  '- **Default (P1 BLOCKED / untested) — manual fresh-chat fallback**: the native handoff card stays closed. After the sealed review packet exists, **stop** and report `Pending read-only verifier`. Tell the user to open a **New Chat**, select the `deliver-verifier` custom agent and a **distinct model** from their own catalog (never Auto or the implementer model), and paste the review brief with the packet relative path and external SHA-256 from `copilot-deliver ui report --run <runId> --json`.',
  '- **Interactive custom-agent prerequisites**: Native handoff buttons and `request_agent_handoff` require running the **`deliver` custom agent** in normal interactive mode (**do NOT use `Autopilot`** — `Autopilot` suppresses interactive handoff buttons and `request_agent_handoff`, and typing `/deliver` inside generic `Autopilot` loads only a Skill rather than switching to the `deliver` custom agent). Ensure VS Code setting **`chat.agentHost.handoffs.enabled`** is enabled (and start a fresh chat session after toggling).',
  '- **Only when the platform capability is proven**: call `request_agent_handoff` with `{ "handoffs": [{ "label": "Hand off to read-only deliver-verifier", "agent": "deliver-verifier", "prompt": "Review the sealed review packet and every acceptance criterion in strictly read-only mode using deliver-pr-verifier." }] }` and **stop** at `Pending read-only verifier`; the user then confirms the switch and selects a distinct model from their own catalog. If `request_agent_handoff` is unavailable/suppressed, use the manual fresh-chat fallback above.',
  '- **Strict prohibition**: NEVER invoke `deliver-verifier` via `runSubagent` / background sub-agent, NEVER run verification inline inside the implementer\'s session/model, and NEVER self-report verifier `APPROVE`.',
  '- The verifier is strictly read-only and must run in a fresh interactive context with a different model than the implementer. Templates pin no `model:` field: calling the verifier as a subagent or inside `Autopilot` inherits the implementer\'s model and silently defeats the distinct-model guarantee.',
];

export function buildDeliverAgent(): string {
  return [
    '---',
    'name: deliver',
    'description: Orchestrate the copilot-deliver Stage 0 to Stage 3 workflow inside VS Code Agent UI and hand off cleanly to the read-only deliver-verifier.',
    '---',
    '',
    '# Copilot Deliver Orchestrator',
    '',
    'Run the full delivery workflow directly inside VS Code Agent UI with zero external runner required.',
    'Run this custom agent in normal interactive mode (do **not** use `Autopilot`) with VS Code setting `chat.agentHost.handoffs.enabled` enabled so native handoffs work.',
    'Default posture: **escalate only on blocker**.',
    '',
    ...buildUiFlowInstructions(),
    '',
    ...buildDeliverStageInstructions(),
    '',
    ...DELIVER_HANDOFF_GUIDANCE,
    '',
  ].join('\n');
}

/**
 * `/deliver` as a VS Code skill: the VS Code 1.151+ agent runtime exposes every `SKILL.md` as a
 * slash command and ignores `deliver.prompt.md`, so the skill carries the same workflow.
 */
export function buildDeliverSkill(): string {
  return [
    '---',
    'name: deliver',
    'description: Run the copilot-deliver Stage 0 to Stage 3 delivery workflow for a specification file or feature request. Use when the user provides a spec path (for example `/deliver docs/specs/checkout.md`) or asks to deliver a feature end to end with deterministic PR evidence.',
    'argument-hint: "[spec path or task description]"',
    '---',
    '',
    '# Copilot Deliver Orchestrator',
    '',
    'The argument of this command is the specification path to deliver, or a short task description.',
    'When no argument is given, ask the user for the specification path before writing any code.',
    '',
    '> **Important**: Typing `/deliver` inside generic `Autopilot` loads only this Skill without switching to the `deliver` custom agent and suppresses handoff buttons. Select the **`deliver` custom agent** in normal interactive mode (with `chat.agentHost.handoffs.enabled` enabled) for native handoffs, and always stop at `Pending read-only verifier` at Stage 3 rather than invoking a subagent or self-verifying.',
    '',
    'Default posture: **escalate only on blocker**.',
    '',
    ...buildUiFlowInstructions(),
    '',
    ...buildDeliverStageInstructions(),
    '',
    ...DELIVER_HANDOFF_GUIDANCE,
    '',
  ].join('\n');
}

export function buildDeliverPrompt(): string {
  return [
    '---',
    'agent: deliver',
    'mode: agent',
    'description: Start the copilot-deliver Stage 0 to Stage 3 workflow for a spec file or feature request.',
    '---',
    '',
    'Execute the `copilot-deliver` pipeline using the `deliver` agent for the requested specification path or task.',
    '',
    '- Select the `deliver` custom agent in normal interactive mode (do **not** use `Autopilot`, which suppresses interactive handoff buttons and `request_agent_handoff`; enable `chat.agentHost.handoffs.enabled` and start a fresh chat session after toggling).',
    '- New needs may start with `/grill-spec` (draft only; never writes `docs/specs/` and never approves). Then drive the v0.2.0 UI flow with `copilot-deliver ui next --json`, follow `nextAction`, record steps via `copilot-deliver ui step --run <runId> --rev <rev> --action <nextAction> --op <opId> --input - --json`, and read facts/packet digest with the read-only `copilot-deliver ui report --run <runId> --json`.',
    '- Start at Stage 0 (`deliver-spec-seams`) and escalate only on genuine blockers.',
    '- Legacy/headless Runner compatibility: `copilot-deliver verify`, `copilot-deliver audit`, `copilot-deliver checkpoint` (stopping immediately on exit code `3` and surfacing `BLOCKED.md`), and `copilot-deliver evidence` remain supported in the integrated terminal.',
    '- At Stage 3, after deterministic checks and the evidence pass, **stop** and report `Pending read-only verifier`; the default P1 BLOCKED fallback is a manual fresh chat: instruct the user to open a new chat with the `deliver-verifier` custom agent on a distinct model from their own catalog and paste the packet path + external SHA-256 review brief. Use `request_agent_handoff` only if the platform capability is proven; if `request_agent_handoff` is unavailable/suppressed, stay with manual fresh chat.',
    '- **FORBIDDEN**: NEVER invoke `deliver-verifier` via `runSubagent` / background sub-agent, NEVER run verification inline inside the implementer\'s own session/model (`deliver-verifier.agent.md` intentionally pins no `model:` field, so subagent or `Autopilot` invocation inherits the implementer\'s model and silently defeats distinct-model verification), and NEVER self-report verifier `APPROVE`.',
    '',
  ].join('\n');
}

/** Verifier description is intentionally duplicate-free to keep frontmatter lint-clean. */
export const DELIVER_VERIFIER_DESCRIPTION =
  'Independent read-only verifier that audits diffs and AC evidence without write, edit, or shell access.';
