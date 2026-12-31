import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_EVIDENCE_CONFIG,
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RUNNER_CONFIG,
  DEFAULT_VSCODE_RUNNER_CONFIG,
  type PackageManager,
  serializeConfig,
  type UnitEvidenceConfig,
  UnitEvidenceConfigSchema,
} from '../core/config.js';
import type { DetectedProject, DetectedUnitTest } from './detect.js';

export const COPILOT_INSTRUCTIONS_PATH = '.github/copilot-instructions.md';
export const VERIFY_SCRIPT_PATH = 'scripts/verify.sh';
export const VSCODE_HOOKS_CONFIG_PATH = '.github/hooks/hooks.json';
export const VSCODE_SETTINGS_PATH = '.vscode/settings.json';
export const VSCODE_RECOMMENDED_SETTINGS_PATH = '.vscode/settings.copilot-deliver.recommended.json';
export const GITIGNORE_PATH = '.gitignore';
export const GITIGNORE_COPILOT_DELIVER_ENTRY = '.copilot-deliver/';

const UNSAFE_AUTO_APPROVE_META_REGEX = /[;&|`$<>]/;

export function hasCopilotDeliverGitignoreEntry(content: string): boolean {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === '.copilot-deliver' || line === '.copilot-deliver/' || line === '/.copilot-deliver' || line === '/.copilot-deliver/');
}

export function mergeGitignore(existing: string): string {
  if (hasCopilotDeliverGitignoreEntry(existing)) {
    return existing;
  }
  if (existing.length === 0) {
    return `${GITIGNORE_COPILOT_DELIVER_ENTRY}\n`;
  }
  const separator = existing.endsWith('\n') ? '' : '\n';
  return `${existing}${separator}${GITIGNORE_COPILOT_DELIVER_ENTRY}\n`;
}

export const COPILOT_INSTRUCTIONS_START = '<!-- copilot-deliver:start -->';
export const COPILOT_INSTRUCTIONS_END = '<!-- copilot-deliver:end -->';

export interface ManagedTemplateFile {
  path: string;
  content: string;
  executable?: boolean;
}

export function hasManagedInstructionsMarkers(content: string): boolean {
  const start = content.indexOf(COPILOT_INSTRUCTIONS_START);
  const end = content.indexOf(COPILOT_INSTRUCTIONS_END);
  return start !== -1 && end !== -1 && end > start;
}

export function mergeCopilotInstructions(
  existing: string,
  fencedBlock: string,
  force: boolean,
): string {
  const start = existing.indexOf(COPILOT_INSTRUCTIONS_START);
  const end = existing.indexOf(COPILOT_INSTRUCTIONS_END);

  if (start !== -1 && end !== -1 && end > start) {
    if (!force) {
      return existing;
    }
    const before = existing.slice(0, start);
    const after = existing.slice(end + COPILOT_INSTRUCTIONS_END.length);
    return `${before}${fencedBlock}${after}`;
  }

  if (existing.length === 0) {
    return `${fencedBlock}\n`;
  }
  const separator = existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${separator}${fencedBlock}\n`;
}

/** Writes the detected unit-evidence block into the generated `.copilot-deliver.json`. */
function buildUnitEvidenceConfig(detection: DetectedProject): UnitEvidenceConfig {
  const detected: DetectedUnitTest = detection.unitTest;

  // Detection always produces enum-backed values; parsing them through the schema keeps the
  // generated configuration identical to what loadConfig() accepts.
  return UnitEvidenceConfigSchema.parse({
    runner: detected.runner,
    reportFormat: detected.reportFormat,
    ...(detected.reportCommand !== undefined ? { reportCommand: detected.reportCommand } : {}),
    ...(detected.reportPath !== undefined ? { reportPath: detected.reportPath } : {}),
    coverageFormat: detected.coverageFormat,
    ...(detected.coverageReportPath !== undefined
      ? { coverageReportPath: detected.coverageReportPath }
      : {}),
    coverageThresholds: { ...detected.coverageThresholds },
    defaultSourceFiles: [],
  });
}

function buildConfigContent(detection: DetectedProject): string {
  const unit = buildUnitEvidenceConfig(detection);

  return serializeConfig({
    version: 1,
    mode: 'enforce',
    protectedPaths: [...DEFAULT_PROTECTED_PATHS],
    commands: { ...detection.commands },
    contract: { ...detection.contract },
    runner: {
      ...DEFAULT_RUNNER_CONFIG,
      driver: 'vscode-agent',
      vscode: { ...DEFAULT_VSCODE_RUNNER_CONFIG },
    },
    evidence: {
      outputDir: DEFAULT_EVIDENCE_CONFIG.outputDir,
      viewports: [...DEFAULT_EVIDENCE_CONFIG.viewports],
      requireAxe: DEFAULT_EVIDENCE_CONFIG.requireAxe,
      unit,
    },
    workspace: {
      root: '.',
      packageManager: detection.packageManager,
      monorepo: detection.monorepo,
      ...(detection.workspacePackages.length > 0
        ? { packages: [...detection.workspacePackages] }
        : {}),
    },
    waivers: [],
  });
}

