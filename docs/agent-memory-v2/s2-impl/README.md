# Scribe Ai 记忆系统 V2 · 第二阶段 S2-IMPL + S2-FIX1 + S2-FIX2 + S2-FIX3 + S2-FIX4 + S2-FIX5 + S2-FIX6 交付报告

**范围**：第二阶段“数据”（S2-IMPL）及其审核修复批次 S2-FIX1、S2-FIX2、S2-FIX3、S2-FIX4、S2-FIX5、S2-FIX6。本阶段实现已提交会话来源适配与反向依赖、每笔记库独立 SQLite V2 主存、权限判定与授权持久化、手工常驻与最小管理表单，并把新旧运行时接成互斥选择；**没有实现第三阶段及以后**的双块注入、检索、记忆工具、后台提取整理、旧库导入或最终切换。默认管线仍为旧版。

**当前结论（按 S2-FIX6 本轮实测）**：本轮修复复审指出的直接来源失效/屏蔽后的常驻资格判定及证据保留问题（预览、直接设置与编辑提交统一核对条目自身有效性、直接来源核验状态、完整依赖链及提交事务/实时复核；分清直接来源失效与上游依赖失效；非结论保存如仅改常驻、取消常驻、改标题或未改变结论不得替换原证据或解除屏蔽；屏蔽来源不再因编辑或跨范围扩大被绕过）。先在当前工作树新增 7 项可失败回归并归档修复前红测（`evidence/s2-fix6-red-tests.log` / `.exit`：7 项全部失败，退出码 1），修复后归档：新增回归 7/7 通过、完整阶段 V2 套件（通配符收集全部 24 个测试文件）101/101 通过、合并既有重启与超时测试 135/135 通过、旧回归 162 项中 160 通过/2 跳过/0 失败、通信层 255/255、原话排除与索引 15/15、类型检查通过、修改文件定向 ESLint 0 错误/6 个既有测试 `setTimeout` 警告、界面样式检查与提示词离线校验（59+28）通过、证据脱敏检查通过；完整代理套件本次归档 2192 项中 2184 通过/0 失败/1 取消/7 跳过，唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单独复跑 10/10 通过。上述自动化仅证明本阶段虚构隔离测试通过，**不能等同于真实权限和数据边界整体通过**；真实 Obsidian 宿主、真实签名目录/钥匙串、真实模型、网络、缓存命中与阶段 3～7 功能仍未测或不属本批范围，**仍不将任何 M 项整项标为通过**。

**S2-FIX5 阶段结论（历史，按 S2-FIX6 继续保留）**：S2-FIX5 归档红测 8 项中 5 失败/3 通过、修复后新增 8/8、完整阶段 V2 套件 22 文件 94/94、合并 128/128、旧回归 160 通过/2 跳过、通信 255/255、原话与索引 15/15、完整代理 2185 项中 2177 通过/0 失败/1 取消/7 跳过、取消项单跑 10/10。独立复审确认关系版本与已清除上游依赖的原复现已修复，但直接来源失效后的常驻资格及证据保留仍存在实质问题，由本轮 S2-FIX6 接手修复并继续覆盖。

**S2-FIX4 阶段结论（历史，按 S2-FIX5 继续保留）**：S2-FIX4 归档红测 6/6 失败、修复后新增 6/6、完整阶段 V2 套件 86/86、合并 120/120、旧回归 160 通过/2 跳过、通信 255/255、原话与索引 15/15、完整代理 2177 项中 2169 通过/0 失败/1 取消/7 跳过、取消项单跑 10/10。该批结论仅代表当时虚构隔离回归，已继续作为历史依据保留，并由本轮通配符 22 文件 94/94 与完整代理 2185 项继续覆盖。

**S2-FIX3 阶段结论（历史，已按 S2-FIX4/S2-FIX5 复审继续保留）**：S2-FIX1“十组问题均已修复”与 S2-FIX2“八组问题已修复并可据此认为本阶段权限与数据边界通过”的表述均不足以成立，现继续撤回。独立复审确认 S2-FIX2 的派发/等待/存档记录一致、独立新 Agent 完成、合并复跑、提示词离线校验与脱敏等既有能力保留，但补充实测仍发现五组问题：多次插话后重启恢复已撤权限与预捕获提交缺少实际复核、来源归属与数据库授权决定/绑定被错误复用、来源撤回未传播全部依赖且恢复和彻底清除后可绕过、已验证经验真实表单常驻失败及修改结论后违规保留常驻、操作去重漏内容属性及跨范围取代不能可靠重试。S2-FIX3 历史归档：新增失败回归红测 14 项全部失败（退出码 1）；修复后新增回归 14/14、旧回归 162 项中 160 通过/2 跳过/0 失败、通信层 255/255、原话排除与索引 15/15、提示词离线校验 59+28 通过。完整代理套件历史第二次归档为 2171 项中 2163 通过/0 失败/1 取消/7 跳过，取消项单跑 10/10；按报告首次全量各项合计应为 2171 项中 2162 通过/1 失败/1 取消/7 跳过，但**首次原始日志未归档，无法独立证实该次结果及界面单跑结果，本报告不补造这些记录并保留为证据缺口**。

## 〇、S2-FIX6 本次增量改动路径（本轮增量与历史改动区分）

本轮工作沿用当前工作树中大量用户原有未提交/未跟踪内容、第一阶段 `docs/agent-memory-v2/s1-impl/`、`scripts/memory-v2-s1/`、原规格文件（`README.md`、`记忆系统提示词设计与实现规范.md`、`prompts/`、`acceptance.csv`、`memory-center.html`）与发布产物 `main.js`、`styles.css`；未改写原规格，未触碰第一阶段原始证据，未运行构建覆盖发布产物。`src/orchestration/memoryV2/*`、`src/interaction/memoryV2/*` 等为上一阶段创建、历次修复增量修改的文件；本轮只改下列路径。

