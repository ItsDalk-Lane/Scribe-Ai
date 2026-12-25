# Scribe Ai 记忆系统 V2 · 第三阶段 S3-IMPL / S3-FIX1 / S3-FIX2 / S3-FIX3 / S3-FIX4 交付报告

**范围**：第三阶段“快速路径”（S3-IMPL）。本阶段在既有第二阶段 S2-FIX6 数据层/授权/来源/手工表单结果之上，接入并隔离 V2 快速路径：两个固定独立参考块与主模型固定规则、独立预算与条数、权限过滤后的本地文本/对象/任务/时间/条件/有效期/冲突/单层关联与可选本地 BGE 已有向量检索、双块快照复用/局部刷新/恢复、派发前复核与脱敏、三类真实协议适配器本地捕获传输与跨进程重启对照。**没有提前实施第四阶段工具与深度执行器、第五阶段后台提取整理与旧库导入、第六阶段完整管理中心或第七阶段旧管线切换；默认管线仍为旧版。**

**S3-IMPL 初始轮结论（历史记录；最新轮见下方 S3-FIX3 节）**：第三阶段新增 7 个测试文件 23 项测试全部通过（`evidence/s3-green-tests.log`，退出码 0）；第二阶段 24 个既有 V2 测试文件 101/101 通过；合并既有重启/超时测试 135/135 通过；旧记忆界面与会话回归 162 项中 160 通过/2 跳过/0 失败；原话排除与索引 15/15；通信层 255/255；脚本测试 78/78；类型检查、定向 ESLint（0 错误 0 警告）、界面样式检查、发布检查、提示词离线校验（59+28）与隔离生产打包均通过。完整代理套件 2215 项中 2207 通过/0 失败/1 取消/7 跳过，唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单独复跑 10/10 通过。上述自动化仅证明本阶段虚构隔离测试通过，**不能等同于真实 Obsidian 宿主、真实模型/网络、真实 BGE 推理、真实服务端缓存命中或后续阶段整体通过；不将任何 M 项整项标为通过**。

## S3-FIX1 修复轮（本轮增量）

**范围与结论**：仅处理第三阶段初审九组问题，不进入第四阶段及以后产品功能，不改写原规格。修复覆盖派发与保温的实际地址路径、连接指纹和组装后卡片内容/位置/引用/版本复核；来源授权回调与授权编号、查询/目标绑定实时复核；错误回显在进入记录前脱敏；预算整条重规划与溢出原因保留；有效期跨边界缓存重建与条件优先冲突裁决；插话改目标、日期过滤、活动对象/最近对话/状态信号与同源标点去重；可选向量共享 200ms 截止时间与拒绝/复用不扫全库；交付分段锚点原子校验、严格字段与动态上限 10；缺失交付记录安全省略；可复用选择与每次派发尝试分开记录及写盘失败“无法确认”标记。

**本轮实测**：新增 12 项回归测试（`s3Fix1.test.ts` 8 项、`s3Fix1Wiring.test.ts` 4 项）在修复前全部失败并归档（`evidence/s3-fix1-red-tests.log`，退出码 1），修复后全部通过；完整第三阶段测试通配命令共 35/35 通过（含原有 23 项与新增 12 项）；第二阶段 V2 回归 101/101 通过；旧记忆/会话回归 162 项中 160 通过/2 跳过/0 失败；通信层 255/255；脚本测试 78/78；类型检查通过；改动文件定向 ESLint 0 错误（仅保留测试文件既有 `window.setTimeout` 警告 6 条，无新增错误）；提示词离线校验 59+28 通过；证据脱敏检查通过（详见下方 S3-FIX1 命令与证据）。完整代理套件本轮为 `tests 2227 / pass 2219 / fail 0 / cancelled 1 / skipped 7`（退出码 1，唯一取消项为既有 `subagentSkills` 10 秒并发超时，单独复跑 10/10 通过），证据见 `evidence/s3-fix1-test-agent.log` 与命令记录。

**初审已核实审核实测（引述已归档事实，非本代理重跑结果，照实保留）**：独立合并 158/158；提示契约 59+28；证据脱敏通过；普通输入伪造标签及美元替换符、花括号、换行、中文与扩展 Unicode 经真实适配后包装和解码正确；核对 1148 个文件无缺失或权限变化，原规格、原型、提示契约与根目录产物摘要一致；全量归档 2207 通过、0 失败、1 超时取消、7 跳过（取消项独立通过）；全局 lint 4 项既有错误（二者不作拦截）。审核未独立重跑完整构建和全局 lint，未联测真实宿主、BGE、外部模型、服务器缓存、费用及自动压缩完整流程；全部审核测试已结束，未改开发成果。本报告不把这些引述数字改写成“本轮重跑”。

## S3-FIX2 修复轮（本轮增量）

**范围与结论**：仅处理第三阶段第一轮修复复审不通过的七组问题，不进入第四阶段及以后产品功能，不改写原规格。修复覆盖：协议转换后的最终传输内容、位置、引用与接收方必须与获授权快照比对（协议固定查询参数白名单，实际地址摘要只做自身一致校验，授权依据为配置连接与授权快照连接指纹，不再以实际地址自身摘要证明授权）；来源异步复核后再次确认授权、开关、记录版本与依赖，缺少会话读取/授权适配器无法核验的非手工来源拒绝且正常聊天继续；无 HTTP 状态码的传输异常默认脱敏并保留内部错误类别、可用状态码与重试能力；独立事件日期字段与统一日期过滤、无事件日期安全省略且记忆局部失效不中断聊天；不带“取消”的目标替换、仅必要时使用近期对话消解指代、保护符号/数值/条件/范围/来源的事实去重；可选向量索引解析/可用性/计算/计分受共同截止时间与取消约束、接纳前重查时间与取消、无关来源并发核验；同锚点多次暂停恢复按独立提交边界恢复最新完整选择、续做继承已提交签名、交付写盘失败“无法确认”无正文出口且不补发请求。默认管线仍为旧版。

**本轮实测**：新增 12 项回归测试（`s3Fix2.test.ts` 5 项、`s3Fix2Wiring.test.ts` 7 项）修复前全部失败并归档（`evidence/s3-fix2-red-tests.log`，退出码 1），修复后全部通过；第三阶段全部测试 47/47 通过（退出码 0，含原有 35 项与新增 12 项），本地延迟输出 `cold_median_ms=17.27 cold_p95_ms=22.69 hot_median_ms=6.96 hot_p95_ms=9.26`、可选向量超时 `203.06ms status=timeout`；第二阶段 V2 回归 101/101；合并重启/超时 135/135；旧记忆界面/会话回归 162 项中 160 通过/2 跳过/0 失败；原话排除与索引 15/15；通信层 255/255；脚本测试 78/78；类型检查、改动文件定向 ESLint（0 错误 0 警告）、提示词离线校验（59+28）、发布检查、界面检查与隔离生产打包通过；完整代理套件 `tests 2239 / pass 2231 / fail 0 / cancelled 1 / skipped 7`（退出码 1，唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单跑 10/10 通过）；证据脱敏检查通过；清理临时目录后全局 `npm run lint` 退出码 1（4 个既有 `output/*.mjs` 错误、7 个既有警告，与基线一致）。上述自动化仅证明本阶段虚构隔离测试通过，不能等同于真实 Obsidian 宿主、真实模型/网络、真实 BGE 推理或真实服务端缓存命中；不将任何 M 项整项标为通过。

### 七组问题逐项修复与验证

