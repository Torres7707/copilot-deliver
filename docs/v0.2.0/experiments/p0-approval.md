# v0.2.0 A 批 P0 实验记录：真人批准与安全写入

日期：2027-01-01（Asia/Shanghai）。范围：只验证“能否可靠区分真人批准”和“能否安全写入 `docs/specs/`”，不实现 v0.2.0 代码。决策：**FAIL**（P0 闸门未通过）；关闭自动写入 `docs/specs/`，保留草稿与受信登记路径（自动消费须另经管理员保护策略核验，详见 `docs/v0.2.0/spec.md` §5.2）。

## 1. 基线与环境

- 独立工作树：`v02-a-p0`；`git rev-parse HEAD` 与 `origin/main` 均为 `f763cdbc0454efe584cb89df498ee80d26a34e96`，工作区干净。
- 系统：macOS Darwin 27.0.0 arm64；Git 2.35.3；Node v26.15.0；pnpm 12.29.0；仓库版本 0.1.2。
- 本机应用：`/Applications/Visual Studio Code.app` 元数据版本 1.151.1（commit `5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`），内置 `github.copilot-chat` 0.79.0。
- 实验文件仅放在工作区忽略目录 `.copilot-deliver/p0-approval/`，临时样本为其内独立 Git 仓库；未改动其他检出、个人设置，未读取密钥或会话正文。

## 2. 运行命令

> 说明：本节的探针脚本、临时样本仓库、VS Code profile、hook 捕获和官方文档留存在当时均放在忽略目录 `.copilot-deliver/p0-approval/` 与 `.copilot-deliver/u|x/`，**未随文档分发**，因此下列命令不能直接从仓库运行。它们只是当时本机实验的命令记录；复验前需自行在忽略区重建等价的样本、hook 与探针，并**同时隔离 `HOME` 和 `COPILOT_HOME`（或使用干净 OS 账户）**。下面 VS Code 命令仅使用 `--user-data-dir`/`--extensions-dir` 属于**不完整隔离**，当时仍发现默认 Copilot home 会话元数据与共享存储，不能当作推荐步骤；真机复验必须按 §3.2/§7 完成隔离。

```sh
git rev-parse HEAD origin/main
pnpm install --offline --frozen-lockfile && pnpm build
# 现有 preToolUse hook：伪造 stdin、受保护写入与放行
SAMPLE="$PWD/.copilot-deliver/p0-approval/sample-repo"
printf '%s' '{"sessionId":"s1","timestamp":1790000000000,"toolArgs":{"command":"echo x > docs/specs/order-export.md"},"toolName":"bash"}' | node dist/bin/copilot-deliver.js hook-pre-tool --cwd "$SAMPLE"
# 同一输入换 sessionId/timestamp 对比输出；另测 PascalCase PreToolUse 与直接 fs.writeFileSync
# 候选批准适配器合成探针（读取挑战/正文/状态，验证重放、改写正文、同 UID 写入）
node .copilot-deliver/p0-approval/approval-probe.mjs "$PWD/.copilot-deliver/p0-approval"
# 本机 VS Code 1.151.1 全新隔离 profile 启动（短路径，样本含 preToolUse/userPromptSubmitted 捕获 hook）
"/Applications/Visual Studio Code.app/Contents/MacOS/Code" --user-data-dir "$PWD/.copilot-deliver/u" --extensions-dir "$PWD/.copilot-deliver/x" --new-window --skip-welcome --skip-release-notes --disable-telemetry --disable-crash-reporter --disable-updates --disable-workspace-trust "$PWD/.copilot-deliver/p0-approval/sample-vscode"
```

官方文档于 2027-01-01 获取并留存文本（忽略区）：

- VS Code Agent Hooks：<https://code.visualstudio.com/docs/agent-customization/hooks>
- VS Code Custom Agents：<https://code.visualstudio.com/docs/agent-customization/custom-agents>
- VS Code Approvals and Permissions：<https://code.visualstudio.com/docs/agents/run/approvals>
- GitHub Copilot hooks reference：<https://docs.github.com/en/copilot/reference/hooks-reference>

## 3. 观察

### 3.1 官方文档与 1.151.1 内置实现

