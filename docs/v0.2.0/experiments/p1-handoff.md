# P1 交接实验记录（原生卡片、只读工具、Autopilot、模型继承/显式、旧 handoffs、required 无 model）

> 结论状态：**未在目标机通过**。隔离实例无法登录 Copilot 或无可用模型，未进入真实对话；下文区分“本机实机观测”“本机打包源码静态阅读”“官方文档”与“未证明”，静态结论不计作真机能力证明。对应契约：`git show 66e28f1:docs/v0.2.0/spec.md` §7–§9 及场景 9/10/11/13。

## 1. 环境

| 项 | 值 |
| --- | --- |
| 日期/时区 | 2027-01-01，Asia/Shanghai（CST） |
| 主机 | macOS 27.0.1 (26A434)，arm64 |
| VS Code | 桌面稳定版 **1.151.1**，commit `5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`；内置 `copilot-chat` 0.79.0 |
| 仓库 | 本任务独立 `origin/main` 子工作区，HEAD `f763cdbc0454efe584cb89df498ee80d26a34e96`（与 `origin/main` 相同） |
| 隔离目录 | 全部位于被 `.gitignore` 忽略的 `.copilot-deliver/p1/`：`h/`（全新 HOME）、`u/`（user-data-dir）、`e/`（空 extensions-dir）、`t/`（TMPDIR）、`s/`（样本工作区）、`screens/`（2 张窗口截图） |
| 启动方式 | `env -i HOME=h TMPDIR=t PATH=... Code --user-data-dir=u --extensions-dir=e --new-window --disable-telemetry --disable-updates --disable-workspace-trust --password-store=basic s`；隔离 settings：telemetry off、update none、workspace trust off、git off |
| 合规 | 未使用日用配置/私人窗口/账户凭据/登录/个人会话；未改全局设置；未调用 `code chat` 或 CLI 驱动；仅关闭 `user-data-dir` 指向 `p1/u` 的自建实例（pid 65607） |

**隔离补正（P0 发现后）**：本轮已设新 HOME、TMPDIR、user-data-dir、extensions-dir，共享存储与 `~/.copilot` 日志落在隔离 `p1/h` 下，且隔离日志/配置中未出现默认 `~/.copilot`、`~/.claude` 或默认 Code 目录引用；但未设 `COPILOT_HOME`，无法证明 Copilot 运行时不读取默认 Copilot home 元数据。未查看任何默认账户元数据；本文件所有结果仍按未在真机证明处理。

**样本**（`s/.github/agents/`）：
- `deliver-implementer.agent.md`：两条 `handoffs`——① `label: 只读复核-显式模型`，`agent: deliver-verifier`，`model: some-explicit-model`，`send: false`；② `label: 只读复核-继承模型`，仅有 `agent`/`prompt`，无 `model`，`send: false`。
- `deliver-verifier.agent.md`：`tools: ['read', 'search']`，正文要求只读。
- `required-no-model.agent.md`：仅 `model-policy: required`，不写 `model`。

## 2. 操作

1. 建立全新隔离目录与样本，启动隔离实例打开样本工作区（无登录、无个人数据）。
2. 观察窗口截图与隔离日志；尝试通过 Orca computer-use 读取该 Electron 窗口辅助功能树（3 次均 `action_timeout`：Code 3 秒内不应答）；又用本实例 `--remote-debugging-port=9333` 打开本地 CDP（TCP 可连，但 `/json/version` 4–5 秒无响应、WebSocket 握手 3 秒超时），均无法完成点击/输入。遂停止实机交互路径，不等待登录。
3. 静态核对：检索本机 `out/vs/workbench/workbench.desktop.main.js`（27 MB）、内置 `extensions/copilot/package.json` 与 `dist/extension.js`；拉取官方文档 `microsoft/vscode-docs` 的 `docs/agent-customization/custom-agents.md` 和 `docs/agents/reference/custom-agent-file-reference.md`（DateApproved 2026-12-15，与 1.151.x 同期）。
4. 结束前仅 `kill` 自建隔离实例并确认无残留；未推送、未开 PR、未派生子代理。

## 3. 结果

### 3.1 实机观测（隔离实例）

