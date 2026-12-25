# S1-IMPL 现状与附录 A1～A5 接线基线

本文件只记录当前工作树的真实状态与旧实现接线，不改写规格文档，也不代表 V2 已实现。基准提交：`477d4614`（detached HEAD），运行时未提交工作树。所有行号与入口均已对照当前文件核实；文件职责按静态源码与实际调用/测试复核。

## 一、工作树与文件基线

- 工作目录：隔离 worktree 根目录（本报告路径如无特别说明均相对工作区根）。
- Git：`HEAD = 477d4614296fce14277167c4dc35f7225f4d7a5a`，detached HEAD；主分支为 `main`。未执行提交、暂存、重置、合并、推送或其他写 Git 操作。
- 起始状态（`evidence/git-status-before.txt`）：`181` 个已跟踪文件已修改，`1` 个已跟踪文件删除（`src/orchestration/context/longTermMemory.ts`，与规格附录 A3 所说“已在工作树删除的旧上下文文件不要恢复”一致），`106` 个未跟踪顶层条目（包含原有 `.scribe-ai/`、`docs/agent-memory-v2/`、`output/`、未跟踪的 `src/orchestration/memory/`、`src/tools/toolWindow.ts` 等）。
- 记忆内核文件与规格交接说明一致：`src/orchestration/memory/` 顶层 `27` 个生产文件、`tests/` 下 `20` 个测试相关文件，全部处于未跟踪状态；未提交的工具、上下文、会话存储和 `docs/agent-memory-v2/` 规格文件均按原样保留。
- 原有文件保护：执行前后对工作区原有 `5684` 个文件（排除 `node_modules`、`.git` 和本次新增目录）逐一计算 SHA-256，原清单全文摘要均为 `ae0d4d76f27c06b346f3bf10b2b0193c70d6593b4360d856bb023422af18af10`；公开清单中 `107` 条既有私有会话目录条目已仅保留计数与汇总摘要（`7b7e474d…`），其余 `5577` 条普通工作区文件条目逐条保留，脱敏前后两份清单一致（文件摘要 `8a006163…`），见 `evidence/workspace-before.sha256`、`evidence/workspace-after.sha256` 与 `evidence/workspace-manifest-summary.json`；原有 `main.js`（`3861c8d5…`）与 `styles.css`（`12ccf58f…`）哈希未变。虚构夹具 `18` 个文件读取前后聚合哈希 `93dba77a…` 一致。
- 规格文档本身（`docs/agent-memory-v2/README.md`、`记忆系统提示词设计与实现规范.md`、`acceptance.csv`、`memory-center.html`、`prompts/`）未改动；本次新增仅写入 `docs/agent-memory-v2/s1-impl/` 与 `scripts/memory-v2-s1/`。

### 与规格“旧基线”的差异与已知失败

| 项目 | 规格记载 | 当前实测/事实 | 影响与处置 |
|---|---|---|---|
| `scripts/test-bundle.mjs` 过滤参数 | 附录 B 以 `agent orchestration/memory/tests/ longTermMemory.test …` 等参数运行并记录 218 / 11 项 | 当前脚本只读取第 2 个参数作为套件名（`all/agent/communication/powershell/paired-restart`），多余位置参数被忽略；`agent` 套件实际发现并运行 `2091` 个测试，`communication` 实际 `255` 个 | 四条基线命令按原文执行并记录实际结果；另补跑 `node scripts/test-bundle.mjs paired-restart` 对应规格中的重启对照 |
| 重启对照入口 | 附录 B 用 `node scripts/test-bundle.mjs agent pairedRestartCache` 得 41 项 | 该原文命令实际运行整个 `agent` 套件（2091 项）；专有 `paired-restart` 套件单独运行得到 `41` 项通过、`0` 失败 | 两条都记录；不把旧套件数字填成 V2 通过 |
| 全量 `agent` 套件的超时用例 | 规格旧基线未提 | `src/orchestration/tests/subagentSkills.test.ts` 的“分派时 MCP 范围随任务交给可调用的子 Agent”在全量并发套件中反复于 `10000ms` 超时（`fail 0`、`cancelled 1`，进程退出码 1）；单独运行该文件 10/10 通过，该用例 `754ms` | 记录为已知基线失败/并发超时；原因未修（本批不动生产与测试代码） |
| `npm run lint` | 规格要求记录基线失败 | 失败（退出码 1）：现有未跟踪 `output/scribe-conversation-dedup-2026-12-20/codec.mjs` 4 个 `no-control-regex` 等错误，另有 `src/interaction/novel/vault/index.ts` 一条警告；因 `&&` 后续 `check:ui` 未执行 | 与本次新增无关；`npm run check:ui` 已单独运行并通过 |
| 界面样式基线 | 规格要求记录 | `npm run check:ui` 退出码 0；打印大量与基线文件的既有差异（S1/S2/S3/S5 等计数变更），属于工作树原有未提交样式改动 | 不把差异当作本次引入 |
| 构建产物 | 规格要求记录 | 原工作区 `main.js` 为旧产物（10,480,520 字节）；`npm run build` 在隔离副本目录执行通过（副本 `main.js` 10,521,039 字节），未覆盖原工作区产物 | 原产物保持不可覆盖；构建日志见证据 |
| 记忆内核未跟踪文件 | 规格交接说明提到 27+20 | 与当前一致；`src/orchestration/context/longTermMemory.ts` 已删除 | 不能仅靠检出 `477d4614` 复现基线，必须使用本工作树 |