- `userPromptSubmitted` 载荷只有 `sessionId/timestamp/cwd/prompt`（VS Code 兼容格式为 `hook_event_name/session_id/timestamp/cwd/prompt`），没有来源、用户、轮次、签名或一次性挑战字段；命令/HTTP hook 的输出（含 `modifiedPrompt`）被丢弃。
- 本机 1.151.1 内置 `extensions/copilot/dist/extension.js` 的 `ChatHookService` 也按 `{timestamp, hook_event_name, session_id?, transcript_path?, ...input, cwd?}` 组装，调用处传入 `{prompt: this.request.prompt}`；未发现真人来源字段。
- 文档说明：Prompt hook 可“as if the user typed it”自动提交；交接卡片确认后会把后续 prompt 作为**同一聊天的下一条用户轮次**排队发送；Autopilot/自动回复不能弹出确认时不提供交接；Automations 可用保存的 prompt 无人值守运行。
- `preToolUse` 的 `permissionDecision` 为 `allow|deny|ask`。文档明确 `ask requires an interactive approval flow; do not assume it will pause an unattended session`；CLI Autopilot/云端把 `ask` 当拒绝。VS Code 另有 Manual/Assisted/Allow all、保存的批准、`chat.tools.global.autoApprove` 等自动放行路径；hook 超时 fail-open、仓库 hook 可被用户设置 `chat.useHooks=false` 关闭；文档强调 hooks/说明不能替代强制权限、沙箱或企业控制。

### 3.2 本机隔离启动实际到哪步

- 首次把 profile 放在过长嵌套路径时 IPC socket 路径超 103 字符报 `EINVAL`；改用短忽略路径后主进程与 7 个子进程启动，AgentHost 启动，隔离 profile 生成。
- 渲染日志显示 `no-model-at-toolbar-build`，GitHub 日志显示 `No GitHub authentication session available`。未登录、未调用 `code chat`/Copilot CLI、未发送聊天消息；样本 hook 捕获文件为 0 条事件。因此**未在真机触发真实的 `userPromptSubmitted` 或 `ask` 交互**。
- 隔离边界：本次启动日志显示运行时仍发现默认 Copilot home 下的会话元数据（未读取正文），并引用 `~/.vscode-shared/sharedStorage` 共享存储。说明仅改 `user-data-dir/extensions-dir` 不足以证明完全隔离；已删除该临时 profile 与日志，后续真机测试需同时隔离 `COPILOT_HOME`/HOME 或使用干净 OS 账户。

### 3.3 现有 hook 与合成探针

- `hook-pre-tool` 收到伪造 stdin 时：普通 benign 命令 exit 0；换 `sessionId/timestamp` 的两次 `allow` 输出逐字节相同（不校验会话身份）；写 `docs/specs/order-export.md` exit 2 拒绝；PascalCase `Write .github/hooks/hooks.json` exit 2 拒绝。
- 不经 hook 的同 UID 进程用 `node -e fs.writeFileSync(...)` 直接写入样本 `docs/specs/order-export.md` 成功（mode 100644）。`hook-pre-tool` 是工具调用策略，不是 OS 写入隔离；仓库基线也不含 `userPromptSubmitted` 或批准适配器。
- 候选适配器合成探针（仅证明程序分支，不代表宿主能力）：
  - 类似真人输入的 `userPromptSubmitted` 载荷被接受；同载荷重放被 `challenge-used` 拒绝。
  - 按文档载荷形状构造的“交接生成消息”与“真人输入”JSON 逐字节相同，钩子无字段可区分。
  - 任意本机进程伪造带新 `sessionId/timestamp` 的 stdin 被接受；同 UID 进程可读取挑战、正文和本地状态并自行生成通过载荷。
  - 正文改动 1 字节被 `body-hash-mismatch` 拒绝（有完整性作用）；但同 UID 进程同时改写草稿和状态中的哈希后被接受（本地状态/密钥无隔离，不防篡改）。
  - VS Code 兼容 PascalCase 载荷同样被接受。

## 4. 逐项判定