- 实例成功启动并渲染工作区与 **Chat 视图**：可见输入框、`Agent`、`Models` 按钮，底部为 `Copilot` 与 `Default permissions`；窗口右上角为 **Sign In**，模型位置无已选模型。
- 隔离日志：`renderer.log` 多次 `[ChatModelSelection] event=no-model-at-toolbar-build`；`agenthost.log` 有 `Registering agent provider: copilotcli/claude/codex`、`CopilotClient started successfully`，但无已认证账号模型（`[Claude] Models refreshed (merged). Count: 0`）；未见自定义 agent 解析报错。隔离 HOME 下 `~/.copilot` 仅生成日志，无登录态。
- 到达阶段：**实例启动 → Chat 视图显示 → 无登录/无模型 → 无法发送消息**。卡片渲染、点击确认/拒绝、Autopilot、工具调用、`required` 发送阻断均**未实机触发**。

### 3.2 原生卡片（静态 + 文档，未实机证明）

- 文档：**Local** 由 frontmatter `handoffs` 在回复末尾生成按钮（`label`/`agent`/`prompt` 必填，`send` 默认 `false`，`model` 用 `<模型名> (<vendor>)` 限定名，`showContinueOn` 控制“Continue in”下拉）；**Copilot/Agent Host** 需 `chat.agentHost.handoffs.enabled`（默认关），由 `request_agent_handoff` 工具出 Hand Off 卡片：`message` + 1–5 个选项，每项 `label`/`agent`/`prompt` 必填、`model` 可选；卡片展示目标 agent、可选模型与完整 prompt，确认后切 agent/模型并在当前轮结束时发送，拒绝则保持原状；仅交互式顶层聊天可用（子代理、Autopilot、自动回复不提供）；始终“确认后发送”，无草稿模式。
- 静态（workbench）：Local 卡片 `render()` 只读 `label`/`agent`/`prompt`/`send`/`showContinueOn`/`model`；`executeHandoff()` 切换 agent 失败仅 warn 并中止；指定 `model` 时调用 `requestModelByQualifiedName([model])`，未匹配时 `send:true` 直接放弃发送。frontmatter 解析要求 `agent`、`label`（去空白非空）、`prompt` 存在，`model` 必须为标量，未知键由 schema 报错。
- 结论：原生卡片 schema 无 `H`/round/packet 摘要字段，也不校验“模型互异/具体单一”；**卡片参数正确性必须由我方生成端保证**。

### 3.3 工具实际只读性（未证明）

- 实机未运行任何工具调用，无法观察实际工具列表或写工具被拒。
- 静态：Local 读取 `tools`（标量或序列）写入模式定义，应用模式时转成输入工具启用映射。
- 文档明确：指令“不要编辑”不是权限边界，需配置工具并核对实际活动；Local 中 prompt 文件的 `tools` 优先级高于自定义 agent；Copilot harness 的 `tools` 别名为 `execute/read/edit/search/agent/web/todo`，`strict-tools-list` 等字段编辑器识别但转换时不转发；启用 `chat.agentHost.handoffs.enabled` 后，受限 `tools` 会被**自动追加 `request_agent_handoff`**。
- 结论：`tools: ['read','search']` 声明不足以证明只读；Copilot 旧 handoffs 翻译会扩展受限工具集。

### 3.4 交互与 Autopilot（静态 + 文档，未实机证明）

- 静态（Local）：仅对**第一条 `send: true`** 的 handoff 额外生成 Autopilot 按钮；若托管策略把 `chat.tools.global.autoApprove` 设为 `false` 则不生成；点击带 `withAutopilot:true` 会把权限级别设为 `autopilot`。轮次结束且当前级别为 `autopilot` 时，自动取第一条 `send:true` 的 handoff 直接执行，**不展示等待确认**。
- 文档（Agent Host）：Autopilot 或自动回复下不提供 handoff（无法弹确认）。
- 结论：Local 的 `send:true` + Autopilot 会绕过“用户确认转交”；P1 复核卡片不应使用 `send:true`/Autopilot 路径。

### 3.5 继承/显式模型（静态 + 文档，未实机证明）

- 静态（Local）：省略 `model` 时不调用模型切换，沿用 implementer 当前模型（继承→同模型风险）；显式 `model` 走 `requestModelByQualifiedName([model])`，需匹配 `<模型名> (<vendor>)` 限定格式；不匹配时 `send:true` 中止发送，`send:false` 仅静默不切换且仍预填 prompt（无用户可见报错）。
- 文档：Copilot harness 中省略 `model` 保持当前模型；显式 `model` 须为当前聊天模型目录中的 ID 或精确显示名，不可用/歧义/策略禁用时不提供该选项；Local 与 Copilot 的模型标识格式不同。
- 未证明：真机模型目录、限定名解析、显式切换到不同模型的实际结果（无登录模型可测）。

