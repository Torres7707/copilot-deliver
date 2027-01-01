# copilot-deliver

[English](./README.md) | 简体中文

教程网站（中文 / English）: https://torres7707.github.io/copilot-deliver-guide/

**copilot-deliver 将 GitHub Copilot Agent 工作变成面向软件团队的有门禁交付流水线：规格 → 受控实现 → 只读验证 → Pull Request。**

```text
spec / issue
  -> Stage 0：消除阻塞性歧义
  -> Stage 1：校验契约并添加带 AC 标记的失败测试
  -> Stage 2：受控实现（连续 3 次相同失败 -> BLOCKED.md）
  -> Stage 3：证据 + 全新上下文、跨模型只读验证
  -> PR 追溯：AC <-> Test <-> Evidence <-> Status
```

**差异**
- Fail-closed 门禁：遇到不确定或格式错误的操作就拒绝，并给出可执行指引。
- 安全不依赖 Agent 自觉遵守。
- 独立模型验证者只读审查证据。
- 不需要 MCP server 或 VS Code 扩展。

## 快速开始

需要 Node.js `>= 22` 和 Git。

```sh
# 在项目目录中直接初始化（推荐）
cd /path/to/your-app
npx copilot-deliver init

# 或全局安装后初始化
npm install -g copilot-deliver
cd /path/to/your-app
copilot-deliver init --yes

# 或作为项目 devDependency 共享版本
npm install -D copilot-deliver
npx copilot-deliver init
```

如需尚未发布的最新 `main`：

```sh
pnpm add -D github:Torres7707/copilot-deliver
```

`--cwd` 默认是当前目录，从别处运行时才需要显式传入。`init` 会生成配置、治理钩子与 VS Code Agent 资产；不会安装项目依赖，也不会覆盖自定义 `.vscode/settings.json`。可先用 `--dry-run` 预览。运行 `copilot-deliver doctor` 查看各模式就绪情况；缺失可选 CLI 不会阻塞 UI 模式。

### 模式 1：VS Code Agent UI

用 VS Code 打开初始化后的项目，在普通交互模式（非 Autopilot）中选择 `deliver` 自定义 Agent，然后运行：

```text
/deliver docs/specs/my-feature.md
```

启用 `chat.agentHost.handoffs.enabled` 后需新开聊天。实现会停在 `Pending read-only verifier`；请交给一个使用不同模型的全新 `deliver-verifier` 会话。

### 模式 2：本地自动 Runner

```sh
copilot-deliver run docs/specs/my-feature.md
copilot-deliver run #42 --driver copilot-cli
copilot-deliver watch --once --label ready-for-ai
```

无头运行要求在 `.copilot-deliver.json` 配置互不相同的 `runner.implementerModel` 和 `runner.verifierModel`。默认 `vscode-agent` 驱动使用 `code chat`；`copilot-cli` 为可选。

## 两种一等执行模式

| | VS Code Agent UI（`vscode-ui`） | 本地自动 Runner（`vscode-agent` / `copilot-cli`） |
| --- | --- | --- |
| 入口 | 选择 `deliver`，运行 `/deliver <spec>` | `copilot-deliver run <spec-or-issue>` 或 `watch` |
| 工作区 | 当前 checkout 与分支 | `.copilot-deliver/worktrees/` 下的隔离 worktree |
| 模型配置 | 在 UI 选择不同的验证模型 | 配置不同的实现模型和验证模型 |
| 交接 | 人工启动 `/deliver` 并确认验证交接 | `code chat` 调度阶段；验证器使用全新会话 |

## 驱动一览

| 驱动 | 用途 | 依赖 |
| --- | --- | --- |
| `vscode-agent`（默认） | 通过 `code chat` 运行各阶段 | VS Code CLI 与 `.github/hooks/hooks.json` |
| `copilot-cli` | 可选的无头替代方案 | `copilot` CLI |
| `mock` | 离线测试模拟 | 无 |

## 信任边界

- **Fail-closed：** 对不确定或格式错误的操作拒绝执行，并提供可操作指引。
- **基于基线的治理：** 受保护路径、配置与豁免均依据可信交付基线判断。
- **跨模型验证：** 验证者只读、使用全新上下文，且与实现者模型不同。
- **不内置模型 ID：** 由用户从可用模型中选择；无头运行要求两个不同模型。
- **PreToolUse 执行策略：** 通过 quote-aware shell 解析器与审计白名单执行策略，不依赖 LLM 判断。
- **审计记录：** 提供脱敏本地日志；拒绝 webhook 可选且默认关闭。

