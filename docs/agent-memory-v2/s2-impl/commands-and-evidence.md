# S2-IMPL 实测命令、退出码与脱敏证据

**环境**：macOS Darwin 27.2.0，Node.js v24.16.0，项目 `scribe-ai` 1.2.5。所有测试均使用仓库内虚构隔离夹具或系统临时目录中的虚构笔记库，无真实模型、无网络请求、无真实 Obsidian 宿主、无真实用户数据或密钥。工作区路径与系统临时路径在公开证据中统一替换为 `<repo>`、`<home>`、`<tmp>`。

## 〇、S2-FIX6 直接来源失效后常驻资格及证据保留修复与复验（2026-12-23，当前结论）

独立复审确认 S2-FIX5 后，直接来源被屏蔽、排除或事件原话变化后的常驻资格判定及证据保留仍有一组实质问题：常驻资格遗漏条目自身核验状态与直接来源有效性；手工版本编辑及仅改标题的保存会替换证据来源并在后续复核时解除屏蔽；预览到提交之间屏蔽或排除来源仍可能写入新版本。本批先在当前工作目录隔离夹具中新增 7 项失败回归并归档红测，再修复数据层与真实表单并归档绿测。**此前各批“问题均已修复”的表述继续作为历史记录，不代表真实权限与数据边界整体通过**；以下自动化通过只代表本阶段虚构隔离回归通过，不将任何 M 项标为整项通过。

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---:|---|---|
| S2-FIX6 新增失败回归（修复前红测，本轮归档） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/s2Fix6.test.ts src/interaction/tests/memoryV2Fix6.test.tsx` | 1 | `tests 7 / pass 0 / fail 7 / cancelled 0 / skipped 0`；7 项全部失败，覆盖手工条目屏蔽后常驻/复核复活、已验证经验屏蔽唯一回执后仅改标题换手工源复活、来源排除/屏蔽/原话变化常驻放行、预览后撤权提交放行及真实表单复现 | `evidence/s2-fix6-red-tests.log`、`evidence/s2-fix6-red-tests.exit` |
| S2-FIX6 新增回归（修复后绿测） | 同上命令 | 0 | `tests 7 / pass 7 / fail 0 / cancelled 0 / skipped 0` | `evidence/s2-fix6-green-tests.log`、`evidence/s2-fix6-green-tests.exit` |
| S2 阶段全部 V2 测试（通配符完整收集全部 24 个测试文件） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 101 / pass 101 / fail 0 / cancelled 0 / skipped 0`；包含此前 94 项与本轮 `s2Fix6.test.ts`/`memoryV2Fix6.test.tsx` 7 项 | `evidence/s2-fix6-v2-suite.log`、`evidence/s2-fix6-v2-suite.exit` |
| 合并 V2、既有重启与超时测试 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/interaction/tests/memoryV2*.test.ts* src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 135 / pass 135 / fail 0 / cancelled 0 / skipped 0`（101 + 24 + 10） | `evidence/s2-fix6-merged-tests.log`、`evidence/s2-fix6-merged-tests.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s2-fix6-regression.log`、`evidence/s2-fix6-regression.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s2-fix6-semantic.log`、`evidence/s2-fix6-semantic.exit` |
| 通信层套件 | `TMPDIR=<tmp> npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s2-fix6-communication.log`、`evidence/s2-fix6-communication.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s2-fix6-tsc.log`、`evidence/s2-fix6-tsc.exit` |
| 修改文件定向 ESLint | `npx eslint src/orchestration/memoryV2 src/interaction/memoryV2 src/interaction/MemoryManager.tsx src/interaction/memory/memoryCommon.ts src/orchestration/sessionController.ts src/services.ts src/orchestration/semantic/service.ts src/main.ts src/interaction/App.tsx src/interaction/tests/memoryV2*.test.ts*` | 0 | `0 errors / 6 warnings`（全部为既有测试文件 `setTimeout` 兼容提示，本轮修改与新增文件无错误无告警） | `evidence/s2-fix6-eslint.log`、`evidence/s2-fix6-eslint.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（打印工作树相对基线的文件级差异） | `evidence/s2-fix6-check-ui.log`、`evidence/s2-fix6-check-ui.exit` |
| 提示词与接口样例离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 59 行为样例、28 拒绝样例通过（未调用模型，未测试产品运行时） | `evidence/s2-fix6-check-prompts.log`、`evidence/s2-fix6-check-prompts.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 1 | `tests 2192 / pass 2184 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，无失败项；已包含本轮 7 项新回归 | `evidence/s2-fix6-test-agent.log`、`evidence/s2-fix6-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0` | `evidence/s2-fix6-subagent-skills.log`、`evidence/s2-fix6-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s2/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s2-fix6-sanitize.log`、`evidence/s2-fix6-sanitize.exit` |

