# Scribe Ai 记忆系统 V2 · 第一阶段基线 S1-IMPL 交付报告（含 S1-FIX1、S1-FIX2 修复）

**范围**：仅第一阶段基线（S1-IMPL）与 S1-FIX1、S1-FIX2 修复。S1-FIX1/S1-FIX2 只修复第一阶段脚本、夹具、证据与说明，本批没有修改生产代码，没有实现 V2 新功能，没有修复旧缺陷，没有调用真实模型/网络/宿主，没有写 Git。所有内容基于工作区 `docs/agent-memory-v2/` 规格、虚构隔离材料与实际旧实现实测。

**一句话结论**：旧实现可加载空库、旧会话与旧库只读副本（读取前后字节一致）；已实测两工作区与主 Agent / 普通对话 / 侧聊 / 子代理四类入口的旧基线；四条回归基线命令与六项项目检查已运行并记录差异与失败；M01～M24 与提示词规范 6.3 尚待 V2 实现和真实联调，本批全部保持“未测/未通过 V2”。

## 一、交付物与本次增量路径

本次在已存在的未跟踪目录 `docs/agent-memory-v2/` 下新增子目录，并在仓库根新增独立脚本目录；没有删除、回退或覆盖任何原有文件：

| 路径 | 类型 | 说明 |
|---|---|---|
| `docs/agent-memory-v2/s1-impl/README.md` | 新增 | 本报告 |
| `docs/agent-memory-v2/s1-impl/A1-A5-worktree-baseline.md` | 新增 | 工作树现状、A1～A5 逐项职责/调用/测试/差异 |
| `docs/agent-memory-v2/s1-impl/commands-and-evidence.md` | 新增 | 环境、确切命令、退出码、结果与隔离说明 |
| `docs/agent-memory-v2/s1-impl/m01-m24-checklist.csv` | 新增 | M01～M24、8 组补充断言、提示词 6.3 第一张表 8 组联调、第二张表 7 组接入回归样例的阶段/基线/待验证清单（共 47 数据行） |
| `docs/agent-memory-v2/s1-impl/fixtures/README.md` | 新增 | 虚构夹具说明与复跑方法 |
| `docs/agent-memory-v2/s1-impl/fixtures/legacy-vault-readonly/` | 新增 | 虚构旧会话 + 旧记忆库快照（18 个文件） |
| `docs/agent-memory-v2/s1-impl/evidence/` | 新增 | 脱敏日志、JSON 证据、退出码、执行前后工作区哈希清单等 |
| `scripts/memory-v2-s1/bundle-runner.cjs` | 新增 | 局部打包运行 S1 基线 TypeScript 入口（不污染 npm test / 构建摘要） |
| `scripts/memory-v2-s1/fixture-build.ts` | 新增 | 用旧实现生成虚构夹具 |
| `scripts/memory-v2-s1/fixture-verify.ts` | 新增 | 空库、旧会话、旧库只读副本加载与不回写断言 |
| `scripts/memory-v2-s1/baseline.ts` | 新增 | 两工作区 + 四类入口旧基线实测 |

原有未提交/未跟踪变动（`181` 个已修改跟踪文件、`1` 个已删除跟踪文件、起始 `106` 个未跟踪顶层条目）全部保留，见 `evidence/git-status-before.txt` 与 `evidence/workspace-before.sha256`。公开清单已对 `107` 条既有私有会话目录条目仅保留聚合摘要，详见 `evidence/workspace-manifest-summary.json`；其中 `docs/agent-memory-v2/` 原有 5 项规格文件与 `prompts/` 未被改动。

## 二、任务 1：工作树与 A1～A5 接线核查

详细矩阵见 [`A1-A5-worktree-baseline.md`](./A1-A5-worktree-baseline.md)。要点：

