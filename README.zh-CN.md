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
| **入口** | 在普通交互模式下选择 **`deliver` 自定义 Agent**（**不要使用 `Autopilot`**），再运行 `/deliver <spec>`。**VS Code 1.151+** 加载 `.github/skills/deliver/SKILL.md`；**旧版 VS Code** 加载 `.github/prompts/deliver.prompt.md` -> `deliver.agent.md`。两种入口都由 `init` 生成。 | `copilot-deliver run <spec-or-issue>` 或 `copilot-deliver watch` |
| **环境要求** | Node `>= 22`、`git`、`.github/` 资产（**即使 `code` 和 `copilot` 都不在 `PATH` 也可用**），普通交互模式下选中 `deliver` 自定义 Agent（非 `Autopilot`），启用 VS Code 设置 `chat.agentHost.handoffs.enabled`（切换后新开聊天会话），无需任何模型配置 | Node `>= 22`、`git`、`gh`、`.github/hooks/hooks.json`，以及 `code`（`vscode-agent`）或可选的 `copilot`（`copilot-cli`），另需在 `runner.implementerModel` / `runner.verifierModel` 配置两个互不相同的模型 |
| **工作区** | 当前分支/工作目录 | `.copilot-deliver/worktrees/` 下的隔离 git worktree |
| **门禁与熔断** | 在集成终端独立运行 `audit`、`verify`、`checkpoint`（退出码 `3` + `BLOCKED.md`）、`evidence` | 自动编排 Stage 0–3，复用同一套门禁、`checkpoint` + `stop` 双通道握手与 `BLOCKED.md` 草稿 PR |
| **独立 Verifier** | Stage 3 停在 `Pending read-only verifier`（严禁通过 `runSubagent`/子 Agent 或会话内自审），优先通过 `request_agent_handoff`（VS Code 1.151+）、原生 **Hand off to read-only deliver-verifier** 按钮或新开独立交互式 `deliver-verifier` 会话并选用不同模型 | 全新 `code chat -m deliver-verifier` 调用（不复用会话）+ 哈希/状态净树校验 |
| **诚实的交互边界** | **需手动输入一次 `/deliver`，并在收尾时点击 Handoff 按钮。** | **通过 `code chat`（或可选 `copilot` CLI）自动派发各阶段。** |

> 纯 UI 模式完全不依赖外部 CLI Runner；零点击自动点火需要 `code chat` 本地自动 Runner（或未来可选的轻量 VS Code 伴生扩展）。

## 驱动一览

| 驱动 | 默认 | 执行方式 | 依赖 |
| --- | --- | --- | --- |
| `vscode-agent` | **是**（`runner.driver`） | `code -r/-n` 打开 worktree，`code chat -m <mode> -a <file> -` 通过 stdin 传入长提示词，等待 `.copilot-deliver/stages/` checkpoint 或 `.copilot-deliver/signals/` stop 信号 | VS Code CLI（`code chat --mode`）+ `.github/hooks/hooks.json` |
| `copilot-cli` | 可选（`--driver copilot-cli`，别名 `cli`） | 无头调用 `copilot -p <prompt> -s --agent --model --allow-tool --deny-tool --resume=<id>` | 可选 `copilot` 二进制（缺失时 `doctor` 报 `skip`，永不失败） |
| `mock` | 离线测试（`--driver mock`） | 内置 Stage 0–3 默认响应（`MockCopilotDriver` / `MockAgentDriver`）、模拟 verify/evidence、真实 `audit`、不触发 GitHub/push | 无 |

> 离线模拟（`MockGitHubClient`、模拟 `verify`/`evidence`）仅在未传入程序化 `copilotDriver` 的 CLI 等价路径上启用。若程序化调用同时传入自定义 `copilotDriver` 与 `driver: 'mock'`，仍会执行真实的 `verify`、`evidence` 与 `GhCliGitHubClient`，除非同时注入 `runVerifyFn` / `runEvidenceFn` / `github`。

## 信任边界

