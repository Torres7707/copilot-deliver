export const GRILL_SPEC_SKILL_PATH = '.github/skills/grill-spec/SKILL.md';
export const GRILL_SPEC_SKILL_NAME = 'grill-spec';

export interface GrillSpecSkillAsset {
  path: string;
  content: string;
}

export const GRILL_SPEC_SKILL_CONTENT = [
  '---',
  `name: ${GRILL_SPEC_SKILL_NAME}`,
  'description: Interview the user to produce a frozen spec draft under docs/specs, or adopt an existing spec as an ignored draft. Use when the user invokes /grill-spec with a feature need. Never writes docs/specs and never approves.',
  'argument-hint: "<feature need>"',
  '---',
  '',
  '# Grill Spec',
  '',
  'Turn the user need in the argument into a complete spec draft through a short, focused interview.',
  'This command never approves a spec, never marks a spec verified, and never writes to `docs/specs/`.',
  '',
  '## Workflow',
  '',
  '1. If the need maps to an existing spec file, confirm the exact repo-relative path with the user and',
  '   run `copilot-deliver ui draft --target <path> --action adopt --json`. Adopt preserves the existing',
  '   file bytes exactly; it never overwrites or edits the file.',
  '2. For a new spec, choose a single-level lowercase ASCII slug such as `docs/specs/order-export.md`.',
  '   Ask one focused round of questions covering the user problem, acceptance criteria, evidence mode,',
  '   frozen contract, and out-of-scope items.',
  '3. Draft the markdown body in memory and stream it to stdin only:',
  '   `copilot-deliver ui draft --target docs/specs/<slug>.md --action create --input - --json`.',
  '   NEVER pass the spec body in argv, a `--body` flag, a shell string, or logs; stdin UTF-8 is the only body input.',
  '4. The draft must include a non-empty H1 title, unique non-empty `AC-n` criteria, a mode (`ui` default or',
  '   `[logic]`), `[sources: <repo-relative files>]` for every logic criterion, a non-empty `## Frozen Contract`,',
  '   and at least one `## Out of Scope` item. Fix validation issues with the user before retrying.',
  '5. Show the user the returned full text, target relative path, SHA-256, short challenge code, and expiry.',
  '   The short code only maps a human to a draft; it is not an authorization credential and grants nothing.',
  '',
  '## Hard boundaries',
  '',
  '- Never approve, never sign approval, never claim an approved or written spec, and never add or edit a registry entry.',
  '- Never call or ask for any public approve or mark-verified command; trusted approval belongs to a separate authority.',
  '- Before P0 is proven, create is draft-only: drafts live under the ignored `ui-v1/drafts/` area and the response',
  '  must say `Not written to docs/specs; awaiting a trusted approval channel.` Show that message verbatim.',
  '- Never write, create, or modify anything under `docs/specs/` yourself; only the future trusted approval channel may do so.',
  '- Never invent a model id, never edit git state, and never bypass validation by reflowing or weakening criteria.',
  '',
].join('\n');

export function buildGrillSpecSkill(): GrillSpecSkillAsset {
  return { path: GRILL_SPEC_SKILL_PATH, content: GRILL_SPEC_SKILL_CONTENT };
}