说明：
1. 本轮红测 `evidence/s2-fix6-red-tests.log` 与 `.exit` 确为修复前先运行新增回归的真实归档（7 项全部失败）；修复后另跑新增回归 7 项全绿，并复跑阶段 V2 套件 101 项、合并测试 135 项、旧回归 162 项、通信层 255 项、原话/索引 15 项与完整代理套件 2192 项。
2. 本轮阶段命令使用通配符完整收集 24 个 V2 测试文件（此前 22 个 + 新增 `s2Fix6.test.ts` 与 `memoryV2Fix6.test.tsx`），结果 101/101；完整保留此前各轮日志与证据。
3. 本轮未复跑项及原因：`npm run build` 会覆盖工作树原有 `main.js`/`styles.css` 等发布产物，按保留用户原有产物约束未运行；全局 `npm run lint` 未运行（历史错误均位于原有未跟踪 `output/*.mjs`，与本批无关；本批仅运行修改文件定向 ESLint）；`npm test` 汇总脚本未单独重跑（完整代理套件、通信层套件与脚本测试部分未改）。未启动真实 Obsidian、真实模型、网络、真实签名目录或钥匙串；真实宿主截图、真实模型联测、缓存命中、多进程并发与阶段 3～7 未测。全部测试、检查命令均已结束，临时资料已清理，未执行 Git 写操作。证据中的系统临时路径已替换为 `<tmp>`，工作区路径替换为 `<repo>`。

## 〇-历史、S2-FIX5 复审两组问题修复与复验（历史记录，结论已按 S2-FIX6 更新）

独立复审确认 S2-FIX4 后仍有两组问题：迟到的关联操作可引用更正后的旧版本或不存在的版本并影响当前版本（依赖核验与失效传播未绑定当前版本）；编辑表单可在依赖已清除时绕过常驻前提给记录新增常驻并显示错误预览。本批先在当前工作目录隔离夹具中新增 8 项失败回归并归档红测，再修复并归档绿测。**此前各批“问题均已修复”的表述继续作为历史记录，不代表真实权限与数据边界整体通过**；以下自动化通过只代表本阶段虚构隔离回归通过，不将任何 M 项标为整项通过。

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---:|---|---|
| S2-FIX5 新增失败回归（修复前红测，本轮归档） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/s2Fix5.test.ts src/interaction/tests/memoryV2Fix5.test.tsx` | 1 | `tests 8 / pass 3 / fail 5 / cancelled 0 / skipped 0`；5 项失败为关系1a、关系1b、关系1c、常驻2a、表单2a；3 项通过为正向基线表单2b、表单2c、常驻2b | `evidence/s2-fix5-red-tests.log`、`evidence/s2-fix5-red-tests.exit` |
| S2-FIX5 新增回归（修复后绿测） | 同上命令 | 0 | `tests 8 / pass 8 / fail 0 / cancelled 0 / skipped 0` | `evidence/s2-fix5-green-tests.log`、`evidence/s2-fix5-green-tests.exit` |
| S2 阶段全部 V2 测试（通配符完整收集全部 22 个测试文件） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 94 / pass 94 / fail 0 / cancelled 0 / skipped 0`；包含此前 86 项与本轮 `s2Fix5.test.ts`/`memoryV2Fix5.test.tsx` 8 项 | `evidence/s2-fix5-v2-suite.log`、`evidence/s2-fix5-v2-suite.exit` |
| 合并 V2、既有重启与超时测试 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/interaction/tests/memoryV2*.test.ts* src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 128 / pass 128 / fail 0 / cancelled 0 / skipped 0`（94 + 24 + 10） | `evidence/s2-fix5-merged-tests.log`、`evidence/s2-fix5-merged-tests.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s2-fix5-regression.log`、`evidence/s2-fix5-regression.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s2-fix5-semantic.log`、`evidence/s2-fix5-semantic.exit` |
| 通信层套件 | `TMPDIR=<tmp> npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s2-fix5-communication.log`、`evidence/s2-fix5-communication.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s2-fix5-tsc.log`、`evidence/s2-fix5-tsc.exit` |
| 修改文件定向 ESLint | `npx eslint src/orchestration/memoryV2 src/interaction/memoryV2 src/interaction/MemoryManager.tsx src/interaction/memory/memoryCommon.ts src/orchestration/sessionController.ts src/services.ts src/orchestration/semantic/service.ts src/main.ts src/interaction/App.tsx src/interaction/tests/memoryV2Center.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx src/interaction/tests/memoryV2Fix2.test.tsx src/interaction/tests/memoryV2Fix3.test.tsx src/interaction/tests/memoryV2Fix5.test.tsx src/interaction/tests/memoryV2Capture.test.ts` | 0 | `0 errors / 6 warnings`（全部为既有测试文件 `setTimeout` 兼容提示，本轮新增测试无告警） | `evidence/s2-fix5-eslint.log`、`evidence/s2-fix5-eslint.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（打印工作树相对基线的文件级差异） | `evidence/s2-fix5-check-ui.log`、`evidence/s2-fix5-check-ui.exit` |
| 提示词与接口样例离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 59 行为样例、28 拒绝样例通过（未调用模型，未测试产品运行时） | `evidence/s2-fix5-check-prompts.log`、`evidence/s2-fix5-check-prompts.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 1 | `tests 2185 / pass 2177 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，无失败项；已包含本轮 8 项新回归 | `evidence/s2-fix5-test-agent.log`、`evidence/s2-fix5-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0` | `evidence/s2-fix5-subagent-skills.log`、`evidence/s2-fix5-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s2/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s2-fix5-sanitize.log`、`evidence/s2-fix5-sanitize.exit` |