- 工作树：detached HEAD `477d4614`（分支显示空）；HEAD 与规格基准提交一致；大量本地改动与未跟踪记忆模块使仅检出不成立，必须基于本工作树。
- 记忆内核：`src/orchestration/memory/` `27` 个顶层生产文件、`tests/` `20` 个测试相关文件；A1～A5 所引用的文件路径与行号已逐条抽查，均仍指向所述逻辑；`src/orchestration/context/longTermMemory.ts` 保持已删除状态。
- 调用关系：启动装配同时创建长期记忆、复盘、整理与触发器；会话控制器冻结授权并创建记忆运行；上下文构建器注入旧 `memory-index` 常驻块与尾部 `<memories>` 动态提醒；两个旧工具走 `memoryTools`；复盘/整理通过提交观察器和触发队列运行；旧数据走 Markdown + `state.json`，V2 新库 `.scribe-ai/memory-v2/memory.sqlite` 当前源码尚无实现。
- 与规格“旧基线”的差异：`test-bundle.mjs` 当前忽略额外过滤参数，导致附录 B 前三条命令实际运行整包（详见命令文档）；旧重启套件需用 `paired-restart` 才得到 41 项；全量 `agent` 套件存在 `subagentSkills` 10 秒并发超时取消项；`lint` 因原有未跟踪 `output/*.mjs` 失败；`check:ui` 通过但报告既有样式基线差异；`build` 仅在隔离副本验证且通过。
- 已知失败已原样记录，不修旧缺陷、不放宽标准。`A1-A5-worktree-baseline.md` 将旧实现关键缺陷列为 V2 必须处理的基线事实，例如普通对话注入工作区常驻块、学习准入未排除普通对话、直接提交关闭时拒绝仅内存标记而排队会写显式拒绝、交付引用上限 16、查询时补向量、旧主题预览 100 条上限、缺失工作区回退库根/当前目录。

## 三、任务 2：可复现安全夹具与旧库只读验证

- 夹具全部为虚构标识（`fixture-*`、`/虚构库/工作区/Alpha|Beta`、`legacy-conv-*`），不含真实资料、真实路径、账号或凭据。
- **空库**：新建空 vault，用实际旧 `createConversationStore` 与 `createLongTermMemoryService` 加载：对话列表 0、常驻 0 条、召回 0 条、查询投影提示无匹配、存储 0 条；读取前后 vault 均为 0 文件（没有偷偷创建 `.scribe-ai`）。见 `evidence/fixtures-evidence.json` 的 `emptyVault`。
- **旧会话**：按当前每对话目录布局的 2 条旧会话（其中 1 条带任务来源）和 1 条无 `session` 头、无消息编号的扁平旧格式均通过实际 `createConversationStore.load` 加载；来源引用构造与 `checkConversationSource` 核对通过。
- **旧库只读副本**：复制夹具到隔离目录并将所有文件设为 `0444`、目录设为 `0555` 后，用旧记忆 Vault 驱动、文件日志、旧 Markdown 存储、旧主题预览、旧整理/复盘状态读取。读取前后 18 个文件逐个 SHA-256 完全一致（聚合 `93dba77a…`），`readonlyEnforced=true`。Vault 读取为 Alpha 得到 `fixture-pref-global + fixture-dec-alpha`，Beta 得到 `fixture-pref-global + fixture-dec-beta`；Alpha 经验召回与查询投影不出现 Beta 内容；旧主题预览 1 条有效 + 1 条跳过；整理/复盘状态版本均为 1。
- 复跑脚本与断言：`scripts/memory-v2-s1/fixture-verify.ts`（只读验证，可重复执行）；夹具生成脚本 `fixture-build.ts`；说明见 `fixtures/README.md`。

## 四、任务 3：旧实现基线实测（两个工作区 × 四类会话）

证据：`evidence/old-implementation-baseline.json`（脱敏摘要，无正文与绝对路径）。方法：在隔离临时 vault 中用实际旧服务写入虚构全局偏好、Alpha/Beta 决定与经验；分别用实际旧 `createLongTermMemoryService` 与真实会话控制器（带真实签名工作区记录、`contextBuilder`、工具注册/执行、子代理控制器）驱动请求。

### 两个工作区

