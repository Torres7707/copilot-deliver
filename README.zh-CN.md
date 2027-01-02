# copilot-deliver

[English](./README.md) | 简体中文

教程网站（中文 / English）: https://torres7707.github.io/copilot-deliver-guide/

**copilot-deliver 将 GitHub Copilot Agent 工作变成面向软件团队的有门禁交付流水线：规格 → 受控实现 → 要求以只读角色验证（宿主只读强制未验证）→ Pull Request。**

发布说明见 [CHANGELOG.md](./CHANGELOG.md)。

```text
spec / issue
  -> Stage 0：消除阻塞性歧义
  -> Stage 1：校验契约并添加带 AC 标记的失败测试
  -> Stage 2：受控实现（连续 3 次相同失败 -> BLOCKED.md）
  -> Stage 3：证据 + 全新上下文、跨模型验证者（按指令只读）
  -> PR 追溯：AC <-> Test <-> Evidence <-> Status
```

**差异**
- Fail-closed 门禁：遇到不确定或格式错误的操作就拒绝，并给出可执行指引。
- 安全不依赖 Agent 自觉遵守。
- 验证在全新聊天中由具体不同的模型按指令以只读方式执行；在 P1 为 `BLOCKED` 且 P2 记录 `readOnly: "unknown"` 期间，宿主级只读工具强制仍未验证；默认 UI 绝不宣称 `independent_pass`。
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

`--cwd` 默认是当前目录，从别处运行时才需要显式传入。`init` 会生成配置、治理钩子与 VS Code Agent 资产；不会安装项目依赖，也不会覆盖自定义 `.vscode/settings.json`。可先用 `--dry-run` 预览。运行 `copilot-deliver doctor` 查看各模式就绪情况；`vscode-ui` 就绪情况在 `modes` 中报告（没有单独的 doctor 模式开关），缺失可选 CLI 不会阻塞 UI 模式。

## v0.2.0 VS Code Agent UI 流程

```text
/grill-spec <need>   -> 可选的仅草稿访谈；ui draft 绝不写入 docs/specs
/deliver             -> State A 下无参数单候选自动解析
/deliver <spec-path> -> State C 下显式 docs/specs/<slug>.md 交付
ui next / ui step    -> Stage 0 -> Stage 1 红测 -> 实现 -> 门禁 -> 提交 -> finalize
ui report            -> 纯只读报告 + 封存轮次包路径与摘要
```

- 可选的 `/grill-spec` 仅草稿访谈：`copilot-deliver ui draft` 只校验并冻结被忽略的草稿，绝不写入 `docs/specs/**`，也不会创建批准。
- 无参数 `/deliver` 在 §5.2 State A 下自动解析单一候选（对受信基线登记规格做只读 adopt）；在 State C 下显式 `/deliver docs/specs/<slug>.md` 进入显式 `legacy_unverified`。恢复未完成运行时复用同一未完成动作，绝不重开已完成工作。
- 每轮 finalize 封存不可变的 `round-<n>/{packet.json,report.md,attachments/,evidence.json}` 目录。`packet.json` 的 SHA-256 按最终封存字节计算，并记录在 `packet.json` 之外（`ui report` facts 与运行元数据/`report.md`）；交接参数在封存后由本地仅模型偏好临时生成。
- 持久化复核状态保持 `pending_verifier`；下方支持矩阵列出所有关闭的闸门。

## v0.2.0 支持矩阵与保守降级路径

没有任何可行性闸门为 `PASS`，因此适用保守降级：

| 闸门 | 结论 | 实验记录 |
| --- | --- | --- |
| P0 批准来源 | `FAIL` | [p0-approval.md](./docs/v0.2.0/experiments/p0-approval.md) |
| P1 原生卡片 + 只读 | `BLOCKED` | [p1-handoff.md](./docs/v0.2.0/experiments/p1-handoff.md) |
| P2 身份 + 回执 | `BLOCKED` | [p2-identity.md](./docs/v0.2.0/experiments/p2-identity.md) |
| P3 证据绑定 | `FAIL` | [p3-evidence.md](./docs/v0.2.0/experiments/p3-evidence.md) |