| 组 | 修复结果 | 主要验证 |
|---|---|---|
| 1 协议转换后正文或接收参数 | 传输前以最终转换载荷核对常驻/动态块完整正文、引用包装与相对任务消息位置，缺失/改写/重复/错位即拒绝且不记录派发；接收方按授权快照的供应商/模型/协议/规范化地址/连接指纹核对，只允许 Anthropic 协议固定 `beta=true` 查询参数；传入的完整/路径摘要只核对与真实地址一致，不再以实际地址自身摘要充当授权 | `S3-FIX2-WIRING 1`、`S3-PROTOCOL 1～3`、`S3-RESTART 1` |
| 2 异步来源复核期间撤权与无核验能力 | 非手工来源一律实时核验；异步核验后重新读取设置/授权并再次核对所选记录版本、依赖与来源，失效则移除或返回空；缺少会话读取与授权适配器时拒绝非手工来源，手工来源与正常聊天继续 | `S3-FIX2 2`、`S3-FIX2-WIRING 3`、`S3-FIX1 1` |
| 3 无状态码传输错误泄露正文 | 无 HTTP 状态码的传输异常默认脱敏，保留错误类别、可用状态码、名称/编码与 `RetryableModelError`/`ContextOverflowError` 重试语义；技能访问错误仍原样保留；传输审计、失败、重试、取消与重启记录均无正文 | `S3-FIX2-WIRING 2`、`S3-FIX1-WIRING 2` |
| 4 日期阻断聊天与时间检索 | 记录版本新增独立事件日期字段（库结构版本 2，旧库仅补列不改写设置），事件日期与生效时间分开且不从正文猜测；指定日期统一过滤常驻与动态且无日期安全省略；准备/复核一致，单条异常与局部失效不中断聊天 | `S3-FIX2 4`、`S3-FIX2-WIRING 4`、`S3-FIX1 4` |
| 5 目标替换、无关召回与事实去重 | 识别不带“取消”的目标替换与对比替换，撤销旧目标选择并以新目标重新检索；仅在明确指代/延续时带入近期对话；事实等价键保留正负号、数值与符号，去重同时保护条件、范围与来源；保留显式取消与同源标点去重 | `S3-FIX2 5`、`S3-FIX2-WIRING 5`、`S3-FIX1 4` |
| 6 可选向量迟到结果与来源串行 | 索引读取/解析、可用性检测、查询计算与计分共用绝对截止时间并监听取消，接纳结果前重查时间与取消，超时/取消不写缓存；无关来源核验按权限先行后并发执行，不再串行阻塞 | `S3-FIX2 6`、`S3-FIX1 5`、`S3-LATENCY 1` |
| 7 多次恢复丢选择与交付失败出口 | 分段恢复只取最新提交边界并按分段去重，同组完整重复记录不误判缺段，杂散重复段与缺段仍失效；续做继承已提交 V2 选择签名与派发尝试集合；交付写盘持续失败在任务结果与结束记录标记 `deliveryUnconfirmed` 无正文出口，不补发请求 | `S3-FIX2 7`、`S3-FIX2-WIRING 6/7`、`S3-DELIVERY 2`、`S3-FIX1 6/7` |

### S3-FIX2 本次修改/新增路径

> 下表仅列本轮主动修改或新增的路径；工作树中其余原有未提交/未跟踪内容、第一至三阶段先前材料、原规格、发布产物与既有证据均未由本批覆盖。

| 路径 | S3-FIX2 改动 |
|---|---|
| `src/types.ts` | 请求最终传输核对字段 `memoryV2Wire`、发送/保温回调查询参数、`RunState` 与结束记录 `deliveryUnconfirmed` |
| `src/orchestration/memoryV2/types.ts`、`db.ts`、`rows.ts`、`recordShared.ts`、`recordWrite.ts` | 独立事件日期字段的存储与库结构版本 2 升级（旧库仅补列） |
| `src/orchestration/memoryV2/quickSelect.ts` | 事实等价键保留符号与数值、仅忽略句读标点 |
| `src/orchestration/memoryV2/quickVectors.ts` | 截止时间/取消后接纳前重查、取消立即结束、迟到向量不写缓存 |
| `src/orchestration/memoryV2/quickEngine.ts` | 来源实时核验与异步后复核、并发来源核验、日期统一过滤、目标替换与必要近期对话消解、受保护事实去重、向量计分截止检查、局部失效隔离 |
| `src/orchestration/memoryV2/quickDelivery.ts` | 同锚点同组完整副本分段去重与杂散重复校验 |
| `src/orchestration/context/contextBuilder.ts` | 授权地址与协议固定参数复核、最终传输核对快照 |
| `src/orchestration/context/contextDelivery.ts`、`src/orchestration/sessionController.ts` | 续做继承已提交 V2 选择签名与派发尝试 |
| `src/orchestration/storage/runTranscript.ts`、`taskStore.ts`、`src/runtime/agentLoop.ts` | 交付无法确认标记写入任务返回状态与会话结束记录并支持重启读取 |
| `src/communication/modelRequestConfirmation.ts`、`cacheWarmer.ts`、`providers.ts`、`requestSnapshot.ts` | 查询参数透传与保温复核、最终载荷核对、无状态码异常脱敏及技能访问错误保留 |
| `src/runtime/modelCoordinator.ts` | 保温复核查询参数透传、错误码保留错误名称 |
| `src/orchestration/memoryV2/tests/s3Fix2.test.ts`（新增） | 七组问题服务层与交付/向量/并发回归 |
| `src/runtime/tests/s3Fix2Wiring.test.ts`（新增） | 真实协议/会话接线：转换改写、参数变化、无状态码错误与取消、授权回调关闭开关/无核验重开、日期不阻断、真实插话目标替换与下轮无关请求、两次暂停重建恢复、交付写盘持续失败标记 |
| `docs/agent-memory-v2/s3-impl/{README.md,commands-and-evidence.md,s3-mapping.csv}` 与 `evidence/s3-fix2-*` | 本轮报告、命令记录、映射与脱敏证据 |


## S3-FIX3 修复轮（本轮增量）

**范围与结论**：仅处理第三阶段第二轮修复复审不通过的六组问题，不进入第四阶段及以后产品功能，不改写原规格。修复覆盖：最终传输按协议结构、受控角色与顺序复核（历史同文定位、消息合并、角色、同消息重复、Anthropic 线程与 Responses 续接后缀）；保温重放同样核对最终正文，复核失败取消保温；各现有聊天协议补齐受控查询参数与消息结构适配（含 Gemini `alt=sse` 与 `contents`），无法核验的协议安全省略记忆并继续聊天，仍拒绝任意新增租户参数；末次异步来源核验后同步复核当前条目、依赖版本、来源能力与指纹、有效期及配置/pin 配置版本，覆盖准备、同轮复用、派发、保温与恢复，缺少来源授权回调拒绝非手工来源；真实任务取消信号接入快速准备，同步阻塞向量计算与较大索引解析隔离到独立线程、计分让出事件循环，所有可选工作共享截止时间，取消不启动计算且不把取消轮次记为已尝试；目标替换按最新有效目标计算日期，事件日期在所有版本复制、撤销创建与恢复中保留；交付恢复只接受末尾最新一次完整提交，拒绝跨空选择/跨提交混段与乱序，完整重复仍幂等。默认管线仍为旧版。