说明：
1. 本轮红测 `evidence/s2-fix5-red-tests.log` 与 `.exit` 确为修复前先运行新增回归的真实归档（8 项中 5 项失败、3 项正向基线通过）；修复后另跑新增回归 8 项全绿，并复跑阶段 V2 套件 94 项、合并测试 128 项、旧回归 162 项、通信层 255 项、原话/索引 15 项与完整代理套件 2185 项。
2. 本轮阶段命令使用通配符完整收集 22 个 V2 测试文件（此前 20 个 + 新增 `s2Fix5.test.ts` 与 `memoryV2Fix5.test.tsx`），结果 94/94；未遗漏 `s2Fix3Entries.test.ts` 等既有文件。
3. 本轮未复跑项及原因：`npm run build` 会覆盖工作树原有 `main.js`/`styles.css` 等发布产物，按保留用户原有产物约束未运行；全局 `npm run lint` 未运行（历史错误均位于原有未跟踪 `output/*.mjs`，与本批无关；本批仅运行修改文件定向 ESLint）；`npm test` 汇总脚本未单独重跑（完整代理套件、通信层套件与脚本测试部分未改）。未启动真实 Obsidian、真实模型、网络、真实签名目录或钥匙串；真实宿主截图、真实模型联测、缓存命中、多进程并发与阶段 3～7 未测。全部测试、检查命令均已结束，临时资料已清理，未执行 Git 写操作。证据中的系统临时路径已替换为 `<tmp>`，工作区路径替换为 `<repo>`。

## 〇-历史、S2-FIX4 复审两组问题修复与复验（历史记录，结论已按 S2-FIX5 更新）

独立复审确认 S2-FIX3 后仍有两组问题：依赖有效性在撤销、建立关系和派生读取时不一致（清除/停用/过期/版本不匹配的前提仍可能让下游恢复，共享上游被误判循环）；会话来源可因调用方自填不同分支标识绕过屏蔽。本批先在当前工作目录隔离夹具中新增 6 项失败回归并归档红测，再统一修复并归档绿测。**此前“十组/八组/五组问题均已修复”及据此暗示本阶段权限/数据边界通过的不准确总括结论继续撤回**；以下自动化通过只代表本阶段虚构隔离回归通过，不代表真实宿主、真实模型、真实多进程或实际权限/数据边界整体通过，不将任何 M 项标为整项通过。

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---:|---|---|
| S2-FIX4 新增失败回归（修复前红测，本轮归档） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/s2Fix4.test.ts` | 1 | `tests 6 / pass 0 / fail 6 / cancelled 0 / skipped 0`；覆盖依赖撤销/恢复/清除前提、停用/过期/不存在版本/循环与共享上游、有效期边界两级下游常驻与派生及复核、会话来源自填分支绕过、四类来源与跨重启复核 |
| S2-FIX4 新增回归（修复后绿测） | 同上命令 | 0 | `tests 6 / pass 6 / fail 0 / cancelled 0 / skipped 0` | `evidence/s2-fix4-green-tests.log`、`evidence/s2-fix4-green-tests.exit` |
| S2 阶段全部 V2 测试（通配符完整收集全部 20 个测试文件） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/interaction/tests/memoryV2*.test.ts*` | 0 | `tests 86 / pass 86 / fail 0 / cancelled 0 / skipped 0`；已包含此前遗漏的 `s2Fix3Entries.test.ts` 的 1c、1d、3d、3e 四项及本轮 `s2Fix4.test.ts` 六项 | `evidence/s2-fix4-v2-suite.log`、`evidence/s2-fix4-v2-suite.exit` |
| 合并 V2、既有重启与超时测试 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/interaction/tests/memoryV2*.test.ts* src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 120 / pass 120 / fail 0 / cancelled 0 / skipped 0`（86 + 24 + 10） | `evidence/s2-fix4-merged-tests.log`、`evidence/s2-fix4-merged-tests.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s2-fix4-regression.log`、`evidence/s2-fix4-regression.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s2-fix4-semantic.log`、`evidence/s2-fix4-semantic.exit` |
| 通信层套件 | `TMPDIR=<tmp> npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s2-fix4-communication.log`、`evidence/s2-fix4-communication.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s2-fix4-tsc.log`、`evidence/s2-fix4-tsc.exit` |
| 修改文件定向 ESLint | `npx eslint src/orchestration/memoryV2 src/interaction/memoryV2 src/interaction/MemoryManager.tsx src/interaction/memory/memoryCommon.ts src/orchestration/sessionController.ts src/services.ts src/orchestration/semantic/service.ts src/main.ts src/interaction/App.tsx src/interaction/tests/memoryV2Center.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx src/interaction/tests/memoryV2Fix2.test.tsx src/interaction/tests/memoryV2Fix3.test.tsx src/interaction/tests/memoryV2Capture.test.ts` | 0 | `0 errors / 6 warnings`（全部为既有测试文件 `setTimeout` 兼容提示） | `evidence/s2-fix4-eslint.log`、`evidence/s2-fix4-eslint.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（打印工作树相对基线的文件级差异） | `evidence/s2-fix4-check-ui.log`、`evidence/s2-fix4-check-ui.exit` |
| 提示词与接口样例离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 59 行为样例、28 拒绝样例通过（未调用模型，未测试产品运行时） | `evidence/s2-fix4-check-prompts.log`、`evidence/s2-fix4-check-prompts.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 1 | `tests 2177 / pass 2169 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，无失败项；已包含本轮 6 项新回归 | `evidence/s2-fix4-test-agent.log`、`evidence/s2-fix4-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0` | `evidence/s2-fix4-subagent-skills.log`、`evidence/s2-fix4-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s2/check-evidence.mjs` | 0 | `sanitize check passed` | `evidence/s2-fix4-sanitize.log`、`evidence/s2-fix4-sanitize.exit` |