## 二、A1 已核对差异（现状复核）

| 规格 A1 项 | 当前真实情况（复核结论） | 证据 |
|---|---|---|
| 记忆按偏好/项目决定/经验分类，偏好与全局范围捆绑 | `types.ts`/`paths.ts` 强制偏好只能 `global`、决定与经验只能 `workspace`；实测保存工作区偏好与全局决定均被拒绝（`invalid`）。没有 `personal / workspace / conversation / task` 四级范围 | `old-implementation-baseline.json` 的 `workspaceScopedPreferenceRejected`、`globalDecisionRejected` |
| 本地向量适配可在查询时补候选向量 | `vector.ts` 的 `MemoryVectorIndex.vectorsFor()` 在 `similarities()` 查询路径对缺失条目批量调用 embedder 并写 `vectors.json`；`runtime.ts` 的 `similarities()` 每次查询前 `ensureVectorFresh`/裁剪 | 源码 `vector.ts:125–216`；旧测试 `runtime.test.ts`、`advanced.test.ts`；未调用真实 BGE 模型 |
| 常驻块在历史后，尾部汇总提醒；旧问题提醒会累加 | `contextBuilder.ts` 在保留历史后、首任务前插入 `memory-index` 常驻块；锚点机制按历史提问位置保存/恢复旧问题经验提醒并在尾部汇总。实测四类会话的常驻块位置与工具可见性见下 | `contextBuilder.ts:1591–1603, 2542–2547, 2920–3110`；`memoryAnchorRestart.test.ts` |
| 交付引用校验写死 3 类/2 范围 | `contextDelivery.ts` 的 `memoryRef` 仅接受 `preference/decision/experience` 与 `global/workspace`，`memoryAnchor`/`memoryReceipt` 对引用数上限 `16` | `contextDelivery.ts:252–264, 430–442, 441–443`；`taskStore.ts:1223–1224` |
| 普通对话工具白名单含显式写入、不含长期查询；侧聊/子代理另有限制 | `runContext.ts` 的 `dialogTools` 含 `WriteMemory`，不含 `SearchMemory`；`toolVisibility.ts` 按 `sideChat/subagentId/intent/automation` 过滤。实测普通对话仍注入工作区常驻块（旧行为，V2 要求禁止隐式采用工作区） | `runContext.ts:23–24`、`toolVisibility.ts:27–29`；`old-implementation-baseline.json` 四个入口实测 |
| 默认常驻/经验/条数为 1,600 / 2,400 / 3 | `settings.ts` `DEFAULT_MEMORY_RECALL_SETTINGS` 确为 `1600/2400/3`；实测归一化默认值一致；无两个独立开关与新安装默认值 | `settings.ts:48–52`；`old-implementation-baseline.json` 的 `settingsDefaults` |
| 已有历史搜索、知识库、小说记忆独立 | 当前源码各有独立目录/授权；旧记忆没有合并这些授权。`legacyImport` 仅只读预览/手动导入旧主题 | `services.ts`、`orchestration/knowledge/`、`orchestration/novel/`、`orchestration/semantic/` |

## 三、A2 记忆内核 27 个顶层文件逐项处置

处置列沿用主规格 A2；对应测试列列出现有覆盖文件（未列出的 V2 断言待后续阶段）。