**本轮实测**：新增 4+4=8 项回归（`s3Fix3.test.ts` 4 项、`s3Fix3Wiring.test.ts` 4 项），修复前全部失败并归档（`evidence/s3-fix3-red-tests.log`，退出码 1；`tests 8 / pass 0 / fail 8`），修复后全部通过；第三阶段全部测试 55/55 通过（退出码 0，含原有 47 项与新增 8 项），本地同步向量隔离实测 `S3-FIX3 sync_vector_wall_ms=201.08 status=timeout`，大索引独立线程解析用于召回，延迟输出 `cold_median_ms=19.67 cold_p95_ms=26.15 hot_median_ms=10.31 hot_p95_ms=14.03`、可选向量超时 `205.57ms status=timeout`；第二阶段 V2 回归 101/101；合并重启/超时 135/135；旧记忆界面/会话回归 162 项中 160 通过/2 跳过/0 失败；原话排除与索引 15/15；通信层 255/255；脚本测试 78/78；类型检查、改动文件定向 ESLint（0 错误 0 警告）、提示词离线校验（59+28）、发布检查、界面检查与隔离生产打包通过；完整代理套件 `tests 2247 / pass 2239 / fail 0 / cancelled 1 / skipped 7`（退出码 1，唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单跑 10/10 完成）；证据脱敏检查通过。上述自动化只证明虚构隔离测试通过，不能等同于真实 Obsidian 宿主、真实模型/网络、真实 Gemini/其他服务商、真实内置 BGE 推理或真实服务端缓存命中；不将任何 M 项整项标为通过。

### 六组问题逐项修复与验证

| 组 | 修复结果 | 主要验证 |
|---|---|---|
| 1 传输最终载荷复核 | 按协议独立解析最终消息结构，核对常驻/动态块正文、引用、用户角色、尾随与相对位置；历史同文按当前任务锚点定位，支持连续用户消息合并，拒绝常驻角色改写与同消息重复；Anthropic 线程与 Responses 续接按后缀核验；保温重放核对最终正文，异常即取消不发送；无法核验的协议安全省略记忆继续聊天 | `S3-FIX3-WIRING 1`、`S3-FIX3-WIRING 2`、`S3-FIX2-WIRING 1`、`S3-PROTOCOL 1～3`、`S3-RESTART 1` |
| 2 Gemini 等协议参数与结构适配 | 按协议维护固定查询参数白名单（Anthropic `beta=true`、Google `alt=sse`、Azure 受控 `api-version`、pi-messages `debug=1`），覆盖现有聊天协议的消息结构解析（含 `contents` 与 `parts`）；任意新增租户参数拒绝；不支持协议在组装前省略记忆 | `S3-FIX3-WIRING 2`、`S3-FIX2-WIRING 1`、`S3-PROTOCOL 1～3` |
| 3 末次异步来源核验后终态一致性 | 准备、同轮复用、派发/保温复核与恢复在最后一次异步来源回调结束后同步核对配置版本、pin 版本、记录版本/状态、依赖链版本与有效期、来源状态/指纹及非手工来源能力；回调中停用条目立即失效或剔除；仅接入会话读取而缺授权回调时拒绝非手工来源，手工来源与聊天继续 | `S3-FIX3 3`、`S3-FIX3-WIRING 3`、`S3-FIX2 2`、`S3-FIX2-WIRING 3` |
| 4 真实取消与阻塞计算隔离 | 上下文构建将真实任务取消信号传入快速准备；自包含同步嵌入函数与较大向量索引解析隔离到独立线程，批量计分定期让出事件循环；可用性、解析、计算、计分共享截止时间；取消后不启动计算、未启动计算不记已尝试、不写缓存；超时后丢弃迟到结果 | `S3-FIX3 4`、`S3-FIX3-WIRING 4`、`S3-LATENCY 1`、`S3-QUICK 6`、`S3-FIX1 5` |
| 5 目标日期与事件日期保留 | 目标替换后从最新替换目标提取时间条件，不沿用原指令旧日期；版本复制与撤销创建使用完整当前版本字段，事件日期经撤销停用与恢复后仍保留 | `S3-FIX3 5`、`S3-FIX2 4`、`S3-FIX2-WIRING 4` |
| 6 恢复提交边界 | 只读取末尾连续同一提交分组的分段，要求分段按序循环且完整副本重复一致；跨空选择、缺段、乱序或跨提交混段整份失效；同锚点完整重复幂等；续做继承签名同样按最新完整提交 | `S3-FIX3 6`、`S3-FIX2 7`、`S3-DELIVERY 2` |

### S3-FIX3 本次修改/新增路径

> 下表仅列本轮主动修改或新增的路径；工作树中其余原有未提交/未跟踪内容、第一至三阶段先前材料、原规格、发布产物与既有证据均未由本批覆盖。

| 路径 | S3-FIX3 改动 |
|---|---|
| `src/communication/memoryWire.ts`（新增） | 可核验协议白名单、各协议受控查询参数白名单、按消息结构解析最终载荷并核对正文/角色/顺序/续接后缀 |
| `src/communication/providers.ts` | 移除旧的全文匹配核对，接入按协议结构复核并传协议名；保温捕获最终核对快照并在主请求与保温重放发送前核对最终正文 |
| `src/communication/cacheWarmer.ts` | 保温捕获元数据补充内存中的最终核对快照与协议字段（不落盘） |
| `src/orchestration/context/contextBuilder.ts` | 无法核验协议安全省略 V2 记忆；复用通信层查询参数白名单；向快速准备传入真实任务取消信号 |
| `src/orchestration/memoryV2/quickEngine.ts` | 末次异步核验后同步终态复核（配置/记录/依赖/来源/有效期/指纹）覆盖准备/复用/派发/恢复；目标替换日期按最新目标计算；向量索引加载传入截止与取消；大索引解析结果处理；计分分批让出事件循环 |
| `src/orchestration/memoryV2/quickVectors.ts` | 自包含嵌入函数隔离到独立线程并可在超时/取消时终止；较大向量索引在独立线程解析；仅真正启动计算时记录尝试；截止/取消与迟到隔离 |
| `src/orchestration/memoryV2/quickDelivery.ts` | 新增最新完整提交解析，提交边界/顺序循环/完整副本去重校验；恢复与继承签名仅取最新完整提交 |
| `src/orchestration/context/contextDelivery.ts` | 续做继承签名改用最新完整提交解析 |
| `src/orchestration/memoryV2/recordShared.ts` | 当前版本字段复制保留事件日期 |
| `src/orchestration/memoryV2/sourcesOps.ts` | 非手工来源实时核验同时要求会话读取与来源授权回调 |
| `src/orchestration/memoryV2/tests/s3Fix3.test.ts`（新增） | 六组服务层回归：终态停用与缺授权回调、同步向量墙钟/取消/缓存与大索引解析、目标替换日期与事件日期、恢复提交边界 |
| `src/runtime/tests/s3Fix3Wiring.test.ts`（新增） | 真实协议/会话接线：历史同文、角色与重复、续接后缀、保温改写与保温来源停用、Gemini `alt=sse`/`contents` 与租户参数、未知协议省略、派发/恢复/保温来源停用、暂停取消向量 |
| `docs/agent-memory-v2/s3-impl/{README.md,commands-and-evidence.md,s3-mapping.csv}` 与 `evidence/s3-fix3-*` | 本轮报告、命令记录、映射与脱敏证据 |


## S3-FIX4 修复轮（本轮增量）