### 1. S2-FIX6 新增文件

| 路径 | 职责 |
|---|---|
| `src/orchestration/memoryV2/tests/s2Fix6.test.ts` | 本轮 4 项数据层回归：1a（手工条目屏蔽来源后禁新设常驻、非结论编辑不换源/不解除屏蔽、复核/重启不复活、可独立录入新结论）、1b（已验证经验屏蔽唯一回执后仅改标题不换手工来源且不进入召回/主题、正常经验保留）、2a（来源排除/屏蔽/事件原话变化分别与上游依赖失效区分并统一拒绝预览/直接设置/编辑常驻/跨范围扩大）、2b（预览到提交之间屏蔽或排除撤权被实时与事务检查拒绝、合法取消常驻与正常编辑保留） |
| `src/interaction/tests/memoryV2Fix6.test.tsx` | 本轮 3 项真实渲染表单回归：表单1（创建手工条目→屏蔽来源→编辑仅勾选常驻被拒且不显示有效预览→复核/重启不复活→独立新建常驻可用）、表单2（已验证经验屏蔽回执→仅改标题不换手工来源→复核/重启不进入召回或主题）、表单3（预览确认后提交前屏蔽原回执→保存失败且清理过期预览、受限常驻仍可在表单合法取消并保持失效） |
| `docs/agent-memory-v2/s2-impl/evidence/s2-fix6-*` | 本轮红测、绿测、完整 V2 套件（24 文件 101 项）、合并重启与超时（135 项）、旧回归、原话排除/索引、通信层、完整代理套件（2192 项）、取消项单跑、类型、ESLint、界面、提示词与脱敏检查日志及退出码 |

### 2. S2-FIX6 修改的既有第二阶段文件（最小改动）

| 路径 | S2-FIX6 改动 |
|---|---|
| `src/orchestration/memoryV2/dependencies.ts` | 新增 `isSourceRowBlocked`、`evaluateDirectSources`、`directSourcesReady` 与 `assertScopePromotionEligible`；`assertPinPrerequisites` / `assertPinEligible` 在事务内重读数据库并依次核验条目状态、直接来源（含 `source_blocks` 与同独立键屏蔽拦截）、上游完整依赖链、自身有效期与 `verification`，明确区分直接来源失效与上游依赖失效；`dependenciesReady` 同步校验每一级前提的直接来源有效性 |
| `src/orchestration/memoryV2/recordShared.ts` | `insertManualSource` 写入前查询 `source_blocks`，对应 `block_key` 已被屏蔽时以 `blocked` 状态落盘，不再写入 `active` 手工来源 |
| `src/orchestration/memoryV2/sourcesOps.ts` | `evaluateRecordInTransaction` 复用 `evaluateDirectSources` 先判直接来源再判上游依赖，避免直接来源失效被误判为上游依赖待核验；新增 `assertLiveSourcesReadyForPin` 在预览与常驻提交前对已提交会话来源执行实时核验；`revalidateSourceForRestore` 同步校验手工来源及 `source_blocks` 屏蔽状态 |
| `src/orchestration/memoryV2/recordRead.ts` | `previewForm` 按结论变更口径统一归一化正文与条件，常驻预览核对条目自身状态、直接来源、完整依赖与实时来源，受限条目编辑预览不计入召回预算，跨范围扩大预览同样拦截受限条目；`visibleForContext`、`createDerivedItem` 与 `derivedInputsStillValid` 同步校验 `directSourcesReady` |
| `src/orchestration/memoryV2/recordWrite.ts` | `correctRecord` 按真实结论字段（短文/正文/条件/主体/主题）判定 `conclusionChanged`，仅改常驻、取消常驻、改标题或未改变结论时保留原证据性质与原来源集合，受限直接来源也不在编辑时替换为有效手工来源；常驻提交与跨范围扩大前执行实时来源核验并在写事务内再次核验完整资格；`setPin`、恢复与撤销同步加固直接来源及屏蔽校验 |
| `src/interaction/memoryV2/MemoryV2Center.tsx` | 预览发起前、屏蔽/核验来源时及表单提交失败（非冲突）时立即清理过期预览与确认状态，确保预览后撤权导致提交失败时不再保留“将发送给模型的短文”预览或可提交按钮 |
| `docs/agent-memory-v2/s2-impl/README.md`、`commands-and-evidence.md`、`s2-mapping.csv` | 按本轮实测更新报告、命令记录与 M 子项映射，完整保留旧日志与历史批次结论 |

## 〇-2、S2-FIX6 问题修复与复验

1. **直接来源失效/待核验后的常驻资格与预览/提交一致性**：`dependencies.ts` 新增直接来源统一核验（覆盖 `sources.status`、`source_blocks`、`verified` 经验必需成功回执以及同独立键屏蔽拦截），`assertPinPrerequisites` / `assertPinEligible` 与 `previewForm`、`setPin`、`correctRecord` 统一核对条目状态、直接来源状态、完整上游依赖链、有效期与 `verification`，并在提交前执行实时已提交来源核验、在写事务内再次检查，明确区分直接来源失效（如 `source-blocked`/`source-invalidated`/`source-pending`/`missing-verified-receipt`）与上游依赖失效（`dependency-invalidated`）。失效、待核验或来源受限条目不得新设常驻，也不得借跨范围扩大绕过限制，编辑预览不计入召回。验证：`s2Fix6.test.ts「1a」「2a」「2b」`、`memoryV2Fix6.test.tsx「表单1」「表单3」`。
2. **非结论编辑保留原证据与屏蔽约束**：`correctRecord` 仅在真实结论变化且原直接来源未受限时生成新手工来源；仅修改常驻、取消常驻、改标题或未改变结论时保留原 `evidenceKind` 与原 `sourceIds`（已验证经验仅改标题不降级手工来源）；`insertManualSource` 写入前也检查 `source_blocks`，`evaluateRecordInTransaction` 统一按直接来源优先再判上游依赖，复核与重启后受限内容不得恢复正常或重新进入常驻、召回与派生主题。同时保留合法取消常驻、明确录入独立新结论与正常编辑路径。验证：`s2Fix6.test.ts「1a」「1b」「2b」`、`memoryV2Fix6.test.tsx「表单1」「表单2」「表单3」`。