| 文件 | 实际职责 | 处置 | 调用关系 | 现有测试 |
|---|---|---|---|---|
| `types.ts` | 记录/来源/证据/范围/查询/错误类型与错误类 | 改造 | 全记忆模块、`types.ts` 引用 | 全部记忆测试 |
| `settings.ts` | 记忆设置、召回/复盘/整理默认值与归一化、根目录切换计划 | 改造 | `index.ts`、`services.ts`、`main.ts`、`settings/defaults.ts` | `stage5Settings.test.ts`、`proactive.test.ts` |
| `paths.ts` | 记忆根、私有目录、安全相对路径、工作区范围哈希、类别范围强制、索引排除 | 改造 | `store.ts`、`runtime.ts`、`legacyImport.ts`、知识库排除 | `drive.test.ts`、`runtime.test.ts`、`stage5Settings.test.ts`、`sourcePolicy.test.ts` |
| `index.ts` | 记忆模块统一导出入口（类型、服务、工具函数） | 改造 | 测试与调用方优先从这里导入 | 间接由各记忆测试覆盖 |
| `sources.ts` | 来源定位净化、证据键/独立来源键、对话来源构造与核对 | 复用并扩展 | `runtime.ts`、`retrospective.ts`、`consolidation.ts`、`writes.ts` | `retrospectiveSource.test.ts`、`sourcePolicy.test.ts`、`advanced.test.ts`、`stage5Rework.test.ts` |
| `sourceAccess.ts` | 来源授权判定接口类型（`MemorySourceDecision/Authorizer`） | 复用并扩展 | `runtime.ts` 类型与 `services.ts` 注入 | `sourcePolicy.test.ts`、`runtime.test.ts` |
| `grant.ts` | 冻结提交/入队/插话时的接收方授权；`markMemoryGrantDenied` 仅在内存对象上做拒绝标记 | 复用并扩展 | `sessionController.ts`、`interaction/retrievalUi.ts`、`App.tsx`、`contextBuilder.ts` | `memoryAnchorRestart.test.ts`、`proactive.test.ts`、`sessionController.test.ts` 相关用例 |
| `userText.ts` | 提取真实用户片段、否定/取消/引用判断、指令定位 | 复用并扩展 | `runtime.ts`、`writes.ts`、`retrospectiveInput.ts` | `proactive.test.ts`、`retrospective.test.ts`、`advanced.test.ts` |
| `writes.ts` | 显式写入意图分析、原话核对、旧工具写入执行与候选保存 | 复用并扩展 | `memoryTools.ts` → `runtime.explicit()`；`retrospectiveInput.ts`、`consolidationRules.ts` | `proactive.test.ts`、`advanced.test.ts`、`consolidation.test.ts` |
| `drive.ts` | 文件/Vault 两种驱动：列、读、条件写、移动、路径穿越与链接防护 | 仅兼容 | `runtime.ts` 默认文件驱动、`services.ts` 注入 `createMemoryVaultDrive` | `drive.test.ts`、`stage5Rework.test.ts` |
| `markdown.ts` | 旧记忆 Markdown frontmatter/正文解析、序列化、核心哈希 | 仅兼容 | `store.ts` | `store.test.ts`、`stage5Rework.test.ts` |
| `legacyImport.ts` | 旧主题 `.scribe-ai/memory/<scope>/*.txt` 只读预览（上限 100 条）与手动导入待确认 | 仅兼容 | `interaction/memory/MemoryDialogs.tsx`；本次夹具验证也用其预览 | `stage5Settings.test.ts`（部分）、本次 `fixture-verify` |
| `store.ts` | 长生命周期文件记忆主存：版本/冲突/撤销/删除/墓碑/排除/刷新/来源核对、事务计划 | 重写后移除旧实现 | `runtime.ts` 的 `storeFor`；旧测试大量直接使用 | `store.test.ts`、`advanced.test.ts`、`consolidationDeletion.test.ts`、`stage5Rework.test.ts` |
| `journal.ts` | `.scribe-ai/long-term-memory/state*.json` 原子读写与结构校验；内存测试替身 | 重写后移除旧实现 | `store.ts`；`services.ts` 注入文件实现 | `stage5Settings.test.ts`、`stage5Rework.test.ts`（经 store/运行时） |
| `search.ts` | 中文二切词、关键词评分、近重复判定、余弦相似度、经验排序阈值 | 复用局部算法 | `render.ts`、`runtime.ts`、`vector.ts`、`userText.ts`、`writes.ts`、`consolidationRules.ts`、`contextBuilder.ts` | `runtime.test.ts`、`advanced.test.ts`、`proactive.test.ts` |
| `vector.ts` | 本机嵌入适配、内容指纹、向量索引读写与查询互补向量 | 复用局部算法 | `runtime.ts` | `runtime.test.ts`、`advanced.test.ts`（含模拟向量/损坏场景） |
| `runtime.ts` | `LongTermMemoryService`/`MemoryRun`：按工作区开库、常驻、经验召回、锚点、投影、显式写入、跨区读、来源核验、向量清理 | 重写后移除旧实现 | `services.ts`、`sessionController.ts`、`contextBuilder.ts`、`memoryTools.ts`、UI 与管理页 | `runtime.test.ts`、`advanced.test.ts`、`memoryAnchorRestart.test.ts`、`proactive.test.ts`、`stage5Acceptance.test.ts` |
| `render.ts` | 三段常驻块预算与渲染、经验提醒预算/去重/蒸馏的 `<system-reminder><memories>` 组装 | 重写后移除旧实现 | `runtime.ts`、`contextBuilder.ts`、`contextDelivery.ts` | `runtime.test.ts`、`stage5Acceptance.test.ts`、`memoryAnchorRestart.test.ts` |
| `retrospective.ts` | 复盘队列/提交观察器/历史提炼/预算计量/模型调用与取消、状态持久化 | 改造 | `services.ts` 注入并包装会话存储；`main.ts` 刷新/释放；UI 历史页 | `retrospective.test.ts`、`retrospectiveSource.test.ts`、`proactive.test.ts`、`memoryRetroStage5.test.tsx` |
| `retrospectiveInput.ts` | 任务准入判断、真实用户消息抽取、工具活动/验证事实、提示词构造与响应解析校验 | 改造 | `retrospective.ts` | `retrospective.test.ts`、`proactive.test.ts`、`retrospectiveSource.test.ts` |
| `retrospectiveState.ts` | `retrospective.json` 状态结构、校验、裁剪与文件/内存存储 | 改造 | `retrospective.ts`、`services.ts` | `retrospective.test.ts`、`stage5Rework.test.ts` |
| `consolidation.ts` | 整理服务：冲突/提炼/归纳/技能建议、确认/忽略/失效、合并撤销、清理与状态流转 | 改造 | `services.ts`；`consolidationTrigger` | `consolidation.test.ts`、`consolidationAdjacent.test.ts`、`consolidationRegression.test.ts`、`consolidationSecurity.test.ts` |
| `consolidationRules.ts` | 合并/建议草稿、差异预览、技能名校验、备注规范化、近似比较 | 改造 | `consolidation.ts` | `consolidation.test.ts`、`consolidationAdjacent.test.ts`、`consolidationSecurity.test.ts` |
| `consolidationState.ts` | `consolidation.json` 状态、合并记录、变更事件、清理和存储 | 改造 | `consolidation.ts`、`services.ts` | `consolidationAdjacent.test.ts`、`consolidationRegression.test.ts`、`consolidationDeletion.test.ts` |
| `consolidationTrigger.ts` | 监听记忆写入/删除/复盘候选与定时/空闲触发整理 | 改造 | `services.ts`、`main.ts` 释放 | `consolidationAdjacent.test.ts`、`stage5Settings.test.ts`（通过服务开关） |
| `skillPort.ts` | 将已确认整理建议接到技能库审核流程，冲突检查与共享目录边界 | 复用或隔离 | `services.ts` 的 `createMemorySkillPort` | `consolidation.test.ts`、`consolidationSecurity.test.ts` |
| `systemNotes.ts` | 旧备注里的系统待确认标记写入/剥离与兼容旧文案 | 复用或隔离 | `writes.ts`、`consolidationRules.ts` | 由 `consolidation.test.ts`/`proactive.test.ts` 等间接覆盖 |