| 观察 | 实测旧事实 | V2 目标/差异 |
|---|---|---|
| 常驻块 | Alpha = `fixture-pref-global, fixture-dec-alpha`；Beta = `fixture-pref-global, fixture-dec-beta` | 旧实现全局偏好共享、工作区决定隔离；V2 还需 personal/workspace/conversation/task 四级与可工作区偏好 |
| 经验召回 | Alpha 命中 `fixture-exp-alpha`；Beta 命中 `fixture-exp-beta` | 旧实现按工作区隔离已有效果；条件/关联/深度等 V2 能力未实现 |
| 查询投影 | Alpha 命中蓝色决定，未出现绿色/Beta | 无跨区泄漏（本查询场景）；V2 还需作用范围与来源权限复核 |
| 范围强制 | 工作区范围偏好保存被拒（`invalid`）；全局范围决定保存被拒（`invalid`） | V2 要求偏好可限定作用范围，不再强制全局 |
| 路径缺失 | `memoryWorkspacePath` 无工作区时先回退 `vaultRoot`、再回退 `cwd`（实测均 true） | V2 禁止回退库根，无法核验工作区须明确不可用 |

### 四类入口（Alpha 与 Beta 均测）

| 入口 | 旧工具清单（记忆相关） | 常驻块 | 动态尾块 | 继承父记忆 | 旧事实与 V2 差异 |
|---|---|---|---|---|---|
| 主 Agent 常规任务 | `SearchMemory=true`, `WriteMemory=true`（共 13 工具） | 1 个，位于消息下标 1（历史后任务前），含本区决定+全局偏好 | 本次指令未命中经验，0 个 | — | 看似符合入口上限，但工具定义非固定机制；无深度模式；V2 未测 |
| 普通对话（dialog） | `SearchMemory=false`, `WriteMemory=true`（共 4 工具） | **1 个，仍含当前工作区决定**（Alpha 蓝色 / Beta 绿色） | 0 个 | — | **旧行为偏差**：V2 要求普通对话只用个人层+本对话，禁止隐式采用工作区/笔记目录/库根；学习准入也未排除普通对话 |
| 侧聊 | 两者均 false（9 工具） | 0 个 | 0 个 | 否（无 fixture 记忆编号） | 旧实现符合“不自动加载、不复制父记忆”方向；工具回执/授权/子任务引用继承未测 |
| 子代理 | 两者均 false（6 工具） | 0 个 | 0 个 | 否（无 fixture 记忆编号） | 旧实现符合“不自动加载、不复制父记忆”方向；完整提交/回执继承未测 |

### 预期（V2 规格）与当前旧事实对照

| 入口 | V2 预期（主文档 2.2） | 当前旧实现事实 | 是否一致 |
|---|---|---|---|
| 主 Agent 常规任务 | 个人+当前工作区+本对话（动态块可取当前任务）；两个工具固定声明；普通轮零前置生成调用 | 载入全局偏好+当前工作区决定；首轮简单场景两工具可见但由动态可见性裁剪；无固定声明/深度模式证据 | 部分接近，固定声明与四级范围未实现 |
| 普通对话（含笔记对话） | 只用个人共享+本对话；禁止隐式采用工作区/笔记目录/库根；允许显式写本对话，写个人共享必须用户明确选择并确认；无长期查询工具、无深度推理、无自动学习 | 仍注入当前工作区常驻决定；无 `SearchMemory`、有 `WriteMemory`；旧学习准入对普通对话两种完成态返回 `eligible=true` | **不一致（旧实现越权包含工作区与学习准入）** |
| 侧聊 | 不自动加载两块、不复制父快照、无工具、无学习；可读原产品允许的选区和可见对话 | 本次 Alpha/Beta 实测无两块、无记忆工具、请求不含父级 fixture 记忆；工具回执/授权/子任务引用继承与学习未在本批测 | 本次可见部分一致，V2 完整断言未测 |
| 子代理/隔离委派 | 两块均不自动加载、不复制父任务记忆包、无工具、无学习；可收明确分派材料 | 本次 Alpha/Beta 实测无两块、无记忆工具、请求不含父级 fixture 记忆；未测显式材料与回执继承 | 本次可见部分一致，V2 完整断言未测 |

### 旧学习准入与授权基线事实

