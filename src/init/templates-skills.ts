/** Skill and instruction scaffolding owned by T16 (`src/init/templates/skills.ts`). */
import type { DetectedProject } from './detect.js';

/** Concise repository instructions plus the deliver/verifier delivery posture. */
export function buildCopilotInstructions(detection: DetectedProject): string {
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
  commandLines.push(`- Full gate: \`./scripts/verify.sh\``);

  const lines = [
    '<!-- copilot-deliver:start -->',
    '# Repository Delivery Guardrails',
    '',
    '## Commands',
    ...commandLines,
    '',
    '## Delivery Modes',
    '- **VS Code Agent UI (`/grill-spec` then `/deliver`)**: `/grill-spec` produces only an ignored draft (never writes `docs/specs/`, never approves). Select the `deliver` custom agent in normal interactive mode (do **not** use `Autopilot`; enable `chat.agentHost.handoffs.enabled`), drive `copilot-deliver ui next --json`, `ui step` and read-only `ui report --json`, stop at `Pending read-only verifier`, and use the manual fresh-chat fallback with `deliver-verifier` on a distinct model.',
    '- **Local Auto-Runner (`vscode-agent`)**: `copilot-deliver run <spec-or-issue>` dispatches `code chat` with `.github/hooks/hooks.json` (`preToolUse`, legacy `stop`, UI `agentStop`) and `checkpoint` receipts.',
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
    '- Verifier: `.github/agents/deliver-verifier.agent.md` + `.github/prompts/deliver-verifier.prompt.md` (read-only, no pinned model id: pick a distinct model per project)',
    '- Hooks: `.github/hooks/hooks.json` (`preToolUse` guard + legacy `stop` + UI `agentStop` signals)',
    '- Skills: `.github/skills/deliver/SKILL.md` (the `/deliver` command on VS Code 1.151+), `.github/skills/grill-spec/SKILL.md` (optional draft-only interview), `.github/skills/deliver-{spec-seams,implement-guard,pr-verifier}/SKILL.md`',
    '<!-- copilot-deliver:end -->',
  ];

  return lines.join('\n');
}

/**
 * The `deliver` agent and the `/deliver` skill share one orchestrator body; see `deliver.ts`.
 * Two entry points, one workflow: they cannot drift apart.
 */
export { buildDeliverAgent } from './templates-deliver.js';
export { buildDeliverSkill } from './templates-deliver.js';
export { buildDeliverPrompt } from './templates-deliver.js';
