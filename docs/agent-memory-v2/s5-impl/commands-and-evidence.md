# S5-IMPL 命令与实测证据

> 全部命令在唯一工作目录（本工作树根）内执行；测试只用虚构隔离资料与本机模拟接收方，未调用真实模型、未读取真实会话、未执行真实迁移。`<tmp>` 为本次隔离临时目录（`/tmp/s5-tests`，已创建），产物不覆盖根发布产物与前序证据。退出码归档于同名 `.exitcode` 文件。

## 一、红绿测试

| 阶段 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 红测（门控后台处理） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Background.test.ts src/orchestration/memoryV2/tests/s5BackgroundWiring.test.ts src/orchestration/memoryV2/tests/s5LegacyImport.test.ts` | 退出码 1；`tests 23 / pass 13 / fail 10`。红测通过临时门控（`notifyCommitted`/`drain`/`enqueueHistory`/`enqueueConsolidation` 提前返回）模拟接线缺失，9 项后台处理断言失败；随后恢复实现 | `evidence/s5-red-tests.log`、`.exitcode` |
| 绿测（本阶段全部） | 同上 | 退出码 0；`tests 23 / pass 23 / fail 0` | `evidence/s5-green-tests.log`、`.exitcode` |

红测原始失败输出含断言差异（`0 !== 1`、`ok(isolated)`  falsy 等），已脱敏临时打包路径（`<tmp-bundle>`）。

## 二、前序回归与专项

| 范围 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 记忆 V2 全量（含本阶段 23 项＋前序 289 项） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts` | 退出码 0；`tests 310 / pass 310 / fail 0` | `evidence/s5-memoryv2-regression.log`、`.exitcode` |
| 旧记忆管线＋第四阶段协议/界面 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/runtime/tests/s4MemoryProtocol.test.ts src/interaction/tests/memoryV2Preview.test.tsx` | 退出码 0；`tests 174 / pass 174 / fail 0` | `evidence/s5-legacy-protocol-regression.log`、`.exitcode` |
| 通信层 | `TMPDIR=<tmp> node scripts/test-bundle.mjs communication` | 退出码 0；`tests 255 / pass 255 / fail 0` | `evidence/s5-communication.log`、`.exitcode` |
| 提示词离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 退出码 0；版本 2.0.0，12 环节，19 段正文，59 行为样例＋28 拒绝样例 | `evidence/s5-prompt-check.log`、`.exitcode` |
| 完整代理套件 | `TMPDIR=<tmp> npm run test:agent` | 退出码 1；`tests 2447 / pass 2439 / fail 0 / cancelled 1 / skipped 7`；唯一取消为既有 `subagentSkills` MCP 子代理 10 秒并发超时，单独复跑 10/10 通过（`evidence/s5-subagent-skills-rerun.log`） | `evidence/s5-test-agent.log`、`.exitcode` |
| 全套 `npm test` | `TMPDIR=<tmp> npm test` | 退出码 1；脚本测试 78/78 通过；全部 `tests 2704 / pass 2696 / fail 0 / cancelled 1 / skipped 7`（同一既有 `subagentSkills` 并发超时） | `evidence/s5-npm-test.log`、`.exitcode` |

## 三、静态、界面、打包与脱敏

| 检查 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 退出码 0 | 本文件记录 |
| 定向 ESLint（本阶段新增＋修改文件） | `npx eslint <本阶段文件>` | 退出码 0；0 错误 0 警告 | 本文件记录 |
| 全局 ESLint | `npx eslint .` | 退出码 1；4 个既有错误均在未跟踪 `output/scribe-conversation-dedup-2026-12-20/*.mjs`，7 个既有警告在既有文件；本阶段 0 新增（与基线一致） | `evidence/s5-lint-global.log`、`.exitcode` |
| 界面检查 | `npm run check:ui` | 退出码 0 | `evidence/s5-check-ui.log`、`.exitcode` |
| 发布检查 | `npm run check:release` | 退出码 0；1.2.5 元数据通过 | `evidence/s5-check-release.log`、`.exitcode` |
| 隔离生产打包 | `TMPDIR=<tmp> node scripts/memory-v2-s5/build-isolated.mjs` | 退出码 0；`isolated-build-ok bytes=11081311 outputs=1`，产物写临时目录不覆盖根 `main.js` | `evidence/s5-isolated-build.log`、`.exitcode` |
| 证据脱敏检查 | `node scripts/memory-v2-s5/check-evidence.mjs` | 退出码 0；`sanitize check passed` | 本文件记录 |
| 根产物哈希 | `shasum -a 256 main.js styles.css` | `main.js` 未改动（git 干净）；`styles.css` 为原有用户改动（mtime Dec 23，早于本次会话），本阶段未触碰 | `evidence/s5-root-artifact-hashes.txt` |

## 四、运行环境

见 `evidence/s5-environment.txt`：node v24.16.0，Darwin arm64，esbuild 0.25.5，typescript 5.9.3，基线提交 477d4614，默认运行模式 legacy。

## 五、基线勘误与并发波动

- 第四阶段报告第 420 行称“四种输入”，实际为五种；本轮仅在此注明，不改写历史报告。
- 上轮独立合并回归 335/335、工具与保温 112/112；低并发完整套件 2674 通过、7 跳过；默认并发出现向量状态超时与子任务超时取消，单独复跑均通过。本轮完整代理套件结果与波动见 `evidence/s5-test-agent.log`。
---

## S5-FIX1 命令与实测证据（2026-12-24）

> 全部命令在唯一工作目录内执行；`<tmp>` 为本批隔离临时目录（已清理），产物不覆盖根发布产物与前序证据。退出码归档于 `evidence/fix1/*.exitcode`。子进程中断场景由真实引擎执行到中断点后退出，父进程以全新服务实例重开数据库恢复。

### 一、先红后绿（真实产品入口，非门控制造失败）

| 阶段 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 红测（修复前真实现状） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix1Background.test.ts src/orchestration/memoryV2/tests/s5Fix1Auth.test.ts src/orchestration/memoryV2/tests/s5Fix1Consolidate.test.ts src/orchestration/memoryV2/tests/s5Fix1Legacy.test.ts src/orchestration/memoryV2/tests/s5Fix1Recovery.test.ts src/orchestration/memoryV2/tests/s5Fix1Wiring.test.ts` | 退出码 1；`tests 69 / pass 10 / fail 59` | `evidence/fix1/s5fix1-red-tests.log`、`.exitcode` |
| 绿测（修复后同输入） | 同上 | 退出码 0；`tests 69 / pass 69 / fail 0` | `evidence/fix1/s5fix1-green-tests.log`、`.exitcode` |

红测原始失败含真实断言差异（如 `0 !== 1` 来源核验禁止后仍提取、`0 !== 2` 落盘事件未自动驱动、`1 !== 2` 并发重复派发、`actual 'active' / expected 'conflict'` 冲突旧项未隔离、`Missing expected rejection` 预览后改写仍生效等），已脱敏临时打包路径。

### 二、前序回归与专项

| 范围 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 记忆 V2 全量（前序 310＋本批 69＝379） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts` | 退出码 0；`tests 379 / pass 379 / fail 0`（最终复跑）。高负载并发下曾出现既有 `S3-FIX2 6` 向量计时波动 378/379，单独复跑 14/14 通过 | `evidence/fix1/s5fix1-memoryv2-regression.log`、`s5fix1-timing-rerun.log` |
| 向量计时专项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3Fix2.test.ts src/orchestration/memoryV2/tests/s3Latency.test.ts src/orchestration/memoryV2/tests/s3Fix1.test.ts` | 退出码 0；`tests 14 / pass 14` | `evidence/fix1/s5fix1-timing-rerun.log`、`.exitcode` |
| 旧记忆管线＋协议/界面＋旧导入 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/runtime/tests/s4MemoryProtocol.test.ts src/interaction/tests/memoryV2Preview.test.tsx src/orchestration/memoryV2/tests/s5Fix1Legacy.test.ts src/orchestration/memoryV2/tests/s5LegacyImport.test.ts` | 退出码 0；`tests 192 / pass 192` | `evidence/fix1/s5fix1-legacy-regression.log`、`.exitcode` |
| 通信层 | `TMPDIR=<tmp> node scripts/test-bundle.mjs communication` | 退出码 0；`tests 255 / pass 255` | `evidence/fix1/s5fix1-communication.log`、`.exitcode` |
| 提示词离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 退出码 0；2.0.0，12 环节，19 段正文，59+28 样例 | `evidence/fix1/s5fix1-prompt-check.log`、`.exitcode` |
| 定向授权/用量/会话回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryV2Capture.test.ts src/orchestration/tests/usageStats.test.ts src/orchestration/tests/usageLedger.test.ts src/orchestration/tests/sessionController.test.ts src/interaction/tests/usageChart.test.ts src/interaction/tests/usagePopover.test.ts src/interaction/tests/usageSettings.test.tsx` | 退出码 0；`tests 163 / pass 161 / skipped 2 / fail 0` | `evidence/fix1/s5fix1-targeted-regression.log`、`.exitcode` |
| 完整代理套件 | `TMPDIR=<tmp> npm run test:agent` | 退出码 1；`tests 2518 / pass 2508 / fail 2 / cancelled 1 / skipped 7`；2 项失败为既有向量并发计时波动（`S3-FIX2 6`、`S3-LATENCY 1`），1 项取消为既有子代理 MCP 10 秒超时，单独复跑均通过；本批新增 69 项全部通过 | `evidence/fix1/s5fix1-agent-suite.log`、`s5fix1-timing-rerun.log`、`s5fix1-subagent-skills-rerun.log` |
| 脚本测试 | `TMPDIR=<tmp> node --test scripts/*.test.mjs` | 退出码 0；`tests 78 / pass 78` | `evidence/fix1/s5fix1-scripts-tests.log`、`.exitcode` |

### 三、静态、界面、打包与脱敏

| 检查 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 退出码 0 | 本文件记录 |
| 定向 ESLint（本批新增＋修改文件） | `npx eslint <本批文件>` | 退出码 0；0 错误 0 警告 | `evidence/fix1/s5fix1-lint-targeted.log`、`.exitcode` |
| 全局 ESLint | `npx eslint .` | 退出码 1；4 个既有 `output/` 错误、7 个既有警告，与基线一致，本批 0 新增 | `evidence/fix1/s5fix1-lint-global.log`、`.exitcode` |
| 界面检查 | `npm run check:ui` | 退出码 0 | `evidence/fix1/s5fix1-check-ui.log`、`.exitcode` |
| 发布检查 | `npm run check:release` | 退出码 0；1.2.5 元数据通过 | `evidence/fix1/s5fix1-check-release.log`、`.exitcode` |
| 隔离生产打包 | `TMPDIR=<tmp> node scripts/memory-v2-s5/build-isolated.mjs` | 退出码 0；`isolated-build-ok bytes=11118636 outputs=1`，不覆盖根 `main.js` | `evidence/fix1/s5fix1-isolated-build.log`、`.exitcode` |
| 证据脱敏检查 | `node scripts/memory-v2-s5/check-evidence.mjs` | 退出码 0；`sanitize check passed` | 本文件记录 |
| 根产物哈希 | `shasum -a 256 main.js styles.css` | `main.js` 未改动（git 干净）；`styles.css` 为原有用户改动本批未触碰 | `evidence/fix1/s5fix1-root-artifact-hashes.txt` |

### 四、运行环境

见 `evidence/fix1/s5fix1-environment.txt`：node v24.16.0，Darwin arm64，esbuild 0.25.5，typescript 5.9.3，基线提交 477d4614，默认运行模式 legacy。

### 五、数量勘误

- S5-IMPL 红测实为 10 项失败（原报告文字写 9）；前序 V2 测试实为 287（原报告写 289），287+23=310。
- 本批新增 69 项，记忆 V2 全量 379 项；完整清单以本批绿测与全量回归日志为准。
- 默认并发波动（向量计时、子代理 MCP 超时）不计为本批新增功能失败，单独复跑通过；退出码非零的套件不记为完整通过。

---

## S5-FIX2 命令与实测证据（2026-12-24，中断恢复接续）

> 全部命令在唯一工作目录内执行；`<tmp>` 为本批隔离临时目录（已清理），产物不覆盖根发布产物与前序证据。退出码归档于 `evidence/fix2/*.exitcode`。子进程中断场景由真实引擎执行到中断点后退出，父进程以全新服务实例重开数据库恢复。X01 经真实模型协议适配器接本机虚构 HTTP 接收方。该测试手工追加事件、主动处理队列并按请求标识去重写入账本。它不能验证生产自动调度及计量。此前误称日志存在账本 14 对 7 的断言，现已按原日志更正。

### 一、先红后绿（真实产品入口，非门控制造失败）

| 阶段 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 红测（修复前真实现状） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix2*.test.ts` | 退出码 1；`tests 78 / pass 6 / fail 72`。接续时在修复前现状再次复跑，逐项名称与通过状态与归档完全一致后才开始改实现 | `evidence/fix2/s5fix2-red-tests.log`、`.exitcode` |
| 绿测（修复后同输入） | 同上 | 退出码 0；`tests 78 / pass 78 / fail 0` | `evidence/fix2/s5fix2-green-tests.log`、`.exitcode` |

红测原始失败含真实断言差异（如 `1 !== 0` 引用候选生效、`0 !== 1` 落盘事件丢失、`actual 'success' / expected 'failed'` 协议错误整包未拒、X01 输出限制实际为 undefined、期望 1500（原日志第 1273～1291 行）、`Missing expected rejection` 预览后改写仍导入等），已脱敏临时打包路径为 `<tmp-bundle>`。部分用例红测失败源于测试装置缺陷（window 垫片/上下文/范围/引文/选项/断言写法），本批仅纠正装置使断言可真实复现，详见逐组证据「红测诚实性说明」。

### 二、前序回归与专项

| 范围 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 记忆 V2 全量（前序 379＋本批 78＝457） | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts` | 退出码 0；`tests 457 / pass 457 / fail 0`（最终复跑）；S5-FIX1 既有 69 项全数通过。排空改串行承诺链后 I02/I03 高负载稳定通过；既有 `S3-FIX2 6` 向量计时单独复跑 14/14 | `evidence/fix2/s5fix2-memoryv2-regression.log`、`.exitcode`、`s5fix2-timing-rerun.log` |
| 向量计时专项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix2Index.test.ts` | 退出码 0；`tests 4 / pass 4` | `evidence/fix2/s5fix2-index-rerun.log`、`.exitcode` |
| 旧记忆管线＋协议/界面＋旧导入 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/runtime/tests/s4MemoryProtocol.test.ts src/interaction/tests/memoryV2Preview.test.tsx src/orchestration/memoryV2/tests/s5Fix1Legacy.test.ts src/orchestration/memoryV2/tests/s5LegacyImport.test.ts` | 退出码 0；`tests 192 / pass 192` | `evidence/fix2/s5fix2-legacy-regression.log`、`.exitcode` |
| 通信层 | `TMPDIR=<tmp> node scripts/test-bundle.mjs communication` | 退出码 0；`tests 255 / pass 255` | `evidence/fix2/s5fix2-communication.log`、`.exitcode` |
| 提示词离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 退出码 0；2.0.0，12 环节，19 段正文，59+28 样例 | `evidence/fix2/s5fix2-prompt-check.log`、`.exitcode` |
| 定向授权/用量/会话回归 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryV2Capture.test.ts src/orchestration/tests/usageStats.test.ts src/orchestration/tests/usageLedger.test.ts src/orchestration/tests/sessionController.test.ts src/interaction/tests/usageChart.test.ts src/interaction/tests/usagePopover.test.ts src/interaction/tests/usageSettings.test.tsx` | 退出码 0；`tests 163 / pass 161 / skipped 2 / fail 0` | `evidence/fix2/s5fix2-targeted-regression.log`、`.exitcode` |
| X01 适配器与手工计量装置 | `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix2Wiring.test.ts` | 退出码 0；实际通信 7 次，序列化体积 2301/2204/2322/1863/2590/1863/2590 字节；月账本 7、日额度 7、月额度 7；记录 0→2 | `evidence/fix2/s5fix2-wire-evidence.log`、`.exitcode` |

### 三、静态、打包与脱敏

| 检查 | 命令 | 结果 | 证据 |
|---|---|---|---|
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 退出码 0；0 错误 | `evidence/fix2/s5fix2-typecheck.log`、`.exitcode` |
| 定向 ESLint（本批改动文件） | `npx eslint <本批文件>` | 退出码 0；0 错误 0 警告 | `evidence/fix2/s5fix2-lint-targeted.log`、`.exitcode` |
| 隔离生产打包 | `TMPDIR=<tmp> node scripts/memory-v2-s5/build-isolated.mjs` | 退出码 0；`isolated-build-ok bytes=11136143 outputs=1`，不覆盖根 `main.js` | `evidence/fix2/s5fix2-isolated-build.log`、`.exitcode` |
| 证据脱敏检查 | `node scripts/memory-v2-s5/check-evidence.mjs` | 退出码 0；`sanitize check passed` | 本文件记录 |
| 根产物哈希 | `shasum -a 256 main.js styles.css` | `main.js` 未改动（git 干净）；`styles.css` 为原有用户改动本批未触碰 | `evidence/fix2/s5fix2-root-artifact-hashes.txt` |

### 四、数量与诚实性勘误

- 本批新增 78 项，记忆 V2 全量 457 项（前序 379＋本批 78）；完整清单以本批绿测与全量回归日志为准。
- 红测 72 项失败中含部分测试装置缺陷导致的失败（E05/F02/I02/L01/R05/R06/W01/W05/X01），本批仅纠正装置使断言可真实复现，未削弱产品断言、未放宽时限。E05 和 F02 最初缺少窗口环境，R06 最初传入了错误的数据库选项。没有留存装置修订后、产品修复前的对应重跑，不能据此证实同输入产品失败。
- I02/I03 高负载波动经排空串行承诺链修复后稳定通过；既有 `S3-FIX2 6` 向量计时波动单独复跑通过，不计为本批新增功能失败；退出码非零的套件不记为完整通过。
- 本批另纠正两处测试装置：X01 账本异步写入改为读取前等待落盘（`Promise.all`）；S5-FIX1-12 整理调用选择器按 `DREAM_SYSTEM_PROMPT` 精确选取（自动主题维护使调用顺序不定）。断言意图均不变。
- 逐组关键前后状态与收发见 `evidence/fix2/s5fix2-group-evidence.md`。

## S5-FIX3　后台处理分工的命令与证据

按[运行清单](./evidence/fix3/core-commands.md)在隔离副本用 zsh 执行。每份 `core-*.log` 配有同名 `.exit`。修复前后问题及检测装置修订见[逐组记录](./evidence/fix3/core-evidence.md)。原始历史失败和非零退出码均保留。

| 对照 | 证据前缀 | 说明 |
|---|---|---|
| 主要专项 | `core-red`、`core-final-green` | 同名 59 项。14 通过、45 失败变为 59 通过 |
| 追加场景 | `core-extra-red`、`core-boundary-red`、`core-conflict-red`、`core-tool-red`、`core-extras` | 新增 7+4+1+1 项。分次日志包含已有对照，最终 13 项通过 |
| 生产入口 | `core-wire-red`、`core-red`、`core-wire-journal`、`core-wire-journal2`、`core-wire-panel`、`core-final-green` | 记录最初模型名差异、正式字节边界、书稿装置修订和管理组件核验 |
| 组合回归 | `core-final-regression`、`core-compare` | 211 项含 72 项。按测试名及重复次数核对主要前后清单与前序阶段每次 259 项 |
| 前序与相关回归 | `core-foundation`、`core-previous`、`core-previous-repeat`、`core-previous-debounce`、`core-previous-groups`、`core-timing`、`core-communication`、`core-usage` | 默认并发非零结果保留，分组运行只改变每次交给原运行器的文件数 |
| 其他 | `core-final-types`、`core-final-lint`、`core-prompts`、`core-sanitize` | 类型、定向代码规则、离线契约与阶段证据脱敏 |

完整仓库、默认与低并发全库对比和隔离生产构建按分工由协调方独立执行。本分工中的 211 项没有包含并行修改的旧库导入路径，也没有将整仓或整阶段标为通过。

## S5-FIX3 集成补充

事件组和导入组的复跑顺序见[事件与旧库](./evidence/fix3/import-and-events.md)。完整运行、隔离构建、并发对照与静态检查见[阶段报告](./README.md)末节。原始指令和退出码分别记在各 `evidence/fix3/all-*.log` 文件开头和末行，保护文件对照只列核验结果。保留失败及中间日志。独立的本地临时库用完清理。

## S5-FIX4

本轮完整命令、每次执行的退出码、测试计数及日志链接见[运行清单](./evidence/fix4/s5-commands.md)。按 A 至 E 追溯产品行为和装置校正见[分组证据](./evidence/fix4/s5-evidence.md)。运行目录为已核验副本根，临时库、编译缓存和完整构建目录均使用副本内的独立临时目录。使用现有依赖，离线运行。

| 目的 | 本轮证据，均在 `evidence/fix4/` 下 |
|---|---|
| 改产品前复现与扩展 | `s5-red-initial.log`、`s5-red.log` |
| 首批修复、保留回归及新增边界 | `s5-recovery-1.log`、`s5-maintenance-*.log`、`s5-admission-*.log`、`s5-memory-1.log`、`s5-boundaries-before.log`、`s5-previous-1.log` |
| 技能装置修正与实证复验 | `s5-proof-before.log`、`s5-proof-fixture.log`、`s5-proof-red.log`、`s5-proof-after.log`、`s5-memory-2.log`、`s5-evidence-before.log`、`s5-evidence-after.log` |
| 同一清单、全量回归和通信计量 | `s5-green.log`、`s5-fix3.log`、`s5-compat.log`、`s5-memory-final.log`、`s5-all-three.log`、`s5-compare.log` |
| 提示词、类型、定向及全局静态检查 | `s5-prompts.log`、`s5-types-final.log`、`s5-static-final.log`、`s5-lint-all.log` |
| 生产打包、完整隔离构建、文件摘要与脱敏 | `s5-build-isolated.log`、`s5-build-full.log`、`s5-before-build.log`、`s5-after-build.log`、`s5-protected.log`、`s5-sanitize.log` |

合并检查使用上一轮的三文件并发方式，仅在管道传给 Node 的运行器文本上增加并发选项和修正相对导入。仓库内启动器、测试选择、时限和既有断言未改。计数程序按名称及出现次数对照上轮 545 项记忆套件、3,017 项全库套件和本轮 95 项专项，另解析连续与错开场景每次请求、生产月账本和日月额度。使用 `s5-commands.md` 中的第一个环境段再执行所需条目即可复跑当前版本。测试清单和历史通信比较使用已有归档日志。


### S5-FIX4 协调对话补测

下列日志位于 `evidence/fix4/`。首行或首段保留完整复跑命令，末尾记录退出码。使用工作副本内独立临时路径及离线 npm。仅对三文件并发运行器使用管道传参，不改变仓库测试入口、计时阈值和测试列表。

| 日志 | 检查和结果 |
|---|---|
| `verify-default.log`、`verify-default-2.log` | 两次 `npm test` 退出码均为 1，第二次只剩冷检索延时和子任务超时。自动调度从两项失败到三项通过 |
| `verify-wiring.log`、`verify-types.log` | 自动调度、检索计时和子任务工具 14 项通过，定向静态和全量类型检查均通过 |
| `verify-memory.log`、`verify-low.log` | 三文件并发记忆全量 640 项通过，整库 3105 通过、7 跳过 |
| `verify-compare.log` | 名称及重复次数比对通过，前后四份全库清单每份 3112 项 |


## 第六轮修复

[修前和修后日志](evidence/fix6/README.md)的首行给出复跑命令，末行记录退出码。

第七轮按获准材料的任务顺序核对反证，覆盖后续撤销、更正、归属和独立对象。[复现、修复与回归](evidence/fix7/README.md)记录了 364 项专项及 78 加 1048 项扩大回归。

[第八轮复核证据](evidence/fix8/README.md)包括超长反证、撤回和临时范围、不同报告排序及已有卡片再次整理。

[第九轮复现与回归](evidence/fix9/README.md)涵盖分条限制和关闭后的无效索引作业。