## 四、A3 跨模块接入点（按职责）

| 能力/模块 | 真实文件与接线 | 对应测试/本次基线 |
|---|---|---|
| 会话/任务/归档/共享内容/历史版本 | `storage/conversationStore.ts`（条目回放、分段、归档、共享帧、按对话目录迁移）、`taskStore.ts`、`conversationArchive.ts`、`sharedContent.ts`、`historyVersions.ts`、`types.ts` | `conversationStore.test.ts`、`conversationRecord.test.ts`、`conversationLog.test.ts`、`sharedContent.test.ts`；本次 `fixture-verify` 实际加载旧会话与无编号扁平旧格式 |
| 工作区、真实路径、信任与本地状态 | `orchestration/workspace.ts`（`validWorkspace`/`prepareWorkspace`/`checkWorkspace`/签名）、`storage/localState.ts`（设备、`memoryScope`、工作区回执、执行模式）、`storage/paths.ts` | `workspaceOpeningAndCatalog.test.ts`、`sessionController.test.ts`；本次基线用真实 `initializeLocalState` + 签名工作区记录驱动多工作区会话 |
| 本地 BGE、数据库探测 | `orchestration/semantic/{backend,builtin,transformers.worker}.ts`、`knowledge/sqlite.ts`（`loadNodeSqlite`/`resolveSqliteModule`） | `embeddingServices.test.ts`、`embeddingAssets.test.ts`、`independentIndexes.test.ts`、`knowledgeHost.test.ts` |
| 服务装配与开关 | `services.ts:187–246,286–322`、`main.ts:277–279,597–607`、`orchestration/settings/defaults.ts` | 无独立单测；由 `sessionController.test.ts`、`stage5Settings.test.ts` 等间接覆盖；本次 `baseline.ts` 按生产式注入 |
| 入口/插话/重试/侧聊/子代理 | `sessionController.ts`（`memoryForRun`/`freezeMemoryGrant`/`runTask`/`enqueue` 包装/`steer`/`createSideChat`）、`runContext.ts`、`sideRuntime.ts`、`subagents/controller.ts`、`policies/permissions.ts` | `sessionController.test.ts`、`dialogScope.test.ts`、`subagentSession.test.ts`、`subagentSkills.test.ts`；本次 `baseline.ts` 四类入口实测 |
| 工具声明/校验/可见性与执行 | `tools/memoryTools.ts`、`toolCatalog.ts`、`toolVisibility.ts`、`toolDiscovery.ts`、`toolWindow.ts`、`toolInvocation.ts`、`defineTool.ts`、`runtime/toolAdmission.ts`、`toolCoordinator.ts` | `toolWindow.test.ts`、`toolSurface.test.ts`、`statefulTools.test.ts`、`toolSnapshot.test.ts`、`contextPolicy.test.ts`；本次基线记录各入口可见工具 |
| 上下文组装与交付恢复 | `context/contextBuilder.ts`、`contextDelivery.ts`、`conversationHistory.ts`、`runSummary.ts`、`runtime/agentLoop.ts`、`modelCoordinator.ts` | `contextBudget.test.ts`、`contextDelivery.test.ts`、`longTermMemory.test.ts`、`memoryAnchorRestart.test.ts`、`toolWindow.test.ts`、`pairedRestartCache.test.ts` |
| 前缀缓存与请求记录 | `communication/prefixCache.ts`、`prefixStability.ts`、`cacheWarmer.ts`、`contextComposition.ts`、`providers.ts`、`requestSnapshot.ts`、`requestProvenance.ts`、`context/promptXml.ts`、`promptContext.ts` | `communication.test.ts`、`contextComposition.test.ts`、`requestSnapshot.test.ts`、`prefixStability.test.ts`、`prefixWarmingRestart.test.ts`、`pairedRestartCache.test.ts` |
| 记忆管理界面与反馈 | `interaction/MemoryManager.tsx`、`interaction/memory/*`（7 文件）、`components/MemoryFeedbackRow.tsx`、`SettingsTab.ts`、`locales/messages.ts`、`styles.css` | `memoryCenterStage5.test.tsx`、`memoryRetroStage5.test.tsx`、`memoryReworkStage5.test.tsx`、`memorySettingsStage5.test.tsx`、`memoryChatFeedbackStage5.test.tsx`、`memoryModalControls.test.ts`、`memoryStyleRework.test.ts`、`uiLocalization.test.ts` |
| 用量与账本 | `orchestration/meteredService.ts`、`usageStats.ts`、`storage/usageLedger.ts`、`interaction/usage/*` | `usageStats.test.ts`、`usageLedger.test.ts`、`usageLedgerRecording.test.ts`、`usageSettings.test.tsx`；旧类别仅 `memory-retro` |
| 独立能力隔离 | `orchestration/novel/`、`knowledge/`、`semantic/`、主聊天历史、笔记索引、技能库保持独立；`src/orchestration/context/longTermMemory.ts` 已删除 | `independentIndexes.test.ts`、`knowledgeHost.test.ts`、`knowledgeChat.test.ts`、`localRetrieval.test.ts`、`novel` 相关测试 |

