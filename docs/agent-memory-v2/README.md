# Scribe Ai 记忆的实现与验收

[使用指南](../guide/workflows/memory-v2.md) · [English guide](../guide/en/workflows/memory-v2.md) · [数据与备份](../guide/reference/data.md) · [提示词与接口](./记忆系统提示词设计与实现规范.md) · [两轮主题页验收](./wiki-followup-acceptance.md)

本文对应开发分支。2027-01-01 核对的工作区基于 `f1cf1416`，包含下文的权限保存修复。[1.2.5 发布标签](https://github.com/ItsDalk-Lane/Scribe-Ai/releases/tag/1.2.5)指向 `477d4614`，没有下文的双库实现。清单版本相同，安装来源和使用范围见[版本对照](../guide/start/install.md)。

<a id="storage"></a>
## 1. 启用、写入与恢复

新库默认关闭记忆。未指定旧版的安装使用双库服务。显式选择旧版、回退或配置中的版本值无效时，记忆停用，旧服务不会接管。旧 Markdown、旧单库 `memory.sqlite` 和 `vectors.json` 留在原处，不导入，也不继承旧授权。用户单次确认的历史提炼只处理选定的聊天材料。

两份 SQLite 数据库位于当前笔记库的 `.scribe-ai/memory-v2/`。常驻库 `resident.sqlite` 保存个人铁律和主题目录。档案库 `archive.sqlite` 保存事实、来源、版本、权限与后台任务。写入时将两库放在同一事务内，事实与目录一起提交或一起回滚。原始对话仍由会话服务保存。

**升级前关闭所有实例并备份整个目录。** 已有结构 7 或 8 的成对数据库可升级至结构 9。只读查询不升级，已启用时在首次获准写入时升级，未启用时在启用时升级。缺少一侧、身份或版本不一致时停止写入。不要单独替换其中一份。恢复旧备份可能重新引入已撤权的内容，先核对[升级与恢复条件](../guide/workflows/memory-v2.md#更新前备份)。

<a id="delivery"></a>
## 2. 发送范围与入口权限

### 2.1 从提交到实际发送

提交或排队时记录任务获准的用途、工作区、来源版本和接收方。组装请求时取当时与当前权限的交集。发送前还要核对实际地址、协议、模型及所用材料。插话可以收窄范围。无法核实原工作区时不改用库根，撤权后重新开启也不会恢复旧任务的许可。

- **开场常驻**放在保留历史之后、当前任务之前。默认最多 200 行、25,000 个 UTF-8 字节，先触及任一限制就停止。标题、换行、转义和未读提示都计入。个人铁律最多使用约三分之一的空间，余下空间给目录。未读内容可通过只读工具按当前任务可见的逻辑行继续查阅。
- **动态召回**把相关档案放在本次请求末尾。内部预算约 800 个词元，最多 3 条。工作区只能覆盖常驻与召回的开关。工具往返和重试复用仍有效的选择，插话后复核目标。并行深度回忆只能加入同任务后续已有请求，不另行唤醒模型。
- **发送记录**将材料选择、工具回执引用和每次真实派发分开记录。重启时按编号、版本与授权恢复，不能核验的正文不再发送。预览不能证明已经发送，发送记录也不能证明模型采用了材料。详见[上下文回放](../context-delivery.md#记忆的位置与恢复)。

<a id="access"></a>
### 2.2 各入口的权限上限

| 入口 | 可自动读取的范围 | 记忆工具和学习 |
| --- | --- | --- |
| 常规主 Agent 任务 | 个人共享、当前工作区、本对话。动态召回还可使用当前任务状态 | 可查询或按明确请求写入。深度回忆、来源原文及聊天原话另受授权限制。只有合格的成功任务能进入自动学习 |
| 普通对话与笔记对话 | 个人共享、本对话 | 只能请求写入本对话，不主动查询，不自动学习 |
| 计划模式 | 获准的个人、工作区和本对话材料 | 只读自动提供的材料，不声明记忆工具，不自动学习 |
| 侧聊、获准的子代理 | 不超过主对话或派生任务允许的个人、工作区和本对话范围，按自己的模型复核 | 只读查询，不能查聊天原话、深度回忆、写入或学习。子代理默认关闭记忆 |
| 审查、选区、自动化、目标续轮、通知 | 不继承隐藏记忆 | 不提供记忆工具，不自动学习 |

主对话原文、深度回忆原文和技能建议分别确认。每次确认只提交一次设置变更。主对话原文许可适用于本库，实际发送受任务接收方约束。深度回忆原文和技能建议分别绑定到深度模型与整理模型。未选整理模型时也能单独管理两项原文授权。

手工编辑不调用模型。通过工具写入时需核对本轮用户的直接要求，更改已有记录还要核对目标版本。扩大共享范围或新设个人铁律等操作需预览确认。停用、忘记和彻底清除的效果见[记录管理](../guide/workflows/memory-v2.md#关闭记忆与管理记录)。

<a id="background"></a>
## 3. 学习与主题维护

常规主 Agent 任务成功保存后，插件按任务授权和来源版本登记提取工作。按批准计划执行的任务、指定目标的请求以及被排除的输入不参加自动学习。未选整理模型时，合格任务可以等待。选定模型后，插件会复核仍在等待的任务，符合条件的材料可能发往该模型。

提取、核对偏好、更新裁决、跨任务整理和主题重建共用一个记忆整理模型。同一对数据库一次只允许一个后台阶段执行。任务等待模型响应时仍须持有执行权，提交前再核对权限、来源与版本。中断后遇到已发送但结果不明的请求，不能当作成功或直接重发。日常后台整理没有单独的次数和费用上限。深度回忆有独立授权与额度。

主题页由有效档案及其依据生成。读完成员列表后可能仍需核对成员正文。逐字引用要查同一条记录的来源。主题默认使用通用结构，按需读关联页，由用户指定其他用途。资料的本地比对、单批模型核对、保留为工作区记忆和允许本机生成向量各有独立边界，详见[资料核对](../guide/workflows/memory-v2.md#用资料核对缺口)。

<a id="verification"></a>
## 4. 实现与回归入口

| 需要核对的行为 | 实际路径 | 对应测试 |
| --- | --- | --- |
| 旧版停用与双库一致性 | [服务装配](../../src/services.ts) → [运行选择](../../src/orchestration/memoryV2/runtime.ts) → [打开、升级和提交](../../src/orchestration/memoryV2/db.ts) | [安装与回退](../../src/orchestration/memoryV2/tests/s7Exit.test.ts) · [中断与错配](../../src/orchestration/memoryV2/tests/databasePair.test.ts) |
| 入口和接收方 | [任务提交](../../src/orchestration/memoryV2/capture.ts) → [入口限制](../../src/orchestration/memoryV2/grants.ts) → [授权复核](../../src/orchestration/memoryV2/grantsOps.ts) | [排队与插话](../../src/orchestration/memoryV2/tests/sessionEntries.test.ts) · [授权矩阵](../../src/orchestration/memoryV2/tests/grants.test.ts) · [侧聊与子代理](../../src/orchestration/memoryV2/tests/delegatedMemory.test.ts) |
| 原文与技能建议的独立授权 | [确认按钮](../../src/interaction/memoryV2/SettingsModels.tsx) → [核对接收方与设置版本](../../src/interaction/memoryV2/SettingsData.ts) → [保存和撤回](../../src/orchestration/memoryV2/lifecycle.ts) | [有无整理模型时的界面操作、写入次数、授权与接收方](../../src/orchestration/memoryV2/tests/s7Save.test.ts) |
| 开场、召回与重试 | [默认值](../../src/orchestration/memoryV2/settings.ts) → [选择](../../src/orchestration/memoryV2/quickEngine.ts) → [请求组装](../../src/orchestration/context/contextBuilder.ts) → [派发核对](../../src/orchestration/memoryV2/dispatchAudit.ts) | [常驻与续读](../../src/orchestration/memoryV2/tests/resident.test.ts) · [预算](../../src/orchestration/memoryV2/tests/s3PromptBudget.test.ts) · [交付](../../src/orchestration/memoryV2/tests/wikiDelivery.test.ts) |
| 主动查询与写入 | [工具](../../src/tools/memoryV2Tools.ts) → [查询](../../src/orchestration/memoryV2/searchOps.ts) · [深度回忆](../../src/orchestration/memoryV2/deepOps.ts) · [写入](../../src/orchestration/memoryV2/writeOps.ts) | [查询](../../src/orchestration/memoryV2/tests/s4SearchOps.test.ts) · [深度请求](../../src/orchestration/memoryV2/tests/s4DeepWiring.test.ts) · [写入与确认](../../src/orchestration/memoryV2/tests/s4WriteOps.test.ts) |
| 自动学习、整理与恢复 | [调度](../../src/orchestration/memoryV2/maintenance.ts) → [执行权](../../src/orchestration/memoryV2/executor.ts) → [取材、派发与提交](../../src/orchestration/memoryV2/backgroundOps.ts) | [模型缺失与恢复](../../src/orchestration/memoryV2/tests/organizer.test.ts) · [跨工作区偏好](../../src/orchestration/memoryV2/tests/crossWorkspaceHabits.test.ts) · [并发](../../src/orchestration/memoryV2/tests/pairExecutor.test.ts) |
| 主题页与资料授权 | [界面](../../src/interaction/memoryV2/WikiPanel.tsx) → [单批核对](../../src/orchestration/memoryV2/wikiBatchReview.ts) · [保留与授权](../../src/orchestration/memoryV2/wikiDocuments.ts) → [分段读取](../../src/orchestration/memoryV2/wikiReader.ts) | [界面](../../src/interaction/tests/wikiPanel.test.tsx) · [结构升级](../../src/orchestration/memoryV2/tests/wikiRepair.test.ts) · [跨轮复验](../../src/orchestration/memoryV2/tests/wikiFollowup.test.ts) |

在仓库根目录运行 `node docs/agent-memory-v2/prompts/check.mjs` 核对提示词规范和虚构样例。运行 `node scripts/test-bundle.mjs wiki` 检查主题页专项，`npm test` 覆盖脚本与产品回归。运行 `bash scripts/wiki-repair/followup/verify-offline.sh` 复算已有答卷与计时。这些检查均不能代替重新运行真实模型或独立复审。

<a id="evidence"></a>
## 5. 验收结果与历史基线

**主题页两轮共通过 31 项，W30 部分通过。** 尚缺第二人独立判读[首批 96 项](./wiki-followup/independent/review.html)和[增补 47 项](./wiki-followup/joint/independent/review.html)。W31 完成了计时与用量核算，长链检索仍超出预设门槛。现有结果不足以推荐默认自动补读或自动选择用途。

| 范围 | 设计与实测 |
| --- | --- |
| 主题页两轮合并 | [逐项结论与边界](./wiki-followup-acceptance.md) · [第二轮实施与复跑](./wiki-followup.md) · [独立新题与问答对照](./wiki-followup-study.md) · [性能与用量](./wiki-followup-performance.md) |
| 主题页首次实现与首轮修复 | [原方案](./wiki-plan.md) · [S0–S7 实施](./wiki-results.md) · [修复前观察](./wiki-review-evidence.json) · [修复方案](./wiki-repair-plan.md) · [验收条件](./wiki-repair-acceptance.md) · [首轮结论](./wiki-repair-results.md) · [问答](./wiki-repair-study.md) · [开销](./wiki-repair-performance.md) |
| 双库和整理模型 | [重构设计](./refactor-plan.md) · [实施记录](./implementation-log.md) · [A01–A20 验收表](./refactor-acceptance.csv) · [推理档位实测](./stage-effort-evaluation.csv) |
| 重构前的单库 | [原规格与历史断言](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/883085766e3b6735248430a752a37bfe96dc17bb/docs/agent-memory-v2/README.md) · [M01–M24 历史验收](./acceptance.csv) · [旧交互原型](./memory-center.html)。旧导入流程和常驻词元预算只用于复盘 |