## 一、S2-FIX5 历史增量改动路径（历史）

本轮工作沿用当前工作树中大量用户原有未提交/未跟踪内容、第一阶段 `docs/agent-memory-v2/s1-impl/`、`scripts/memory-v2-s1/`、原规格文件（`README.md`、`记忆系统提示词设计与实现规范.md`、`prompts/`、`acceptance.csv`、`memory-center.html`）与发布产物 `main.js`、`styles.css`；未改写原规格，未触碰第一阶段原始证据，未运行构建覆盖发布产物。`src/orchestration/memoryV2/*`、`src/interaction/memoryV2/*` 等为上一阶段创建、历次修复增量修改的文件；本轮只改下列路径。

### 1. S2-FIX5 新增文件

| 路径 | 职责 |
|---|---|
| `src/orchestration/memoryV2/tests/s2Fix5.test.ts` | 本轮 5 项数据层回归：关系1a/1b/1c（更正后迟到提交返回冲突、不存在版本拒绝、五类关系两端核验、旧版本残留依赖边不影响当前版本、停用/恢复生命周期约束与跨重启）及常驻2a/2b（编辑新增常驻与直接设置共用前提判定、依赖失效时预览与提交拒绝且不写新版本、取消常驻/合法编辑/有效依赖新增回归） |
| `src/interaction/tests/memoryV2Fix5.test.tsx` | 本轮 3 项真实渲染表单回归：失效依赖经验勾选常驻时预览拒绝且不得显示可生效预览或新增常驻、有效依赖经验常驻预览确认保存、失效常驻取消与普通合法编辑仍可用 |
| `docs/agent-memory-v2/s2-impl/evidence/s2-fix5-*` | 本轮红测、绿测、完整 V2 套件、合并重启与超时、旧回归、原话排除/索引、通信层、完整代理套件、取消项单跑、类型、ESLint、界面、提示词与脱敏检查日志及退出码 |

### 2. S2-FIX5 修改的既有第二阶段文件（最小改动）

| 路径 | S2-FIX5 改动 |
|---|---|
| `src/orchestration/memoryV2/dependencies.ts` | 依赖核验与循环判断只采用绑定在记录当前版本上的依赖边；记录推进版本时前移依赖边；新增直接设置与编辑新增共用的常驻前提及完整资格判定 |
| `src/orchestration/memoryV2/invalidation.ts` | 失效传播只沿依赖方当前版本上的依赖关系，旧版本或不存在版本的残留关系不再影响当前版本 |
| `src/orchestration/memoryV2/recordRead.ts` | 新增关联在同一写事务内核验关系两端版本必须存在且等于当前版本（迟到返回冲突、不存在拒绝），五类关系统一执行；表单预览识别待核验或依赖失效的原记录以正确替换候选，常驻前提失效时拒绝生成可生效预览 |
| `src/orchestration/memoryV2/recordWrite.ts` | 编辑新增或保留常驻时调用统一资格判定并在写事务内重新核验完整依赖；纠正、取代、停用/恢复/忘记、撤销推进版本时同步前移依赖边；直接设置常驻复用同一判定 |
| `docs/agent-memory-v2/s2-impl/README.md`、`commands-and-evidence.md`、`s2-mapping.csv` | 按本轮实测更新报告、命令记录与 M 子项映射 |

## 二、S2-FIX5 两组问题修复与复验

1. **关系两端版本核验与迟到/无效关系隔离**：新增关联在同一写事务内分别核验起点与终点引用的版本号必须存在且等于记录当前版本；已存在但不是当前版本的迟到引用返回冲突，不存在的版本（含其他四类关系的目标版本）拒绝，事务不留下关系记录。依赖核验、循环判断与失效传播只认绑定在当前版本上的依赖边，记录因更正、停用、恢复、忘记、取代旧版本或撤销推进版本时依赖边同步前移，保留合法关系在停用、恢复等生命周期中的必要约束。验证：`s2Fix5.test.ts「关系1a」「关系1b」「关系1c」`，覆盖更正后迟到提交、两端无效版本、五类关系、旧版本残留边与不存在版本边注入、停用/恢复生命周期及跨重启。
2. **编辑新增常驻与直接设置共用前提判定**：编辑表单新增或保留常驻时与直接设置常驻共用完整资格判定（类别与证据性质、范围、条目状态、完整依赖链路与确认），并在写事务内重新核验依赖；依赖前提失效时拒绝写新版本或新增常驻标记。表单预览会加载待核验/失效的原记录参与候选替换，常驻前提失效时直接拒绝生成预览，真实表单显示真实原因且不能继续确认保存；取消常驻、普通合法编辑及依赖有效时的常驻仍可用。验证：`s2Fix5.test.ts「常驻2a」「常驻2b」`、`memoryV2Fix5.test.tsx「表单2a」「表单2b」「表单2c」`。

## 三、S2-FIX4 历史增量改动路径（历史）

本轮工作沿用当前工作树中大量用户原有未提交/未跟踪内容、第一阶段 `docs/agent-memory-v2/s1-impl/`、`scripts/memory-v2-s1/`、原规格文件（`README.md`、`记忆系统提示词设计与实现规范.md`、`prompts/`、`acceptance.csv`、`memory-center.html`）与发布产物 `main.js`、`styles.css`；未改写原规格，未触碰第一阶段原始证据，未运行构建覆盖发布产物。`src/orchestration/memoryV2/*`、`src/interaction/memoryV2/*` 等为上一阶段创建、历次修复增量修改的文件；本轮只改下列路径。