- `retrospectiveRunEligibility` 实测：主任务 `done` / `file-changes-done` 均 `eligible=true`；普通对话 `done` / `file-changes-done` 也均为 `eligible=true`（旧实现未排除普通对话）；计划任务 `excluded-task-kind`。
- 缺授权旧记录：自动准入 `memory-not-authorized`，历史预览 `eligible=true`；明确拒绝记录在自动与历史预览都返回 `memory-not-authorized`（体现“缺授权”与“明确拒绝”在旧代码中的不同处理，但 V2 仍要求历史仅单次明示授权）。
- 关闭记忆时 `freezeMemoryGrant` 返回 `allowed=false`。行为按入口不同：直接提交（`App.tsx:784`）默认仅由 `markMemoryGrantDenied` 在内存非枚举属性上打标记，JSON 往返后 `memoryGrantWasDenied=false`，且请求不写 `memoryGrant`（当前 `old-implementation-baseline` 仅验证该内存标记）；排队（`App.tsx:1034` 传 `persistDenial=true`，并由 `sessionController.ts:954–970` 入队包装兜底）会把 `allowed:false` 显式写入请求并随队列记录持久化；插话（`sessionController.ts:1873–1882`）若原消息已有授权则沿用，否则关闭时只清临时状态、不写明确拒绝。这是 V2 必须为各入口持久化明确拒绝并绑定用途/版本的现状依据；上述路径的重启恢复边界未实测。

## 五、任务 4：回归基线命令与六项项目检查

完整命令、环境、日志路径见 [`commands-and-evidence.md`](./commands-and-evidence.md)。汇总：

| 命令 | 退出状态 | 结果概述 | 证据 |
|---|---:|---|---|
| 附录 B 命令 4：`node docs/agent-memory-v2/prompts/check.mjs` | 0 | 通过：59 行为样例、28 拒绝样例、12 环节、19 段正文 | `evidence/check-prompts.log` |
| 附录 B 命令 1：`node scripts/test-bundle.mjs agent orchestration/memory/tests/ …` | 1 | 实际跑整套 agent：2091 项，2083 通过、0 失败、1 取消（`subagentSkills` 10 秒超时）、7 跳过 | `evidence/regression-1-agent-memory.log` |
| 附录 B 命令 2：`node scripts/test-bundle.mjs communication contextComposition.test requestSnapshot.test` | 0 | 实际跑整套 communication：255 通过 | `evidence/regression-2-communication.log` |
| 附录 B 命令 3：`node scripts/test-bundle.mjs agent pairedRestartCache` | 1 | 实际跑整套 agent：同上 1 项取消；补充专有 `paired-restart` 套件 41 项通过 | `evidence/regression-3-paired-restart.log`、`evidence/targeted-paired-restart.log` |
| `npm run test:agent` | 1 | 2091 项：2083 通过、0 失败、1 取消（同一超时） | `evidence/npm-run-test-agent.log` |
| `npm run test:communication` | 0 | 255 项全部通过 | `evidence/npm-run-test-communication.log` |
| `npm run check:ui` | 0 | 通过，打印既有样式基线差异 | `evidence/npm-run-check-ui.log` |
| `npm run lint` | 1 | 既有未跟踪 `output/*.mjs` 4 个错误 + 1 个既有警告；未执行后续 `check:ui`（已单独运行） | `evidence/npm-run-lint.log` |
| `npm test` | 1 | 脚本测试 78 通过；bundle 2346 项：2338 通过、0 失败、1 取消、7 跳过 | `evidence/npm-test.log` |
| `npm run build` | 0 | 在隔离副本中 check-release/check-ui-style/tsc/esbuild 全通过；原 `main.js` 未覆盖 | `evidence/npm-run-build.log` |

- 取消用例单独运行 `src/orchestration/tests/subagentSkills.test.ts`：10/10 通过，目标用例 754ms；因此全量并发下的 10 秒超时按已知基线失败/抖动记录，未改测试或放宽超时。证据：`evidence/diagnostic-subagentSkills-single.log`。
- 所有测试/构建在隔离副本执行（`node_modules` 只读符号链接复用，`TMPDIR` 在隔离目录内），原工作区 5684 个原有文件哈希前后完全一致；公开清单脱敏汇总见 `evidence/workspace-manifest-summary.json`（原整体摘要 `ae0d4d76…` 保留）；`main.js`、`styles.css` 哈希未变。

## 六、任务 5：M01～M24、补充断言与 6.3 清单

