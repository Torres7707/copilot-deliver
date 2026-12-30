# copilot-deliver Ticket DAG

> Derived from [`docs/spec.md`](./spec.md). All Wave 2 branches (`T1`–`T4`) are merged on `Torres7707/w5-mvp-integration` along with the Wave 3 `vscode-ui` + `vscode-agent` integration.

## Dependency Graph

```text
T0 (Foundation)
 ├── T1 (doctor + init + original MIT templates/skills/agents)
 ├── T2 (audit + 4 cheat-PR fixtures)
 ├── T3 (verify/--canary + evidence + Playwright reporter)
 └── T4 (run + watch 4-stage state machine)
          │
          ▼
T5 (Merge + vscode-ui & vscode-agent pivot + hooks + standalone breaker + bilingual docs)
          │
          ▼
Wave 4 (Independent cross-model code review -> PR)
```

## Delivered Ownership Summary

| Ticket | Status | Scope |
| --- | --- | --- |
| **T0** | Done | Tooling scaffold, core seams (`config`, `exec`, `git`, `github-client`, `runtime-adapter`, `spec-parser`, `errors`), CLI stubs, core tests. |
| **T1** | Merged | `src/doctor/`, `src/init/`, `tests/doctor/`, `tests/init/`. |
| **T2** | Merged | `src/audit/`, `tests/audit/`, `tests/fixtures/audit/cheat-pr-*`. |
| **T3** | Merged | `src/verify/`, `src/evidence/`, `tests/verify/`, `tests/evidence/`. |
| **T4** | Merged | `src/runner/`, `tests/runner/`. |
| **T5** | Integrated | Shared core modules (`agent-driver`, `checkpoint-schema`, `fingerprint`, `run-state`, `blocked`), `src/hooks/` (`checkpoint`, `stop`, `pre-tool`), 10 CLI commands, `init` UI assets (`/deliver`, `deliver.agent.md`, `hooks.json`, non-destructive `.vscode/settings*.json`), tiered 3-mode `doctor`, `docs/spec.md`, `docs/tickets.md`, `README.md`, `README.zh-CN.md`, and integration tests. |

## T5 Acceptance Criteria

- All 4 Wave 2 branches merge with zero conflicts.
- Primary driver defaults to `vscode-agent` (`code chat` + dual-channel `checkpoint` / `stop` handshake); `copilot-cli` is optional (`skip` in `doctor`); `mock` supports offline testing.
- First-class `vscode-ui` mode works with Node `>= 22`, `git`, and `.github/` assets even when both `code` and `copilot` are absent from `PATH` (`doctor` returns `vscode-ui.ready === true` and `ok === true`).
- Standalone `checkpoint` enforces the normalized SHA-256 3-round circuit breaker and `contract_conflict` escalation, writing `BLOCKED.md` and exiting `3`.
- `hook-pre-tool` returns official VS Code `PreToolUse` JSON and exits `2` on protected paths, `.env*` (allowing `.env.example`), `git push`, `rm -rf`, and mutating shell commands; `hook-stop` always exits `0` and stays silent when no runner is active.
- `init` never overwrites an existing custom `.vscode/settings.json` (writes `.vscode/settings.copilot-deliver.recommended.json` and emits a warning).
- Bilingual `README.md` and `README.zh-CN.md` show the dual-mode comparison, trust boundaries, non-goals, zero-conflict explanation with Pocock/`pstack`, full 10-command reference, and manual VS Code GUI verification checklist.
- `pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm test && pnpm build`, `node dist/bin/copilot-deliver.js --help`, and `node dist/bin/copilot-deliver.js doctor --json` all pass.