### 1. S2-FIX4 新增文件

| 路径 | 职责 |
|---|---|
| `src/orchestration/memoryV2/dependencies.ts` | 统一依赖链核验：逐级检查前提存在、状态有效、当前版本匹配、未过期与完整链路；按当前路径识别真实循环，允许不同路径共享同一有效前提；提供新增依赖时的循环检测 |
| `src/orchestration/memoryV2/tests/s2Fix4.test.ts` | 本轮 6 项失败回归：依赖1a/1b/1c（清除/停用/过期/版本不匹配、共享上游恢复、真实循环、两级有效期边界与跨重启）与来源2a/2b/2c（会话来源自填分支绕过、同源分叉、四类来源及重启复核重算谱系） |
| `docs/agent-memory-v2/s2-impl/evidence/s2-fix4-*` | 本轮红测、绿测、完整 V2 套件、合并重启与超时测试、旧回归、通信层、原话排除/索引、完整代理套件、取消项单跑、类型、ESLint、界面、提示词与脱敏检查日志及退出码 |

### 2. S2-FIX4 修改的既有第二阶段文件（最小改动）

| 路径 | S2-FIX4 改动 |
|---|---|
| `src/orchestration/memoryV2/recordWrite.ts` | 移除共享访问集合误判循环的旧依赖检查，改用统一依赖核验；恢复在预检与写事务内再次核验来源、有效期与完整依赖链；撤销操作在预检与写事务内核验待恢复有效版本的依赖；设为常驻前核验依赖链 |
| `src/orchestration/memoryV2/recordRead.ts` | 新增依赖关系必须指向目标当前版本且前提有效、链路完整、不形成循环；常驻预览统一排除依赖链未就绪的记录；派生创建与读取均递归核验输入依赖链 |
| `src/orchestration/memoryV2/sources.ts` | 来源身份、分支键与屏蔽键只按已提交会话真实谱系计算，调用方分支声明只做比对且不一致即拒绝；复核重新按快照计算真实谱系，不再沿用来源行保存的分支，并用真实分支进行授权比对与分支篡改识别 |
| `src/orchestration/memoryV2/sourcesOps.ts` | 记录复核改用统一递归依赖核验，识别中间级失效与共享前提，不再只查直接依赖 |
| `docs/agent-memory-v2/s2-impl/README.md`、`commands-and-evidence.md`、`s2-mapping.csv` | 按本轮实测更新报告、命令记录、阶段命令遗漏勘误与 M 子项映射 |

## 四、S2-FIX4 两组问题修复与复验（历史）

1. **依赖有效性在撤销、建立关系和派生读取时不一致**：`dependencies.ts` 统一递归核验每一级前提的存在、状态、当前版本、有效期与完整链路，并按当前路径检测真实循环，共享同一有效前提不再被误判为循环。新增依赖、恢复、撤销、复核、常驻预览、设为常驻与派生创建/读取全部执行同一判定；恢复、撤销和关系/派生写入均在写事务内再次核实。清除、停用、过期或版本不匹配的前提不能使下游重新生效，实际循环被拒绝。验证：`s2Fix4.test.ts「S2-FIX4 依赖1a」「依赖1b」「依赖1c」`，覆盖允许与拒绝路径及跨重启。
2. **会话来源可因调用方填写不同分支标识绕过屏蔽**：来源身份、独立键与屏蔽键改为完全依据已提交会话真实谱系（含真实分叉谱系）计算，调用方填写的分支只能与真实谱系比对，不一致直接拒绝；复核时同样重新计算真实谱系，不再信任来源行保存的分支。同一来源与同源分叉无法通过自填分支重新生效，同一会话中的其他独立事实与真实独立会话仍可正常使用。验证：`s2Fix4.test.ts「S2-FIX4 来源2a」「来源2b」「来源2c」`，覆盖会话、任务、消息、回执四类来源及跨重启。

## 五、S2-FIX3 本次增量改动路径（历史）

工作树原有 296 项左右用户改动/未跟踪内容、第一阶段 `docs/agent-memory-v2/s1-impl/`、`scripts/memory-v2-s1/` 与既有 `src/orchestration/memory/` 旧实现全部保留；未修改 `docs/agent-memory-v2/` 原规格文件（README、规范、prompts、acceptance.csv、memory-center.html）、`main.js`、`styles.css` 或用户原有产物。`src/orchestration/sessionController.ts`、`src/services.ts`、`src/interaction/locales/messages.ts` 等原本已含用户与上一阶段改动，本批仅追加下表的增量修改；其余 `src/orchestration/memoryV2/*` 与 `src/interaction/memoryV2/*` 为上一阶段创建、本批增量修改的文件。

### 1. S2-FIX3 新增文件