## 五、A4 删除与切换条件（本批只核对现状与入口，均未执行）

| A4 项 | 规格要求（主文档附录 A4 第 1～5 条） | 当前实际对应入口/依据 | 本批状态 |
|---|---|---|---|
| 1 建新库 | 新内核运行时旧数据只读、不双写；空库先跑通手工常驻、来源核对、双块与快速检索；独立运行时版本选择，每次只启用一条管线 | 启动装配 `src/services.ts:187–246,286–322`、`src/main.ts:277–279,597–607`；会话备用构造 `src/orchestration/sessionController.ts:938–954`；旧数据入口 `src/orchestration/memory/{paths,journal,store,runtime}.ts`；SQLite 探测 `src/orchestration/knowledge/sqlite.ts:54–94`。当前源码没有 `.scribe-ai/memory-v2/memory.sqlite` 实现，也没有新旧管线运行时版本选择开关 | 未执行（后续阶段） |
| 2 选择性导入 | 分开预览旧主题、旧三类 Markdown 与旧配置；旧私有事务/向量状态只识别不作为正文；旧主题超过 100 条可继续读取或列出未处理项；偏好先进待确认且确认本库共享后才生效；决定/经验按已核验工作区映射；展示差异、无法处理原因与可撤销批次号 | 旧主题预览与导入 `src/orchestration/memory/legacyImport.ts:63–88`（仍为 100 条上限）、`src/interaction/memory/MemoryDialogs.tsx:295–361`；旧记忆读写 `src/orchestration/memory/{store,markdown}.ts`；设置与根目录 `src/orchestration/memory/settings.ts`、`src/orchestration/memory/paths.ts`。尚无 V2 三类分开预览、待确认流转、批次号与撤销入口 | 未执行 |
| 3 防重复 | 去重键由库、原始格式、原条目身份、内容版本与确认目标范围组成；批次号只用于审计与撤销；同源新版进入差异预览；旧项已忘记先检查屏蔽标识；重复导入不复制；一次失败不得半批生效；撤销不覆盖后来编辑 | 旧版本/撤销/墓碑与状态 `src/orchestration/memory/{store,journal,consolidationState,retrospectiveState}.ts`；整理状态流转 `src/orchestration/memory/consolidation.ts`。尚无 V2 导入批次、去重键与整批事务入口 | 未执行 |
| 4 切换与回退 | 先在副本验证；切换前停止旧提交观察器、调度器和写入，取消在途调用，冻结旧队列并作废迟到回调；旧状态只读保留，不删用户文件；主服务注入与会话控制器备用构造入口同时切换，缺新服务时明确不可用；回退只允许切旧只读查看或停用 V2，保留新旧数据，禁止自动向旧模型重新授权 | 旧服务装配/提交监听包装 `src/services.ts:187–246,286–322`、`src/orchestration/sessionController.ts:954–970`；后台整理/复盘及释放 `src/main.ts:277–279,597–607`、`src/orchestration/memory/{consolidationTrigger,retrospective}.ts`；会话备用构造 `src/orchestration/sessionController.ts:938–954`；开关入口 `src/main.ts:597–607` 仅控制旧总开关。尚无 V2 版本选择、切换冻结或只读回退入口 | 未执行 |
| 5 清除旧代码 | 新入口、两种历史格式、权限、重启、导入撤销和回退测试通过后，移除旧热路径、旧写库、常驻格式器、旧向量更新、旧调度订阅和重复设置；旧解析器隔离保留；不得删除用户 Markdown、原会话、索引目录或其他功能 | 旧热路径与写入 `src/orchestration/memory/{runtime,render,store,vector,retrospective,consolidation,consolidationTrigger}.ts`；装配/订阅 `src/services.ts:187–246,286–322`、`src/main.ts:277–279,597–607`；旧解析器 `src/orchestration/memory/{legacyImport,markdown}.ts` 待隔离兼容。前述前置测试均未执行，旧代码未移除 | 未执行（前置测试未通过） |

