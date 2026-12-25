# Scribe Ai 记忆系统 V2 · 第四阶段 S4-IMPL 交付报告

> 第五轮复审未通过。本轮仅修复已保存的业务规则被误当成保密材料的问题。请查阅[第十一节](#s4-fix6)、[复跑说明](commands-and-evidence.md#s4-fix6)和[命令索引](evidence/fix6-commands.txt)。前十节均为各批次当时的记录。

**范围**：第四阶段“工具”（S4-IMPL）。在第二、三阶段 S2-FIX6 / S3-FIX4 数据层、双块快速路径和协议适配结果之上，实现两项既有长期记忆工具的 V2 声明、转换、校验和执行；深度回忆受限执行器及同步/并行交付；写入预览与真实宿主确认界面；工具回执引用投影、持久化、恢复和脱敏；用量用途扩展与阶段自动化回归。**没有提前实施第五阶段后台提取/整理/旧库导入、第六阶段完整记忆中心或第七阶段旧管线切换；默认运行时仍为旧管线，旧记忆工具与旧管线保持互斥兼容。**

**结论（原 S4-IMPL，保留历史记录；S4-FIX1 更新见第六节）**：第四阶段新增 30 项自动化测试全部通过（`evidence/s4-green-tests.log`，退出码 0）；第二至四阶段记忆 V2 与真实协议/界面回归 180/180 通过；旧记忆管线与记忆界面回归 202/202 通过；通信层 255/255 通过；类型检查、第四阶段改动文件定向 ESLint（0 错误 0 警告）、界面检查、发布检查、提示词离线校验（59+28）与隔离生产打包均通过；原发布产物 `main.js`/`styles.css` 哈希未变。完整代理套件 `npm run test:agent` 为 `tests 2283 / pass 2275 / fail 0 / cancelled 1 / skipped 7`，最终 `npm test` 为 `tests 2539 / pass 2531 / fail 0 / cancelled 1 / skipped 7`，退出码均为 1，唯一取消项仍是既有 `subagentSkills` 10 秒并发超时（单独复跑 10/10 通过）。上述自动化只证明虚构隔离资料与本地协议捕获路径通过，**不等于真实 Obsidian 宿主、真实模型/网络、真实 BGE 推理或真实服务端缓存命中通过；不将任何 M 项整项标为通过。**

## 一、实际改动/新增路径及职责

> 当前工作树含用户原有未提交/未跟踪内容及第一至三阶段材料；本次只改动下表路径，未删除、回退或覆盖用户原有文件、前序阶段原始证据、原规格、提示契约、验收表或既有发布产物。

### 1. 本批新增路径

| 路径 | 职责 |
|---|---|
| `src/orchestration/memoryV2/toolTypes.ts` | 第四阶段共享类型：SearchMemory 输入/结果、WriteMemory 输入/结果/预览、深度输入/输出、深度任务与限额选项 |
| `src/orchestration/memoryV2/toolContract.ts` | 2.0.0 固定工具描述、深度系统/用户提示正文、Draft 7 本地与模型输入声明、搜索/写入结果严格形状校验、深度载荷序列化与严格 JSON 对象解析 |
| `src/orchestration/memoryV2/searchOps.ts` | V2 查询引擎：快速/详情/关联/时间线/来源六模式（深度委派执行器）、可见集合过滤与实时来源核验、精确引用别名、详情截断、来源摘录外发许可、日期与条数限制、证据包构建 |
| `src/orchestration/memoryV2/writeOps.ts` | V2 写入引擎：逐字原话与动作校验、目标/旧版本核对、范围与常驻规则、可取消预览待办、确认绑定身份/任务/工作区/版本/授权复核、幂等去重、撤销令牌与全部目标版本校验、硬清除仅保留管理入口 |
| `src/orchestration/memoryV2/deepOps.ts` | 受限深度执行器：独立授权与接收方绑定、固定两段消息、过滤后的卡片/证据包、输入与输出上限、严格输出与引用核验、事务额度预留/失败归还/派发后计费、日/月/任务限额、取消/超时/暂停、并行任务与动态块交付、用量不落正文 |
| `src/orchestration/memoryV2/toolReceipts.ts` | 两个工具的引用回执运行时与持久格式：内部标记、结果快照、引用/版本/范围/来源指纹/目标/工作区/接收方/授权绑定、重启恢复与 stale 降级、分段完整性与顺序校验 |
| `src/tools/memoryV2Tools.ts` | 两项 V2 工具定义：固定描述与输入/输出契约、入口可见性、深度独立网络审批、写入回调宿主预览、回执元数据 |
| `src/interaction/memory/MemoryV2WritePreview.tsx` | 真实宿主可取消写入预览弹窗与组件：确认/取消按钮、明确“尚未保存”、确认后显示真实结果、不把预览显示为已保存 |
| `scripts/memory-v2-s4/build-isolated.mjs` | 隔离生产打包脚本：沿用仓库生产配置与校验，产物写入临时目录，不覆盖根目录发布产物 |
| `scripts/memory-v2-s4/check-evidence.mjs` | 第四阶段文档/脚本/证据脱敏检查脚本 |
| `src/orchestration/memoryV2/tests/s4ToolContract.test.ts` 等 7 个文件（见下） | 第四阶段服务层、接线层与回执回归测试 |
| `src/runtime/tests/s4MemoryProtocol.test.ts` | 真实 OpenAI 协议适配器本地捕获：主请求工具回执 JSON 与脱敏、深度固定两段请求与用量账本 |
| `src/interaction/tests/memoryV2Preview.test.tsx` | 写入预览界面状态与取消/确认交互测试 |
| `docs/agent-memory-v2/s4-impl/**` | 本报告、命令与实测、M 子项映射与脱敏证据 |

### 2. 测试新增清单

`src/orchestration/memoryV2/tests/s4ToolContract.test.ts`、`s4SearchOps.test.ts`、`s4WriteOps.test.ts`、`s4DeepOps.test.ts`、`s4ToolWiring.test.ts`、`s4DeepWiring.test.ts`、`s4ReceiptWiring.test.ts`，以及 `src/runtime/tests/s4MemoryProtocol.test.ts`、`src/interaction/tests/memoryV2Preview.test.tsx`。

### 3. 本批修改的既有路径（最小增量；工作树其余改动均属用户原有内容）

| 路径 | 改动 |
|---|---|
| `src/orchestration/memoryV2/internal.ts` | 服务选项增加可选深度执行器配置 |
| `src/orchestration/memoryV2/service.ts` | 装配搜索/写入/深度/回执运行时；新增查询、深度预检/任务/交付、写入预览确认、回执签发/投影/校验方法 |
| `src/orchestration/memoryV2/settings.ts` | 插件设置增加可选深度接收模型/暂停/并行/限额配置，默认仍仅 `{runtime:'legacy'}` |
| `src/orchestration/memoryV2/db.ts` | 库结构版本 3：增加待确认写入、撤销令牌、深度任务表；旧库只补表不改写既有记录与设置 |
| `src/orchestration/memoryV2/tests/s4DeepOps.test.ts` 等 | 测试内时钟/取消竞态修复与补充断言；未放宽既有业务标准 |
| `src/tools/memoryTools.ts` | 保留旧 `memoryTools`；新增按运行时选择新旧工具定义的工厂（旧管线默认不变） |
| `src/tools/index.ts`、`src/services.ts` | 工具层可按真实运行模式切换；服务装配深度接收方、发送通道、费用与限额 |
| `src/tools/executor.ts`、`src/runtime/agentLoop.ts` | 工具结果与消息携带 V2 回执引用元数据；上下文许可随插话同步 |
| `src/tools/toolVisibility.ts` | V2 入口可见性：主 Agent 读写、普通对话仅写、计划/侧聊/子代理/审查/自动化等关闭；保留旧管线可见性 |
| `src/tools/toolWindow.ts` | 保存窗口表面（含权限与固定工具契约版本），固定工具契约变化重建、同权限跨轮/重启复用 |
| `src/orchestration/context/contextBuilder.ts` | 实时计算入口/授权/开关交集与固定工具；首轮推荐、专用清单、满窗口、延迟搜索与重建保留固定工具；回执投影与交付引用、发送前复核、证据标记、并行深度尾块合并与条数/预算限制 |
| `src/orchestration/context/contextDelivery.ts` | 新增工具回执引用分段交付格式校验、合并与派发去重 |
| `src/orchestration/context/conversationHistory.ts` | 区分 V2 写入回执批次与旧写入批次：V2 按引用恢复，旧批次保留既有整批省略并修正旧 WriteMemory 结果安全省略 |
| `src/orchestration/sessionController.ts` | 提交/排队/重校验授权携带深度接收方；写入预览由真实观察者提供确认/取消动作；主会话落盘前把 V2 回执正文替换为引用标记 |
| `src/interaction/retrievalUi.ts` | 界面提交捕获授权时一并绑定深度接收方 |
| `src/interaction/App.tsx`、`src/interaction/components/ApprovalView.tsx` | 写入预览回调接入真实 Modal；深度审批类型展示 |
| `src/types.ts` | 记忆工具许可、回执引用元数据、预览回调、深度审批类型、`memory-deep` 用量类别 |
| `src/tools/support/approvalDecision.ts` | 深度审批归属网络影响 |
| `src/orchestration/usageStats.ts`、`src/orchestration/storage/usageLedger.ts`、`src/interaction/usage/UsageMetrics.tsx`、`src/interaction/usage/usageSettingsText.ts` | 新增深度回忆用量分类、账本白名单、汇总与三语文案 |

## 二、测试过程、命令与结果

详见 [`commands-and-evidence.md`](./commands-and-evidence.md)。核心结果：

- **红测**：实现前先运行四个服务/契约测试文件，退出码 1，全部失败（`evidence/s4-red-tests.log`）。
- **绿测**：第四阶段全部 30 项通过，退出码 0（`evidence/s4-green-tests.log`），命令为 `TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4*.test.ts src/runtime/tests/s4MemoryProtocol.test.ts src/interaction/tests/memoryV2Preview.test.tsx`。
- **完整回归**：原报告 180 项漏列 13 项早期界面/授权测试（本轮已按实际命令补全并更正为记忆 V2 与第四阶段回归 206/206，其中包含本轮新增 15 项；旧记忆/界面 202/202；通信层 255/255）。
- **完整套件**：`npm run test:agent` 2283 项 2275 通过/0 失败/1 取消/7 跳过；最终 `npm test` 2539 项 2531 通过/0 失败/1 取消/7 跳过，取消均为既有 `subagentSkills` 并发超时，单跑 10/10 通过。
- **静态与打包**：`npx tsc -noEmit -skipLibCheck`、定向 ESLint、`npm run check:ui`、`npm run check:release`、`node docs/agent-memory-v2/prompts/check.mjs`（59+28）、隔离生产打包与证据脱敏检查均通过；全局 `npm run lint` 退出码 1（4 个既有 `output/*.mjs` 错误、7 个既有警告，与基线一致）。`main.js`/`styles.css` 哈希未变。

## 三、脱敏证据位置与 M 子项映射

- 证据目录：`docs/agent-memory-v2/s4-impl/evidence/`（日志、退出码、隔离打包结果、原产物哈希、环境信息、脱敏检查）。
- 逐条映射：`docs/agent-memory-v2/s4-impl/s4-mapping.csv`。**本阶段只完成工具与深度相关自动化子项；所有 M 项均未整项标为通过**，未测项包括真实宿主入口/弹窗截图、真实模型语义与费用、真实服务端缓存、真实 BGE、完整自动压缩、第五至七阶段能力等。

## 四、已完成、未完成、未测宿主项与风险

**已完成**：
- 两项工具 V2 固定声明与执行：主 Agent 读写、普通对话仅写、其他入口关闭；首轮、聚焦清单、满窗口、原生延迟、重启与重建均保留固定工具；权限或契约变化重建；旧管线默认与互斥、旧单查询兼容、旧写入参数与未声明调用拒绝。
- 本地查询五模式与深度模式：范围过滤、条件/日期/条数、精确引用、详情截断与来源摘录许可、一层关联、时间线、空结果与统一不可用；不泄漏越权标题或计数。
- 写入工具：逐字原话与动作校验、目标/版本核对、范围/常驻规则、可取消宿主预览与确认绑定、确认幂等与并发保护、授权撤权失效、仅设常驻不伪造版本、更正/取代/停用/忘记/撤销全链路、硬清除保留管理入口。
- 深度执行器：独立授权/接收方、单独网络审批、固定两段请求、过滤证据包、严格输出与引用核验、输入/输出预算、事务额度预留与释放、派发后失败计费、任务/日/月限额重置、取消/超时/暂停、用法账本 `memory-deep`、不递归/不写回/不静默切换、并行结果只入下一已有请求动态块一次且不超条数、关闭尾块改走同步回执。
- 回执引用：仅引用与必要状态持久化、20 条上限、分段按序原子校验、混合工具批次配对、旧格式省略、失效/版本变化/撤权返回无正文 stale、重启恢复、主动回执尾块去重、请求与记录脱敏、预览不显示为已保存。
- 用量分类、测试与隔离打包证据。

**未完成/未测（不得视为通过）**：
- 真实 Obsidian 宿主：写入预览 Modal、审批界面、聊天反馈行、真实窗口切换/分叉/压缩端到端界面未联测或截图；界面只完成组件测试与静态样式/本地化检查。
- 真实模型与外网：主模型与深度模型真实响应、语义引用判断、真实费用/未知费率界面、真实服务端缓存命中与读量、超时/限流真实表现均未联测；协议测试使用本地捕获传输。
- 真实内置 BGE 加载/安装/超时与真实本地 SQLite 宿主环境未联测（沿用第三阶段基线）。
- 阶段 5 后台提取/裁决/整理/主题/召回索引/旧库导入、阶段 6 完整记忆中心与聊天反馈/设置/用量页面、阶段 7 切换与旧代码退出均未实施。
- 保温专门针对 V2 工具回执的独立联测未新增；现有第三阶段保温回归通过，但真实缓存效果不可测。
- 完整自动压缩、真实会话分叉与超过 100 份旧主题迁移等补充组合沿用既有阶段回归，未新增真实宿主证据。

**主要风险**：
- 完整套件 1 项既有 `subagentSkills` 并发超时取消使 `npm test`/`test:agent` 退出码为 1；单跑通过，非本阶段引入。
- 全局 lint 仍被工作树原有未跟踪 `output/*.mjs` 拖红；改动文件定向 ESLint 通过。
- 深度结果尾部合并依赖快速召回选择校验规则（条件、可信类别等）；真实模型返回与真实设置组合仍需产品联测。
- 工具调用参数中仍按既有会话事件保存模型传入的写入内容；记忆正文副本只避免新增到回执、交付、诊断与记录脱敏对象中，不能据此声称会话事件本身不含用户输入。

## 五、工作树与收尾确认

- 全程仅在当前隔离工作树内操作；未访问原工程、其他会话、真实用户数据、真实会话目录、密钥或外部服务；未外发数据。
- 未执行任何禁用 Git 操作：未提交、未暂存、未重置、未清理、未合并、未推送、未发布、未执行真实迁移；未修改授权设置或绕过安全控制。
- 未改写 `docs/agent-memory-v2/README.md`、提示词规范、`prompts/`、`acceptance.csv`、`memory-center.html`、第一至三阶段原始证据及用户原有内容；未覆盖既有发布产物（`main.js`/`styles.css` 哈希与开始前一致）。
- 测试临时目录与隔离构建目录均已清理；无遗留测试进程。
- **所有子代理、测试、构建与后台任务均已结束**：本代理未派发其他子代理、未向其他会话发消息、未调用外部代理；所有自动化测试、隔离打包与后台命令均已结束（后台测试任务已完成并清理）。

## 六、S4-FIX1 修复批次（本次增量）

**范围**：针对第四阶段 S4-IMPL 初审不通过的 11 组问题（写入/遗忘/撤销授权误改、确认取消竞争与待办绑定、清除残留与反馈刷新、主动查询有效性交集、原文与深度网络权限、深度输入/结果裁减与失效、同步/并行交付去重、超时/撤权/暂停与跨日月额度、敏感工具参数泄漏、回执恢复绑定与分段/小窗口、工具硬上限与集成证据）在本工作树内完成修复、回归测试与文档修正；未提前实施第五至七阶段产品功能，未改写原规格、提示契约、验收表、原型或前序阶段原始证据。

### 6.1 实际改动路径（均为本轮增量）

- 新增：`src/orchestration/memoryV2/sanitize.ts`、`src/orchestration/memoryV2/tests/s4Fix1.test.ts`、`src/orchestration/memoryV2/tests/s4Fix1Wiring.test.ts`、`src/interaction/tests/memoryV2Fix1.test.tsx`。
- 记忆 V2 内核：`src/orchestration/memoryV2/writeOps.ts`、`db.ts`、`searchOps.ts`、`deepOps.ts`、`toolReceipts.ts`、`service.ts`、`toolTypes.ts`、`types.ts`、`settings.ts`、`capture.ts`、`grants.ts`、`grantsOps.ts`、`grantRows.ts`、`sources.ts`、`recordWrite.ts`。
- 工具与宿主接线：`src/tools/memoryV2Tools.ts`、`src/tools/toolWindow.ts`、`src/tools/executor.ts`、`src/tools/toolInvocation.ts`、`src/services.ts`、`src/orchestration/sessionController.ts`、`src/orchestration/context/contextBuilder.ts`、`src/orchestration/context/conversationHistory.ts`、`src/orchestration/context/runSummary.ts`、`src/orchestration/context/toolResultBudget.ts`、`src/runtime/modelCoordinator.ts`、`src/runtime/agentLoop.ts`、`src/runtime/toolCoordinator.ts`、`src/types.ts`、`src/interaction/retrievalUi.ts`。
- 界面：`src/interaction/memory/MemoryV2WritePreview.tsx`、`src/interaction/components/MemoryFeedbackRow.tsx`、`src/interaction/components/ChatConversationBody.tsx`。
- 既有测试仅按新安全语义更新断言：`src/orchestration/memoryV2/tests/s4SearchOps.test.ts`、`s4ReceiptWiring.test.ts`、`s4ToolWiring.test.ts`、`src/interaction/tests/memoryV2Preview.test.tsx`（新增常驻/共享明确勾选）。其余工作树原有未提交与未跟踪内容全部保留。

### 6.2 逐组修复摘要

1. **写入授权**：`writeOps.ts` 将动作、对象与内容绑定到真实直接输入的连续原文区间；名词“会议记录”不再视为记住指令；引文必须同时含动作与内容，正文须锚定在引文内；目标按内容唯一匹配并拒绝同词歧义；撤销对象须对应原操作目标；插话取消优先阻断；普通对话修改个人共享必须预览确认；去重绑定用户、任务、输入区间、动作、对象、内容版本。
2. **待办与并发**：`pending_writes` 增加授权编号与输入键，确认/取消经串行化与条件更新原子抢占唯一状态；绑定身份、库、工作区、会话、任务、目标版本与原授权；跨区列表不再暴露原话正文；旧预览在关闭重开或新授权后失效；已确认重试不再产生新待办；插话后重试仍对应原操作。
3. **清除与反馈**：终结待办清除原话/正文；彻底清除同事务清理关联待办、撤销副本、操作结果与遗留引用（直接只读查库扫描全部表无唯一原话）；遗忘首次回执保持 applied，撤写权限后回执不再给撤销凭据；预览确认后投影刷新为 applied；预览界面展示可见范围、容量与超额、共享/常驻明确勾选，关闭即取消；反馈解析新写入字段，动作取自工具调用、状态与撤销资格取自本地操作记录，旧反馈保持只读兼容。
4. **查询有效性**：查询、详情、关联、时间线、来源、深度选材与回执复核共用同一有效性、条件、日期、范围与冲突判定；编号与问题取交集；冲突项详情/来源/关联与旧引用一律不可用；深度按 after/before 过滤且无候选时不外发、不预留。
5. **原文与深度网络权限**：授权新增原文转交标记（主模型/深度模型分别绑定接收方）；来源核验回调携带用途与具体接收方；未获原文许可仅发送卡片；深度审批展示实际地址、协议、材料类别、字数、费用与限额；审批包摘要绑定材料与接收方，变化即 stale；真实工具执行器在初始权限为假、审批时变为假均拒绝；真实 OpenAI 适配器按完整路径边界（拒绝 `/v1-other`）、协议、连接指纹与查询参数核验接收地址。
6. **深度输入/结果**：裁到零卡直接跳过且不预留；混合伪造引用删除无依据事实及依赖推断、建议并重算有效选择；完成时核对实际发出的完整卡片快照；深度授权撤销后分析回执投影失效；结果预算可配置并受工具剩余空间上限约束。
7. **同步/并行交付**：任务持久记录交付通道，只有并行任务进入尾块收集；同步结果不重复进尾块也不标记并行已交付；并行卡片只在最终实际发出时确认一次，任务选择只保留普通快速召回，下一次普通往返不再继承；pending 回执对 delivered 状态不再变 stale；任务结束释放内存分析，面板在有效权限内解析结果。
8. **超时/撤权/额度**：超时、撤权、暂停与任务结束及时中止等待并拒绝迟到结果；未知派发保留额度；释放按原预留的任务/日/月键原子递减；真实派发失败与重试分别计费；取消/超时不等待忽略信号的发送通道返回。
9. **敏感参数**：助手记忆工具参数、原始协议块、工具审计、审批请求/决定与展示、历史投影统一脱敏；含签名混合批次丢弃无法局部改写的协议块并保留脱敏调用配对；会话文件、审计、请求快照与压缩摘要均排除查询、原话和正文；真实用户输入仍按原规则保存。
10. **回执恢复**：绑定工具、令牌、调用号、任务、目标、会话、工作区、接收方、授权与模板版本；跨任务/跨会话/错令牌/错调用号安全失效；超限单条回执按完整条目分段，每段不超过 60 KiB；同组须连续、同锚点、无跨段重复、片段完整；小窗口组装按完整证据组裁成合法 JSON 并保存实际交付引用。
11. **工具窗口与集成**：工具窗口实施 128 项硬上限，优先保留控制与固定记忆工具、裁掉可选推荐，必要工具仍不足时标记不可用、清空声明并拒绝直接与间接调用；执行前复核使用场景允许集合并排除硬上限裁掉/不可用的工具；模型响应始终回报实际允许工具集合，非聚焦模式同样拒绝未声明调用；补充真实协议路径边界、小窗口、签名混合、未发出/无后续、撤权与预算等回归与证据。

### 6.3 本轮验证结果

详见 [`commands-and-evidence.md`](./commands-and-evidence.md) 第四节与 `evidence/fix1-*`。说明：原始 S4-IMPL 实现是未跟踪工作树文件，修复开始前未另存独立基线快照，因此无法在完成后重跑“修复前原始实现”的完整红测；本轮在实现迭代中真实触发并修复了若干失败（交集返回 unavailable、面板结果 stale、发送前回执引用不一致等，详见 `evidence/fix1-intermediate-red-failures.log`），随后以新增 15 项回归与既有回归共同验收。未伪造修复前红测日志。

- 新增 S4-FIX1 回归：15/15 通过（`evidence/fix1-fix1-tests.log`）。
- 记忆 V2/第四阶段及早期界面回归：206/206 通过（`evidence/fix1-memoryv2-regression.log`；含本轮新增 15 项与早期授权捕获/界面测试）。
- 旧记忆与旧界面回归：202/202；保温重启＋子代理技能：34/34；通信层：255/255。
- 类型检查、定向 ESLint（0 错误；仅 6 条既有测试文件 warning）、界面检查、发布检查、提示词离线校验 59+28、隔离生产打包与原产物哈希未变均通过。
- 完整代理套件：退出码 1；2297 项中 2289 通过、0 失败、1 取消（既有 `subagentSkills` 并发超时）、7 跳过；全套 `npm test`：退出码 1；脚本 78/78；全部 2552 项中 2544 通过、0 失败、1 取消、7 跳过。

### 6.4 未完成、未测与风险

- 未使用真实 Obsidian、真实模型、外网、真实用户资料、真实会话目录或真实费用；所有断言为本地虚构隔离测试、内存捕获传输或隔离 SQLite。
- 小窗口与真实协议路径使用本地捕获传输/真实组装器验证，不等于真实服务端行为、真实缓存命中或真实模型语义效果。
- 未新增真实宿主截图、三语界面联测、真实压缩换窗端到端、真实保温缓存效果或第五至七阶段功能；完整 M 项均未整项标为通过。
- 未声明调用的运行时允许集合采用“当前场景/权限允许集合减去硬上限裁掉与整体不可用工具”，以保留既有工具推荐与工具面基线；未知、无权、被硬上限裁掉、整体不可用以及聚焦模式下的未声明工具均被拒绝（直接与间接调用）。
- 原始红测归档缺口如上；本轮阶段性失败与修复记录仅按实际运行如实记录。


## 七、S4-FIX2 修复批次（针对 S4-FIX1 首次复审不通过）

**范围**：针对 S4-FIX1 第一次复审不通过的 11 组问题与测试/证据三项修正要求，在隔离工作树内完成修复、先红后绿回归、脱敏证据与文档更正。未进入第五阶段，未改写原规格、提示契约、验收表、原型、第一至三阶段原始证据或用户原有内容；未执行任何禁用 Git 操作，未访问原工程、其他会话、真实用户数据或外部服务。

### 7.1 改动路径（区分本轮增量）

- 新增测试与界面路径：`src/orchestration/memoryV2/tests/s4Fix2.test.ts`、`src/orchestration/memoryV2/tests/s4Fix2Wiring.test.ts`、`src/interaction/tests/memoryV2S4Fix2.test.tsx`、`src/interaction/tests/memoryV2S4Ui.test.tsx`（从 `memoryV2Fix1.test.tsx` 移出的 S4 界面测试并修正旧反馈只读预期）、`src/interaction/memoryV2/DeepMemoryPanel.tsx`。
- 本轮修改的生产路径：`src/orchestration/memoryV2/writeOps.ts`、`db.ts`、`settings.ts`、`toolTypes.ts`、`types.ts`、`toolReceipts.ts`、`searchOps.ts`、`deepOps.ts`、`service.ts`、`sanitize.ts`；`src/orchestration/context/contextBuilder.ts`、`src/orchestration/sessionController.ts`、`src/tools/conversationTools.ts`、`src/tools/toolCatalog.ts`、`src/interaction/retrievalUi.ts`、`src/interaction/components/MemoryFeedbackRow.tsx`、`ChatConversationBody.tsx`、`ChatTurn.tsx`、`ExecutionView.tsx`、`src/interaction/locales/messages.ts`。
- 本轮测试修正：`src/interaction/tests/memoryV2Fix1.test.tsx` 恢复为两项 S2 测试（依据 `evidence/s4-old-memory-regression.log:19–20` 与 S2 审查范围**完整重建**，不是原件原样副本）；`src/orchestration/memoryV2/tests/s4Fix1.test.ts` 将超时/撤权/暂停改为从实际传输进入点计时或确定性中断信号断言（撤权去掉 1000ms 放宽；超时/暂停为 180ms）；`src/orchestration/memoryV2/tests/s4DeepOps.test.ts` 将 S4-DEEP 3 更新为“未确定派发取消保留额度”并保留派发后失败计费；`src/orchestration/tests/toolSurface.test.ts`、`src/orchestration/tests/sessionController.test.ts`、`src/runtime/tests/recallReplayRestart.test.ts` 仅调整输入措辞以显式声明对话/命令/SearchLocal 工具，保留原断言；`src/orchestration/memoryV2/tests/s4Fix2*.test.ts`、`src/interaction/tests/memoryV2S4Fix2.test.tsx` 为本轮新增。
- 脱敏证据：`docs/agent-memory-v2/s4-impl/evidence/fix2-*`。

### 7.2 逐组修复与验证

1. **写入授权**：完整直接输入分句否定与动作存在校验、参考资料段落边界、唯一对象/指代与歧义拒绝、预取消信号与提交前实时授权复核、撤销按动作类别或唯一操作绑定。测试 `S4-FIX2-1` 通过。
2. **待办与并发**：错误身份/会话确认不再清除原待办；`applying` 状态按原操作号恢复已提交变更（无操作则退回预览重试）；跨实例条件抢占与授权复核；最终待办状态与唯一落库变更一致。测试 `S4-FIX2-2` 通过。
3. **清除与反馈**：预览确认后的真实投影写回新的交付记录并保留原预览记录；反馈加载器按本地待办/操作记录解析全部受影响版本、撤销资格与重复标记，撤销后旧凭据失效；V2 服务提供变更订阅，聊天反馈订阅刷新；旧格式反馈在 V2 下只读。测试 `S4-FIX2-3`、`UI1`、`UI2` 与真实协议 `W7` 通过。
4. **查询有效性**：冲突在已获准有效集合先解决，再施加日期、范围、编号、问题等收窄；快速/时间线/详情与深度均不因日期窗口重现冲突记录；无资格候选不外发不扣额度。测试 `S4-FIX2-4` 通过。
5. **原文与网络权限**：主模型原文许可经真实提交/排队入口捕获；深度证据在发送前与传输前逐条重验来源、内容、实时许可与实际接收方，地址摘要与路由摘要错误拒绝，材料变化失效。测试 `S4-FIX2-5`、`W1` 通过。
6. **深度裁减快照**：以裁减后真实发送卡片/证据建立唯一核验快照；裁掉卡片引用无效；已发送未选卡片失效后回执失效；结果裁减同步清空失据推断与建议。测试 `S4-FIX2-6` 通过。
7. **任务释放与面板**：释放任务统一清理在途任务、原始分析与回执内存快照并拒绝迟到结果；新增原任务面板组件调用 `listDeepJobs`/`getDeepJobResult` 展示状态与最小事实并订阅深度变更；平台界面接线测试 `UI3`、`W5` 通过。未做真实宿主截图。
8. **额度与中止**：取消/超时/撤权在派发状态未知时保留原预留键额度，确认未发送才归还原键；读取或深度用途撤回立即中断传输等待，迟到响应不交付、额度不释放。测试 `S4-FIX2-8` 与更新后的 `S4-DEEP 3` 通过。
9. **敏感参数**：查询/编号/原话/正文/旧式标题摘要/未知字段采用结构化白名单脱敏，覆盖直接与 `call_tool` 间接调用、助手消息、签名混合批次、审批/审计/重试/历史与关闭记忆后的下一轮请求；真实 OpenAI 协议转换下调用配对保持。测试 `S4-FIX2-W2`、`W7` 通过。
10. **回执严格绑定与分段**：重启恢复要求完整调用号、模板版本、一致绑定授权与真实卡片别名；分段读写双向校验容量（≤60 KiB）、连续锚点、总条目上限 20、别名/记录号唯一与重组校验，任一失配整份失效。测试 `S4-FIX2-9` 通过。
11. **未声明工具**：普通模式执行允许集合改由本次最终实际声明及合法发现路径（含合法搜索回执与延迟通道目标）确定，直接、间接、重试与执行复核一致；合法延迟发现可用；硬上限与既有矩阵/压缩/重启回归保留。测试 `S4-FIX2-W3` 与工具面/任务清单/协议回归通过。

### 7.3 测试与证据结果（均为本轮实测）

- 修复前红测：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix2.test.ts src/orchestration/memoryV2/tests/s4Fix2Wiring.test.ts src/interaction/tests/memoryV2S4Fix2.test.tsx` → 退出码 1，`tests 14 / pass 0 / fail 14`（`evidence/fix2-red-tests.log`）。其中部分测试在实现过程中补充/纠正（如 UI2 导入、S4-DEEP 3 语义、W4～W7、UI3），未伪造修复前日志。
- 新增修复回归：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix2.test.ts src/orchestration/memoryV2/tests/s4Fix2Wiring.test.ts src/interaction/tests/memoryV2S4Fix2.test.tsx src/interaction/tests/memoryV2Fix1.test.tsx src/interaction/tests/memoryV2S4Ui.test.tsx` → 退出码 0，`tests 23 / pass 23 / fail 0 / skipped 0`（`evidence/fix2-fix2-tests.log`）。
- 第二至四阶段记忆 V2、真实协议与界面合并回归：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*` → 退出码 0，`tests 227 / pass 227 / fail 0`（`evidence/fix2-memoryv2-regression.log`；含恢复的 2 项 S2 测试与 19 项 S4-FIX2 新增及 2 项迁移的 S4 界面测试）。
- 旧记忆与记忆界面回归：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/orchestration/tests/longTermMemory.test.ts src/interaction/tests/memory*.test.tsx` → 退出码 0，`tests 207 / pass 207 / fail 0`（`evidence/fix2-old-memory-regression.log`）。
- 工具面/任务清单/检索回执/技能回归：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/tests/toolSurface.test.ts src/runtime/tests/taskListRestart.test.ts src/runtime/tests/recallReplayRestart.test.ts src/runtime/tests/skillsRestart.test.ts` → 退出码 0，`tests 70 / pass 70 / fail 0`（`evidence/fix2-tool-regression.log`）。
- 保温重启＋子代理技能：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/runtime/tests/prefixWarmingRestart.test.ts src/orchestration/tests/subagentSkills.test.ts` → 退出码 0，`tests 34 / pass 34 / fail 0`（`evidence/fix2-warming-skills.log`）。
- 通信层：`TMPDIR=<tmp> node scripts/test-bundle.mjs communication` → 退出码 0，`tests 255 / pass 255 / fail 0`（`evidence/fix2-communication.log`）。
- 静态与打包：`npx tsc -noEmit -skipLibCheck` 退出码 0；定向 ESLint 退出码 0（0 错误 0 警告）；`npm run check:ui`、`npm run check:release`、`node docs/agent-memory-v2/prompts/check.mjs`（59+28）、`node scripts/memory-v2-s4/build-isolated.mjs`（`isolated-build-ok bytes=10996839 outputs=1`）退出码 0；`main.js`/`styles.css` 哈希与开始前一致；证据脱敏检查通过（`evidence/fix2-*`）。
- 完整套件：`TMPDIR=<tmp> node scripts/test-bundle.mjs agent` → 退出码 1，`tests 2318 / pass 2310 / fail 0 / cancelled 1 / skipped 7`（`evidence/fix2-test-agent.log`）；`TMPDIR=<tmp> npm test` → 退出码 1，脚本测试 78/78，全部 `tests 2573 / pass 2565 / fail 0 / cancelled 1 / skipped 7`（`evidence/fix2-npm-test.log`）。唯一取消项为既有 `subagentSkills` 中 MCP 子代理分派测试在完整并发负载下 10 秒超时，该文件单独复跑 10/10 通过；全局 `npm run lint` 退出码 1（4 个既有 `output/scribe-conversation-dedup-2026-12-20/*.mjs` 错误、7 个既有警告，与本轮改动文件无关）。

### 7.4 未完成、未测与风险（不得高估）

- 未使用真实 Obsidian 宿主、真实模型/外网、真实 BGE、真实服务端缓存或真实费用；全部断言基于虚构资料、隔离 SQLite、本地捕获传输与组件测试。所有 M 项仍未整项标为通过。
- 原 S2 两项测试为**重建**，不是原件原样恢复；本轮红测日志仅覆盖最初新增测试文件，后续追加的 `W4`～`W7`、`UI3` 与部分测试修正未重放修复前基线；未伪造红测记录。
- 为保持既有工具面基线同时满足安全要求，普通模式对“会话任务上下文存在时的标准共享待办工具”允许在尚未进入声明窗口前执行（声明仍按原窗口事件补齐）；延迟通道在合法发现后允许 `call_tool` 执行已发现目标且不改变既有声明基线。这属于明确的兼容性放宽，超出“严格仅声明工具可执行”的字面要求；未声明任意自定义工具与未发现对话工具仍拒绝。
- 既有测试输入有少量措辞调整以显式声明工具（`recallReplayRestart` 的本地检索、`toolSurface` 的对话分支重命名与后台命令、`sessionController` 的两个后台命令指令）；`s4Fix1` 撤权测试改为确定性中断信号断言，超时/暂停仍用 180ms 实际时钟，完整并发负载下存在时钟抖动风险；`s4DeepOps` S4-DEEP 3 预期按新额度规范更新。
- 深度面板仅完成组件与服务接口接线测试，未在真实宿主渲染/截图；未实现第五至七阶段；真实窗口压缩/临时切换/多语言界面联测沿用前序基线，未新增真实宿主证据。

## 八、S4-FIX3 修复批次（第三次复审未通过）

> 纠正记录。第 8.3 节保留当时命令和实测数字。第三次复审证明这些测试没有覆盖全部实际入口。以下按当时能证明的范围说明，最新实现和新增证据见第九节。

**范围**：针对第二次复审不通过的 8 组问题（写入授权仍可被参考资料/否定/无关编号/跨区同名或普通对话个人共享绕过、取消与确认事务不可靠及中断恢复撤权仍发凭据、普通模式直接或间接执行未声明/未发现工具、产品路径未持续复核原文外发授权、深度检索未维持完整发送材料有效性、非空并行结果在真实面板不显示、明确未发送请求仍占用额度、非对象与嵌套敏感参数进入持久历史）与测试证据要求，在隔离工作树内完成先红后绿修复、回归与脱敏证据。未提前实施第五阶段及以后功能，未改写原规格、提示词规范、契约、样例、校验、验收表、原型或前序阶段原始材料与证据。

### 8.1 本轮改动路径（区分原有用户改动与本次增量）

**本轮新增测试与界面路径**：
- `src/orchestration/memoryV2/tests/s4Fix3.test.ts`
- `src/orchestration/memoryV2/tests/s4Fix3Wiring.test.ts`
- `src/interaction/tests/memoryV2S4Fix3Ui.test.tsx`

**本轮修改的生产路径（均为最小增量）**：
- 写入与待办：`src/orchestration/memoryV2/writeOps.ts`、`recordWrite.ts`、`db.ts`
- 工具与上下文：`src/orchestration/context/contextBuilder.ts`、`src/runtime/agentLoop.ts`、`src/tools/programmaticRead.ts`、`src/types.ts`
- 原文外发与深度：`src/orchestration/memoryV2/internal.ts`、`grantsOps.ts`、`service.ts`、`deepOps.ts`、`src/services.ts`、`src/orchestration/sessionController.ts`
- 脱敏与签名协议适配：`src/orchestration/memoryV2/sanitize.ts`、`src/communication/providers.ts`
- 真实面板：`src/interaction/memoryV2/DeepMemoryPanel.tsx`

**第三轮测试夹具的历史限制**

第三轮曾为共享待办、对话生命周期及回执测试提供预声明通路，并把首次声明时机放宽为初始清单或后续事件均可。这条通路同时进入了上下文构造和类型定义，无法证明正常发现流程。第四轮已移除预声明参数，恢复中性输入后先搜索再声明的断言。相关文件和验证见第九节。

### 8.2 当时的实测边界与复审发现

1. 直接写入测试覆盖部分否定、同名对象和普通对话的共享确认。换行参考材料、解释、转述及无关编号仍可触发写入。主 Agent 遗忘和停用个人共享条目漏掉了确认。
2. 显式取消待办与确认终态更新失败时回滚已有测试。原任务取消后的旧回调、撤销凭据消费和新凭据签发失败仍可能造成不一致。
3. 未声明待办和部分未发现目标已拒绝。存在会话工具时，通道入口仍有隐式放行。若干测试使用了预声明，未证明实际搜索、声明与执行的顺序。
4. 主请求与深度传输的原文许可交集已有本地测试。该项结果不证明深度原文在本机只保留一个来源。
5. 当时检查了发送材料变化及冲突，却把原文证据与查询文本写进深度任务的恢复记录，违反原文唯一来源要求。第九节说明现行存储范围。
6. 服务与面板的首次展示已有测试。仅从服务读到失效状态，无法说明已挂载面板完成清除。复审观察到遗忘或撤权后仍显示旧事实。
7. 首道地址检查拒绝可以归还额度。传输前最终检查拒绝仍被当成无法确认是否派发。
8. 已覆盖部分畸形参数和历史签名混合批次。旧式和间接调用的嵌套字段仍有泄漏。实际协议把当前合法单次读写的调用号与结果一并省略，原测试没有核对第二次发送。

### 8.3 测试与证据结果（均为本轮实测）

- **修复前红测**：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s4Fix3.test.ts src/orchestration/memoryV2/tests/s4Fix3Wiring.test.ts src/interaction/tests/memoryV2S4Fix3Ui.test.tsx` → 退出码 1，`tests 16 / pass 0 / fail 16`（`evidence/fix3-red-tests.log`、`.exit`）。16 项仅覆盖当时选取的反例；随后补充的 `S4-FIX3-4c`、`S4-FIX3-9`、`S4-FIX3-10` 三项覆盖强化测试在实现后加入，未重放修复前基线，未伪造红测记录。
- **新增专项绿测**：同三文件（当前 19 项）→ 退出码 0，`tests 19 / pass 19 / fail 0 / skipped 0`（`evidence/fix3-green-tests.log`、`.exit`）。
- **合并范围回归**：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/*.test.ts src/runtime/tests/s[34]*.test.ts src/interaction/tests/memoryV2*.test.ts*` → 退出码 0，`tests 246 / pass 246 / fail 0`（原 227 项＋本轮 19 项，`evidence/fix3-memoryv2-regression.log`、`.exit`）。
- **旧记忆与旧界面回归**：退出码 0，`tests 209 / pass 209 / fail 0`（含本轮 2 项界面测试，`evidence/fix3-old-memory-regression.log`、`.exit`）。
- **工具/任务/回执/技能/保温回归**：工具面、共享待办、检索回执、技能重启 `70/70`；保温重启＋子代理技能 `34/34`，合计 `104/104` 通过（`evidence/fix3-tool-regression.log`、`fix3-warming-skills.log`）。
- **通信层**：`TMPDIR=<tmp> node scripts/test-bundle.mjs communication` → 退出码 0，`tests 255 / pass 255 / fail 0`（`evidence/fix3-communication.log`、`.exit`）。
- **静态与打包**：`npx tsc -noEmit -skipLibCheck`、改动文件定向 ESLint（0 错误 0 警告）、`npm run check:ui`、`npm run check:release`、提示词离线校验（版本 2.0.0、12 环节、19 段正文、59 行为样例、28 拒绝样例）、隔离生产打包（`isolated-build-ok bytes=11006424 outputs=1`）、证据脱敏检查均通过；10 个规格/契约/验收表/原型/校验文件及 `main.js`/`styles.css` 哈希与开始前一致（`evidence/fix3-*`）。
- **完整套件**：`npm run test:agent` 实测 `tests 2337 / pass 2329 / fail 0 / cancelled 1（既有 subagentSkills 10 秒并发超时）/ skipped 7`（`evidence/fix3-test-agent.log`）；`npm test` 脚本测试 78/78 通过，全部代码测试 `tests 2592 / pass 2583 / fail 0 / cancelled 2 / skipped 7`，第二项为完整套件高负载下既有 `subagentSession` 5 秒测试超时，单独复跑 18/18 通过（`evidence/fix3-npm-test.log`、`fix3-subagent-session-single.log`）；全局 lint 仍为 4 个既有 `output/*.mjs` 错误与 7 个既有警告。

### 8.4 未完成、未测与风险（不得高估）

- 未使用真实 Obsidian 宿主、真实模型/外网、真实内置 BGE、真实服务端缓存或真实费用；所有断言基于虚构资料、隔离 SQLite、本地捕获传输与组件测试，所有 M 项仍未整项标为通过。
- 真实签名协议转换仅新增 Anthropic Messages 本地捕获回归；未联测 Google/Vertex、Bedrock、pi-messages 服务端实际签名校验。
- 当时的预声明夹具绕过真实发现流程，不能作为中性输入后首次声明时机的证据。第四轮已移除该通路并重跑实际搜索与声明。
- 未新增真实宿主截图、三语界面联测或第五至七阶段能力；同任务恢复测试覆盖工具回执路径，未覆盖真实宿主端到端压缩/分叉组合。


<a id="s4-fix4"></a>
## 九、S4-FIX4 工具修复与交接

**第四轮当时的本地结果**  专项 22/22、合并回归 268/268 通过。默认并发完整测试有一项超时取消，降至三个文件并发后全套无失败、无取消，七项跳过。第四轮随后独立复审未通过，新增问题见第十节。

本批只处理第三次复审的八组问题。依据主文档 1.1、3.8、A5、附录 B 的第四阶段及补充断言，提示词规范 2.5、6.3，离线契约、用例、验收表及原型。只使用隔离的虚构资料，网络请求由本地模拟传输接收。保留原发布文件、用户已有修改和先前阶段材料。未切换默认记忆管线，未执行真实迁移，未开展第五阶段工作。独立审核另行进行。

### 9.1 交接与失败记录

- 中断前留下 `evidence/fix4-red-tests.log` 及同名退出码，15 项测试均失败。原记录来自前一执行者。本次没有倒退工作树重建历史。接手时原 15 项中 14 项通过，同一组件切换范围因测试环境没有重新渲染接口失败。类型检查有错误。参见 `fix4-handoff`、`fix4-handoff-tsc`。
- 接手后先加入反例再改对应实现。`fix4-codex-red` 中 19 项有 5 项失败，涉及截取转述、重试后失去取消绑定、跨范围版本、嵌套参数及面板清除时机。`fix4-merged1` 中 265 项有 3 项失败，涉及两条正常多句写入和管理表单刷新。补正后相关 33 项通过。`fix4-codex-red2` 中 21 项有 2 项失败，涉及释放后的结果再登记与辅助请求审计。
- `fix4-codex-red3` 中 21 项有 2 项失败，涉及带前缀或换行的材料与插话撤权。`fix4-codex-red4`、`fix4-codex-red5` 中各 22 项有 4 项失败，除上述两项外，迟到登记仍能签发正常凭据，另一项分别来自测试模块装配错误、自定义接收方缺少原生增量能力。后两次的装配问题单独计入日志，不作为产品缺陷。修正后的测试选用已支持原生增量的内置模型配置，全部请求交给同一本地接收器，无模型联网。
- `fix4-codex-red6` 的字符串查找会误判其他工具说明中的名称。将其改为检查搜索结果里的工具名称字段后，`fix4-codex-red7` 在实际调用处复现过期发现仍能授权同名新定义。`fix4-codex-red8` 复现历史混合签名批次丢失普通间接读取结果。两次独立运行各 9 项，均为 8 通过、1 失败。
- 历史日志保留各次实际断言和数量。当前新增的签名正例、增量声明时序及部分矩阵断言用于加强覆盖，没有逐一在最早的旧代码上重演。不能把每一条通过断言都计为先前的产品失败。

### 9.2 八组改动和对应验证

| 组别 | 行为与验收边界 | 专项用例，均以 S4-FIX4 开头 |
| --- | --- | --- |
| 1 协议与回执 | 当前任务发送原生调用、调用号与 JSON 结果。不能安全恢复的历史混合签名批次按整批省略，按调用号和已核实目标保留普通正文、直接与间接读取结果。两个自动块均关闭时捕获单次查询和写入、混合调用、500 重试、暂停重启与保温。检查实际消息与业务交付次数。保温的单令牌请求不另记一次业务交付。 | 1a、1b、1c |
| 2 写入授权 | 逐字引文须落在当前有效正文内，核对完整分句中的动作、对象、编号、版本及正文。拒绝参考材料、解释、假设、转述、错位编号和歧义。个人共享的遗忘与停用须预览。跨范围复制核对原版本，只生成新条目。 | 2a、2b、2c、2d |
| 3 待确认写入 | 保留原任务取消信号，重试不能解除先前绑定。确认抢占、提交前和事务内检查取消、过期、授权与目标。取消持久化并清除待办正文。验证实际任务取消、迟到确认、重开、争抢与正常完成后可确认。 | 3a、3b、3c |
| 4 撤销 | 工具和界面入口共用事务。在同一次提交中处理反向变更、原操作状态、原凭据消费、新凭据及结果。向 SQLite 注入消费更新或新凭据写入失败，检查两个入口共四个组合的版本、凭据与重试。 | 4 |
| 5 深度材料 | 恢复记录仅保留状态、条目和来源定位、版本、范围、指纹及摘要值。核验覆盖全部实际发送材料，包括未选项。任务存活期间按当前许可重新核对来源。释放时清除分析、查询、回执及任务引用。重开无法证明完整性就失效。迟到登记不缓存正文。同步及并行测试扫描隔离库每张表的可读字段，覆盖活跃、释放、撤权、遗忘、清除和重开。 | 5 |
| 6 已打开的面板 | 保存、更正、遗忘、来源屏蔽、关闭总开关或深度许可、撤销及插话收窄授权都会触发复核。收到通知先清空旧卡片，再异步读取。旧请求完成后不能覆盖新状态。范围切换沿用同一个 React 根节点。 | 6a、6b、6c |
| 7 发送与额度 | 两道本地检查在传输前明确拒绝时按原任务、日、月预留键归还额度。分别验证第一次接收数为零、恢复权限后能实际发出。已派发失败及无法确认是否发出的取消仍占用额度。 | 7 及 S4-FIX3-7 |
| 8 声明与脱敏 | 执行集合按首配和实际增删事件重建。间接入口还须核对经过压缩、权限和定义过滤的有效发现。验证中性输入、合法发现、目标同名换定义、旧式或畸形参数、会话与历史、审批、成功和中断审计。原生增量请求先有搜索结果，再追加待办声明，初始清单不变。协议矩阵覆盖主 Agent、普通对话、计划、侧聊、禁用、浏览器专用清单、窗口扩充、128 硬上限和压缩重启。 | 8a、8b、8b-unit、8c、8d、MATRIX |

### 9.3 路径与分工

以下路径相对 `src/`。仅列本批涉及的文件。接手时已有的部分实现和测试保留，工作树中其他未提交或未跟踪内容不计入本批。完整复跑命令与退出码见 `evidence/fix4-commands.txt`。

- 中断前已接入任务取消、撤销事务、深度恢复元数据、发送前拒绝标识、回执与工具许可传递。涉及 `communication/modelRequestConfirmation.ts`、`orchestration/memoryV2/{db,recordWrite}.ts`、`orchestration/{sessionController,storage/taskStore,context/conversationHistory,context/runSummary}.ts`、`runtime/{agentLoop,toolCoordinator}.ts`、`tools/{memoryV2Tools,toolInvocation}.ts`、`types.ts`。原先的测试调整涉及 `orchestration/memoryV2/tests/s4Fix3.test.ts`、`orchestration/tests/toolSurface.test.ts` 和 `runtime/tests/{deliveryFixture,receiptFoldRestart.test,taskListRestart.test}.ts`。
- 接手后在已有部分实现上继续修改 `communication/{providers,piConversation,auxiliaryStreamAudit}.ts`、`orchestration/{context/contextBuilder,memoryV2/writeOps,memoryV2/deepOps,memoryV2/sanitize,memoryV2/service}.ts`、`runtime/modelCoordinator.ts`、`interaction/memoryV2/DeepMemoryPanel.tsx`。另补 `orchestration/{meteredService,memoryV2/toolReceipts}.ts`、`tools/toolWindow.ts`。这些增量分别处理协议结果保留、授权与确认生命周期、深度分析释放、面板撤权、工具资格和辅助审计。
- 测试增量涉及 `orchestration/memoryV2/tests/{s4Fix4,s4Fix4Wiring}.test.ts`、`interaction/tests/memoryV2S4Fix4Ui.test.tsx`、`orchestration/tests/sessionController.test.ts`、`ui/tests/renderInDom.ts`、`interaction/tests/memoryV2Center.test.tsx`。管理表单在数据库写入后额外等待同一界面呈现操作结果，原有冲突、预算数值和范围断言均保留。没有添加测试预声明入口。


### 9.4 实测结果

以下证据位于 `evidence/`，每个日志有对应的 `.exit` 文件。统计按单次执行报告，存在重复覆盖。

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 第四轮专项 | 22/22，退出 0 | `fix4-retest5.log` |
| 第二至第四阶段合并 | 268/268，退出 0 | `fix4-merged-final.log` |
| 工具面、待办、回执折叠、召回回放与技能重启 | 78/78，退出 0 | `fix4-tools.log` |
| 保温及子任务技能 | 34/34，退出 0 | `fix4-warm.log` |
| 声明窗口、调度、请求记录、流式持久化 | 45/45，退出 0 | `fix4-windows.log` |
| 旧记忆和记忆界面 | 212/212，退出 0 | `fix4-old.log` |
| 会话控制与子任务会话 | 131 通过、2 跳过，另 18/18，均退出 0 | `fix4-sessions.log`、`fix4-subagent-session.log` |
| 通信层 | 255/255，退出 0 | `fix4-communication.log` |
| 提示词离线校验 | 12 环节、19 段正文、59 个行为样例和 28 个拒绝样例，退出 0 | `fix4-prompts.log` |
| 类型及定向 ESLint | 均退出 0，没有诊断信息 | `fix4-tsc-final.log`、`fix4-eslint-final.log` |
| 界面、发布元数据、隔离生产构建 | 均退出 0。构建生成一个内存产物，11,023,290 字节。界面检查仍列出遗留项 | `fix4-check-ui.log`、`fix4-check-release.log`、`fix4-build.log` |
| 规格、契约、验收表、原型、校验文件及两项根发布文件 | 10 项摘要均与本批起始清单一致 | `fix4-start-protected.sha256`、`fix4-hashes.log` |

**完整套件与原始失败**

1. 中途的 `npm run test:agent` 运行时第四轮只有 21 项专项。共 2,358 项，2,349 通过、1 失败、1 取消、7 跳过，退出 1。管理表单测试在界面刷新完成前编辑了预算，期望 2,000，实际 1,200。另一次表单测试点击编辑时前一项操作的界面尚未更新。后续测试增加界面就绪断言，未改预算预期、表单流程或等待超时。详见 `fix4-test-agent1.log`、`fix4-merged1.log`。
2. 最终代码的默认 `npm test` 先通过 78/78 项脚本测试。代码测试 2,614 项，2,606 通过、0 失败、1 取消、7 跳过，整体退出 1。全部 22 项第四轮专项及管理表单均通过。唯一取消项为子任务继承 MCP 工具范围，用例时限 10 秒。该用例在 `fix4-warm.log` 通过，用时约 918 毫秒。原始全套结果见 `fix4-npm-test.log`。
3. 同样的 78 项脚本和 2,614 项代码测试改为最多并发三个测试文件。全部脚本通过，代码测试 2,607 通过、0 失败、0 取消、7 跳过，退出 0。此前超时的用例本次约 2,471 毫秒。保留原超时和断言。通过标准输入运行现有测试打包器，仅调整导入相对位置及 Node 测试并发参数，没有修改仓库脚本。参见 `fix4-full-c3.log` 和命令索引。该结果单列，默认并发的取消记录仍保留。
4. 七项跳过为两个要求 FFmpeg 和 ffprobe 的视频集成用例、一个有本机环境条件的 Bash 用例、四个 PowerShell 平台用例。没有把跳过计入通过。

**交付复核**  `fix4-verify-delivery.log` 对比了两次全套运行的用例名称及出现次数。含跳过与取消在内共 2,692 个用例，清单一致。专项、合并回归、默认全套与低并发全套中的 22 个第四轮专项编号一致且全部通过。映射表含 24 个验收编号、8 个本批分组。`fix4-diff-check.log` 的已跟踪改动空白检查退出 0。`fix4-hashes-final.log` 再次核对 10 个受保护文件。`fix4-check-evidence.log` 为本批证据的脱敏检查。

**静态检查边界**  首次同时向 ESLint 显式传入 `src` 和 `scripts`，仓库配置忽略全部脚本，命令退出 2，见 `fix4-lint-src-scripts.log`。按仓库配置复跑 `src`，退出 0，0 错误、7 个本批改动范围外的警告，见 `fix4-lint-src.log`。本批未对既有输出目录做全仓静态检查，也没有声称解决第三轮全仓检查列出的 4 个错误。

### 9.5 未测范围与后续审核

- 客户端实际适配器把请求发给本地测试接收器。未验证真实 Anthropic、Google、Vertex、Bedrock 或其他服务端的签名检查、保温命中、语义质量、远端重试、费用或账单。未使用外网模型和真实用户资料。
- 面板与表单只在隔离 DOM 环境验证。未在真实 Obsidian 宿主进行重启、分叉、强制中断或多语言截图，也没有使用真实 BGE 模型。压缩重建用例从保存的压缩状态重开，不证明全部自动压缩触发条件。
- 对深度任务的原文检查针对隔离 SQLite 的全部逻辑表。未进行磁盘介质取证、旧库数据迁移或历史数据库清理。自然语言授权使用明确模式和对象核对，疑义要求澄清或预览。测试不能穷尽所有表达。
- 结果仅用于第四阶段复审。未将任何 M 项整体标为通过，未执行独立审核，也未安排下一阶段。


<a id="s4-fix5"></a>

## 十、S4-FIX5 写入意图、对话范围和资料保护

第四轮复审确认，合法回执、取消、撤销原子性、深度任务释放、面板刷新、发送前拒绝及工具声明方面的原反例已通过。写入授权仍会误判对象、丢失条件、扩大范围，受限资料也可能被保存或转交。本轮在已核验副本里直接修复这三组问题，仅供第四阶段复审。原规格、验收表、原型和此前日志都保留。没有操作用户数据库、切换旧管线或进入后台阶段。

### 10.1 改动与核验要点

以下源码路径相对于 `src/orchestration/memoryV2/`。

| 分组 | 行为变化与核验方式 | 改动位置 |
| --- | --- | --- |
| 1 · 操作对象 | 先在本次用户原文中定位引文和完整动作分句。删除或关闭等通用动词需要明确的记忆对象。遗忘和停用不能省去对象后半段。更正写明旧对象时，只用新正文前面的目标词或编号核对旧记录。真实会话里删除同名文件、删除错别字、关闭窗口和停用插件都保持原条目有效、版本不变。明确删除关于周报文件的记忆仍可执行。 | `writeOps.ts` |
| 2 · 条件与范围 | 宿主核对完整规则正文和后续限制，允许独立的动作、目标、常驻或范围指示。截去前置条件、例外、否定、截止时间或后续审批要求时，拒绝生成截短规则。用户要求仅本对话时，即便模型遗漏范围或要求工作区、个人共享，也按当前对话及其已绑定工作区收窄。仅本对话的更正不能直接改写上层记录。 | `writeOps.ts`、`internal.ts` |
| 3 · 正式保存 | 在写入待办前检查原始用户输入、后续要求和候选内容。表单预览、新建、更正、取代及跨范围复制检查待保存字段。对已有受限待办隐藏正文，确认时拒绝并清空该待办的引文和文字。错误只包含固定原因。用虚构唯一值检查隔离库的所有逻辑表。 | `materialPolicy.ts`、`writeOps.ts`、`recordRead.ts`、`recordWrite.ts` |
| 3 · 检索与转交 | 预审和执行在截取前核对完整问题、上下文与插话。筛选候选及依赖时排除受限旧记录，原文证据单独核对后才截取。没有合格卡片时不申请审批、也不派发。允许发送的普通卡片可在剔除受限原文后使用。发送前两道检查重新读取实际材料，已获批准后材料变为受限时停止发送。分析结果逐字段检查后才交付。 | `materialPolicy.ts`、`sourcesOps.ts`、`searchOps.ts`、`deepOps.ts` |

两份新增测试分别为 `tests/s4Fix5Wiring.test.ts` 和 `tests/s4Fix5.test.ts`。前者使用会话提交、运行时、工具注册、实际声明、审批、回执投影和同工作区的第二个对话，模型响应和接收端由本机模拟。后者使用真实服务、隔离 SQLite、已提交的虚构工具回执和可检查发送内容的本机接收器。模拟旧卡片、旧待办和审批后内容变化仅修改各自临时夹具。

### 10.2 失败记录与修复顺序

| 当时运行 | 实测 | 说明 |
| --- | --- | --- |
| `fix5-red-session.log` | 21 项，3 通过、18 失败，退出 1 | 修复前的真实会话入口。明确删除记忆、完整保存审批要求、正常深度查询三个正例通过。 |
| `fix5-red-service.log` | 12 项，12 失败，退出 1 | 修复前的服务、表单、来源、确认和真实存储。之后将对象矩阵各行改为独立夹具，增加原状态与版本断言。 |
| `fix5-trial1.log`、`fix5-merge-trial.log` | 33/33 通过，随后合并 298/301，退出 1 | 初次修复误将带撤权条件的规则和带释放条件的分析判为禁止保留，还把空格分隔的两次保存请求合并。旧测试预期保持不变。 |
| `fix5-red-extra.log`、`fix5-trial2.log`、`fix5-merged2.log` | 22/30，随后 51/51、306/306 | 当时新增的五项与上述三个回归分别失败。修复同名提醒服务、多句规则、插话、留存和转交判定后复跑。 |
| `fix5-red-boundaries.log`、`fix5-trial3.log` | 38/41，随后 62/62 | 再增三项，复现缩短对象或用新正文匹配旧目标、礼貌措辞引入额外限制、禁止使用后留存等边界。 |

后两批补充用例在当时的中间版本上先失败，再修复。未把中途补测计为最初版本的实测。各次范围不同，数量不能相加。所有日志位于 `evidence/`，同名 `.exit` 文件是原命令退出码。

### 10.3 最终验证

- `fix5-special.log` 中 41/41 通过，其中操作对象 9 项、条件与范围 16 项、敏感资料 16 项。
- `fix5-merged-final.log` 中第二至第四阶段合并 309/309 通过，包括第四轮全部 22 项专项。两次命令均退出 0。

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 工具声明与执行、共享待办、回执折叠、召回和技能重启 | 78/78 通过，退出 0 | `fix5-tools.log` |
| 请求前缀保温和子任务技能 | 34/34 通过，退出 0 | `fix5-warm.log` |
| 工具窗口、调度、请求记录和流式持久化 | 45/45 通过，退出 0 | `fix5-windows.log` |
| 旧记忆和界面 | 212/212 通过，退出 0 | `fix5-old.log` |
| 主会话、子任务会话 | 主会话 131 通过、2 个视频集成用例缺 FFmpeg 与 ffprobe 跳过。子任务会话 18/18 通过。均退出 0 | `fix5-sessions.log`、`fix5-subagent-session.log` |
| 通信层 | 255/255 通过，退出 0 | `fix5-communication.log` |
| 类型与十个改动源码、测试文件的 ESLint | 均退出 0，无诊断。中途检查的未使用变量警告已处理 | `fix5-tsc-final.log`、`fix5-eslint-final.log` |
| 提示词离线校验 | 12 个环节、19 段正文、59 个行为样例和 28 个拒绝样例通过，退出 0 | `fix5-prompts.log` |
| 界面检查、发布元数据和隔离生产打包 | 均退出 0。界面检查仍报告既有差异。打包生成单个 11,030,312 字节内存产物 | `fix5-check-ui.log`、`fix5-check-release.log`、`fix5-build.log` |
| 受保护规格、契约、验收表、原型及根发布产物 | 与前批保留的十项摘要一致。已跟踪文件空白检查退出 0。本批文件尚未跟踪，另做逐文件检查 | `fix5-start-hashes.log`、`fix5-hashes.log`、`fix5-diff-check.log` |
| 全部 `src` 的 ESLint | 0 错误、7 个本批范围外的警告，退出 0。未检查已有构建输出目录 | `fix5-lint-src.log` |

### 10.4 完整套件的并发对照

1. 默认并发 `npm test` 的 78 项脚本通过。2,655 项代码测试中 2,646 通过、1 失败、1 取消、7 跳过，退出 1，见 `fix5-npm-test.log`。深度超时测试返回了超时状态，但设置的 30 毫秒已在进入模拟传输前耗尽，不能证明在途超时，因而“确已进入传输”的断言失败。子任务继承 MCP 工具范围的测试约 10.98 秒，因 10 秒时限取消。
2. 限制至最多三个测试文件并发，78 项脚本通过。2,655 项代码测试中 2,648 通过、0 失败、0 取消、7 跳过，退出 0，见 `fix5-full-c3.log`。上述两项分别约 269 毫秒和 2.44 秒通过。前一个时间为完整用例耗时，包括撤权、暂停及跨日月测试。没有修改任何超时阈值、断言或测试选择。
3. 在其他回归与检查结束后第二次按默认并发运行 `npm test`。78 项脚本均通过。2,655 项代码测试中 2,646 通过、0 失败、2 取消、7 跳过，退出 1，见 `fix5-npm-repeat.log`。第一轮修复的深度超时测试本次通过。MCP 工具范围继承用例约 11.10 秒，子任务共用数量上限与同文件审批隔离用例约 5.12 秒，均因原时限取消。后者在首次默认并发、低并发全套、子任务会话分组中均通过，分组约 843 毫秒。
4. 深度超时与 MCP 工具范围继承所在两个测试文件独立复跑 17/17 通过，退出 0，见 `fix5-timeout-isolated.log`。两项分别约 437 毫秒和 677 毫秒。不同并发下结果有波动，尚不能据此判定默认并发已稳定或认定唯一原因。
5. 三次完整套件的名称和出现次数一致，共 2,733 个用例。三次的 41 项第五轮专项与 22 项第四轮专项均通过。七个跳过项为两个视频集成测试、一个依赖本机环境的 Bash 测试和四个依赖平台的 PowerShell 测试。跳过项不计入通过。

`fix5-verify-delivery.log` 复核测试名称及出现次数、初始与补充反例、全部合并用例、映射、未跟踪文件空白、命令与日志对应关系。`fix5-protected-final.log` 是完整测试结束后复算的十项摘要。证据脱敏检查见 `fix5-check-evidence.log`。所有复跑命令见 `fix5-commands.txt`。

### 10.5 边界与未测项

- 自然语言授权依赖已识别的直接表达、原文位置与对象核对。截短会改变原意时拒绝，用户可用完整规则重新明确要求。保守判定可能拒绝复杂改写，无法据此保证识别所有语种、未知格式的敏感文字或所有歧义。
- 本轮检查的是记忆正式存储、待办及由记忆工具产生的模型材料。用户直接输入在其原会话内仍按宿主原有方式处理。没有改写既有会话、清理历史数据库或执行介质取证。旧卡片用于核验读取时排除，没有对用户的旧库做扫描或迁移。
- 所有资料均为虚构夹具。未在真实 Obsidian、真实模型、外网、远程签名校验、实际费用、真实向量推理、服务端缓存命中或完整自动压缩触发流程中验证。没有把脚本检查或本地模拟等同于这些验收结果。
- 第四阶段仍需独立复审。本批没有将验收表的任何整项改为通过，也没有执行下一阶段。


<a id="s4-fix6"></a>

## 十一、S4-FIX6 业务规则与材料保密要求

第五轮复审核实了写入对象、完整条件、仅本对话范围和原有受限资料反例，但发现两条合法规则保存后在三类查询中都无法读取。本轮只针对这项问题，依据主文档 1.2、3.3、附录 A5 和附录 B 的第四阶段及必测补充断言，以及提示词规范 2.4、2.5、6.3。没有修改规格、提示词契约、验收表或原型。

### 11.1 同一会话内的连续验证

关闭常驻和动态自动加载，保留工具许可并单独开启深度授权。每个正例从新建的虚构会话提交完整保存要求开始，在同一会话中依次快速查询、用写入回执的编号查询详情、提出深度查询。每次均从主模型模拟接收端取与调用编号对应的实际工具回执。测试另从本地管理接口核对数据库条目、正文及版本，检查深度接收器真正收到的卡片。

| 规则全文 | 修复前三种查询 | 修复后快速查询及详情 | 修复后深度查询 |
| --- | --- | --- | --- |
| 周报可以外发，未经授权不得转发附件。 | 空、不可用、空 | 均成功。两份回执都保留附件限制 | 一次审批、一次发送，卡片和返回事实逐字保留全文 |
| 周报可以外发。例外是内部草稿不得外发。 | 空、不可用、空 | 均成功。两份回执都保留第二句例外 | 一次审批、一次发送，卡片和返回事实逐字保留全文 |

两条规则在修复前后都已保存为有效的首版工作区记录。问题出在读取时对禁止转交要求的解释。修复后每次只返回一条卡片，编号与版本相同，没有截短。快速查询和详情未发起深度请求。深度模型只看到卡片，原文证据数量为零。模拟接收器直接引用收到的卡片作为事实，不自行补全条件。前两条规则的回执字段及各拒绝例的发送数量见 [`fix6-receipts.log`](evidence/fix6-receipts.log)。

### 11.2 改动及保留的边界

下列路径均相对于 `src/orchestration/memoryV2/`。

| 路径 | 改动 |
| --- | --- |
| `materialPolicy.ts` | 逐句核对已保存规则中的条件、例外、业务许可和动作对象。区分动词前的对象、动词后的宾语及“将、把”引出的宾语。只有对象明确独立于当前材料时才允许使用规则。对象缺失、只出现接收方、涉及本条记录或无法区分多个禁令时继续排除。后文的许可不能回溯，否定词中的“允许”不能赋权。每个字段都要通过。 |
| `deepOps.ts` | 深度结果可原样引用本次确实发送且由该事实引用编号指向的卡片。自行添加的文字、缺口和建议继续按原始材料规则检查。后续选择、引用、版本、授权与有效性复核仍执行。 |
| `tests/s4MemorySession.ts`、`tests/s4Fix5Wiring.test.ts` | 从第五轮测试抽出同一会话夹具，保留原有测试正文和默认模拟响应。本轮可让本地接收器逐字引用实际入包的卡片。入口继续使用产品会话提交、工具声明、审批、执行、持久化与回执投影。 |
| `tests/s4Fix6Wiring.test.ts` | 九项查询正例、十六项保密材料拒绝及一项原始输入拒绝测试。最后一项覆盖四种指令或问题。正例对比完整的卡片、详情、分析、引用与次数，拒绝例核对无正文、无审批及零发送。 |

对用户原始请求、查询文字、插话和原文证据保留严格的转交限制。禁止留存、凭据、仅本地处理和受保护路径的过滤继续生效。没有新增查询入口或绕过原文授权。先前关于无权读取原文、发送前材料变化、撤权、取消和额度归还的测试包含在合并回归中。

### 11.3 失败与复跑

以下证据均位于 `evidence/`。同名 `.exit` 文件记录原命令退出码。各组存在重叠，不相加。

| 时点 | 结果 | 证据 |
| --- | --- | --- |
| 产品改动前 | 15 项中 5 项失败。两个原样例与三个变体均已保存，三个查询入口均未返回卡片。扩充到 22 项后，7 项失败。两次退出 1 | `fix6-red.log`、`fix6-red-matrix.log` |
| 初次修复 | 21/22 通过。把“但未经批准”误识别为业务对象，导致省略转发对象的限制未生效，退出 1。修正后 22/22 通过，退出 0 | `fix6-trial.log`、`fix6-green-1.log` |
| 中途补充上下文边界 | 26 项中 4 项失败，退出 1。包括否定词中的许可、指向本份材料、未具体指明的记录和后文无关许可。修正后 26/26 通过，退出 0 | `fix6-red-context.log`、`fix6-green-2.log` |
| 最终回执取证 | 26/26 通过，退出 0。仅增加实际回执中可公开的虚构字段输出，未改行为预期 | `fix6-receipts.log` |
| 第二至第四阶段合并 | 335/335 通过，含第六轮 26 项、第五轮 41 项、第四轮 22 项，退出 0 | `fix6-merged.log` |
| 工具、共享待办、回执折叠、召回回放、技能及保温 | 78/78、34/34，均退出 0 | `fix6-tools.log`、`fix6-warm.log` |
| 旧记忆及界面 | 212/212 通过，退出 0 | `fix6-old.log` |
| 前批出现超时的深度、子任务技能与子任务会话文件 | 35/35 通过，退出 0 | `fix6-timeout-isolated.log` |
| 类型与五个相关文件的 ESLint | 均退出 0，无诊断。没有对既有产物目录做全仓静态检查 | `fix6-tsc-final.log`、`fix6-eslint-final.log` |
| 界面、发布元数据、隔离生产构建 | 均退出 0。界面检查仍列出既有差异。生产构建在内存产生一个 11,031,941 字节的产物 | `fix6-check-ui.log`、`fix6-check-release.log`、`fix6-build.log` |
| 提示词离线校验 | 12 个环节、19 段正文、59 个行为样例和 28 个拒绝样例通过，退出 0 | `fix6-prompts.log` |
| 规格、契约、离线检查文件、验收表、原型和根发布产物 | 开始和构建后各核对十项，均与第四轮保存的相对路径摘要一致 | `fix6-start-hashes.log`、`fix6-hashes.log` |

### 11.4 完整套件及核验

- 低并发完整套件的 78 项脚本全部通过。2,681 项代码测试中 2,674 通过、0 失败、0 取消、7 跳过，退出 0，见 `fix6-full-c3.log`。最多并发三个文件。前批出现超时的深度、子任务审批隔离、MCP 工具范围继承用例分别耗时约 312 毫秒、1.43 秒、2.53 秒。
- 七项跳过包括两个依赖 FFmpeg 和 ffprobe 的视频集成用例、一个依赖本机环境的 Bash 用例以及四个 PowerShell 平台用例。没有将它们计入通过。
- 默认并发 `npm test` 的 78 项脚本全部通过。2,681 项代码测试中 2,672 通过、1 失败、1 取消、7 跳过，退出 1，见 `fix6-npm-test.log`。本轮 26 项、第五轮 41 项、第四轮 22 项都通过。MCP 工具范围继承用例耗时约 10.97 秒，因 10 秒时限取消。第三阶段本地向量测试关闭语义功能时预期 `disabled`，实际为 `timeout`，该断言失败。
- 向量测试在 `tests/s3QuickSelection.test.ts` 第 485 行指定可选分支时限 40 毫秒，在第 603 行检查关闭状态。`quickEngine.ts` 第 1001～1003 行在检查开关前先检查截止时间。这个顺序能解释观察到的状态差异，未据此推定唯一原因。该用例在合并回归、低并发全套及单独文件复跑均通过。本轮未更改第三阶段向量逻辑、子任务逻辑或任何测试时限。
- 默认并发完成后单独复跑这两份文件，16/16 通过，退出 0，见 `fix6-recheck-timing.log`。向量与 MCP 用例分别耗时约 267 毫秒和 651 毫秒。这些是完整用例耗时。默认并发仍有波动，不能宣称已稳定通过。
- `fix6-verify-delivery.log` 核对两次全套的 2,759 个测试名称及出现次数，与第五轮全套的 2,733 项加本轮 26 项恰好一致。另检查九条实际回执与十六条保密拒绝记录、第五轮会话测试正文起始摘要、五个未跟踪源码及测试文件行末空白、映射和日志。`fix6-diff-check.log` 只涉及已跟踪文件。`fix6-protected-final.log` 再次核对十个受保护文件。`fix6-check-evidence.log` 为证据脱敏检查。完整命令和退出码见 [`fix6-commands.txt`](evidence/fix6-commands.txt)。

### 11.5 局限与未测项

- 本轮以明确的操作对象和分句关系辨别业务限制。无法确认对象时保持拒绝，复杂省略、转述或其他语种仍可能误排除。原始输入和未经核验的模型新增文字不会仅因内容类似某条规则而获得转交许可。
- 全部测试使用临时隔离的虚构数据与本机模拟响应或接收器。未使用真实用户资料，未验证真实 Obsidian、外网、远端模型语义、服务端签名或缓存命中、真实费用、真实向量推理和完整自动压缩触发。
- 本轮由直接修复会话完成，未调度其他执行者。未迁移、切换旧管线、提交或发布。保留原有修改与历史证据。结果供第四阶段独立复审使用，未将任何 M 项整项标为通过，也未进入第五阶段。