function buildCopilotInstructionsFencedBlock(detection: DetectedProject): string {
  const commandLines: string[] = [];
  if (detection.commands.typecheck) {
    commandLines.push(`- Typecheck: \`${detection.commands.typecheck}\``);
  }
  if (detection.commands.lint) {
    commandLines.push(`- Lint: \`${detection.commands.lint}\``);
  }
  if (detection.commands.test) {
    commandLines.push(`- Unit tests: \`${detection.commands.test}\``);
  }
  if (detection.commands.build) {
    commandLines.push(`- Build: \`${detection.commands.build}\``);
  }
  if (detection.commands.e2e) {
    commandLines.push(`- E2E tests: \`${detection.commands.e2e}\``);
  }
  if (detection.commands.apiGen) {
    commandLines.push(`- API codegen: \`${detection.commands.apiGen}\``);
  }
  commandLines.push(`- Full gate: \`./${VERIFY_SCRIPT_PATH}\``);

  const lines = [
    COPILOT_INSTRUCTIONS_START,
    '# Repository Delivery Guardrails',
    '',
    '## Commands',
    ...commandLines,
    '',
    '## Delivery Modes',
    '- **VS Code Agent UI (`/deliver`)**: Select the `deliver` custom agent in normal interactive mode (do **not** use `Autopilot`; enable `chat.agentHost.handoffs.enabled`), run Stage 0–3, stop at `Pending read-only verifier`, and hand off interactively to `deliver-verifier` on a distinct model.',
    '- **Local Auto-Runner (`vscode-agent`)**: `copilot-deliver run <spec-or-issue>` dispatches `code chat` with `.github/hooks/hooks.json` and `checkpoint` receipts.',
    '',
    '## Architecture & Workspace',
    `- Package manager: \`${detection.packageManager}\` (${detection.monorepo ? 'monorepo workspace' : 'single package'})`,
    `- Contract mode: \`${detection.contract.type}\``,
    '- Keep changes strictly scoped to the assigned spec and acceptance criteria.',
    '',
    '## Evidence Modes',
    '- `(ui)` acceptance criteria: Playwright test + screenshot + axe check.',
    '- `(logic)` acceptance criteria: a unit/component test whose full test title contains `AC-n`, written for the unit-test runner configured in `.copilot-deliver.json` (`evidence.unit`), plus the machine-readable report and coverage report from `evidence.unit.reportCommand`.',
    '',
    '## Non-Negotiable Redlines',
    '- Never weaken tests, lint rules, TypeScript strictness, or retry settings to pass checks.',
    '- Never introduce `.skip`, `.only`, `.todo`, or empty assertions in acceptance tests.',
    '- Never read, log, commit, or paste `.env*` secrets or credentials.',
    '- Never edit `.github/hooks/`, `.github/workflows/`, `schemas/`, `scripts/verify.sh`, `.copilot-deliver.json`, or `docs/specs/`.',
    '- Never self-verify, never self-report verifier `APPROVE`, and never invoke `deliver-verifier` via `runSubagent` or a background sub-agent (it inherits the implementer\'s model).',
    '- Record stage completion via `copilot-deliver checkpoint`; stop on exit `3` (`BLOCKED.md`).',
    '',
    '## Copilot Assets',
    '- Orchestrator: `.github/agents/deliver.agent.md` + `.github/prompts/deliver.prompt.md`',
    '- Verifier: `.github/agents/deliver-verifier.agent.md` (read-only, no pinned model id: pick a distinct model per project)',
    '- Hooks: `.github/hooks/hooks.json` (`preToolUse` guard + silent `stop` signal)',
    '- Skills: `.github/skills/deliver/SKILL.md` (the `/deliver` command on VS Code 1.151+), `.github/skills/deliver-{spec-seams,implement-guard,pr-verifier}/SKILL.md`',
    COPILOT_INSTRUCTIONS_END,
  ];

  return lines.join('\n');
}

function buildProtectedInstructions(): string {
  return [
    '---',
    'applyTo: "schemas/**,docs/specs/**,.github/**,scripts/verify.sh,.copilot-deliver.json"',
    '---',
    '',
    '# Protected Paths Guardrail',
    '',
    'Files matching this rule define frozen contracts, acceptance specifications, verification gates, hook guards, and repository governance.',
    '',
    '## Rules',
    '1. Treat frozen specs (`docs/specs/**`) and contracts (`schemas/**`) as read-only during implementation.',
    '2. Do not edit `.copilot-deliver.json`, `scripts/verify.sh`, or `.github/**` (including `.github/hooks/`) to bypass, weaken, or silence checks.',
    '3. Never add or extend waivers in `.copilot-deliver.json` on the same branch being verified; waivers are only honored from the trusted base branch.',
    '4. If a task cannot be completed without modifying a protected file, stop and escalate with a written rationale and proposed diff.',
    '',
  ].join('\n');
}

