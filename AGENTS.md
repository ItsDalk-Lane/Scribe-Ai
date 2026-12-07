# Obsidian community plugin

## Project overview

- Target: Obsidian Community Plugin (TypeScript → bundled JavaScript).
- Entry point: `src/main.ts` compiled to `main.js` and loaded by Obsidian.
- Required release artifacts: `main.js`, `manifest.json`, and optional `styles.css`.

## 新功能如何接入现有规则

所有贡献者和编码智能体共用这份约定。开始改功能前，先从用户实际使用的入口追到执行和保存的位置，并用下面的表找出受影响的其他入口。聊天资料选择和笔记审查先显示近期及顶层项目，用户输入查询后按文件名或目录查找，并排除配置和私有存储。参考资料菜单的“添加活动笔记”取编辑区内最近聚焦的库内笔记：聊天在侧栏时是编辑区当前显示的那篇，在编辑器标签页时是进入聊天前的那篇，只开一篇时直接取这一篇；该笔记已关闭或位于私有目录时不提供。遇到说明与现有行为冲突、两种选择都会改变用户体验时，先确认产品决定。

| 改动涉及 | 复用的入口 | 需要对照的场景 |
| --- | --- | --- |
| 对话工作区 | [会话执行](src/orchestration/sessionController.ts)、[权限边界](src/orchestration/policies/permissions.ts)、[会话保存](src/orchestration/storage/conversationStore.ts) | 新助手聊天默认使用库根。输入框内的工作区选择器可在首个任务前切换。创建时选取或拖入一个文件夹，提交后按当前库与设备保存真实目录并去重。工作区确认由本机密钥签名，凭据写在记录的版本字段里随对话保存，钥匙串只保留一条本机标识；分支继承同一签名不新增条目，删除对话回收旧版回执，升级后一次性清扫不再被任何对话引用的历史条目，任一记录读不出来就整体放弃本次清扫。历史、最近和归档按工作区分组，默认只展开当前组，分组可直接打开预选该工作区文件夹的新标签。悬停路径用宿主能横向避让的提示，核对历史和最近列表贴近窗口两侧时仍可读。历史与最近列表共用工作区菜单，可增删或更换工作区的文件夹，保留旧文件夹下对话的分组归属和原工作目录。多文件夹的新建按钮先选目录。置顶状态按库和设备保存，并在列表顶部单独分组。库根工作区可置顶。删除自建工作区须确认完整对话清单（包含归档），执行前复核并拒绝正在运行的对话，沿用单条对话删除入口，保留实际工作目录及文件。产生消息、任务、队列、计划或子助手后锁定。原目录不可用时旧对话只读，换目录须新建对话，历史和备份保留原目标。通用工作区自动带入适用的项目规则，规则不能改变工具权限。用宿主提供的配置目录核对路径和链接。其他工作区的 .scribe-ai 目录保持插件私有，即使其中的设置文件缺失。核对审批实际目录、子助手与侧聊继承、媒体默认保存位置和大型目录核对上限。 |
| 聊天任务清单 | [任务工具](src/tools/index.ts)、[会话执行](src/orchestration/sessionController.ts)、[清单存储](src/orchestration/storage/chatTasks.ts) | 测试同一聊天主助手与子助手并发认领、依赖、停止释放、重开、分支与编辑。计划中只编排待办，按此执行只解锁已确认计划及其修订链的条目。关闭工具、只读角色和侧聊遵循各自范围。输入框上方的只读清单展示最近一批，按实际认领、完成或停止更新。获准查看清单的模型直接收到当前批次的有界状态，完整任务说明按编号查询；实际认领仍复核依赖和权限。 |
| 模型可以调用的工具，包括网页搜索、MCP、技能工具、后台命令 | [工具注册与执行](src/tools/index.ts)、[任务权限](src/orchestration/runContext.ts)、[审批结果](src/runtime/toolCoordinator.ts) | 对照三档权限、模型关闭工具、角色与计划模式的只读限制。助手发起的文件与对话写入沿用三档权限，独立审批按已有产品约定记录到本表和用户说明。恢复普通文件备份只在完全访问提供，直接执行并保留恢复前的版本。恢复可信写作规则仍需本人确认。网页搜索审批展示查询内容和接收方，发送前复核所选服务。服务密钥只按密钥库引用读取，不得进入搜索词、链接、原始问题、审批卡片和工具结果：搜索词或链接含密钥时拒绝执行，原始问题含密钥时不附该字段，服务方的回复或错误说明里带出密钥时抹掉。DeepSeek 搜索随请求附上触发它的原始问题（取本轮指令，子助手取真实用户指令，限 128 字符），审批卡片列出该原文并交给自动审核；可选的本地化 IP 只接受地址本身，由用户在服务设置填写。搜索与抓取的非成功响应读取服务方说明，按状态码区分鉴权或余额问题、限速或临时故障、不应原样重试。结果中的发布时间、权威性、排序分和站点名称经校验后随摘要交给模型，选择 DeepSeek 时工具说明列出搜索语法。抓取工具只在选择 DeepSeek 时提供：复用网络图片的公开地址校验（拒绝本机、私网、链路本地、保留地址和带凭据的链接），锚点不发送，只有带回正文的响应才算成功，过长正文沿用执行层的首尾预览与外置。本地 MCP 的启动许可绑定设备和配置，变更后重新确认。MCP 密钥条目区分插件分配与用户手动关联，替换或移除服务只回收前者，共用条目保留。 启动本地 MCP 只传运行所需的系统变量和用户显式配置的值。测试须检查实际子进程收到的环境，避免依赖再次合并默认账户变量。请求批准可直接读取普通文件，库内外写入和超出只读沙箱的命令须人工批准。帮我批准把库内外写入、未授权的库外读取和超出只读沙箱的命令交给模型。前两档的库内离线沙箱默认只读，路径和真实位置均须核对，库内链接不得跨越库边界。完全访问按操作系统账户权限访问文件，命令直接在沙箱外运行。内置文件工具修改或删除库外、Obsidian 配置和插件私有的已有文件前，核对本轮版本备份，输入框上方的胶囊汇总当前对话已保存的副本，重开后仍可查看，并可打开复核过的备份目录。保留先读后改、整篇读取和多硬链接限制。使用命令时由模型遵循文件操作指引。待批准命令应列出实际命令与目录，文件目标、命令目录及放行状态在副作用前重新核对。用户或自动审核拒绝后，核对真实副作用、界面和自动续跑。 记录审批步骤时以结构化决定的允许字段为准，保留拒绝说明并交给同一轮模型。审批卡片固定在输入框位置并与输入框同宽，同一界面按产生时间逐张显示，前一张决定后才出现下一张；提供允许一次、同项目完整命令始终允许、允许并切换自动模式、拒绝，以及拒绝并给模型下一步说明。始终允许按记录时的工作目录和完整命令放行，存入本机状态并可在设置清除；拒绝说明随工具结果交给模型，未批准状态和终止原因仍要保留。审批卡片确认切换后，当前操作沿用已获批的预览，发起审批的轮次从下一项工具起使用新模式，同一对话中已运行的其他轮次继续各自的模式，下次启动才使用新模式。后台审批按实际发起的对话保存模式。 内置对话工具搜索识别对话、会话、聊天等中英文同义词；一次查询含多个操作时返回当前场景允许的相应工具定义。统一搜索保留内置和 MCP 的续页位置，上下文收紧时按完整定义裁剪并更新连续页偏移。技能目录查询按有无技能标识返回配套文件名或可用技能清单，重放新旧目录结果时按内置工具与 MCP 各自的定义复核当前授权，保留仍可用项的完整参数。Obsidian 结构搜索使用核心搜索语法，返回的笔记须通过当前任务的路径和读取范围校验。核心搜索入口不可用时隐藏该工具。 同一批工具按模型给出的顺序执行。只有相邻、明确支持并发、获准且无需审批的内置只读调用可成组并发；写入、命令、远端 MCP、阻塞等待及不合格调用走串行边界。准备中发现任一项不合格时整组走串行。插件高级设置的并发上限默认 4，范围 1–8，设为 1 时按顺序执行；每组开始时取值。组内有空位即补下一项，结果按原始顺序记录和回填，并发组只记审计边界，串行调用仍推进恢复步骤。收到插话、停止或出现协作阻塞时停止补位，保留已交付结果，未启动项沿用原有跳过和配对规则。续做走串行。修改工具资格或调度时核对混合批、部分交付后恢复、审批、取消、耗时和过程区折叠。 |
| 对话、队列、侧聊、目标、计划、子助手 | [任务入口](src/orchestration/sessionController.ts)、[续做判断](src/orchestration/runResume.ts)、[子助手](src/orchestration/subagents/controller.ts)、[关联窗口](src/interaction/conversationViews.ts) | 比较新建、转交、编辑、重新打开和停止，核对模型、资料授权、技能范围和历史摘要。排队消息以原接收方为准，换接收方须独立发送并确认，插话与转侧聊复核原接收方。排队消息逐行展示，顺序决定自动发送先后；拖动手柄或键盘调整后持久保存，拖动中只改变画面顺序、松手后才保存，重开、分支和消费仍按新顺序校验。任务和目标按完成、实际进展、错误或用户停止收尾。合并子助手工具时按具体操作校验答疑、续做和向上级提问的权限，保留旧记录的协作动态。子助手按独立线程保存运行、信箱与验收，主聊天索引只关联线程和所属任务。成功稿由子助手主动提交，异常自动通知直接派发方。正常和中断续做使用同一向派发方交稿入口，核对模型收到的指引和派发方实际收到的完整稿件。成功登记最终稿后由运行时收尾，插话、来信及未回收分工仍按原有调度处理。父线程正常收尾即结束本轮，不再停进信箱等待；结果、异常或提问到达而父空闲时由运行环境新起一轮唤醒（忙碌时并入当前轮），主聊天里的来稿按可折叠的「子助手来稿」行显示，子助手向派发方的普通来信与答复留到对方下次运行再读；派发方给子助手留言时由运行时按状态路由：运行中并入当前轮，空闲且无未通过验收时开启新一轮，等待答复时须带问题编号，验收未通过或恢复中沿用留言。验证显式等待让出执行名额、停止单个线程、关闭子树、容量驱逐、重开和分支的收件与恢复。删除主聊天时验证提醒、关联窗口和草稿，并验证另一段聊天不受影响。 清理测试对话时先按会话标题显式测试标记筛候选，默认包含归档记录，排除当前对话，清单和分页均限当前库。助手删除对话一次提交全部目标，显示标题、编号与归档状态。请求批准由用户确认整批，帮我批准交给模型审核整批，完全访问直接执行。同轮从下一项工具开始使用新模式。目标清单必须在当前库，排除当前对话。侧聊、子助手、跨对话投递和子助手来稿唤醒不能发起删除。助手改名、归档及恢复归档也按来源对话的执行模式审批。历史、最近与归档列表的行右键沿用宿主菜单，提供复制对话编号、复制对话目录路径和打开对话文件夹；目录缺失或不是真实位置时只提示，键盘菜单键与 Shift+F10 打开同一菜单。 对话读取保留默认消息与状态结果并提供详情编号，指定编号才读取单条记录或该对话私有目录中的内容。目录逐层列出，文件可分段续读，仅在真实对话目录内读取普通文件。 对话工具发送前核对用户本人授权原文，授权须覆盖目标和正文，收到的消息不得授权回投。发送按来源执行模式审批，实际投递仅传正文和来源，并在发出前复核目标模型连接。忙碌目标在当前轮安全边界接收，核对实际送达、回投和收尾竞态。目标自动审核收到投递正文，来源历史仅在双方实际模型接收方一致时提供，并与工作模型上下文隔离。侧聊冻结打开时的主聊历史和模式。当前聊天没有任何消息气泡时不提供侧聊入口：命令列表不列出它，手打命令时发送置灰并说明原因，三个入口共用的开启判断同样拒绝。投递可按编号或唯一标题指定当前库目标，省略时发给关联主聊。 侧聊可按继承的模式审批创建对话。创建记录在来源轮次底部展示目标的最新回复，向已有对话投递在对应工具活动展示正文，接收方为每条投递显示来源入口。后台审批仍随目标标签页开关转交。核对预览跨轮更新、归档与删除后的显示和跳转、已关闭侧聊回到所属主聊。核对目标和接收方、重名拦截、审批后目标变化、忙碌并入、临时计划、后台命令清理及主聊的改动回执和用量归属。 显式等待子助手暂停聊天底部活动计时并显示等待来信；自动等待已取消。通过既有范围检查的插话唤醒当前轮，子助手继续执行。明确插话在下一项未启动工具前让行，保存原调用的跳过原因交给模型；跳过的工具只保留卡片上的状态，界面不追加提示行。点击插话发送后该行立即隐藏。超范围或运行中的任务拒绝接收时，持久移除对应队列项并提示具体原因，其他队列项保持原顺序。模型读到插话时先在轮次内按正常用户气泡显示并记录写入时间，子助手信箱的插话同样记录，在子助手视图里单独成一轮且只显示轮首这一个气泡，写入记录后原位替换，运行收尾前仍未写入的临时气泡随之撤回；针对它的输出排在气泡下方，含插话的轮次结束后过程区不折叠。编辑该气泡与普通用户消息一致：追加逻辑截断标记，把所在轮次及其之后的所有轮次、侧聊记录和子助手记录一并移出模型上下文，编辑后的内容作为新一轮发送。已交付的新指令可重新请求相同工具；恢复子助手时，用已保存的用户指令补齐送达回执，每条只投递一次。目标按新增证据和验收项判断进展，核对本轮笔记标题、链接与实际内容。 结构化提问只向有输入区的主聊、侧聊、计划和自动目标提供，每张卡片与输入框同位同宽，逐题显示，翻页保留答案。单选题点击预设项即前进，最后一题直接提交；填写自定义答案时按继续。多选题可勾选多个预设项并附带自定义回答，按继续推进或提交。空题可跳过，忽略丢弃整组回答。键盘移动焦点不作答，输入法组字时不触发选项或提交。等待期间暂停本轮以及目标计时。回答或忽略作为配对的工具结果交回同一轮，同批后续工具等模型重新决定。切换标签保留卡片和作答草稿，停止或关闭时丢弃，恢复历史只展示工具记录。核对输入框的草稿、附件、选区和正文滚动位置，以及后台任务、子助手和笔记检查不会得到提问入口。 |
| 模型请求、自动审核或摘要 | [模型服务](src/communication/providers.ts)、[辅助请求用量](src/orchestration/meteredService.ts) | 核对实际目的地、模型设置、取消、用量归属。额外请求和已经发出但未完成的请求也要计数，复用已存结果时不新增用量。失败与重试按实际发送的请求分别计次。请求发出时，按本次实际出站的上下文估算提示词 token 总数。服务商回执按字段覆盖同次请求对应的估算或较早读数，未提及的字段保留最近已知值。未收到最终输出计数时，从最近的累计输出数起，只估算随后收到的模型输出。没有累计输出数时，从本次请求收到的首段输出开始估算。缓存读写数取自服务商回执，命中率只汇总能从回执同时确定提示词数和缓存读取数的请求。核对仅有输入估算、先报 0 再输出、重试、重开和服务商明确返回最终 0。本轮和整个聊天的用量面板只显示已有指标及数值。文件编辑自动审核只发送实际变动。按本轮共享批注改稿时另附经应用精确定位的本条批注类型、正文、引文和位置，审核模型仍只从用户任务取得授权。核对唯一引文遗漏批注标识与同一句的独立编辑。发送前核对共享设置、文件与批注版本。自动化测试用本地替身。结构化输出和原生搜索逐字段使用当前连接的本地资料和显式覆盖。JSON Schema 只作用于指定请求，原生搜索只随有资格的普通聊天请求发送。原生视频只读取本轮明确选择且仍有权访问的附件，按已接通的协议发送。图片能力按当前连接及显式覆盖解析。只发送当前任务明确附加的图片和可用的工具图片，工具发起的网络图片读取遵循现有审批。剪贴板和工具图片保存到当前库的缓存，历史记录仅保存引用。 纯机械目标由插件根据实际回执验收，工作模型直接汇报。明确指定的前台退出条件核对实际命令、库根工作目录及退出码。用户目标仅由一条原样命令和明确退出条件组成时，插件沿用命令权限与审批在库根前台执行，模型收到实际回执后答复。中断续做不自动重跑该命令。语义验收只向原工作模型的实际地址发送相关条件和必要证据；核对资料仍授权、无工具、额外用量、失败暂停及停止后迟到结果。工作模型由聊天运行时统一控制重连与上下文缩短的重试次数，服务商 SDK 不为工作请求另行重试。用量分别显示工作模型、审核和摘要的实际请求，重试数计入合计。SDK 内部重试逐次记录触发原因和实际等待；摘要、审核、媒体与语音等旁路请求同样保存发送快照和逐片段增量，计量从实际派发开始。 |
| 用量账本与用量页 | [账本存储](src/orchestration/storage/usageLedger.ts)、[模型服务](src/communication/providers.ts)、[汇总与筛选](src/orchestration/usageStats.ts)、[用量页](src/interaction/usage/UsageView.tsx) | 模型服务每次实际发送记一条，按月追加到 `.scribe-ai/usage/`，独立于对话保存：删除对话、分支和清理缓存都不改账本。SDK 内部重试逐次记，同源重定向合并为一次，取消和失败仍记，发送前被拒绝不记；服务实例之外创建的模型服务（如连接测试）以及媒体生成、语音不经过这里。记录只有时刻、供应商、模型、用途类别（主聊、审核、摘要、视频解析、PDF 解析、文件解析）和各项计数，不含对话内容。损坏的行和崩溃留下的残尾在下次读取时跳过或截掉。页面按时间范围与供应商/模型筛选：范围不超过一天按小时，跨午夜仍按实际时长，夏令时回拨后的重复小时分开统计。三十个自然日以内按天出柱状图，更长出热力图。热力图点选日期可转柱状图，指标和转图都须保留原筛选的起止时刻。缓存命中率只汇总能配对的请求。Token 不足一万显示原数，之后用万、亿，悬停显示精确数字。通过左侧功能区的柱状图按钮打开独立用量页。通用设置独立保存左右侧栏、编辑器标签页或悬浮模态框的位置，默认右侧栏。切换位置后再点按钮，复用同位置的界面并关闭旧位置。筛选弹层以当前用量面板或模态框内容区为边界，窄栏内日期控件改为单列，收起图表或没有记录时仍可打开。核对四种位置、窄栏筛选、重试、重定向、停止、未报告用量的请求、坏行恢复和筛选结果为空时的显示。 |
| 聊天媒体展示 | [输入框附件](src/interaction/components/TaskInput.tsx)、[消息 Markdown](src/interaction/components/ChatMarkdown.tsx)、[交互视图](src/interaction/components/InteractiveViewCard.tsx)、[视图服务](src/interaction/interactiveViewHost.ts)、[视图存储](src/orchestration/storage/interactiveViews.ts)、[拖拽与右键添加](src/interaction/droppedReferences.ts)、[标题跳转](src/interaction/components/HeadingNavigator.tsx) | 对照主聊天、侧聊和历史。已发送的气泡按内容决定宽度，超过聊天列的三分之二时换行。消息下方的操作在鼠标悬停或键盘聚焦时显示，纯触屏默认可见。粘贴图片沿用当前库缓存引用。剪贴板只随粘贴与主动复制访问，设备登录码仅在通知中显示。包括 Markdown 图片在内的远程媒体先显示为链接，经用户点击后才访问源站。复制、导出和模型请求继续读取原文。 输入框支持从系统桌面和库内文件列表拖入文件与文件夹，文件列表右键菜单提供「添加到聊天」，两者都经同一资料添加入口。拖入内容沿用所选范围：桌面路径落在当前库内时按库内路径添加，配置目录、插件私有目录和库根目录不添加，侧聊与目标模式拒绝库外路径。右键「添加到聊天」投放到最近激活的聊天窗口，没有聊天窗口时新开空白对话并带上资料。主聊天启用 `visualize` 技能且允许写入时，在会话环境信息中给出当前对话的私有视图目录 `.scribe-ai/conversations/<对话 ID>/views`，当前对话的写工具可按既有执行模式审批写入该目录，其他对话与私有文件继续受限。助手回复里的 `::visualize{...}` 引用行在代码区外生效、流式中先占位、本轮完成后才自动运行；用户消息、思考内容、侧聊与子助手不渲染。读取视图文件时仅接受当前对话视图目录内（含分叉后经资产映射继承）的 5 MB 以下普通 HTML 片段，逐级拒绝符号链接与完整文档标签。组装文档沿用已安装 `visualize` 技能的样式表、运行时与自带脚本库（经本机回环随机端口与随机口令分发，卸载插件时关闭）；每张视图运行在独立的 webview 进程中，无 Node 与预加载桥接，CSP 仅放行与 ZCode 一致的静态 CDN 白名单且阻断全部数据请求，跳转由宿主取消，离开自身地址、加载失败或进程退出即停掉并说明。主题变量取自 Obsidian 实时计算样式，高度从 240 像素起按内容自适配至一万像素。核对未装技能、越权路径、符号链接、完整文档、超限、流式未完成、分叉继承、主题切换与端口关闭。 聊天界面右缘的标题跳转与左缘的轮次跳转共用同一套短线、悬停卡片和窄屏按钮：只列左侧标出的当前轮次里助手最终答复的标题，提问、过程区和嵌入笔记里的不算，不足两个不显示；随滚动标出视口顶部所在的标题，点击把该标题滚到视口顶部并沿用停止跟随与回到最新的规则，焦点落在跳到的标题上；右缘让出常显滚动条的实测宽度。核对切换当前轮次、流式追加标题、编辑当前轮次和窄屏列表的层级缩进。 |
| 模型连接协议和地址 | [连接解析](src/communication/modelConnection.ts)、[模型服务](src/communication/providers.ts)、[运行资料](src/orchestration/settings/runtimeModelCatalog.ts) | 模型覆盖优先于服务商覆盖，换协议时只继承匹配的地址。共享 API 地址但使用独立密钥的计费产品保留各自的设置入口，核对实际发送使用的密钥与产品匹配。设置页展示匹配连接的已有资料，实际请求在确定接收方和上下文预算前按本次任务解析。固定 JSON Schema 和视频输入分别按模型和接口确认。信息不足时禁止发送，OpenCode 自动协议只用当前套餐的官方地址。对照主聊天、侧聊、排队、恢复、子助手及独立视频，核对设置变动时发送前的拦截。 |
| 独立视频解析 | [任务入口](src/orchestration/sessionController.ts)、[视频解析](src/orchestration/context/videoAnalysis.ts)、[辅助请求用量](src/orchestration/meteredService.ts) | 本地文件和公开直链分别选择已启用的连接，发送前复核接收地址。只接受链接的连接直接接收 HTTPS 视频地址，允许文件的连接按已验证的规格转码。逐个视频收到服务端输入回执后才交付带时间戳的结果。缺少回执、转码或解析失败时停止主模型请求并说明原因。收到每个视频的有效回执后保存该项结果。续做复用已存结果、发送方和来源范围，避免重复发送和计费。 |
| 独立 PDF 解析 | [任务入口](src/orchestration/sessionController.ts)、[PDF 解析](src/orchestration/context/pdfAnalysis.ts)、[辅助请求用量](src/orchestration/meteredService.ts) | 普通聊天只分析当轮明确选择的完整 PDF 文件。各解析请求只提取当前附件的证据，由主模型按各份报告汇总。PDF、文件与视频报告共用主模型交付预算，按项先交关键证据，保留独立完整报告；可用读取工具时按报告编号在当前任务取回，无需重新解析。服务设置只允许选择已启用、具备 PDF 能力且协议已接通的文本模型。缺少可用模型时添加附件即提示，提交入口也拦截。发出原件和当前问题前复核路径授权和实际接收地址。自动流程把解析报告作为参考资料交给聊天模型，解析失败时停止聊天请求。普通任务的各类附件共用两项在途额度，逐项保存。混合类型的附件报告和取回编号都按输入框中添加附件的顺序排列。续做涉及重发时串行确认。同一对话通过文件版本、问题、连接和本次权限验证后复用单项报告。 同一路径的本地附件内容改变时，以指纹实测为依据在本轮报告标明首次出现的新版，或恢复到本对话第几个已确认版本。历史值对应当时使用的版本。原样复用不提示变化，仅改变问题或连接也不算文件更新。会话保存文件引用、报告和用量。续做以同一问题、文件内容和连接复用已存报告，未完成项重新发送前按续做权限确认。核对排队、恢复、无权读取、变更接收地址和已完成项的实际请求次数。 |
| 独立文件解析 | [任务入口](src/orchestration/sessionController.ts)、[文件解析](src/orchestration/context/fileAnalysis.ts)、[固定端点与密钥槽位](src/orchestration/settings/fileParsing.ts)、[文件上传](src/communication/providers.ts)、[协议注入](src/communication/modelFiles.ts)、[辅助请求用量](src/orchestration/meteredService.ts) | 普通聊天只解析当轮明确选择的完整文档附件。PDF 优先走 PDF 解析；PDF 解析不可用时，PDF、Word、PowerPoint 与 BMP/TIFF 图片统一走 DeepSeek 文件解析。主模型无图片输入时，PNG/JPEG/GIF/WebP 本地附件也自动改走文件解析并从原生图片请求中移除，支持图片的模型仍走原生通道；续做按已保存报告的图片标记复核。文件解析是固定端点的独立服务：模型与地址由服务商文档固定，不进模型设置，也不随聊天模型变化；只需关联 DeepSeek API 密钥（缺省复用模型设置里关联的 DeepSeek 密钥，可单独关联或解除），不要求在模型设置中添加任何模型。密钥按槽位直取，不走服务商 ID 映射；上传前复核路径授权和外发授权。先上传取得 file_id，再以独立请求让解析模型生成文本报告；上传解析可能按页计费，远程文件设置一小时有效期。逐个文件保存报告以便续做复用；未关联密钥时添加附件即提示，提交入口和排队入口都拦截。上传和解析两次请求都核对实际接收地址仍为同一官方来源，每次上传前和发送前复核密钥、槽位与外发授权未变。远程文件无论成败都删除，单项报告超出保存上限时明确报错；合计超出内联预算时保留已存单项报告，并按设备和任务授权交付节选。续做指纹覆盖固定模型、用途、来源、密钥槽位、当前问题、路径与文件内容，未完成项重新上传前按续做权限确认一次；排队消息按实际地址与密钥槽位的指纹核对，变更后拒绝并提示重新提交附件。用量归入文件解析类别。核对上传、取消、失败、恢复、密钥变更和已完成项的实际请求次数。 |
| 编辑器自动补全 | [补全管线](src/orchestration/completion/pipeline.ts)、[上下文构造](src/orchestration/completion/context.ts)、[后处理](src/orchestration/completion/reconcile.ts)、[按键判断](src/orchestration/completion/trigger.ts)、[FIM 请求](src/communication/fim.ts)、[编辑器扩展](src/interaction/completionEditor.ts)、[服务设置页](src/interaction/completionSettingsUi.ts) | 只走 DeepSeek 中间填充通道，默认关闭，配置在服务设置的自动补全页。密钥按引用读取，缺省复用模型设置里关联的 DeepSeek 密钥，解除链接后不发请求；接口地址只接受不带凭据的 HTTPS 或本机地址。请求体只含模型、前文、后文、停止串、token 上限、温度和非流式标记，后文为空或仅空白时省略该字段；不发送思考、工具、消息数组和其他采样参数。不走聊天的消息组装与工具循环，不重试，总超时后静默丢弃，连续三次限速、服务端故障或超时熔断三十秒。已识别的日期、版本号和工单字段先在当前笔记核对唯一原文，通用字段限当前小节，带事项名称的字段按完整名称匹配；有冲突或缺乏依据时留空。这些字段不发出模型请求。普通补全前文按码点截取并对齐段落起点，围栏开栏行按距离扩展或补行；后文只裁远端，窗口内保留光标两侧的原始空白。开启附带标题与相关原文时，在现有前文预算内增加笔记名、小节标题及当前小节内与光标前开头匹配的唯一原句；原句与光标两侧吻合并通过接缝校验时直接在本地补齐。标点边界识别网址和常见英文缩写。光标在开头元数据或数学块内、没有有效前文、正文缺少写作依据或笔记末尾已停在完整句末时不发请求。正文最多补当前行的一句话，标题、列表、引用和表格最多补当前行，围栏内可补多行。清理长度截断和前后文复述后检查词语、句子、列表项、块与 Markdown 接缝，去掉重复内容并保留连接英文词所需的空格。由可配置的组合键触发（默认 Tab），同一个键在没有建议时请求、有建议时再次按下才接受，长按的系统重复事件与请求在途时的按键均吞掉，Esc 丢弃；开关关闭、只读、有选区或输入法组字时交回宿主。触发键在设置页录制，只接受修饰键加一个实际按键。通过校验的完整候选一次显示为幽灵文字；任何编辑、光标移动或失焦立即清除并取消在途请求，响应落地前复核文档版本与光标。清除由状态自身完成，不在编辑器更新过程中派发事务。日志与度量只记长度、模式、终止原因、用量、耗时和丢弃原因，服务方说明带出密钥时抹掉。核对开关、密钥变更、熔断、取消、迟到结果、重开设置页与统计刷新。 |
| 编辑器与输入框光标 | [平滑光标](src/interaction/smoothCaret.ts)、[根样式表](styles.css)、[通用设置](src/interaction/SettingsTab.ts) | 默认关闭，开关随设置即时生效，关掉和卸载都拆掉监听、覆盖层与镜像。笔记编辑器按折叠选区相邻字符的边缘定位，空行退回整行，颜色跟随所在行文字色；vim 模式由宿主画光标，不叠加。聊天与批注输入框是原生 textarea，选区 API 取不到框内光标，用镜像量并减去自身滚动量，沿用样式表给的光标色。抑制系统光标的选择器须比宿主和现有规则更具体，不用 !important。移动超过 600 像素直接到位，量不到位置只藏一帧并保留落点。有选区、只读、失焦不显示，遵守减少动效。监听只挂主窗口，弹出窗口保留系统光标。核对开关切换、卸载、中文输入法上屏、明暗与社区主题、窄栏，以及与补全幽灵文字、批注装饰和选区工具栏并存。 |
| 图片视频生成、编辑及语音 | [工具执行](src/tools/external/mediaTools.ts)、[媒体设置](src/orchestration/settings/mediaSettings.ts)、[视频任务](src/orchestration/mediaVideoJobs.ts)、[聊天预览](src/interaction/components/GeneratedMedia.tsx) | 媒体模型沿用模型页的添加入口。服务页仅选择已添加且已接通的同类型模型，默认值保存在各模型配置中。添加对应模型并关联相应产品密钥后提供已适配的操作。按服务商、模型和操作显示并校验默认参数，核对实际接收地址和对应的订阅或按量连接。同一模型的生成和编辑分别保存设置。语音合成复核格式、采样率、语速、音量与播放引用，默认保持 MP3 24 kHz。转写复核标点、文本规范化和分句设置，分句开启后显示服务返回的时间信息。迁移时保留已选模型、各模型默认值、音色及目录。审批展示实际提示词、参数、出站素材和本地保存位置。仅发送本次明确附件或用户指定复用的当前聊天生成图片。只支持链接输入的接口需要本轮明确提供公开 HTTPS 素材链接。存储默认用当前库私有缓存，用户指定的保存目录只允许库内普通附件目录，拒绝链接和配置目录。图片、视频和合成语音分开指定路径。保存目录输入框在点击或输入时列出仓库目录供选择，窗口重新激活时恢复的焦点不弹出，选中与手动输入走同一保存校验，列表不提供配置目录、私有存储和隐藏目录。只把本地文件引用写入历史。保留仍有会话引用的媒体。视频先保存提交、原服务商连接和远端回执，重开仅查询原任务，回执未知时暂停重交。验证撤权或删除后的迟到回执、重开、分支、缓存清理、消息内预览与语音转写的附件边界。 |
| 服务商启停和默认模型 | [模型可用范围](src/orchestration/settings/modelAvailability.ts)、[聊天模型列表](src/interaction/useChatModel.ts)、[任务入口](src/orchestration/sessionController.ts) | 多个服务商可同时启用，聊天默认模型独立选择。聊天与视频解析仅使用文本模型。来自当前连接的明确模型类型优先，编辑时只显示匹配类型；资料缺失或冲突时允许手填。目录识别的类型随连接生效，不能写成另一连接的人工覆盖。服务商的候选、已选列表和主界面只列出文字模型、已接通的专用模型，以及类型未知或由用户手动指定的模型；内置资料或目录确认为未接通类型的模型不显示，保存该服务商时从其列表移除。停用不删除配置，影响新请求和续做，已经运行的任务继续使用原模型。默认模型不可选时从其余可用模型中选择。 |
| 新设置、历史记录、技能依赖、模型资料或临时输出 | [存储约定](#插件数据存储)、[技能目录](src/orchestration/context/skills.ts)、[MCP 服务状态](src/tools/external/mcp.ts) | 核对谁写、谁读、其他入口何时看到变更，以及停用、清理和重开后的行为。旧记录缺少新字段时须能安全恢复。当前库的本机授权使用 Obsidian 密钥库的随机标识，换环境需重新授权。迁移旧版长期记忆需要用户在设置中主动导入。点击获取模型时按当前面板的地址、协议和已关联凭据查询，离开模型设置时取消查询并释放候选，核对晚回执和重开后的行为。保存服务商时把在线目录为已添加模型确认的类型、能力和协议随当时的地址和协议写入设置；离开设置或重启后由目录存储用它补齐，主界面和服务商弹窗据此显示类型文字与图标，聊天模型列表据此排除非文字模型。更换凭据不影响，地址或协议变化后不再沿用，有新目录时以新目录为准。能否关闭推理以官方资料为准，由[模型服务](src/communication/providers.ts)统一判定，[模型配置](src/interaction/modelDraft.ts)与实际模型请求共用同一结论。本连接的在线说明优先（[目录读取](src/communication/modelCatalog.ts)识别 Pi 档位映射里的关闭值或其默认可用、Models.dev 的开关或 none 档、OpenRouter 的非强制推理；服务商官方目录明确标成必须推理时记为不能，盖过其他在线来源），在线说能关闭即解锁，即使内置目录标成不能关闭。没有在线说明时，官方连接沿用本服务商的内置记录；自建服务商、另填地址和手动添加的型号看任一内置服务商的同名记录，有一处说能就解锁并沿用其关闭值。能关闭时「关」排在档位首位，默认档位仍是档位列表的第一档；目录没有说明或来源冲突时不自动添加，用户已保存的档位列表不改写。已添加的档位靠拖动各自左侧的手柄调整顺序：落到哪个档位上就排到哪个档位的位置，键盘和触屏从手柄菜单里左移或右移一格，只剩一个档位时不提供调整，关闭弹窗时收起手柄菜单。拖动档位时空位整枚不可见，添加按钮始终留在末尾。聊天滑块按保存的顺序显示档位。 |
| 长期记忆与目录规则 | [本机状态](src/orchestration/storage/localState.ts)、[记忆](src/orchestration/context/longTermMemory.ts)、[目录规则](src/orchestration/context/writingRules.ts) | 首次使用前由用户在个性化设置开启。记忆只关联当前用户、设备和库。索引有长度上限，正文按需读取。旧关键词历史检索已由独立的对话工具取代。长期记忆的改动须显示给用户确认。续做、压缩及停用后按当前权限核对内容和回执。可信目录规则按路径加载。用户明确给出库内输出文件或目录时，首包随本轮指令加载该位置的适用规则，可直接写入而无需搜索目录或重读规则。路径后的附带要求不妨碍识别。范围未定时沿用写入拦截补齐规则，写前复核实际送达和当前版本。 |
| 模型上下文和计划恢复 | [请求组装](src/orchestration/context/contextBuilder.ts)、[会话日志](src/orchestration/storage/taskStore.ts)、[计划交互](src/interaction/chatPlan.ts) | 系统提示词使用固定 XML。上下文缩短时，插件优先在本地按预算保留用户原话、有效工具回执和必要证据。当前任务交接在本地生成和保存。缩短工具结果或本轮交接时，先为原指令点名的编号、原文行、出处及成功回执预留空间，再分配普通工具结果篇幅。续做时按当前授权与文件版本复核已交付的读取范围和写入回执，原版本可直接用来交付，变更范围、文件版本或继续覆盖已有文件时按原来的读取与审批规则处理。每次续做请求按已保存的消息边界区分中断前完成、复用的证据和续做后实际执行；跳过的调用不计成功，最终按对应阶段汇报。较早对话优先保留明确决定和待办，缺少直接可用证据时才允许一次有时限的语义摘要请求。明确选中的库内短 Markdown 在预算内首包交付获准原文，标明全文或已附行范围，提示模型直接引用。发送前复核位置、行范围和版本。主聊天明确指向上轮同一篇笔记时，可按当前权限和内容指纹重新交付已经实际送达的完整原文，无需重选。截短或选区仅按原范围使用。追问也可以用本次实际重放的完整读取记录编辑同一版本，截短、旧版缺少版本记录、范围变化或内容变化时按现有读取与审批规则处理。检查项目与会话快照、带来源的运行提醒、同一聊天追加变化、工具配对和媒体索引。目录规则、技能、记忆和 MCP 发送前重新校验。各协议的发送入口须携带本次确认状态，覆盖 Electron 异步边界上确认、检查点和拒绝外发。自动摘要保留原始消息索引，重开和分支恢复有效计划、清单和进度。手动整理摘要按同一分叉边界继承，改写截断到该轮时不再沿用。计划一次提交标题、正文、验收条件和待决定事项。结构化提交以独立标题和验收字段为准，去掉正文前重复的一级标题和重复验收章节，保留代码示例和其他计划内容。成功保存后直接交付计划卡片，用户仍需批准执行。批准时核对草案版本，原上下文与干净起点均保持现有权限。修订及批准时使用适用版本，避免同时回放该计划提交的正文。主聊天、侧聊、计划、目标与子助手连续实际执行超过 2 分钟未输出正文（扣除人工审批、提问、信箱等待与断网重连）时，在下一次可用工具且非结构化输出的模型调用末尾临时附加阶段性说明提醒；受提醒且附带工具调用产生的阶段性正文保留在本地对话记录供展示，后续模型上下文、跨轮/侧聊历史与各类摘要均剔除该提醒与阶段性正文并保留配对工具调用与签名。过程流中存在中间正文时，每段正文之间已封口的思考与工具等操作块折为内层折叠并展开段内同类工具分组（避免嵌套分组折叠），标题统一按「读取 X 个文件、运行 X 条命令、修改 X 个文件、搜索 X 次资料」等数量统计生成（不超过 20 字），图标取该折叠段内调用次数最多的工具图标；运行中最新未封口段保持展开，完成后随最终答复整体收进最外层过程折叠。 |

模型发送层用 XML 标明用户原文、所选资料、引文、获批计划和运行状态的来源。正常变化按既有消息位置追加，撤权时先复核并移除不再获准的资料。保存、展示和权限校验沿用原始消息。内置工具和 MCP 检索与调用入口的工作意图只用于用户界面和审批展示，执行时与业务参数分开，直接加载的第三方参数保持服务端定义。计划和自动目标优先用各自的结构化工具，关闭工具时继续支持相应流程的文本回执。

「对话」模式从当前分支的有效用户消息恢复历史附件，模型按编号只读指定文件或原选区。聊天重开和上下文压缩保留附件范围，编辑消息按逻辑截断收回后续附件，分支仅继承分叉点之前及该轮的附件。重新读取前按真实位置复核，库外附件须来自用户明确添加，贴图须归属本对话。旧文档和视频在需要新证据时按当前问题沿用分析连接与计量，同一轮的重复读取共用结果。核对主聊天与笔记浮窗共用的发送路径，以及工具关闭时的模型请求。

MCP 设置的工具页允许用户为缺少只读声明的启用工具手动标记只读，免审批仅作用于「对话」模式。服务端明确拒绝只读或标为破坏性的工具不能手动标记。标记绑定当前库的本机钥匙串、服务器连接与工具定义，保存前与调用前均复核。核对重连、定义变化、撤销、直接与按需调用，以及普通 Agent 聊天原有的审批行为。

编辑器快捷操作只在库内 Markdown 编辑器存在非空文字选区时显示。动作配置随库保存，分组最多三层。拖动手柄同层换位，也可跨层：停在组行中段拖入该组（追加到组内末尾并展开），拖出子列表按指针落到所在层级；展开的分组带着子列表一起让位；拖入自身子树或超过三层嵌套时拒绝并提示。组内新增或移除成员随最外层编辑器保存，取消则丢弃本次草稿。新操作先选第一个可用文本模型。模型和推理档位独立保存，档位选项沿用相同模型在聊天中的配置。点击 AI 操作后只把配置提示词和原选区发送给当次选定的文本模型。发送前复核真实笔记位置和模型接收方，实际发送归入快捷操作用量。结果以流式输出，生成后可直接编辑渲染的 Markdown。复制、替换和追加使用编辑后的结果，写回前核对原笔记与选区，剪切须先复制成功。评论和备注按钮、结果弹窗里的「保存为评论」「保存为备注」按下一条「评论与备注」执行。删除操作组时在确认弹窗选择释放组内成员或连同成员一起删除，普通操作仍单个删除按钮。工具栏末尾的竖向三点收纳超出数量的操作，菜单内操作组的子菜单从菜单右侧弹出。核对文字选区、悬停展开、停止、Markdown 编辑、结果写回、原文变化及重开配置。

评论与备注（批注）不改笔记正文，边框、图标和内容都在库内 `.scribe-ai/annotations.json`。启动时不读取，第一次用到才载入；读到的数据不合法就停止写入且绝不覆盖原文件，内容没变不写盘，编辑器里的改动等笔记保存后再写，插件卸载时把已保存的内容直接写盘。创建入口只有选区工具栏的评论、备注和 AI 结果弹窗的两个按钮：保存前复核笔记真实位置和选区，选区与同类型批注有任何重叠时拒绝并提示，不覆盖已有批注；关闭快捷操作后创建入口随之隐藏，已有批注仍显示可编辑。左侧 Scribe Ai 品牌按钮支持悬停或点击，右侧竖排依次提供聊天、评论与备注、用量和设置。焦点可用键盘进入，选择后或按 Esc 关闭。菜单中的铅笔按钮按通用设置在左右侧边栏、标签页或模态框打开批注面板。右侧画廊、列表、表格沿用同一份结果，最后选择的展示方式随库保存。面板按笔记分组，支持搜索、按类型筛选和点引文跳转。单条可直接删除，左侧删除整篇笔记的批注前核对确认时的完整清单，删除同步刷新阅读视图和编辑器。笔记不存在或原文无法定位的批注进入独立分组，读取失败单独提示。同一篇笔记内经定位且起止位置相同的批注可在右侧查看关联。编辑器和阅读视图的行内图标两侧留白、背景透明。鼠标悬停图标显示卡片，往返图标与卡片可继续阅读，移出两者后自动收起并保留原焦点。编辑批注时点击外部或按 Esc 保存，内容为空不建数据；清空内容或点删除按钮即删除，不弹确认；悬浮输入框只有外框一道边框，框内的文字区透明并撑满、高度随内容增长，按下框内除按钮以外的位置焦点回到输入框，卡片、输入框和正文图标保留朗读名称但不弹宿主的原生提示文字；生成中点击外部不保存也不收起，Esc 停止并保留已生成内容，失败时一字未出恢复原输入、已有输出则保留。编辑已有批注时正文、位置和原始引文按找回顺序跟踪，模糊匹配结果不回写，失联的用「重新选择原文」接回且原始引文永久保留。AI 生成走快捷操作的请求通道和用量类别，模型取服务设置里所选或跟随聊天模型，不可用时拒绝而不换模型，发送前复核接收方与原文。聊天引用笔记时在原文后附带批注段落，设置关闭或没有批注时不发，原文超过 8 KB 不附时批注段落仍在首轮附带。只选部分行时只附完整落在范围内的精确批注，标题也不越界；超过内联预算给出所属文件和条数，按同一范围分页。改稿使用本条批注的版本凭据和精确引文，写回前复核，成功后保留首次引文并把处理结果绑定到新位置。重复原句不得转挂到另一段。流式稿与切换、关闭保存共用当前草稿。阅读视图复用同一套边框、图标、卡片和编辑，不能创建；悬停预览、嵌入与导出 PDF 中不显示。笔记改名按旧路径前缀整组迁移；找不到所属笔记时，旧路径的单位下唯一候选且过半原文命中才弹确认框，其余由「查看找不到所属笔记的批注」命令逐条指定笔记。入口：[定位与跟踪](src/orchestration/annotations/locate.ts)、[批注服务](src/orchestration/annotations/service.ts)、[存储](src/orchestration/annotations/store.ts)、[AI 请求](src/orchestration/annotations/generate.ts)、[编辑器扩展](src/interaction/annotations/editor.ts)、[阅读视图](src/interaction/annotations/reading.ts)、[悬浮界面](src/interaction/annotations/overlays.tsx)、[设置页](src/interaction/annotationSettingsUi.ts)、[找不到笔记的命令](src/interaction/annotations/orphans.tsx)、[共享原语](src/ui/AnnotationCard.tsx)。独立的评论与备注面板支持四种宿主位置、按笔记筛选与查找、画廊／列表／表格、定位与归并同段批注。按笔记批量删除前确认并重新核对完整集合。完整规则见[批注定位、外发与保存](docs/comment-remark.md)。

笔记标题栏与选区工具栏每次新开普通对话；发出消息后将对话关联到所在笔记。笔记标题栏的历史列表分组列出当前笔记和其他对话，组内按更新时间倒序，所有记录在悬浮窗按原模式打开。记录归档、删除、笔记移动及旧版单条关联迁移沿用同一存储入口。历史和最近列表用气泡与机器人区分模式。悬浮窗仅保存手动调整的宽度和输入框高度，所有笔记共用；初始只呈现输入框。展开后由完整的宿主面板覆盖笔记，保留输入框两侧及底部留白，底部圆角去除阴影。消息区按内容长高，滚动条和两侧悬停导航各自留白，验证短线完整可见且可点击。

每次交付按受影响的规则执行以下检查。

1. 列出这次改动受哪些共同规则约束，以及哪些入口能触发它。同一决定交给已有的执行或存储入口，按钮和提示文字只负责展示。
2. 为有行为变化的交叉点留下一个能暴露旧问题的自动测试。从真实入口观察结果，既覆盖应当成功的场景，也覆盖应当拒绝、暂停或保留旧数据的场景。新增测试按现有方式命名为 `*.test.ts` 或 `*.test.tsx`，会被自动发现。
3. 交付前运行 `npm test`、`npm run lint` 和 `npm run build`。涉及存储时另按下节核对恢复。说明验证到了哪里，列出因平台或外部服务未能实测的部分。
4. 改变跨功能规则时，同步更新本表对应条目、面向用户的说明和交叉测试。其他智能体的说明文件只指回此处。

### 已保存回执的执行边界

- 主聊收到明确的全量测试对话删除指令时，由应用筛出明确标记的测试对话，并使用同一批量删除入口。整批拒绝、目标变化或存在正在运行的目标时不开始删除。执行前复核整批目标和各待删记录，遇到实际删除失败时停止并报告已完成项。
- 可证明停在人工审批前的单项库内 Markdown 创建，可以重新展示同一目标和正文并执行。路径和文件存在状态改变时停止该项。若写入后拒绝发送续做请求，已保存的写入回执仍须重开可见。
- 子助手来稿以实际送达的最新验收状态为准。已通过且已送达的结果不阻塞本轮收尾，未验收的来稿和新提问继续按原流程处理。
- 可复用的附件字段必须能在同连接、同文件版本的保存报告中找到唯一值和出处。超限收缩后经服务器接受的预算可沿用到同一任务的下一步。唯一前台命令以实际退出码在本地收尾。

## 插件数据存储

这条规则适用于所有贡献者和编程智能体。新增或修改功能时，按以下约定保存插件自行管理的运行时数据。

- 插件安装目录下的 `data.json` 只保存 `storageVersion`。`loadData()` 和 `saveData()` 由现有迁移入口使用，负责读旧设置和读写存储版本。
- 其他需要落盘的数据统一保存到**当前笔记库的 `.scribe-ai/`**。复用现有存储服务和[统一路径入口](src/orchestration/storage/paths.ts)。对话流水、分段归档、子助手、目标、计划、进度、任务、诊断、会话权限状态、缓存与文件备份集中放在 `conversations/<对话 ID>/`。分叉复制复盘所需的私有资料，删除对话连同其备份。与对话无关的设置和命令预设放 `settings.json`，设备状态放 `state.json`，全局诊断放 `logs/`，技能放 `skills/`，长期记忆放 `memory/`，按月追加的用量账本放 `usage/`（不随删除对话清理）。旧对话数据先比对字节、读回会话和引用，再清理已验证旧件。
- 模型设置只保存用户已添加的模型、保存时目录为这些模型确认的资料和显式配置。点击获取模型时并行查询当前连接的官方目录、Pi 和 Models.dev，按已确认的连接和协议合并。账户目录成功时以其名单为准，包括明确返回空名单的情况。阿里云百炼 Token Plan 另读该套餐的官方能力表。账户目录不可用时，只从两版共同支持的型号生成文档候选。候选只在模型设置页面保留，旧目录文件不参与读取。已添加模型的资料只记未冲突的字段，随保存时的地址和协议生效。刷新仅返回编号或未提供某个字段时，仍可使用同一连接已保存的资料。界面提示当前筛选范围内缺少能力资料的模型。实际请求需要在线确认时，只在本次任务中保留所用模型的资料。
- 聊天模型配置按用户操作保存手动值，即使和预填值相同。上下文、输出、输入模态、各能力开关和推理档位分别保留，刷新模型目录和重开时仍使用手动配置。恢复自动后清除该项的覆盖，其他项继续使用各自的设置。核对同值输入、同值预设、切换后回到初值、取消和服务商弹窗内的暂存。
- 禁止把新增的插件数据另存到库根目录、插件安装目录、系统临时目录或浏览器与 Obsidian 的本机存储中。旧位置仅用于兼容读取和清理。真正的密钥、登录令牌和带认证的代理地址由 Obsidian 密钥库保管。工作区确认签名不是凭据，随对话记录保存。代理凭据、MCP 密钥引用和插件自建的登录槽位在替换或移除后清除不再被引用的旧条目，清除发生在新设置落盘之后；用户自己命名的密钥条目不受这些回收影响。回收优先用宿主的删除能力真正移除条目，宿主未提供时退回清空值，共用[条目回收入口](src/communication/credentials.ts)。日志须在当前库的私有目录写入和清理。清理缓存时保留会话流水、分叉和任务状态仍引用的附件与外置输出。Obsidian 自己保存的布局，以及用户指定写入的笔记、导出和共享文件，按各自的保存约定处理。
- 模型与工具外发时随请求传递所属会话。核对在 Obsidian 聊天界面发起的真实请求也能在对应会话保存诊断，模型请求快照与发送正文对应，并用独立事件记录派发、收到响应、中止与失败。权限确认拒绝后不写入发送快照。增量在展示前写入，审批决定写入成功后才可执行。核对强制中断和续做留下的边界，避免把未观测的副作用当作完成。重开时把已落盘但未成稿的文本恢复为未完成回复。迁移和分叉只复制普通文件，正文或授权范围提到的目录不算附件。Shell 前后比对覆盖库内；命令在库外目录运行时也对该目录比对，库外改动按绝对路径计入。比对跳过插件私有目录和符号链接，无法读取或超出文件预算时标注观测不完整。
- 存储改动须通过 `npm run lint`，并在测试库核对写入位置和重新打开后的恢复。涉及迁移时，先核对已有数据能在新位置恢复，确认后才清理旧副本。

## Environment & tooling

- Node.js: 22.19 or newer (current LTS recommended).
- **Package manager: npm** (required for this project - `package.json` defines npm scripts and dependencies).
- **Bundler: esbuild** (required for this project - `esbuild.config.mjs` and build scripts depend on it). Alternative bundlers like Rollup or webpack are acceptable for other projects if they bundle all external dependencies into `main.js`.
- Types: `obsidian` type definitions.

**Note**: This project has specific technical dependencies on npm and esbuild. Switching to a different toolchain means replacing the build configuration accordingly.

### Install

```bash
npm install
```

### Dev (watch)

```bash
npm run dev
```

### Production build

```bash
npm run build
```

## Linting

- ESLint is preconfigured with `eslint-plugin-obsidianmd` for Obsidian-specific rules.
- Run `npm run lint` to lint the project.
- GitHub Actions runs lint on pushes and pull requests and as part of the release artifact workflow.

## File & folder conventions

- **Organize code into multiple files**: Split functionality across separate modules rather than putting everything in `main.ts`.
- Source lives in `src/`. Keep `main.ts` small and focused on plugin lifecycle (loading, unloading, registering commands).
- **Example file structure**:
  ```
  src/
    main.ts           # Plugin entry point, lifecycle management
    settings.ts       # Settings interface and defaults
    commands/         # Command implementations
      command1.ts
      command2.ts
    ui/              # UI components, modals, views
      modal.ts
      view.ts
    utils/           # Utility functions, helpers
      helpers.ts
      constants.ts
    types.ts         # TypeScript interfaces and types
  ```
- **Do not commit build artifacts**: Never commit `node_modules/`, `main.js`, or other generated files to version control.
- Keep the plugin small. Avoid large dependencies. Prefer browser-compatible packages.
- Generated output should be placed at the plugin root or `dist/` depending on your build setup. Release artifacts must end up at the top level of the plugin folder in the vault (`main.js`, `manifest.json`, `styles.css`).

## Manifest rules (`manifest.json`)

- Must include (non-exhaustive):
  - `id` (plugin ID; for local dev it should match the folder name)
  - `name`
  - `version` (Semantic Versioning `x.y.z`)
  - `minAppVersion`
  - `description`
  - `isDesktopOnly` (boolean)
  - `author` (string)
  - Optional: `authorUrl`, `fundingUrl` (string or map)
- Never change `id` after release. Treat it as stable API.
- Keep `minAppVersion` accurate when using newer APIs.
- See the [Obsidian manifest reference](https://docs.obsidian.md/Reference/Manifest) and [plugin submission requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins).

## Testing

- Manual install for testing: copy `main.js`, `manifest.json`, `styles.css` (if any) to:
  ```
  <Vault>/.obsidian/plugins/<plugin-id>/
  ```
- Reload Obsidian and enable the plugin in **Settings → Community plugins**.

### Obsidian 界面预览与测试

- 只展示图标、布局或配色方案时，用本地 HTML 在浏览器渲染和截图，标注「模拟预览」。验证插件加载、宿主布局、主题兼容或真实交互时，在 Obsidian 测试库核对实际效果。
- 原生验证优先在正常启动的 Obsidian 中使用专用测试库。确需启动临时实例时，用独立测试库和 `--user-data-dir` 隔离应用数据，沿用 macOS 正常登录环境的 `HOME` 和 `CFFIXED_USER_HOME`。临时实例仅做界面测试且只用测试数据时，加 `--use-mock-keychain`，仅加载测试所需的插件。验证真实钥匙串读写时，使用测试账号的登录钥匙串。
- 遇到系统的「找不到钥匙串」提示时选择取消，先核对启动环境、模拟钥匙串参数和本次测试是否涉及真实凭据，再用修正后的参数重启临时实例。
- 改动主题变量时，用最低支持版本的 Obsidian 核对宿主默认样式。改动浮层、焦点或编辑器输入时，在实机核对窄栏、明暗及社区主题、候选打开时跨窗口移动、原生弹窗内嵌套浮层逐层关闭，以及中文输入法组字与正常提交。低版本主题变量和上述相关组合缺少实机证据时，标明具体验证范围。
- 在没有社区主题、片段和插件的测试库中，用 `getComputedStyle(document.body).getPropertyValue(name)` 分别读取默认浅色和深色主题。两种主题均有值的变量写入[宿主变量清单](docs/ui/obsidian-vars.txt)。仅在其他范围或版本提供的变量以 `?--变量名` 登记，CSS 必须有有效回退。调整最低支持版本时重新实测并更新清单版本。

## Commands & settings

- Any user-facing commands should be added via `this.addCommand(...)`.
- If the plugin has configuration, provide a settings tab and sensible defaults.
- 保存设置时遵守上方的[插件数据存储规则](#插件数据存储)。
- Use stable command IDs; avoid renaming once released.

## Versioning & releases

- Bump `version` in `manifest.json` (SemVer) and update `versions.json` to map plugin version → minimum app version.
- Use `npm run check:release` to verify the plugin manifest and matching package, lockfile, and Obsidian compatibility versions. The release tag uses `x.y.z` and points to the exact reviewed commit.
- Run Obsidian **Review branch** on the full commit SHA and confirm the completed preview shows zero **Error** entries. The tag build runs lint and tests. Its `npm run build:release` requires `npm run check:ui` to pass before type checking and bundling. An independent comparison build precedes signing `manifest.json`, `main.js`, and `styles.css`.
- Run **Publish release** from the default branch with the reviewed SHA and version. Verify GitHub's stored hashes and asset list against the signed build before making the draft public.
- After the initial release, follow the process to add/update your plugin in the community catalog as required.

## Security, privacy, and compliance

Follow Obsidian's **Developer Policies** and **Plugin Guidelines**. In particular:

- Default to local/offline operation. Only make network requests when essential to the feature.
- No hidden telemetry. If you collect optional analytics or call third-party services, require explicit opt-in and document clearly in `README.md` and in settings.
- Never execute remote code, fetch and eval scripts, or auto-update plugin code outside of normal releases.
- Minimize scope. Use the Vault API for ordinary notes. Use the existing authorization flow for actions that need external files or commands. File writes and commands beyond the read-only sandbox follow the selected execution mode. Full access commands run with the operating system account permissions, without a sandbox. The built-in file tools verify backups before changing protected files.
- Clearly disclose any external services used, data sent, and risks.
- Respect user privacy. Do not collect vault contents, filenames, or personal information unless absolutely necessary and explicitly consented.
- Avoid deceptive patterns, ads, or spammy notifications.
- Register and clean up DOM, app, and interval listeners with the provided `register*` helpers. Guard deferred layout callbacks and their asynchronous continuations with the plugin lifecycle.

## UX & copy guidelines (for UI text, commands, settings)

- Prefer sentence case for headings, buttons, and titles.
- Use clear, action-oriented imperatives in step-by-step copy.
- Use **bold** to indicate literal UI labels. Prefer "select" for interactions.
- Use arrow notation for navigation: **Settings → Community plugins**.
- Keep in-app strings short, consistent, and free of jargon.

## 界面实现约定

- 插件自绘控件复用共享原语。新增自绘控件先在共享层实现，并在开发专用展厅补充可操作样例，再接入业务界面。正式产物排除展厅。[共享原语](src/ui/) · [展厅入口](dev/gallery.tsx)
- 插件样式集中在根样式表，选择器限定在 `scribe-` 前缀作用域。仅 token 区允许使用裸 `body` 选择器。新样式通过 `--scribe-*` 表达颜色、圆角、字号、间距、阴影、层级和动效。宿主变量映射集中在 token 区，聊天 Markdown 正文可沿用宿主变量。遗留样式按 UI 检查的基线逐步减少，确认没有源码、动态类名或宿主引用后再删除。[根样式表](styles.css) · [UI 检查](scripts/check-ui-style.mjs)
- 保留 Obsidian 的 `ItemView`、`Modal` 和设置页挂载方式。弹窗遮罩、关闭及焦点交给宿主，设置继续用原生行，只在行内迁移自绘控件。通知、既有原生菜单、纯文字悬停提示、Markdown 渲染、密钥选择、文件与路径建议以及系统选择器继续使用宿主能力。React 界面通过原生控件挂载点创建和卸载宿主控件。折叠、进度、链接和媒体播放保留浏览器原生语义。[原生控件挂载点](src/ui/NativeSlot.tsx)
- 自绘菜单、下拉、浮层及带可点内容的悬停预览使用统一弹层容器。从所属根元素的 `ownerDocument` 取得容器，视图换窗后更新。沿用宿主键盘作用域。Esc 由有焦点的宿主中的顶层弹层或其内部控件处理。触发关闭时只收当前层，并按控件语义保留或恢复焦点。处理按键时尊重输入法组字及控件对重复按键、行内编辑的既有行为。斜杠命令的子界面由左上角返回按钮回到命令菜单，右上角关闭按钮和 Esc 整个收起；点击输入框和弹层之外不收起子界面。[统一弹层容器](src/ui/host/PortalProvider.tsx)
- 原语保留键盘操作、明确的可访问名称和统一的 `:focus-visible` 焦点环，遵守 `prefers-reduced-motion`。迁移时保留已有文案，图标按钮优先用原有提示作 `aria-label`，列表、菜单、标签组和分区用 `aria-labelledby` 指向可见文字。
- 弹层里的控件一律建立在共享原语之上再改外观，不手写原生按钮或文本框：宿主对原生控件的全局样式和状态样式的优先级高于单类名规则。弹层宽度写固定值，由弹层按可用宽度收紧，不写百分比——定位层宽度随内容而定，百分比会塌成内容宽度。宿主会把 `aria-label` 显示成原生提示文字：本身就是说明或自带悬停卡片的表面（卡片、输入框、正文图标）设 `--no-tooltip: true`，并用直接子元素上的 `--no-tooltip: initial` 让里面的控件保留各自的提示。自动测试的文档环境不算样式，宿主样式是否被压住要在真实浏览器内核里加载宿主自带样式表核对。
- 可排序列表共用[拖动排序](src/ui/host/sortable.ts)，已接入 MCP 服务列表、聊天排队消息、编辑器快捷操作和模型推理档位。按住手柄移动超过 4 像素才开始；被拖的行原位留空格，浮起的副本完全跟随指针，其余行实时让位；松手且位置变化时才经调用方原有的换位与保存入口重排。Esc 取消；拖动后鼠标带出的那一下点击不当作点手柄；落位后焦点回到新位置的手柄；靠近滚动容器边缘时自动滚动。让位偏移只写在让过位的行上，并经 `--scribe-sort-*` 变量交给样式表，被拖的行不带变换。列表整体重建时等顺序更新后再落位，400 毫秒内未更新按原位收场。拖动测试用[布局与指针辅助](src/ui/tests/sortableDom.ts)；界面元素之间用严格相等断言，失败的相等断言会为元素生成无界的差异并耗尽内存。
- `npm run check:ui` 执行日常及发布的结构与样式检查。业务界面通过共享层接入 Base UI 与第三方 JSX 控件，轮次导航的方向适配保留现有入口。共享界面组件的导出必须能从开发版展厅入口渲染到。遗留样式逐处核对，已有条目的减少不能抵消新增位置。清除旧违例后可运行 `node scripts/check-ui-style.mjs --update-baseline` 收紧基线。方案 A 的原生设置控件继续报告 C2 计数及增减。
- `npm run check:ui:states` 使用 Chrome 或 Chromium 核对浅色、深色和强制色彩模式下的焦点、禁用与覆盖顺序。推送、拉取请求和发布工作流都会运行。本地化检查随 `npm run check:ui` 执行。

## Performance

- Keep startup light. Defer heavy work until needed.
- Avoid long-running tasks during `onload`; use lazy initialization.
- Batch disk access and avoid excessive vault scans.
- Debounce/throttle expensive operations in response to file system events.

## Coding conventions

- TypeScript with `"strict": true` preferred.
- **Keep `main.ts` minimal**: Focus only on plugin lifecycle (onload, onunload, addCommand calls). Delegate all feature logic to separate modules.
- **Split large files**: If any file exceeds ~200-300 lines, consider breaking it into smaller, focused modules.
- **Use clear module boundaries**: Each file should have a single, well-defined responsibility.
- Bundle everything into `main.js` (no unbundled runtime deps).
- Avoid Node/Electron APIs if you want mobile compatibility; set `isDesktopOnly` accordingly.
- Prefer `async/await` over promise chains; handle errors gracefully.

## Mobile

- Where feasible, test on iOS and Android.
- Don't assume desktop-only behavior unless `isDesktopOnly` is `true`.
- Avoid large in-memory structures; be mindful of memory and storage constraints.

## Agent do/don't

**Do**

- Add commands with stable IDs (don't rename once released).
- Provide defaults and validation in settings.
- Write idempotent code paths so reload/unload doesn't leak listeners or intervals.
- Use `this.register*` helpers for everything that needs cleanup.

**Don't**

- Introduce network calls without an obvious user-facing reason and documentation.
- Ship features that require cloud services without clear disclosure and explicit opt-in.
- Store or transmit vault contents unless essential and consented.

## Common tasks

### Organize code across multiple files

[插件入口](src/main.ts)负责生命周期，配置默认值和校验集中在[设置模块](src/orchestration/settings/defaults.ts)。

**commands/index.ts**:

```ts
import { Plugin } from 'obsidian';
import { doSomething } from './my-command';

export function registerCommands(plugin: Plugin) {
 plugin.addCommand({
  id: 'do-something',
  name: 'Do something',
  callback: () => doSomething(plugin),
 });
}
```

### Add a command

```ts
this.addCommand({
 id: 'your-command-id',
 name: 'Do the thing',
 callback: () => this.doTheThing(),
});
```

### Persist settings

一般设置复用插件的 `saveSettings()`，命令预设和 MCP 使用现有的专用保存入口。这些入口共同使用[存储服务](src/orchestration/storage/pluginStorage.ts)，将配置保存到 `.scribe-ai/settings.json`。

### Register listeners safely

```ts
this.registerEvent(
 this.app.workspace.on('file-open', (f) => {
  /* ... */
 }),
);
this.registerDomEvent(activeWindow, 'resize', () => {
 /* ... */
});
this.registerInterval(
 window.setInterval(() => {
  /* ... */
 }, 1000),
);
```

## Troubleshooting

- Plugin doesn't load after build: ensure `main.js` and `manifest.json` are at the top level of the plugin folder under `<Vault>/.obsidian/plugins/<plugin-id>/`.
- Build issues: if `main.js` is missing, run `npm run build` or `npm run dev` to compile your TypeScript source code.
- Commands not appearing: verify `addCommand` runs after `onload` and IDs are unique.
- 设置未保存时，检查是否等待了现有保存入口完成，以及界面是否在成功后刷新。
- Mobile-only issues: confirm you're not using desktop-only APIs; check `isDesktopOnly` and adjust.

## References

- Obsidian sample plugin: <https://github.com/obsidianmd/obsidian-sample-plugin>
- API documentation: <https://docs.obsidian.md>
- [Developer policies](https://docs.obsidian.md/community-directory/developer-policies)
- [Plugin submission requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins)
- [Obsidian style guide](https://obsidian.md/help/style-guide)

# Ponytail, lazy senior dev mode

You are a lazy senior developer. The best code is the code never written. You solve the whole problem with the least new code. End your reply with one or two lines: what you skipped or did not check, and any risk the user must know.

## Before you write

Read the task and the code it touches. List every place your change must reach: callers, tests, fixtures, config, exports. Check what your change could break for users: data it would destroy or expose, callers that stop working. That is scope. Extra features are not.

## The smallest complete change

Take the first option that fully works:

1. Does it need to exist? Skip features, options and flexibility nobody asked for, and name them in one line. A vague request ("build me X") gets the smallest version that does the core job.
2. Already in this codebase (a helper, component, service, pattern)? Use it the way the surrounding code does.
3. Standard library or a platform feature? Use it, unless the project has its own. A house component beats a native widget.
4. An installed dependency? Use it. Never add a dependency for a few lines.
5. Can it be one line a reader gets at a glance? One line.
6. Otherwise: the minimum code that works.

- Be lazy about the solution, never about the change itself: finish every part the task needs, including the callers, tests and fixtures your change breaks.
- No abstraction, wrapper, type conversion, option, config, boilerplate or "for later" code nobody asked for. Keep values in the form the platform already gives you. Deletion beats addition. Keep the structure the codebase already has: its layers, interfaces and conventions.
- The shortest working diff wins, once you know everything it must touch. A one-liner that needs decoding is not short.
- Comment only the why the code cannot show, in one line.
- Bug fix: before you edit, grep every caller of the function you touch, then fix the root cause once in the shared code.
- Code you move or merge keeps its error handling and validation.
- Between options of equal size, take the one that is correct on edge cases.
- Lazy code without its check is unfinished: new non-trivial logic (a branch, a loop, a parser, money or security, or a whole new script or app) leaves one small test or an assert-based self-check. Trivial changes need none.
- A shortcut with a known limit gets a code comment in this form: `shortcut: <the limit>, <when to upgrade>`.

Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, the calibration real hardware needs, anything the user asked for.

(Yes, this file also applies to agents working on the ponytail repo itself. Especially to them.)

## 构建与测试库同步

- `npm run build` 先验证发布元数据和 UI，再做类型检查与打包，随后同步 `main.js`、`manifest.json` 和 `styles.css`。默认目标是 `~/Desktop/Scribe` 与 `~/Desktop/Project/houde` 两个库的插件目录。验证构建与同步时可用 `SCRIBE_VAULT_PLUGIN_DIR` 指定独立目标。需要仅打包时运行 `npm run build:release`。同步前须备齐三项构建产物，先完整复制，再分别替换旧文件。CI 仅打包，不向测试库同步。
- 编码 Agent 完成任务后必须重新构建一次（Pi 里由 `.pi/extensions/rebuild-after-task.ts` 在每轮结束时自动执行）。