- **基于基线分支的治理配置与首 PR `--bootstrap`**：`audit` 与 `verify`（本地与 CI 均适用）优先从可信基线（`origin/main` 或 merge-base）读取 `.copilot-deliver.json` 与限时 `waivers`。`audit` 默认包含未提交的工作区变更，且在 `enforce` 模式下拒绝仅存在于工作区的自批豁免或 `mode: observe` 降级。在基线分支尚无 `.copilot-deliver.json` 的首个交付 PR 上，可传入 `audit --bootstrap`（别名 `--allow-missing-base-config`）将 `config-not-at-base-ref` 与新增（`A`）治理文件降级为警告，同时所有反作弊规则仍保持致命；一旦基线已存在配置文件，`--bootstrap` 自动失效。输出包含 `antiCheatOk`、`governanceOk`、`findingsByClass`（`antiCheat` / `governance`）以及 fail-closed 的 `evaluateAuditGate(report, { allowGovernanceOnly })`。
- **新增 `tests/e2e/**` 测试放行、迭代编辑与 MSW 忽略**：`audit` 与 `hook-pre-tool` 仅对新增的 `tests/e2e/**` 测试文件免除 `protected-path-modified`，且相对交付基线新增的 `tests/e2e/**` 测试文件可在实现过程中迭代编辑（`edit`、`edit_file`、`write_file` 以及非删除的 `apply_patch` 更新），而基线已存在的测试以及所有删除、重命名、移动、非测试文件和符号链接目标/逃逸仍严格拦截，AST 五项指标依然会捕获新增 E2E 测试中的 `.skip`、`.only`、`.todo` 与抑制注释。自动生成的 `**/mockServiceWorker.js` 不触发 `suppression-comments-increased`。该豁免刻意 fail-closed：仅当命中该新增文件的**所有** `protectedPaths` 模式都是 e2e 目录模式（`tests/e2e` / `tests/e2e/**`）时才生效；若你额外保护了 `tests/` 这类更宽的目录，新增 e2e 测试文件将按设计继续被拦截。
- **Heredoc 提交信息与只读命令替换**：解析器会把 heredoc 正文（包括嵌套在命令替换内的 heredoc）作为不透明数据处理，提取受保护路径候选时以空白遮罩，因此 `git commit -m "$(cat <<'EOF' ... docs/specs/... EOF)"`、`git commit -F - <<'EOF' ... EOF` 等标准多行提交信息不会再因正文文本命中受保护路径。未加引号结束符的 heredoc 正文仍会检查并执行其中真实的命令替换（危险命令继续拒绝）。当 segment 引用受保护路径时，仅在外层命令本身通过 audited-safe 白名单且每个命令替换都完整解析为只读命令（不含解释器/嵌套 shell、危险环境变量、写重定向、进程替换、受保护路径引用或超深嵌套）时才忽略命令替换标记；subshell 分组、危险环境变量、`.env*` 读取、`git push`、受保护路径重定向、`git commit --no-verify`/`--all`/`--pathspec-from-file`、真实受保护 pathspec 以及所有既有绕过防护仍保持拒绝。
- **新增 `tests/e2e/` 测试的 Shell 重定向**：`>` 与 `>>`（包括带引号结束符的 heredoc 写入）仅可创建或追加相对交付基线不存在的测试文件。该放行复用 `git add` 的 fail-closed 路径与基线检查；基线已有测试和其他所有受保护路径仍会被拦截，含命令替换、glob 或引号混淆的目标也会拒绝。遇到拒绝时，请用 create/edit 工具，或确认该测试是本次交付新建的。
- **IDE `preToolUse` 钩子守卫**：`.github/hooks/hooks.json` 优先使用本地 `./node_modules/.bin/copilot-deliver`（依次回退至 `pnpm exec`、`npx --no-install`、全局 `copilot-deliver`，版本探针均重定向 `</dev/null >/dev/null 2>&1` 绝不吞掉 stdin JSON）调用 `hook-pre-tool`（拒绝时退出码 `2`，畸形 JSON 输入 fail-closed），拦截所有非只读工具修改受保护路径、对 `.env*`（放行 `.env.example`）的读写与搜索、危险 `git` 命令、删除受保护祖先目录以及涉及受保护路径的脚本/解释器命令。对于可明确判定为纯只读的内联 `node -e` / `-p` / `--print` / `--eval`（仅白名单内的 `fs`/`node:fs`/`fs/promises` 读取且路径为非受保护、非 `.env*` 的字符串字面量，仅纯 `JSON`/`Object`/`Array`/`Math` 辅助函数及 `console.*`/`process.stdout`/`stderr.write`，支持只读 `for-of` / `for-in` 循环、传统 `for (let i = <安全值>; <安全条件>; i++)` 计数器以及对已绑定 value 标识符的 `arr[i]` 索引，不含写入、进程派生、网络、动态 `require`/`import` 或未知参数），允许与受审计读命令串联（如解析重定向到 `/tmp` 的 `copilot-deliver evidence --json` 输出），不再因 JS 对象键名命中受保护祖先（如 `tests`）而误拦；循环绑定作用域隔离，任何不支持的语句或不安全循环体均 fail-closed 整体拒绝，且绝不成为路径候选；仓库外绝对路径不参与受保护祖先匹配（指向仓库内的符号链接仍会被拦截）；无法判定为只读的 `node` 拒绝消息使用中性表述，并提示改用单一只读 `node -e` 或 `copilot-deliver logs --json`。只读内联 `jq` 查询会经过 fail-closed 校验：只允许直接内联程序与有限集合的只读格式化参数（`-n`、`-R`、`-s`、`-c`、`-r`、`--raw-output0`、`-j`、`-a`、`-S`、`-C`、`-M`、`--tab`、`--indent`、`--unbuffered`、`--stream`、`--stream-errors`、`--seq`、`-e` 及其长参数形式），拒绝 `-f`/`--from-file`（含连写与 `=` 形式）、`-L`/`--library-path`、`--rawfile`/`--slurpfile`/`--argfile`、`--args`/`--jsonargs`、`--output`/`-o`、未知参数、位置参数 `-` 或规范化后的标准输入/描述符 0 别名（`/dev/stdin`、`/dev/fd/0`、`/proc/self/fd/0`，含重复斜杠、点路径、前导零及相对 cwd 的写法；所有 `/proc` 操作数（包括 `/proc/self/root/dev/stdin` 等 proc-root 别名）均按 fail-closed 拒绝），以及使用外部输入或环境/系统访问的程序（`input`、`inputs`、`input_filename`、`input_line_number`、`env`、`$ENV`、`include`/`import`/`modulemeta`、`getpath`/`setpath`/`delpaths`/`del` 以及赋值/更新运算符）；因此可安全对受保护 spec 文件执行只读 `jq` 查询（对基线 `tests/e2e/` 或治理文件的直接 `jq` 文件参数仍会被拒绝），`jq` 程序文本中的路径样字符串也不会误触发受保护路径拒绝，同时不削弱 `.env*`、受保护测试/治理文件、重定向及其他非 `jq` 检查。仓库内允许基于 `HEAD` 安全新建分支：`git checkout -b <new-branch>` 或 `git switch -c <new-branch>` / `--create` / `--create=<new-branch>`（可带 `-q`/`--quiet`）；而切换到已有分支、传入起点、force/orphan/restore 等标志、非法或保留分支名以及仓库覆盖参数（`-C`、`--git-dir`、`--work-tree` 等）仍会被拦截。`git add --dry-run` / `-n` 可在磁盘创建前探测全新的 `tests/e2e/` 测试文件（绝不会泄漏到 `git commit`），并对 `not-on-disk` 与基线已存在受保护测试给出区分化的拒绝消息。
- **本地脱敏 `preToolUse` 审计日志与可选拒绝 Webhook**：当存在 `.copilot-deliver.json` 或 `.copilot-deliver/` 目录时，脱敏 JSONL 记录会追加到 `.copilot-deliver/hooks/pre-tool.jsonl`（可用 `COPILOT_DELIVER_HOOK_LOG=1` 强制开启，用 `COPILOT_DELIVER_HOOK_LOG=0`/`false` 关闭）；每条记录包含时间戳、判定、退出码、工具、主路径/命令、原因、cwd 以及可读取时的当前分支，`.env*` 路径与命令、内联密钥、Bearer 令牌、patch 内容及原始工具参数都会被脱敏，命令截断至 300 字符。可选 `COPILOT_DELIVER_DENY_WEBHOOK` 默认关闭；设为 `http://` 或 `https://` 端点后，每次拒绝都会以 1.5 秒超时 POST 同一条脱敏 JSON，日志或网络失败会被静默隔离，绝不影响钩子判定或退出码。
- **受信任 Issue 回复鉴权**：`watch` 仅在回复者属于 `runner.allowedAnswerAuthors`（如已配置）或为 Issue 作者本人时才自动恢复等待澄清的任务，忽略第三方无关评论。
- **单仓库边界 vs GitHub Rulesets**：本地钩子与脚本可防误改；生产级防作弊必须配合 GitHub Rulesets / 分支保护、`CODEOWNERS` 审查和 CI 固定版本校验。
- **不再内置任何模型 id**：copilot-deliver 绝不写死模型名。`runner.implementerModel` 与 `runner.verifierModel` 默认为空，因为可用模型目录因用户、模型提供方与订阅而异。**模式 1**（VS Code Agent UI）完全不需要模型配置——模型在界面里自选；**无头运行**（`copilot-deliver run` / `watch`，任意 driver）则要求在 `.copilot-deliver.json` 中显式配置两个互不相同的模型（比较时忽略大小写与首尾空白），两个模型相同时抛出 `TrustBoundaryError`。
- **Verifier 预检、显式裁决与净树校验**：Stage 0 前即校验 `verifierModel !== implementerModel`。`vscode-agent` 模式下 Stage 3 前校验 `.github/agents/deliver-verifier.agent.md` 与基线一致且满足 `strict-tools-list: true`、只读工具及独立模型。该 agent 文件故意保留 `model-policy: required` 且**不写死 `model:` 字段**：写死的模型一旦下架，新版 VS Code Agent 运行时就选不到这个 agent。正因没有固定模型，`deliver` 明确禁止通过 `runSubagent`/后台子 Agent 调用 `deliver-verifier`，也禁止在实现方会话或 `Autopilot` 运行内联自审——否则会继承实现方模型，静默破坏跨模型独立验证保证。验证时请在 Agent 选择器里挑一个与实现方不同的可用模型；无头 Runner 使用 `.copilot-deliver.json` 里的 `runner.verifierModel`。仅显式 `Verdict: APPROVE` 才会打开正式 PR（`CHANGES_REQUESTED` 触发阻塞 Draft PR，缺失裁决则降级为等待人工确认的 Draft PR）。净树快照使用 `readlink` 哈希符号链接目标并覆盖非 IPC ignored 文件（仅忽略 `.copilot-deliver/{stages,signals,state}/`），任何意外修改都会抛出 `TrustBoundaryError`。