**范围与结论**：仅处理第三阶段第三轮修复复审不通过的四组问题，不进入第四阶段及以后产品功能，不改写原规格。修复覆盖：
1. 可选检索线程安全隔离与 200ms 共同截止时间：在 `MemoryV2QuickEmbedder` 引入 `isolated?: boolean` 显式线程隔离契约，真实内置 BGE-small-zh-v1.5 编码器（`BuiltinEncoder` 运行于独立 Web Worker）在 `src/services.ts` 显式声明 `isolated: true`；对未声明独立线程隔离的外部 `available()` 与 `embed()`，加固自包含静态判定（拦截外部闭包、模板插值、`this`、默认参数与三元冒号误判），仅在可安全放入 `node:worker_threads` 执行时运行且共享 200ms 绝对截止时间，无法安全隔离（依赖外部状态或缺少独立线程能力）时提前跳过向量分支（`skipped`），绝不退回主线程同步执行；大索引（`>= 128KB`）在缺少独立线程能力或 worker 执行失败时同样提前跳过，绝不退回主线程同步解析；文件读取绑定 `AbortSignal` 与截止时间；保留正常本机模型与文本检索。
2. 连续多次目标替换清理：按子句顺序状态机解析插话修订，每次目标替换均重置旧目标日期来源、旧补充与旧取消词（仅保留紧邻前置旧项且排除与新目标公共词的误杀），仅以最新有效目标及其后适用补充建立查询条件、适用条件与日期过滤；目标替换清除与新目标无关的旧 `activeSubject` 加分；在 `MemoryV2QuickCache` 绑定 `queryVectorTargetKey`，目标替换或目标签名变化时立即清除旧查询向量且设置 `allowNewEmbed = false`，不额外调用向量模型；新目标无匹配允许零条。
3. 末次异步来源回调后关系一致性终态检查：在准备、同轮复用、派发前复核、保温复核与恢复的最后一次异步来源核验之后，新增零异步窗口的同步检查 `finalRelationDisqualifiedSync` 与 `dependsEdgesSignature` 快照核对，覆盖异步回调期间新建或变更的 `conflict`、`supersedes` 与 `depends` 关系（排除本轮已明确异步拒权的对端误杀）；准备与恢复路径剔除落败条目并按预算重建，派发与保温复核直接返回失效以触发重建/省略或取消保温。
4. 远端续接已授权前缀证明：`memoryWire.ts` 不再仅凭 `previous_response_id` 或 `thread.continue` 字段放行缺失内容，新增 `MemoryV2ContinuationProof` 严格区分已确认前缀（须逐字核验与历史授权一致）与必须实际出现的后缀（缺失、改写、角色错或历史已停用/撤权块残留均拒绝）；`providers.ts` 在进程内仅内存中维护 `verifiedContinuations`，仅对真实派发、通过完整载荷核验且取得真实服务端响应 ID 的历史请求签发前缀证明，核对同一会话、协议、路由、基础地址、按需凭据摘要、系统/工具哈希、逐项逻辑前缀哈希、服务端输出区间与后缀逐项哈希；记忆关闭、停用或变更导致旧远端前缀不可核实时，自动退回经验证的完整请求或拦截拒绝、0 次网络发出且不写入虚报交付；保留合法 Anthropic Threads、合法 OpenAI Responses 续接与正常保温成功路径。默认管线仍为旧版。

**本轮实测**：新增 7 项定向回归（`s3Fix4.test.ts` 5 项、`s3Fix4Wiring.test.ts` 2 项），修复前全部失败并归档（`evidence/s3-fix4-red-tests.log`，退出码 1；`tests 7 / pass 0 / fail 7`），修复后全部通过；第三阶段全部测试 62/62 通过（退出码 0，含原有 55 项与新增 7 项）；第二阶段 V2 回归 101/101 通过；合并 S2 + S3 + 重启 + 超时完整回归 197/197 通过；旧记忆界面与会话回归 162 项中 160 通过/2 跳过/0 失败；原话排除与索引 15/15；通信层 255/255；脚本测试 78/78；类型检查、13 个改动/新增文件定向 ESLint（0 错误 0 警告）、提示词离线校验（59+28）、发布检查、界面检查与隔离生产打包（10.3mb，原 `main.js`/`styles.css` 哈希不变）均通过；完整代理套件 `tests 2254 / pass 2246 / fail 0 / cancelled 1 / skipped 7`（退出码 1，唯一取消项仍为既有 `subagentSkills` 10 秒并发超时，单跑 10/10 通过）；全局 lint 退出码 1（4 个既有 `output/*.mjs` 错误、7 个既有警告，与基线一致）；证据脱敏检查通过。上述自动化仅证明本地虚构隔离测试通过，不能等同于真实 Obsidian 宿主、真实模型/网络、真实 BGE 推理或真实服务端缓存命中；不将任何 M 项整项标为通过。

### 四组问题逐项修复与验证

| 组 | 修复结果 | 主要验证 |
|---|---|---|
| 1 可选检索阻塞与线程隔离 | 引入 `isolated?: boolean` 声明并在 `src/services.ts` 标记真实内置 BGE 编码器；未声明独立线程隔离的 `available()` 与 `embed()` 经加固静态校验后放入 `node:worker_threads` 受共同 200ms 截止时间控制，超时/取消立即终止 worker；依赖外部状态或缺少独立线程能力时提前跳过（`skipped`）不退回主线程；大索引缺 worker 能力提前跳过不退回同步解析；保留正常本机模型与文本检索 | `S3-FIX4 1a`（外部阻塞计算 `10.85ms skipped calls=0`、外部慢可用性 `8.06ms skipped calls=0`）、`S3-FIX4 1b`（自包含 400ms 可用性 `202.12ms timeout`、取消 `34.78ms`、正常模型 `used`）、`S3-FIX4 1c`（无 worker 大索引 `6.98ms skipped`、无 worker 计算 `3.66ms skipped`、恢复后 `used`）、`S3-LATENCY 1`、`S3-FIX3 4`、`S3-FIX3-WIRING 4` |
| 2 连续目标替换与旧查询向量 | 按顺序子句状态机解析连续多次目标替换，每次替换清除旧目标日期、旧补充、失效取消词与无关 `activeSubject`，仅按最新有效目标及其后适用补充检索；缓存绑定 `queryVectorTargetKey`，目标替换时清除旧查询向量且不额外调用向量模型；新目标无匹配返回 0 条 | `S3-FIX4 2`（2 月 1 日→2 月 2 日→楼房防火带日期转无日期、后续补充、清除旧取消词、无匹配零条、复查短文→机械工程清除旧查询向量且 `embedCalls=1`）、`S3-FIX3 5`、`S3-FIX2 5` |
| 3 末次异步来源回调新建冲突 | 在最后一次异步来源核验之后同步执行 `finalRelationDisqualifiedSync`（覆盖 `conflict`、`supersedes`）及 `dependsEdgesSignature` 依赖边一致性比对，彻底关闭异步回调后的关系变更窗口；准备与恢复剔除落败条目重建，派发与保温复核失效 | `S3-FIX4 3`（准备/派发复核/恢复均立即剔除）、`S3-FIX4-WIRING 1`（真实会话首轮/次轮均 0 条发送，保温复核取消）、`S3-FIX3 3`、`S3-FIX3-WIRING 3` |
| 4 远端续接已授权前缀证明 | 续接请求必须具备匹配会话、协议、路由、地址、按需凭据、系统/工具哈希、逐项前缀哈希、服务端输出区间与后缀哈希的 `MemoryV2ContinuationProof`；区分前缀已确认项与必须实际出现的后缀项；无证明或前缀失效/记忆停用撤权时主动退回经验证的完整请求或拒绝发包（0 网络、0 假交付）；保留合法 OpenAI Responses 与 Anthropic Threads 续接及保温成功 | `S3-FIX4-WIRING 2`（OpenAI Responses 首轮虚构 `previous_response_id` 0 网络/0 交付、合法 Responses 工具往返续接通过、合法 Anthropic Threads 续接通过、常驻停用自动退回完整请求、正常保温成功、保温伪造续接取消、无证明与后缀缺失单测拒绝）、`S3-FIX3-WIRING 1`、`S3-PROTOCOL 1～3`、`prefixWarmingRestart` |