说明：
1. 本轮红测 `evidence/s2-fix4-red-tests.log` 与 `.exit` 确为本轮先写回归、修复前实际运行归档（6 项全部失败）；未复用旧日志。修复后另跑新增回归 6 项全绿，并复跑完整阶段 V2 套件 86 项、合并重启及超时测试 120 项、旧回归 162 项、通信层 255 项与原话/索引 15 项。
2. **阶段命令勘误**：此前 `commands-and-evidence.md` 的阶段命令列出 18 个测试文件（含 `s2Fix3.test.ts`，但未列出 `s2Fix3Entries.test.ts`），遗漏 `s2Fix3Entries.test.ts` 的 1c、1d、3d、3e 四项（原 76/76 日志属实但不能称为“阶段全部”）。这四项在当轮 S2-FIX3 新增绿测 14/14 与完整代理日志中实际运行、并未漏测；本轮已改用通配符 `src/orchestration/memoryV2/tests/*.test.ts` 与 `src/interaction/tests/memoryV2*.test.ts*` 完整收集全部 20 个测试文件（86 项）复跑通过，后续命令必须使用通配符或完整文件列表。
3. **历史证据缺口**：S2-FIX3 首次完整代理套件按报告各项合计应为 `tests 2171 / pass 2162 / fail 1 / cancelled 1 / skipped 7`（失败项为 `memoryV2Center` 等待超时、取消项为 `subagentSkills`），但该次原始日志及界面单跑日志未归档，无法独立证实该次结果与界面单跑结果；本报告如实保留该证据缺口，不补造日志、统计或单跑结果。S2-FIX3 第二次归档 `evidence/s2-fix3-test-agent.log` 为 2171/2163/0/1/7，取消项单跑 10/10，现由本轮通配符 86/86 与完整代理 2177 项继续覆盖。
4. 本轮未复跑项及原因：`npm run build` 会覆盖工作树原有 `main.js`/`styles.css` 等发布产物，按保留用户原有产物约束未运行；全局 `npm run lint` 未运行（上一阶段记录其 4 个错误均位于原有未跟踪 `output/*.mjs`，与本批无关；本批仅运行修改文件定向 ESLint）；`npm test` 汇总脚本未单独重跑（完整代理套件、通信层套件与脚本测试部分未改）。未启动真实 Obsidian、真实模型、网络、真实签名目录或钥匙串；真实宿主截图、真实模型联测、缓存命中、多进程并发与阶段 3～7 未测。全部测试、检查命令均已结束，临时资料已清理，未执行 Git 写操作。

## 〇-历史、S2-FIX3 复审五组问题修复与复验（历史记录，结论已按 S2-FIX4 更新）

