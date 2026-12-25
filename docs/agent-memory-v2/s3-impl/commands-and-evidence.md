# S3-IMPL 实测命令、退出码与脱敏证据

**环境**：macOS Darwin 27.2.0，Node.js v24.16.0，项目 `scribe-ai` 1.2.5。所有测试均使用仓库内虚构隔离夹具或系统临时目录中的虚构笔记库，无真实模型、无真实网络请求、无真实 Obsidian 宿主、无真实用户数据或密钥。工作区路径与系统临时路径在公开证据中统一替换为 `<repo>`、`<home>`、`<tmp>`。单元测试的临时产物统一置于工作区内专用临时目录并在结束后清理。

## 一、红测与绿测

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---|---:|---|---|
| 本轮实现前红测（未实现模块前先运行新增测试） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3PromptBudget.test.ts src/orchestration/memoryV2/tests/s3QuickSelection.test.ts src/orchestration/memoryV2/tests/s3Delivery.test.ts src/orchestration/memoryV2/tests/s3ContextWiring.test.ts src/runtime/tests/s3ProtocolAdapters.test.ts` | 1 | 构建失败：`src/orchestration/memoryV2/prompt`、`quickVectors`、`quickDelivery` 尚未实现，测试无法打包；随后开始实现 | `evidence/s3-red-tests.log`、`evidence/s3-red-tests.exit` |
| 第三阶段全部测试（通配符收集 7 个测试文件：`s3PromptBudget`、`s3QuickSelection`、`s3Delivery`、`s3ContextWiring`、`s3Latency`、`s3ProtocolAdapters`、`s3RestartControl`） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3*.test.ts src/runtime/tests/s3*.test.ts` | 0 | `tests 23 / pass 23 / fail 0 / cancelled 0 / skipped 0`；日志含 `S3-LATENCY cold_median_ms=9.45 cold_p95_ms=12.14 hot_median_ms=10.22 hot_p95_ms=12.20` 与 `S3-LATENCY optional_vector_timeout_ms=210.91 status=timeout` | `evidence/s3-green-tests.log`、`evidence/s3-green-tests.exit` |
| 第二阶段全部 V2 测试回归（24 个既有文件） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries,s2Fix3,s2Fix3Entries,s2Fix4,s2Fix5,s2Fix6}.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 101 / pass 101 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-s2-suite.log`、`evidence/s3-s2-suite.exit` |
| 合并 V2、既有重启与超时测试 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries,s2Fix3,s2Fix3Entries,s2Fix4,s2Fix5,s2Fix6}.test.ts src/interaction/tests/memoryV2*.test.ts* src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 135 / pass 135 / fail 0 / cancelled 0 / skipped 0`（101 + 24 + 10） | `evidence/s3-merged-tests.log`、`evidence/s3-merged-tests.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s3-regression.log`、`evidence/s3-regression.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s3-semantic.log`、`evidence/s3-semantic.exit` |
| 通信层套件 | `TMPDIR=<tmp> npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s3-communication.log`、`evidence/s3-communication.exit` |
| 脚本层测试 | `node --test scripts/*.test.mjs` | 0 | `tests 78 / pass 78 / fail 0 / skipped 0` | `evidence/s3-scripts-tests.log`、`evidence/s3-scripts-tests.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 1 | `tests 2215 / pass 2207 / fail 0 / cancelled 1 / skipped 7`；唯一取消项为既有 `subagentSkills` 10 秒并发超时（与第二阶段记录一致），无失败项；已包含本轮 23 项新测试 | `evidence/s3-test-agent.log`、`evidence/s3-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-subagent-skills.log`、`evidence/s3-subagent-skills.exit` |

说明：
1. 红测 `evidence/s3-red-tests.log` 为本轮先写测试、产品模块尚未实现时实际运行并归档的失败日志（退出码 1），未复用上一阶段日志；随后实现并复跑全部第三阶段测试 23/23 通过。
2. 第三阶段测试命令使用通配符完整收集全部 7 个新增测试文件，包含独立进程重启对照（`s3RestartControl.test.ts` 会启动子 Node 进程）与三类协议真实适配器本地捕获传输测试。
3. 现有第二阶段 101 项测试、合并套件 135 项、旧回归、通信层 255 项与脚本测试 78 项均在本轮最终源码上复跑通过。

## 二、静态检查、界面检查、提示词校验与隔离构建

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---|---:|---|---|
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s3-tsc.log`、`evidence/s3-tsc.exit` |
| 修改/新增文件定向 ESLint | `npx eslint src/orchestration/memoryV2/prompt.ts src/orchestration/memoryV2/quickTypes.ts src/orchestration/memoryV2/quickVectors.ts src/orchestration/memoryV2/quickSelect.ts src/orchestration/memoryV2/quickDelivery.ts src/orchestration/memoryV2/quickEngine.ts src/orchestration/memoryV2/budget.ts src/orchestration/memoryV2/internal.ts src/orchestration/memoryV2/service.ts src/orchestration/context/contextBuilder.ts src/orchestration/context/promptXml.ts src/orchestration/context/conversationHistory.ts src/orchestration/context/runSummary.ts src/orchestration/context/contextDelivery.ts src/communication/prefixStability.ts src/orchestration/sessionController.ts src/services.ts src/types.ts src/runtime/modelCoordinator.ts src/orchestration/memoryV2/tests/s3PromptBudget.test.ts src/orchestration/memoryV2/tests/s3QuickSelection.test.ts src/orchestration/memoryV2/tests/s3Delivery.test.ts src/orchestration/memoryV2/tests/s3ContextWiring.test.ts src/orchestration/memoryV2/tests/s3Latency.test.ts src/runtime/tests/s3ProtocolAdapters.test.ts src/runtime/tests/s3RestartControl.test.ts` | 0 | 无错误、无警告 | `evidence/s3-eslint.log`、`evidence/s3-eslint.exit` |
| 发布元数据检查 | `npm run check:release` | 0 | Release metadata verified for 1.2.5 | `evidence/s3-check-release.log`、`evidence/s3-check-release.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（输出工作树原有相对基线样式差异，未新增界面改动） | `evidence/s3-check-ui.log`、`evidence/s3-check-ui.exit` |
| 提示词与接口样例离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 59 行为样例、28 拒绝样例通过（未调用模型，未测试产品运行时） | `evidence/s3-check-prompts.log`、`evidence/s3-check-prompts.exit` |
| 隔离生产构建 | 由 `esbuild.config.mjs` 生成临时副本 `esbuild-isolated.mjs`，仅将 `outfile` 改为工作区内 `.tmp-s3-run/build/main.js` 后执行 `node .tmp-s3-run/esbuild-isolated.mjs production` | 0 | 打包成功（10.3mb）；未覆盖工作树原有 `main.js`/`styles.css`；结束后临时构建目录清理 | `evidence/s3-build-isolated.log`、`evidence/s3-build-isolated.exit` |
| 全局 lint | `npm run lint` | 1 | 4 个错误均在原有未跟踪 `output/*.mjs`（3 个 `no-control-regex`、1 个 `no-unused-vars`），7 个警告均在既有文件；本轮新增/修改文件的定向 ESLint 为 0 错误 0 警告 | `evidence/s3-lint-global.log`、`evidence/s3-lint-global.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s3/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s3-sanitize.log`、`evidence/s3-sanitize.exit` |

说明：
1. 未运行 `npm run build`（会覆盖用户原有发布产物 `main.js` 与可能改写样式），改用同配置隔离输出目录的生产打包验证；核对 `main.js` 与 `styles.css` SHA-256 仍为第一阶段记录值。
2. 未启动真实 Obsidian 宿主、未调用真实模型或网络服务，未读取真实用户会话目录、密钥或真实数据；所有协议适配器测试使用本地捕获传输与虚构 SSE 响应。
3. 第三阶段仅实现快速路径；阶段4工具与深度、阶段5后台与迁移、阶段6完整界面、阶段7切换均未实施，相关 M 子项保持未测。
4. 完整代理套件退出码为 1 仅因既有并发超时取消项；单独复跑 10/10 通过，本轮未因此修改既有测试或放宽超时。

## 三、隔离与保护

- 所有可能写文件的命令（测试打包、隔离构建）均使用工作区内 `.tmp-s3-run` 临时目录，运行结束已清理；未覆盖 `main.js`、`styles.css` 或任何用户原有产物。
- 未修改 `docs/agent-memory-v2/README.md`、`记忆系统提示词设计与实现规范.md`、`prompts/`、`acceptance.csv`、`memory-center.html`、`docs/agent-memory-v2/s1-impl/`、`docs/agent-memory-v2/s2-impl/` 及第一、二阶段原始证据。
- 未执行 Git 提交、暂存、重置、合并、推送、发布、删除用户文件或真实迁移。
## 四、S3-FIX1 修复轮命令与证据（本轮增量）

**环境**：macOS Darwin 27.2.0，Node.js v24.16.0，项目 `scribe-ai` 1.2.5。测试仅使用仓库虚构隔离夹具或系统临时目录中的虚构笔记库，所有临时产物置于工作区内 `<repo>/.tmp-s3-fix1-run` 并在本轮结束后清理；无真实模型、真实网络、真实 Obsidian 宿主、真实用户会话或密钥。公开证据中的本机路径统一记为 `<repo>`、`<home>`、`<tmp>`。

### 1. 红测与修复后绿测

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---|---:|---|---|
| 本轮修复前红测（先补新增回归、实现尚未修复时运行） | `TMPDIR=<repo>/.tmp-s3-fix1-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3Fix1.test.ts src/runtime/tests/s3Fix1Wiring.test.ts` | 1 | `tests 12 / pass 0 / fail 12 / cancelled 0 / skipped 0`，覆盖九组问题全部初始失败 | `evidence/s3-fix1-red-tests.log`、`evidence/s3-fix1-red-tests.exit` |
| 第三阶段全部测试（原有 7 文件 23 项 + 本轮 2 新增文件 12 项，覆盖全部本阶段用例） | `TMPDIR=<repo>/.tmp-s3-fix1-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3*.test.ts src/runtime/tests/s3*.test.ts` | 0 | `tests 35 / pass 35 / fail 0 / cancelled 0 / skipped 0`；包含真实协议适配器本地捕获传输、独立进程重启、向量超时与新增修复回归；本地延迟输出 `cold_median_ms=9.83 cold_p95_ms=11.84 hot_median_ms=3.21 hot_p95_ms=4.59`、`optional_vector_timeout_ms=199.28 status=timeout`（仅本地合成夹具，不代表真实宿主冷启动） | `evidence/s3-fix1-green-tests.log`、`evidence/s3-fix1-green-tests.exit` |
| 第二阶段既有 V2 回归（24 个文件） | `TMPDIR=<repo>/.tmp-s3-fix1-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries,s2Fix3,s2Fix3Entries,s2Fix4,s2Fix5,s2Fix6}.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 101 / pass 101 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix1-s2-suite.log`、`evidence/s3-fix1-s2-suite.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<repo>/.tmp-s3-fix1-run node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s3-fix1-regression.log`、`evidence/s3-fix1-regression.exit` |
| 通信层完整套件 | `TMPDIR=<repo>/.tmp-s3-fix1-run npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s3-fix1-communication.log`、`evidence/s3-fix1-communication.exit` |
| 脚本层测试 | `TMPDIR=<repo>/.tmp-s3-fix1-run node --test scripts/*.test.mjs` | 0 | `tests 78 / pass 78 / fail 0 / skipped 0` | `evidence/s3-fix1-scripts.log`、`evidence/s3-fix1-scripts.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s3-fix1-tsc.log`、`evidence/s3-fix1-tsc.exit` |
| 本轮改动文件定向 ESLint | `npx eslint <本轮修改与新增的 23 个源码/测试文件>`（完整路径见命令日志与报告） | 0 | 0 错误；仅保留被对齐夹具的既有测试文件中 6 条 `window.setTimeout` 警告（`s2Fix1.test.ts` 3 条、`sessionEntries.test.ts` 3 条），本轮新增文件 0 警告 | `evidence/s3-fix1-eslint.log`、`evidence/s3-fix1-eslint.exit` |
| 提示词与接口离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 版本 2.0.0，12 环节，19 段正文，59 行为样例与 28 拒绝样例通过；不调用模型、不证明产品运行时 | `evidence/s3-fix1-prompts.log`、`evidence/s3-fix1-prompts.exit` |
| 完整代理套件 | `TMPDIR=<repo>/.tmp-s3-fix1-run node scripts/test-bundle.mjs agent` | 1 | `tests 2227 / pass 2219 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时（本轮新增 12 项已包含），无失败项 | `evidence/s3-fix1-test-agent.log`、`evidence/s3-fix1-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<repo>/.tmp-s3-fix1-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix1-subagent-skills.log`、`evidence/s3-fix1-subagent-skills.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过；输出工作树原有相对基线样式差异，本轮未新增界面改动 | `evidence/s3-fix1-check-ui.log`、`evidence/s3-fix1-check-ui.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s3/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s3-fix1-sanitize.log`、`evidence/s3-fix1-sanitize.exit` |

### 2. 说明与限制

1. 本轮红测日志在修复前真实运行并归档（退出码 1，12 项失败）；修复后同组回归全部转绿。测试夹具仅调整旧 S2 入口测试中与配置 `/v1` 不一致的模拟同域 `/chat` 地址为 `/v1/chat`，并按新规格收紧写盘失败断言（保留待写/无法确认），未放宽任何安全或功能断言。
2. 完整代理套件本轮结果与既有取消/跳过项见 `evidence/s3-fix1-test-agent.log`、`evidence/s3-fix1-test-agent.exit`；若出现既有 `subagentSkills` 超时取消，按实际记录，不修改测试或放宽超时。
3. 本轮未独立重跑完整构建（`npm run build` 会覆盖根目录原有发布产物）和全局 lint；审核已核实全局 lint 4 项既有错误（不作拦截），本轮定向 ESLint 与类型检查通过。未联测真实宿主、真实模型/网络、真实 BGE、真实服务端缓存命中、费用和完整自动压缩。
4. 本地延迟数据来自 60 条虚构记录/多会话及 80 条复用夹具，只用于本地回归，不是真实 Obsidian/磁盘/模型宿主冷启动证明；初审记录中的 1000 条本地测量同样仅代表当时虚构隔离环境。可选向量分支以受控本地模拟与共享截止时间验证，未验证真实 BGE 加载。
5. 所有新增证据与文档遵循脱敏要求；原始规格、原型、提示契约及第一至三阶段原始证据未改写。

## 五、S3-FIX2 修复轮命令与证据（本轮增量）

**环境**：macOS Darwin 27.2.0，Node.js v24.16.0，项目 `scribe-ai` 1.2.5。测试仅使用仓库内虚构隔离夹具或系统临时目录中的虚构笔记库，所有临时产物置于工作区内 `<repo>/.tmp-s3-fix2-run` 并在本轮结束后清理；无真实模型、真实网络、真实 Obsidian 宿主、真实用户会话或密钥。公开证据中的本机路径统一记为 `<repo>`、`<home>`、`<tmp>`。

### 1. 红测与修复后绿测

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---|---:|---|---|
| 本轮修复前红测（先补 12 项新增回归，修复尚未实施时运行） | `TMPDIR=<repo>/.tmp-s3-fix2-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3Fix2.test.ts src/runtime/tests/s3Fix2Wiring.test.ts` | 1 | `tests 12 / pass 0 / fail 12 / cancelled 0 / skipped 0`，覆盖七组问题初始失败 | `evidence/s3-fix2-red-tests.log`、`evidence/s3-fix2-red-tests.exit` |
| 第三阶段全部测试（原有 35 项 + 本轮 12 项） | `TMPDIR=<repo>/.tmp-s3-fix2-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3*.test.ts src/runtime/tests/s3*.test.ts` | 0 | `tests 47 / pass 47 / fail 0 / cancelled 0 / skipped 0`；包含三类真实协议适配器本地捕获传输、独立进程重启、向量超时与新增修复回归；本地延迟输出 `cold_median_ms=17.27 cold_p95_ms=22.69 hot_median_ms=6.96 hot_p95_ms=9.26`、`optional_vector_timeout_ms=203.06 status=timeout`（仅本地合成夹具，不代表真实宿主冷启动） | `evidence/s3-fix2-green-tests.log`、`evidence/s3-fix2-green-tests.exit` |
| 第二阶段既有 V2 回归（17 个文件 + 界面 V2 测试，共 24 个文件） | `TMPDIR=<repo>/.tmp-s3-fix2-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries,s2Fix3,s2Fix3Entries,s2Fix4,s2Fix5,s2Fix6}.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 101 / pass 101 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix2-s2-suite.log`、`evidence/s3-fix2-s2-suite.exit` |
| 合并 V2、既有重启与超时测试 | 同上加上 `src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 135 / pass 135 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix2-merged-tests.log`、`evidence/s3-fix2-merged-tests.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<repo>/.tmp-s3-fix2-run node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / cancelled 0 / skipped 2` | `evidence/s3-fix2-regression.log`、`evidence/s3-fix2-regression.exit` |
| 通信层完整套件 | `TMPDIR=<repo>/.tmp-s3-fix2-run npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s3-fix2-communication.log`、`evidence/s3-fix2-communication.exit` |
| 脚本层测试 | `TMPDIR=<repo>/.tmp-s3-fix2-run node --test scripts/*.test.mjs` | 0 | `tests 78 / pass 78 / fail 0 / skipped 0` | `evidence/s3-fix2-scripts.log`、`evidence/s3-fix2-scripts.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<repo>/.tmp-s3-fix2-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s3-fix2-semantic.log`、`evidence/s3-fix2-semantic.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s3-fix2-tsc.log`、`evidence/s3-fix2-tsc.exit` |
| 本轮改动文件定向 ESLint | `npx eslint <本轮 23 个源码/测试文件>`（完整路径见报告路径表） | 0 | 0 错误 0 警告 | `evidence/s3-fix2-eslint.log`、`evidence/s3-fix2-eslint.exit` |
| 提示词与接口离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 版本 2.0.0，12 环节，19 段正文，59 行为样例与 28 拒绝样例通过；不调用模型、不证明产品运行时 | `evidence/s3-fix2-prompts.log`、`evidence/s3-fix2-prompts.exit` |
| 发布元数据检查 | `npm run check:release` | 0 | Release metadata verified for 1.2.5 | `evidence/s3-fix2-check-release.log`、`evidence/s3-fix2-check-release.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（输出工作树原有相对基线样式差异，本轮未新增界面改动） | `evidence/s3-fix2-check-ui.log`、`evidence/s3-fix2-check-ui.exit` |
| 隔离生产打包 | 由 `esbuild.config.mjs` 生成临时副本，仅将 `outfile` 改为工作区内 `.tmp-s3-fix2-run/build/main.js` 后执行 `node .tmp-s3-fix2-run/esbuild-isolated.mjs production` | 0 | 打包成功（10.3mb）；未覆盖工作树原有 `main.js`/`styles.css`（SHA-256 保持 `3861c8d5…` / `12ccf58f…`）；结束后临时构建目录清理 | `evidence/s3-fix2-build-isolated.log`、`evidence/s3-fix2-build-isolated.exit` |
| 完整代理套件 | `TMPDIR=<repo>/.tmp-s3-fix2-run node scripts/test-bundle.mjs agent` | 1 | `tests 2239 / pass 2231 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，无失败项 | `evidence/s3-fix2-test-agent.log`、`evidence/s3-fix2-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<repo>/.tmp-s3-fix2-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix2-subagent-skills.log`、`evidence/s3-fix2-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s3/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s3-fix2-sanitize.log`、`evidence/s3-fix2-sanitize.exit` |

### 2. 说明与限制

1. 本轮红测日志在修复前真实运行并归档（退出码 1，12 项失败）；随后修正了三处测试夹具预期（关闭总开关会按产品规则撤销既有授权，故重开后测试重新捕获新授权；去除测试查询中与记录摘要完全相同的文字以免触发输入覆盖去重，并改用不同来源回执验证来源保护；日期接线测试同时保留匹配事件日期的常驻条目并断言无日期条目被省略），未放宽安全或功能判据；最终同组 12 项全部通过。红测日志反映的是首版测试运行结果。
2. 完整代理套件退出码为 1 仅因既有 `subagentSkills` 并发超时取消项；单独复跑 10/10 通过，本轮未修改既有测试或放宽超时。
3. 清理临时目录后复跑全局 `npm run lint` 仍退出码 1：4 个错误均在既有未跟踪 `output/*.mjs`（3 个 `no-control-regex`、1 个 `no-unused-vars`），7 个警告均在既有文件，与 S2/S3 基线一致；本轮改动文件的定向 ESLint 为 0 错误 0 警告。未运行会覆盖根目录发布产物的 `npm run build`，改用隔离输出目录生产打包。
4. 未联测真实 Obsidian 宿主、真实模型/网络、真实内置 BGE-small-zh-v1.5 推理与下载检测、真实服务端缓存命中/读量、真实费用与完整自动压缩；可选向量超时/取消与来源并发延迟均为可控本地模拟；本地延迟数字仅代表虚构合成夹具。
5. 所有新增证据与文档遵循脱敏要求；原始规格、原型、提示契约、验收表及第一至三阶段原始证据未改写。

## 六、S3-FIX3 修复轮命令与证据（本轮增量）

**环境**：macOS Darwin 27.2.0，Node.js v24.16.0，项目 `scribe-ai` 1.2.5。测试仅使用仓库内虚构隔离夹具或系统临时目录中的虚构笔记库，所有临时产物置于工作区内 `<repo>/.tmp-s3-fix3-run` 并在本轮结束后清理；无真实模型、真实网络、真实 Obsidian 宿主、真实用户会话或密钥。公开证据中的本机路径统一记为 `<repo>`、`<home>`、`<tmp>`。

### 1. 红测与修复后绿测

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---|---:|---|---|
| 本轮修复前红测（先补 8 项新增回归，修复尚未实施时运行） | `TMPDIR=<repo>/.tmp-s3-fix3-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3Fix3.test.ts src/runtime/tests/s3Fix3Wiring.test.ts` | 1 | `tests 8 / pass 0 / fail 8 / cancelled 0 / skipped 0`，覆盖六组问题初始失败（历史同文误拒、角色改写、同消息重复、续接跳过、保温改写、Gemini 开启即拒、末次核验停用漏检、同步向量阻塞墙钟、目标旧日期、事件日期丢失、跨空选择恢复） | `evidence/s3-fix3-red-tests.log`、`evidence/s3-fix3-red-tests.exit` |
| 第三阶段全部测试（原有 47 项 + 本轮 8 项） | `TMPDIR=<repo>/.tmp-s3-fix3-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3*.test.ts src/runtime/tests/s3*.test.ts` | 0 | `tests 55 / pass 55 / fail 0 / cancelled 0 / skipped 0`；包含三类原有协议、Gemini 协议、独立进程重启、向量超时与新增六组回归；本地输出 `S3-FIX3 sync_vector_wall_ms=201.08 status=timeout`、`cold_median_ms=19.67 cold_p95_ms=26.15 hot_median_ms=10.31 hot_p95_ms=14.03`、`optional_vector_timeout_ms=205.57 status=timeout`（仅本地合成夹具，不代表真实宿主冷启动） | `evidence/s3-fix3-green-tests.log`、`evidence/s3-fix3-green-tests.exit` |
| 第二阶段既有 V2 回归（17 个文件 + 界面 V2 测试，共 24 个文件） | `TMPDIR=<repo>/.tmp-s3-fix3-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries,s2Fix3,s2Fix3Entries,s2Fix4,s2Fix5,s2Fix6}.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 101 / pass 101 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix3-s2-suite.log`、`evidence/s3-fix3-s2-suite.exit` |
| 合并 V2、既有重启与超时测试 | 同上加上 `src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 135 / pass 135 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix3-merged-tests.log`、`evidence/s3-fix3-merged-tests.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<repo>/.tmp-s3-fix3-run node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / cancelled 0 / skipped 2` | `evidence/s3-fix3-regression.log`、`evidence/s3-fix3-regression.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<repo>/.tmp-s3-fix3-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s3-fix3-semantic.log`、`evidence/s3-fix3-semantic.exit` |
| 通信层完整套件 | `TMPDIR=<repo>/.tmp-s3-fix3-run npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s3-fix3-communication.log`、`evidence/s3-fix3-communication.exit` |
| 脚本层测试 | `TMPDIR=<repo>/.tmp-s3-fix3-run node --test scripts/*.test.mjs` | 0 | `tests 78 / pass 78 / fail 0 / skipped 0` | `evidence/s3-fix3-scripts.log`、`evidence/s3-fix3-scripts.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s3-fix3-tsc.log`、`evidence/s3-fix3-tsc.exit` |
| 本轮改动文件定向 ESLint | `npx eslint src/communication/memoryWire.ts src/communication/providers.ts src/communication/cacheWarmer.ts src/orchestration/context/contextBuilder.ts src/orchestration/context/contextDelivery.ts src/orchestration/memoryV2/quickEngine.ts src/orchestration/memoryV2/quickVectors.ts src/orchestration/memoryV2/quickDelivery.ts src/orchestration/memoryV2/recordShared.ts src/orchestration/memoryV2/sourcesOps.ts src/orchestration/memoryV2/tests/s3Fix3.test.ts src/runtime/tests/s3Fix3Wiring.test.ts` | 0 | 0 错误 0 警告 | `evidence/s3-fix3-eslint.log`、`evidence/s3-fix3-eslint.exit` |
| 提示词与接口离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 版本 2.0.0，12 环节，19 段正文，59 行为样例与 28 拒绝样例通过；不调用模型、不证明产品运行时 | `evidence/s3-fix3-prompts.log`、`evidence/s3-fix3-prompts.exit` |
| 发布元数据检查 | `npm run check:release` | 0 | Release metadata verified for 1.2.5 | `evidence/s3-fix3-check-release.log`、`evidence/s3-fix3-check-release.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（输出工作树原有相对基线样式差异，本轮未新增界面改动） | `evidence/s3-fix3-check-ui.log`、`evidence/s3-fix3-check-ui.exit` |
| 隔离生产打包 | 由 `esbuild.config.mjs` 生成临时副本到 `.tmp-s3-fix3-run/build/esbuild-isolated.mjs`，仅调整相对导入与 `outfile` 为工作区内 `.tmp-s3-fix3-run/build/main.js` 后执行 `node .tmp-s3-fix3-run/build/esbuild-isolated.mjs production` | 0 | 打包成功（10.3mb）；未覆盖工作树原有 `main.js`/`styles.css`（SHA-256 保持 `3861c8d5…` / `12ccf58f…`）；结束后临时构建目录清理 | `evidence/s3-fix3-build-isolated.log`、`evidence/s3-fix3-build-isolated.exit` |
| 全局 lint（清理临时目录后） | `npm run lint` | 1 | `4 errors, 7 warnings`：4 个错误均在既有未跟踪 `output/*.mjs`（3 个 `no-control-regex`、1 个 `no-unused-vars`），7 个警告均在既有文件，与基线一致；本轮改动文件定向 ESLint 为 0 错误 0 警告 | `evidence/s3-fix3-lint-global.log`、`evidence/s3-fix3-lint-global.exit` |
| 完整代理套件 | `TMPDIR=<repo>/.tmp-s3-fix3-run node scripts/test-bundle.mjs agent` | 1 | `tests 2247 / pass 2239 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，无失败项 | `evidence/s3-fix3-test-agent.log`、`evidence/s3-fix3-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<repo>/.tmp-s3-fix3-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix3-subagent-skills.log`、`evidence/s3-fix3-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s3/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s3-fix3-sanitize.log`、`evidence/s3-fix3-sanitize.exit` |

### 2. 说明与限制

1. 本轮红测日志在修复前真实运行并归档（退出码 1，8 项失败），覆盖复审六组问题全部反例；修复后同组回归全部转绿。未放宽既有安全或功能断言：仅按本轮新增回归补充断言，并在首次与多组回归并发运行出现资源超时波动后，以单独运行结果为准并如实保留最终复跑日志。
2. 完整代理套件结果与既有取消/跳过项见 `evidence/s3-fix3-test-agent.log`、`evidence/s3-fix3-test-agent.exit`；未修改测试或放宽超时。
3. 未运行会覆盖根目录发布产物的 `npm run build`，改用隔离输出目录生产打包并核对原产物哈希未变；清理临时目录后全局 `npm run lint` 退出码 1（4 个既有 `output/*.mjs` 错误、7 个既有警告，与基线一致），本轮改动文件的定向 ESLint 为 0 错误 0 警告。
4. 未联测真实 Obsidian 宿主、真实模型/网络、真实 Gemini 等服务商、真实内置 BGE-small-zh-v1.5 推理与下载检测、真实服务端缓存命中/读量、真实费用与完整自动压缩；同步阻塞计算隔离只覆盖自包含纯函数，大索引解析使用独立线程；延迟数字仅代表虚构合成夹具。
5. 所有新增证据与文档遵循脱敏要求；原始规格、原型、提示契约、验收表及第一至三阶段原始证据未改写。

## 七、S3-FIX4 修复轮命令与证据（本轮增量）

**环境**：macOS，Node.js v24.16.0，项目 `scribe-ai` 1.2.5。测试仅使用仓库内虚构隔离夹具或隔离临时目录中的虚构笔记库，所有临时产物置于工作区内 `<repo>/.tmp-s3-fix4-run` 并在本轮结束后清理；无真实模型、真实网络、真实 Obsidian 宿主、真实用户会话或密钥。公开证据中的本机路径统一记为 `<repo>`、`<home>`、`<tmp>`。

### 1. 红测与修复后绿测

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---|---:|---|---|
| 本轮修复前红测（先补 7 项新增回归，修复尚未实施时运行） | `TMPDIR=<repo>/.tmp-s3-fix4-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3Fix4.test.ts src/runtime/tests/s3Fix4Wiring.test.ts` | 1 | `tests 7 / pass 0 / fail 7 / cancelled 0 / skipped 0`，精准复现全部四组问题（外部状态阻塞计算实测 `406.75ms`、慢可用性检查实测 `403.24ms`、隔离能力缺失未提前跳过、连续替换继承旧日期 `2024-02-02`、末次来源回调新建冲突漏检、虚构 `previous_response_id` 放行并虚报交付） | `evidence/s3-fix4-red-tests.log`、`evidence/s3-fix4-red-tests.exit` |
| 第三阶段全部测试（原有 55 项 + 本轮 7 项） | `TMPDIR=<repo>/.tmp-s3-fix4-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3*.test.ts src/runtime/tests/s3*.test.ts` | 0 | `tests 62 / pass 62 / fail 0 / cancelled 0 / skipped 0`；墙钟实测 `external_sync_embed_wall_ms=10.85 status=skipped calls=0`、`external_sync_available_wall_ms=8.06 status=skipped calls=0`、`sync_available_wall_ms=202.12 status=timeout`、`sync_available_cancel_wall_ms=34.78 status=error`、`no_worker_large_index_wall_ms=6.98 status=skipped`、`no_worker_embed_wall_ms=3.66 status=skipped`、`S3-FIX3 sync_vector_wall_ms=202.68 status=timeout`、`cold_median_ms=20.48 cold_p95_ms=26.54 hot_median_ms=10.66 hot_p95_ms=14.19`、`optional_vector_timeout_ms=209.30 status=timeout`（仅本地合成夹具，不代表真实宿主冷启动） | `evidence/s3-fix4-green-tests.log`、`evidence/s3-fix4-green-tests.exit` |
| 第二阶段既有 V2 回归（24 个文件） | `TMPDIR=<repo>/.tmp-s3-fix4-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries,s2Fix3,s2Fix3Entries,s2Fix4,s2Fix5,s2Fix6}.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 101 / pass 101 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix4-s2-suite.log`、`evidence/s3-fix4-s2-suite.exit` |
| 合并 S2 + S3 + 重启 + 超时完整回归 | 同上合并 `src/orchestration/memoryV2/tests/s3*.test.ts src/runtime/tests/s3*.test.ts src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 197 / pass 197 / fail 0 / cancelled 0 / skipped 0`（101 + 62 + 24 + 10） | `evidence/s3-fix4-merged-tests.log`、`evidence/s3-fix4-merged-tests.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<repo>/.tmp-s3-fix4-run node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / cancelled 0 / skipped 2` | `evidence/s3-fix4-regression.log`、`evidence/s3-fix4-regression.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<repo>/.tmp-s3-fix4-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s3-fix4-semantic.log`、`evidence/s3-fix4-semantic.exit` |
| 通信层完整套件 | `TMPDIR=<repo>/.tmp-s3-fix4-run npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s3-fix4-communication.log`、`evidence/s3-fix4-communication.exit` |
| 脚本层测试 | `TMPDIR=<repo>/.tmp-s3-fix4-run node --test scripts/*.test.mjs` | 0 | `tests 78 / pass 78 / fail 0 / skipped 0` | `evidence/s3-fix4-scripts.log`、`evidence/s3-fix4-scripts.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s3-fix4-tsc.log`、`evidence/s3-fix4-tsc.exit` |
| 本轮改动/新增文件定向 ESLint | `npx eslint src/orchestration/memoryV2/quickTypes.ts src/orchestration/memoryV2/quickVectors.ts src/orchestration/memoryV2/quickEngine.ts src/services.ts src/communication/memoryWire.ts src/communication/providers.ts src/orchestration/memoryV2/tests/s3QuickSelection.test.ts src/orchestration/memoryV2/tests/s3Fix1.test.ts src/orchestration/memoryV2/tests/s3Fix2.test.ts src/orchestration/memoryV2/tests/s3Fix3.test.ts src/orchestration/memoryV2/tests/s3Fix4.test.ts src/runtime/tests/s3Fix3Wiring.test.ts src/runtime/tests/s3Fix4Wiring.test.ts` | 0 | 0 错误 0 警告 | `evidence/s3-fix4-eslint.log`、`evidence/s3-fix4-eslint.exit` |
| 提示词与接口离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 版本 2.0.0，12 环节，19 段正文，59 行为样例与 28 拒绝样例通过；不调用模型、不证明产品运行时 | `evidence/s3-fix4-prompts.log`、`evidence/s3-fix4-prompts.exit` |
| 发布元数据检查 | `npm run check:release` | 0 | Release metadata verified for 1.2.5 | `evidence/s3-fix4-check-release.log`、`evidence/s3-fix4-check-release.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（输出工作树原有相对基线样式差异，本轮未新增界面改动） | `evidence/s3-fix4-check-ui.log`、`evidence/s3-fix4-check-ui.exit` |
| 隔离生产打包 | 由 `esbuild.config.mjs` 生成临时副本到 `.tmp-s3-fix4-run/build/esbuild-isolated.mjs`，仅调整相对导入与 `outfile` 为工作区内 `.tmp-s3-fix4-run/build/main.js` 后执行 `node .tmp-s3-fix4-run/build/esbuild-isolated.mjs production` | 0 | 打包成功（10.3mb）；未覆盖工作树原有 `main.js`/`styles.css`（SHA-256 保持 `3861c8d5…` / `12ccf58f…`）；结束后临时构建目录已清理 | `evidence/s3-fix4-build-isolated.log`、`evidence/s3-fix4-build-isolated.exit` |
| 全局 lint（清理临时目录后） | `npm run lint` | 1 | `4 errors, 7 warnings`：4 个错误均在既有未跟踪 `output/*.mjs`，7 个警告均在既有文件，与基线一致；本轮 13 个改动/新增文件定向 ESLint 为 0 错误 0 警告 | `evidence/s3-fix4-lint-global.log`、`evidence/s3-fix4-lint-global.exit` |
| 完整代理套件 | `TMPDIR=<repo>/.tmp-s3-fix4-run node scripts/test-bundle.mjs agent` | 1 | `tests 2254 / pass 2246 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，无失败项 | `evidence/s3-fix4-test-agent.log`、`evidence/s3-fix4-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<repo>/.tmp-s3-fix4-run node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0 / cancelled 0 / skipped 0` | `evidence/s3-fix4-subagent-skills.log`、`evidence/s3-fix4-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s3/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s3-fix4-sanitize.log`、`evidence/s3-fix4-sanitize.exit` |

### 2. 说明与限制

1. 本轮红测日志在修复前真实运行并归档（退出码 1，7/7 失败），覆盖复审四组问题全部反例；修复后同组 7 项及全量 62 项第三阶段测试全部转绿。对 5 处既有测试中模拟异步非阻塞本机模型的桩补齐 `isolated: true` 契约声明（未改动任何安全/功能断言），并将 `s3Fix3Wiring.test.ts` 中无证明续接断言收紧为“无前缀证明必拒、带匹配前缀证明通过”。
2. 完整代理套件退出码为 1 仅因既有 `subagentSkills` 并发超时取消项；单独复跑 10/10 通过，未修改既有测试或放宽超时；第二阶段 V2 回归在长串行批跑中曾出现一次 jsdom 渲染时序偶发失败，单独复跑 101/101 通过且合并 197/197 与完整代理 2246 项中均通过。
3. 未运行会覆盖根目录发布产物的 `npm run build`，改用隔离输出目录生产打包并核对 `main.js`/`styles.css` 哈希未变；清理临时目录后全局 `npm run lint` 退出码 1（4 个既有 `output/*.mjs` 错误、7 个既有警告，与基线一致）。
4. 未联测真实 Obsidian 宿主、真实模型/网络、真实内置 BGE-small-zh-v1.5 推理与下载检测、真实服务端缓存命中/读量、真实费用与完整自动压缩；真实内置编码器独立工作线程已在 `src/services.ts` 声明 `isolated: true`，本地墙钟与延迟数字仅代表虚构合成夹具。
5. 所有新增证据与文档遵循脱敏要求；原始规格、原型、提示契约、验收表及第一至三阶段历史证据未改写。
