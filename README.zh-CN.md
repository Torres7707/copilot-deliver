# copilot-deliver

[English](./README.md) | 简体中文

**GitHub Copilot 原生、前端技术栈无关的自动化交付流水线**，核心原则只有一条：**不让运动员自己批改考卷**。

将冻结的 Markdown 规格书或 GitHub Issue 转化为带确定性证据链的 Pull Request，适用于 React、Vue、Svelte、Next.js、Nuxt、Vite 及 monorepo 项目（`pnpm`、`npm`、`yarn`、`bun`）。

```text
spec / issue
  -> Stage 0：需求消歧（仅在真实阻塞时升级人工）
  -> Stage 1：契约校验与带 AC-* 标注的失败验收测试
  -> Stage 2：受守卫的实现与修复循环（连续 3 次同指纹报错硬熔断 -> BLOCKED.md，退出码 3）
  -> Stage 3：确定性证据清单 + 单次全新上下文跨模型只读 Verifier
  -> PR 追溯表输出（AC <-> Test <-> Screenshot sha256 <-> Status）
```

## 两种一等执行模式

| | 模式 1：纯 VS Code Agent UI（`vscode-ui`） | 模式 2：本地自动 Runner（`vscode-agent` / `copilot-cli`） |
| --- | --- | --- |
| **入口** | 在 VS Code Agent Chat 输入 `/deliver <spec>`（`.github/prompts/deliver.prompt.md` -> `deliver.agent.md`） | `copilot-deliver run <spec-or-issue>` 或 `copilot-deliver watch` |
| **环境要求** | Node `>= 22`、`git`、`.github/` 资产（**即使 `code` 和 `copilot` 都不在 `PATH` 也可用**） | Node `>= 22`、`git`、`gh`、`.github/hooks/hooks.json`，以及 `code`（`vscode-agent`）或可选的 `copilot`（`copilot-cli`） |
| **工作区** | 当前分支/工作目录 | `.copilot-deliver/worktrees/` 下的隔离 git worktree |
| **门禁与熔断** | 在集成终端独立运行 `audit`、`verify`、`checkpoint`（退出码 `3` + `BLOCKED.md`）、`evidence` | 自动编排 Stage 0–3，复用同一套门禁、`checkpoint` + `stop` 双通道握手与 `BLOCKED.md` 草稿 PR |
| **独立 Verifier** | 点击原生 **Hand off to read-only deliver-verifier** 按钮切换 | 全新 `code chat -m deliver-verifier` 调用（不复用会话）+ 哈希/状态净树校验 |
| **诚实的交互边界** | **需手动输入一次 `/deliver`，并在收尾时点击 Handoff 按钮。** | **通过 `code chat`（或可选 `copilot` CLI）自动派发各阶段。** |

> 纯 UI 模式完全不依赖外部 CLI Runner；零点击自动点火需要 `code chat` 本地自动 Runner（或未来可选的轻量 VS Code 伴生扩展）。

## 驱动一览

| 驱动 | 默认 | 执行方式 | 依赖 |
| --- | --- | --- | --- |
| `vscode-agent` | **是**（`runner.driver`） | `code -r/-n` 打开 worktree，`code chat -m <mode> -a <file> -` 通过 stdin 传入长提示词，等待 `.copilot-deliver/stages/` checkpoint 或 `.copilot-deliver/signals/` stop 信号 | VS Code CLI（`code chat --mode`）+ `.github/hooks/hooks.json` |
| `copilot-cli` | 可选（`--driver copilot-cli`，别名 `cli`） | 无头调用 `copilot -p <prompt> -s --agent --model --allow-tool --deny-tool --resume=<id>` | 可选 `copilot` 二进制（缺失时 `doctor` 报 `skip`，永不失败） |
| `mock` | 离线测试（`--driver mock`） | `MockCopilotDriver` / `MockAgentDriver` | 无 |

## 信任边界