独立复审确认 S2-FIX1、S2-FIX2 后仍有五组问题（多次插话后重启恢复已撤权限与预捕获提交缺少实际复核、来源归属与数据库授权决定/完整绑定被错误复用、来源撤回未传播全部依赖及恢复与清除后可绕过、已验证经验真实表单常驻失败及修改结论后违规保留常驻、操作去重漏内容属性和跨范围取代不能可靠重试）。本批先在当前工作目录隔离夹具中新增失败回归并归档本轮红测，再统一修复并归档绿测。**此前“十组/八组问题均已修复”及据此暗示本阶段权限/数据边界通过的不准确总括结论继续撤回**；以下自动化通过只代表本阶段虚构隔离回归通过，不代表真实宿主、真实模型、真实多进程或实际权限/数据边界整体通过，不将任何 M 项标为整项通过。

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---:|---|---|
| S2-FIX3 新增失败回归（修复前红测，本轮归档） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/s2Fix3.test.ts src/orchestration/memoryV2/tests/s2Fix3Entries.test.ts src/interaction/tests/memoryV2Fix3.test.tsx` | 1 | `tests 14 / pass 0 / fail 14 / cancelled 0 / skipped 0`；覆盖授权链收窄与可信上下文、预捕获直发复核、来源身份与数据库授权绑定、共享来源传播/恢复/清除、已验证经验表单与常驻规则、去重与跨范围取代重试、真实会话编辑/分叉/删除与排除接线 | `evidence/s2-fix3-red-tests.log`、`evidence/s2-fix3-red-tests.exit` |
| S2-FIX3 新增回归（修复后绿测） | 同上命令 | 0 | `tests 14 / pass 14 / fail 0 / cancelled 0 / skipped 0` | `evidence/s2-fix3-green-tests.log`、`evidence/s2-fix3-green-tests.exit` |
| S2 阶段全部 V2 测试（含新增；**该命令遗漏 s2Fix3Entries.test.ts 四项，76/76 不能称为阶段全部，见勘误**） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries,s2Fix3}.test.ts src/interaction/tests/memoryV2Capture.test.ts src/interaction/tests/{memoryV2Center,memoryV2Fix1,memoryV2Fix2,memoryV2Fix3}.test.tsx` | 0 | `tests 76 / pass 76 / fail 0 / cancelled 0 / skipped 0`（归档属实，但未包含 `s2Fix3Entries.test.ts` 的 1c、1d、3d、3e 四项；阶段完整 20 文件见本项目最新通配符 86/86） | `evidence/s2-fix3-v2-suite.log`、`evidence/s2-fix3-v2-suite.exit` |
| 旧记忆界面、会话控制器与长期记忆回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s2-fix3-regression.log`、`evidence/s2-fix3-regression.exit` |
| 原话排除策略与独立索引回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memory/tests/sourcePolicy.test.ts src/orchestration/tests/independentIndexes.test.ts` | 0 | `tests 15 / pass 15 / fail 0 / skipped 0` | `evidence/s2-fix3-semantic.log`、`evidence/s2-fix3-semantic.exit` |
| 通信层套件 | `TMPDIR=<tmp> npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s2-fix3-communication.log`、`evidence/s2-fix3-communication.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s2-fix3-tsc.log`、`evidence/s2-fix3-tsc.exit` |
| 修改文件定向 ESLint | `npx eslint src/orchestration/memoryV2 src/interaction/memoryV2 src/interaction/MemoryManager.tsx src/interaction/memory/memoryCommon.ts src/orchestration/sessionController.ts src/services.ts src/orchestration/semantic/service.ts src/main.ts src/interaction/App.tsx src/interaction/tests/memoryV2Center.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx src/interaction/tests/memoryV2Fix2.test.tsx src/interaction/tests/memoryV2Fix3.test.tsx src/interaction/tests/memoryV2Capture.test.ts` | 0 | `0 errors / 6 warnings`（全部为既有测试文件 `setTimeout` 兼容提示） | `evidence/s2-fix3-eslint.log`、`evidence/s2-fix3-eslint.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（打印工作树相对基线的文件级差异） | `evidence/s2-fix3-check-ui.log`、`evidence/s2-fix3-check-ui.exit` |
| 提示词与接口样例离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 59 行为样例、28 拒绝样例通过（未调用模型，未测试产品运行时） | `evidence/s2-fix3-check-prompts.log`、`evidence/s2-fix3-check-prompts.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 1 | `tests 2171 / pass 2163 / fail 0 / cancelled 1 / skipped 7`；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，无失败项 | `evidence/s2-fix3-test-agent.log`、`evidence/s2-fix3-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0` | `evidence/s2-fix3-subagent-skills.log`、`evidence/s2-fix3-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s2/check-evidence.mjs` | 0 | `sanitize check passed` | 命令输出（本轮新增证据已替换 `<repo>`/`<tmp>`） |

说明：
1. 本轮红测日志 `evidence/s2-fix3-red-tests.log` 与 `.exit` 确为本轮先写回归、修复前实际运行归档（14 项全部失败）；未复用旧日志。修复后另跑新增回归 14 项全绿，并复跑旧回归 162 项。原“阶段全部 V2 测试 76 项”命令遗漏 `s2Fix3Entries.test.ts` 四项，结果属实但不能称为阶段全部；四项在新增绿测 14 项及完整代理日志中实际运行，现由本轮通配符 20 文件 86 项复跑补充。
2. 完整代理套件共实际运行两次：第一次并发运行时为 `tests 2171 / pass 2162 / fail 1 / cancelled 1 / skipped 7`（`memoryV2Center.test.tsx` 出现一次 3 秒等待超时失败，取消项仍为既有 `subagentSkills`），单独复跑 `memoryV2Center.test.tsx` 与 `memoryV2Fix3.test.tsx` 2/2 通过；第二次完整套件为上述 2163 通过/0 失败/1 取消/7 跳过，归档为最终日志。该首次波动如实记录（首次原始日志未单独归档），不作为稳定失败项，但说明并发负载下界面等待时间敏感。
3. 本轮未复跑项及原因：`npm run build` 会覆盖工作树原有 `main.js`/`styles.css` 等发布产物，按保留用户原有产物约束未运行；全局 `npm run lint` 未运行（上一阶段记录其 4 个错误均位于原有未跟踪 `output/*.mjs`，与本批无关；本批仅运行修改文件定向 ESLint）；`npm test` 汇总脚本未单独重跑（完整代理套件、通信层套件与脚本测试部分未改）。未启动真实 Obsidian、真实模型、网络、真实签名目录或钥匙串；真实宿主截图、真实模型联测、缓存命中、多进程并发与阶段 3～7 未测。全部测试、检查命令均已结束，临时资料已清理，未执行 Git 写操作。