清单文件：[`m01-m24-checklist.csv`](./m01-m24-checklist.csv)（47 行数据：M01～M24、8 组复核后补充断言、提示词规范 6.3 第一张表 8 组联调、第二张表 7 组接入回归样例）。约定：

- **基线列**只写本批实测或明确标注的旧代码静态事实；**V2 验收列**全部保持“未测/未通过”，不把旧测试结果、离线样例检查或本地模拟填入 V2 通过栏。
- 对应阶段按主文档阶段表映射：数据与范围（阶段 2）、快速路径与预算（阶段 3）、工具与深度（阶段 4）、后台/迁移（阶段 5）、界面/性能/效果（阶段 6）、旧代码退出与回退（阶段 7）。
- 需特别保留的 V2 待验证项：所有补充断言（关闭记忆重启后拒绝、版本与授权匹配时可撤销取代与软删除而彻底清除后撤销失效、条数已满插话与并行结果、17～20 查询/常驻>16/空选择/混合签名工具批次、派发前取消/发送后失败/重试/保温、唯一虚构文本诊断泄漏、>100 旧主题/未完成事务/数据库过新/备用构造、评测空结果与失败不计通过）以及 6.3 两张表共十五组产品联调用例（八组联调 + 七组接入回归样例）均已逐行列出，未提前标通过。

## 七、未完成项与风险

1. **V2 本身未实现**：本批按限制不写第二阶段及以后代码；M01～M24 的 V2 验收、真实模型、真实宿主、真实缓存命中、真实费用与效果评测均未测。
2. **真实宿主/界面未测**：`check:ui` 只是静态源码/CSS 校验，不是真实 Obsidian 截图；M21 需在阶段 6 用真实宿主补截图与三语/窄屏/键盘检查。
3. **全量 agent 套件不稳定点**：`subagentSkills` 在并发全量下 10 秒超时取消，单独运行通过；本批未改旧测试，后续切换 V2 前应保留为已知基线并单独复核，不能据此放松 V2 验收。
4. **既有 lint 失败与环境差异**：`output/**/*.mjs` 报错和 `src/interaction/novel/vault/index.ts` 告警来自原有未提交内容，本批未触碰；`docs/agent-memory-v2` 规格文件仍为未跟踪状态，交接时需继续保留。
5. **旧库读取副本的范围**：只读验证覆盖了旧会话（每对话目录与扁平旧格式）、旧 Markdown 记忆、旧主题预览、旧日志/整理/复盘状态与 Vault 驱动读取；没有覆盖真实用户库、归档分段、压缩分叉、真实 BGE 向量模型或真实 SQLite（V2 库尚不存在）。没有写入或改动任何用户真实目录。
6. **命令参数与规格记录的差异**：`test-bundle.mjs` 不再支持额外过滤参数，规格中旧的 218/11 计数无法直接复现；本批按实际输出记录，后续文档维护者需知悉。

## 八、工作树与任务收尾确认

- 未执行任何 `git commit`、`git add`、`git reset`、`git stash`、`git merge`、`git push`，未删除或回退任何原有用户文件/产物，未访问原工程、真实用户数据、密钥或其他会话。
- 本次仅新增上述 `docs/agent-memory-v2/s1-impl/` 与 `scripts/memory-v2-s1/` 内容；原有工作树改动保持原样。临时隔离副本 `docs/agent-memory-v2/s1-impl/.work/repo-copy/` 与本次产生的临时目录已清理。
- 所有测试、构建与脚手架命令均已退出；无仍在运行的后台测试进程或服务。

## 九、S1-FIX1 修复与复核（2026-12-23）