- P0（`FAIL`）：仅草稿（`ui draft`），没有公开的 approve/自动写入路径；§5.2 State A 只允许只读 adopt 在 `B` 与工作树两端都与登记 SHA-256 匹配的规格，State B 直接拒绝（exit `2`），只有在确认 `/etc/copilot-deliver/trust.json` 不存在时 State C 才允许显式 `legacy_unverified`（`approvalSource: "none"`）。
- P1（`BLOCKED`）：原生交接卡片关闭（`cardShown: false`）；默认使用具体单一本地模型的 `deliver-verifier` 手动新开聊天（禁止省略模型、同模型或歧义模型）。
- P2（`BLOCKED`）：只有 `finalize` 或持锁 `next`/`step` 写入的持久化状态保持 `pending_verifier`，且 `modelIdentity/context/readOnly: "unknown"`、`reviewOpinion/receipt: "missing"`；`independent_pass` 与 `reviewed_unverified` 仍不可达；聊天意见只用于触发 `request_repair`；`ui report` 是纯只读（不写任何内容，也不能记住已恢复的漂移）。
- P3（`FAIL`）：UI 发布仍阻断在旧证据链上；必须使用严格 v2 绑定（精确 `specPath` + `specSha256`、文件/用例/testId/视口/状态来源、变更前归档/隔离、`ui` AC 双视口 + axe、`logic` AC 新鲜单元/覆盖率报告）；缺少摘要或绑定的旧 manifest 降级为未验证。

## T17 验收诚实性（A PASS vs V BLOCKED/NOT_RUN）

- 全部 13 行 `A` 自动化行均在隔离夹具上 PASS（`27` 个默认 Vitest 测试，跨 `6` 个文件 + 场景 3 的 `1` 个受门控本地 Chromium/Playwright/`axe-core` E2E；离线 Node 夹具使用带尺寸的契约 PNG 产物，与 Chromium `page.screenshot()` 截图不同）。见 [T17 机器记录](./docs/v0.2.0/experiments/t17-machine-record/README.md)。
- 全部 13 行 `V` 真实 VS Code 1.151.x 目标机手动 UI 行保持诚实的 `BLOCKED` / `NOT_RUN`。自动化夹具绝不能证明真实 VS Code 1.151.x 宿主能力，发布门禁保持关闭。

## 与理想三步 UX 的差距（Gap to Ideal 3-Step UX）

v0.2.0 协议尚未达到理想的一步创建加独立复核流程：

- P0 `FAIL`：仅草稿（`ui draft`），而非一步创建。
- P1 `BLOCKED`：手动新开聊天，而非原生交接卡片。
- P2 `BLOCKED`：持久化 `pending_verifier`，而非 `independent_pass`。
- 真实 VS Code 1.151.x 的 `V` 验收测试为 `NOT_RUN`，宿主能力仍未证明。

## 模式 1：VS Code Agent UI

用 VS Code 打开初始化后的项目，在普通交互模式（非 Autopilot）中选择 `deliver` 自定义 Agent，然后运行：

```text
/grill-spec order export needs CSV   # 可选仅草稿访谈；绝不写入 docs/specs
/deliver                             # State A 无参数单候选自动解析
/deliver docs/specs/my-feature.md    # State C 显式 legacy_unverified 路径
```

实现会停在 `pending_verifier`。交接使用具体不同本地模型的 `deliver-verifier` 手动新开聊天；原生卡片已关闭（`cardShown: false`），禁止省略模型、同模型或歧义模型。请用 `ui report` 与封存轮次包，而不是聊天记忆。

## 模式 2：本地自动 Runner（Legacy，保持不变）

```sh
copilot-deliver run docs/specs/my-feature.md
copilot-deliver run '#42' --driver copilot-cli
copilot-deliver run docs/specs/my-feature.md --resume <runId> --answer "answer"
copilot-deliver watch --once --label ready-for-ai
```

旧 CLI 与本地自动 Runner 除一处有意例外外保持不变：当 worktree 持有活动 UI 锁时，`watch` 跳过一次轮询周期。`run`、`watch`、`mock` 驱动、`--resume`、`--answer`、`evidence`、`audit`、`verify`、`logs`、`checkpoint`、`hook-pre-tool`、`hook-stop` 保留既有行为与退出语义。无头运行要求在 `.copilot-deliver.json` 配置互不相同的 `runner.implementerModel` 和 `runner.verifierModel`。默认 `vscode-agent` 驱动使用 `code chat`；`copilot-cli` 为可选。UI 运行绝不与 `run --resume` 跨命名空间。

## 两种一等执行模式

| | VS Code Agent UI（`vscode-ui`） | 本地自动 Runner（`vscode-agent` / `copilot-cli`） |
| --- | --- | --- |
| 入口 | 选择 `deliver`，运行 `/grill-spec`（可选）或 `/deliver` | `copilot-deliver run <spec-or-issue>` 或 `watch` |
| 工作区 | 当前 checkout 与分支 | `.copilot-deliver/worktrees/` 下的隔离 worktree |
| 模型配置 | 本地仅模型偏好（`deliver-verifier` + 精确具体模型） | 配置不同的实现模型和验证模型 |
| 交接 | 具体不同模型的手动新开聊天（`cardShown: false`） | `code chat` 调度阶段；验证器使用全新会话 |

## 驱动一览

