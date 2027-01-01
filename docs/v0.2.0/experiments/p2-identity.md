# P2 身份与回执实验记录（v0.2.0）

- 决策：**BLOCKED**（真机运行验证受阻；不得据此宣称 P2 通过）
- 结论：隔离实例可启动，Copilot Chat 已激活，但未登录、无可用模型，无法产生真实审查会话。实际模型身份、轮次/请求绑定、只读后检、回执与 ignored 交接包读取均无法在目标机验证；按规范 `modelIdentity: "unknown"`、`receipt: "missing"`、`readOnly: "unknown"`，禁止 `independent_pass`。
- 边界：只使用本工作区私有忽略临时区 `.copilot-deliver/p2-lab/` 下的全新隔离 `HOME`、user-data-dir、extensions-dir、专用 `COPILOT_HOME` 与样本。未使用日用配置、私人窗口、账户凭据、登录、个人会话或修改全局设置；未调用 `code chat` 或 CLI 驱动；未等待登录；只关闭了自己启动的隔离实例。未默认采集聊天内容或账号（只查看 schema、计数与过滤后的状态日志）。

## 环境

- 主机与日期：macOS Darwin 27.0.0 arm64，Asia/Shanghai，2027-01-01
- 仓库基线：`f763cdbc0454efe584cb89df498ee80d26a34e96`（`origin/main`，工作分支 `v02-a-p2`）
- VS Code：1.151.1 stable，commit `5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`（2026-12-19T00:41:15Z）
- 内置扩展：`copilot-chat` 0.79.0（`engines.vscode: ^1.151.1`）
- 隔离布局：`.copilot-deliver/p2-lab/{h,u,e,c,sample}`，对应 `HOME=h`、`--user-data-dir=u`、`--extensions-dir=e`、`COPILOT_HOME=c`、合成样本 `sample/{README.md,packet.json,report.md}`；`u/User/settings.json` 关闭遥测、自动更新与实验
- 启动参数：`--disable-telemetry --disable-updates --skip-welcome --skip-release-notes --disable-workspace-trust --use-inmemory-secretstorage --new-window`

## 操作

1. 读取 `git show 66e28f1:docs/v0.2.0/spec.md`，确认 P2 合同、证据维度与降级要求。
2. 启动隔离实例：长路径首次因 Unix IPC socket 路径超过 103 字符报 `EINVAL`；改用短目录 `u` 后启动成功，进程标识记录在忽略区 `p2-lab/pid.txt`。
3. 检查隔离实例生成的日志与状态文件（`u/User/chatLanguageModels.json`、`u/logs/*`、`c/logs/*`、`c/session-state/*`），只提取模型/登录状态，不读取聊天内容或凭据。
4. 静态核对本机安装包：`/Applications/Visual Studio Code.app/Contents/Resources/app/out/vscode-dts/vscode.d.ts`（`ChatRequest`、`LanguageModelChat`、`LanguageModelChatInformation`）、`extensions/copilot/dist/extension.js`（`ChatHookService.executeHook`、Stop/SubagentStop 调用）、`out/vs/workbench/workbench.desktop.main.js` 与 `out/vs/platform/agentHost/node/agentHostMain.js`（hook 事件与别名）。
5. 补核官方文档的 hooks、自定义 agent 与 GitHub Copilot hooks 参考，仅作为静态边界佐证。
6. 关闭自己启动的隔离实例并确认无残留进程；未 push、未建 PR、未派人。

## 结果（可证明边界）