## 逻辑验收标准（单元测试 + 覆盖率证据）

自 v0.1.2 起，每条验收标准（AC）都带有一个**证据模式**。模式属于*规格书*，而不属于实现：基线中为 `ui` 的 AC 绝不能被悄悄降级为 `logic` 来逃避截图与 axe 检查。

| 模式 | 含义 | 必需证据 |
| --- | --- | --- |
| `ui`（默认） | 用户可见行为 | Playwright 测试通过 + 截图（SHA-256）+ axe 0 违规 |
| `logic` | 非视觉行为（解析、计算、校验、权限规则） | 单元/组件测试通过 + 覆盖率阈值达标 |

### 规格书语法

在 AC 行内使用标签：

```markdown
- **AC-1**: The dashboard renders the summary table.
- **AC-2** [logic]: Currency amounts are rounded half-up.
- **AC-3** [evidence: logic] [sources: src/money.ts, src/ledger.ts]: Ledger entries reject negative amounts.
```

带 `Evidence` 列的表格：

```markdown
| AC | Requirement | Evidence | Source Files |
| --- | --- | --- | --- |
| AC-1 | The dashboard renders the summary table. | ui | |
| AC-2 | Currency amounts are rounded half-up. | logic | src/money.ts |
```

- `Evidence` 列按表头识别（`Evidence`、`Evidence Mode`、`证据`、`证据模式`）；源文件列按 `Source Files`、`Sources`、`Source`、`源文件`、`覆盖范围`、`覆盖文件` 识别。
- 未标注模式的 AC 默认为 `ui`；无法识别的模式值同样归一化为 `ui`，绝不会归一化为 `logic`。
- 不存在 "both" 模式：请把需求拆成一条 `ui` AC 与一条 `logic` AC，让每条 AC 只有一份证据契约。