| 检查项 | 判定 | 依据 |
|---|---|---|
| `userPromptSubmitted` 能否区分真人 | 不能证实，设计上不可依赖 | 载荷无来源字段；交接/自动提交/自动回复产生同类下一轮消息；本次未获真实事件 |
| `preToolUse ask` 能否作真人批准凭证 | 不能 | 仅为运行时权限决定字符串，可被自动放行策略绕过或无人值守时拒绝/不暂停；无绑定正文的收据；真机未验证 |
| 交接生成消息 | 不能区分 | 模型编写交接 prompt，用户点卡片后作为下一条用户轮次发送；文本可伪装为“批准规格 K7Q4” |
| 自动回复/Automations | 不能区分 | 文档说明可无人值守/自动提交；无来源字段；真机未验证自动回复具体触发 |
| 直接伪造 stdin | 可行 | 任意进程可管道输入 JSON，`sessionId/timestamp` 未被认证 |
| 模型同权限可达 | 可行 | 同 UID 可读写草稿/挑战/收据，直写受保护路径可绕过 hook；无独立写入者/密钥隔离 |
| 挑战与审批正文绑定 | 仅完整性/防重放，不是来源证明 | 改 1 字节被拒、重放被拒；但挑战与哈希非秘密且状态可被同 UID 改写 |
| 正文可见 | 草稿预览可做；真机批准展示未证实 | 本次仅本地合成预览；未登录无法验证宿主聊天中的实际展示与点击链路 |

## 5. 不能证实项

- 无法证实任何真人来源：未登录、未连接日用配置、未获得可交互会话，未录制真实 `userPromptSubmitted`/`ask` 事件，也未让真人点选审批。
- 无法证实宿主会向本地 CLI 提供不可由模型/同 UID 进程伪造的批准回执、正文展示绑定或写入隔离。
- 无法证实隔离启动下自动回复与交接触发的具体事件序列；合成探针只证明载荷形状下的程序行为，不能当成真机结论。
- 无法证实“仅隔离 user-data-dir/extensions-dir”已隔离全部 Copilot 状态；需进一步隔离 Copilot home/共享存储后再测。

## 6. 保守分支与决定

- **关闭自动写入 `docs/specs/`**：不提供可被模型调用的 approve/写入开关，不把 `userPromptSubmitted`、`ask`、短码或本地忽略区记录当批准。访谈只输出完整预览和忽略区草稿，明确显示“待维护者批准，未写入 docs/specs”。
- 仅保留受信登记路径：由项目预先审核的受信清单按相对路径和 SHA 登记已有规格，只允许登记中已存在于 B 与当前工作树双端且字节匹配的对应正规文件做只读 adopt；不允许导入任何审批制品，不把“存在于 main”自动等同批准。
- 保留旧 `/deliver <path>` 显式指定流程，但标注旧模式、来源未核验，遵守原有保护、Stage 0 和全部门禁，不产生自动选择资格或独立通过；项目要求强批准时只能选择已批准项。
- 不宣传已完成新规格三步闭环；若产品要求所有机器自动写受保护规格并能证明异模独立验收，当前约束下应判定该承诺暂不可发布。
- 重开 P0 的最低条件：存在独立于 Agent 同权限进程的用户侧受信操作/组件，能在展示确切正文、路径、分支与摘要后，签发绑定 purpose/repo/worktree/branch/base/HEAD/path/action/旧文件预期值/全文 SHA/nonce/时效的一次性收据，且 Agent/测试脚本/工具调用无法读取或改写其密钥与状态、无法伪造或复用。否则保持关闭。

## 7. 后续测试

1. 在干净 OS 账户或隔离 `HOME/COPILOT_HOME` 的目标机 VS Code 1.151.1 上，用测试账号录制去敏事件：真人输入、交接点选、自动回复/Autopilot、`preToolUse ask` 的允许/拒绝/超时、`chat.useHooks=false`，逐字段确认是否存在宿主可核验来源字段。
2. 用独立写入者/最小权限进程验证：只有受信组件能写 `docs/specs/` 与收据，Agent 及同权限脚本无法读取密钥、改写状态或直接落盘；验证崩溃、重放、过期、路径逃逸和符号链接竞态。
3. 用合成模型调用 `request_agent_handoff`，把批准短码放进交接 prompt，验证用户点卡片不会误触发批准；检查卡片展示是否覆盖全文、路径、版本与摘要。
4. 在 Manual/Assisted/Allow all、保存批准和全局自动批准下分别验证 `ask` 路径，确认 CLI 是否拿到可绑定本次正文与写入的收据；没有则维持关闭创建并仅走受信 adopt。