| 路径 | 职责 |
|---|---|
| `src/orchestration/memoryV2/tests/s2Fix3.test.ts` | 修复 1a/1b（可信入口/任务/会话/目标/总开关声明不能覆盖可信上下文；插话收窄持久作用于整条授权链）、修复 2a/2b（跨工作区独立会话相同任务编号与内容来源互不串用、屏蔽来源先校验范围权限、数据库授权用途决定与任务/会话/入口/工作区/目标完整绑定、历史预览与旧记录区分）、修复 3a/3b/3c（共享来源排除传播全部引用记录/派生/依赖并跨重启保持、停用后权限收窄与依赖未就绪不能直接恢复、彻底清除保留无正文依赖事实及多级依赖跨重启复核）、修复 4（已验证经验仅改常驻/取消常驻不丢验证、修改结论降手工并自动取消常驻、未验证经验不可常驻、手工经历路径）、修复 5（去重覆盖主体/主题/常驻分组/证据等、跨范围取代与更正按实际独立结果判重、重启重试与版本变化冲突） |
| `src/orchestration/memoryV2/tests/s2Fix3Entries.test.ts` | 修复 1c/1d（真实会话控制器和存储连续两次插话先允许后本轮禁用、整链收窄、重启后主任务/两条插话/后续插话/历史学习均不恢复；预捕获直发在输入改为禁用或实际模型切换后撤销旧允许快照）、修复 3d/3e（真实会话编辑改写原话、分叉、删除以及真实排除事件触发来源与依赖复核接线） |
| `src/interaction/tests/memoryV2Fix3.test.tsx` | 修复 4 真实渲染表单：已验证经验仅勾选常驻、预览、确认、保存成功并保留验证凭据；修改结论后自动取消常驻且不进入常驻预览；再次常驻提示真实原因而非整数范围错误；手工新增不提供经验类别但可保存认知/经历 |
| `docs/agent-memory-v2/s2-impl/evidence/s2-fix3-*` | 本轮红测、绿测、阶段 V2 套件、旧回归、通信层、原话排除/索引、完整代理套件、单独取消项复跑、类型、ESLint、界面、提示词与脱敏检查日志及退出码 |

### 2. S2-FIX3 本次修改的既有第二阶段文件（最小改动）

| 路径 | S2-FIX3 改动 |
|---|---|
| `src/orchestration/memoryV2/grantsOps.ts` | 插话收窄持久遍历并更新整条父级授权链，捕获时逐级取交集核对绑定；新增 `grantBindingDenied` 以数据库授权记录核对用途决定、持有者/库/任务/会话/入口/目标/工作区与上级链；历史预览与确认共用该检查；`evaluateTaskGrant` 只把调用方声明用于比对，不再覆盖可信入口、任务、会话、目标、归属与总开关；按可信入口返回审查等受限入口权限 |
| `src/orchestration/memoryV2/capture.ts` | 捕获/复核上下文补齐可信入口与目标版本；复核显式识别本轮禁用并撤销授权；复核结果继续收窄数据库用途 |
| `src/orchestration/memoryV2/sources.ts` | 新增事件授权的完整绑定提取（任务、会话、入口、目标版本）；复核结果携带授权绑定供数据库核对 |
| `src/orchestration/memoryV2/sourcesOps.ts` | 来源编号由真实身份/谱系与版本指纹共同生成，插入/复用复核身份与工作区；登记与复核核对数据库授权决定与完整事件绑定（区分缺授权旧记录与明确拒绝/撤销/绑定不符）；屏蔽来源先校验范围权限再返回；`verifyRecordSources` 将任一来源状态变化同步传播到全部当前引用记录、派生与下游并校验权限；停用恢复前重新核验来源权限/回执/完整依赖；新增会话变更、会话删除与来源排除偏好的复核入口 |
| `src/orchestration/memoryV2/recordWrite.ts` | 用归一化后的真实内容比较判断验证经验是否改结论；仅常驻/取消常驻/调序保留验证性质与凭据；改结论降为手工版本并自动取消常驻，未验证经验禁止再次常驻；表单/手工错误附带真实原因码；去重键补齐主体、主题、常驻分组、证据类型等全部持久化属性；跨范围取代/更正记录源版本并按实际独立结果判重（含重启重试与版本变化冲突）；彻底清除删除可还原正文与关系但保留指向被清除上游的无正文 `depends` 失效事实，防止下游复核绕过；恢复前校验来源、回执与多级依赖 |
| `src/orchestration/memoryV2/recordRead.ts` | 常驻预览排除未验证经验；编辑已验证经验修改内容时预览不再将其计入常驻候选 |
| `src/orchestration/memoryV2/service.ts` | 暴露会话变更与来源排除偏好复核接口 |
| `src/orchestration/sessionController.ts` | 预捕获直接提交补齐绑定后调用实际复核（入口、目标、接收方、权限）；真实历史改写/截断回调复核会话来源；分叉与删除会话触发来源复核（删除与主进程回调幂等兼容） |
| `src/orchestration/semantic/service.ts` | 原话排除/删除/恢复偏好变化后通知监听者，供记忆 V2 全面复核来源 |
| `src/services.ts` | 真实服务装配把原话排除偏好变化接到记忆 V2 `handleSourcePreferencesChanged` |
| `src/interaction/memoryV2/MemoryV2Center.tsx` | 记录校验错误展示真实原因（设置整数范围校验仍使用原提示）；手工新增隐藏无法手工新建的经验类别，仅编辑已有经验时保留类别，认知/经历可正常保存 |
| `src/interaction/locales/messages.ts` | 增加已验证经验常驻与手工新建经验两条错误文案（简中/繁中/英文） |

## 六、S2-FIX3 五组问题修复与复验（历史）