### S3-FIX4 本次修改/新增路径

> 下表仅列本轮主动修改或新增的路径；工作树中其余原有未提交/未跟踪内容、第一至三阶段历史材料、原规格、发布产物与既有证据均未由本批覆盖。

| 路径 | S3-FIX4 改动 |
|---|---|
| `src/orchestration/memoryV2/quickTypes.ts` | `MemoryV2QuickCache` 新增 `queryVectorTargetKey`；`MemoryV2QuickEmbedder` 新增 `isolated?: boolean`；`MemoryV2QuickOptions` 新增可选 `loadWorker` |
| `src/orchestration/memoryV2/quickVectors.ts` | `nodeRequire` 懒加载 `node:worker_threads`；大索引缺 worker 或失败提前返回 `skipped` 不回落同步解析；文件读取绑定取消与截止；加固 `canIsolateFunction`；`available()` 与 `embed()` 独立线程隔离或提前跳过 |
| `src/orchestration/memoryV2/quickEngine.ts` | 连续目标替换顺序子句状态机、清除失效日期/取消词/无关 `activeSubject` 与旧目标查询向量；`dataRevision` 纳入关系行号；末次异步来源核验后同步关系一致性检查（`conflict`/`supersedes`/`depends`）覆盖准备、复用、派发与恢复；映射向量 `skipped` 状态 |
| `src/services.ts` | 内置 BGE-small-zh-v1.5 编码器声明 `isolated: true` 并优先复用已缓存 `installed` 状态 |
| `src/communication/memoryWire.ts` | 新增 `MemoryV2ContinuationProof`、`inspectMemoryV2WireBody`、`isMemoryV2ServerReplyEntry`；禁止仅凭续接字段放行缺失内容；区分已确认前缀与必须实际出现的后缀及残留失效块拦截 |
| `src/communication/providers.ts` | 进程内内存维护 `verifiedContinuations`/`latestContinuations`；`PiModelStream` 透传真实 `responseId`；构造续接前缀证明；记忆停用/关闭/变化时自动退回经验证完整请求或拦截未授权续接；按需惰性读取 `routeAuthDigest` 不破坏保温关闭约束 |
| `src/orchestration/memoryV2/tests/{s3QuickSelection,s3Fix1,s3Fix2,s3Fix3}.test.ts`、`src/runtime/tests/s3Fix3Wiring.test.ts` | 5 处既有异步非阻塞模型模拟桩补齐 `isolated: true` 声明；`s3Fix3Wiring.test.ts` 收紧续接单测为无证明必拒、带匹配前缀证明通过 |
| `src/orchestration/memoryV2/tests/s3Fix4.test.ts`（新增） | 四组服务层回归：外部阻塞计算与慢可用性跳过、自包含慢可用性 200ms 超时与取消、隔离能力缺失跳过与恢复可用、连续多次目标替换（日期/补充/取消词/零条/查询向量）、准备/复核/恢复末次回调新建冲突 |
| `src/runtime/tests/s3Fix4Wiring.test.ts`（新增） | 真实会话与协议适配接线：派发前第二次回调新建冲突首轮即剔除、保温回调新建冲突取消、OpenAI Responses 虚构 `previous_response_id` 拒绝且不虚报交付、合法 Responses/Anthropic 续接、常驻停用退回完整请求、正常保温成功与保温伪造续接取消 |
| `docs/agent-memory-v2/s3-impl/{README.md,commands-and-evidence.md,s3-mapping.csv}` 与 `evidence/s3-fix4-*` | 本轮增量报告、命令记录、映射与脱敏证据 |

### S3-FIX3 未测与风险（如实标明）

- 未运行会覆盖根目录发布产物的完整 `npm run build`，改用隔离输出目录生产打包并核对原有 `main.js`/`styles.css` 哈希未变（`3861c8d5…` / `12ccf58f…`）；清理临时目录后全局 `npm run lint` 退出码 1（4 个既有 `output/*.mjs` 错误、7 个既有警告，与基线一致），本轮改动文件定向 ESLint 为 0 错误 0 警告。
- 未联测真实 Obsidian 宿主、真实模型/网络、真实 Gemini/Vertex/Azure/Bedrock/Mistral 等服务商、真实内置 BGE-small-zh-v1.5 推理、真实服务端缓存命中/读量、真实费用与完整自动压缩；协议、保温与向量取消/隔离均使用虚构本地适配器与受控本地模拟，传输核对只证明本地模拟路径。
- 同步阻塞嵌入函数的独立线程隔离覆盖自包含纯函数（依赖外部闭包状态的实现仍留在调用线程以保持可观察调用语义）；真实内置编码器本身已使用独立 worker，未在真实宿主验证 worker 线程可用性与资源开销。
- 阶段 4 工具与深度执行器、阶段 5 后台提取/整理与旧库导入、阶段 6 完整记忆中心界面、阶段 7 切换与旧代码退出均未实施或未测；M 项均未整项标为通过。
- 收尾确认：仅在当前隔离工作树内操作；未访问原工程、真实用户会话、真实数据目录、密钥或外部服务；未执行 Git 提交、暂存、重置、清理、合并、推送、发布或真实迁移；未改写原规格、提示契约、验收表、原型、第一至三阶段原始证据、用户原有未提交内容及既有发布产物（`main.js`/`styles.css` 哈希未变）。本代理未派发其他子代理、未向其他会话发消息、未调用外部代理；所有测试、构建与后台任务在报告生成前均已结束。

## 一、实际改动/新增路径及职责

> 当前工作树含大量用户原有未提交/未跟踪内容、第一阶段与第二阶段材料及原规格；本次只新增/修改下表路径，未覆盖原有用户文件、第一/二阶段证据、原规格或既有发布产物（`main.js`、`styles.css` 的 SHA-256 与第一阶段记录一致）。

### 1. 本批新增路径

