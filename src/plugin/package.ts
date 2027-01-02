/**
 * Awesome-copilot external plugin packaging for `copilot-deliver`.
 *
 * The `plugins/copilot-deliver/` directory is consumed by github/awesome-copilot
 * straight from a git commit SHA, so every file in it must be committed. This module
 * is the single source of truth for those files:
 *
 * - `scripts/build-plugin.mjs` writes them (via `dist/plugin/package.js`).
 * - `tests/init/plugin-package.test.ts` asserts the committed files still match.
 *
 * Skill bodies are never duplicated here: they are read back out of the same
 * `buildManagedFiles` output that `copilot-deliver init` scaffolds into a user
 * repository, so the plugin and the scaffolder cannot drift apart.
 *
 * Layout rules come from Agent Plugins v1.0.0 plus the awesome-copilot intake gates:
 * - `plugin.json` at the plugin root, closed top-level field set.
 * - Skills only load from `skills/<name>/SKILL.md`.
 * - Portable agents/commands/rules are not part of Agent Plugins v1; Copilot reads
 *   them from `com.github.copilot/agents/`. They are intentionally not shipped here
 *   (see `PLUGIN_OMITTED_COMPONENTS`).
 */
import type { DetectedProject } from '../init/detect.js';
import { buildManagedFiles } from '../init/templates.js';
import { findMigrationNotes } from '../init/upgrade.js';
import { uiRouteAdvertisement } from './ui-policy-roles.js';

export const PLUGIN_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const PLUGIN_NAME = 'copilot-deliver';
/** Directory (relative to the repository root) that awesome-copilot receives as `source.path`. */
export const PLUGIN_ROOT = 'plugins/copilot-deliver';
export const PLUGIN_REPOSITORY_URL = 'https://github.com/Torres7707/copilot-deliver';
export const PLUGIN_HOMEPAGE_URL = 'https://github.com/Torres7707/copilot-deliver#readme';
export const PLUGIN_LICENSE = 'MIT';
export const PLUGIN_AUTHOR = {
  name: 'Torres7707',
  url: 'https://github.com/Torres7707',
} as const;

/** Lowercase letters, digits and hyphens only; at most 10 entries of at most 30 characters. */
export const PLUGIN_KEYWORDS = [
  'copilot',
  'delivery',
  'tdd',
  'verification',
  'pull-request',
  'anti-cheat',
  'agent-skills',
  'spec',
] as const;

export const PLUGIN_DESCRIPTION =
  'Copilot-native delivery skills: spec disambiguation, guarded test-first implementation with anti-cheat gates, and read-only pull request verification.';

export interface PluginFile {
  /** Path relative to `PLUGIN_ROOT`, always using forward slashes. */
  path: string;
  content: string;
}

interface PluginSkillSource {
  /** Directory name under `skills/`; must equal the SKILL.md frontmatter `name`. */
  skillName: string;
  /** Path produced by `buildManagedFiles` for `copilot-deliver init`. */
  templatePath: string;
  /** One-line role description used by the generated plugin README. */
  role: string;
}

export const PLUGIN_SKILLS: readonly PluginSkillSource[] = [
  {
    skillName: 'grill-spec',
    templatePath: '.github/skills/grill-spec/SKILL.md',
    role:
      'Pre-delivery — investigate repository facts, interview in dependency-ordered frontier rounds, and draft a spec for governance registration without writing docs/specs or approving.',
  },
  {
    skillName: 'deliver-spec-seams',
    templatePath: '.github/skills/deliver-spec-seams/SKILL.md',
    role:
      "Stage 0 — clarify ambiguous specs, map architectural seams, run a blindspot pass, and emit a readiness verdict.",
  },
  {
    skillName: 'deliver-implement-guard',
    templatePath: '.github/skills/deliver-implement-guard/SKILL.md',
    role:
      "Stages 1-2 — outer acceptance tests, inner vertical-slice TDD, forbidden-mutation redlines, and a 3-round circuit breaker.",
  },
  {
    skillName: 'deliver-pr-verifier',
    templatePath: '.github/skills/deliver-pr-verifier/SKILL.md',
    role:
      "Stage 3 — strictly read-only PR verification of AC evidence, UNVERIFIED flags, and merge danger.",
  },
];

/**
 * Components deliberately left out of the plugin package.
 *
 * awesome-copilot's `findInstalledComponent` accepts `com.github.copilot/agents/*.md`,
 * but the `deliver` / `deliver-verifier` agent templates carry VS Code Agent UI
 * frontmatter (`handoffs`, `strict-tools-list`, `model-policy`) that Copilot CLI does
 * not define, and their bodies point at `.github/skills/...` paths that do not exist
 * inside an installed plugin. Shipping them would risk failing the intake install smoke
 * test for no gate benefit, because `skills/<name>/SKILL.md` already satisfies the
 * "at least one component" requirement.
 */
export const PLUGIN_OMITTED_COMPONENTS = ['com.github.copilot/agents/'] as const;

/**
 * Neutral project detection used only to reach the skill templates.
 *
 * `buildManagedFiles` renders every managed file from one detection object; the four
 * plugin SKILL.md bodies do not read any detection field, so an empty neutral project yields
 * byte-identical skill content without touching `src/init/templates.ts`.
 */
const NEUTRAL_DETECTION: DetectedProject = {
  hasPackageJson: true,
  packageManager: 'npm',
  monorepo: false,
  workspacePackages: [],
  commands: {},
  contract: { type: 'none' },
  // No unit-test runner is detected in the neutral project, and no model id is ever shipped.
  unitTest: {
    runner: 'custom',
    reportFormat: 'jest-json',
    coverageFormat: 'istanbul-json-summary',
    coverageThresholds: { lines: 80, branches: 75 },
  },
  warnings: [],
};