1. **多次插话后重启恢复已撤权限；预捕获提交缺少实际复核**：插话收窄现在持久更新整条父级授权链并逐级取交集，重启、后续插话、历史提炼学习都不能借旧快照恢复已撤权限；直接提交的预捕获授权先补齐任务/工作区绑定，再按实际入口、目标版本、接收方与数据库权限复核，改为本轮禁用或实际模型切换会撤销旧允许授权；授权判定只把调用方声明用于比对，不再由声明覆盖可信入口、任务、会话、目标、归属或总开关。验证：`s2Fix3.test.ts「修复1a/1b」`、`s2Fix3Entries.test.ts「修复1c/1d」`。
2. **来源归属和原始授权被错误复用**：来源唯一编号同时包含真实谱系身份与版本指纹，复用已有来源前复核身份/工作区，独立工作区会话各自建立合法来源；已屏蔽来源在复核接口先校验范围权限；登记来源、复核来源与历史提炼预览/确认均以数据库授权记录的实际用途决定、任务/会话/入口/目标/工作区及上级链为准，快照声明不能覆盖；旧记录无授权与明确拒绝继续区分。验证：`s2Fix3.test.ts「修复2a/2b」`。
3. **来源撤回未传播全部依赖；恢复和清除后可绕过**：任一来源状态变化同步传播到全部当前引用记录、派生主题与下游依赖（含 `verifyRecordSources` 仅复核单条的场景）；停用记录恢复前重新核验来源权限/回执与完整多级依赖，失败保持停用且不进入常驻预览；彻底清除删除可还原正文与关系但保留无正文的依赖失效事实，多级下游复核与跨重启复核不能恢复为正常；真实会话编辑/改写原话、截断、分叉、删除以及真实原话排除/删除/恢复事件均已接线触发全面复核。验证：`s2Fix3.test.ts「修复3a/3b/3c」`、`s2Fix3Entries.test.ts「修复3d/3e」`。
4. **已验证经验表单常驻失败；修改结论后违规保留常驻**：数据层按归一化后的真实内容比较，仅常驻、取消常驻或调序保留验证资格与成功回执；修改已验证经验结论会降为手工版本并自动取消常驻，未验证经验不能再次常驻；真实表单可完成已验证经验仅勾选常驻的保存，重复常驻未验证经验会显示真实原因而非无关的整数范围错误；手工新增不再提供无法手工新建的经验类别，认知与经历路径可正常保存。验证：`s2Fix3.test.ts「修复4」`、`memoryV2Fix3.test.tsx「修复4」`。
5. **操作去重漏字段；跨范围取代重试不可靠**：创建/更正/取代去重覆盖主体、主题、常驻分组、证据类型等实际持久化内容与目标属性；跨范围独立摘要和跨范围更正按实际生成结果与源版本判重，显式操作号与无操作号重试只落一次且重启可重试，任一目标或结果版本变化后显式重复确认返回冲突。验证：`s2Fix3.test.ts「修复5」`。

**历史结论勘误**：原 S2-IMPL 的“全部按本批范围通过”、S2-FIX1 的“十组严重问题均已修复”、S2-FIX2 的“八组问题已修复并完成复验”和 S2-FIX3 的“五组已修复即权限/数据边界通过”均不再作为当前完成依据；相关历史实现、测试与证据保留，独立审核在后继批次仍持续发现边界缺陷。本批不宣称已经完全消除所有未发现问题，真实宿主、真实权限边界与多进程并发仍需后续真实环境验收。

## 七、红绿测试、命令与报告勘误

完整命令、退出码与实际结果见 [`commands-and-evidence.md`](./commands-and-evidence.md)。要点：