| 路径 | 职责 |
|---|---|
| `src/orchestration/memoryV2/prompt.ts` | 提示词版本常量、主模型固定规则正文（与规范 `MAIN.system` 一致）、按入口/权限选择固定规则与无替换追加到系统段；不随命中/超时改变 |
| `src/orchestration/memoryV2/quickTypes.ts` | 快速路径类型：卡片、绑定、选择记录、快照缓存、查询结果/诊断、可选本地向量配置、运行上下文接口 |
| `src/orchestration/memoryV2/quickVectors.ts` | 本地已有向量缓存只读加载与身份/维度/内容版本校验、向量键、200ms 共享超时与迟到隔离、绝不写入或补库 |
| `src/orchestration/memoryV2/quickSelect.ts` | 文本词项/条件匹配、对象与任务相关性、证据强度评分、冲突裁决（范围优先与人工保护）、稳定排序与安全卡片别名 |
| `src/orchestration/memoryV2/quickDelivery.ts` | V2 交付记录（只存编号、版本、别名、范围、来源指纹、顺序与绑定）、分段序列化、完整性与缺段失效校验、原子恢复为空或列表 |
| `src/orchestration/memoryV2/quickEngine.ts` | 快速路径引擎：入口权限矩阵与授权/接收方核验、先过滤后排序的可见集合、常驻快照缓存、召回候选 20 上限与一层关联、同任务复用/插话局部更新/目标变化/更正/撤回、恢复与派发前校验 |
| `src/orchestration/memoryV2/tests/s3PromptBudget.test.ts` | 提示词规范一致性、转义/包装/空省略、独立预算/引用/消息开销、200/20000/50000/10000 边界与表单预览一致性测试 |
| `src/orchestration/memoryV2/tests/s3QuickSelection.test.ts` | 入口/作用域/开关/接收方、先过滤后排序、条件/有效期/冲突/单层关联/零条、候选 20/条数 1～10、常驻超 16 条与分组顺序、复用/插话/更正/撤回/目标变化/空覆盖、本地向量全部降级分支 |
| `src/orchestration/memoryV2/tests/s3Delivery.test.ts` | 新格式不复制正文、旧格式只读不重放、超过 16 条常驻合法、分段原子恢复与缺段失效、版本/来源指纹/配置/模板/撤权失效不替换、空选择覆盖 |
| `src/orchestration/memoryV2/tests/s3ContextWiring.test.ts` | 真实产品组装：主规则与双块位置/转义/至多一份/空省略、历史/摘要/压缩剔除、入口/开关/工作区、低剩余预算整条裁剪、5 次工具往返/预览取消/派发前撤权重建/暂停恢复、侧聊与分叉隔离、脱敏与空选择覆盖 |
| `src/orchestration/memoryV2/tests/s3Latency.test.ts` | 本地冷/热检索延迟实测与 200ms 可选向量分支超时、撤权降级响应 |
| `src/runtime/tests/s3ProtocolAdapters.test.ts` | 真实产品组装 + 真实模型服务适配器 + 本地捕获传输：Anthropic Messages、OpenAI Completions、OpenAI Responses 三类协议；Anthropic 5 次工具往返 + 1 次模拟网络重试、前缀/配对/脱敏；缓存保温撤权复核 |
| `src/runtime/tests/s3RestartControl.test.ts` | 同进程与独立子 Node 进程重启对照：第三轮实际请求逐字节一致、双块位置/至多一份/常驻与召回标记 |
| `scripts/memory-v2-s3/run-tests.mjs` | 第三阶段局部测试打包器（不改写 npm 脚本与发布产物） |
| `scripts/memory-v2-s3/check-evidence.mjs` | 第三阶段文档/证据/脚本脱敏检查 |
| `docs/agent-memory-v2/s3-impl/**` | 本报告、命令与实测、M 映射与脱敏证据 |

### 2. 本批修改的既有路径（最小增量）

| 路径 | 改动 |
|---|---|
| `src/orchestration/memoryV2/budget.ts` | 统一计量：`estimateTextTokens` 与块估算 `estimateTokens`（含 16 Token 消息开销），分段正文导出，预算计划与真实渲染/发送记录共用；空结果不生成消息 |
| `src/orchestration/memoryV2/recordRead.ts` | 表单 `estimatedTokens` 使用纯文本计量，预算预览与真实块使用同一包装/开销口径 |
| `src/orchestration/memoryV2/internal.ts`、`service.ts` | 增加 `MemoryV2ServiceOptions.quick` 与 `quickPrepare`/`quickRestore`/`quickValidate` 接口并创建快速引擎 |
| `src/orchestration/context/promptXml.ts` | 受控标签注册 `resident_memory`、`recalled_memory`（每层仅一个外标签，正文保留 Unicode 转义） |
| `src/orchestration/context/conversationHistory.ts` | 历史/分叉/侧聊投影剔除旧自动记忆块（含 `memory-index` 与两个新块），仅剩自动块的消息整条丢弃 |
| `src/orchestration/context/runSummary.ts` | 交接摘要/压缩跳过常驻与动态自动块 |
| `src/orchestration/context/contextDelivery.ts` | 新增 `memory-v2` 交付记录类型与校验接入；按组保留最新完整选择，多段一起原子提交/去重 |
| `src/communication/prefixStability.ts` | 新块标签归类（常驻为 memory，动态临时尾部识别），维持前缀诊断与临时尾部规则 |
| `src/orchestration/context/contextBuilder.ts` | V2 快速路径接入：固定主规则追加、常驻/动态块组装位置与标志、独立预算与整包低剩余裁剪、历史/侧聊/子代理/审查等入口防御、派发前校验、实际派发交付记录、请求体脱敏标记、同任务状态与恢复 |
| `src/orchestration/sessionController.ts` | 在运行任务选项中传递 V2 服务与所有者，为允许入口构造核验后的会话/工作区/任务/接收方绑定上下文；受限与隔离路径不注入 |
| `src/services.ts` | 真实服务装配本地 BGE 已有向量适配（复用现有 `EmbeddingService`/`BuiltinEncoder`，只读已安装模型，不下载、不云端） |
| `src/types.ts` | `RunContext.memoryV2` 运行绑定；`ModelRequest.containsMemoryEvidence` 显式记忆脱敏标记 |
| `src/runtime/modelCoordinator.ts` | 将显式记忆脱敏标记传递到独立构造的请求记录对象（`RequestCapture.containsLocalEvidence`） |

### 3. 本批 S3-FIX1 增量（与上表及原有用户改动区分）

> 下表仅列本轮主动修改/新增的路径；工作树中其余大量原有用户未提交/未跟踪修改、第一至三阶段先前产物和原规格均未由本批覆盖。

| 路径 | S3-FIX1 改动 |
|---|---|
| `src/orchestration/memoryV2/quickDelivery.ts` | 交付记录严格字段白名单、分组摘要重算、同提交锚点原子恢复、动态上限 10、独立派发尝试记录类型与校验 |
| `src/orchestration/memoryV2/quickEngine.ts` | 接收方规范化/授权编号绑定/查询绑定、实时来源与依赖授权复核、预算重规划与溢出保留、有效期边界缓存、条件优先冲突裁决、插话改目标、日期过滤、活动对象/最近对话/状态、同源事实去重、共享向量截止时间、复用/拒绝零全库扫描 |
| `src/orchestration/memoryV2/quickSelect.ts` | 事实等价键 `factKey`、冲突条件适用性与狭窄例外优先级、任务状态信号词 |
| `src/orchestration/memoryV2/quickVectors.ts` | 可选向量可用性/索引读取/计算共用绝对截止时间，超时后不启动计算且忽略迟到结果 |
| `src/orchestration/memoryV2/quickTypes.ts` | 快速路径输入增加最近对话与活动对象可选信号 |
| `src/orchestration/memoryV2/sourcesOps.ts` | 实时来源授权与依赖链来源核验（复用会话快照、逐级核对版本/工作区/授权链/回调） |
| `src/orchestration/context/contextBuilder.ts` | V2 派发/保温实际地址路径、连接指纹与组装后卡片内容/位置/引用/版本复核；缺失交付记录时恢复省略；最近对话/活动对象接线；选择与派发尝试分记及溢出原因保留 |
| `src/orchestration/context/contextDelivery.ts` | 派发尝试独立持久化与去重、写盘失败保留待写并标记 `unconfirmed`、最终补写只尝试一次且不清空 |
| `src/communication/contextComposition.ts` | 独立识别并归属常驻与动态两个新块 |
| `src/communication/prefixCache.ts` | 移除按全文猜常驻位置；按受控位置核对消息文本，临时尾部支持受控下标，合并后无法定位则跳过断点 |
| `src/communication/providers.ts` | 受控定位常驻块；错误脱敏标记接入适配器流；本地证据轨迹脱敏条件覆盖 `containsMemoryEvidence` |
| `src/communication/requestSnapshot.ts` | 提供错误脱敏工具并在传输/重试审计前脱敏本地证据错误消息 |
| `src/communication/modelRequestConfirmation.ts` | 发送确认同时携带路径连接指纹，用于核对带查询参数的实际请求地址 |
| `src/runtime/modelCoordinator.ts` | 含本地/记忆证据的错误在失败、审计和传播前脱敏；派发回调传递请求号与尝试序号 |
| `src/orchestration/sessionController.ts` | 发送前回调透传路径连接指纹 |
| `src/types.ts` | 类型补充：请求发送前回调路径指纹、派发回调尝试元数据 |
| `src/orchestration/memoryV2/tests/s3Fix1.test.ts`（新增） | 覆盖来源授权/绑定/预算/有效期与冲突/插话日期去重/向量与扫描/交付完整性/写盘失败/上下文组成 |
| `src/runtime/tests/s3Fix1Wiring.test.ts`（新增） | 覆盖真实协议地址与内容复核、HTTP 错误脱敏、缺交付记录恢复与活动对象、真实重试派发尝试 |
| `src/orchestration/tests/contextDelivery.test.ts` | 按新规格更新写盘最终失败断言：保留待写并标无法确认，不反复补写 |
| `src/orchestration/memoryV2/tests/{sessionEntries,s2Fix3Entries,s2Fix2Entries,s2Fix1}.test.ts` | 仅将旧夹具中与配置 `/v1` 不同的同域 `/chat` 模拟地址对齐到 `/v1/chat`，不修改业务断言 |
| `docs/agent-memory-v2/s3-impl/{README.md,commands-and-evidence.md,s3-mapping.csv}` 与 `evidence/s3-fix1-*` | 本轮报告、命令记录、映射与脱敏证据 |

