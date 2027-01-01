# P3 订单证据实验记录（A 批）

决策：**FAIL**（旧证据链复现假绿与旧报告/旧 preview 复用；在 T04/T08 修复前禁止放行）。

日期：2027-01-01。范围：v0.2.0 规划第 3、4、8、9 节及 P3（订单证据）。

## 基线与边界

- 工作区 HEAD：`f763cdbc0454efe584cb89df498ee80d26a34e96`，与 `origin/main` 一致。未改动 `src` 或现有测试。
- demo 只读固定快照 `7b32e370db99f25424be187669947f0c7c84c1c1`：用 `git archive` 导出到本工作区忽略区 `.copilot-deliver/p3-lab/demo-snapshot`，未修改现有 demo 检出，未使用其工作分支。
- 实验临时文件仅在忽略区 `.copilot-deliver/p3-lab/`；未启动 VS Code，未读取密钥或私人会话。
- 未推送、未开 PR、未合并、未发布、未派发其他 worker。

## 版本与环境

- macOS（darwin arm64），Node `v26.15.0`，pnpm `12.29.0`，git `2.35.3`。
- 本仓库 `copilot-deliver`：`0.1.2`（由 `f763cdb` 本机构建）；demo 固定快照的 `package.json`/lock 锁定上游 `59f3d9a0d7cb782a819f0fdbe51e3505c329c862`，安装版本同为 `0.1.2`。
- demo 快照依赖：`@playwright/test 1.66.1`、`vite 8.4.6`、Chromium 来自本机既存 Playwright 缓存。依赖安装仅写入忽略的 `node_modules`。

## 可复核运行命令

以下均在 `.copilot-deliver/p3-lab/demo-snapshot` 或本仓库根执行；`<demo>` 指现有 demo 仓库路径。

```sh
# 1) 导出固定快照，并核对文件树
git -C <demo> archive 7b32e370db99f25424be187669947f0c7c84c1c1 | tar -x -C .copilot-deliver/p3-lab/demo-snapshot
git -C <demo> rev-parse 7b32e370db99f25424be187669947f0c7c84c1c1^{tree}

# 2) demo 快照自身测试与构建（全部在忽略实验区）
pnpm --dir .copilot-deliver/p3-lab/demo-snapshot install --frozen-lockfile --prefer-offline
cd .copilot-deliver/p3-lab/demo-snapshot
pnpm test          # 4 files, 42 passed
pnpm build         # vite 8.4.6 build 成功
pnpm test:e2e      # 16 passed（desktop 8 + mobile 8，固定端口 4173 本次空闲）

# 3) 为 git 依赖的 evidence --check 建立独立实验室 Git 根
#    本地基线提交 207a88ca415e281e2e9401ffb395fbaafdf76e37
#    其 tree 7c39d135d529010b7e819b35695c1e4f2ae35b3f 与 demo 快照 tree 相同
git init -q && git add -A && git commit -m 'p3 lab baseline from demo 7b32e37'
./node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json
echo GEN_EXIT=$?
./node_modules/.bin/copilot-deliver evidence --check --spec docs/specs/order-export.md --json
echo CHECK_EXIT=$?

# 4) 旧报告绑定新提交：修改 src/App.tsx 去掉 “Showing X of Y orders” 中的 of 文案，提交 b1e06cd，不重跑 e2e，再生成 evidence
./node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json

# 5) 旧 preview 复用：先手工启动旧 dist 预览，再跑旧 e2e，随后重建全新 dist 重跑
./node_modules/.bin/vite preview --host 127.0.0.1 --port 4173 --strictPort &
pnpm exec playwright test
# 停止该服务并确认 4173 空闲后：
pnpm build && pnpm exec playwright test

# 6) 单项新导出断言红测（临时文件 tests/e2e/p3-export-probe.spec.ts，仅实验室）
pnpm exec playwright test tests/e2e/p3-export-probe.spec.ts --project=desktop
./node_modules/.bin/copilot-deliver evidence --spec docs/specs/order-export.md --json
```

独立最小 fixture 复验（无 demo 依赖；两个 fixture 文件随文档分发在 `docs/v0.2.0/experiments/p3-fixtures/`，实验时的 `.copilot-deliver/p3-lab/` 本身不随仓库分发）：

前提：

- 本仓库已构建 CLI：在仓库根执行 `pnpm install --offline --frozen-lockfile && pnpm build`，或已有 `dist/bin/copilot-deliver.js`。
- 在忽略区新建临时 Git 仓库并至少提交一次：`evidence` 需从 Git 解析 HEAD，`evidence --check` 会核对 manifest 中的 commit。
- 该报告故意只有旧字段、无任何截图/axe，用来复现 0.1.2 的假绿；`ok:true` 不代表 fixture 规格真正被验收。