function findTemplateContent(templatePath: string): string {
  const { files } = buildManagedFiles(NEUTRAL_DETECTION);
  const match = files.find((file) => file.path === templatePath);
  if (!match) {
    throw new Error(
      `Plugin packaging expected "${templatePath}" in buildManagedFiles() output; the init templates changed.`,
    );
  }
  return match.content;
}

export interface PluginManifest {
  $schema: string;
  name: string;
  version: string;
  description: string;
  author: { name: string; url: string };
  homepage: string;
  repository: string;
  license: string;
  keywords: string[];
}

export function buildPluginManifest(version: string): PluginManifest {
  return {
    $schema: PLUGIN_SCHEMA_URL,
    name: PLUGIN_NAME,
    version,
    description: PLUGIN_DESCRIPTION,
    author: { ...PLUGIN_AUTHOR },
    homepage: PLUGIN_HOMEPAGE_URL,
    repository: PLUGIN_REPOSITORY_URL,
    license: PLUGIN_LICENSE,
    keywords: [...PLUGIN_KEYWORDS],
  };
}

export function buildPluginSkillFiles(): PluginFile[] {
  return PLUGIN_SKILLS.map((skill) => ({
    path: `skills/${skill.skillName}/SKILL.md`,
    content: findTemplateContent(skill.templatePath),
  }));
}

export function buildPluginReadme(version: string): string {
  const skillRows = PLUGIN_SKILLS.map(
    (skill) => `| \`skills/${skill.skillName}/SKILL.md\` | ${skill.role} |`,
  ).join('\n');

  const migration = findMigrationNotes();
  return [
    '# copilot-deliver (Copilot plugin)',
    '',
    `Agent Plugins v1.0.0 package for [\`copilot-deliver\`](${PLUGIN_REPOSITORY_URL}) ${version}.`,
    '',
    'This directory is the **Copilot plugin** distribution of the same skills that',
    '`copilot-deliver init` scaffolds into a repository. It ships all four Agent Skills and',
    'nothing else.',
    '',
    '## Recommended usage',
    '',
    'The plugin is a convenience entry point, not the primary install path. For the full',
    'pipeline (CLI gates, sealed packet evidence, review handoff, PR bodies) use one of:',
    '',
    '- `npx copilot-deliver init` — scaffold the whole delivery setup into your repository.',
    '- VS Code Agent UI — `/grill-spec` captures a draft only (never writes `docs/specs/`, never approves); select the `deliver` custom agent in normal interactive mode (do not use `Autopilot`, and enable `chat.agentHost.handoffs.enabled`) after `init` scaffolds `.github/`, then drive `copilot-deliver ui next --json`, `ui step`, and read-only `ui report --json`. Stop at `Pending read-only verifier`.',
    '- **Manual fresh-chat fallback (default while P1 is BLOCKED)**: the native handoff card stays closed. Open a New Chat, select the `deliver-verifier` agent on a distinct model from your own catalog, and paste the packet path plus external SHA-256 review brief. Never invoke verification via a subagent or self-report approval.',
    '',
    'The UI hook route is narrow and read-only by default:',
    '',
    '```text',
    uiRouteAdvertisement(),
    '```',
    '',
    'Legacy/headless Runner commands (`copilot-deliver checkpoint`, `verify`, `audit`, `evidence`,',
    '`run`, `watch`, `--resume`, `--answer`) remain supported, and the generated `.github/hooks/hooks.json`',
    'keeps the legacy `stop` hook while adding the UI `agentStop` signal. UI and old Runner state',
    'namespaces never cross.',
    '',
    'Install the CLI alongside the plugin if you want the skills to record checkpoints:',
    '',
    '```bash',
    'npm install --save-dev copilot-deliver',
    '```',
    '',
    '## Skills',
    '',
    '| Skill | Role |',
    '| --- | --- |',
    skillRows,
    '',
    '## Dependencies',
    '',
    '- **GitHub Copilot CLI** (or any Agent Plugins v1.0.0 client) to load `skills/*/SKILL.md`.',
    '- **Node.js >= 22** and the `copilot-deliver` npm package — the skills instruct the agent to',
    '  call `copilot-deliver ui`, `checkpoint`, `verify`, `audit` and `evidence`. Without the CLI',
    '  those commands are unavailable and the workflow stops at the first checkpoint.',
    '- No MCP server, hook, LSP server or extension is bundled.',
    '',
    ...migration,
    '',
    '## Layout',
    '',
    '```',
    'plugins/copilot-deliver/',
    '├── plugin.json',
    '├── README.md',
    '└── skills/',
    ...PLUGIN_SKILLS.map((skill) => `    ├── ${skill.skillName}/SKILL.md`),
    '```',
    '',
    '## How this directory is produced',
    '',
    'Do not edit these files by hand. Run `pnpm build:plugin` to regenerate them from',
    '`src/init/templates.ts` and the root `package.json` version, and keep',
    '`tests/init/plugin-package.test.ts` green so the committed files never drift.',
    '',
    '## License',
    '',
    'MIT — see the repository root `LICENSE`.',
    '',
  ].join('\n');
}

/** Every file that must exist under `PLUGIN_ROOT`, keyed by relative path. */
export function buildPluginFiles(version: string): PluginFile[] {
  return [
    {
      path: 'plugin.json',
      content: `${JSON.stringify(buildPluginManifest(version), null, 2)}\n`,
    },
    {
      path: 'README.md',
      content: buildPluginReadme(version),
    },
    ...buildPluginSkillFiles(),
  ];
}