- **基于基线分支的治理配置**：`audit` 与 `verify`（本地与 CI 均适用）优先从可信基线（`origin/main` 或 merge-base）读取 `.copilot-deliver.json` 与限时 `waivers`。`audit` 默认包含未提交的工作区变更，且在 `enforce` 模式下拒绝仅存在于工作区的自批豁免或 `mode: observe` 降级。
- **IDE `preToolUse` 钩子守卫**：`.github/hooks/hooks.json` 调用 `copilot-deliver hook-pre-tool`（拒绝时退出码 `2`，畸形 JSON 输入 fail-closed），采用严格只读白名单：拦截所有非只读工具（含 `apply_patch`、`uri`、`..` 穿越与 `file://` URI）修改受保护路径、对 `.env*`（放行 `.env.example`）的读写与搜索、危险 `git` 命令（`push`、`reset --hard`、`branch -f/-D`、`apply`、`stash pop/drop/clear`）、删除受保护祖先目录以及涉及受保护路径的脚本/解释器命令。
- **受信任 Issue 回复鉴权**：`watch` 仅在回复者属于 `runner.allowedAnswerAuthors`（如已配置）或为 Issue 作者本人时才自动恢复等待澄清的任务，忽略第三方无关评论。
- **单仓库边界 vs GitHub Rulesets**：本地钩子与脚本可防误改；生产级防作弊必须配合 GitHub Rulesets / 分支保护、`CODEOWNERS` 审查和 CI 固定版本校验。
- **Verifier 预检、显式裁决与净树校验**：Stage 0 前即校验 `verifierModel !== implementerModel`。`vscode-agent` 模式下 Stage 3 前校验 `.github/agents/deliver-verifier.agent.md` 与基线一致且满足 `strict-tools-list: true`、`model-policy: required`、只读工具及独立模型。仅显式 `Verdict: APPROVE` 才会打开正式 PR（`CHANGES_REQUESTED` 触发阻塞 Draft PR，缺失裁决则降级为等待人工确认的 Draft PR）。净树快照使用 `readlink` 哈希符号链接目标并覆盖非 IPC ignored 文件（仅忽略 `.copilot-deliver/{stages,signals,state}/`），任何意外修改都会抛出 `TrustBoundaryError`。

## 明确的非目标（v0.1）

- 真实 IdP / SSO / MFA 在线 E2E（仅覆盖 mocked 鉴权边界）。
- 跨机器像素 diff 视觉门禁（截图仅作带 `sha256` 的确定性证据）。
- 未冻结的后端契约或自行臆造接口字段。
- 自动合并或直接推送到 `main`。
- 搬运/内置第三方技能源码包。
- 远程 GitHub Actions 执行（`GitHubActionsRuntimeAdapter` 仅作为 v0.2 扩展缝预留）或多 Agent 并行 worktree 编排。

## 与 Matt Pocock Skills / `pstack` 零冲突

仓库生成的指令、Agent、Prompt、Hooks 与 3 个技能（`deliver-spec-seams`、`deliver-implement-guard`、`deliver-pr-verifier`）均为 **100% 原创 MIT 资产**，不内置任何第三方 Pocock 或 `pstack` 源码。二者角色互补、可安心共存：个人技能帮助你规划和编写代码，`copilot-deliver` 负责机械化的交付契约、反作弊 diff 审计、熔断器与独立只读 PR 证据链。

---

## 快速开始

### 从源码构建与体检

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/bin/copilot-deliver.js doctor
```

`doctor` 会输出三档模式就绪度（`vscode-ui`、`vscode-agent`、`copilot-cli`）。缺失 `code` 仅给出警告（`vscode-ui` 仍为 `READY`，整体 `ok: true`）；缺失 `copilot` 显示为 `skip`，绝不会导致体检失败。

### 初始化目标仓库

```sh
copilot-deliver init --cwd /path/to/your-app --dry-run
copilot-deliver init --cwd /path/to/your-app --yes
```

`init` 拒绝修改不含 `package.json` 的空目录，不自动安装依赖；若目标仓库已存在自定义 `.vscode/settings.json`，绝不会覆盖它，而是写入 `.vscode/settings.copilot-deliver.recommended.json` 并提示手动合并。

### 模式 1：纯 VS Code Agent UI（`/deliver`）

1. 用 VS Code 打开已初始化的仓库。
2. 在 Copilot Agent Chat 中输入 `/deliver docs/specs/my-feature.md`。
3. `deliver` Agent 会通过集成终端调用 `copilot-deliver verify`、`audit`、`checkpoint`（连续 3 次同指纹失败自动写入 `BLOCKED.md` 并退出 `3`）及 `evidence`。
4. 所有确定性检查通过后，点击 **Hand off to read-only deliver-verifier** 按钮进入独立只读审查。

### 模式 2：本地自动 Runner（`vscode-agent` / `copilot-cli` / `mock`）

```sh
# 默认主驱动：通过 `code chat` 调度 VS Code Agent
copilot-deliver run docs/specs/my-feature.md

# 回答 Stage 0 澄清问题后恢复
copilot-deliver run docs/specs/my-feature.md --resume <run-id> --answer "Use inline banner"

# 可选次驱动：无头 Copilot CLI
copilot-deliver run #42 --driver copilot-cli