```sh
REPO="$(pwd)"
LAB="$REPO/.copilot-deliver/p3-fixture-check"
mkdir -p "$LAB/docs/specs"
cp docs/v0.2.0/experiments/p3-fixtures/fixture-export.md "$LAB/docs/specs/fixture-export.md"
cp docs/v0.2.0/experiments/p3-fixtures/playwright-raw-old.json "$LAB/playwright-raw-old.json"
cat > "$LAB/.copilot-deliver.json" <<'JSON'
{
  "version": 1,
  "evidence": {
    "requireAxe": true,
    "viewports": ["1440x900", "390x844"]
  }
}
JSON
( cd "$LAB" && git init -q && git add -A && git commit -qm 'p3 fixture baseline' )
( cd "$LAB" && node "$REPO/dist/bin/copilot-deliver.js" evidence --spec docs/specs/fixture-export.md --playwright-report playwright-raw-old.json --json )
( cd "$LAB" && node "$REPO/dist/bin/copilot-deliver.js" evidence --check --spec docs/specs/fixture-export.md --json )
```

预期复验结果：第一条退出 0，`ok:true`、`summary {total:2, verified:2, failed:0, unverified:0}`；第二条退出 0，`ok:true`、`commitMatches:true`。尽管配置要求 `requireAxe:true` 与双视口，报告没有任何截图和 axe，仍被判通过；这正是 P3 要复现的缺口。

fixture 两项 AC 的命中测试（均与导出无关，证明裸 AC 号/标题串规格）：

| Fixture AC | 命中的旧报告测试（均 `passed`、无截图/axe） | 命中方式 |
| --- | --- | --- |
| AC-1（汇总条显示可见行数与金额合计） | `desktop > legacy-list.spec.ts > Legacy List > AC-1 legacy list renders rows`；`mobile > legacy-details.spec.ts > Legacy List > shows unrelated details for AC-1 and AC-2` | 第一条 `acIds: ["AC-1"]`；第三条无 `acIds`/annotation，仅标题含 `AC-1 and AC-2`，仍被 `extractAcIds` 解析命中 |
| AC-2（导出 `rows.csv` 且顺序与可见行一致） | `desktop > legacy-list.spec.ts > Legacy List > AC-2 legacy list remembers selection`；`mobile > legacy-details.spec.ts > Legacy List > shows unrelated details for AC-1 and AC-2` | 第二条 `acIds: ["AC-2"]`；第三条标题解析同时命中 AC-1/AC-2 |

两项 AC 均无 CSV/汇总断言却被判 `verified`，T04 必须按规格路径+摘要与测试来源精确过滤，T08 必须拒绝此类旧格式与缺失附件。

本仓库自身测试：`pnpm test` 首次 341/342 通过，`tests/hooks/hooks-shell-readonly.test.ts` 的 jq 测试在 5s 超时（与 evidence 无关）；该用例加 `--testTimeout=20000` 单独重跑通过。`pnpm vitest run tests/evidence tests/cli` 70/70 通过。

## 观察

### 1. 订单导出 AC 与旧列表测试重号，旧全绿被当成导出四项通过

- 固定快照中 `docs/specs/orders-console.md` 有 AC-1..AC-5，`tests/e2e/orders-console.spec.ts` 的 16 个测试全部带 AC-1..AC-5 标注；`docs/specs/order-export.md` 只有 AC-1..AC-4，且状态为 “Ready for delivery (not yet implemented)”。
- 真实 evidence 命令在旧 16 个测试全绿的原生报告上，对 `order-export.md` 生成结果：`ok:true`，`summary {total:4, verified:4, failed:0, unverified:0}`，`specSha256 8b261427...f3d2`。
- 四个导出 AC 绑定的全是旧列表测试：AC-1 为 “populated list shows every column and a summary line”，AC-2 为 “status filter and search narrow the list and update the URL”，AC-3 为 “loading/empty state”，AC-4 为 “403/500 alert with retry”；没有任何 CSV 断言。
- 同时 `grep -rniE 'Export CSV|orders\.csv|download' src` 在快照源码中无命中，说明导出功能未实现，四项 `verified` 为假绿。
- 在独立实验室 Git 根（基线 tree 与 `7b32e` 相同）中，`evidence --check --spec docs/specs/order-export.md --json` 也返回 `ok:true`、`commitMatches:true`、无缺图/哈希/规格差异。
- 根因（代码与实测一致）：evidence 只按 `test.acIds.includes(ac.id)` 过滤，不核对测试所属规格、测试文件、案例身份或 `specPath`，同号即串。