### 3.6 旧 handoffs（文档 + 静态，未实机证明）

- 文档：Copilot harness 在会话启动/恢复时，若 `chat.agentHost.handoffs.enabled` 开启，会把合法 frontmatter `handoffs`（`label`/`agent`/`prompt`/可选 `model`）翻译为 `request_agent_handoff` 指令，不改源文件；仅 Copilot harness 生效。`send:false` 与 `showContinueOn` 在 Copilot 会话中**失效**，每个选项都需确认并发送；`model` 须匹配 Copilot 当前模型 ID 或精确显示名；更改开关后需新开或恢复会话才重新翻译；编辑器 Copilot schema 仍将 `handoffs` 标为不支持。旧 `.chatmode.md` 需改名 `.agent.md`。
- 静态：内置 `extension.js` 有 handoffs 序列化/解析与配置键；workbench 主包未检索到 `request_agent_handoff` 实现（属运行时/CLI 侧），无法仅靠本机只读验证其工具注册与卡片渲染。

### 3.7 `required` 无 `model`（静态确证实现缺口，未实机证明）

- 文档：`model-policy: required` 时只能选 `model` 列表内可用模型；若都不可用，发送被阻断，不回退其他模型或 Auto。
- 静态代码（workbench）显示约束**仅在 `model` 列表非空时生效**：
  - `getAgentModelPreferences()`：`return i?.length ? {models:i, required:n==="required", ...} : void 0`——无 `model` 时偏好整体为 `undefined`，`required` 被丢弃；
  - `dee(...)`：`if(!s?.required || s.models.length===0) return;`——空列表直接放行；
  - `getModelsForSessionType()` 仅当 `a?.required` 才按列表过滤；`_showAutoModel()` 仅在偏好 `required` 时隐藏 Auto；发送可用性与 ChatService 校验也依赖该偏好与 `J.model?.length`。
- 结论：`model-policy: required` 且不写 `model` 时**等同无限制**：不阻断发送，也不禁止 Auto/其他模型；写了 `model` 但都不可用时，选择器过滤为空、输入不可发送、ChatService 抛错拒绝（静态推断，未实机）。
- 因此不能以 `required`（尤其缺少具体 `model`）作为模型约束保障。

## 4. 缺口与保守降级

**未证明/缺口**
1. 1.151.1 真机登录后：原生卡片实际渲染/确认/拒绝/同聊天历史/立即发送记录；本机自动化（AX 与 CDP）均未打通，且按任务要求不登录、不等待。
2. 工具只读性未通过运行时可观察工具活动证明；Copilot 翻译会追加 `request_agent_handoff`，Local prompt 文件可覆盖 tools。
3. Autopilot 自动发送、旧 handoffs 翻译后的卡片、模型限定名与实际切换均未实机验证。
4. `required` 无 `model` 的放行结论来自本机打包源码静态阅读，未在真机发送路径复现。
5. Copilot harness 与 Local 的 `model` 格式、`send` 语义、`showContinueOn` 能力不一致，跨 harness 行为不能相互替代。

**保守降级（真机记录补全前）**
- P1 原生卡片按契约保持**关闭/不可用**，默认走“手动新开 chat 复核 + 确定性报告”降级路径；本文件记录真机通过前不得宣称支持原生卡片。
- 实现侧硬约束（由我方代码强制，不依赖 VS Code 卡片或 `required`）：生成交接参数前必须解析出具体单一目标模型（拒绝 Auto/Fusion/别名/省略模型导致继承同模型）并拒绝实现/修复侧同模型；卡片参数显式绑定 `H`、round、packet 路径与摘要并校验一致，缺失/歧义/漂移一律不出卡片。
- 禁止对复核交接使用 `send:true`/Autopilot 自动触发；Copilot harness 走确认后发送，Local 若使用须固定 `send:false` 并由用户手动确认，不把草稿预填或自动发送当成交接成功回执。
- 复核角色只读性以**运行时可观察工具活动 + Host 权限/只读隔离/前后快照**为准；`tools` 声明与提示词仅作配置，不作为独立通过依据；Legacy handoffs 兼容需明示差异（`send:false`/`showContinueOn` 失效、需新开会话、模型格式不同）并记录为降级。
- 样本、截图与日志仅存于被忽略的 `.copilot-deliver/p1/`，不进入提交；本文件只记录实验，不声称任何场景通过。