## 六、A5 工作树复核依据与 14 个接线点

以下逐条核对 A5 编号对应源码位置（行号抽查均仍指向所述逻辑），并说明 V2 必须处理的方向；本批只记录基线，不实现。

| A5 | 当前源码依据（复核） | 现状事实 / V2 重构要求 |
|---|---|---|
| 1 | `services.ts:187–246,286–322`；`sessionController.ts:938–954`；`main.ts:277–279,597–607` | 启动时同时组装 `longTermMemory`、`memoryRetrospective`、`memoryConsolidation`、`memoryConsolidationTrigger`，并包装会话存储；卸载时释放整理/复盘，但长期记忆服务未在 `main.ts` 同处显式 `dispose`；`sessionController` 另有备用构造路径。V2 只能保留一个可写内核，切库/停用/卸载须取消订阅与后台任务并释放连接/向量任务 |
| 2 | `storage/paths.ts:22–43`；`localState.ts:127–137,246–252`；`workspace.ts:81–137`；`knowledge/sqlite.ts:54–94`；`memory/runtime.ts:1296–1303` | 已有库数据根、设备 `memoryScope`、工作区签名、SQLite 探测。旧 `memoryWorkspacePath` 在任务无工作区时回退到 `vaultRoot` 再回退 `cwd`（本次实测两个回退均 true）；V2 禁止这种缺失路径回落，库根须有明确独立归属 |
| 3 | `App.tsx:784,1034`；`interaction/retrievalUi.ts:22–28`；`memory/grant.ts:1–44`；`sessionController.ts:954–970,1761–1774,1873–1882` | 提交/入队/插话通过 `freezeMemoryGrant` 记录 `allowed` 与接收方字符串。关闭时行为分路径：直接提交（`App.tsx:784`）默认仅在内存对象打不可序列化的拒绝标记（`markMemoryGrantDenied`，JSON 往返后丢失，本次实测 `afterJsonRoundTrip=false`），请求不写 `memoryGrant`，当前脚本只验证该内存标记；排队（`App.tsx:1034` 传 `persistDenial=true`，并由 `sessionController.ts:954–970` 入队包装兜底）会把 `allowed:false` 显式写入请求并随队列记录持久化；插话（`sessionController.ts:1873–1882`）若原消息已有授权则沿用，原消息无授权且当时关闭时只清临时状态、不写明确拒绝。直接提交、排队与插话的重启恢复边界均未实测。V2 必须为各入口持久化明确拒绝并绑定用途/版本 |
| 4 | `runContext.ts:21–80`；`sessionController.ts:381–397`；`contextBuilder.ts:749–778` | 入口裁剪：`runContext` 的 `dialogTools` 只含 `WriteMemory` 不含 `SearchMemory`；`sideChatTools` 不含记忆工具；`memoryMainEligible` 排除 review/side/subagent/delegated/isolated/goal/automation 等，但未排除 `dialog`（普通对话）。本次实测普通对话仍加载工作区常驻块并可见 `WriteMemory`（旧行为）；V2 普通对话只许个人层+本对话范围（写个人共享须用户明确选择并确认），计划只读不给工具 |
| 5 | `memory/retrospective.ts:837–886,914–923,1862–1877`；`retrospectiveInput.ts:49–63` | `retrospectiveRunEligibility` 只检查授权、完成状态 `done`/`file-changes-done` 与若干任务类型，未排除 `conversationKind === 'dialog'`；本次实测普通对话两种完成态均为 `eligible=true`。V2 入队/历史预览/执行三处需共用准入，排除普通对话与受限入口 |
| 6 | `memory/sources.ts:168–204,235–258`；`semantic/sourceIndex.ts:119–166`；`semantic/service.ts:78–79,207–220,253–263` | 来源引用包含任务/消息指纹、分支键（`taskBranchKey`）与对话版本；无编号消息按首条用户指令定位；`checkConversationSource` 区分失效与暂时不可读；语义服务提供排除/恢复/删除授权。V2 需为工具回执、手写、撤回通知补映射，不能把匹配不上的原文当已核验 |
| 7 | `tools/memoryTools.ts:56–173`；`defineTool.ts:10–18,112–145`；`toolVisibility.ts:27–29`；`toolInvocation.ts:94–119,143–175`；`runtime/toolCoordinator.ts:66–69,224` | `SearchMemory` 只接受 `query` 字符串（本地读取，无深度模式）；`WriteMemory` 使用旧参数（category/title/replaces/quote 等）；可见性与执行前权限在 `sceneTools`/`prepare` 再检查；工具校验使用 Draft 7 兼容对象。V2 需统一新契约、区分本地读取与模型外发（深度模式）、重试重验、旧查询兼容但旧写参数不直通 |
| 8 | `toolDiscovery.ts:83–120`；`toolWindow.ts:405–426,434–501`；`contextBuilder.ts:1017–1167,2279–2282,2514–2533,3131–3136` | 工具窗口动态按场景/发现/窗口容量裁剪；记忆工具依赖 `sceneTools` 过滤，不是固定声明；上下文构建在压缩换窗时重整工具。V2 需固定声明进入首批、保留集合和换窗路径，并按实际适配器工具清单验收 |
| 9 | `promptXml.ts:4–36,105–141`；`contextBuilder.ts:1591–1603,2542–2547,3089–3110`；`providers.ts:1641–1654`；`prefixCache.ts:388–411` | 旧常驻标签为 `memory-index`，带 `residentMemory` 标志；动态经验提醒为尾部 `system-reminder` 内 `<memories>` 数组，合并多个提醒并标临时尾部。V2 需注册 `resident_memory` / `recalled_memory` 受控段，位置一历史后任务前、位置二收尾后，旧标签仅兼容识别 |
| 10 | `memory/runtime.ts:696–749`；`contextDelivery.ts:252–264,430–442,547–584`；`taskStore.ts:1223–1224` | 旧查询先用内部 token 占位再投影为 `<memories>` 文本；交付记录校验 `memoryRef` 写死 3 类/2 范围、引用上限 16；`mergeUnsaved` 按锚点合并。V2 需新旧双解码、空选择覆盖、数量上限覆盖 10 动态条/20 主动查询条，并对正文保持脱敏 |
| 11 | `runtime/modelCoordinator.ts:187–242`；`communication/requestSnapshot.ts:117–156`；`providers.ts:1256–1267,1301,1534,1589,1821–1861` | 现有条件：请求带 `containsLocalEvidence` 时，独立调用轨迹按 `redactContent` 省略正文/输出/错误详情；请求快照捕获对象带该标记时会省略 body/base64 与来源审计（`requestSnapshot.ts:118–123`）。缺口：主模型协调器在 `modelCoordinator.ts:188–193` 独立构造请求记录对象时未传递 `containsLocalEvidence`，该省略分支在当前主记忆请求记录路径不会触发；重试/派发/保温的真实写入与脱敏验证未做。本次未做真实网络/真实模型验证；V2 要求显式传递脱敏标记、仅真实派发提交交付记录，保温不触发新记忆业务且脱敏不依赖自动块存在 |
| 12 | `conversationHistory.ts:34–63`；`runSummary.ts:6–20`；`promptContext.ts:25–27,283–288`；`communication/contextComposition.ts:35–60`；`prefixStability.ts:758,855`；`MemoryFeedbackRow.tsx:45–73` | 历史过滤旧 `MemorySave`/`WriteMemory` 工具与 `memory-index` 块；运行摘要将长期查询工具（`runSummary.ts:6–19` 的 opaque 集合，如 `MemoryRead`/`MemorySearch`/`SearchMemory`）排除出材料行，但排除集未列入显式写入（如 `WriteMemory`），写入回执仍可能进入摘要；上下文统计把 `memory-index` 归入 `memoryFiles`；前缀稳定性把 `memory-index`/`<memories>` 分类为 memory；旧反馈从时间线解析。V2 需双块不入历史/摘要、摘要同时省略长期读写材料、新反馈走本地操作记录、按通道核算预算 |
| 13 | `memory/settings.ts:29–52,142–174`；`settings/defaults.ts:64,290`；`types.ts:65,208–218,869,2233,2301–2306`；`storage/usageLedger.ts:9`；`usageStats.ts:147`；`memory/MemoryCenter.tsx:152` | 旧整理 `enabled/skillsEnabled` 默认 true；用量类型仅 `memory-retro`；`TaskMemoryGrant` 只有 `allowed/recipient`；设置归一化丢弃未知字段。V2 需版本化归一化与保存；按主文档 2.3：长期记忆总开关默认关闭，常驻注入与快速自动召回两个自动块默认开启但受总开关控制，自动提取、模型整理、深度推理分别默认关闭；新用途枚举需加入账本白名单与汇总 |
| 14 | `memory/vector.ts:16–33,127–149,203–216`；`semantic/backend.ts:11`；`memory/paths.ts:5–16,60–72`；`memory/legacyImport.ts:63–88` | 本机 BGE 适配器存在；`vectorsFor` 查询时补齐缺失向量并落盘；`legacyImport` 预览旧主题最多 100 条，超出静默截断，跳过计数记录无效项；本次夹具预览 1 条有效+1 跳过。V2 需前台只读索引、独立分区、导入预览覆盖多根目录并明确列出超过 100 条的未处理项 |