### `evidence.unit` 配置块

`copilot-deliver init` 会检测项目的单元测试运行器并写入 `.copilot-deliver.json`。单元测试框架**从不硬编码**：`evidence` 通过格式适配层读取报告（Jest/Vitest JSON、JUnit XML、TAP），因此任何能输出受支持报告格式的运行器都可以，包括使用 `reportFormat: "junit"` 的自定义运行器。

Vitest 项目：

```json
{
  "evidence": {
    "outputDir": ".copilot-deliver/evidence",
    "viewports": ["1440x900", "390x844"],
    "requireAxe": true,
    "unit": {
      "runner": "vitest",
      "reportFormat": "jest-json",
      "reportCommand": "vitest run --reporter=json --outputFile=.copilot-deliver/unit-results.json --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=.copilot-deliver/coverage",
      "reportPath": ".copilot-deliver/unit-results.json",
      "coverageFormat": "istanbul-json-summary",
      "coverageReportPath": ".copilot-deliver/coverage/coverage-summary.json",
      "coverageThresholds": { "lines": 80, "branches": 75 }
    }
  }
}
```

输出 JUnit XML 的 Jest 项目（自定义运行器配 `reportFormat: "junit"` 时结构相同）：

```json
{
  "evidence": {
    "unit": {
      "runner": "jest",
      "reportFormat": "junit",
      "reportCommand": "jest --ci --reporters=jest-junit --coverage",
      "reportPath": "junit.xml",
      "coverageFormat": "istanbul-json-summary",
      "coverageReportPath": "coverage/coverage-summary.json",
      "coverageThresholds": { "lines": 80, "branches": 75 }
    }
  }
}
```

