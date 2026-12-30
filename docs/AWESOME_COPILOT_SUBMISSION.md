# Submitting `copilot-deliver` to awesome-copilot

This covers the **external plugin** submission for `plugins/copilot-deliver/` in <https://github.com/github/awesome-copilot>.

## Prerequisites

Submit only when all of the following are true:

- The plugin files are committed on `main` and the tag `vX.Y.Z` exists in `Torres7707/copilot-deliver`.
- The npm publish for the same version succeeded (see [RELEASING.md](./RELEASING.md)).
- `plugins/copilot-deliver/plugin.json` `version` equals the submitted version.

awesome-copilot fetches the plugin **directly from the immutable ref/SHA in your repository**. It never runs your build, which is why every file under `plugins/copilot-deliver/` is committed and why `tests/init/plugin-package.test.ts` guards against drift.

## Submission link

<https://github.com/github/awesome-copilot/issues/new?template=external-plugin.yml>

Do **not** open a pull request editing `plugins/external.json`; the maintainers reject those. The issue form is the only accepted path.

## Form fields

Fill the issue form exactly like this (replace `X.Y.Z` and the SHA with the real release values):

| Field (form label) | Value |
| --- | --- |
| **Plugin name** | `copilot-deliver` |
| **Short description** | `Copilot-native delivery skills: spec disambiguation, guarded test-first implementation with anti-cheat gates, and read-only pull request verification.` |
| **GitHub repository** | `Torres7707/copilot-deliver` |
| **Plugin path inside the repository** | `plugins/copilot-deliver` |
| **Ref to review** | `vX.Y.Z` (the release tag) |
| **Commit SHA to review** | the full 40-character SHA that `vX.Y.Z` points at |
| **Version** | `X.Y.Z` (must equal `plugin.json` `version`) |
| **License identifier** | `MIT` |
| **Author name** | `Torres7707` |
| **Author URL** | `https://github.com/Torres7707` |
| **Homepage URL** | `https://github.com/Torres7707/copilot-deliver#readme` |
| **Keywords** | `copilot`, `delivery`, `tdd`, `verification`, `pull-request`, `anti-cheat`, `agent-skills`, `spec` |
| **Additional notes for reviewers** | Mention that the plugin ships Agent Skills only (no MCP server, hooks, or extension) and that the primary install path is `npx copilot-deliver init`. |

Then tick all four **Submission checklist** boxes:

- The plugin lives in a public GitHub repository.
- The ref and/or sha provided is immutable (release tag and/or full 40-character commit SHA), not a branch.
- This submission follows the contribution, security, and responsible AI policies.
- This plugin is not already listed in the Awesome Copilot marketplace.

### Getting the commit SHA for a tag

```bash
git fetch --tags origin
git rev-list -n 1 vX.Y.Z
```

Use the full 40-character output. A short SHA in the "Ref to review" field is rejected; the "Commit SHA to review" field requires all 40 characters. If you supply both `ref` and `sha`, they must resolve to the same commit or the ref/SHA consistency gate fails.

### Field rules worth knowing

- `source.ref` must be a **tag** or a commit SHA. Branch names (`main`, `master`, `develop`, `dev`, `trunk`) and `refs/heads/...` are rejected.
- `source.path` must be the **plugin root directory**, not the manifest file. `plugins/copilot-deliver` is correct; `plugins/copilot-deliver/plugin.json` is rejected.
- Keywords must be lowercase letters, numbers and hyphens only, at most 10 entries of at most 30 characters each.
- Do **not** add the `canvas` keyword: this plugin has no canvas extension, and adding the keyword turns on the canvas structure gate, which would then fail.
- The version must be valid SemVer (`X.Y.Z`).

## What awesome-copilot validates

After you submit, the intake workflow runs automated gates against the files at your ref/SHA:

| Gate | What it checks | How this plugin satisfies it |
| --- | --- | --- |
| **Spec compliance** | `plugin.json` at the plugin root, `$schema` = `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`, closed top-level field set, name pattern, non-empty `version`/`description`, valid `author`, no MCP errors | Manifest uses exactly `$schema`, `name`, `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` |
| **Vally lint** | Every `skills/<name>/SKILL.md` passes `@microsoft/vally` (spec compliance + valid file references) | All three SKILL.md files pass `vally lint` with 2/2 checks |
| **Install smoke test** | Installs the plugin into a temporary Copilot CLI marketplace and requires `plugin.json` plus at least one loadable component | `skills/deliver-spec-seams/SKILL.md` is discovered as a skill component |
| **Version match** | The submitted version equals `plugin.json` `version` at both `ref` and `sha` | `plugin.json` version is generated from the root `package.json` version |
| **Ref/SHA consistency** | `source.ref` resolves to the same commit as `source.sha` | Only submit a tag and the SHA it points at |
| **Canvas structure** | Only runs when the `canvas` keyword is present | Not applicable — no `canvas` keyword |

If a gate fails, a maintainer comments on the issue with the log; fix the cause in your repository, publish a new tag, and update the issue (or resubmit).

## Why only skills are shipped

Agent Plugins v1.0.0 defines two portable component types: skills in `skills/<name>/SKILL.md`, and MCP servers in a root `mcp.json`. Agents, commands, rules, hooks and LSP servers are **client-specific** and live under `com.github.copilot/` (for example `com.github.copilot/agents/`).

`com.github.copilot/agents/` is accepted by the intake gates, but this plugin deliberately does not ship it:

- The `deliver` / `deliver-verifier` agent templates use VS Code Agent UI frontmatter (`handoffs`, `strict-tools-list`, `model-policy`) that Copilot CLI does not define.
- Their bodies reference `.github/skills/...` paths that do not exist inside an installed plugin.
- `skills/<name>/SKILL.md` already satisfies the "at least one component" requirement, so the agents add intake risk without gate benefit.

The agents and the `/deliver` prompt are still delivered by the primary path, `npx copilot-deliver init`, which scaffolds them into the consuming repository where those paths resolve correctly.

## Regenerating the plugin after a template change

```bash
pnpm build            # compiles src/ to dist/ (build-plugin.mjs imports dist/plugin/package.js)
pnpm build:plugin     # rewrites plugins/copilot-deliver/
pnpm test             # tests/init/plugin-package.test.ts fails on drift
```

Commit the regenerated files together with the template change. CI runs `node scripts/build-plugin.mjs --check` during the release workflow, and `pnpm test` enforces the same invariant on every PR.
