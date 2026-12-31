# copilot-deliver (Copilot plugin)

Agent Plugins v1.0.0 package for [`copilot-deliver`](https://github.com/Torres7707/copilot-deliver) 0.1.2.

This directory is the **Copilot plugin** distribution of the same skills that
`copilot-deliver init` scaffolds into a repository. It is intentionally small: it ships
the three Agent Skills and nothing else.

## Recommended usage

The plugin is a convenience entry point, not the primary install path. For the full
pipeline (CLI gates, checkpoint receipts, Playwright evidence, PR bodies) use one of:

- `npx copilot-deliver init` — scaffold the whole delivery setup into your repository.
- VS Code Agent UI — select the `deliver` custom agent in normal interactive mode (do not use `Autopilot`, and enable `chat.agentHost.handoffs.enabled`) after `init` scaffolds `.github/`, run `/deliver`, stop at `Pending read-only verifier`, and hand off interactively to `deliver-verifier` on a distinct model (never via subagent or self-verification).

Install the CLI alongside the plugin if you want the skills to record checkpoints:

```bash
npm install --save-dev copilot-deliver
```

## Skills

| Skill | Role |
| --- | --- |
| `skills/deliver-spec-seams/SKILL.md` | Stage 0 — clarify ambiguous specs, map architectural seams, run a blindspot pass, and emit a readiness verdict. |
| `skills/deliver-implement-guard/SKILL.md` | Stages 1-2 — outer acceptance tests, inner vertical-slice TDD, forbidden-mutation redlines, and a 3-round circuit breaker. |
| `skills/deliver-pr-verifier/SKILL.md` | Stage 3 — strictly read-only PR verification of AC evidence, UNVERIFIED flags, and merge danger. |

## Dependencies

- **GitHub Copilot CLI** (or any Agent Plugins v1.0.0 client) to load `skills/*/SKILL.md`.
- **Node.js >= 22** and the `copilot-deliver` npm package — the skills instruct the agent to
  call `copilot-deliver checkpoint`, `verify`, `audit` and `evidence`. Without the CLI those
  commands are unavailable and the workflow stops at the first checkpoint.
- No MCP server, hook, LSP server or extension is bundled.

## Layout

```
plugins/copilot-deliver/
├── plugin.json
├── README.md
└── skills/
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