| 驱动 | 用途 | 依赖 |
| --- | --- | --- |
| `vscode-agent`（默认） | 通过 `code chat` 运行各阶段 | VS Code CLI 与 `.github/hooks/hooks.json` |
| `copilot-cli` | 可选的无头替代方案 | `copilot` CLI |
| `mock` | 离线测试模拟 | 无 |

## 信任边界

- **Fail-closed：** 对不确定或格式错误的操作拒绝执行并给出可操作指引；P0–P3 闸门 fail-closed。
- **基于基线的治理：** 受保护路径、配置与豁免均依据可信交付基线判断。
- **§5.2 外部策略：** `verified_registry` 需要 root 所有的 `/etc/copilot-deliver/trust.json`（macOS 规范路径 `/private/etc/copilot-deliver/trust.json`）；State A 只允许只读 adopt，State B 拒绝一切降级（exit `2`），只有 State C 允许显式 `legacy_unverified`。
- **不同模型验证：** 具体不同模型的手动新开聊天；无头运行要求配置两个不同模型。
- **不内置模型 ID：** 由用户从可用模型中选择；文档、示例与模板中不出现个人或厂商模型 ID。
- **PreToolUse 执行策略：** 通过 quote-aware shell 解析器、审计白名单，以及拒绝复合/前缀 shell 包装的窄 `ui-policy` 路由执行策略，不依赖 LLM 判断。
- **审计记录：** 提供脱敏本地日志；拒绝 webhook 可选且默认关闭。

详见[信任边界完整设计](./docs/trust-boundaries.md)。

## 逻辑验收标准

每条验收标准都在规格书中声明证据模式。`ui`（默认）要求 Playwright 测试通过、截图哈希及 axe 零违规；`logic` 要求单元/组件测试通过（完整测试标题包含 `AC-n`）并达到配置的覆盖率阈值。基线中的 `ui` 标准不能降级为 `logic`。v0.2.0 UI 运行的严格 v2 证据绑定要求精确 `specPath`/`specSha256` 来源与每轮新鲜报告；缺少摘要或绑定的旧 manifest 降级为未验证。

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
| `doctor` | 按模式报告就绪情况；在 `modes` 中报告 `vscode-ui` 就绪情况 | `--cwd`, `--json` |
| `init` | 初始化或升级仓库资产 | `--cwd`, `--yes`, `--dry-run`, `--force`, `--upgrade`, `--rollback`, `--contract`, `--json` |
| `ui {draft,next,step,report}` | 聊天驱动的本地交付协议（`ui-v1`） | `--cwd`, `--json`；见下文 |
| `run <spec-or-issue>` | 运行四阶段旧流水线 | `--driver`, `--resume`, `--answer`, `--dry-run`, `--cwd` |
| `watch` | 轮询带标签 Issue 或本地规格 | `--once`, `--label`, `--driver`, `--cwd` |
| `evidence` | 生成或校验证据与追溯表 | `--spec`, `--check`, `--json` |
| `audit` | 对照交付基线审计变更 | `--base`, `--bootstrap`, `--json` |
| `verify` | 运行冻结检查与反跳过守卫 | `--canary`, `--json` |
| `logs` | 查看或导出脱敏诊断信息 | `--errors`, `--hooks`, `--export`, `-o, --output` |

<details>
<summary>进阶 / 内部命令</summary>

| 命令 | 用途 |
| --- | --- |
| `hook-stop` | 通知 Runner 停止（`--cwd`, `--run`, `--json`） |
| `hook-pre-tool` | 执行 VS Code `PreToolUse` 策略（`--cwd`, `--tool`, `--path`, `--command`, `--json`） |
| `checkpoint` | 记录阶段状态并执行修复熔断（`--run`, `--stage`, `--cwd`, `--json`） |

</details>

### `init --upgrade` 与 `--rollback`

- 非破坏性 v0.1.2 → v0.2.0 升级：用 `copilot-deliver init --upgrade --dry-run` 预览，用 `copilot-deliver init --upgrade --yes` 应用。第二次运行幂等且不写文件。
- 保留自定义配置、自定义技能（同名团队技能跳过、绝不覆盖）、`.vscode/settings.json`、Hook 顺序、用户 CODEOWNERS 行、feature-map 条目以及既有运行/测试。
- 阻断性风险拒绝：存在阻断性风险时即使带 `--yes` 也停止且零写入 —— 过宽的终端 auto-approve、旧 `deliver` Agent 含有任何 `handoffs:` 列表项或任何 `send: false` / `send: true` 行（即使该交接已经写明 `model:`）、Agent 模板（包括 `deliver-verifier`）中固定的 `model:`、不支持的 `hooks.json` 版本，或只迁移了一半的 v0.1.2/v0.2.0 混合资产。纯旧 `stop`-only Hook 会按原顺序保留并作为非阻断风险报告。
- 回滚：用 `copilot-deliver init --rollback --dry-run` 预览，用 `copilot-deliver init --rollback --yes` 恢复。回滚读取 `.copilot-deliver/upgrade-rollback.json`，校验 manifest schema 与受管路径范围，并区分条目动作：`create` 条目在移除前要求与记录的 `afterContent` 做精确 `Buffer` 字节比较并校验匹配的 `afterSha256` 摘要，`update` 条目则用按 UTF-8 解码后的当前文本（`toString('utf8')`）与记录的 `afterContent` 比较（`update` 的 `afterSha256` 为可选）后再恢复 `beforeContent`；升级后被修改过的文件会跳过并保留。它不会对 manifest 或 `beforeContent` 做密码学认证，因此无法防止篡改。