`logic` AC 绑定到一条**完整测试标题包含 `AC-n` 标记**的单元/组件测试，覆盖范围即声明的 `[sources: ...]` 列表；报告由配置的 `evidence.unit.reportCommand` 生成。

### 生成证据

```sh
copilot-deliver evidence --spec docs/specs/my-feature.md \
  --test-report .copilot-deliver/unit-results.json \
  --coverage-report .copilot-deliver/coverage/coverage-summary.json
```

优先级：**CLI 参数 > 配置 > 自动发现的默认路径**（`.copilot-deliver/unit-results.json`、`.copilot-deliver/coverage/coverage-summary.json`）。

### `evidence --check`

```sh
copilot-deliver evidence --check [--manifest <path>] [--cwd <dir>] [--json]
```

`--check` 不生成清单，而是校验已有清单：确认每个被引用的产物都存在、其 SHA-256 与清单记录的哈希一致、记录的 `commitSha` 与当前 HEAD 一致。对单元证据，它会重新解析归档的测试报告与覆盖率报告，重算每条 AC 的通过/失败/跳过计数、绑定用例名与覆盖率百分比，并重新推导每条 logic AC 的状态。决定一条 AC 能否被验证的输入——证据模式、覆盖范围与覆盖率阈值——一律从**规格书**与 `.copilot-deliver.json` 重新读取，绝不信任清单本身；清单必须恰好包含规格书中声明的验收标准。因此手写或被篡改的 `evidence.json`（翻转模式、调低阈值、改状态或计数、删掉某条 AC、删掉全部单元证据）都会校验失败。