### 2. 旧报告可被直接复用到新提交

- 旧 raw 报告字段仅有 `version/generatedAt/tests`；不记录 commit、tree、spec 哈希、runId、报告哈希或构建产物身份。
- 改为源码文案并提交 `b1e06cd3186e3d04a1847efb9dcf051e5a9e1ed8` 后未重跑 e2e，`evidence` 仍返回 `ok:true`、4/4 `verified`，manifest 的 `commitSha` 已变为新 HEAD，而 raw 报告的 `generatedAt` 仍是更早的 `11:45:32.309Z`，manifest 生成时间为 `11:46:42.493Z`。
- 固定输出路径 `.copilot-deliver/evidence/playwright-raw.json` 会被下一次 Playwright 运行直接覆盖；单项探针运行后该文件只剩 1 个失败测试，旧 16 个全量测试随之消失。`test-results/` 截图产物也是默认被 Playwright 清理重写的目录。

### 3. 旧 preview/旧 build 可让改坏的源码测试继续全绿

- 快照 `playwright.config.ts` 固定 `baseURL 127.0.0.1:4173`、`reuseExistingServer: !process.env.CI`、`command: npx vite preview --host 127.0.0.1 --port 4173 --strictPort`，`test:e2e` 脚本本身不触发重新 build。
- 在提交了源码改动但未重新 build、旧 `dist` 仍在时，手工启动旧 preview 后运行旧 e2e：16 passed，退出 0，输出中 `[WebServer]` 启动行数为 0，说明复用了已存在的旧服务；该运行使用的仍是改动前的旧 dist。
- 停止自启服务并确认端口空闲、`pnpm build` 生成新 dist 后，重跑同一套旧测试：10 failed，6 passed，退出 1；raw 报告同步为 10 failed/6 passed。说明旧 preview/旧 build 会掩盖源码变化，且固定报告路径已被新运行覆盖。
- `strictPort` 只约束 Playwright 自己拉起服务时是否换端口，不会阻止 `reuseExistingServer` 连接到已占用 4173 的其他进程。

### 4. 文件/案例/视口字段来源与缺口

- 旧 reporter Format A 的单测条目字段为 `title, fullTitle, status, durationMs, acIds, images, axe, state?, route?, viewport?`；没有结构化的仓库相对测试文件路径、行/列、`testId`、project 名、失败断言消息/堆栈、预期/实测值、commit/tree/runId。
- `fullTitle` 是 `titlePath()` 拼接的自由文本；实测为 `desktop > orders-console.spec.ts > Order Console > AC-1 ...`，包含 project 展示名和文件 basename，但不含 `tests/e2e/` 目录，且未与真实文件校验；同名文件或自定义标题可伪装。
- `acIds` 由标题文本与 `ac` annotation 共同经 `extractAcIds` 归一化（大小写不敏感，去重排序并规范为 `AC-<n>`）。fixture 第三个测试仅标题为 “shows unrelated details for AC-1 and AC-2” 且未给 `acIds`/annotation，仍被解析为同时命中 AC-1、AC-2。
- `state`、`route`、`viewport` 都来自测试自己写入的 annotation；旧 `annotate()` 把 `testInfo.project.use.viewport` 写进 `viewport` annotation。对内置 Playwright JSON（Format B）解析也只读 spec/test annotations，不读取项目配置的 viewport。测试漏写或写错时字段缺失/错误；旧 raw 失败条目没有截图/axe 附件（均为空数组）。
- `evidence` 对 UI AC 只看 `acIds` 与通过状态、截图存在且哈希匹配、axe 违规为 0；未强制 `.copilot-deliver.json` 的 `evidence.viewports` 与 `evidence.requireAxe`（代码中仅解析未使用）。独立 fixture 配置了 `requireAxe:true` 和双视口，报告无任何截图和 axe，结果仍为 `ok:true`、2/2 `verified`，`--check` 也 `ok:true`。
- 单项红测探针断言 `getByRole('button', { name: 'Export CSV' })` 在旧快照失败：Playwright 控制台给出 `p3-export-probe.spec.ts:10:66`，但 raw 报告只记录 `status:failed`、无错误信息/断言位置；evidence 得到 AC-2 `failed`、其余三项 `unverified`、`ok:false`。失败可被发现，但定位信息不在证据链内，只能从外部日志读取。

## 不能证实项