详见[信任边界完整设计](./docs/trust-boundaries.md)。

## 逻辑验收标准

每条验收标准都在规格书中声明证据模式。`ui`（默认）要求 Playwright 测试通过、截图哈希及 axe 零违规；`logic` 要求单元/组件测试通过（完整测试标题包含 `AC-n`）并达到配置的覆盖率阈值。基线中的 `ui` 标准不能降级为 `logic`。

```markdown
- **AC-1**: The dashboard renders the summary table.
- **AC-2** [logic] [sources: src/money.ts]: Currency amounts are rounded half-up.
```

`evidence.unit` 支持 Jest/Vitest JSON、JUnit XML、TAP 等报告适配器。生成或校验证据：

```sh
copilot-deliver evidence --spec docs/specs/my-feature.md
copilot-deliver evidence --check --spec docs/specs/my-feature.md
```

`--check` 从规格书和配置重新推导证据契约，并校验产物哈希及交付提交。

## CLI 参考

| 命令 | 说明 | 常用选项 |
| --- | --- | --- |
| `doctor` | 按模式报告就绪情况 | `--cwd`、`--json` |
| `init` | 初始化仓库资产 | `--cwd`、`--yes`、`--dry-run` |
| `run <spec-or-issue>` | 运行四阶段流水线 | `--driver`、`--resume`、`--cwd` |
| `watch` | 轮询带标签 Issue 或本地规格 | `--once`、`--label`、`--cwd` |
| `evidence` | 生成或校验证据与追溯表 | `--spec`、`--check`、`--json` |
| `audit` | 对照交付基线审计变更 | `--base`、`--bootstrap`、`--json` |
| `verify` | 运行冻结检查与反跳过守卫 | `--canary`、`--json` |
| `logs` | 查看或导出脱敏诊断信息 | `--errors`、`--hooks`、`--export` |

<details>
<summary>进阶 / 内部命令</summary>

| 命令 | 用途 |
| --- | --- |
| `hook-stop` | 通知 Runner 停止 |
| `hook-pre-tool` | 执行 VS Code `PreToolUse` 策略 |
| `checkpoint` | 记录阶段状态并执行修复熔断 |

</details>

## 明确的非目标

- 自动合并或直接推送到 `main`。
- 真实 IdP/SSO/MFA 端到端测试或跨机器像素差异保证。
- 臆造未冻结的后端契约或打包第三方技能源码。
- 远程 GitHub Actions 执行或多 Agent 并行 worktree 编排。

## 与 Pocock Skills 零冲突

生成的 Agent、Prompt、Hook 与技能均为原创 MIT 资产，不包含第三方 Pocock 或 `pstack` 源码。个人技能可辅助规划与编码；copilot-deliver 负责交付契约、差异门禁和独立证据审查。

## 诊断日志

脱敏 JSONL 诊断信息写入 `.copilot-deliver/logs/` 和 `.copilot-deliver/hooks/`。存在 `.copilot-deliver.json` 或 `.copilot-deliver/` 时自动启用；`COPILOT_DELIVER_LOG=0` 可关闭，`=1` 可开启。运行 `copilot-deliver logs` 查看；`--export` 生成脱敏的 Issue 诊断报告。

## 初始化目录结构

`init` 会生成项目配置、`.github/` Agent/Skill/Prompt/Hook/Workflow 资产、推荐 VS Code 设置、`docs/specs/_template.md` 和 `scripts/verify.sh`。已有自定义 `.vscode/settings.json` 会保留。

## GUI 验证清单

- [ ] VS Code 打开隔离 worktree 时授予 Workspace Trust。
- [ ] 确认安全终端命令可执行，危险命令仍被拦截。
- [ ] 确认 `preToolUse` 拒绝受保护文件编辑，结束会话时 `hook-stop` 正常触发。
- [ ] 确认 `/deliver` 会等待使用不同模型的全新只读验证者。

## 许可证

MIT — 参见 [LICENSE](./LICENSE)。