- **S2-FIX6 本轮红测（修复前归档）**：`evidence/s2-fix6-red-tests.log` / `.exit`，修复前运行新增回归（`s2Fix6.test.ts` 与 `memoryV2Fix6.test.tsx`）为 `tests 7 / pass 0 / fail 7 / cancelled 0 / skipped 0`，退出码 1；7 项全部命中复审缺陷（手工条屏蔽后常驻预览放行、验证经验改标题降级手工来源、预览后撤权保存放行及四项数据层复现）。确为本轮先写回归后修复前归档，未复用旧日志。
- **S2-FIX6 本轮绿测（修复后）**：`evidence/s2-fix6-green-tests.log` / `.exit`，新增回归 `tests 7 / pass 7 / fail 0`，退出码 0；**完整阶段 V2 套件使用通配符 `src/orchestration/memoryV2/tests/*.test.ts` 与 `src/interaction/tests/memoryV2*.test.ts*` 完整收集全部 24 个测试文件**，`evidence/s2-fix6-v2-suite.log` 为 `tests 101 / pass 101 / fail 0 / cancelled 0 / skipped 0`（此前 94 项加本轮 7 项）；合并既有重启与超时测试 `evidence/s2-fix6-merged-tests.log` 为 `tests 135 / pass 135 / fail 0 / cancelled 0 / skipped 0`（101+24+10）；旧回归 `evidence/s2-fix6-regression.log`，162 项中 160 通过、2 跳过、0 失败；通信层 `evidence/s2-fix6-communication.log`，255/255；原话排除与索引回归 `evidence/s2-fix6-semantic.log`，15/15。
- **S2-FIX6 完整代理套件（本轮归档）**：`evidence/s2-fix6-test-agent.log`，`tests 2192 / pass 2184 / fail 0 / cancelled 1 / skipped 7`，退出码 1；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单独复跑 `evidence/s2-fix6-subagent-skills.log` 10/10 通过。2192 项已包含本轮 7 项新回归，较上一轮 2185 项增加 7 项。
- **静态与界面检查（S2-FIX6 本轮）**：`evidence/s2-fix6-tsc.log` 通过；修改文件定向 ESLint `evidence/s2-fix6-eslint.log` 为 `0 errors / 6 warnings`（全部为既有测试文件 `setTimeout` 提示，本轮新增及修改文件无错误无告警）；`evidence/s2-fix6-check-ui.log` 通过；`evidence/s2-fix6-check-prompts.log` 59+28 离线样例通过；`node scripts/memory-v2-s2/check-evidence.mjs` 通过（`evidence/s2-fix6-sanitize.log`，`sanitize check passed`）。
- **S2-FIX5 历史记录（保留原证据路径，不作为本轮复跑结果；当前复跑以本轮 `evidence/s2-fix6-*` 为准）**：
- **S2-FIX5 红测（历史）**：`evidence/s2-fix5-red-tests.log` / `.exit`，修复前运行新增回归（`s2Fix5.test.ts` 与 `memoryV2Fix5.test.tsx`）为 `tests 8 / pass 3 / fail 5 / cancelled 0 / skipped 0`，退出码 1；5 项失败分别对应关系1a、关系1b、关系1c、常驻2a 与表单2a，3 项通过为正向基线（表单2b、表单2c、常驻2b）。确为本轮先写回归后修复前归档，未复用旧日志。
- **S2-FIX5 本轮绿测（修复后）**：`evidence/s2-fix5-green-tests.log` / `.exit`，新增回归 `tests 8 / pass 8 / fail 0`，退出码 0；**完整阶段 V2 套件使用通配符 `src/orchestration/memoryV2/tests/*.test.ts` 与 `src/interaction/tests/memoryV2*.test.ts*` 完整收集全部 22 个测试文件**，`evidence/s2-fix5-v2-suite.log` 为 `tests 94 / pass 94 / fail 0 / cancelled 0 / skipped 0`（此前 86 项加本轮 8 项）；合并既有重启与超时测试 `evidence/s2-fix5-merged-tests.log` 为 `tests 128 / pass 128 / fail 0 / cancelled 0 / skipped 0`（94+24+10）；旧回归 `evidence/s2-fix5-regression.log`，162 项中 160 通过、2 跳过、0 失败；通信层 `evidence/s2-fix5-communication.log`，255/255；原话排除与索引回归 `evidence/s2-fix5-semantic.log`，15/15。
- **S2-FIX5 完整代理套件（本轮归档）**：`evidence/s2-fix5-test-agent.log`，`tests 2185 / pass 2177 / fail 0 / cancelled 1 / skipped 7`，退出码 1；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单独复跑 `evidence/s2-fix5-subagent-skills.log` 10/10 通过。本轮完整代理日志已归档，2185 项已包含本轮 8 项新回归，较上一轮 2177 项增加 8 项。
- **S2-FIX5 历史记录**：以下 S2-FIX4、S2-FIX3 条目为各批次当时归档结果，保留原证据路径，不作为本轮复跑结果；当前复跑以本轮 `evidence/s2-fix5-*` 为准。
- **S2-FIX4 红测（历史）**：`evidence/s2-fix4-red-tests.log` / `.exit`，修复前运行新增回归 `tests 6 / pass 0 / fail 6`，退出码 1；确为该批先写回归后修复前归档，未复用旧日志。
- **S2-FIX4 本轮绿测（修复后）**：`evidence/s2-fix4-green-tests.log` / `.exit`，新增回归 `tests 6 / pass 6 / fail 0`，退出码 0；**完整阶段 V2 套件使用通配符 `src/orchestration/memoryV2/tests/*.test.ts` 与 `src/interaction/tests/memoryV2*.test.ts*` 完整收集全部 20 个测试文件**，`evidence/s2-fix4-v2-suite.log` 为 `tests 86 / pass 86 / fail 0 / cancelled 0 / skipped 0`，已包含此前遗漏的 `s2Fix3Entries.test.ts` 的 1c、1d、3d、3e 四项及本轮 6 项；合并既有重启与超时测试 `evidence/s2-fix4-merged-tests.log` 为 `tests 120 / pass 120 / fail 0 / cancelled 0 / skipped 0`；旧回归 `evidence/s2-fix4-regression.log`，162 项中 160 通过、2 跳过、0 失败；通信层 `evidence/s2-fix4-communication.log`，255/255；原话排除与索引回归 `evidence/s2-fix4-semantic.log`，15/15。
- **阶段命令勘误**：上一版报告/命令记录中的阶段命令只列出 76 项所在测试文件，遗漏 `src/orchestration/memoryV2/tests/s2Fix3Entries.test.ts` 的 1c、1d、3d、3e 四项；归档的 76/76 结果属实但“阶段全部”表述有误。这四项在当轮新增绿测（14/14）与完整代理日志中实际运行、没有漏测；本轮已改用上述通配符完整收集 20 个文件，并以 86/86 复跑确认。后续阶段测试命令必须保持通配符或完整文件列表，避免再次漏项。
- **完整代理套件（本轮归档）**：`evidence/s2-fix4-test-agent.log`，`tests 2177 / pass 2169 / fail 0 / cancelled 1 / skipped 7`，退出码 1；唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单独复跑 `evidence/s2-fix4-subagent-skills.log` 10/10 通过。本轮完整代理日志已归档，2177 项已包含本轮 6 项新回归。
- **历史 S2-FIX3 红绿与证据缺口勘误**：历史归档 `evidence/s2-fix3-red-tests.log` 为 14 项全部失败；`evidence/s2-fix3-green-tests.log` 为 14/14；旧回归 160 通过/2 跳过；通信 255/255；原话与索引 15/15。完整代理历史第二次归档 `evidence/s2-fix3-test-agent.log` 为 `tests 2171 / pass 2163 / fail 0 / cancelled 1 / skipped 7`，取消项单跑 10/10。按报告首次完整代理套件各项合计应为 `tests 2171 / pass 2162 / fail 1 / cancelled 1 / skipped 7`（失败项为 `memoryV2Center.test.tsx` 3 秒等待超时，取消项为 `subagentSkills`），但**首次原始日志未归档，无法独立证实该次结果及界面单跑结果；本报告如实标注该证据缺口，不补造日志或统计**。
- **静态与界面检查（S2-FIX5 本轮）**：`evidence/s2-fix5-tsc.log` 通过；修改文件定向 ESLint `evidence/s2-fix5-eslint.log` 为 `0 errors / 6 warnings`（均为既有测试文件 `setTimeout` 提示）；`evidence/s2-fix5-check-ui.log` 通过；`evidence/s2-fix5-check-prompts.log` 59+28 离线样例通过；`node scripts/memory-v2-s2/check-evidence.mjs` 通过（`evidence/s2-fix5-sanitize.log`，`sanitize check passed`）。历史 `evidence/s2-fix4-tsc.log`、`s2-fix4-eslint.log`、`s2-fix4-check-ui.log`、`s2-fix4-check-prompts.log`、`s2-fix4-sanitize.log` 保留原样。
- **报告与映射勘误**：`s2-mapping.csv` 保持 29 行六列，更新本批复验批次（S2-FIX6）、相关子集测试名称与本轮证据路径，未改变“任何 M 项均未整项通过”的结论；撤回 S2-FIX2、S2-FIX3 关于权限/数据边界完成的不准确总括表述，所有自动化通过只代表当前虚构隔离回归，不等同于真实权限与数据边界整体通过。本轮同时确认新阶段命令使用通配符收集 24 个测试文件（101 项），未再遗漏既有测试文件。
- **未复跑项（本轮）**：`npm run build`（会覆盖原有 `main.js`/`styles.css` 发布产物）、全局 `npm run lint`（历史错误位于原有未跟踪 `output/*.mjs`，本批仅定向 ESLint）、`npm test` 汇总脚本（完整代理、通信套件与脚本测试部分未改）。未启动真实 Obsidian、真实模型、网络、真实签名目录或钥匙串；全部测试、检查命令均已结束，临时资料已清理。S2-FIX6 红测/绿测日志为本轮新归档，保留 S2-FIX5 及此前全部历史日志；测试日志中的系统临时路径已替换为 `<tmp>`，工作区路径替换为 `<repo>`。