请用 `--spec <path>` 固定校验所依据的规格书。单元证据**只能**对照被固定的规格书校验：清单里记录的路径由清单自己控制，因此不带 `--spec` 的 `--check` 会拒绝校验单元证据；固定的规格书读不到时直接判失败，绝不回退。清单同时记录生成时规格书的 SHA-256，哈希不一致即校验失败。

### 逻辑证据的反作弊规则

- `ac-evidence-mode-downgraded`（error）：基线规格书中为 `ui` 的 AC 在 head 被改成 `logic`。**新增**一条 logic AC 是允许的。
- `evidence-coverage-threshold-lowered`（error）：`.copilot-deliver.json` 调低或删除 `evidence.unit.coverageThresholds`、把 `coverageFormat` 设为 `none`，或删除整个 `evidence.unit`。
- `coverage-disabled`（error）：测试运行器配置中出现 `coverage.enabled = false`。

此外 `doctor` 会输出 `unit-evidence` 检查项（`pass` / `warn` / `skip`，对非 Vitest 项目绝不会 `fail`）。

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

### 安装与构建

`copilot-deliver` 提供包管理器无关的 `prepare` 脚本（`tsc -p tsconfig.build.json`）与带类型声明的条件导出（包含支持 Playwright 元组配置 `['copilot-deliver/playwright-reporter', { outputFile: '.copilot-deliver/evidence/playwright-raw.json' }]` 的 `copilot-deliver/playwright-reporter` 默认/具名导出），可直接从 GitHub 或 npm 安装为 `devDependency`：

```sh
pnpm add -D github:Torres7707/copilot-deliver
# 或从源码构建：
pnpm install --frozen-lockfile
pnpm build
node dist/bin/copilot-deliver.js doctor
```

`doctor` 会输出三档模式就绪度（`vscode-ui`、`vscode-agent`、`copilot-cli`）。缺失 `code` 仅给出警告（`vscode-ui` 仍为 `READY`，整体 `ok: true`）；缺失 `copilot` 显示为 `skip`，绝不会导致体检失败；若 `.github/CODEOWNERS` 仍包含占位属主（如 `@your-org/maintainers`），`doctor` 会给出警告提示替换。

### 初始化目标仓库

```sh
copilot-deliver init --cwd /path/to/your-app --dry-run
copilot-deliver init --cwd /path/to/your-app --yes
```

`init` 拒绝修改不含 `package.json` 的空目录，不自动安装依赖；若目标仓库已存在自定义 `.vscode/settings.json`，绝不会覆盖它，而是写入 `.vscode/settings.copilot-deliver.recommended.json` 并提示手动合并。

### 模式 1：纯 VS Code Agent UI（`/deliver`）

#### 原生 VS Code Handoff 按钮的 3 个前置条件

1. **在普通交互模式下选择 `deliver` 自定义 Agent（不要使用 `Autopilot`）**：`Autopilot` 会抑制交互式 handoff 按钮和 `request_agent_handoff`；在通用 `Autopilot` 中输入 `/deliver` 只会加载 Skill，而不会切换到 `deliver` 自定义 Agent。
2. **开启 VS Code 设置 `chat.agentHost.handoffs.enabled`**：如果看不到 handoff 按钮或 `request_agent_handoff`，请开启该设置并在切换后**新开一个聊天会话**。
3. **坚持不硬编码模型 ID 的原则**：`.github/agents/deliver-verifier.agent.md` 保留 `model-policy: required` 且不写死 `model:` 字段（绝不固定或点名特定厂商模型 ID）。正因如此，Stage 3 严禁通过 `runSubagent`/后台子 Agent 调用 `deliver-verifier` 或在实现方会话内联自审；实现方必须停在 `Pending read-only verifier` 且不得自行报告 `APPROVE`，转而通过 `request_agent_handoff` 交接（若不可用或被抑制，则提示用户点击 handoff 按钮或新开独立交互式 `deliver-verifier` 会话并从自己的模型目录选择不同模型）。

#### 执行步骤

