# copilot-deliver (Copilot plugin)

Agent Plugins v1.0.0 package for [`copilot-deliver`](https://github.com/Torres7707/copilot-deliver) 0.1.2.

This directory is the **Copilot plugin** distribution of the same skills that
`copilot-deliver init` scaffolds into a repository. It ships all four Agent Skills and
nothing else.

## Recommended usage

The plugin is a convenience entry point, not the primary install path. For the full
pipeline (CLI gates, sealed packet evidence, review handoff, PR bodies) use one of:

- `npx copilot-deliver init` — scaffold the whole delivery setup into your repository.
- VS Code Agent UI — `/grill-spec` captures a draft only (never writes `docs/specs/`, never approves); select the `deliver` custom agent in normal interactive mode (do not use `Autopilot`, and enable `chat.agentHost.handoffs.enabled`) after `init` scaffolds `.github/`, then drive `copilot-deliver ui next --json`, `ui step`, and read-only `ui report --json`. Stop at `Pending read-only verifier`.
- **Manual fresh-chat fallback (default while P1 is BLOCKED)**: the native handoff card stays closed. Open a New Chat, select the `deliver-verifier` agent on a distinct model from your own catalog, and paste the packet path plus external SHA-256 review brief. Never invoke verification via a subagent or self-report approval.

The UI hook route is narrow and read-only by default:

```text
UI hook route (ui-v1):
  subcommands: draft, next, step, report
  call shape: one itemized copilot-deliver ui <action> command, fixed local binary
  stdin: exactly one prepared .copilot-deliver/ui-input/ui-input-*.md redirect (draft create / step)
  forbidden: --approved/--verdict/--model/--commit-sha/--force/--shell wrappers and compound calls
  native card: disabled (P1 BLOCKED); manual fresh chat is the documented fallback
```

Legacy/headless Runner commands (`copilot-deliver checkpoint`, `verify`, `audit`, `evidence`,
`run`, `watch`, `--resume`, `--answer`) remain supported, and the generated `.github/hooks/hooks.json`
keeps the legacy `stop` hook while adding the UI `agentStop` signal. UI and old Runner state
namespaces never cross.

Install the CLI alongside the plugin if you want the skills to record checkpoints:

```bash
npm install --save-dev copilot-deliver
```

## Skills

| Skill | Role |
| --- | --- |
| `skills/grill-spec/SKILL.md` | Pre-delivery — investigate repository facts, interview in dependency-ordered frontier rounds, and draft a spec for governance registration without writing docs/specs or approving. |
| `skills/deliver-spec-seams/SKILL.md` | Stage 0 — clarify ambiguous specs, map architectural seams, run a blindspot pass, and emit a readiness verdict. |
| `skills/deliver-implement-guard/SKILL.md` | Stages 1-2 — outer acceptance tests, inner vertical-slice TDD, forbidden-mutation redlines, and a 3-round circuit breaker. |
| `skills/deliver-pr-verifier/SKILL.md` | Stage 3 — strictly read-only PR verification of AC evidence, UNVERIFIED flags, and merge danger. |

## Dependencies

- **GitHub Copilot CLI** (or any Agent Plugins v1.0.0 client) to load `skills/*/SKILL.md`.
- **Node.js >= 22** and the `copilot-deliver` npm package — the skills instruct the agent to
  call `copilot-deliver ui`, `checkpoint`, `verify`, `audit` and `evidence`. Without the CLI
  those commands are unavailable and the workflow stops at the first checkpoint.
- No MCP server, hook, LSP server or extension is bundled.

## Upgrading from 0.1.2

Run `copilot-deliver init --upgrade --dry-run` first: it prints a non-destructive
diff against the current sources (templates registry v2) and writes nothing.

- Existing `.copilot-deliver.json`, `.vscode/settings.json`, user CODEOWNERS lines, hook order and user tests are preserved.
- A same-name custom skill is skipped, never overwritten; official 0.1.2 skills are refreshed safely.
- New v0.2.0 `/grill-spec` skill, read-only verifier prompt, UI `agentStop` hook and updated deliver assets are added.
- The native handoff card stays closed (P1 BLOCKED); manual fresh chat with `deliver-verifier` on a distinct model is the fallback.
- `copilot-deliver init --upgrade --rollback` restores every managed file the previous upgrade wrote, preserving files edited afterwards.
- Upgrade never edits global VS Code settings and never grants approval.

## Layout

```
plugins/copilot-deliver/
├── plugin.json
├── README.md
└── skills/
    ├── grill-spec/SKILL.md
    ├── deliver-spec-seams/SKILL.md
    ├── deliver-implement-guard/SKILL.md
    ├── deliver-pr-verifier/SKILL.md
```

## How this directory is produced

Do not edit these files by hand. Run `pnpm build:plugin` to regenerate them from
`src/init/templates.ts` and the root `package.json` version, and keep
`tests/init/plugin-package.test.ts` green so the committed files never drift.

## License

MIT — see the repository root `LICENSE`.