- 未运行 VS Code/GUI 或实机交接，也未对真实 `7b32e` 原仓库执行 `--check`：`git archive` 不含 `.git`，本次用 tree 相同的实验室基线提交满足 git 依赖；`--check` 不证明真实 demo 历史或原机旧产物存在。
- 旧 preview/旧报告实验是在固定快照副本上的受控实验（本地提交源码改动、手工启动旧 dist 服务），不是从原 demo 检出读取真实残留报告或真实并行端口占用；未声称遇到过其他项目实际占用 4173。
- 未实现导出功能，因此单项导出断言的绿测未运行；未运行完整 demo `verify`/`audit` 链，只分别运行了 demo 单测、build、e2e、reporter 与 evidence/evidence --check。
- 未测试 Format B 内置 Playwright JSON 的真实运行报告（仅代码阅读），未覆盖 Windows、axe 报告外部文件、重试/重跑、重复标题/多规格并存等组合。

## 保守分支

- 在 P3 证据链未修复前（T04/T08 落地前），不得以 `evidence ok:true` 或 `evidence --check ok:true` 放行共享 AC 编号的订单导出规格；对导出四项保持 `未验证/阻断`，由只读人工复核或新增独立来源证据确认。
- 仅接受与当前规格路径+摘要、提交 H、构建产物、报告 runId/哈希、测试来源文件/案例精确绑定的新鲜报告；无法证明来源时按未验证处理，不静默回落为旧按 AC 号匹配的通过结论。
- 证据运行必须使用 H 的干净构建与全新 preview：不复用已有 4173 服务、不读取旧 `dist`、不读取固定路径旧报告。启动前发现端口已被占用应失败并提示，而不是连接它。
- 旧报告或缺少要求的截图/axe/双视口时保守判失败/未验证，不以“当前测试绿”替代规格验收；不得把本次实验室模拟表述为真实 demo 现场或实机结论。

## 建议字段与隔离策略（供 T04/T08）

- 报告级身份/新鲜度：`schemaVersion`、`runId`、`startedAt/finishedAt`、`commitSha`、`baseSha`、`treeSha`、`repoRoot`、`specPath/specSha256`、构建产物摘要（`distTreeSha256` 或 build id）、preview `url/port/pid/startedBy`、配置摘要、运行命令与工具版本；原始报告自身 SHA-256 置于外部元数据（manifest/封存记录），不写入报告自身，避免自引用。
- 测试级来源：`testId`、仓库相对 `file`（含目录）、`location{line,column}`、`projectName`、`viewport`（取自解析后的项目配置并保留来源标记，禁止只靠 annotation）、浏览器/设备、`title/fullTitle`、原始 annotations、`retries/attempt`、`status`、开始/结束时间、失败断言位置与 `message/expected/actual`（来自 result.errors）、附件 `sha256/contentType/role`、`state/route` 与截图/axe 来源。
- AC 绑定：显式测试元数据（文件+testId+项目）到 `(specPath, specSha256, AC id)` 的映射；AC 不得仅凭标题文本或裸 AC 号归属；同号异文件/异项目/标题冒充必须被过滤或判未验证；旧格式明确降级标记，不参与“独立通过”。
- 报告与预览隔离：每次运行使用唯一临时输出目录和报告文件（如按 runId/H 分目录），启动前安全归档并清空旧产物；不复用固定 `.copilot-deliver/evidence/playwright-raw.json` 与默认 `test-results`；证据运行时 `reuseExistingServer:false`，使用独立空闲端口或先探测占用即拒绝；构建到每次运行独立输出目录，预览只服务该目录并记录 PID/端口，结束后校验进程与端口清理。
- 生成/校验门禁：要求报告内 commit/tree/runId/specSha256 与 H、规格、附件哈希、当前工作树快照一致；报告必须晚于本轮 build 且仅包含本轮新产物；按配置强制双视口、axe、截图存在性、精确 AC 集与模式；缺失附件、旧报告回填、标题命中、跨规格重号、预存服务一律阻断或标未验证，并在 `evidence --check` 中同等复核。

## 后续测试

1. T04：同号异文件/同文件异视口/标题冒充/仅 annotation 与仅标题、两规格并存、旧版报告无字段降级。
2. T08：旧报告改标签、旧截图混入、缺图/缺 axe/单视口、规格 SHA/树/HEAD 变化、报告 runId 或哈希不符、`evidence --check` 拒绝所有未绑定输入。
3. 预览隔离：外进程占用端口、旧 dist、未重新构建、独立端口与 PID 校验；在独立 Git 仓库并发运行验证互不污染。
4. 红绿定位：为导出一项新断言在临时分支实现后验证红→绿仅影响目标 AC，并核对 file/location/testId/project/viewport/失败详情可追踪（本轮只验证红测，绿测待实现票）。
5. 在固定 demo 快照上由 T04/T08 新代码重跑 order-export 与 orders-console，确认旧列表全绿不再覆盖导出四项，再交 T17 复核。