## 七、旧实现运行流程（大白话）

1. **启动装配**：插件打开笔记库后，服务层同时创建长期记忆、记忆复盘、记忆整理和触发器等对象；长期记忆默认关闭，只有总开关打开后才运行主请求注入和读写。
2. **用户提交问题**：界面或会话控制器把“当前是否允许记忆 + 目标模型与地址”冻结到任务请求里。关闭时不同路径行为不同：直接提交只在内存对象上打一个不可序列化的拒绝标记，请求不写 `memoryGrant`；排队通过界面传入的持久化拒绝参数和会话控制器的入队包装，把 `allowed:false` 明确写入队列记录；插话若原消息已有授权则沿用，否则关闭时不写明确拒绝、只清临时状态。上述路径的重启恢复边界均未实测。
3. **主请求前**：会话控制器为允许的入口创建记忆运行对象；上下文构建器按当前授权读取常驻记忆（偏好+当前工作区决定）插入历史后、任务前；如果本轮提问与某条经验相似，还会在末尾追加一个临时提醒块，并从会话记录按旧锚点恢复之前问题的提醒。
4. **模型要查/写记忆**：主 Agent 常规窗口可见 `SearchMemory`/`WriteMemory`；查询先返回内部占位标记，再由运行对象按当前授权投影为文本回执；写入只处理当前用户明确原话，先核对版本与来源。
5. **任务结束**：会话存储提交事件通知复盘服务；复盘服务按“授权+完成状态+入口”筛选任务，再调用模型提取候选写入工作区（当前实现漏排普通对话）。整理服务接收写入/删除/复盘事件，生成合并、冲突和技能建议，经确认后写回。
6. **旧数据**：旧 Markdown 记忆按偏好全局、决定/经验按工作区分目录保存，状态写入 `.scribe-ai/long-term-memory/state.json`；旧主题文件可通过管理界面只读预览后手动导入；旧向量文件独立存放在私有目录。新 V2 库路径 `.scribe-ai/memory-v2/memory.sqlite` 当前源码尚未出现。