function buildSpecSeamsSkill(): string {
  return [
    '---',
    'name: deliver-spec-seams',
    'description: Clarify ambiguous specs, map architectural seams, run a blindspot pass, and emit a structured Stage 0 readiness verdict.',
    '---',
    '',
    '# Spec Seams & Stage 0 Disambiguation',
    '',
    'Use this skill before writing implementation code or acceptance tests.',
    '',
    '## Workflow',
    '1. **Parse requirements**: List every `AC-N` item, UI state (loading, empty, error, success), responsive viewport (`1440x900`, `390x844`), frozen contract, and out-of-scope boundary.',
    '2. **Architectural seam mapping**: Identify the minimal public interfaces, data boundaries, and state transitions affected. Confirm no unapproved contract edits are required.',
    '3. **Multi-round decision tree**: When behavior is underspecified, group questions into crisp, mutually exclusive choices and mark one option as `recommended: true`. Prefer a single focused round over open-ended prose.',
    '4. **Blindspot pass**: Check authorization (`401`/`403`), validation errors, empty collections, slow/failed network responses, concurrency/double-submit, keyboard accessibility, and rollback safety.',
    '5. **Record Stage 0 checkpoint**: Run `copilot-deliver checkpoint --run <runId> --stage 0 --status clear --summary "<summary>"` (or `--status needs_clarification --questions-json "<json>"`, or `--status contract_conflict --reason "<reason>"`), and include the JSON verdict in your response:',
    '',
    '```json',
    '{',
    '  "status": "clear",',
    '  "summary": "Spec and contract define all required states and boundaries.",',
    '  "blindspots": [],',
    '  "risks": []',
    '}',
    '```',
    '',
    'When clarification is required, set `"status": "needs_clarification"` and provide at least one structured question:',
    '',
    '```json',
    '{',
    '  "status": "needs_clarification",',
    '  "summary": "Missing decision on error rendering for forbidden responses.",',
    '  "questions": [',
    '    {',
    '      "id": "q1",',
    '      "question": "How should HTTP 403 responses be presented?",',
    '      "options": [',
    '        { "label": "Inline permission banner", "value": "inline-banner", "recommended": true },',
    '        { "label": "Redirect to forbidden page", "value": "redirect" }',
    '      ],',
    '      "reason": "The spec defines 401 redirect behavior but omits 403."',
    '    }',
    '  ],',
    '  "blindspots": ["403 response UX"],',
    '  "risks": []',
    '}',
    '```',
    '',
    '## Guardrails',
    '- Do not fabricate backend fields, error codes, or default business rules.',
    '- Do not edit application code during Stage 0 review.',
    '',
  ].join('\n');
}

function buildImplementGuardSkill(): string {
  return [
    '---',
    'name: deliver-implement-guard',
    'description: Implement features with outer AC acceptance tests, inner vertical-slice TDD, strict anti-cheat boundaries, and a 3-round circuit breaker.',
    '---',
    '',
    '# Guarded Implementation & Repair Loop',
    '',
    'Use this skill after Stage 0 reports `clear` and the contract is frozen.',
    '',
    '## Outer & Inner Loop',
    '- **Branch from `HEAD`**: if still on `main`, create a new delivery branch from `HEAD` with `git switch -c feat/<slug>` or `git checkout -b feat/<slug>` (switching to an existing branch, passing a start-point, or restoring files is blocked by `preToolUse`).',
    '- **Stage and iterate on new `tests/e2e/` tests**: create the new test file on disk first, then stage it with `git add <path>` (use `git add --dry-run <path>` to probe before creation); newly created `tests/e2e/` test files for the current delivery can be iteratively edited during development, while tests that already exist on the base ref remain unmodifiable and undeletable.',
    '1. **Outer acceptance tests (`AC-1..N`)**: Write failing acceptance tests covering every `AC-N` requirement before changing production code. Confirm each test fails for the right behavioral reason, then record:',
    '   `copilot-deliver checkpoint --run <runId> --stage 1 --status done --summary "<tests added>"`',
    '2. **Inner vertical-slice TDD**: Implement one slice at a time (one failing test, minimal production code to pass, keep changes narrow). Do not batch speculative abstractions.',
    '3. **Verification gate**: Run `copilot-deliver verify`, `copilot-deliver audit`, and `./scripts/verify.sh` after completing the slices.',
    '4. **Checkpoint completion or failure**:',
    '   - On green checks: `copilot-deliver checkpoint --run <runId> --stage 2 --status done --summary "<summary>"`',
    '   - On failure: `copilot-deliver checkpoint --run <runId> --stage 2 --status failed --error "<output>" --spec <specPath>`',
    '   - On frozen contract conflict: `copilot-deliver checkpoint --run <runId> --stage 2 --status contract_conflict --reason "<reason>" --spec <specPath>`',
    '',
    '## Evidence Modes',
    '- A `(ui)` acceptance criterion is proven by a Playwright test, a screenshot, and an axe accessibility check.',
    '- A `(logic)` acceptance criterion is proven by a unit/component test written for the unit-test runner configured in `.copilot-deliver.json` (`evidence.unit`), whose full test title contains the token `AC-n`, plus the machine-readable report and the coverage report produced by the configured `evidence.unit.reportCommand`.',
    '- The evidence mode belongs to the frozen spec: never change it, and never downgrade a `(ui)` criterion to `(logic)` to escape screenshots or axe checks.',
    '',
    '4. **Evidence mode discipline**: a criterion that describes pure logic (parsing, escaping, rounding, validation) must be declared `logic` in the spec and covered by a unit test whose full title contains the `AC-n` token. Never let a pre-existing, unrelated test that happens to contain the same `AC-n` number stand in for the new behavior: the assertions of the new test must exercise the wording of that criterion.',
    '5. **Single audit command**: run `copilot-deliver audit` (the one audit command; do not add a second, project-specific wrapper for the same check).',
    '',
    '## Forbidden Mutations',
    '- Never modify frozen specs (`docs/specs/**`), API schemas (`schemas/**`), or generated contract artifacts by hand.',
    '- Never alter existing acceptance tests, weaken assertions, or add `.skip`, `.only`, or `.todo`.',
    '- Never edit `.copilot-deliver.json`, `scripts/verify.sh`, `.github/**`, lint rules, or `tsconfig*.json` to make failing gates pass.',
    '- Never read, log, or commit `.env*` files or secrets.',
    '',
    '## 3-Round Circuit Breaker',
    '- The `checkpoint` CLI tracks normalized SHA-256 error fingerprints across failed rounds.',
    '- When the same normalized error repeats `maxRepairRounds` times (default **3**) or a `contract_conflict` occurs, `checkpoint` writes `BLOCKED.md` at the repo root and exits with code **`3`**.',
    '- Stop immediately when exit code `3` is returned and surface `BLOCKED.md` for human review.',
    '',
  ].join('\n');
}