- **脱敏**：两份公开清单 `evidence/workspace-before.sha256` 与 `workspace-after.sha256` 中的 `107` 条既有私有会话目录条目已仅保留计数与聚合摘要（`7b7e474d…`），不再含路径、目录标识或逐文件摘要；原整单摘要 `ae0d4d76…`、`5577` 条普通工作区条目及虚构夹具 `18` 文件聚合 `93dba77a…` 保留，详见 `evidence/workspace-manifest-summary.json`。本阶段说明与日志中的个人绝对路径已移除；`node scripts/memory-v2-s1/check-s1-fix1.mjs` 自检通过（退出码 0，见 `evidence/s1-fix1-selfcheck.log`），并逐条核对 `5577` 个普通工作区文件摘要仍匹配。
- **夹具重建命令**：`scripts/memory-v2-s1/fixture-build.ts` 已把 `--force` 开关与目标位置参数分离，只允许写入指定虚构夹具目录或 `.work/fixture-rebuild/` 隔离目录；`fixtures/README.md` 提供不覆盖静态夹具与既有证据的完整重建+验证命令。按文档原样复跑退出码均为 0：空库 `0` 文件新增；旧会话与旧库只读副本 `18` 文件读前读后聚合一致；重复执行同样通过；复跑前后现有 `5640` 个工作区文件摘要一致、静态夹具与既有证据未变。详见 `commands-and-evidence.md` 的 S1-FIX1 表与 `evidence/s1-fix1-*.log/exit`。
- **验收清单**：`m01-m24-checklist.csv` 现为 `47` 数据行，补齐提示词规范 6.3 第二张表（第 892～898 行）七组接入回归样例的对应 M 编号、阶段、构造与可判定判据：固定工具声明（M03/M12）、实际渲染（M07/M15）、工具接口转换（M12/M18）、分析到回执（M13/M14）、敏感请求记录（M16/M17）、并发修改（M18/M19）、效果证据（M22/M24）；原有 M01～M24、8 组补充断言、第一张表 8 组联调逐组核对，全部保持“V2 未测/未通过”。第 27 行已按主规格第 115～116 行修正：版本与授权匹配时可撤销取代及软删除（忘记），恢复不恢复已撤销授权，彻底清除后撤销失效。
- **现状与后续约束**：`A1-A5-worktree-baseline.md` 已补充 A4 五项（建新库、选择性导入、防重复、切换与回退、清除旧代码）的实际对应入口与“未执行”状态；区分直接提交（仅内存拒绝标记）、排队（写入显式 `allowed:false` 并随队列持久化）与插话的处理及未测重启边界；区分请求记录/摘要脱敏的现有条件（`containsLocalEvidence` 省略分支、独立轨迹脱敏、摘要 opaque 集合）与缺口（主模型协调器构造记录对象未传递该标记、摘要排除集未列显式写入）；按主规格 2.3 区分总开关默认关闭、两个自动块默认开启但受总开关控制、模型用途分别关闭，并补充普通对话写个人共享须用户明确选择并确认。除上述文档与第一阶段脚本/证据外，未改动生产代码、原规格、用户原有文件或其他阶段内容。

## 十、S1-FIX2 修复与复核（2026-12-23）

- **脱敏自检去除个人常量**：`scripts/memory-v2-s1/check-s1-fix1.mjs` 已删除源码中拆分存放的真实用户名与工作区编号常量，改为运行时读取当前环境身份、主目录与工作区路径，通用检测用户主目录路径、工作区路径与编号，并还原相邻字符串拼接后复查；命中时报错只给模式名与相对路径，不打印敏感值。自检覆盖 `docs/agent-memory-v2/s1-impl/`（含自检脚本自身）与 `scripts/memory-v2-s1/` 全部新增材料，并内置拆分字符串检测自测；`node scripts/memory-v2-s1/check-s1-fix1.mjs` 退出码 0。
- **普通复验不改写既有证据**：`scripts/memory-v2-s1/fixture-verify.ts` 默认证据位置改为 `docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json`；`fixtures/README.md` 普通复验命令显式把证据写到 `.work/`，并区分首次生成（公开基线证据 `evidence/fixtures-evidence.json` 仅首次生成或明确刷新时显式写入）与后续复验（只写 `.work/`）。按文档命令连续重复运行普通复验两次、隔离重建并验证两次，退出码均为 0；空库 `0` 文件新增，静态夹具与重建副本 `18` 文件读前读后哈希一致。复验前后保护快照（静态夹具 `35` 条目与 `46` 个既有证据文件、共 `64` 个文件）的内容哈希、修改时间与权限全部一致，详见 `commands-and-evidence.md` 的 S1-FIX2 表与 `evidence/s1-fix2-*.log` / `.exit`。
- **收尾**：临时目录 `docs/agent-memory-v2/s1-impl/.work/` 已清理；未改动生产代码、原规格、真实用户资料，未执行 Git 写操作。