## 八、M 子项映射与完成状态

逐条映射见 [`s2-mapping.csv`](./s2-mapping.csv)。**任何 M 项都未整项标为通过**：本阶段只覆盖数据层与本批接线的自动化子集；真实模型、真实宿主截图、缓存、深度工具、后台、旧库导入和最终切换均未实施或未测。现有自动化通过不能替代真实权限与数据边界验证。

## 九、已完成、未完成与风险

**已完成（本批范围）**：S2-FIX6 审核问题（直接来源失效/屏蔽/排除/原话变化后的常驻资格统一核验与预览/直接设置/编辑提交一致拦截、预览到提交之间撤权的实时与事务复核、非结论编辑保留原证据与屏蔽约束、区分直接来源失效与上游依赖失效、保留合法取消常驻/独立新结论/正常编辑）的修复、本轮红测归档与修复后绿测；S2-FIX5 关系版本核验与依赖常驻、S2-FIX4 依赖统一核验与来源真实谱系分支防绕过，以及此前 S2-FIX1～S2-FIX3 的历史能力保持，并通过本轮完整阶段 V2 套件（24 文件 101 项）、合并套件（135 项）、旧回归、通信层、原话/索引与完整代理套件（2192 项）中的自动化检查。

**未完成或未测（不得视为通过）**：
- 真实 Obsidian 宿主的视觉/窄屏/主题/键盘走查与截图（阶段 6），未启动宿主。
- 真实应用安装/卸载生命周期、真实签名目录/钥匙串与真实目录迁移、真实多进程文件竞争；本批以模拟宿主、真实服务装配、真实会话存储与单进程双实例/SQLite 事务回归验证。
- 真实模型、网络、BGE 向量、缓存命中、费用与效果评测（M10、M13～M17、M22、M24）不属于阶段 2，未测。
- 第三阶段双块、第四阶段工具/深度、第五阶段后台与旧库导入、第六阶段完整中心、第七阶段切换均按约束未实施；未改默认管线。

**主要风险**：
- 完整代理套件仍有既有 `subagentSkills` 并发超时取消项（单独复跑 10/10 通过），完整套件退出码为 1；历史 S2-FIX3 首次全量并发亦曾出现一次 `memoryV2Center` 等待超时，且首次原始日志未归档，说明并发负载下界面测试等待敏感；当前不能表述为全绿。
- 未运行完整构建与全局 lint；`main.js`/`styles.css` 及原有 `output/*.mjs` 未改动，导致构建产物未验证。
- 最小表单仍为阶段 2 验证入口，完整记忆中心的窄屏导航、三语逐页校对与全部筛选交互留给阶段 6。
- 真实宿主授权/目录/密钥与多进程并发、排除偏好恢复后的记录复核时机仍需后续真实环境验收；本批未宣称已证明完全无遗漏。

## 十、工作树与收尾确认

- 仅在允许工作目录内操作；未访问原工程、真实用户会话、真实密钥或外部服务；未执行任何 Git 提交、暂存、重置、清库、合并、推送或删除用户文件；未派生其他子代理，未向其他会话发消息。
- 第一阶段目录 `docs/agent-memory-v2/s1-impl/`、`scripts/memory-v2-s1/` 与原始规格文件（`docs/agent-memory-v2/README.md`、`记忆系统提示词设计与实现规范.md`、`prompts/`、`acceptance.csv`、`memory-center.html`）、第一阶段原始证据保持原样；`main.js`、`styles.css` 未被本批构建覆盖；原有用户改动保留。上一轮独立核对记录（1,149 个起始文件无缺失、18 个已有文件相关变化、原规格/第一阶段材料/发布产物保留）继续保留；本轮未独立重建该起始文件清单，仅确认本批未删除任何仓库文件、未改动原规格或发布产物，工作树原有未提交/未跟踪改动及既有删除项均非本批操作。
- 本批新增与修改路径见第〇、一、三、五节（明确区分 S2-FIX6 本轮增量、S2-FIX5/S2-FIX4/S2-FIX3 历史增量以及原有/上一阶段文件）；本轮同步更新了 `src/interaction/memoryV2/MemoryV2Center.tsx` 在预览发起、屏蔽/核验来源及提交失败时清理过期预览与确认状态，并已在真实渲染表单回归中验证。
- 所有子代理、测试、构建与后台任务在收尾前均已结束。