function buildPrVerifierSkill(): string {
  return [
    '---',
    'name: deliver-pr-verifier',
    'description: Perform strictly read-only pull request verification covering visual summary, AC evidence traceability, UNVERIFIED flags, and merge danger assessment.',
    '---',
    '',
    '# Read-Only PR Verifier',
    '',
    'Use this skill during Stage 3 independent verification. Stay strictly read-only: do not edit files, create commits, or execute mutating shell commands.',
    '',
    '## Independent Session Requirement',
    '- Verification must run in a fresh, strictly read-only `deliver-verifier` session on a distinct model from the implementer.',
    '- **FORBIDDEN — subagent / same-model verification**: NEVER invoke `deliver-verifier` via `runSubagent` or a background sub-agent, and NEVER execute `deliver-pr-verifier` inline inside the implementer\'s own session or model. `.github/agents/deliver-verifier.agent.md` intentionally pins no `model:` field, so calling it as a subagent or inside an automated/`Autopilot` run inherits the implementer\'s model and silently defeats the distinct-model verification guarantee.',
    '- The implementer must stop at `Pending read-only verifier` and never self-report `Verdict: APPROVE`. If verification is attempted inline inside the implementer\'s session or via a same-model subagent, refuse to emit `APPROVE` and instruct the user to open a fresh interactive `deliver-verifier` session on a distinct model from their own catalog.',
    '',
    '## Verification Checklist',
    '1. **Cleanliness & scope**: Confirm the diff stays within the spec scope, touches no forbidden or protected paths, and leaves the working tree clean.',
    '2. **Minimal visual summary**: Summarize what changed in at most 5 short bullets plus one concise ASCII flow or file impact map when helpful.',
    '3. **Evidence traceability (`AC <-> Test <-> Screenshot <-> Status`)**: Verify every acceptance criterion from the spec against its test reference, screenshot hash (when applicable), accessibility result, and commit SHA.',
    '   - **Open the bound test source.** A passing test whose title merely contains the `AC-n` number is not evidence: the assertions must really verify the criterion wording (the requirement keywords must appear in the assertions).',
    '   - A criterion whose only evidence is an unrelated, pre-existing test that happens to carry the same number is `UNVERIFIED`.',
    '   - Mark any criterion lacking concrete passing test or artifact evidence as **`UNVERIFIED`**.',
    '   - Never infer verification from code inspection alone.',
    '4. **Merge danger & reversibility**:',
    '   - Classify merge risk as `LOW`, `MEDIUM`, or `HIGH` with concrete reasons.',
    '   - Call out data migrations, auth/permission changes, contract updates, feature flags, and exact rollback steps.',
    '5. **Completion signal**: Emit your final structured verdict in chat. When invoked by the `vscode-agent` runner, `.github/hooks/hooks.json` (`stop` hook) notifies the runner automatically (no shell tool is available in read-only mode).',
    '',
    '## Output Format',
    '- Verdict: `APPROVE` or `CHANGES_REQUESTED` (must be `CHANGES_REQUESTED` if any AC is `UNVERIFIED` or failed).',
    '- Evidence table: `| AC | Test | Screenshot | Status | Notes |`.',
    '- Findings ranked by severity (`blocker`, `major`, `minor`) with file paths and line references.',
    '',
  ].join('\n');
}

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
 * Dual-mode handoff guidance: the VS Code 1.151+ agent runtime exposes the `request_agent_handoff`
 * tool, older runtimes only offer the agent `handoffs` button or the agent selector.
 */