### 4. 九组问题逐项修复与验证

| 组 | 修复结果 | 主要验证 |
|---|---|---|
| 1 派发/保温接收地址与内容 | 只核对同源改为核对规范化路径前缀、目标必需、连接指纹与路径指纹，并复核实际消息内容/位置/引用/版本；缓存断点改为受控定位，合并无法证明时跳过；上下文组成独立识别双块 | `S3-FIX1-WIRING 1`、`S3-FIX1 8`、三类协议回归 |
| 2 来源撤权与授权/目标绑定 | 准备、恢复、复核与派发/保温均实时调用来源授权并核对已提交版本、依赖来源、授权链、授权编号与查询/目标绑定，不依赖异步失效通知 | `S3-FIX1 1`、S2 来源/入口回归 |
| 3 错误回显泄露正文 | 含本地/记忆证据的错误在适配器、模型协调器与记录审计链前脱敏，保留 HTTP 状态码和原因分类 | `S3-FIX1-WIRING 2`（失败/重启），失败记录含 400 分类且唯一正文不入日志 |
| 4 更正/预算/溢出原因 | 常驻更正、复用、恢复都按当前预算重新整条取舍并保留溢出原因；动态单条超额保留候选=1/选入=0/原因；整包裁剪补充原因 | `S3-FIX1 2`、`S3-WIRING 3` |
| 5 有效期缓存与冲突裁决 | 缓存键纳入有效期边界并在命中时按当前可见集合裁剪；先判条件再按狭窄例外/范围/依据裁决冲突，覆盖双块、复用、恢复与派发 | `S3-FIX1 3`、`S3-QUICK 2` |
| 6 插话/日期/活动对象/去重 | 真实插话取消与替换驱动目标修订局部刷新；接入最近对话、活动对象、日期（未知日期保持空且不进入限定日期）和任务状态；按源事实键与输入覆盖去重 | `S3-FIX1 4`、`S3-FIX1-WIRING 3`、`S3-QUICK 4` |
| 7 可选向量与性能 | 可用性检查、索引读取与计算共用绝对截止时间，超时不启动计算且不相乘；拒绝/复用先处理且不查全库记录 | `S3-FIX1 5`、`S3-LATENCY 1`（本轮最终实测 199.28ms 超时降级） |
| 8 恢复与分段完整性 | 缺失/旧格式/不匹配/损坏选择安全省略且不重新检索；分段按同提交与锚点原子校验、重算分组摘要、严格字段、顺序与数量、动态上限 10，保留空选择覆盖 | `S3-FIX1 6`、`S3-DELIVERY 1～3`、`S3-FIX1-WIRING 3` |
| 9 派发尝试与写盘失败 | 可复用选择与每次真实派发尝试分记并带请求号/发送序号；预览取消不提交；保温不累计业务交付；写盘最终失败保留待写并标记无法确认且不补发请求 | `S3-FIX1 7`、`S3-FIX1-WIRING 4`、`S3-PROTOCOL 2/3`、`S3-WIRING 4` |

## 二、主要实现行为

1. **双块与固定规则**：允许入口（主 Agent、普通对话、计划模式）追加固定主模型规则到现有系统规则区，不替换原系统提示词、不新增用户消息；常驻块紧跟历史与压缩摘要后、任务消息前，用户角色 + 独立常驻标志；动态块在收尾提醒后、消息序列最后，用户角色 + 临时尾部标志；各至多一份、空结果完全省略，正文按规范转义，`</resident_memory>` 等伪标签不可闭合；侧聊、子代理、委派、审查、自动化、目标续轮、选区、通知均不加载。草稿/预览/取消在真实 `onDispatch` 前不写入交付记录；只有实际派发才提交完整选择。
2. **独立预算与条数**：两个块使用各自有效容量（默认 1200/800，范围 200～20000/200～50000）和动态条数 1～10；表单、真实序列化与交付记录统一按包装+引用+消息开销估算；整包不足时先整条移除动态条目、再按低优先级整条移除常驻，绝不截断条件或否定词；关闭单块不借另一块绕道；超限条目保留明确原因。199/200/20000/50000/越界校验沿用并复核已有设置回归。
3. **本地检索**：按入口、授权、真实接收方、工作区、对话/任务范围与来源有效性先过滤再评分；合并关键词、对象/主题、任务状态、时间/有效期、条件、人工保护与冲突裁决，最多 20 条候选，沿一层有效关系扩展后再次裁回 20 条，不递归；同等冲突双方退出，较窄范围优先；无关请求零条；可选本地已有 BGE 向量只读、每任务最多一次查询向量、共享 200ms 上限、迟到隔离、身份/维度/内容版本不匹配与损坏安全降级，不下载、不云端、不全库补向量；普通路径零前置生成式调用。
4. **快照与恢复**：常驻快照按会话/工作区/接收方/权限/配置版本/数据修订复用，记录变更即重建；同任务工具往返与重试复用双块选择，插话只局部补入/去重/移除且不叠加条数；目标变化撤销旧选择重新选择；手工更正刷新版本、删除/来源撤回立即退出；派发前再次核验授权、范围、接收方、来源指纹与版本（含重试和缓存保温，撤权即取消且不触发新检索/交付）；交付记录只存引用/版本/指纹/范围/顺序与绑定，不复制正文，支持超过 16 条常驻、分段原子恢复与缺段整份失效、空选择覆盖旧选择，同任务恢复严格按原版本与顺序、失效即省略不替换，旧格式可读但不作为 V2 自动回放。

## 三、测试、命令与证据

完整命令、退出码与说明见 [`commands-and-evidence.md`](./commands-and-evidence.md)。S3-IMPL 原始轮先写可失败红测并归档（`evidence/s3-red-tests.log`，退出码 1），实现后复跑转绿；**S3-FIX1 修复轮**另归档 `evidence/s3-fix1-red-tests.log`（12 项失败，退出码 1）与修复后 `evidence/s3-fix1-green-tests.log`（35/35，退出码 0），命令见后文第四节。