### `ui` 子命令

- `ui draft --prepare-input` 创建被忽略的一次性 stdin 输入文件。`ui draft --target <path> --action <create|adopt> [--input -]` 校验模板、冻结字节并只保存被忽略的草稿；`create` 只从 stdin 读取正文（`--input -`），禁止 argv 正文。草稿绝不会成为批准。
- `ui next [--spec <path>] [--run <id>] [--redeliver]` 解析或恢复唯一运行（顺序：显式目标、活动运行、未消费的有效批准；不做文件名/mtime 猜测）；`--redeliver` 在 stale 运行后开启新一代，仅在直接调用 CLI 时接受。
- `ui step --run <id> --rev <n> --action <action> --op <opId> [--input -]` 在 per-worktree 锁下应用一个固定、带日志的转换；`--rev` 为 compare-and-swap，`--op` 为幂等 op id。
- `ui report [--run <id>]` 纯只读：返回持久化 facts 以及封存轮次包路径与外部最终字节 SHA-256，不写任何内容，也不能记住已恢复的漂移。
- 直接调用 CLI 时，四个子命令都接受 `--cwd` 与 `--json`，且 `ui next` 接受 `--redeliver`；窄 IDE `preToolUse` `ui-policy` 路由（`UI_ALLOWED_FLAGS`）省略了 `--cwd` 与 `--redeliver`，并在 IDE Agent 工具调用中按 fail-closed 拒绝这两个参数。不存在公开的 `ui approve` 命令；自批准或覆盖类参数（例如 `--approved`、`--verdict`、`--model`、`--waive`、`--config`、`--shell`、`--force`）以 `2` 退出。退出码：`0` 已处理（不是成功）、`1` 执行/数据错误、`2` 策略拒绝、`3` 熔断触发或契约冲突（`BLOCKED.md`）。

## 明确的非目标

- 自动合并或直接推送到 `main`。
- 真实 IdP/SSO/MFA 端到端测试或跨机器像素差异保证。
- 臆造未冻结的后端契约或打包第三方技能源码。
- 远程 GitHub Actions 执行或多 Agent 并行 worktree 编排。
- 宣称缺少实验记录或目标机 `V` 行为 `NOT_RUN` 的能力。

## 与 Pocock Skills 零冲突

生成的 Agent、Prompt、Hook 与技能均为原创 MIT 资产，不包含第三方 Pocock 或 `pstack` 源码。个人技能可辅助规划与编码；copilot-deliver 负责交付契约、差异门禁和独立证据审查。

## 诊断日志

脱敏 JSONL 诊断信息写入 `.copilot-deliver/logs/` 和 `.copilot-deliver/hooks/`。存在 `.copilot-deliver.json` 或 `.copilot-deliver/` 时自动启用；`COPILOT_DELIVER_LOG=0` 可关闭，`=1` 可开启。运行 `copilot-deliver logs` 查看；`--export` 生成脱敏的 Issue 诊断报告。

## 初始化目录结构

`init` 会生成项目配置、`.github/` Agent/Skill/Prompt/Hook/Workflow 资产（含可选的 `grill-spec` 技能）、推荐 VS Code 设置、`docs/specs/_template.md` 和 `scripts/verify.sh`。已有自定义 `.vscode/settings.json` 会保留。`init --upgrade` 将回滚状态记录在 `.copilot-deliver/upgrade-rollback.json`。

## GUI 验证清单

- [ ] VS Code 打开隔离 worktree 时授予 Workspace Trust。
- [ ] 确认安全终端命令可执行，危险命令仍被拦截。
- [ ] 确认 `preToolUse` 拒绝受保护文件编辑，结束会话时 `hook-stop` 正常触发。
- [ ] 确认 `/grill-spec` 输出保持为被忽略的草稿，`/deliver` 停在 `pending_verifier` 并提示手动新开聊天。
- [ ] 确认原生交接卡片保持关闭（`cardShown: false`），手动新开聊天使用具体不同模型。

## 许可证

MIT — 参见 [LICENSE](./LICENSE)。