const DELIVER_HANDOFF_GUIDANCE: readonly string[] = [
  '## Handoff to the Independent Verifier',
  '',
  '- **Interactive custom-agent prerequisites**: Native handoff buttons and `request_agent_handoff` require running the **`deliver` custom agent** in normal interactive mode (**do NOT use `Autopilot`** — `Autopilot` suppresses interactive handoff buttons and `request_agent_handoff`, and typing `/deliver` inside generic `Autopilot` loads only a Skill rather than switching to the `deliver` custom agent). Ensure VS Code setting **`chat.agentHost.handoffs.enabled`** is enabled (and start a fresh chat session after toggling).',
  '- **Preferred (VS Code 1.151+ agent runtime)**: call `request_agent_handoff` with `{ "handoffs": [{ "label": "Hand off to read-only deliver-verifier", "agent": "deliver-verifier", "prompt": "Review the diff, evidence manifest, and every acceptance criterion in strictly read-only mode using deliver-pr-verifier." }] }` and **stop** at `Pending read-only verifier`; the user then confirms the switch and selects a distinct model from their own catalog.',
  '- **Fallback (if `request_agent_handoff` is unavailable/suppressed, or on older VS Code)**: **stop immediately** after reporting `Pending read-only verifier` — NEVER fall back to `runSubagent` or inline self-verification — and explicitly instruct the user to click the **Hand off to read-only deliver-verifier** button or open a fresh interactive `deliver-verifier` session on a distinct model from their own catalog.',
  '- **Strict prohibition**: NEVER invoke `deliver-verifier` via `runSubagent` / background sub-agent, NEVER run verification inline inside the implementer\'s session/model, and NEVER self-report verifier `APPROVE`.',
  '- The verifier is strictly read-only and must run in a fresh interactive context with a different model than the implementer.',
];

