# S4-IMPL 命令、环境与证据记录

**环境**：macOS Darwin 27.2.0 arm64，Node v24.16.0，工作目录为当前隔离工作树。测试只使用虚构资料、临时目录与内存捕获传输；未连接真实模型、外网、真实 Obsidian 宿主或真实用户数据。

**统一说明**：临时测试和隔离打包目录均放在系统临时目录并在结束后清理；命令中的 `<tmp>` 指代随机临时目录。证据文件均位于 `docs/agent-memory-v2/s4-impl/evidence/`，已脱敏，不含本机路径或用户名。

## 一、先红后绿

| 步骤 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 红测 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4ToolContract.test.ts src/orchestration/memoryV2/tests/s4SearchOps.test.ts src/orchestration/memoryV2/tests/s4WriteOps.test.ts src/orchestration/memoryV2/tests/s4DeepOps.test.ts` | 退出码 1；实现前 4 个测试文件全部失败（工具契约占位报错、服务方法缺失、断言失败） | `evidence/s4-red-tests.log`、`evidence/s4-red-tests.exit` |
| 绿测（第四阶段全部） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4*.test.ts src/runtime/tests/s4MemoryProtocol.test.ts src/interaction/tests/memoryV2Preview.test.tsx` | 退出码 0；30 项通过，0 失败，0 跳过 | `evidence/s4-green-tests.log`、`evidence/s4-green-tests.exit` |

说明：红测阶段只包含最初四组服务与契约回归（12 项）；接线、协议、界面和补充断言测试在实现过程中追加并全部在同一轮实现内转绿并复跑，未将任何未通过项写成通过。

## 二、回归与静态检查