# 轮询带标签的 GitHub Issue 或本地 docs/specs/
copilot-deliver watch --once --label ready-for-ai
```

## CLI 命令参考（共 10 条）

| 命令 | 说明 | 关键选项 / 退出码 |
| --- | --- | --- |
| `doctor` | 输出 `vscode-ui`、`vscode-agent`、`copilot-cli` 三档就绪报告 | `--cwd`, `--json`（`0` 正常 / `1` 必需项失败） |
| `init` | 规划并脚手架配置、`.github/` 资产、hooks 与安全 `.vscode/settings*.json` | `--cwd`, `--yes`, `--dry-run`, `--force`, `--contract`, `--json` |
| `audit` | 零配置 L0 反作弊 diff 审计（对比基线） | `--cwd`, `--base`, `--head`, `--mode`, `--config`, `--json` |
| `verify` | 执行冻结验证命令，禁止静默跳过并支持 `--canary` 负向探针 | `--cwd`, `--canary`, `--canary-file`, `--config`, `--json` |
| `evidence` | 生成 `evidence.json` 与 PR 追溯表（绑定 `AC-*`、测试、截图哈希与 axe） | `--cwd`, `--spec`, `--playwright-report`, `--axe-report`, `--output`, `--commit-sha`, `--json` |
| `run <spec-or-issue>` | 在隔离 git worktree 中执行 4 阶段交付流水线 | `--cwd`, `--resume`, `--answer`, `--driver`, `--config`, `--dry-run`, `--json` |
| `watch` | 轮询带标签的 GitHub Issue 和本地 specs 目录 | `--cwd`, `--once`, `--interval`, `--label`, `--specs-dir`, `--driver`, `--config`, `--json` |
| `hook-stop` | 存在活跃 Runner 时写入 `.copilot-deliver/signals/<runId>.stop.json`，否则静默跳过 | `--cwd`, `--run`, `--json`（**始终退出 `0`**） |
| `hook-pre-tool` | 按 VS Code `PreToolUse` JSON 规范拦截受保护路径、`.env*` 与危险 shell 命令 | `--cwd`, `--tool`, `--path`, `--command`, `--json`（`0` 放行 / `2` 拒绝） |
| `checkpoint` | 写入阶段回执并执行独立 3 轮同指纹硬熔断 | `--run`, `--stage`, `--status`, `--summary`, `--error`, `--error-file`, `--reason`, `--spec`, `--branch`, `--max-rounds`, `--cwd`, `--json`（`0` 正常 / `3` 熔断） |

## 脚手架目录结构（17 个受管文件）

```text
.gitignore                                         # 非破坏性追加 .copilot-deliver/
.copilot-deliver.json                              # 冻结命令、protectedPaths、runner.driver: "vscode-agent"
.github/
  CODEOWNERS                                       # 治理路径属主模板
  copilot-instructions.md                          # <= 100 行，带受管标记块
  agents/
    deliver.agent.md                               # 主编排 Agent，内置 handoffs -> deliver-verifier
    deliver-verifier.agent.md                      # 只读 Verifier（tools: [read, search]，独立模型）
  hooks/
    hooks.json                                     # preToolUse 守卫 + 静默 stop 信号
  instructions/
    deliver-protected.instructions.md              # applyTo 受保护路径规则
  prompts/
    deliver.prompt.md                              # VS Code Agent UI 的 /deliver 斜杠命令
  skills/
    deliver-spec-seams/SKILL.md                    # 原创 MIT Stage 0 消歧技能
    deliver-implement-guard/SKILL.md               # 原创 MIT 双循环 TDD 与熔断技能
    deliver-pr-verifier/SKILL.md                   # 原创 MIT 只读 PR 审查技能
  workflows/
    copilot-deliver-ci.yml                         # 固定版本 CI 模板与 Rulesets 提醒
.vscode/
  settings.json                                    # 安全 autoApprove（若已存在则输出 .recommended.json）
docs/
  feature-map.md
  specs/_template.md
scripts/
  verify.sh                                        # 可执行验证入口脚本
```

## VS Code GUI 人工验收清单

自动化测试已覆盖 CLI、钩子、双通道握手以及本地 `code --version` / `code chat --help` 探针，以下 GUI 交互建议在真实 VS Code 窗口人工确认：

- [ ] **Workspace Trust 提示**：首次由 `vscode-agent` 打开新 worktree 窗口时，确认已信任工作区以确保钩子和终端正常运行。
- [ ] **首次终端命令授权**：确认安全命令（`./scripts/verify.sh`、`copilot-deliver checkpoint`、`verify`、`audit`、`evidence`）匹配 `.vscode/settings.json`（或合并后的建议文件），且 `git push`、`rm -rf`、`.env` 保持拦截。
- [ ] **Agent UI 钩子联动**：尝试修改受保护文件（如 `scripts/verify.sh` 或 `.github/hooks/hooks.json`）应被 `preToolUse` 拒绝；普通对话结束时 `hook-stop` 应静默退出 `0`、无报错。
- [ ] **真实 `/deliver` 与 Handoff 切换**：输入 `/deliver docs/specs/_template.md`，点击 **Hand off to read-only deliver-verifier**，确认 VS Code 切换至只读且使用独立模型的 `deliver-verifier`。

## 许可证

MIT，详见 [LICENSE](./LICENSE)。