1. 用 VS Code 打开已初始化的仓库。
2. 在 Copilot Chat 普通交互模式下选择 **`deliver` 自定义 Agent**（**不要使用 `Autopilot`**），然后运行 `/deliver docs/specs/my-feature.md`（VS Code 1.151+ 加载 `.github/skills/deliver/SKILL.md`，旧版加载 `.github/prompts/deliver.prompt.md`）。
3. `deliver` 会通过集成终端调用 `copilot-deliver verify`、`copilot-deliver audit`、`checkpoint`（连续 3 次同指纹失败自动写入 `BLOCKED.md` 并退出 `3`）及 `evidence`；audit 命令只有一个来源：`copilot-deliver audit`。
4. 在允许的情况下先本地提交，再重新运行 `copilot-deliver evidence`，让清单绑定到实际交付的提交；若证据是在未提交的工作区生成的，必须说明并在提交后重新生成。
5. 所有确定性检查通过后，Stage 3 必须停止并报告 **`Pending read-only verifier`**（严禁自行报告 `APPROVE`，严禁通过 `runSubagent`/子 Agent 或会话内联自审）：优先调用 `request_agent_handoff` 工具（VS Code 1.151+）；若不可用/被抑制或为旧版 VS Code，请点击 **Hand off to read-only deliver-verifier** 按钮或新开独立交互式 `deliver-verifier` 会话并选用不同模型。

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

## CLI 命令参考（共 11 条）

| 命令 | 说明 | 关键选项 / 退出码 |
| --- | --- | --- |
| `doctor` | 输出 `vscode-ui`、`vscode-agent`、`copilot-cli` 三档就绪报告 | `--cwd`, `--json`（`0` 正常 / `1` 必需项失败） |
| `init` | 规划并脚手架配置、`.github/` 资产、hooks 与安全 `.vscode/settings*.json` | `--cwd`, `--yes`, `--dry-run`, `--force`, `--contract`, `--json` |
| `audit` | 零配置 L0 反作弊 diff 审计（对比基线） | `--cwd`, `--base`, `--head`, `--mode`, `--bootstrap`, `--allow-missing-base-config`, `--config`, `--json` |
| `verify` | 执行冻结验证命令，禁止静默跳过并支持 `--canary` 负向探针 | `--cwd`, `--canary`, `--canary-file`, `--config`, `--json` |
| `evidence` | 生成 `evidence.json` 与 PR 追溯表（绑定 `AC-*`、测试、截图哈希与 axe） | `--cwd`, `--spec`, `--playwright-report`, `--axe-report`, `--output`, `--commit-sha`, `--json` |
| `run <spec-or-issue>` | 在隔离 git worktree 中执行 4 阶段交付流水线 | `--cwd`, `--resume`, `--answer`, `--driver`, `--config`, `--dry-run`, `--json` |
| `watch` | 轮询带标签的 GitHub Issue 和本地 specs 目录 | `--cwd`, `--once`, `--interval`, `--label`, `--specs-dir`, `--driver`, `--config`, `--json` |
| `hook-stop` | 存在活跃 Runner 时写入 `.copilot-deliver/signals/<runId>.stop.json`，否则静默跳过 | `--cwd`, `--run`, `--json`（**始终退出 `0`**） |
| `hook-pre-tool` | 按 VS Code `PreToolUse` JSON 规范拦截受保护路径、`.env*` 与危险 shell 命令 | `--cwd`, `--tool`, `--path`, `--command`, `--json`（`0` 放行 / `2` 拒绝） |
| `checkpoint` | 写入阶段回执并执行独立 3 轮同指纹硬熔断 | `--run`, `--stage`, `--status`, `--summary`, `--error`, `--error-file`, `--reason`, `--spec`, `--branch`, `--max-rounds`, `--cwd`, `--json`（`0` 正常 / `3` 熔断） |
| `logs` | 查看脱敏后的 CLI、错误或钩子日志，或导出可直接提交到 GitHub Issue 的诊断报告 | `--cwd`, `--errors`, `--hooks`, `--limit`, `--json`, `--export`, `-o, --output` |

## 诊断日志

`copilot-deliver` 会在 `.copilot-deliver/` 下写入本地脱敏 JSONL 诊断日志：