## 一、S2-FIX2 复审八组问题修复与复验（历史记录，当前结论已按 S2-FIX3 再次勘误）

独立审核确认 S2-FIX1 后仍有 8 组严重问题（非 WAL 迁移失败回写旧字节、扩大共享携带私有正文与预算预览口径、管理入口目录信任与缺失回退、记录/派生/来源/依赖跨范围、来源事件授权与历史单批授权、真实排队转插话/恢复/重复捕获授权、授权判定信任调用方工作区哈希与混合入口/接收方、去重撤销未绑定内容/配置版本/类别）。本批先新增本轮失败回归并归档本轮红测，再统一修复并归档绿测。**S2-FIX1 关于“十组问题均已修复”的结论按本轮审核实测撤回**；以下自动化通过只代表本阶段虚构隔离回归通过，不代表真实宿主、真实模型或实际权限/数据边界整体通过，不将任何 M 项标为整项通过。

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---:|---|---|
| S2-FIX2 新增失败回归（修复前红测，本轮归档） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/s2Fix2Core.test.ts src/orchestration/memoryV2/tests/s2Fix2Auth.test.ts src/orchestration/memoryV2/tests/s2Fix2Ops.test.ts src/orchestration/memoryV2/tests/s2Fix2Entries.test.ts src/interaction/tests/memoryV2Fix2.test.tsx` | 1 | `tests 17 / pass 0 / fail 17`；覆盖八组复现（含默认日志与 WAL 迁移窗口提交、扩大共享私有正文与 81 字预算、签名目录上下文转换、跨会话/任务/受限入口/管理视图与派生/手工来源/依赖复核、来源事件拒绝/缺失工作区/事件工作区变化/撤销复核/历史排除拒绝与授权判定/清除来源、真实排队撤销与旧队列转插话/重启收窄/已撤销预捕获、可信工作区哈希/完整接收方/混合入口/目标版本/独立接收方、操作号冲突/类别与常驻撤销/遗忘撤销解除屏蔽） | `evidence/s2-fix2-red-tests.log`、`evidence/s2-fix2-red-tests.exit` |
| S2-FIX2 新增回归（修复后绿测） | 同上一行命令 | 0 | `tests 18 / pass 18 / fail 0 / skipped 0`（新增修复 5c 自检） | `evidence/s2-fix2-green-tests.log`、`evidence/s2-fix2-green-tests.exit` |
| S2 阶段全部 V2 测试（含原有与新增） | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/{scope,sources,store,grants,productWiring,sessionEntries,s2Fix1,s2Fix1Services,s2Fix2Core,s2Fix2Auth,s2Fix2Ops,s2Fix2Entries}.test.ts src/interaction/tests/{memoryV2Capture,memoryV2Center,memoryV2Fix1,memoryV2Fix2}.test.tsx` | 0 | `tests 66 / pass 66 / fail 0 / skipped 0` | `evidence/s2-fix2-v2-suite.log`、`evidence/s2-fix2-v2-suite.exit` |
| 旧记忆界面、会话控制器与旧长期记忆回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/interaction/tests/{memorySettingsStage5,memoryCenterStage5,memoryReworkStage5,memoryModalControls,memoryChatFeedbackStage5,memoryRetroStage5}.test.tsx src/orchestration/tests/{sessionController,longTermMemory,contextDelivery}.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s2-fix2-regression.log`、`evidence/s2-fix2-regression.exit` |
| 通信层套件 | `TMPDIR=<tmp> npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s2-fix2-communication.log`、`evidence/s2-fix2-communication.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s2-fix2-tsc.log`、`evidence/s2-fix2-tsc.exit` |
| 修改文件定向 ESLint | `npx eslint src/orchestration/memoryV2 src/interaction/memoryV2 src/interaction/MemoryManager.tsx src/interaction/memory/memoryCommon.ts src/orchestration/sessionController.ts src/services.ts src/main.ts src/interaction/App.tsx src/interaction/tests/memoryV2Center.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx src/interaction/tests/memoryV2Fix2.test.tsx src/interaction/tests/memoryV2Capture.test.ts` | 0 | `0 errors / 6 warnings`（全部为原有测试文件 `setTimeout` 兼容提示） | `evidence/s2-fix2-eslint.log`、`evidence/s2-fix2-eslint.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过（打印工作树相对基线的文件级差异） | `evidence/s2-fix2-check-ui.log`、`evidence/s2-fix2-check-ui.exit` |
| 提示词与接口样例离线校验 | `node docs/agent-memory-v2/prompts/check.mjs` | 0 | 59 行为样例、28 拒绝样例通过（未调用模型，未测试产品运行时） | `evidence/s2-fix2-check-prompts.log`、`evidence/s2-fix2-check-prompts.exit` |
| 完整代理套件 | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 1 | `tests 2157 / pass 2149 / fail 0 / cancelled 1 / skipped 7`；取消项仍为既有 `subagentSkills` 10 秒并发超时（与审核记录一致），无失败项 | `evidence/s2-fix2-test-agent.log`、`evidence/s2-fix2-test-agent.exit` |
| 既有取消项单独复跑 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/tests/subagentSkills.test.ts` | 0 | `tests 10 / pass 10 / fail 0` | `evidence/s2-fix2-subagent-skills.log`、`evidence/s2-fix2-subagent-skills.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s2/check-evidence.mjs` | 0 | `sanitize check passed` | 命令输出（本轮新增证据已替换 `<repo>`/`<tmp>`） |

说明：
1. 本轮红测日志 `evidence/s2-fix2-red-tests.log` 与 `.exit` 确为本轮修复前实际运行归档（17 项全部失败）；未复用旧日志。修复后另跑新增回归 18 项全绿，并复跑阶段全部 V2 测试 66 项与旧回归 162 项。
2. 本轮未复跑项及原因：`npm run build` 会覆盖工作树原有 `main.js`/`styles.css` 等发布产物，按保留用户原有产物约束未运行；全局 `npm run lint` 未运行（上一阶段记录其 4 个错误均位于原有未跟踪 `output/*.mjs`，与本批无关；本批仅运行修改文件定向 ESLint）；`npm test` 汇总脚本未单独重跑（完整代理套件与通信层套件已分别运行，脚本测试部分未改）。未启动真实 Obsidian、真实模型、网络、真实签名目录或钥匙串；真实宿主截图、真实模型联测、缓存命中与阶段 3～7 未测。全部测试、检查命令均已结束，临时资料已清理，未执行 Git 写操作。

## 二、S2-FIX1 审核问题修复与复验（历史记录，十组已修复结论已按 S2-FIX2 审核撤回）

审核指出的 10 组严重问题及报告勘误已在本批修复；本节记录修复后的实测命令与证据，前文第一节保留上一阶段历史记录，不再作为当前结论依据。

| 步骤 | 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---:|---|---|
| V2 数据层、真实服务、界面与新增回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/orchestration/memoryV2/tests/scope.test.ts src/orchestration/memoryV2/tests/sources.test.ts src/orchestration/memoryV2/tests/store.test.ts src/orchestration/memoryV2/tests/grants.test.ts src/orchestration/memoryV2/tests/productWiring.test.ts src/orchestration/memoryV2/tests/sessionEntries.test.ts src/orchestration/memoryV2/tests/s2Fix1.test.ts src/orchestration/memoryV2/tests/s2Fix1Services.test.ts src/interaction/tests/memoryV2Capture.test.ts src/interaction/tests/memoryV2Center.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx` | 0 | `tests 48 / pass 48 / fail 0 / cancelled 0 / skipped 0`；覆盖并发初始化与 WAL 迁移、过期清除确认与正文清理、范围提升独立摘要、撤销权限与常驻恢复、作用域与派生失效、来源归属/回执/原话定位/历史授权、真实会话入口直发/排队/中途指令、授权权威性与重绑、去重/期限/作用域、预算转义与表单预览/保存/撤销/清除、V2 与旧管线互斥 | `evidence/s2-fix1-green-tests.log`、`evidence/s2-fix1-green-tests.exit` |
| 旧记忆界面、会话控制器与来源索引回归 | `TMPDIR=<tmp> node scripts/memory-v2-s2/run-tests.mjs src/interaction/tests/memorySettingsStage5.test.tsx src/interaction/tests/memoryCenterStage5.test.tsx src/interaction/tests/memoryReworkStage5.test.tsx src/interaction/tests/memoryModalControls.test.ts src/interaction/tests/memoryChatFeedbackStage5.test.tsx src/interaction/tests/memoryRetroStage5.test.tsx src/orchestration/tests/sessionController.test.ts src/orchestration/tests/longTermMemory.test.ts src/orchestration/tests/contextDelivery.test.ts src/orchestration/memory/tests/retrospectiveSource.test.ts` | 0 | `tests 162 / pass 160 / fail 0 / skipped 2` | `evidence/s2-fix1-regression.log`、`evidence/s2-fix1-regression.exit` |
| 通信层套件 | `TMPDIR=<tmp> npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0` | `evidence/s2-fix1-communication.log`、`evidence/s2-fix1-communication.exit` |
| 类型检查 | `npx tsc -noEmit -skipLibCheck` | 0 | 无输出（通过） | `evidence/s2-fix1-tsc.log`、`evidence/s2-fix1-tsc.exit` |
| 修改文件定向 ESLint | `npx eslint src/orchestration/memoryV2 src/interaction/memoryV2 src/interaction/MemoryManager.tsx src/interaction/retrievalUi.ts src/interaction/tests/memoryV2Center.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx src/interaction/tests/memoryV2Capture.test.ts src/orchestration/semantic/sourceIndex.ts src/orchestration/sessionController.ts src/main.ts src/services.ts src/interaction/App.tsx src/interaction/ContextPreferences.ts src/interaction/components/ChatConversationBody.tsx src/orchestration/context/contextBuilder.ts src/types.ts` | 0 | `0 errors / 6 warnings`（仅测试文件的 `setTimeout` 兼容提示） | `evidence/s2-fix1-eslint.log`、`evidence/s2-fix1-eslint.exit` |
| 界面样式检查 | `npm run check:ui` | 0 | 通过；打印工作树原有相对基线的文件级差异 | `evidence/s2-fix1-check-ui.log`、`evidence/s2-fix1-check-ui.exit` |
| 证据脱敏检查 | `node scripts/memory-v2-s2/check-evidence.mjs` | 0 | `sanitize check passed` | 命令输出（本批新增证据已替换 `<repo>`/`<tmp>`） |
| 完整代理套件（修复后） | `TMPDIR=<tmp> node scripts/test-bundle.mjs agent` | 1 | `tests 2139 / pass 2131 / fail 0 / cancelled 1 / skipped 7`；唯一取消项为既有 `subagentSkills` 10 秒并发超时（与上一阶段相同）；新增 18 项 V2/FIX1 测试全部计入通过 | `evidence/s2-fix1-test-agent.log`、`evidence/s2-fix1-test-agent.exit` |

说明：
1. S2-FIX1 新增回归在开发过程中的首次运行复现了多组失败（修复前数据层、界面层均无法通过审核复现场景）；逐项修复后保存的上述证据为最终全绿运行。上一阶段 `evidence/red-tests.log` 是首次实现前的模块缺失红测，不冒充本轮失败日志；本轮红测依据为独立审核给出的可复现失败场景及开发中首次回归运行。
2. `s2Fix1.test.ts` 中 4 个真实会话控制器场景通过嵌套子测试运行（`tests` 行按父测试计数，详细信息见日志中的 `场景 submit/queue/steer-...`）。
3. 本批未连接真实 Obsidian 宿主、真实模型或外部服务；真实截图、真实模型联测、真实缓存命中与阶段 3～7 功能未测。

## 三、上一阶段历史记录（已按审核勘误）

| 检查 | 命令 | 退出码 | 历史结果与勘误 | 证据 |
|---|---|---:|---|---|
| 首次实现前红测 | 见上一阶段报告 | 1 | 模块尚未实现，12 处模块解析失败 | `evidence/red-tests.log`、`.exit` |
| 上一阶段 30 项测试 | 见上一阶段报告 | 0 | `tests 30 / pass 30 / fail 0` | `evidence/green-tests.log`、`.exit` |
| 通信层套件 | `npm run test:communication` | 0 | `tests 255 / pass 255 / fail 0 / skipped 0`（S2-FIX1 已复跑见上表） | `evidence/npm-run-test-communication.log`、`.exit` |
| 完整代理套件 | `npm run test:agent` | 1 | 日志实际为 `tests 2121 / pass 2113 / fail 0 / cancelled 1 / skipped 7`；取消项为既有 `subagentSkills` 10 秒并发超时。**原报告中“两项未通过”的表述错误，已撤回**。 | `evidence/npm-run-test-agent.log`、`.exit` |
| 总测试 | `npm test` | 1 | 脚本测试 `78/78` 通过；bundle `tests 2376 / pass 2367 / fail 1 / cancelled 1 / skipped 7`。1 项取消同上；1 项失败为 `src/runtime/tests/prefixWarmingRestart.test.ts:1064` 的 1 毫秒时间戳断言差异（`1798019784884 !== 1798019784883`）。该测试默认走旧路径，相关派发与恢复时间计算代码未在本批改变；独立重跑该文件 24/24 通过。**目前没有证据表明该失败由 V2 引入，也没有足够依据宣称已证明所有历史波动与本批完全无关，作为历史并发抖动保留记录。** | `evidence/npm-test.log`、`.exit` |
| 抖动项单独重跑 | `node scripts/memory-v2-s2/run-tests.mjs src/runtime/tests/prefixWarmingRestart.test.ts` | 0 | `tests 24 / pass 24 / fail 0` | `evidence/retry-prefix-warming-restart.log`、`.exit` |
| 全量 lint | `npm run lint` | 1 | 4 个错误均在原有未跟踪 `output/*.mjs`（`no-control-regex`/`no-unused-vars`），另有原有警告；本批修改文件定向 ESLint 见上表 | `evidence/npm-run-lint.log`、`.exit` |

## 四、隔离与保护

- 所有可能写文件的命令（构建、场景实测、测试）均在隔离副本或系统临时目录运行，`TMPDIR` 指向隔离位置；场景脚本结束自动删除自身临时笔记库。
- 未在真实笔记库执行任何写入；未读取真实会话目录、密钥或外部账号；未发起真实模型或网络请求。
- 未运行任何 Git 写操作；未修改 `docs/agent-memory-v2/` 原规格文件、第一阶段 `s1-impl/` 目录与脚本、原有发布产物 `main.js` 和 `styles.css`。上一轮独立核对记录（1,149 个起始文件无缺失、18 个已有文件相关变化、原规格/第一阶段材料/发布产物保留）继续保留；本轮未重建该起始文件清单，只确认本批未删除仓库文件、未改动原规格或发布产物。
- 各批新增与修改路径明确列于报告对应增量节（S2-FIX6 见第〇节、S2-FIX5 见第一节、S2-FIX4 见第三节、S2-FIX3 见第五节）；原有未提交/未跟踪改动与工作树既有删除项均非本批操作。
- 各批测试临时目录均位于系统临时目录并已在运行后清理；全部后台测试/构建进程已结束。