| 检查 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 第二至四阶段记忆 V2 及真实协议回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s3*.test.ts src/runtime/tests/s4MemoryProtocol.test.ts src/interaction/tests/memoryV2Preview.test.tsx` | 退出码 0；180 项通过 | `evidence/s4-memoryv2-regression.log`、`.exit` |
| 旧记忆管线与记忆界面回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/orchestration/tests/longTermMemory.test.ts src/interaction/tests/memory*.test.tsx` | 退出码 0；202 项通过 | `evidence/s4-old-memory-regression.log`、`.exit` |
| 通信层 | `TMPDIR=<tmp> node scripts/test-bundle.mjs communication`（等价 `npm run test:communication`） | 退出码 0；255 项通过 | `evidence/s4-communication.log`、`.exit` |
| 完整代理套件 | `TMPDIR=<tmp> npm run test:agent` | 退出码 1；2283 项中 2275 通过、0 失败、1 取消、7 跳过；唯一取消项为既有 `subagentSkills` 并发超时（10 秒），单独复跑 10/10 通过 | `evidence/s4-test-agent.log`、`.exit` |
| 全套 `npm test` | `TMPDIR=<tmp> npm test` | 退出码 1；2539 项中 2531 通过、0 失败、1 取消、7 跳过；同一既有 `subagentSkills` 取消项；脚本测试通过 | `evidence/s4-npm-test.log`、`.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 退出码 0 | `evidence/s4-tsc.log`、`.exit` |
| 第四阶段改动文件定向 ESLint | 对全部新增与修改文件运行 `npx eslint ...` | 退出码 0；0 错误 0 警告 | `evidence/s4-eslint-targeted.log`、`.exit` |
| 全局 lint | `npm run lint` | 退出码 1；4 个既有错误均在未跟踪 `output/scribe-conversation-dedup-2026-12-20/*.mjs`，7 个既有警告均在既有文件；本阶段改动文件 0 新增 | `evidence/s4-lint-global.log`、`.exit` |
| 界面样式检查 | `npm run check:ui` | 退出码 0 | `evidence/s4-check-ui.log`、`.exit` |
| 发布元数据检查 | `npm run check:release` | 退出码 0 | `evidence/s4-check-release.log`、`.exit` |
| 提示词离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 退出码 0；版本 2.0.0、12 环节、19 段正文、59 行为样例、28 拒绝样例；独立请求样例最大 2308 字节 | `evidence/s4-prompts.log`、`.exit` |
| 隔离生产打包 | `node scripts/memory-v2-s4/build-isolated.mjs` | 退出码 0；`isolated-build-ok bytes=10937694 outputs=1`，产物写入临时目录并清理，不覆盖根目录 `main.js`/`styles.css` | `evidence/s4-build-isolated.log`、`.exit` |
| 原发布产物未变 | `shasum -a 256 main.js styles.css` 与开始前对比 | 退出码 0；`main.js` `3861c8d5…`、`styles.css` `12ccf58f…` 与基线一致 | `evidence/s4-artifacts-after.sha`、`evidence/s4-artifacts-unchanged.log`、`.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s4/check-evidence.mjs` | 退出码 0；`sanitize check passed` | `evidence/s4-check-evidence.log`、`.exit` |

## 三、复跑约定

- 全部 S4 测试文件：`src/orchestration/memoryV2/tests/s4ToolContract.test.ts`、`s4SearchOps.test.ts`、`s4WriteOps.test.ts`、`s4DeepOps.test.ts`、`s4ToolWiring.test.ts`、`s4DeepWiring.test.ts`、`s4ReceiptWiring.test.ts`、`src/runtime/tests/s4MemoryProtocol.test.ts`、`src/interaction/tests/memoryV2Preview.test.tsx`。
- 局部测试打包器 `scripts/memory-v2-s3/run-tests.mjs` 只把测试打进系统临时目录，不修改 npm 脚本、根目录发布产物或历史证据。
- 本阶段没有运行会覆盖根目录 `main.js`/`styles.css` 的 `npm run build`；生产打包校验改由隔离脚本完成并核对原产物哈希未变。
- 真实模型与外网未联测：所有协议测试均替换传输为本地捕获，深度模型发送使用本地捕获响应与内存/临时用量账本，不代表真实服务端行为、真实缓存读量、真实费用或真实模型效果。

## 四、S4-FIX1 修复批次命令与证据（本轮）

**说明**：以下命令均在本隔离工作树执行；临时测试与打包目录放在系统临时目录并清理，证据文件位于 `docs/agent-memory-v2/s4-impl/evidence/fix1-*`，已脱敏。

**红测说明（如实记录，详见 `evidence/fix1-intermediate-red-failures.log`）**：原始 S4-IMPL 实现是未跟踪工作树文件，本轮修复开始前未另存独立基线快照，因此无法在修复完成后重放“原始实现红测”。实现迭代中真实触发了若干失败并修复，包括：编号+无关问题交集曾返回 unavailable 而非 empty（已改为交集判定）、并行深度面板结果因授权未随查询传递返回 stale（已随授权复核修复）、小窗口回执发送前复核因保存引用未更新导致正文不一致（已同步实际交付引用），以及测试夹具自身问题（错误工作区、未授权新任务等）在测试侧纠正。未伪造修复前红测日志；最终以新增 15 项回归与既有回归共同验收。

| 检查 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 本轮新增修复回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix1.test.ts src/orchestration/memoryV2/tests/s4Fix1Wiring.test.ts src/interaction/tests/memoryV2Fix1.test.tsx` | 退出码 0；15/15 通过（其中 s4Fix1 7、s4Fix1Wiring 6、界面 2，含硬上限直接/间接拒绝） | `evidence/fix1-fix1-tests.log`、`.exit` |
| 记忆 V2 与第四阶段全量局部回归（含早期界面与授权捕获） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*` | 退出码 0；206/206 通过（既有 191 项＋本轮新增 15 项；已补全原报告漏列的早期界面/授权测试） | `evidence/fix1-memoryv2-regression.log`、`.exit` |
| 保温重启＋子代理技能 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 退出码 0；34/34 通过（保温重启 24＋子代理技能 10） | `evidence/fix1-warming-skills.log`、`.exit` |
| 旧记忆与旧界面回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/orchestration/tests/longTermMemory.test.ts src/interaction/tests/memory*.test.tsx` | 退出码 0；202/202 通过 | `evidence/fix1-old-memory-regression.log`、`.exit` |
| 通信层 | `TMPDIR=<tmp> node scripts/test-bundle.mjs communication` | 退出码 0；255/255 通过 | `evidence/fix1-communication.log`、`.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 退出码 0 | `evidence/fix1-tsc.log`、`.exit` |
| 定向 ESLint（本轮改动文件） | `npx eslint src/orchestration/memoryV2 src/tools/memoryV2Tools.ts src/tools/toolWindow.ts src/tools/executor.ts src/services.ts src/orchestration/sessionController.ts src/orchestration/context/contextBuilder.ts src/orchestration/context/conversationHistory.ts src/orchestration/context/runSummary.ts src/orchestration/context/toolResultBudget.ts src/orchestration/semantic/sourceIndex.ts src/runtime/modelCoordinator.ts src/runtime/agentLoop.ts src/interaction/memory/MemoryV2WritePreview.tsx src/interaction/components/MemoryFeedbackRow.tsx src/interaction/components/ChatConversationBody.tsx src/interaction/tests/memoryV2Fix1.test.tsx` | 退出码 0；0 errors，6 条既有测试文件 `prefer-window-timers` warning（不在本轮新增文件） | `evidence/fix1-eslint-targeted.log`、`.exit` |
| 界面样式检查 | `npm run check:ui` | 退出码 0 | `evidence/fix1-check-ui.log`、`.exit` |
| 发布元数据检查 | `npm run check:release` | 退出码 0 | `evidence/fix1-check-release.log`、`.exit` |
| 提示词离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 退出码 0；版本 2.0.0、12 环节、19 段正文、59 行为样例、28 拒绝样例 | `evidence/fix1-prompts.log`、`.exit` |
| 隔离生产打包 | `node scripts/memory-v2-s4/build-isolated.mjs` | 退出码 0；`isolated-build-ok bytes=10975962 outputs=1`，不覆盖根产物 | `evidence/fix1-build-isolated.log`、`.exit` |
| 原发布产物未变 | `shasum -a 256 main.js styles.css` 并与既有记录比对 | 退出码 0；`main.js`/`styles.css` 哈希未变 | `evidence/fix1-artifacts-after.sha`、`fix1-artifacts-unchanged.log`、`.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s4/check-evidence.mjs` | 退出码 0；`sanitize check passed` | `evidence/fix1-check-evidence.log`、`.exit` |
| 完整代理套件 | `TMPDIR=<tmp> npm run test:agent` | 退出码 1；2297 项中 2289 通过、0 失败、1 取消、7 跳过；唯一取消为既有 `subagentSkills` 10 秒并发超时（基线同样存在） | `evidence/fix1-test-agent.log`、`.exit` |
| 全套 `npm test` | `TMPDIR=<tmp> npm test` | 退出码 1；脚本测试 78/78 通过；全部测试 2552 项中 2544 通过、0 失败、1 取消、7 跳过（同一既有 `subagentSkills` 并发超时） | `evidence/fix1-npm-test.log`、`.exit` |

**未测与限制**：真实 Obsidian 宿主、真实模型/外网、真实 BGE、真实服务端缓存与真实费用未测；完整 M 项未整项标为通过。原发布产物与既有前序证据均未覆盖。

## 五、S4-FIX2 修复批次命令与证据（本轮实测）

**说明**：以下命令均在本隔离工作树执行；临时测试与隔离打包目录放在系统临时目录并清理；证据位于 `docs/agent-memory-v2/s4-impl/evidence/fix2-*`，已去除本机路径与用户名。所有断言只使用虚构资料、隔离 SQLite、本地捕获传输与组件测试。

| 检查 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 修复前红测 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix2.test.ts src/orchestration/memoryV2/tests/s4Fix2Wiring.test.ts src/interaction/tests/memoryV2S4Fix2.test.tsx` | 退出码 1；`tests 14 / pass 0 / fail 14`（实现前固定在 11 组问题上的失败；后续追加的 W4～W7/UI3 未重放基线） | `evidence/fix2-red-tests.log`、`.exit` |
| 新增修复回归（含恢复的 S2 与迁移的 S4 UI） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix2.test.ts src/orchestration/memoryV2/tests/s4Fix2Wiring.test.ts src/interaction/tests/memoryV2S4Fix2.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx src/interaction/tests/memoryV2S4Ui.test.tsx` | 退出码 0；`tests 23 / pass 23 / fail 0` | `evidence/fix2-fix2-tests.log`、`.exit` |
| 记忆 V2/第四阶段/真实协议/界面合并回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*` | 退出码 0；`tests 227 / pass 227 / fail 0` | `evidence/fix2-memoryv2-regression.log`、`.exit` |
| 旧记忆与记忆界面回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/orchestration/tests/longTermMemory.test.ts src/interaction/tests/memory*.test.tsx` | 退出码 0；`tests 207 / pass 207 / fail 0` | `evidence/fix2-old-memory-regression.log`、`.exit` |
| 工具面/任务清单/检索回执/技能回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/toolSurface.test.ts src/runtime/tests/taskListRestart.test.ts src/runtime/tests/recallReplayRestart.test.ts src/runtime/tests/skillsRestart.test.ts` | 退出码 0；`tests 70 / pass 70 / fail 0` | `evidence/fix2-tool-regression.log`、`.exit` |
| 保温重启＋子代理技能 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 退出码 0；`tests 34 / pass 34 / fail 0`（含 subagentSkills 10/10） | `evidence/fix2-warming-skills.log`、`.exit` |
| 通信层 | `TMPDIR=<tmp> node scripts/test-bundle.mjs communication` | 退出码 0；`tests 255 / pass 255 / fail 0` | `evidence/fix2-communication.log`、`.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 退出码 0 | `evidence/fix2-tsc.log`、`.exit` |
| 改动文件定向 ESLint | `npx eslint <本轮改动与新增源文件>` | 退出码 0；0 错误 0 警告 | `evidence/fix2-eslint-targeted.log`、`.exit` |
| 界面样式检查 | `npm run check:ui` | 退出码 0 | `evidence/fix2-check-ui.log`、`.exit` |
| 发布元数据检查 | `npm run check:release` | 退出码 0 | `evidence/fix2-check-release.log`、`.exit` |
| 提示词离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 退出码 0；版本 2.0.0、59 行为样例、28 拒绝样例 | `evidence/fix2-prompts.log`、`.exit` |
| 隔离生产打包 | `node scripts/memory-v2-s4/build-isolated.mjs` | 退出码 0；`isolated-build-ok bytes=10996839 outputs=1`，不覆盖根产物 | `evidence/fix2-build-isolated.log`、`.exit` |
| 原发布产物未变 | `shasum -a 256 main.js styles.css` | 退出码 0；`main.js`/`styles.css` 与基线一致 | `evidence/fix2-artifacts-after.sha`、`fix2-artifacts-unchanged.log`、`.exit` |
| 全局 lint | `npm run lint` | 退出码 1；4 个既有错误在未跟踪 `output/scribe-conversation-dedup-2026-12-20/*.mjs`，7 个既有警告在既有文件；本轮改动文件 0 新增 | `evidence/fix2-lint-global.log`、`.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 退出码 1；`tests 2318 / pass 2310 / fail 0 / cancelled 1 / skipped 7`；唯一取消为既有 `subagentSkills` MCP 子代理 10 秒超时，单独复跑 10/10 通过 | `evidence/fix2-test-agent.log`、`.exit` |
| 全套 `npm test` | `TMPDIR=<tmp> npm test` | 退出码 1；脚本 78/78；全部 `tests 2573 / pass 2565 / fail 0 / cancelled 1 / skipped 7`（同一取消项） | `evidence/fix2-npm-test.log`、`.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s4/check-evidence.mjs` | 退出码 0；`sanitize check passed` | `evidence/fix2-check-evidence.log`、`.exit` |

**未测与限制**：未使用真实 Obsidian 宿主、真实模型/外网、真实 BGE、真实缓存命中或真实费用；未提前实施第五阶段及以后。为兼容既有工具面基线，普通模式在共享任务上下文存在时允许尚未进入声明窗口的标准共享待办工具执行（随后按原窗口事件声明）；合法延迟发现后允许 `call_tool` 执行已发现目标；既有测试输入有少量措辞调整以显式声明工具，`s4Fix1` 超时/暂停仍用 180ms 实际时钟，完整并发负载下存在抖动风险。S2 两项界面测试为完整重建而非原件原样。所有 M 项未整项标为通过。

## 六、S4-FIX3 修复批次命令与证据（本轮实测）

**说明**：以下命令均在本隔离工作树执行；临时测试与隔离打包目录放在系统临时目录并清理；证据位于 `docs/agent-memory-v2/s4-impl/evidence/fix3-*`，已去除本机路径与用户名。全部断言只使用虚构资料、隔离 SQLite、本地捕获传输与组件测试。未改写规格、提示词规范、契约、样例、校验、验收表、原型及前序阶段证据；10 个受保护文件与根发布产物起始哈希见 `evidence/fix3-start-protected.sha256`，结束哈希见 `evidence/fix3-protected-after.sha256`。

| 检查 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 修复前红测（原始 16 项） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix3.test.ts src/orchestration/memoryV2/tests/s4Fix3Wiring.test.ts src/interaction/tests/memoryV2S4Fix3Ui.test.tsx` | 退出码 1；`tests 16 / pass 0 / fail 16 / cancelled 0 / skipped 0` | `evidence/fix3-red-tests.log`、`.exit` |
| 新增专项绿测（当前 19 项） | 同三文件 | 退出码 0；`tests 19 / pass 19 / fail 0 / skipped 0`（后补的 4c、9、10 未重放修复前基线） | `evidence/fix3-green-tests.log`、`.exit` |
| 合并范围回归（S2～S4 服务/协议/界面） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*` | 退出码 0；`tests 246 / pass 246 / fail 0`（原 227 项＋本轮 19 项） | `evidence/fix3-memoryv2-regression.log`、`.exit` |
| 旧记忆与旧界面回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/orchestration/tests/longTermMemory.test.ts src/interaction/tests/memory*.test.tsx` | 退出码 0；`tests 209 / pass 209 / fail 0`（含本轮 2 项界面测试） | `evidence/fix3-old-memory-regression.log`、`.exit` |
| 工具面/任务清单/回执/技能回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/toolSurface.test.ts src/runtime/tests/taskListRestart.test.ts src/runtime/tests/recallReplayRestart.test.ts src/runtime/tests/skillsRestart.test.ts` | 退出码 0；`tests 70 / pass 70 / fail 0` | `evidence/fix3-tool-regression.log`、`.exit` |
| 保温重启＋子代理技能 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 退出码 0；`tests 34 / pass 34 / fail 0`（合计工具链回归 104/104） | `evidence/fix3-warming-skills.log`、`.exit` |
| 通信层 | `TMPDIR=<tmp> node scripts/test-bundle.mjs communication` | 退出码 0；`tests 255 / pass 255 / fail 0` | `evidence/fix3-communication.log`、`.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 退出码 0 | `evidence/fix3-tsc.log`、`.exit` |
| 改动文件定向 ESLint | `npx eslint <本轮改动与新增源文件/测试文件>` | 退出码 0；0 错误 0 警告 | `evidence/fix3-eslint-targeted.log`、`.exit` |
| 全局 lint | `npm run lint` | 退出码 1；4 个既有错误在未跟踪 `output/scribe-conversation-dedup-2026-12-20/*.mjs`，7 个既有警告在既有文件；本轮改动文件 0 新增 | `evidence/fix3-lint-global.log`、`.exit` |
| 界面样式检查 | `npm run check:ui` | 退出码 0 | `evidence/fix3-check-ui.log`、`.exit` |
| 发布元数据检查 | `npm run check:release` | 退出码 0 | `evidence/fix3-check-release.log`、`.exit` |
| 提示词离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 退出码 0；版本 2.0.0、12 环节、19 段正文、59 行为样例、28 拒绝样例 | `evidence/fix3-prompts.log`、`.exit` |
| 隔离生产打包 | `node scripts/memory-v2-s4/build-isolated.mjs` | 退出码 0；`isolated-build-ok bytes=11006424 outputs=1`，不覆盖根产物 | `evidence/fix3-build-isolated.log`、`.exit` |
| 原发布产物与 10 个受保护文件未变 | `shasum -a 256 main.js styles.css`；10 个规格/契约/验收表/原型/校验文件哈希对比 | 退出码 0；与开始前完全一致 | `evidence/fix3-artifacts-after.sha`、`evidence/fix3-protected-after.sha256`、`evidence/fix3-protected-unchanged.log`、`.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 退出码 1；`tests 2337 / pass 2329 / fail 0 / cancelled 1 / skipped 7`；唯一取消为既有 `subagentSkills` MCP 子代理 10 秒并发超时（单跑 10/10 通过） | `evidence/fix3-test-agent.log`、`.exit` |
| 全套 `npm test` | `TMPDIR=<tmp> npm test` | 退出码 1；脚本测试 78/78 通过；全部代码测试 `tests 2592 / pass 2583 / fail 0 / cancelled 2 / skipped 7`；取消为既有 `subagentSkills` 10 秒超时与高负载下 `subagentSession` 5 秒超时，单独复跑分别 10/10 与 18/18 通过 | `evidence/fix3-npm-test.log`、`.exit`、`fix3-subagent-session-single.log`、`.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s4/check-evidence.mjs` | 退出码 0；`sanitize check passed` | `evidence/fix3-check-evidence.log`、`.exit` |

**第三轮覆盖范围更正**  第三轮最初 16 项修复前测试全部失败，4c、9、10 在实现后追加。旧夹具直接预声明部分工具，不能据此推定真实发现与增量声明通过。第三次独立复审又发现八组缺口，第四轮补测结果见下节。

**未测与限制**：未使用真实 Obsidian 宿主、真实模型/外网、真实 BGE、真实服务端缓存或真实费用；真实签名协议只补 Anthropic Messages 本地捕获，未联测 Google/Vertex、Bedrock、pi-messages 服务端；完整 M 项未整项标为通过；未提前实施第五阶段及以后。


## 七、S4-FIX4 修复批次的独立副本复跑

所有命令在已经核验的独立副本根目录执行。使用已安装的依赖和本地测试传输，未访问真实用户资料。下列命令供 zsh 复跑，临时目录必须是本次新建的目录。构建在内存中完成，根目录原产物保持不变。

~~~zsh
export TMPDIR="$(mktemp -d "$PWD/.s4-fix4-XXXXXXXX")"
export npm_config_offline=true npm_config_cache="$TMPDIR/npm-cache"
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix4*.test.ts src/interaction/tests/memoryV2S4Fix4Ui.test.tsx
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/toolSurface.test.ts src/runtime/tests/{taskListRestart,receiptFoldRestart,recallReplayRestart,skillsRestart}.test.ts
node scripts/memory-v2-s3/run-tests.mjs src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts
node scripts/memory-v2-s3/run-tests.mjs src/runtime/tests/{toolWindowSession,toolWindowRestart,toolScheduling,requestRecord,streamPersistence}.test.ts
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/orchestration/tests/longTermMemory.test.ts src/interaction/tests/memory*.test.tsx
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/sessionController.test.ts
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/subagentSession.test.ts
node scripts/test-bundle.mjs communication
node_modules/.bin/tsc -noEmit -skipLibCheck
npm run check:ui
npm run check:release
node docs/agent-memory-v2/prompts/check.mjs
node scripts/memory-v2-s4/build-isolated.mjs
npm run test:agent
npm test
sed -n '4,$p' docs/agent-memory-v2/s4-impl/evidence/fix4-start-protected.sha256 | shasum -a 256 -c -
node scripts/memory-v2-s4/check-evidence.mjs
~~~

[逐次命令索引](evidence/fix4-commands.txt)列出本对话实际执行的测试、静态检查与构建命令，含定向 ESLint 的文件清单。每次运行对应同名前缀的 `.log` 和 `.exit`。各次命令先保留标准输出和错误输出，替换临时目录、本机路径和账户信息后写入证据。退出码取被测命令，不取脱敏过程。直接执行上述命令不会覆盖已有证据。

初始 15 项失败证据来自中断前的 `fix4-red-tests.log`。本次接手之后的失败、重跑与后续添加的正例分别说明在[报告第九节](README.md#s4-fix4)。失败记录属于当时的代码及测试版本，不能用当前工作树的结果替代。各套件有重复用例，计数不可相加。线上语义、实际签名验证、服务端计费和真实宿主仍未验证。原有全仓静态检查问题不计入定向检查通过范围。

### 完整套件并发对照

默认运行保留在 `evidence/fix4-npm-test.log`。另一次通过标准输入沿用仓库测试打包器的选集、构建参数与资源监测。只将相对导入调整到根目录，并为 Node 测试进程加上 `--test-concurrency=3`。下列命令生成 `evidence/fix4-full-c3.log` 中的运行结果。测试自身的超时和断言保持原值。

~~~zsh
set -o pipefail
node --test scripts/*.test.mjs && sed -e "s|from '\\./|from './scripts/|g" -e "s|'--test', \\.\\.\\.bundles|'--test', '--test-concurrency=3', ...bundles|" scripts/test-bundle.mjs | node --input-type=module - all
~~~

完整套件结果及各分组数字见[报告第 9.4 节](README.md#s4-fix4)。`fix4-verify-delivery.log` 对照默认和低并发两次运行中包含跳过和取消在内的 2,692 个用例名及各自出现次数。运行命令见[命令索引](evidence/fix4-commands.txt)的 `verify-delivery` 项。`fix4-lint-src-scripts.log` 记录了显式指定配置所忽略目录时的退出码 2，按配置重跑源码的结果单列在 `fix4-lint-src.log`。


<a id="s4-fix5"></a>

## 八、S4-FIX5 的隔离复跑

本批使用 Node.js v24.16.0 和已安装的依赖。所有命令在获准工作树根目录运行。临时目录和 npm 缓存放在副本内单独创建的目录中。网络调用只使用测试替身、本机传输或回环接收器。正式版本的产物不作覆盖。历史批次的临时目录约定不适用于本节。

[完整命令索引](evidence/fix5-commands.txt)包含环境设置、每次运行的原命令、计数及退出码。每条命令的输出和状态分别见 `evidence/fix5-<编号>.log` 与 `evidence/fix5-<编号>.exit`。写证据时将当前工作树、临时目录、主目录与用户名替换为占位符。执行结果取自被测命令，日志替换不改变退出码。没有把虚构凭据正文、用户聊天或真实路径作为诊断附件。

`red-session` 和 `red-service` 在本批第一处产品修改前运行。`red-extra` 和 `red-boundaries` 是新增边界的中途失败记录。最终代码复跑这些命令时会包含后加的用例，预期已修复的问题通过。没有回退副本重建历史失败。

在 zsh 中优先复跑专项和合并测试。以下命令可直接从独立副本根目录运行。

```zsh
export TMPDIR="$(mktemp -d "$PWD/.s4-fix5-XXXXXXXX")"
export npm_config_offline=true npm_config_cache="$TMPDIR/npm-cache"
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix5*.test.ts
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*
```

完整套件默认命令为 `npm test`，分别记录为 `npm-test` 和 `npm-repeat`。低并发对照沿用现有打包器，标准输入中仅适配相对导入位置及 Node 测试参数 `--test-concurrency=3`。没有改仓库脚本、用例选择、断言或超时时限。各次结果与未测边界见[阶段报告第十节](README.md#s4-fix5)。受保护文件沿用第四轮保留的十项相对路径摘要，批次开始及结束均另行核对。


<a id="s4-fix6"></a>

## 九、S4-FIX6 的隔离复跑

本批使用 Node.js v24.16.0 和已安装依赖。所有命令都在获准副本根目录用 zsh 执行，临时文件和 npm 缓存限定在新建的副本内目录。未安装软件或启动真实模型。输出替换工作目录、临时目录、主目录和用户名，保留原始测试名称、实测结果与退出码。每次执行的完整命令和计数见[复跑索引](evidence/fix6-commands.txt)。

```zsh
export TMPDIR="$(mktemp -d "$PWD/.s4-fix6-XXXXXXXX")"
export npm_config_offline=true npm_config_cache="$TMPDIR/npm-cache"
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix6*.test.ts
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*
```

- 修复前的两次实测分别是 `red`、`red-matrix`。`trial`、`green-1` 和 `red-context` 来自中间版本。没有把新增的后四项当成起始版本运行记录。命令相同但测试范围按当时文件内容计，当前复跑应执行全部 26 项。
- `receipts` 记录 9 条正例的实际字段和 16 条保密材料的拒绝结果。原始指令限制测试断言四次请求均拒绝，不输出原始内容。模拟接收端只从深度请求入包卡片中取事实，测试从下一次主模型请求取回执，按来源编号、版本、全文和数量逐项比对。
- 完整套件以默认命令 `npm test` 和限制三个文件并发的同一脚本分别执行。后者从标准输入运行打包器，调整相对导入位置和 `--test-concurrency=3`。保留全部测试及原超时设置，仓库测试脚本未改。
- 每条记录对应 `evidence/fix6-<编号>.log` 与 `evidence/fix6-<编号>.exit`。第十一节列出[结果及未测范围](README.md#s4-fix6)，原始证据与历次失败均保留。