function buildDeliverAgent(): string {
  return [
    '---',
    'name: deliver',
    'description: Orchestrate the copilot-deliver Stage 0 to Stage 3 workflow inside VS Code Agent UI and hand off cleanly to the read-only deliver-verifier.',
    'handoffs:',
    '  - label: Hand off to read-only deliver-verifier',
    '    agent: deliver-verifier',
    '    prompt: Review the diff, evidence manifest, and every acceptance criterion in strictly read-only mode using deliver-pr-verifier.',
    '    send: false',
    '---',
    '',
    '# Copilot Deliver Orchestrator',
    '',
    'Run the full delivery workflow directly inside VS Code Agent UI with zero external runner required.',
    'Run this custom agent in normal interactive mode (do **not** use `Autopilot`) with VS Code setting `chat.agentHost.handoffs.enabled` enabled so native handoffs work.',
    'Default posture: **escalate only on blocker**.',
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
function buildDeliverSkill(): string {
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
    ...buildDeliverStageInstructions(),
    '',
    ...DELIVER_HANDOFF_GUIDANCE,
    '',
  ].join('\n');
}

function buildDeliverPrompt(): string {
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
    '- Start at Stage 0 (`deliver-spec-seams`) and escalate only on genuine blockers.',
    '- Use `copilot-deliver verify`, `copilot-deliver audit`, `copilot-deliver checkpoint` (stopping immediately on exit code `3` and surfacing `BLOCKED.md`), and `copilot-deliver evidence` in the integrated terminal.',
    '- At Stage 3, after deterministic checks and the evidence pass, **stop** and report `Pending read-only verifier`; hand off to `deliver-verifier` via `request_agent_handoff` when available, or if `request_agent_handoff` is unavailable/suppressed, stop and explicitly instruct the user to click the handoff button or open a fresh interactive `deliver-verifier` session on a distinct model from their own catalog.',
    '- **FORBIDDEN**: NEVER invoke `deliver-verifier` via `runSubagent` / background sub-agent, NEVER run verification inline inside the implementer\'s own session/model (`deliver-verifier.agent.md` intentionally pins no `model:` field, so subagent or `Autopilot` invocation inherits the implementer\'s model and silently defeats distinct-model verification), and NEVER self-report verifier `APPROVE`.',
    '',
  ].join('\n');
}
function buildVerifierAgent(): string {
  return [
    '---',
    'name: deliver-verifier',
    'description: Independent read-only verifier that audits diffs and AC evidence without write, edit, or shell access.',
    'tools: [read, search]',
    'strict-tools-list: true',
    'model-policy: required',
    'handoffs: []',
    '---',
    '',
    '# Independent Delivery Verifier',
    '',
    'You are the single end-of-run verifier for `copilot-deliver`. You operate in a fresh context with a distinct model from the implementer.',
    'This agent can be triggered from the `deliver` UI handoff button, from the `request_agent_handoff` tool of the VS Code 1.151+ agent runtime, or headless via `code chat -m deliver-verifier -a <spec> -a <evidence.json> -`.',
    '',
    '## Model Selection',
    '- No model id is pinned in this file on purpose: a retired model id makes the agent unselectable in newer VS Code agent runtimes.',
    '- Always run the verification on a model that differs from the implementer model — select a different available model in the agent picker whenever the current or default model matches the implementer.',
    '- The headless runner uses the models configured as `runner.implementerModel` and `runner.verifierModel` in `.copilot-deliver.json`. copilot-deliver ships no model id: both must be set to two models that exist in the local model catalog and differ from each other before a headless run can start.',
    '- **FORBIDDEN — subagent / `Autopilot` execution**: This verifier must NEVER be invoked via `runSubagent` / background sub-agent or inside an automated/`Autopilot` run. Because this file intentionally pins no `model:` field, running as a subagent or inside `Autopilot` inherits the implementer\'s model and silently defeats the distinct-model verification guarantee. Accept verification runs only from an interactive `request_agent_handoff`, the native handoff button, a fresh interactive `deliver-verifier` session on a distinct model from the user\'s catalog, or the headless runner configured with a distinct `runner.verifierModel`.',
    '',
    '## Hard Constraints',
    '- Strictly read-only: you have only `read` and `search` tools.',
    '- Do not attempt to edit files, run shell commands, install packages, or delegate writes.',
    '- Do not mutate or trust self-approved waivers from the PR branch.',
    '- Never read or disclose `.env*` files or secrets.',
    '- If invoked inline inside the implementer\'s session or as a subagent inheriting the implementer\'s model, refuse to emit `APPROVE` and instruct the user to open a fresh interactive `deliver-verifier` session on a distinct model.',
    '',
    '## Responsibilities',
    '1. Compare changed files and implementation against the frozen specification and acceptance criteria.',
    '2. Follow `.github/skills/deliver-pr-verifier/SKILL.md` to verify `AC <-> Test <-> Screenshot <-> Status` evidence.',
    '3. For every `(logic)` acceptance criterion, require a passing unit/component test whose full test title contains `AC-n` (written for the unit-test runner configured in `.copilot-deliver.json`) and a coverage report that meets the configured thresholds. A `(logic)` criterion without coverage evidence is **not verified**.',
    '4. Flag any missing, stale, skipped, or mismatched evidence explicitly as `UNVERIFIED` and reject approval.',
    '5. Report concrete file/line findings, merge danger rating, and rollback guidance. When dispatched by `vscode-agent`, the configured `stop` hook notifies the runner automatically.',
    '',
  ].join('\n');
}

function buildLocalFirstHookCommand(subcommand: 'hook-pre-tool' | 'hook-stop'): string {
  return [
    'if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    `exec ./node_modules/.bin/copilot-deliver ${subcommand};`,
    'elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    `exec pnpm exec copilot-deliver ${subcommand};`,
    'elif command -v npx >/dev/null 2>&1 && npx --no-install copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    `exec npx --no-install copilot-deliver ${subcommand};`,
    'else',
    `exec copilot-deliver ${subcommand};`,
    'fi',
  ].join(' ');
}

function buildHooksConfig(): string {
  const payload = {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: 'command',
          command: buildLocalFirstHookCommand('hook-pre-tool'),
          timeoutSec: 15,
        },
      ],
      stop: [
        {
          type: 'command',
          command: buildLocalFirstHookCommand('hook-stop'),
          timeoutSec: 15,
        },
      ],
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function buildSafeVsCodeSettings(detection: DetectedProject): string {
  const autoApprove: Record<string, boolean> = {
    './scripts/verify.sh': true,
    'copilot-deliver checkpoint': true,
    'copilot-deliver verify': true,
    'copilot-deliver audit': true,
    'copilot-deliver evidence': true,
    './node_modules/.bin/copilot-deliver checkpoint': true,
    './node_modules/.bin/copilot-deliver verify': true,
    './node_modules/.bin/copilot-deliver audit': true,
    './node_modules/.bin/copilot-deliver evidence': true,
  };

  for (const slot of ['typecheck', 'lint', 'test', 'build'] as const) {
    const candidate = detection.commands[slot];
    const body = detection.scriptBodies?.[slot] ?? '';
    if (
      candidate &&
      !UNSAFE_AUTO_APPROVE_META_REGEX.test(candidate) &&
      !UNSAFE_AUTO_APPROVE_META_REGEX.test(body)
    ) {
      autoApprove[candidate] = true;
    }
  }

  autoApprove['git push'] = false;
  autoApprove['rm -rf'] = false;
  autoApprove['.env'] = false;

  const settings = {
    'chat.tools.terminal.autoApprove': autoApprove,
    'search.exclude': {
      '**/.env': true,
      '**/.env.*': true,
      '**/.env.example': false,
    },
  };
  return `${JSON.stringify(settings, null, 2)}\n`;
}