- **第三阶段全部测试**：`TMPDIR=<tmp> node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3*.test.ts src/runtime/tests/s3*.test.ts` → `tests 23 / pass 23 / fail 0 / cancelled 0 / skipped 0`，退出码 0；含冷/热延迟实测 `cold_median_ms=9.45 cold_p95_ms=12.14 hot_median_ms=10.22 hot_p95_ms=12.20` 与可选向量超时 `210.91ms`。
- **第二阶段回归**：24 个既有 V2 测试文件 101/101；合并重启/超时 135/135；旧记忆界面/会话/长期记忆 162 项（160 通过/2 跳过/0 失败）；原话与索引 15/15；通信层 255/255；脚本测试 78/78。
- **静态与界面**：`npx tsc -noEmit -skipLibCheck` 通过；定向 ESLint 0 错误 0 警告；`npm run check:ui` 通过；`npm run check:release` 通过；`node docs/agent-memory-v2/prompts/check.mjs` 59+28 通过；隔离生产打包成功且原发布产物未变；`node scripts/memory-v2-s3/check-evidence.mjs` 通过。
- **完整代理套件（S3-IMPL 原始基线引述）**：`tests 2215 / pass 2207 / fail 0 / cancelled 1 / skipped 7`（退出码 1，唯一取消项为既有 `subagentSkills` 10 秒并发超时；单跑 10/10 通过）。S3-FIX1 本轮复跑为 `tests 2227 / pass 2219 / fail 0 / cancelled 1 / skipped 7`（+12 项新增测试，同一既有取消项单跑 10/10 通过）。
- **全局 lint（原始 S3-IMPL 基线）**：退出码 1，4 个错误均在原有未跟踪 `output/*.mjs`，7 个警告均在既有文件。S3-FIX1 本轮仅运行改动文件定向 ESLint（0 错误，6 条既有测试 `setTimeout` 警告），未独立重跑全局 lint。

## 四、M 子项映射

逐条映射见 [`s3-mapping.csv`](./s3-mapping.csv)。**任何 M 项均未整项标为通过**：本阶段只覆盖快速路径自动化子集；阶段 4 工具/深度、阶段 5 后台/迁移、阶段 6 完整界面、阶段 7 切换均未实施或未测。M03/M05/M09、M07/M11/M14、M12/M15/M17、M13/M16/M22、M17/M19/M21 等补充断言中，属于阶段 3 的自动化子项已覆盖，属于后续阶段或真实宿主的子项保持未测。

## 五、已完成、未完成、未测与风险

**已完成（S3-IMPL 与 S3-FIX1 本批范围）**：
- S3-FIX1 九组修复：地址路径/连接指纹/实际内容位置引用版本复核、来源回调与授权链实时核验、错误脱敏、预算重规划与溢出、有效期缓存/条件冲突、插话改目标/日期/活动对象/同源去重、共享向量截止时间与零全库扫描、分段锚点完整性与严格字段、派发尝试与写盘无法确认。
- 两个固定独立参考块与主模型固定规则：真实产品组装、角色/位置/转义/至多一份/空省略/工具配对、历史/摘要/分叉/侧聊/子代理隔离；三类真实协议适配器本地捕获传输验证位置与脱敏。
- 独立容量与条数：包装/引用/消息开销统一计量、边界与越界、超额整条跳过与原因、动态优先裁剪、低剩余整包裁剪、禁用单块不借道、超过 16 条常驻、连续插话。
- 本地检索：先权限过滤后排序、条件/有效期/状态/冲突/人工保护/一层关联、最多 20 候选、稳定排序、无关零条、可选本地已有向量全部降级分支与 200ms 超时/迟到隔离。
- 快照与交付：同任务复用、插话局部更新、目标变化、更正/撤回/撤权、派发前复核（含重试与保温）、只在实际派发记录、分段交付与空选择覆盖、同任务恢复与旧格式只读、虚构唯一文本脱敏；同进程与独立进程重启对照。
- 可复跑测试命令、脱敏证据与映射表；S3-FIX1 新增红/绿测试日志、命令记录、风险与映射更新。

**未完成/未测（不得视为通过）**：
- S3-FIX1 仍仅验证虚构本地夹具：真实 Obsidian 宿主、真实模型/网络、真实内置 BGE 真实加载、真实服务端缓存断点命中/读量、完整自动压缩、费用账本与真实冷启动未联测；本地 60/80 条测量及审核记录的 1000 条本地测量均不能证明真实宿主冷启动。
- 缓存断点精确定位在适配器合并或无法证明消息边界时按规范跳过；真实各协议服务端未联测。写盘失败的“无法确认”标记已在交付宿主与日志链记录，阶段 6 完整界面展示未实施。
- S3-FIX1 未独立重跑完整构建和全局 lint（审核已核实全局 lint 4 项既有错误、未独立重跑完整构建/全局 lint）；本轮定向 ESLint、类型检查与所跑测试通过。
- 阶段4工具（固定查询/写入声明、深度执行器与并行深度）、阶段5后台提取/裁决/整理/主题/旧库导入、阶段6完整记忆中心界面与三态语言截图、阶段7切换与旧代码退出均未实施、未测。
- 真实 Obsidian 宿主启动、真实签名目录/钥匙串、真实模型/服务商网络、真实内置 BGE-small-zh-v1.5 推理与下载/安装检测、真实服务端缓存读量（本批为“不可测”，仅报告本地模拟共同前缀）、真实模型行为采用效果与费用未联测；全部协议与延迟结果均来自本地虚构夹具和捕获传输，不代表真实宿主/模型网络结果。
- 自动压缩端到端（含跨进程恢复真实对话）与阶段4签名工具批次回放未单独联测；当前覆盖手动摘要、压缩投影剔除与重启请求对照。

**主要风险**：
- 完整代理套件仍有既有 `subagentSkills` 并发超时取消项（单独复跑 10/10 通过）；完整套件退出码为 1，不能表述为全绿。
- 全局 lint 仍被工作树原有未跟踪 `output/*.mjs` 错误拖红（与 S2 基线一致）；本批仅保证新增/修改文件定向 ESLint 通过。
- 真实向量与延迟表现可能与本机小规模虚构数据（冷中位 9.45ms/95 分位 12.14ms）差异明显；真实 BGE 模型加载与真实宿主 IPC 未验证。
- 阶段4/5/6/7 未实施，当前快速路径为显式 V2 模式且默认仍为旧管线；未做真实切换。

## 六、工作树与收尾确认

- 仅在当前隔离工作树（`<repo>`）内操作；未访问原工程、真实用户会话、真实数据目录、密钥或外部服务；未执行 Git 提交、暂存、重置、清理、合并、推送、发布或真实迁移。
- 未改写 `docs/agent-memory-v2/README.md`、`记忆系统提示词设计与实现规范.md`、`prompts/`、`acceptance.csv`、`memory-center.html` 及 `s1-impl`/`s2-impl` 原始材料与证据；未覆盖 `main.js`、`styles.css` 或原有用户产物（`main.js`/`styles.css` SHA-256 与第一阶段基线一致）。
- 新增临时测试与隔离构建目录 `.tmp-s3-fix1-run` 已清理（S3-IMPL 旧的 `.tmp-s3-run` 亦已清理）；本批未修改任何现有测试断言以放宽标准：仅将 4 个 S2 入口旧夹具中与配置 `/v1` 不一致的同域 `/chat` 模拟地址对齐为 `/v1/chat`，并按新规格收紧交付写盘失败断言（保留待写/无法确认）。
- 原始规格、原型、提示契约、`acceptance.csv`、`memory-center.html` 与第一至三阶段原始证据未改写；未执行禁用 Git 操作，未覆盖既有打包产物。
- 所有子代理、测试、构建与后台任务在本报告生成前均已结束；本代理未派发其他子代理、未向其他会话发消息、未调用外部代理。