- **隔离启动与账号状态**：实例启动成功，`c/logs`、`c/session-state`、`u/logs` 等均在专用 `COPILOT_HOME`/user-data 下生成。但 `u/User/chatLanguageModels.json` 为 `[]`；renderer 日志出现 `ChatModelSelection event=no-model-at-toolbar-build`、`CloudSandboxApi No 'github' session`；Copilot 运行时日志出现 `server policy fetch skipped: no authenticated GitHub host available`，模型计数为 0。无法发起真实 Copilot 对话。
- **顶层事件**：安装包静态可见事件及别名包括 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PreCompact`、`SubagentStart`、`SubagentStop`、`Stop`、`SessionEnd`、`ErrorOccurred`，以及 `agentStop→Stop`、`subagentStop→SubagentStop` 映射。官方文档确认 Copilot harness 顶层 `agentStop` 对应 `Stop`；但事件存在不等于已在真机会话触发。
- **实际模型**：隔离实例无模型，无法对照本地偏好与后端实际模型。官方 hooks 输入 schema 的 payload 段无模型身份字段；安装包 `ChatHookService` 构造的输入为 `{timestamp, hook_event_name, session_id, transcript_path}` 加事件参数。VS Code API 的 `ChatRequest.model` 只是 UI 选中模型对象，`LanguageModelChat` 的 `id/name/vendor/family/version` 是提供方声明，均不足以证明实际服务模型/版本。故 `modelIdentity: "unknown"`，偏好、自述或本地选择不能作为独立验收证据。
- **轮次/请求/输出**：官方 `Stop`/`agentStop` 输入只有 `session_id`、`timestamp`、`cwd`、`transcript_path`、`stop_reason`、`stop_hook_active`；无 `turn_id`/`request_id`、无模型字段，主代理 Stop 也不含最终回答正文（`last_assistant_message` 仅见于 `SubagentStop`）。`transcript_path` 指向聊天记录内容，官方声明该文件格式不稳定，且本任务默认禁采集内容。安装包中 Stop 调用仅附加 `stop_hook_active`。故顶层事件无法绑定轮次、请求、实际模型与完整输出。
- **回执**：无真实审查回合，无法产生或验证绑定 `run/round/H/packet/session/turn/model/verdict` 的回执；主 Stop 输入不含可靠最终正文，聊天输出只是意见载体，不能自签 pass。按规范缺可靠 Stop 正文只能持久化“无可验证回执”。故 `receipt: "missing"`/不可验证。
- **只读后检**：官方自定义 agent 文档支持 `tools: ['read','search']` 等内建别名与 `model-policy: required`，但同时明确编辑期 schema 支持不保证运行时支持、部分字段在转换时不转发，需在目标会话验证实际工具与 hook 行为。隔离实例无模型/无会话，未观察到工具收窄或真实只读权限，也未产生 `HEAD/index/worktree/ignored/protected` 前后快照。故 `readOnly: "unknown"`。
- **ignored 交接包读取**：`.gitignore` 已忽略 `.copilot-deliver/`，已在忽略区放置合成 `packet.json`/`report.md` 作为静态样本；但这只证明文件放置与忽略规则，未证明验证者在真实新会话中能读取 ignored 交接包或形成绑定。故该读取边界未验证（unknown），不把合成样本当验收。

## 缺口与保守降级

- 缺口：隔离实例未登录且无可用模型（按约束不登录、不等待、不用日用凭据），无法在目标机 1.151.1 产生真实审查会话；实际模型身份、轮次/请求/输出绑定、只读前后快照、独立回执及 ignored 交接包读取均无运行证据。
- 降级：P2 记为 `BLOCKED`。持久化状态仅由 `finalize` 或持锁 `next`/`step` 写入并保持在 `pending_verifier` 与 `modelIdentity: "unknown"`、`context: "unknown"`、`readOnly: "unknown"`、`reviewOpinion: "missing"`、`receipt: "missing"`、`overall: "pending"`；`ui report` 纯只读、不写文件或状态；聊天意见仅供参考与发起修复，不得伪造已审，`reviewed_unverified` 仅预留将来确收有限回执，`overall` 绝不为 `independent_pass`；默认 `independentPassEnabled: false`。静态检查、合成样本或模拟不得冒充真机 P2 通过。
- 复测前提（本次未执行）：在允许登录且具 Copilot 授权的隔离配置中，以指定非同一真实模型运行顶层审查会话，采集不含聊天内容的 host 事件/回执、只读前后快照及 ignored 交接包读取证据；在此之前维持上述降级。

## 参考

- [VS Code Agent Hooks](https://code.visualstudio.com/docs/agent-customization/hooks)
- [VS Code Legacy Local hooks reference](https://code.visualstudio.com/docs/agents/reference/hooks-reference)
- [Custom agent file reference](https://code.visualstudio.com/docs/agents/reference/custom-agent-file-reference)
- [GitHub Copilot hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference)
- 本机安装包静态检查：`/Applications/Visual Studio Code.app/Contents/Resources/app/` 下 `out/vscode-dts/vscode.d.ts`、`extensions/copilot/dist/extension.js`、`out/vs/workbench/workbench.desktop.main.js`、`out/vs/platform/agentHost/node/agentHostMain.js`