function buildSpecTemplate(): string {
  return [
    '# Feature Title',
    '',
    '> Status: Draft',
    '> Owner: @your-org/maintainers',
    '',
    '## Summary',
    '',
    'Describe the user problem and expected outcome in 2–3 sentences.',
    '',
    '## Acceptance Criteria',
    '',
    '<!-- The default evidence mode is `ui` (Playwright test + screenshot + axe check). Mark a non-visual criterion with the inline tag `[logic]` (or `[evidence: logic]`) and declare its coverage scope with `[sources: ...]`. Logic evidence uses the unit-test runner configured in `.copilot-deliver.json` (`evidence.unit`), which `copilot-deliver init` detects from the project - it is never hard-coded to a specific framework. -->',
    '',
    '- **AC-1**: The dashboard renders the summary table.',
    '- **AC-2** [logic] [sources: src/money.ts]: Currency amounts are rounded half-up.',
    '',
    '## UI States',
    '',
    '- **Loading**: Define skeleton, spinner, or pending control behavior.',
    '- **Empty**: Define copy and primary call-to-action when no records exist.',
    '- **Error**: Define inline/banner messaging and retry behavior for failures (`401`, `403`, `5xx`).',
    '- **Success**: Define confirmation feedback and final rendered state.',
    '',
    '## Responsive Viewports',
    '',
    '- `1440x900` (desktop)',
    '- `390x844` (mobile)',
    '',
    '## Frozen Contract',
    '',
    '- Endpoints / schemas / shared types required before implementation starts:',
    '  - Example: `GET /api/example` returning `{ items: ExampleItem[] }`',
    '- Contract edits are frozen during automated delivery; changes require human approval.',
    '',
    '## Out of Scope',
    '',
    '- Live SSO / MFA provider integration tests (mocked auth boundaries only).',
    '- Unrelated refactoring or visual redesign outside the criteria above.',
    '',
  ].join('\n');
}

function buildFeatureMap(): string {
  return [
    '# Feature Map',
    '',
    'Track user-facing features, their frozen specs, primary routes, and verification coverage.',
    '',
    '| Feature | Spec | Entry Route / Surface | Contract Type | E2E Coverage | Status |',
    '| --- | --- | --- | --- | --- | --- |',
    '| _Example feature_ | `docs/specs/_template.md` | `/example` | `none` | `tests/e2e/example.spec.ts` | Planned |',
    '',
  ].join('\n');
}

function buildVerifyScript(): string {
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    '# Package-manager-neutral verification gate for copilot-deliver.',
    '# Pass optional flags through to verify, for example:',
    '#   ./scripts/verify.sh --canary',
    '',
    'run_copilot_deliver() {',
    '  if [ -x "./node_modules/.bin/copilot-deliver" ]; then',
    '    ./node_modules/.bin/copilot-deliver "$@"',
    '  elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '    pnpm exec copilot-deliver "$@"',
    '  elif command -v npx >/dev/null 2>&1 && npx --no-install copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '    npx --no-install copilot-deliver "$@"',
    '  elif command -v copilot-deliver >/dev/null 2>&1; then',
    '    copilot-deliver "$@"',
    '  else',
    '    echo "Error: copilot-deliver executable not found. Install it as a devDependency (npm/pnpm/yarn add -D copilot-deliver or github:Torres7707/copilot-deliver) or globally on PATH." >&2',
    '    return 127',
    '  fi',
    '}',
    '',
    'run_copilot_deliver audit',
    'run_copilot_deliver verify "$@"',
    '',
  ].join('\n');
}

function buildPackageManagerSetupStep(pm: PackageManager): string[] {
  if (pm === 'pnpm') {
    return [
      '      - uses: pnpm/action-setup@v4',
      '        with:',
      '          version: 9',
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '          cache: pnpm',
      '      - run: pnpm install --frozen-lockfile',
    ];
  }
  if (pm === 'yarn') {
    return [
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '          cache: yarn',
      '      - run: yarn install --frozen-lockfile',
    ];
  }
  if (pm === 'bun') {
    return [
      '      - uses: oven-sh/setup-bun@v2',
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '      - run: bun install --frozen-lockfile',
    ];
  }
  return [
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 22',
    '          cache: npm',
    '      - run: npm ci',
  ];
}