```text
.copilot-deliver/
  logs/
    cli.jsonl          # CLI 生命周期、Runner 阶段、checkpoint 与 hook-stop 事件
    errors.jsonl       # 仅错误镜像（同样轮转为 errors.jsonl.1）
  hooks/
    pre-tool.jsonl     # 脱敏后的 preToolUse 审计判定（同样轮转为 pre-tool.jsonl.1）
```

当存在 `.copilot-deliver.json` 或 `.copilot-deliver/` 目录时自动启用日志；设置 `COPILOT_DELIVER_LOG=1`（或 `true`）可在没有标记文件时强制开启，设置 `COPILOT_DELIVER_LOG=0`（或 `false`）则完全禁用诊断日志。每个日志文件在超过 5 MB 时会将 `<file>.jsonl` 重命名为 `<file>.jsonl.1` 并覆盖旧备份。

所有诊断记录都会脱敏：密钥 `.env*` 路径（保留 `.env.example`）、内联密钥赋值、`Bearer`/`Basic` 凭据、Webhook URL，以及 `COPILOT_DELIVER_DENY_WEBHOOK`、`GITHUB_TOKEN`、`GH_TOKEN`、`NPM_TOKEN` 的运行时值都会被替换；patch 内容和原始工具参数会被丢弃。日志写入采用尽力而为策略并静默忽略文件系统错误，绝不改变命令退出码、`stdout` 或 `stderr`（仅在非 JSON 模式失败时输出一行诊断提示）。

使用 `copilot-deliver logs` 查看最近的 CLI 时间线，`--errors` 查看错误记录，`--hooks` 查看 pre-tool 钩子拦截记录（拒绝项会高亮显示）。`copilot-deliver logs --export` 会生成可直接提交到 GitHub Issue 的 Markdown 报告，包含环境信息、脱敏的 `.copilot-deliver.json` 摘要、最近错误、CLI 时间线和钩子拦截记录，并将主目录路径匿名化为 `~/...`；使用 `-o <path>` 可将报告（或 JSON/文本输出）写入文件。

## 脚手架目录结构（17 个受管文件）

```text
.gitignore                                         # 非破坏性追加 .copilot-deliver/
.copilot-deliver.json                              # 冻结命令、protectedPaths、runner.driver: "vscode-agent"
.github/
  CODEOWNERS                                       # 治理路径属主模板
  copilot-instructions.md                          # <= 100 行，带受管标记块
  agents/
    deliver.agent.md                               # 主编排 Agent，内置 handoffs -> deliver-verifier
    deliver-verifier.agent.md                      # 只读 Verifier（tools: [read, search]，不写死模型 id）
  hooks/
    hooks.json                                     # preToolUse 守卫 + 静默 stop 信号
  instructions/
    deliver-protected.instructions.md              # applyTo 受保护路径规则
  prompts/
    deliver.prompt.md                              # VS Code Agent UI 的 /deliver 斜杠命令
  skills/
    deliver/SKILL.md                              # VS Code 1.151+ Agent 运行时的 /deliver 命令
    deliver-spec-seams/SKILL.md                    # 原创 MIT Stage 0 消歧技能
    deliver-implement-guard/SKILL.md               # 原创 MIT 双循环 TDD 与熔断技能
    deliver-pr-verifier/SKILL.md                   # 原创 MIT 只读 PR 审查技能
  workflows/
    copilot-deliver-ci.yml                         # 本地优先 CI 模板与 Rulesets 提醒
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
- [ ] **真实 `/deliver` 与 Handoff 切换**：开启 `chat.agentHost.handoffs.enabled`（切换后新开聊天会话），在普通交互模式下选择 `deliver` 自定义 Agent（**不要使用 `Autopilot`**），输入 `/deliver docs/specs/_template.md`，确认 Stage 3 停在 `Pending read-only verifier` 且未通过子 Agent 或会话内联自审，点击 **Hand off to read-only deliver-verifier**（或新开独立交互式 `deliver-verifier` 会话），确认 VS Code 切换至只读且使用不同可用模型的 `deliver-verifier`。

## 许可证

MIT，详见 [LICENSE](./LICENSE)。