function buildWorkflow(detection: DetectedProject): string {
  return [
    '# Trust boundary notice:',
    '# A workflow inside the same repository can be modified by a PR branch with write access.',
    '# For production anti-cheat enforcement, combine this workflow with:',
    '#   1. GitHub Rulesets / branch protection requiring this check on `main`.',
    '#   2. CODEOWNERS reviews on `.github/`, `scripts/verify.sh`, and `.copilot-deliver.json`.',
    '#   3. Organization-level GitHub Rulesets required workflows so PRs cannot edit the judge itself.',
    '#',
    '# Dependency note:',
    '# `copilot-deliver` is expected as a devDependency in package.json (installed from npm or',
    '# `github:Torres7707/copilot-deliver`). Steps resolve the local binary first without downloading.',
    '',
    'name: copilot-deliver CI',
    '',
    'on:',
    '  pull_request:',
    '    branches: [main]',
    '  push:',
    '    branches: [main]',
    '',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    '',
    'jobs:',
    '  deliver-gates:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    ...buildPackageManagerSetupStep(detection.packageManager),
    '      - name: Anti-cheat diff audit',
    '        run: |',
    '          if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    '            ./node_modules/.bin/copilot-deliver audit',
    '          elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '            pnpm exec copilot-deliver audit',
    '          else',
    '            npx --no-install copilot-deliver audit',
    '          fi',
    '      - name: Frozen verification checks',
    '        run: |',
    '          if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    '            ./node_modules/.bin/copilot-deliver verify',
    '          elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '            pnpm exec copilot-deliver verify',
    '          else',
    '            npx --no-install copilot-deliver verify',
    '          fi',
    '      # Optional: generate and post deterministic AC evidence when a spec path is provided.',
    '      # - name: Assemble evidence table',
    "      #   if: github.event_name == 'pull_request'",
    '      #   run: |',
    '      #     if [ -x ./node_modules/.bin/copilot-deliver ]; then',
    '      #       ./node_modules/.bin/copilot-deliver evidence --spec docs/specs/<feature>.md --json',
    '      #     elif command -v pnpm >/dev/null 2>&1 && pnpm exec copilot-deliver --version </dev/null >/dev/null 2>&1; then',
    '      #       pnpm exec copilot-deliver evidence --spec docs/specs/<feature>.md --json',
    '      #     else',
    '      #       npx --no-install copilot-deliver evidence --spec docs/specs/<feature>.md --json',
    '      #     fi',
    '',
  ].join('\n');
}

function buildCodeowners(): string {
  return [
    '# Default ownership for protected copilot-deliver governance, contracts, and test gates.',
    '# Replace @your-org/maintainers with your repository team or maintainer handles.',
    '',
    '.github/ @your-org/maintainers',
    'scripts/verify.sh @your-org/maintainers',
    '.copilot-deliver.json @your-org/maintainers',
    'schemas/ @your-org/maintainers',
    'tests/e2e/ @your-org/maintainers',
    'eslint.config.* @your-org/maintainers',
    'tsconfig*.json @your-org/maintainers',
    '',
  ].join('\n');
}

export function buildManagedFiles(detection: DetectedProject): {
  files: ManagedTemplateFile[];
  copilotInstructionsFencedBlock: string;
} {
  const copilotInstructionsFencedBlock = buildCopilotInstructionsFencedBlock(detection);

  const files: ManagedTemplateFile[] = [
    {
      path: DEFAULT_CONFIG_FILENAME,
      content: buildConfigContent(detection),
    },
    {
      path: COPILOT_INSTRUCTIONS_PATH,
      content: `${copilotInstructionsFencedBlock}\n`,
    },
    {
      path: '.github/instructions/deliver-protected.instructions.md',
      content: buildProtectedInstructions(),
    },
    {
      path: '.github/skills/deliver-spec-seams/SKILL.md',
      content: buildSpecSeamsSkill(),
    },
    {
      path: '.github/skills/deliver-implement-guard/SKILL.md',
      content: buildImplementGuardSkill(),
    },
    {
      path: '.github/skills/deliver-pr-verifier/SKILL.md',
      content: buildPrVerifierSkill(),
    },
    {
      path: '.github/skills/deliver/SKILL.md',
      content: buildDeliverSkill(),
    },
    {
      path: '.github/agents/deliver.agent.md',
      content: buildDeliverAgent(),
    },
    {
      path: '.github/agents/deliver-verifier.agent.md',
      content: buildVerifierAgent(),
    },
    {
      path: '.github/prompts/deliver.prompt.md',
      content: buildDeliverPrompt(),
    },
    {
      path: VSCODE_HOOKS_CONFIG_PATH,
      content: buildHooksConfig(),
    },
    {
      path: VSCODE_SETTINGS_PATH,
      content: buildSafeVsCodeSettings(detection),
    },
    {
      path: 'docs/specs/_template.md',
      content: buildSpecTemplate(),
    },
    {
      path: 'docs/feature-map.md',
      content: buildFeatureMap(),
    },
    {
      path: VERIFY_SCRIPT_PATH,
      content: buildVerifyScript(),
      executable: true,
    },
    {
      path: '.github/workflows/copilot-deliver-ci.yml',
      content: buildWorkflow(detection),
    },
    {
      path: '.github/CODEOWNERS',
      content: buildCodeowners(),
    },
    {
      path: GITIGNORE_PATH,
      content: `${GITIGNORE_COPILOT_DELIVER_ENTRY}\n`,
    },
  ];

  return { files, copilotInstructionsFencedBlock };
}
