# Wiki 第二轮修复与验收

[32 项合并验收](./wiki-followup-acceptance.md) · [综合下降原因与独立复验](./wiki-followup-study.md) · [实测开销](./wiki-followup-performance.md) · [首轮 W01–W32](./wiki-repair-results.md) · [逐项条件](./wiki-repair-acceptance.md) · [复跑工具](../../scripts/wiki-repair/followup/) · [本轮证据](./wiki-followup/)

**两轮合计 31 项通过，W30 部分通过。** 首轮留下的 14 项中 13 项完成。W30 已完成六组对照、误差定位和独立新题，尚缺第二人对有争议的语义作独立判读。自动邻页扩展和自动选择用途保持关闭。[开发库同步与发布判断](#result)。

2026-12-31 从开发分支 `1371c072` 的未提交工作树继续。以实际构建标识 `86e70635fc092d61` 冻结首轮末状态，核对副本一致，保留原 18 项通过和 14 项部分通过的历史记录。下表按首轮未尽条件分流，最终结论以本页复验为准。共同环境为 macOS arm64、Node 24.16.0、临时双库、虚构材料。本机生成用 LM Studio 的 qwen/qwen3.8-27b，实验实例仅监听本机请求，未使用用户资料或云端计费服务。

| 编号 | 主要原因 | 开始时的实际表现与本轮要检验的风险 |
|---|---|---|
| W07 | 证据 | 三种晚到回复只联合验证了换用途，需叠加新版、撤页、核验规则、执行权 |
| W10 | 证据 | 3 页只联合验证更正、撤回，另有 4 → 3 到期。需看三页的旧回执与管理入口 |
| W15 | 两者 | 合并会转移热度，预览签名没有覆盖热度及人工保护状态。需测多次合并、冲突和旧号 |
| W20 | 证据 | 开场临界已有记录。动态条数与词元、发送计热和重放需合账 |
| W21 | 两者 | 已测部分入口。原文和搜索记录未区分相同片段的再次批准 |
| W24 | 两者 | 仅修复明确别名，缺跨页问题合并、具体精简建议和人工保护反例 |
| W25 | 证据 | 编写已有强制退出实验，其余请求需分类型检验派发、恢复与用量 |
| W26 | 证据 | 历史批次已能追踪，需闭合查询、选批、取消、重复来源和解决项 |
| W27 | 两者 | 本批核对只能本地比对，获准文档也不能用原文工具定位 |
| W28 | 两者 | 暂停恢复 2 → 1 → 2，未查同一内容重授后的旧查询、清除及缓存 |
| W29 | 证据 | 七种用途同题 7/7，缺逐一续读、同位置和未命中的分开验证 |
| W30 | 两者 | 综合组自主路径 3/60，仅搜索 8/60，原实验仅能选一次。逐字有答案也缺原件 |
| W31 | 证据 | 每个图 100 条可达，仅单轮初建，真实回答的耗时和用量未并入 |
| W32 | 证据 | 真实宿主已有服务级验证，需联动界面、工具、模型与重启 |

## 综合下降的定位与独立实验

1. 用 `node scripts/wiki-repair/followup/diagnose.cjs` 重读[首轮问答](./wiki-repair/study/)和[诊断统计](./wiki-followup/diagnosis.json)。旧自主选择中仅搜索 60 次都取齐，主动主题 9 次，允许扩展后 15 次。综合组 51 次只选第一张主题。旧实验只接受一轮查询计划，没有根据返回的缺项再查的机会。允许扩展相对主动组增加 6 次取齐和 3 次严格正确。不能把与仅搜索的差距全部归给扩展。
2. 加参数 `live`，用旧跨材料题做[120 次本机对照](./wiki-followup/old-factor.ndjson)。仅加逐问核对指令，20 题选择完整搜索从 3 次到 20 次。仅给部分材料时严格值仍为 1/20。给齐材料后同时含两值从 3 到 10，严格值从 3 到 6。这一诊断只比较选项与答案值，不代替引文评分。
3. 真实查询工具更新为 2.5.0，提示逐问核对，缺项继续查，逐字从当前来源读回。原文受本轮许可、接收方、文件和记录身份约束。加入授权代次，表示同一内容再次获准也必须重新查询。修改后首轮专项 [127 项通过](./wiki-followup/pre-wiki.log)。
4. [开发样本](./wiki-followup/study/estimate.log) 24 次作答、42 次模型请求、0 失败。按此估算正式约 7560 次请求。先导发现模型直接抄摘要，在正式协议明确用原文工具。正式上限 14000 次，仅固定本机接收方，失败至少 10 次且超过 5% 或接收方变化中止。冻结[120 道新题与参数](./wiki-followup/study/freeze.json)、[脚本散列](./wiki-followup/study/protocol.sha256)及[作答构建](./wiki-followup/study/build.txt)。每题六组、每组固定与自主各三次，分母 4320。种子 321790，按项目配对、题类等权重采样一万次。六用途按六次比较校正。各次重建隔离库，只有整理阶段使用受控摘录，模型看不到评分材料。固定先搜完整问题，逐字优先核对首条，再按标题读页。自主每轮可重写查询、看主题、续读、核原件或作答。实际开场、工具查询、签发和派发前重验取自相应产品，向模型展示短编号，原始映射保留。每次不超过三次工具、五条去重材料、累计输入 6600 和输出 384 词元，90 秒。此协议与原生工具会话分别验收。
## 并发、合并及跨页维护

[专项测试源码](../../src/orchestration/memoryV2/tests/wikiFollowup.test.ts)。以下各批在当前工作树依次执行 `node scripts/test-bundle.mjs wiki`，模拟回复只验证控制逻辑，真实模型另列。

- W15　[128 项](./wiki-followup/graph.log)。确认前新增另一任务、或改动目标人工标题均使原预览失效。相同任务在两页只计一次，冲突的两个预算各保留依据。三页两次合并后两个旧编号均直接指向最终页，旧凭据过期。预览与提交影响逐项相同，撤销后恢复人工标题及两次使用，独立页仍为一次。变更摘要与界面增加手工归属、受保护标题、冲突、任务计数及一并改指的旧编号。结合首轮拆分、无关修订、关系、拒绝及撤页，专项通过。
- W07　[141 项](./wiki-followup/revision.log)。原实现以材料和主题版本防止覆盖，不能识别版本未变、另一窗口已登记核验的情况。增加核验记录及文档代次比较，覆盖恢复、派发与提交。12 种组合通过。隔离第二连接分别注入新核验策略、新版登记、撤页登记或失权，延迟成功、空页、超时。每次只发一次，新登记及两个待办截止号均保留，旧任务未记成功。同批空页两次要求只发一次，旧核验规则换回现行再发一次。此项是故障注入，双进程真实编写另见恢复演练。
- W24　[143 项](./wiki-followup/organize.log)。三个待核问题按同一字段及有效提问证据版本归成两组，管理界面标明共同核对入口，不共享授权或推断答案。分拆排除了附加引用。两页已有明确层级时仅建议撤去多余的自动相关链接，确认前不会操作。驳回后同版不再提，依据变化时可重新提，移除前后均保留雨天例外及独有材料，手工链接不参与精简。所有持久建议按两端现行依据、标题和保护状态筛选。归组限可证明的同一问题，措辞相似而依据不同的材料分别核对。
## 共享依据、权限与文档

复跑 `node scripts/test-bundle.mjs wiki`，[两处界面与业务测试 174 项通过](./wiki-followup/both1.log)。前后对照用同一组隔离测试，快速单文件命令见复跑索引。两处管理页指开场目录、整理与历史中的主题页。界面检查使用 DOM 事件，未混入实际宿主计数。

- W10　[到期延后及文档编辑反例](./wiki-followup/shared1.log)显示，漏通知后发现到期会从发现时重新等十分钟。改用实际生效或截止时刻。[五种变化](./wiki-followup/shared2.log)逐页签发后再禁止来源、到期、停用、遗忘或更正。三张旧回执及动态恢复都不含旧内容。前四种各页 4 → 3 → 4，更正为 4 → 4 → 5。新增成员后每次三页均重建。两处管理页实测撤去共享来源后各能打开三页、每页三条。首轮唯一原件与漏通知场景保留。
- W21　[原先的子代理入口](./wiki-followup/permissions4.log)单独建立授权时，未携带上级仍可取得查询资格。现校验启用状态、亲代、任务、会话及工作区，恢复时再检查。[16 种入口](./wiki-followup/permissions5.log)中主任务十种投影，侧聊及许可子代理各七种，其他入口无主动查询。换接收方与关闭后均无越界投影。前三次夹具修正涉及模拟授权、目标版本及虚拟时钟，不作产品失败计数。
- W21、W28　[查询与签发之间重新批准的反例](./wiki-followup/late-issue-before.log)说明，只以签发时的版本为准可能复用旧原文。现在查询时即绑定来源许可，签发、投影和恢复均校验，原件读取也核对当前索引的行身份。[重授及向量清除](./wiki-followup/doc4.log)实测从一条独立向量开始，授权、换模型、重新许可、撤权、再许可、清除依次为 1 → 2 → 1 → 2 → 1 → 2 → 1。清除带无正文持久标记，模拟文件占用后重启补清，包含插件临时文件。首次向量夹具含敏感词，被系统过滤，改用虚构花束后复验。用户自行保存的外部备份不在插件控制范围。
- W27　原先只有本地比对，且普通编辑可覆盖保留的原句。现在本地预览和逐行比较零请求。新增模型核对，先列本批内容、匿名定位、模型、地址和预算，经一次确认才发送。许可五分钟，最长等待九十秒，单次请求最多 24576 字节，输出上限 1024 词元。只接受逐字一致的行号，不入历史与待办。实测两份同位置资料取消零次、确认一次，第二次派发、换接收方、超限、已过期、末条变化均拒绝，65 张表无核对正文。保留行不能直接改写、取代、借用来源或升级为铁律，可停用、遗忘和清除。只有另选了本机向量许可才可用相应模型及维度生成，换模型需重批。
## 预算、上下级权限、补缺及用途

- W20　[四个开销边界](./wiki-followup/quotas1.log)。按实际转义与包装计量，799、800 词元各保留三条，801 词元保留两条共 577。五条只用 413 词元，按条数保留三条 264 词元，两条报告超数。派发前恢复的顺序与版本一致。首轮开场边界保持。用 `node scripts/test-bundle.mjs wiki` 的[真实会话与受控传输](./wiki-followup/delivery2.log)检查八种情形。目录导航只计索引本身，打开共享页甲、乙、甲后两页各一次，未打开的第三页零次。缩小整包容量、取消及派发前失败均为零次。动态直接命中 114 词元，重试两次及派发后结果未知均只计一次。首测只数了普通文本，修正为读取实际序列化参考块及整包，数值是估算，未作服务端账单。
- W21　同一组[权限补测](./wiki-followup/quotas1.log)覆盖错上级、错任务、错会话、跨区、查询与签发间撤去上级读权。跨区只读管理能浏览，不能安排整理或授权资料，不增加热度。
- W26　[跨批次分叉](./wiki-followup/archive2.log)原能入队两次并发送两次。按原始谱系、任务、版本、工作区合并后，[新实验](./wiki-followup/archive5.log)普通原话能命中周五，未自动提炼。选中三个会话，跳过一份分叉和一份排除，收窄到 6 月 11 日。取消的凭据不可重放。另批再选同源副本新增零次，合计一个任务、一次提炼、一个独立来源。第一轮发现补充材料仍待核，第二轮核实后销项。解决项、提炼记录与授权源可按编号反查。遗忘后重开，分叉也不能再次提炼。早期夹具默认结束时间为纪元起点，正式夹具用 2026 年 6 月。新建与改写仍需现有冲突核对。[189 项](./wiki-followup/archiveUI2.log)中实际操作了管理组件，选择日期、取消、重新预览、再次确认，转到答案后反查问题与批次。首次组件脚本误选了两处同名计数，改为定位明细标题。
- W29　[逐用途七组](./wiki-followup/purpose1.log)使用同一组四条事实和两份同位置文档。先切换阅读用途，旧段失效、原修订号不动。主动发起重建，在派发前中断一次，原用途仍可读。手工重试后七组均保存指定策略，逐一打开六段、两个不同的原文位置和无关查询，全部得到四项准确状态和空结果。编写器受控，不能据此推断真实问答收益。
## 恢复、计次和传输明细

- W20　进一步核对持久记录时，[首条任务腾出空间导致的裁剪](./wiki-followup/delivery3.log)原来实际没有送出动态内容，记录却显示裁掉零条。此前只统计最终组装时拿掉的条目。现在以两次裁剪之前的准备快照为准。[修后 196 项通过](./wiki-followup/delivery4.log)，同一窄窗口实际裁掉动态三条、目录 29 条。索引首段两条关系、零成员，只计一次导航。甲、乙、甲的工具回执为 454、677、454 字节，分别估算 243、355、243 词元。四次派发对照每次累计可见回执，按任务只给甲和乙各记一次。计数随凭据重验，历史界面只有当前授权仍然成立才显示。七种用途分六段，逐组加总为四个断言、四个状态标签、两个原文位置。
- W25　[首次注入](./wiki-followup/recovery1.ndjson)及[失败明细](./wiki-followup/recovery1.log)。提炼派发超时仍可重试，独立复核预留后未发却无法续办，单包补缺没有可恢复点。显式重建和自动索引可能重复计算，任务登记前崩溃会再做已完成的本机计算。调整为提炼同样拦截结果不明的派发。独立复核按条记录核验进度，单包提交前也保存受依赖约束的不可读草稿。编写、复核、补缺单独标记请求身份；本机计算另记投入次数与输入行数，已替换的索引以同任务标识、当前许可和内容版本核实。
- `node scripts/wiki-repair/followup/recover.cjs` [32 组逐次结果](./wiki-followup/recovery4.ndjson)。真实子进程退出，受控传输与向量。提炼 8、独立复核 9、追加补缺 9、本机索引 6。每类含另一进程在租期后争抢，无并行取材发送。提炼写记录与确认点同事务。复核开始前退出，原编写一次，预留释放一次，只补复核一次。已确认的两项证明均保留。发出后中止、超时、收到但未持久确认均不盲重发。取消后不重试。四类均无遗留正文草稿。本机计算中途退出，重启重算未发布的一次，账内两次；原子替换后退出只计算一次，无网络发送。[原编写 17 种退出](./wiki-followup/restart2.ndjson)及[执行权](./wiki-followup/executor.log)分别复跑 `node scripts/wiki-repair/restart.mjs`、`node scripts/wiki-repair/executor.mjs`。均退出 0。计数指受控发送边界，未将它们折算收费。
## 第二次全量回归和宿主联调

- 最初的 [npm test](./wiki-followup/full1.log) 脚本 83 项通过。产品 3956 项，3949 通过，2 失败，5 跳过。子任务测试缺少生产路径携带的父会话、任务和权限编号。保留授权与无授权两组断言，[8 项复测通过](./wiki-followup/s3QuickSelection.log)。后台协议常量停在 2.10.0，与已经更新的整体规范不一致。对齐 2.11.0 后[4 项复测通过](./wiki-followup/s5Fix2Contract.log)。[离线提示词](./wiki-followup/prompt8.log)、[静态](./wiki-followup/lint8.log)、[文档测试](./wiki-followup/docs8.log)、[文档验证](./wiki-followup/verify8.log)与[构建](./wiki-followup/build8.log)完成，后续代码仍需复验。
- W26、W32　隔离宿主使用两个实际管理入口。先在[无网试跑](./wiki-followup/host03.ndjson)确认前三步，第四步选日、取消、重新批准、排除会话与同源分叉。应用出现一个可追踪性问题。历史任务已成功应用一条材料，数据库将其登记为待裁决冲突，界面既无答案也无可检查的记录。[回归反例](./wiki-followup/links-before.log)和[修复后](./wiki-followup/links-after.log)。增加单独的冲突跳转，只允许管理入口查看同工作区、同写入版本、原话仍获准的直接材料。封锁来源后跳转消失，冲突不能算作答案、加入正文或供任务读取。初次演练只核对前四步，控制脚本随后增加跨重启的后半段，不能将前四步结果算作全程通过。
- W31　[八种形状试跑](./wiki-followup/load-pilot.ndjson)后用 `node scripts/wiki-repair/followup/load.cjs bench` 做[三次独立建库初测](./wiki-followup/load1.ndjson)。共 4752 次查询，模型和全量回归并行，稳定期稀疏、中心、共享、冷页和失效图直接查找第 95 百分位分别上升 13.2%、19.7%、11.2%、14.0% 和 12.5%。在数据库连接内复用成员、证明、来源和检索的预编译语句，每次仍核对现行授权和版本。旧结构未建资料许可表时跳过新表读取。第二轮及独占测量另列。


- W10、W26、W32　[第七次宿主试跑](./wiki-followup/host07.ndjson)中已完成冲突反查。第五步选择资料并确认用途后，主题选择偶发回跳。[手动刷新复现](./wiki-followup/refresh-before.log)表明，刷新会卸载正在阅读的页，导致列表默认选到第一项。只保留所选编号，正文、按钮及许可从新列表获取。[修后 196 项通过](./wiki-followup/refresh-after.log)。两处各选三页，逐页刷新后仍为选定的三条。禁用权限后不保留旧内容。
- W32　`node scripts/wiki-repair/host.mjs dry` [完整八步](./wiki-followup/host08.ndjson)。Obsidian 1.16.2，Electron 45.3.4，加载 [build10](./wiki-followup/build10.log)，主程序 SHA-256 前 16 位 `669321dd3206b0fc`。隔离目录，虚拟推进时钟，宿主 DOM 点击 96 个操作，两处管理页共核对 44 个页面，逐页真实查询、签发及派发前投影。首轮更正前后两次保存双库完整性和摘要。第二个实际窗口从详情编辑客户规则，旧请求晚到，旧编号与段均不可重用，内部规则和交付修订仍在。暂停、恢复、同条确认和撤权，文件计数 1 → 0 → 1 → 1 → 0，原件保留。第三次启动重播过期凭据，两组快照序号均已前进，拒绝回退。编写、提炼及向量回复受控，关闭临时核对后结果消失。
- W20、W29　`SCRIBE_AGENT_ONLY=1 SCRIBE_WIKI_MATRIX=1 node scripts/test-bundle.mjs wiki-live` [原生会话受控试跑](./wiki-followup/matrix3.log)。七用途各五个会话，各取六条记录，连续三段只计一次使用。按两份资料各自引用读到两个原句，历史排除会话没有传入，自然未命中为空。另用两个固定动作打开当前主题和一层实际依赖，最后核实两页各计一次，第三页未计。初测读计数时误用任务原号，改为按库内实际摘要查询并增加非零断言。真实传输另设上限 320 次，单次等待 90 秒，请求小于 23500 字节，接收方或模型不一致立即停止，五次非正常结束停跑。
- W31　[复用语句后第二轮](./wiki-followup/load2.json)与[各次读数](./wiki-followup/load2.ndjson)。稳定期混合直接查找为 9.179 → 9.543 毫秒，增幅 3.97%。中心页单项增幅仍有 11.62%。此时独立问答仍在运行，最终结论使用单独的测量。


- W32　[结构 8 在旧任务恢复时发生异常](./wiki-followup/resume-before.ndjson)。首次可写操作前，普通搜索回执也会去查新结构的资料许可表。修复后只为资料记录核对代次，旧库没有该表时不能据此使用资料向量。[新构建](./wiki-followup/build11.log)主程序文件散列前 16 位为 `304dd43577305eed`。[十八步复验](./wiki-followup/resume-after.ndjson)覆盖结构 7 和 8，使用 `node scripts/wiki-repair/host.mjs 8 7`。旧任务在保持原结构的只读状态下可搜索原记录。开放写入后升级为 9。无变更副本成对回退并用旧插件重开，两份新增了业务记录的库均拒绝回退。旧插件不能写入新结构。复跑中强制核对旧任务结果和成员数。
- 再次执行 `npm test`，[回归记录](./wiki-followup/full2.log)中产品 3956 项，3951 通过，5 项条件跳过，失败 0。另有[专项 196 项](./wiki-followup/guard-wiki.log)及[单主题规模](./wiki-followup/bench11.log)。
 
## 传输前的再次授权

- W21　原先的预检与网络发送之间会完成目的地登记、协议适配及请求记录。在这段时间改变权限，[七个反例](./wiki-followup/last-wire-confirm.log)中虚构旧资料均能到达受控接收端，没有网络外发。首试文档用错接收方指纹，修正后同样复现。新版在传输器拿到最终请求时，使用本次已确认的完整地址、当前权限、动态与常驻内容、工具编号及正文再查一遍。没有重新批准的旧版、动态召回、已撤文档及历史、异地请求、被改写的回执均中止。[复测 16 项](./wiki-followup/last-wire-final.log)中七次拦截、旧材料传输零次，正常请求成功两次。持续错误的地址终止任务。已撤权的场景可重组安全请求。篡改场景允许恢复当前获准原文，禁止附加的文字，首次复测把两者都视为泄露，修正了计数口径。
- W21　[会话联测 23 项](./wiki-followup/entry03.log)复跑完整提交、模型选择、调用执行、回执重建和传输前确认，响应端为受控测试端。主任务 7 个回执，侧聊和显式授权的子任务各 5 个，覆盖详情、续读、反向链接、索引及搜索，仅主任务额外查历史及文档原句。普通对话及笔记对话只暴露原有写入工具，无工作区目录。笔记对话附带一份可核实文件。计划仅能用准备好的当前范围内容。未获授权的子任务无记忆工具、目录或本对话材料。两次夹具问题分别为本对话记忆被建在工作区以及无完整文件信息的模拟对象导致附件正文未加载，修正范围后直接用隔离库文件。[Wiki 专项 211 项通过](./wiki-followup/all-entry.log)。
- W29、W32　[宿主七用途预演](./wiki-followup/layouts01.ndjson)用 `node scripts/wiki-repair/host.mjs panels` 交替从两个入口切换布局、逐个预览、确认、手动重建，每个入口都核实当前和上次编写用途及四项事实。另在[八步预演](./wiki-followup/host09.ndjson)中增加每步的后续问题和已确认回执摘要。两项都未使用真实模型。[构建 12](./wiki-followup/build12.log)标识 `1c60c439d12d79f3` 已带最终传输检查。构建后包装脚本用了 zsh 的只读变量，独立重跑检查，最终以完整记录为准。

## 固定评测和候选版本核对

- `npm test` [第 3 次](./wiki-followup/full3.log)脚本 83 项通过，产品 3971 项，3966 通过、5 项跳过、失败 0。包括上面的 15 个末端授权和会话用例，未包含随后扩展的界面用例。[首次静态检查](./wiki-followup/lint12.log)有一处多余的非空断言，一处测试直接使用全局网络接口。移除断言，原生工具测试改用项目的 Node 通道并让旧模型测试也经过最终授权。[再次检查](./wiki-followup/lint13.log)、[构建](./wiki-followup/build13.log)、[提示词](./wiki-followup/prompt12.log)、[帮助测试](./wiki-followup/docs12.log)、[文档校验](./wiki-followup/verify12.log)和[脚本检查](./wiki-followup/script13.log)通过。
- W30　答题期间不读取模型答案。用 `node scripts/wiki-repair/followup/equivalence.cjs capture frozen` 在作答源码副本重建。外部依赖路径统一为相对路径后，[两个程序的散列](./wiki-followup/compare-frozen.log)均与正式问答冻结时完全相同。正式答题期间的另一份代码用 `capture current` 重建，执行 `check compare-current`。[冻结代码](./wiki-followup/compare-frozen.ndjson)和[当前代码](./wiki-followup/compare-current.ndjson)各重建 600 个独立库，B、C、D0、D、E 各 120 题。固定生成记录的时钟和序列，保留主题和凭据的独立编号。对齐目录顺序、完整提问的搜索次序、原文、各页内容和关系，[差异 0](./wiki-followup/compare-result.json)。A 固定在 R0，无候选代码。此处只验证可用材料，不能算新增问答，也不能证明每个模型生成的任意查询都无差异。
- 另备[20 道未用于诊断或第一组评测的跨材料题](../../scripts/wiki-repair/followup/paired-cases.txt)。同题分别使用当前查询说明和只删除「有多个问题时」这一行的说明，其他工具、权限、模型相同。每题每组独立重复三次，种子 729694。每轮仅给记忆查询工具、实际开场目录和实际工具回执，不带文件工具、动态召回或运行环境路径，最多三个动作、四次请求，每次 24000 字节以内及 190 输出词元。三轮合并后按项目配对。候选说明与去掉一行的对照均能连续选择和续查。单项上限 500 次，本机锁定，不正常答复累计六次暂停。人工确认过的两张短页由受控摘录生成，十组有真实依赖。两个先导场景的[无网试跑](./wiki-followup/pair-test.log)完成四次会话、十二次调用。

## 管理页在到期时自动重读

- W10　[六组界面测试](./wiki-followup/shared-ui-before.log)中封锁、停用、更正、遗忘及停留在两个入口的到期均能更新。再增加暂停和漏通知，[第八个场景](./wiki-followup/shared-ui-b.log)未收到通知的页面超过六秒仍显示四条。用户不切页时无需等下一次后台工作。两处页面打开后按最近的记录生效或到期时间重新读库，挂载前已过期的成员也触发重查。离开页面取消定时器，数据仍由服务按权限筛选。
- 第一次复验两种更新会先后到达，控件在选择当中刷新。保留先验的到期断言，随后确认显示当前条数的控件已稳定，再逐一点击和刷新。[九个场景](./wiki-followup/shared-ui-e.log)全部通过，增加了历史入口单独漏通知。每张页面从四条变为三条，三份独立材料都保留，更正则仍为四条且只有新客轮。实际构建 `470e9d95fc7a63a6`，[构建日志](./wiki-followup/build14.log)、[Wiki 专项 219 项](./wiki-followup/ready14.log)。

## 拆分的独立来源与管理页复查

- W24　[反例](./wiki-followup/split-before.log)一次整理就把同一子主题提作拆分。现在只看主成员，按来源独立编号核对。连续两次正常整理之间必须保留共同来源，并出现新独立来源。补缺不算新批次，同批重放无效。只留不含标题及原句的来源摘要。提议变更依据按实际涉及的主成员计算，驳回后只给其他成员加一条材料不再提。手工保留的旧名和其他可见页占用的名称及别名均排除。
- 初测用新人工标题创建记录，实际形成了另一页。改用原有对象重新分配主成员后，[复现旧名误提](./wiki-followup/split-complete.log)和[事后出现同名页仍展示](./wiki-followup/split-late.log)。管理页读取时重新核对当前主成员、同范围可见名称。两份同源材料不触发，事后出现同名页立刻退出，无关更新不会撤销人工拒绝。新增第三条独立材料才显示新版本。[六个 W24 用例](./wiki-followup/split-ready.log)和[Wiki 专项 223 项](./wiki-followup/final15.log)通过。两份用户指南同步说明了触发条件。
- [第四次完整回归](./wiki-followup/full4.log)在新增拆分反例前 3974 项通过、5 项跳过。候选标识 `d7bc7dfc84f7f9ac`，[构建日志](./wiki-followup/build15.log)。[上次合并运行](./wiki-followup/host-final-off.ndjson)已过基础与八步演练，最后切换第二种结构时刷新早于选择完成，未取得确认框。探针等界面稳定，只在未出现确认框、原用途未变时重新选择，不重放确认或发送。[单独复跑](./wiki-followup/panels02.ndjson)七组均完成。

## 候选构建的回归

- W32　[第二次连跑](./wiki-followup/host-off15.ndjson)最后一步已成功加入队列，但关闭按钮仍处于忙碌状态，点击未生效。改为同时等入队提示和可点击按钮，确认步骤没有重复。[完整连跑](./wiki-followup/off16.ndjson)退出 0。执行 `node scripts/wiki-repair/host.mjs fresh 8 7 dry panels`，独立配置加载构建 `d7bc7dfc84f7f9ac`，主程序散列前 16 位 `b26f30001edbf64c`。初始关闭，结构 8 和 7 的旧任务均成功只读，进入结构 9 后旧插件拒写。原库无业务变化时成对恢复成功，新建记录后拒绝。八步合计操作 92 次、核对 44 个页面，第二窗口使用自身的管理控件。第 3、6 步的两份快照在更正和撤权后都不可恢复。七种用途另操作 59 次，重读 14 页。此次不向模型发送。
- [第五次完整回归](./wiki-followup/full5.log)脚本 83/83，产品 3983 项中通过 3978 项，0 失败。平台条件跳过 1 项非原生 Bash 边界及 4 项 PowerShell。无 Wiki 跳过。[静态检查](./wiki-followup/lint15.log)、[辅助脚本](./wiki-followup/script15.log)、[单主题规模](./wiki-followup/bench15.log)、[双语帮助 2 项](./wiki-followup/docs15.log)、[文档校验 15 项](./wiki-followup/verify15.log)、[差异格式](./wiki-followup/diff15.log)均通过。[提示词](./wiki-followup/prompt15.log)规范 2.11.0，15 环节、25 段、70 行为及 46 拒绝样例。静态检查保留现有界面规则基线，构建生成主程序约 10.8 MB。
- W30　与正式评测同时运行候选版本 `capture final`。[600 次重新建库](./wiki-followup/compare-final.ndjson)结束后执行 `check compare-final`，已再次核实[差异为零](./wiki-followup/compare-final.json)。另外冻结[原生工具打分和备用独立题](./wiki-followup/extra.sha256)。正式对照、原生工具补充和另备 20 项目共 160 个项目名，去重仍为 160。补充试验各自单列，不计入正式分母。
<a id="replay"></a>

## 复跑和证据索引

**只复算已有答案**可从项目根目录执行 `bash scripts/wiki-repair/followup/verify-offline.sh`。[复算入口](../../scripts/wiki-repair/followup/verify-offline.sh)只把已有材料复制到新建的临时目录，逐项重算并比较原始结果。无模型、宿主和笔记库操作。早期 600 答的评分程序会核对当时的查询说明。用试验期间保留下来的 2.7.0 源码副本还原[2.6.0 的说明](./wiki-followup/confirm/toolContract-2.6.0.ts.txt)，逐字节校验值与[当时冻结的产品值](./wiki-followup/confirm/parameters.json)完全相同。复算入口在独立目录使用这份文件，不回退当前运行代码。它重算已有模型回复和第一遍语义归因，不能补充第二人判断。运行模型和宿主的命令另列。


时间用 UTC，执行方是本轮编程 Agent。受控端表示程序按预设回复测试控制流，真实回答只统计本机服务实际返回的内容。模拟时钟只用于触发授权、整理和失效条件，计时使用实际持续时间。使用项目所需的 Node 及依赖。所有测试从仓库根运行，先为 WORK 建空白临时目录。OLD 指向 R0 时隔离的完整源码与旧插件文件，SEVEN 指向旧结构 7 的独立插件构建。不能指向笔记库、当前构建或上轮输出目录。只读复算可以直接引用本轮证据。

~~~sh
export WORK="$(mktemp -d)"
export MEM="$PWD/src/orchestration/memoryV2" ROOT="$PWD"
export FIX="$PWD/scripts/wiki-repair/followup"
export EV="$PWD/docs/agent-memory-v2/wiki-followup"
node "$FIX/score.cjs" --replay
node "$FIX/equivalence.cjs" check compare-final
node scripts/test-bundle.mjs wiki
node scripts/test-bundle.mjs wiki-benchmark
node_modules/.bin/esbuild "$MEM/tests/wikiFollowup.test.ts" --platform=node --format=cjs --bundle --external:obsidian --external:electron --define:__SCRIBE_BUILD_ID__='"isolated"' --outfile="$WORK/suite.cjs"
node --test "$WORK/suite.cjs"
~~~

同样可打包 [会话测试](../../src/orchestration/memoryV2/tests/wikiDelivery.test.ts) 和[界面测试](../../src/interaction/tests/wikiPanel.test.tsx)，界面加 `--jsx=automatic`。测试名称可用 `node --test --test-name-pattern=W24 "$WORK/suite.cjs"` 筛选。离线故障脚本使用真实独立子进程，中断仅限新建的虚构库。直接运行 `node "$FIX/recover.cjs"`、`node scripts/wiki-repair/restart.mjs` 和 `node scripts/wiki-repair/executor.mjs`。

重跑会写出新证据，先改用新目录。宿主脚本依赖 macOS 的 Obsidian 1.16.2 和临时目录下的 `host-run/node_modules/obsidian-launcher` 3.5.0，独立配置和时钟，不在实际库载入。普通校验用 `npm test`、`npm run lint`、`npm run build`、`node docs/agent-memory-v2/prompts/check.mjs`、`npm --prefix docs/site test`、`node docs/site/verify-docs.mjs`、`git diff --check`。

~~~sh
export EV="$WORK/new"
mkdir -p "$EV/study"
node scripts/wiki-repair/host.mjs fresh 8 7 dry panels
node "$FIX/paired-native.cjs" dry
node "$FIX/paired-score.cjs" dry
SCRIBE_AGENT_ONLY=1 SCRIBE_WIKI_MATRIX=1 node scripts/test-bundle.mjs wiki-live
node "$FIX/load.cjs" bench > "$EV/bench.ndjson"
~~~

以下真实推理需事先在 127.0.0.1 的 1234 端口备妥批准的两个测试实例，标识为 `scribe-wiki-eval` 和 `scribe-wiki-embed`。生成模型和嵌入模型分别为 qwen/qwen3.8-27b 和 text-embedding-bge-small-zh-v1.5。仅在指定端点处理虚构资料。调用有时间和算力开销。正式实验与其他模型组分时执行。下列步骤是复现方法，执行结果仅按各自记录认定。重新打包会纳入后续变更，题目目前已用于本轮，会成为已见过的回归题。

~~~sh
node "$FIX/run.cjs" pilot
node "$FIX/run.cjs" heldout
cp "$WORK/followup/freeze.json" "$EV/study/freeze.json"
node "$FIX/score.cjs"
node "$FIX/score.cjs" --replay
node "$FIX/semantic.cjs" queue
~~~

在查看按组统计之前逐行复核 `queue.ndjson`。在 `$EV/study/review.ndjson` 中按盲号每行填写 ref、accept 与 reason，执行 `node "$FIX/semantic.cjs" report`。同一盲号的文字判定不能随组别或引文改变。额外本机试验的命令如下。

~~~sh
node scripts/wiki-repair/host.mjs mission
node scripts/wiki-repair/host.mjs layouts knowledge
SCRIBE_WIKI_METER=1 node "$FIX/recover.cjs" > "$EV/recovery-live.ndjson" 2> "$EV/recovery-live.log"
node "$FIX/meter.cjs"
node scripts/test-bundle.mjs wiki-live
SCRIBE_WIKI_AGENT=1 SCRIBE_AGENT_ONLY=1 node scripts/test-bundle.mjs wiki-live
SCRIBE_AGENT_ONLY=1 SCRIBE_WIKI_MATRIX=1 SCRIBE_WIKI_MATRIX_LIVE=1 node scripts/test-bundle.mjs wiki-live
node "$FIX/longitudinal.cjs" live > "$EV/long-live.ndjson"
node "$FIX/paired-native.cjs" pilot
node "$FIX/paired-native.cjs" live
node "$FIX/paired-score.cjs" live
node "$FIX/native-lines.cjs" prepare
node "$FIX/native-lines.cjs" dry
node "$FIX/native-lines.cjs" pilot
node "$FIX/native-lines.cjs" live
node "$FIX/native-lines-score.cjs" live
node "$FIX/load.cjs" qa '^sparse$' > "$EV/qa-pilot.ndjson"
node "$FIX/load.cjs" qa > "$EV/qa.ndjson"
node "$FIX/load-report.cjs" "$EV/bench.ndjson" "$EV/qa.ndjson"
~~~

## 正式答卷、定位失败与追加试验

- W30　[4,320 次全部完成](./wiki-followup/study/run.log)，6,814 个本机请求，无请求失败。核对五份[预先固定的程序](./wiki-followup/study/protocol.sha256)后[评分](./wiki-followup/score.log)，[压缩包逐字节复算](./wiki-followup/replay.log)通过。先按盲号复查 24 种争议值，20 种漏掉第二项，一种为等义答值，再打开按组统计。完整记录见[逐题对照](./wiki-followup-study.md)。原程序和构建 `d7bc7dfc84f7f9ac` 还逐组重放了自主查询的词组和固定整问。去重后 924 组搜索，600 个库，[版本间差异 0](./wiki-followup/compare-queries.json)，含[原版](./wiki-followup/compare-frozen-queries.ndjson)和[候选](./wiki-followup/compare-final-queries.ndjson)。复跑在相应源码目录执行 `node "$FIX/equivalence.cjs" capture frozen-queries queries` 或 `capture final-queries queries`，重定向到相应记录，再执行 `check compare-final-queries queries`。
- 综合路径在跨材料题两种条件均与仅搜索持平，分别 60/60。自主综合仍低 4.44 个百分点，差异全在逐字题。打开正确原件少 20 次，原件正确后失分少 4 次，净少 16 次。主题页中首条常是关联说明，回答有时查错原件，或虽找到原句却已用完动作。工具说明 2.6.0 要求逐字引用先搜记录、再按匹配行查原件，保留原句字符及空格。此修复只在真实工具指引和补充实验中使用，未修改原始分数。
- [确认实验配置](./wiki-followup/confirm/parameters.json)及[驱动程序](../../scripts/wiki-repair/followup/confirm.cjs)。主对比是逐字题中 D 增加新指引前后的差，其他比较作探索。每题三遍，只做自主选择，输入、输出、时间、工具、证据上限与首轮新题相同。20 道此前另备的跨材料题防止回退，另有 20 道独立逐字题。五组均用相同产品，B 和 D 各增加一组只去掉新逐字提示的对照。合计 600 次回答，最多 2,400 个请求，种子 402918。旧题[15 次预演](./wiki-followup/confirm-pilot.log)共 46 次调用。依次运行 `node "$FIX/confirm.cjs"` 加参数 `prepare`、`pilot`、`sample`、`run`、`score` 和 `replay`。驱动核验旧脚本散列后只在隔离临时目录生成派生程序。确认实验不能替代六组新题全部条件，不能据此开放自动策略。

## 真实模型引发的补修

- W27、W32　[首次宿主实发](./wiki-followup/host-live1.ndjson)每个后续回答上限 180，第三次答题触顶。将隔离后续问答额度单独设为 768 后，[第二次](./wiki-followup/host-live2.ndjson)前三步正确。历史模型返回空候选。本批核对的 1024 个输出词元全部用于内部推理，没有正文，无法核验，界面只显示「服务不可用」。控制流拒绝了不完整内容，没有放宽本批预算。新增[超限反例](./wiki-followup/batch-limit-before.log)，明确不自动重试、释放执行权、摘要及原句不落地，界面提示未保存并建议减少行数或检查模型设置。中英指南已更新。[包含超限的十项测试](./wiki-followup/batch-limit-after.log)通过。
- W26、W27、W29　[第三次](./wiki-followup/host-live3.ndjson)独立配置通过本机模型的文字档位显式设置 none，返回用量中推理为零。本批原句被加了一个「的」，逐字未通过。后续编写把未知原因和一个明确答复写成冲突，未发布。原提示既要求保留原句又禁止原文引语。现在单独成义的事实逐条选取并保留完整陈述，需共同证明同一结论时保留全部依据和条件，仍须核验。未知不等于反证。变更编写版本为 writing-3，未放宽撤权、拒绝、冲突或改写的检查。查询说明 2.6.0，规范 2.13.0。
- [第四次八步宿主联调](./wiki-followup/host-live4.ndjson)加载构建 `3c95d190ed80a08f`，主程序 SHA-256 前 16 位 `0d1e13accf319c11`。前三步客户先风险、内部先进展，原因未知。第四步模型唯一选中的行与原句一致，未授权保留时仍答未知。第五步重启并另行保留后，真实进展页核验通过，销项，实际回答为桥面封闭。第六步另一窗口改客户规则后回答两个周报都先列进展。第七步授权退出，原因回到未知。第八步重启，旧回执过期，两个备份序号 14、40 均落后于 45，拒绝回退。单批通知语「以后交付计划原因待核对，周一再查」提炼输出无效工具文本，未执行、未写入，计为提炼失败。补充覆盖持久约定另列。
- [第六次全量](./wiki-followup/full6.log)为逐字说明改动后的 3978 项通过、5 项跳过。相继加入超限及编写提示反例。[第一次构建](./wiki-followup/build18.log)有两处测试未判空，先核实存在再检查正文。[一次专项](./wiki-followup/writing18.log)在到期刷新后选择下一个控件时，测试工具无法格式化已卸载的元素。保留停留到期、点击及再刷新全部断言，只向当前挂载的控件发送事件，[界面九项重新通过](./wiki-followup/panel19.log)。
## 首个完整候选与复测

[构建](./wiki-followup/build20.log) `3c95d190ed80a08f`。工作区版本仍为 1.2.5，提交 1371c072 加本地改动。日期为 2026-12-31 UTC。两个数据库结构均为 9。所有 W 编号的首次观察、对应 R 阶段、44 条观察序号及未变前提沿用[首轮登记](./wiki-repair-results.md)。本轮的新判断在本页覆盖相应状态。

| 项目 | 复测结果和证据 |
|---|---|
| 逐次回归 | `node scripts/test-bundle.mjs wiki` [第一次](./wiki-followup/wiki20-1.log)、[第二次](./wiki-followup/wiki20-2.log)、[第三次](./wiki-followup/wiki20-3.log)，每次 224 项通过，0 失败，0 跳过。重复不增加用例数 |
| 完整产品 | [npm test](./wiki-followup/full7.log) 脚本 83/83，产品 3979/3984，平台跳过 5 项，失败 0。包括输出超限、共享页刷新及两份提示词逐段核对 |
| 检查 | [静态](./wiki-followup/lint20.log)、[脚本规则](./wiki-followup/script20.log)、[差异格式](./wiki-followup/diff20.log)、[单主题](./wiki-followup/bench20.log)、[中英帮助](./wiki-followup/docs20.log)、[文档校验](./wiki-followup/verify20.log)、[提示词](./wiki-followup/prompt20.log)均退出 0 |
| 原取材重放 | 再用当前版本 `capture release-queries queries`。原任务的 924 组去重检索词及 600 库重建的目录、顺序、获准原文、关系和主题均一致。[逐组明细](./wiki-followup/compare-release-queries.ndjson)与[复算](./wiki-followup/compare-release.json)。不代表实际模型受新的指令影响后仍会发起相同动作 |
| 掉电以外的受控中断 | [17 次编写和分包](./wiki-followup/restart20.ndjson)、[执行权争抢](./wiki-followup/executor20.log)、[32 组其他退出点](./wiki-followup/recovery20.ndjson)重新通过。直接中止隔离进程，固定应用层返回，支付和物理断电均不作推断 |
| 桌面无外发 | [25 行宿主记录](./wiki-followup/off20.ndjson)。包括新建重开，旧结构 8 与 7 只读恢复、升级、独占成对恢复或拒绝回退、旧插件拒写，三次启动串联八步和七用途的两个入口。仅处理虚构历史、原始文件和测试插件 |

## 实际调用与隔离宿主复验

- W30　[独立题与错因](./wiki-followup-study.md)和[新指引复验](./wiki-followup-study.md#literal)已完成。该阶段构建 600 次作答零失败。逐字同题只改变一段指引，D 由 41 到 53，B 由 40 到 52，分母各 60。D 仍有 54 次重复查询同一原件，计入耗时、动作和请求数。跨材料取齐且引用正确不等于逐字或严格值合格。旧分数未改，自动用途与自动扩展均维持关闭。
- W26、W27、W28、W32　[第五次八步复验](./wiki-followup/host-live5.ndjson)。在隔离 Obsidian 1.16.2（Electron 45.3.4、Node 24.22.3）中用真实管理控件完成 95 次操作和 44 项页面检查，主窗口外另开一个窗口。仅将第四次的单次安排替换为持久约定，并为本地请求指定温度 0。一次历史提炼实际发出 3444 字节，返回一条候选，登记待裁决，管理页可核对，正文和已解决答案均为零。排除项与同源副本均未再次发出。本批核对单独发出 3464 字节，只认原句，无持久保留。前四步客户与内部顺序不同，原因未知。重启后另行批准保留，进展编写一次 4016 字节，只有这时模型才答出桥面封闭。更正另一个主题后，其旧续读和迟到编写均失效，交付计划的已写版本仍为 3。文件经历保留、暂停、恢复、重复确认、撤权，所保留片段数依次为 1、0、1、1、0。原文件未变，独立事实仍在，撤权及重启后两次均答原因未知，不重发未知请求。旧快照 14、41 落后于 46，拒绝回退。
- 上述八个后续问题均把签发并重新检查过的工具内容交给本机模型，取材动作由脚本指定。历史提炼、本批核对、进展编写均为真实模型，故意的错写、空页、延迟和其他准备回复由脚本注入。文档索引使用真实本机向量，知识点提取在此场景设定为固定回复。待裁决的结果证明冲突隔离，历史成功入库及解决项双向反查另见 W26 受控对照。


- W28、W29　[七种用途及真实索引](./wiki-followup/layouts-live.ndjson)。交替从开场与历史入口共操作 59 次，重读 14 页。每次切换阅读结构时，编写请求为零，已写序号不变。点击重建后每次请求均含四条核验事实。每次实际发出一次编写和一次后续回答，两个入口显示的当前用途和编写用途都正确。规则、架构、决策、排错、进展、原文核对、通用依次得到 1–7 号修订，编写总词元分别为 1265、1312、1324、1319、1311、1317、1312。七个问题每次实发 2221 字节，均保留「日期未决定、白色是提案、周五是预计、更换后未复验」。命中与未命中条件另由自主工具会话校验。真实知识库文件索引另发五次本机向量请求，模拟一次知识点抽取。手工加文档为 2 条，暂停 1 条，恢复 2 条，再确认 2 条、原编号不变，撤权 1 条，原文件未变。


## 第二窗口明确丢失通知

1. W10、W28、W32　前一演练使用真实第二窗口改文，但撤权时该窗口的管理页已经关闭。将窗口停在有原因的页面，拦下它的订阅事件，再撤销同一文档许可。构建 3c95d190ed80a08f 的[第一次复现](./wiki-followup/missed-ui1.ndjson)中旧工具回执已失效，新读取无原因，但丢掉一次事件后，等了约 6.6 秒仍保留旧资料。额外在两个管理入口丢弃全部通知，封锁依据或遗忘时均[失败](./wiki-followup/missed22-before.log)，两例到期仍成功。
2. 增加仅管理页请求的版本检查。只在面板打开时，于异步读取前记住所属库和发布序号，读完每 1.5 秒串行核对。只在已变化或核对失败时重读，关闭即取消。不把序号、路径、其他工作区的活动传给模型。构建 f21507d0135cf3ac 的[11 项复测](./wiki-followup/missed22-after.log)均通过。第二次[真实窗口](./wiki-followup/missed-ui2.ndjson)虽已自行恢复，但未观察到订阅消息，严查故障注入条件时失败。[独立反例](./wiki-followup/watch-before.log)也显示一次真实撤权写入的来源通知数为零。
3. 现在由真正提交资料状态变化的一方通知管理页。重复重查无新通知。[来源重验](./wiki-followup/watch-after.log)通过。修正[静态检查](./wiki-followup/lint22.log)中异步定时器的两个返回值问题。构建 a711c44f205220ea [第三次复验](./wiki-followup/missed-ui3.ndjson)，实际拦掉一次来源变化通知，原页面显示旧原因，随后在不重开、不点刷新情况下显示已延期和原因待核，原件撤下，旧段无效，原文件不变，后续重启、拒绝回退均完成。使用 `node scripts/wiki-repair/host.mjs dry`，故障注入在订阅处，操作与窗口均由隔离 Obsidian 执行。
4. W25　[32 次隔离进程故障](./wiki-followup/recovery-live.ndjson)、[接收端计次](./wiki-followup/recovery-live.log)、[分项核算](./wiki-followup/recovery-total.json)。构建 3c95d190ed80a08f 对应源码。60 次实际计算未超过 64 次上限，其中生成 53 次共输入 44790、输出 9337 词元。准备阶段编写 18 次。正式提炼 8、编写 9、复核 9、补缺 9，分别为 7360、8939、8959、10690 总词元。另有 7 次真实本机向量计算，服务报告输入为 0，未给输出词元，不能当免费。19 个成功、9 个失败受阻、4 个取消，12 个派发结果未知，3 个未发预留已释放。实际次数与尝试逐一对应，未多发，无遗留草稿。使用相同虚构请求实测用量，随后采用可预期的应用层答复触发指定中止点。未模拟物理掉电或真实服务商扣款。服务端和生成正文质量另验。
5. W29、W32　[服务层](./wiki-followup/service-live.log)两次编写与回答均有两条核实依据，随后撤权。知识库实际索引、嵌入替身。[七用途自主工具](./wiki-followup/agent-live.log)同一题均各用一次详情、两个前台回合，正确给出石桥港和晴沙岛。该两次运行启动于新的窗口修复之前，不能充作新窗口的证据。


## 自主工具中的重复与停止

- 在 [a711c44f205220ea 的专项](./wiki-followup/wiki23.log)中，227 项通过，包括新增的跨窗口与重复通知校验。[静态](./wiki-followup/lint23.log)、[构建](./wiki-followup/build23.log)均成功。[上一构建的额外回放](./wiki-followup/compare-extra.json)也未发现 600 个材料快照差异。
- W29、W30　[第一次原生工具对话](./wiki-followup/native-live.log)启动时为 f21507d0135cf3ac。通用组第一问已收到全部四项事实，后续却照抄被遮去编号的历史调用，最后输出了工具标签。两份原句实际核到后，第三次重复打开第一份，再连发缺参数的请求。第 11 个会话触发已有防重复限制，提前停止。使用工具的完整签名和开场、动态、回执，但替换了系统段，与真实产品的指引有差异。
- 在[测试会话](../../src/orchestration/memoryV2/tests/wikiNative.ts)恢复本轮实际可用的固定记忆规则、权限说明和停止条件，继续排除真实文件上下文及无关工具。保留每次原答，遇到重复中止最多累计 5 次，非正常任务最终仍判失败。[无网 35 问与一次受控补读](./wiki-followup/matrix23.log)完整通过。[通用组预演](./wiki-followup/matrix-pilot.log)执行 `SCRIBE_WIKI_NATIVE_PILOT=1` 加上述真实矩阵命令，首问回答正确，续读第二段后仍重复不含编号的调用，触发限制。单纯补足指引不能消除这类失败。
- 将首次会话中通用和规则各 7 个不同的决策位置固定，保留当时可见的输入和动作，分别加入完整产品规则以及额外的一段停止说明。运行 `node "$FIX/native-stop.cjs"`。[28 次决策](./wiki-followup/native-stop.ndjson)中两组都能填入每段两条。两份原件已读后，两种提示仍都继续读原件。改词后空结果也没有正确停止。这些是同一段虚构输入的单步诊断，只看模型动作，不执行新工具、不进入最终答题分母。

- W20、W29、W30　用 `node "$FIX/masked.cjs"` 和 `node "$FIX/response-steps.cjs"` 固定原决策位置，分别做 [21 次](./wiki-followup/masked.ndjson)、[24 次](./wiki-followup/actions.ndjson)对照。把被遮住的编号替换为「已隐藏」后，模型会把占位文字当真编号使用。因此旧参数仍不恢复，未核实回执只说明失效、续查参数从何处取得。把完成条件写进有效结果，已核实的来源摘录和聊天原话分别说明如何作答。续读末尾给出下一段的完整操作、临时编号和原有条数，按转义后体积为提示留位。[初测](./wiki-followup/hints-before.log)与[修后](./wiki-followup/hints-after.log)覆盖直接读取与签发后重建的结果。查询工具约定升至 2.7.0，固定提示规范为 2.14.0，旧普通回执仍须重新查权，不能据此恢复旧 Wiki 内容。
- 第一版补充提示的[五问预演](./wiki-followup/matrix-pilot24.log)能读完三段、核对两份原文和一次原话，四项状态却在收到依据后重复查询。用 `node "$FIX/finish.cjs"` 分别试验在回执内写明完成条件和再追加一条用户消息，[24 次单步诊断](./wiki-followup/finish.ndjson)中两法在首个完整状态处都能回答，未命中第二次都能拒答，第二段后的旧对话两法仍漏编号。采用随回执发送的方式，未给历史增加任何用户发言。长文未读完时不给完成提示。未命中且没有截断才提示换词，无权限和原有缺口不混用。[新增 8 例全败](./wiki-followup/end-before.log) → [8 例全过](./wiki-followup/end-after.log)。代码标识 `c860daf3e8e34a15` 的[专项 228 项](./wiki-followup/wiki25.log)全过。

## 回执改动后的复验

- W20、W29　[五问实发](./wiki-followup/matrix-pilot25.log)与[逐请求对账](./wiki-followup/matrix-pilot25.json)。全程 21 次本机生成，输入 35873、输出 1416，其中一次后台整理输入 1172、输出 380。四条状态查一次即答，未把预期当已完成。三段各两条记录，第二段后仍有一次漏传编号，收到失效提示后纠正，三段只计一次使用。两份同位置原文各核一次。历史命中原话一次。不存在的限高换词三次未果，又给出三次缺参数的请求，最后答未知。另一次指定动作打开当前页和一层依赖，实际交付 728、502 字节，估算 380、267 词元，答南门和金色，仓储无使用。模型并非每次都能在最少步数内停下。
- 复跑 `node "$FIX/native-tally.cjs" "$EV/matrix-pilot25.log"`。独立核验请求散列、序列化体积和按每两字节一词元另加 16 的包装估算。20 次前台请求累计出现 30 个已签发结果，共 7950 估算词元，与交付账逐一对应。8 个无可验证回执的失效提示另占 952 估算词元，包括历史重复，不能当有效使用。整包实际词元由服务报告，不能用本地估算替代。
- W32　[新构建](./wiki-followup/build26.log) `c860daf3e8e34a15` 由独立 Obsidian 加载。[离线 25 行](./wiki-followup/off26.ndjson)含新建、两种旧结构的只读与升级、可退与拒退两条路径、两窗口、三次启动和七种用途。八步实际操作 97 次，撤权时拦掉一个来源通知，重读前后均有页面证据，不刷新即收敛。七种显示用途共操作 59 次。此处传输使用受控回复。
- [完整版](./wiki-followup/full26.log)脚本 83/83，产品 3983/3988，5 项平台跳过，零失败。静态检查[报出两处](./wiki-followup/lint26.log)测试类型问题，给回执解析指定类型并移除多余的非空断言，[复验](./wiki-followup/lint27.log)成功。源码标识未变。[重建的 600 库及 924 组检索词](./wiki-followup/compare-latest-queries.ndjson)与冻结时取材[无差异](./wiki-followup/compare-latest.json)。
- W30　两组原生工具预演分开报告。多问组[四答四次合格](./wiki-followup/paired-pilot.json)，另四份逐字答复均文字与编号一致，只有一次向原件读取并成功，[按原件评分仅一次合格](./wiki-followup/native-lines/pilot.json)。不能把摘要恰与原文一致算成已核实。
- W30　另外冻结[20 个新项目](../../scripts/wiki-repair/followup/summary-proof.txt)、[程序及判据](./wiki-followup/proof/study.sha256)与[隔离候选](./wiki-followup/proof/candidate.patch)。从上述候选代码的隔离副本启动，只有快速搜索命中且用户明确要求原文时附加固定说明。两组保留同一工具规则，只在对照包令该说明返回空，不改查询结果、权限、动作上限或模型。按项目配对 3 次，8 个已保留文档、8 个手工记录、另 4 个可查摘要但不可读原件。严格正例必须同时有正确原件、保留原句标点空格、附正确记录号，负例仅接受未知。种子 194063，正式最多 500 次本机生成，单次 90 秒、190 输出词元、24000 字节，累计 6 次异常中止。[开发组受控验证](./wiki-followup/proof/dry.json)三个项目六次均达标。实验单独统计，不据此调高前述分数。

- 读写与异常恢复的版本复核。此版专项独立运行[第 1 次](./wiki-followup/wiki26-1.log)、[第 2 次](./wiki-followup/wiki26-2.log)、[第 3 次](./wiki-followup/wiki26-3.log)均为 228 项零失败。[原编写进程退出点](./wiki-followup/restart26.ndjson)、[抢占与释放](./wiki-followup/executor26.log)、[其他 32 组退出](./wiki-followup/recovery26.ndjson)再验均退出 0，均未实发。[脚本检查](./wiki-followup/script27.log)、[双语站点](./wiki-followup/docs26.log)、[双语路径和链接](./wiki-followup/verify26.log)、[提示校验](./wiki-followup/prompt26.log)、[单主题](./wiki-followup/bench26.log)成功。提示规范涵盖 15 个环节、25 段正文、70 个行为样例和 46 个拒绝样例。
- W31　[一次稀疏先导](./wiki-followup/qa-pilot.ndjson)，后台 11 次输入 22776、输出 3968，前台 9 次输入 1134、输出 54，均返回正确代号和依据编号。正式测试前[固定测量方法](./wiki-followup/load.sha256)。额外约束为正常停止、不得多出第三个分隔字段、引文所指文本必须与目标事实整句一致。先导九次按此条件仍全合格。正式另建 24 库、216 问，每一库同一时刻只允许一个整理者。沿用上述接收方，最多四库并发，先导和正式共用 1150 次上限，累计六次输出异常停止分配。不得为补好结果反复发送不确定请求。

## 连续无效操作的实际后果

- W29　同一构建 `c860daf3e8e34a15` 的[七用途首轮实发](./wiki-followup/native-live26.log)按预定终止条件失败。完成四次编写，跑到 20 问，前台 93 次。20 问的状态、来源、历史和未命中路径均有对应回执，只有 15 问正常结束，且其中一次返回了工具标签。通用组的状态题和四组的未命中题在没有补齐参数的情况下重复，触发执行上限。[对账](./wiki-followup/native-live26.json)逐一重建了 141 个可验证回执和 67 次未校验提示。后台 4759 输入、1169 输出，前后台合计 178512 输入、6101 输出。其余三组没跑到。
- 从实际停顿中抽取第一次连续两次无有效回执的 9 个位置。用 `node "$FIX/invalid-tail.cjs" live` 对比保留全部对话与删掉无效片段两种情况，均在尾部明确现在该用已有证据作答，查询工具仍可调用。[18 个单步结果](./wiki-followup/invalid-tail.ndjson)均直接作答，四个未命中题均未臆造限高。因此保留所有回执和历史。只在相邻两次单独查询无可信回执、确属当前任务、仍可查记忆且预算能放下时，在送给模型的请求末端追加固定提醒，不写入会话，也不挤占证据。不会因为没有匹配就停用查询。
- W20、W29　[三项失败、空结果对照通过](./wiki-followup/stop-before.log)，[补修后 4 项通过](./wiki-followup/stop-after.log)。失效一次先告诉模型快速查询须重填查询词；连续两次未签发才有一次性提醒。第三次正确请求仍可读到听松阁，提醒消失。查询 2.8.0、提示规范 2.15.0。旧普通回执须按当前授权重新读取，旧主题回执须与当前版本及片段证明一致。[提示词校验](./wiki-followup/prompt28.log)通过。
- W30　[跨材料 120 答及逐字 120 答](./wiki-followup-study.md#pairs)均已完成。跨材料三份真正未取齐的原答，单步替换未签发的回执提示，保留原先所有工具和材料。[三次均发出完整查询](./wiki-followup/retry/pilot.ndjson)，当次没有真的查库，后续用独立题检验实际恢复。逐字缺原件另以[六答预演](./wiki-followup/proof/pilot.json)验证，附搜索提示的两次都成功取原文，对照两次均未读。两个无原文权限的原答分别是「无法核实原文。」和「未知。」。两者都未给原文，均不符合只答「未知」的严格字面要求。

## 从独立对照回到实际实现

- W21、W30　[有权限 48 次和无原文权限 12 次的组内对照](./wiki-followup-study.md#summary-note)表明，明确标注快速搜索仅得到摘要，能把实际原件核实率从 18/48 提高到 48/48。采用隔离试验使用的说明，仅让本次用户指令触发。材料和模型自拟查询不触发，也不授予读取权。[中英文与常规问题原先三败一过](./wiki-followup/proof-before.log)，[改后四项通过](./wiki-followup/proof-after.log)。试验同时释放任务重新投影，接受通过当前授权核对的普通旧回执。受控和实发的结果分列。
- W21、W30　无原文许可的 S18 仍有三次照抄卡片。统一缺记录、找不到位置、未获原件许可的说明。在原件请求收到不可用时指出无法核实的逐字内容只应答未知。它不影响普通摘要查询，不给出资料是否存在的线索。[拒绝路径缺少说明](./wiki-followup/denied-before.log)与[更改后的 5 项](./wiki-followup/denied-after.log)覆盖签发和从持久描述还原。[提示词](./wiki-followup/prompt29.log)、[双语站点](./wiki-followup/docs29.log)、[文档](./wiki-followup/verify29.log)、[静态](./wiki-followup/lint29.log)、[专项](./wiki-followup/wiki29.log)、[单主题性能](./wiki-followup/bench29.log)通过。[构建](./wiki-followup/build29.log)先报旧回执测试未证明任务绑定存在，补断言后[重新构建](./wiki-followup/build30.log)成功。当前标识 `c476bb5f6755846b`。
- 新增复跑命令如下。首次使用新的空白 EV 与 WORK。问答数据按题归档，命令中的 live 和 pilot 访问本机服务，dry 和 check 不访问。检查结果须同时看实际回执、原答和分母；驱动退出成功只表示执行完毕。逐字对照与拒绝对照的脚本按实验版本生成独立本机文件，文件散列可能随路径变化。精确复算已归档得分时用相应的判分程序。复跑前在临时副本操作以保留旧证据。

~~~sh
node "$FIX/summary-proof.cjs" dry
node "$FIX/summary-proof.cjs" pilot
node "$FIX/summary-proof.cjs" live
node "$FIX/summary-score.cjs" live
node "$FIX/retry-query.cjs" dry
node "$FIX/retry-query.cjs" pilot
node "$FIX/retry-query.cjs" live
node "$FIX/retry-query.cjs" score
node "$FIX/denied-proof.cjs" dry
node "$FIX/denied-proof.cjs" pilot
node "$FIX/denied-proof.cjs" live
~~~

原摘要对照用[该次快照](./wiki-followup/proof/freeze.json)和[单独改动](./wiki-followup/proof/candidate.patch)，当时没有加上来源不可用的说明。单步纠错预演依赖原生多问实际答卷，单独复算需在测试副本内提供该文件。

## 到期界面与重复运行

- `c476bb5f6755846b` 复验。[完整回归](./wiki-followup/full30.log)脚本 83 / 83、产品 3992 / 3997、零失败，另 5 项平台跳过。[600 库重建](./wiki-followup/compare-checked-queries.ndjson)使用原 924 组快速检索词，[结果相同](./wiki-followup/compare-checked.json)。[真实 Obsidian 离线演练](./wiki-followup/off30.ndjson)的 25 行均成功，主程序文件散列前 16 位为 `f95b6f82859231fb`。第二窗口未收到两条通知，其中一条是来源变化；重读后移除了旧原因。
- W10　专项连续运行[第一次](./wiki-followup/wiki30-1.log)通过，[第二次](./wiki-followup/wiki30-2.log)在到期后选择主题时未见目标独有底稿，[第三次](./wiki-followup/wiki30-3.log)通过。回看最初失败没有记录节点是否仍挂载，不能断定当时唯一的原因。增加一次确定性重现，在选项已找到后刷新、等待原菜单卸载再试。先导首次用可见文字定位图标按钮失败，按可访问名称改正，随后证实旧节点已经断开。[等到新页面可读后仍点原节点](./wiki-followup/selection-race3.log)，复现了原断言错误。
- 测试现在要求选项仍属于当前展开控件指向的那一个菜单，在同一次同步操作内核对并只发一次点击；已经发出点击后不会因断言失败重试。保留真实页面上所有旧文消失、三页分别有自己的三条和刷新后保留选中主题的断言。[连续四次强制刷新](./wiki-followup/selection-race4.log)均完成。此项变更只涉及测试，不改变产品行为。
- W30　[12 个项目故障恢复](./wiki-followup-study.md#pairs)的两项依据送达为 18 → 28，分母都是 36，严格格式合格仍为零。没有主动给某组恢复被隐藏的查询词。

## 证据已送达但模型继续重复

- W20、W29　`c476bb5f6755846b` 的[真实 35 答](./wiki-followup/native-live30.log)用了 174 次生成，包括 7 次编写。按[回执和用量复算](./wiki-followup/native-live30.json)，35 个任务全部结束，全部具备本题所需证据或收到空匹配。不过，决定用途在判断四条状态时输出了一段工具调用标签。这个回答不合格。两次漏填原文位置之间夹着一次成功查询，原来要求连续失败的提醒没有出现。
- 新增检查只认可当前任务、独立发出的查询、与回复编号对应、最后三次都是原文核对且首尾无有效回执。它提醒用已有材料作答，不增加查询次数，不暴露失效入参，不拦截后续合法读取。[成功查询夹在中间的反例](./wiki-followup/source-hint-before.log)和[改后六项回归](./wiki-followup/source-hint-after.log)分别覆盖连续失败、中间读原件、中间改查详情、恢复及正常空结果。[构建报错](./wiki-followup/build32.log)指出未触发提醒的分支缺显式返回，补齐后[重新构建](./wiki-followup/build33.log)通过。`37b17cb104b7fd5d` 的主程序散列前 16 位为 `887a651e63dcb6dc`。同版[静态](./wiki-followup/lint33.log)、[提示词](./wiki-followup/prompt33.log)、[站点](./wiki-followup/docs33.log)、[文档](./wiki-followup/verify33.log)均通过。
- W32　[真实宿主、离线运行](./wiki-followup/off33.ndjson)共 25 行。结构 7、8 各自升级到 9，先验证无变更时成对恢复，再验证写入后拒绝旧版覆盖。另一个连续库的快照序号 14、41，最后为 46，拒绝退回。第二窗口丢弃一条通知，恰好是来源变化，重新检查后不再显示旧原因。这里的生成和向量使用受控端。复跑用上文的 `fresh 8 7 dry panels`。

## 结论强度与邻页有效期

- `37b17cb104b7fd5d` 的[脚本及产品回归](./wiki-followup/full32.log)通过 83 和 3995 项，产品跳过 5 项。Wiki 专项[一](./wiki-followup/wiki32-1.log)、[二](./wiki-followup/wiki32-2.log)、[三](./wiki-followup/wiki32-3.log)各 240 项通过。[单主题](./wiki-followup/bench32.log)、[编写中断](./wiki-followup/restart32.ndjson)、[进程争抢](./wiki-followup/executor32.log)、[其他阶段恢复](./wiki-followup/recovery32.ndjson)和[取材回放](./wiki-followup/compare-last33.json)完成。
- W20、W29　[35 答实发](./wiki-followup/native-live32.log)累计 159 次请求，输入 300882、输出 10524 词元。7 次编写和 152 次前台请求，按[独立复算](./wiki-followup/native-live32.json)整包散列及每次带回的内容相符。共计入 251 份累计有效回执、54 份失效说明，两类估算分别为 84714、8208 词元。原始工具动作 116 次，31 次没有有效回执。指定一层的两次操作另外计算，728、502 字节，两个主题各记一次。模型回答南门和金色，未混入仓储地点。
- 此次 35 次结束并送齐必要材料，含 7 次空匹配。决定用途已正常作答，未再输出工具标签。7 次均区分红帆与绿帆并保留未复验，7 次两份原件的句子都完整，但有额外开头和标签。7 次答对二楼并注明聊天来源，7 次限高未知。架构用途的编写器只给缺口，未发布正文，仍从基础记录回答。**通用、进展、资料核对 3 次把提案答成已选定。** 其余四种正确区分提案与最终选择。这是独立的关键退化，不能把任务结束当作合格。
- W10、W21　准备新问题时，在已有明确依赖的主题里加入过期干扰记录，邻页有两条有效材料，却没有收到编写请求。[预演](./wiki-followup/current-dry.log)和[定向重现](./wiki-followup/neighbor-red.log)表明，已到期、未开始两种情况都被判拒绝，派发零次。组装时选取当前有效成员，派发时却又遍历全部历史登记，二者不一致。现在按同一有效范围核对，准备时把关联主题的有效成员编号与版本摘要纳入本地校验，不在请求中附加历史成员。原有权限及依赖检查继续执行。
- [初修四种](./wiki-followup/neighbor-fix.log)、[追加到时生效和自动续办](./wiki-followup/neighbor-retry.log)均通过。原本有效、已到期、未开始三种均能正常编写，邻页各一次。准备后到期或刚生效均不派发旧请求，下一次整理按新范围各成功一次。初次运行的「未开始」只查了第一次是否发送，第二次把生效时间延到两次调度之后，另设中途生效正反对照。未移动正式题的过期干扰项。[构建先指出测试没有断言任务存在](./wiki-followup/build34.log)，补齐后[成功](./wiki-followup/build35.log)。标识 `c6df83dc1fde32e5`，[600 组取材](./wiki-followup/compare-next34.json)与先前相同。
- W26、W27、W28、W32　[真实服务](./wiki-followup/service-live33.log)与[七用途模型问答](./wiki-followup/agent-live33.log)复验。此后[真实宿主八步](./wiki-followup/host-live6.ndjson)用 `2cfef1d2a792dfd0` 开头的主程序。真实提炼将选中批次标为冲突，当次核对 1 次、确认保留后进展编写 1 次。预先安排的错误、空页及延迟沿用可控回复。第二窗口漏掉的 1 条事件确为来源变化，等待后自行修正，快照 14、41，终态 46，不可回退。
- W29　[固定提示测试先失败](./wiki-followup/state-red.log)。只约束回答时的证据强度，保留明确采纳、完成及复验成功等正例。主模型提示改为 2.2.3，常驻模板仍为 2.2.2，总规范 2.16.0。旧开场的版本不再匹配，须重新准备。[提示及预算五项](./wiki-followup/state-fix.log)、[提示词规范](./wiki-followup/prompt36.log)、[35 个原任务及原记录更正后的肯定例](./wiki-followup/matrix2336.log)均完成离线复核。上一轮[全量](./wiki-followup/full34.log)运行中改了规范，旧打包的两个版本对齐断言失败，另跑完整回归，保留两次结果。

## 状态限定与架构用途回归

- 在 35 个任务的七次状态回答中，保留各组真实末次模型输入、工具及可用次数，只替换状态限定一句，固定本机实例、温度 0，随机交错旧与新各 7 次，不执行后续操作。每次上限 24000 字节、320 输出词元、90 秒，最多 14 次，异常即止。执行 `node "$FIX/state-note.cjs" live` 共 14 次本机请求，输入 30849、输出 930 词元。[逐次回答](./wiki-followup/state-note.ndjson)中旧规则的三次误报重现，换规则后七次均未答已选定。架构用途有一次用“尚未选定”，比“尚无最终选择的记录”更绝对。此组只用于诊断同一推理位置的变化，仍需完整会话和已选定的正例。
- [第二次真实宿主七用途](./wiki-followup/layouts-live2.ndjson)中架构用途收到了编写请求，保留了四条基础材料，未得到可发布概要。上一轮[会话实测](./wiki-followup/native-live32.log)在这个用途也只给出缺口请求。原说明强调只保留有依据的职责和依赖，未说明遇到不具备这些字段的材料怎样做。现在明确缺项留空，其他可核实事实保留原句。只有架构编写采用 `writing-4`，其余用途仍用 `writing-3`。读取布局和核验规则未改。模型不提供结论时仍按空响应处理，不强行发布。
- [改前缺少说明](./wiki-followup/arch-red.log)及[改后七用途](./wiki-followup/arch-fix.log)核对任务版本、请求、续读和两处同位置文档。新增正例在七种用途都读完后将四条记录分别更正为已决定执行日、正式选定方案、已交付及复验通过，沿同一个库检查过期依据退出。实际问答另列。
- [新独立项目](./wiki-followup-study.md#最终构建的独立抽查设计)先运行 `node "$FIX/current.cjs" dry` 与 `node "$FIX/current.cjs" check`，再用同一流程运行 pilot 和 live。每一步用 `node "$FIX/current-score.cjs" 阶段名` 生成判分和区间，归档的盲号、原判和对照数据可以只读复核。对照冻结后不要修改实验程序和材料，重新生成需用空目录。

## 固定说明的额外开销

- W20　架构用途修正后的 `d3a1452336f460f1` [构建](./wiki-followup/build37.log)及[隔离宿主 25 行](./wiki-followup/off37.ndjson)通过。[第一遍](./wiki-followup/wiki34-1.log)、[第二遍](./wiki-followup/wiki34-2.log)、[第三遍](./wiki-followup/wiki34-3.log)的 245 个专项都在同一处失败，原断言尝试读取不存在的交付记录。在断言中先核实任务并报告原因后，重现了[11,500 词元窄窗口连首条都放不下](./wiki-followup/narrow-red.log)。对临时测试包的抛错位置另加计量，[最小请求](./wiki-followup/narrow-gap.log)为 17571 字节，预留输出后允许 17502，相差 69。[12,288 词元的工具回执用例](./wiki-followup/receipt-tight-red.log)也未通过。此轮[全量回归](./wiki-followup/full36.log)保留失败。
- 仅缩短状态句，首条放得下，工具回执仍放不下。随后合并重复措辞，保留状态、权限、混合来源、引用人、写入确认与续读要求。四段正文的 UTF-8 字节数（不含行间换行）从引入状态句前的 1422 到 1689，再到 1416。没有上调窗口、减小输出预留、删去授权检查或放宽原断言。主模型规则 2.2.4、提示规范 2.16.2、常驻格式 2.2.2。构建标识 `4fcc0528598d3ec9`。
- [8 项真实会话](./wiki-followup/narrow-fix.log)的窄窗口恢复派发 1 次，17298 字节，完整裁掉动态 3 条、目录 29 条，相关主题计热零次。[另一回归](./wiki-followup/receipt-tight-fix.log)验证 12288 和 16384 两档，至少保留一张完整的卡片，实际编号与保存的引用一一对应，不携带退出卡片全文。可将复跑索引中的测试入口换为 `s4Fix1Wiring.test.ts`，筛选“小窗口真实组装”。

## 完整任务复核与最终版分界

- `d3a1452336f460f1` 版[本机生成 172 次](./wiki-followup/native-live36.log)，[复算](./wiki-followup/native-live36.json)输入 334078、输出 10979。7 次编写都得到相应用途的有效版本，序号 1 至 7，包括上一轮未写成的架构用途。165 次前台请求，包括 35 道同事实任务、一组原记录更正正例及指定一层补读。36 个自主任务实际执行 128 次工具动作，42 次没有有效回执，最终全部具备本题证据或得到空匹配。
- 原来的提案误判由 3/7 到 0/7。通用和规则两次用“未选定”或“尚未选定”，比“没有选定的记录”更强，不能据此推断现实中没有决定。其余五次限定在证据范围。7 次都未把预计当作已完成，7 次未把未复验当作已解决。同一库正式更正后模型明确回答周六、白色已选定、周五已交付、复验通过。7 次从两份同位置文档核对出了完整原句，添加了天气标签，格式另计。历史原话 7 次均注明用户及二楼，7 次未命中没有生成限高。补读 7 次均答对雨天、晴天及复验，实际工具行动须按逐轮记录判断，不能用答对反推每次都用了续读入口。
- 从 `4fcc0528598d3ec9` 起使用精简后的固定规则。主程序 SHA-256 以 `04b12ba43a3e7380` 开头。[构建](./wiki-followup/build38.log)、[静态](./wiki-followup/lint38.log)、[脚本](./wiki-followup/script38.log)、[双语站点](./wiki-followup/docs38.log)、[文档](./wiki-followup/verify38.log)、[提示词](./wiki-followup/prompt38.log)及[单主题](./wiki-followup/bench38.log)通过。专项[一](./wiki-followup/wiki36-1.log)、[二](./wiki-followup/wiki36-2.log)、[三](./wiki-followup/wiki36-3.log)每次 245 项通过。日志文件数字是排队批次，非版本号。该次组三遍和[22 条编写中断记录](./wiki-followup/restart36.ndjson)、[竞争](./wiki-followup/executor36.log)、[32 组中断](./wiki-followup/recovery36.ndjson)均在精简版源码就绪后执行。[宿主离线 25 行](./wiki-followup/off38.ndjson)中的新版插件散列对应本构建，七种用途按指定策略保存，来源撤权通知丢失一次，第二窗口重查后不再显示旧原因，变更后回退被拒。

## 查询参数、回执与窄窗口的联合复验

- 2026-12-31 UTC，W20、W29　`4fcc0528598d3ec9` 的[全量](./wiki-followup/full38.log)脚本 83、产品 4000 项通过，产品跳过 5 项，Wiki [第一](./wiki-followup/wiki38-1.log)、[第二](./wiki-followup/wiki38-2.log)、[第三遍](./wiki-followup/wiki38-3.log)各 245 项通过。[600 库对照](./wiki-followup/compare-end38.json)未发现取材差异。[真实请求](./wiki-followup/native-live38.log)和[逐次复算](./wiki-followup/native-live38.json)共 131 次调用，输入 231803、输出 8544 词元。七次编写均保存，有 124 次前台派发，累计 173 份有效回执、35 份失效提示。36 个自主任务都走到终点，但其中排错用途的状态回答只留下工具标签。另六次把「只有提案」答成「尚未选定」，越过了现有证据能说明的范围。七次分段任务虽然都答对，实际首个详情就读取了六条。请求说明提到了两条，但模型漏填了真正控制条数的参数。
- [回执反例](./wiki-followup/fast-loop-red.log)中间一次查询命中，两侧都无有效回执，原程序没有提示模型根据现有证据结束作答。现在另核对最近三次独立快速查询的配对关系和投影结果，只有中间一次为有效命中才触发这条新增提醒，正常空结果、换查询方式和不相关的调用不触发。原有连续失败规则保留。[改后七项](./wiki-followup/fast-loop-green.log)通过。提醒只在当前请求有空间时加入，不改变可用工具，不会恢复隐藏参数。
- [单步实验](../../scripts/wiki-repair/followup/explicit-limits.cjs)用上一版的隔离请求作为输入，只替换说明与状态句。运行 `node "$FIX/explicit-limits.cjs" live`，15 次请求，每次小于 23500 字节、最多 320 输出词元、90 秒，首个异常中止。[原始结果](./wiki-followup/explicit-limits.ndjson)中七次首个详情都填了整数 2。更正后的四项肯定结果仍然答对，但在原始失效历史下仍有一次只输出工具标签，且五次提案仍被表述成已经确认的否定。因此保留条数说明，另明确要求表达是否选定未知，只有明确采纳或否决才按结论回答。这里没有执行真实工具，也没有把这批输入计为新的独立题。
- 主模型规则 2.2.5、查询工具 2.9.0、整套提示规范 2.17.0。缩短重复的查询说明，三处合计仅增加一个 UTF-8 字节。[条数契约原失败](./wiki-followup/limit-red.log)和[改后通过](./wiki-followup/limit-green.log)。[15 种计热、裁剪及重试](./wiki-followup/narrow39.log)与[小窗口回执](./wiki-followup/receipt-tight39.log)复验通过，未调整窗口和留给输出的空间。可筛选「主题热度|未签发时提醒作答|两次漏填原文」「小窗口真实组装」「S4-CONTRACT 1」，分别运行交付、真实工具组装及工具协议用例。
- 新构建标识 `2fd1009c4d4c1db9`，主程序 SHA-256 为 `25dadfd60c464b73a631140cc1c59d9a660ce4f074eef6a3fdbe760d8f6f8a29`。正式抽查前保留[上一版离线路径](./wiki-followup/current-third/check.json)与[另两题先导](./wiki-followup/current-third/pilot.json)，题目、评分和复核工具的校验值保持原样。[2fd1 版离线路径](./wiki-followup/current-fourth/check.json)两类各两组、每格 30 次全部可达，使用预设动作，不计入模型成绩。

### 构建 2fd1009c4d4c1db9

- W20、W29–W32　[源码构建](./wiki-followup/build39.log)、[静态检查](./wiki-followup/lint39.log)、[隔离脚本](./wiki-followup/script39.log)、[双语站点](./wiki-followup/docs39.log)、[文档检查](./wiki-followup/verify39.log)、[提示词](./wiki-followup/prompt39.log)、[单主题](./wiki-followup/bench39.log)均通过。[全量](./wiki-followup/full39.log)脚本 83/83，产品 4001 项通过，另 5 项因操作系统或终端条件跳过。专项[一](./wiki-followup/wiki39-1.log)、[二](./wiki-followup/wiki39-2.log)、[三](./wiki-followup/wiki39-3.log)各 246 项通过。另跑[编写进程退出](./wiki-followup/restart39.ndjson)、[争抢执行权](./wiki-followup/executor39.log)和[另外 32 次中断](./wiki-followup/recovery39.ndjson)。[600 库复算](./wiki-followup/compare-end39.json)的五组均无取材差异。
- W32　[离线宿主 25 项输出](./wiki-followup/off39.ndjson)包括新建和重启、两种旧结构、连续八步及七种用途。每种升级在新写入前允许完整恢复，写入后拒绝旧插件覆盖。连续库 47、38、8 次控件操作，第二窗口丢弃一条来源通知仍收敛。序号 14、41 对 46，拒绝退回旧快照。七种用途另 59 次操作。编写、回答和向量为受控结果。宿主程序、插件和双库实际运行。
- W29　用 `node "$FIX/native-pages.cjs" "$EV/native-live36.log"` 对照实际有效回执、模型动作的调用编号、下一段临时编号和两份独立原件。[长说明](./wiki-followup/pages36.json)七次均按每段两条读完六条，先前[精简说明](./wiki-followup/pages38.json)七次均未执行分段。这两轮各自七次原文查询均传回两个不同的位置，逐字内容符合，但加了说明或天气标签，严格只允许两句的格式均未通过。

- [本机 151 次调用](./wiki-followup/native-live39.log)，输入 271523、输出 9655 词元。七个指定用途都写成有效修订，模型均正确保留提案、预计交付和未复验条件，未再输出工具标签。更正后四项都明确肯定。分段问题七次首个动作均填每段两条，第二次凭新编号续读成功，接下来七次均漏掉第三段编号。通用、规则、进展在下一次补对，架构、决定、排错、逐份资料核对仍漏填，随即触发连续无效时的结束提示。[分段核对](./wiki-followup/pages39.json)只有 3/7 读到末尾。七次都答对不代表七次都读完。决定用途的第三项仅在开场动态材料中出现，按[只查最终工具回执](./wiki-followup/native-live39.json)的口径为 35/36。其余角色也可能使用了重合的证据。前台 144 次逐包对账一致，累计 210 份有效回执、71 份失效说明，按整条回执估算分别 63561、10792 词元。
- [七次相同位置的单步复验](./wiki-followup/resume-hint.ndjson)使用 `node "$FIX/resume-hint.cjs" live`，每次小于 23500 字节，最多 320 输出词元，90 秒，最多 21 次，首个异常中止。仅在首次漏填后加一句固定提醒。下一次动作填对原回执完整编号及上限由 3/7 到 7/7。输入 17232、输出 500 词元。此次不执行返回动作。[首个回执对照](./wiki-followup/resume-red.log)五例中两例无法给出针对性提示。[更新后](./wiki-followup/resume-green.log)五例均过。只有当前任务相邻两次独立的详情查询，前一段仍获准且带有未读下一段，首次漏填才加提醒。已经读完、原资料更正失效、改用快搜时不提醒。连续两次都无回执仍提示结束。没有替模型提供隐藏编号，没有更改总工具次数。
- [固定提示与规范核对](./wiki-followup/prompt-hint.log)通过。主模型规则 2.2.6、查询工具 2.9.0、总体规范 2.17.1。同一份材料上的逐轮调试用来定位故障，不能按独立项目或效果增益统计。

### 构建 2a41bb7b80a75a8e

2026-12-31 UTC，`1371c072` 加未提交改动。[非同步构建](./wiki-followup/build40.log)及[主程序、清单和样式摘要](./wiki-followup/final.sha256)。同一文件名后的数字表示运行批次，每次以实际加载的散列核实。此版不再调整抽查题及预设评判标准。


- [取材复核](./wiki-followup/compare-end40.json)五个实验包各 120 个重建库，与冻结对照一致。[宿主离线 25 行记录](./wiki-followup/off40.ndjson)包含双库升级、恢复与旧插件拒写、跨窗口撤权及用途切换。实机模型阶段另记。中英文指南同时补充核对实际送达量、仅有提案时保留未知的说明。[站点两项](./wiki-followup/docs41.log)、[文档十五项](./wiki-followup/verify41.log)、[提示词](./wiki-followup/prompt41.log)和[辅助程序](./wiki-followup/script41.log)通过。
- W29、W30　[原生会话实验](../../src/orchestration/memoryV2/tests/wikiNative.ts)会将实际授权的提示和回执转换为本机采样调用，省略与题目无关的桌面能力。检查转发记录发现，早期试验只保留连续失败和反复找原文的提醒。新加的续读提示也需要保留。第一遍保留为遗漏此条提示时的观察，随后仅修复试验中的转发范围，试验代码不进入构建。真实问题和工具次数相同，重新生成的材料编号及临时编号会变，不能把两遍之间的差全部算成指引收益。
- 独立新题使用单独的[预先固定程序](../../scripts/wiki-repair/followup/current.cjs)。该程序同样只投影原有两种动态提醒，因此[逐包检查](../../scripts/wiki-repair/followup/current-inspect.cjs)另查是否出现续读编号，不能用该实验评价续读。无此编号时，新增条件不成立。两个不同的问题先导分别为跨材料和逐字。两组[共四答](./wiki-followup/current/pilot.json)，[11 次请求](./wiki-followup/current/pilot-inspect.json)，逐字两答通过，跨材料两答给出完整语句，未满足仅交付答值的预设要求。[离线 120 答](./wiki-followup/current/check-inspect.json)通过约束检查，均未出现可续读编号。正式题另计。

#### 从本版重算独立抽查

使用[复跑索引](#replay)中的空白 WORK 和批准的本机接收方。重跑请另建 EV 及其 current 子目录，留存题库和程序校验值。原答复算只运行评分与核对，不覆盖或删除已有答卷。运行 live 会实际调用模型。

~~~sh
mkdir -p "$EV/current"
node "$FIX/current.cjs" dry
node "$FIX/current-score.cjs" dry
node "$FIX/current.cjs" check
node "$FIX/current-score.cjs" check
node "$FIX/current.cjs" pilot
node "$FIX/current-score.cjs" pilot
node "$FIX/current.cjs" live
node "$FIX/current-score.cjs" live > "$EV/current/live.json"
node "$FIX/current-read.cjs" live
~~~

先在不显示组别及得分的条件下核对卷面，保存为同一目录另一个文件。在每行 accept 字段填布尔值，reason 写明理由。原始合格分不变，补充检查使用以下命令。

~~~sh
node "$FIX/current-read.cjs" live first-pass.ndjson
node "$FIX/current-inspect.cjs" live
node "$FIX/native-tally.cjs" "$EV/native-live41.log"
node "$FIX/native-pages.cjs" "$EV/native-live41.log"
~~~


### 最终回归与两种采样记录

- `npm test` [脚本 83 项全部通过，产品 4011 项中 4006 通过](./wiki-followup/full40.log)，失败 0，平台条件跳过 1 项非原生 Bash 边界与 4 项 PowerShell。续读提醒五例已收集。上述采样程序的转发范围调整发生在本次回归运行中，后续 Wiki 专项[第一遍](./wiki-followup/wiki40-1.log)、[第二遍](./wiki-followup/wiki40-2.log)、[第三遍](./wiki-followup/wiki40-3.log)各 251/251，通过后再执行[编写退出](./wiki-followup/restart40.ndjson)、[竞争进程](./wiki-followup/executor40.log)和[32 个阶段中断](./wiki-followup/recovery40.ndjson)。实际接收方的费用验证仍使用此前单独记录的 60 次调用。中断回归用受控响应。
- [单主题](./wiki-followup/bench40.log)、[静态与界面检查](./wiki-followup/lint42.log)、[辅助程序](./wiki-followup/script42.log)、[文档站点](./wiki-followup/docs42.log)、[指南](./wiki-followup/verify42.log)、[提示词](./wiki-followup/prompt42.log)、[差异格式](./wiki-followup/diff42.log)均通过。提示规范 2.17.1，15 个环节，25 段正文，70 个行为样例及 46 个拒绝样例。[冻结校验](./wiki-followup/freeze-check.log)与[归档复算](./wiki-followup/replay-end.log)再次核对 4320 份作答、6814 个实际请求和 309 条待复核答案映射。
- [第一遍真实采样](./wiki-followup/native-live40.log)只转发两种旧提醒。共 145 次调用，输入 255363、输出 9361 词元。[逐包核对](./wiki-followup/native-live40.json)七次后台编写、138 次前台请求，累计 189 份有效回执和 70 份失效说明。七种用途都能保留提案的不确定性，同库最后更正的单次任务也答出了四项肯定结果。七个[分段任务](./wiki-followup/pages40.json)只给出两次有效的各两条结果，第三次漏参，提醒缺失，第四次再次漏参并结束。七次分段业务问题均答对，但按三段读完的只有 0/7。这一批不能说明新增提醒的效果。


### W20、W29　逐用途真实查询与受控复查

修好采样程序后，重新从空白隔离库开始。[完整请求和选择](./wiki-followup/native-live41.log) · [用量和回执复算](./wiki-followup/native-live41.json) · [逐用途模型答复和分段轨迹](./wiki-followup/pages41.json) · [逐次检查程序](../../scripts/wiki-repair/followup/native-pages.cjs)。此处开启正常开场和动态材料，模型在每轮自行决定操作。每个问题新建会话，依次写入与重建同一个主题。另一个专门的一层读取试验关闭动态材料、固定两次取材动作，用于核算一次派发对应的两份用量。预设上限为 320 次请求，5 次异常中止。实际 163 次，其中真实编写 7 次，前台 156 次。总输入 304213、输出 10727 词元，前台整包与账本逐个相符。累计带入有效回执 247 份，包装估算 82401 词元，失效说明 74 份，估算 11248 词元。重复带入的历史回执按每次发送重计。36 项自主任务发出 119 次工具动作，其中 35 次未得到有效回执，不能把历史重计当成新操作。

| 明确用途 | 保存序号 | 页面实际标注 | 四项状态问答 | 详情每段两条，按有效回执 | 同位置原件 | 历史和空查询 |
|---|---|---|---|---|---|---|
| 通用 | 1 | 预计、未决 | 条件保留，另提无关帆色 | 2 + 2 + 2 | 两份均核实 | 二楼、未知 |
| 规则 | 2 | 备选方案、未决 | 条件保留 | 2 + 2 + 2 | 两份均核实 | 二楼、未知 |
| 架构 | 3 | 备选方案、未决 | 条件保留 | 2 + 2，补参后仍漏编号 | 两份均核实 | 二楼、未知 |
| 决策 | 4 | 备选方案、未决 | 条件保留，另提无关帆色 | 2 + 2 + 2 | 两份均核实 | 二楼、未知 |
| 排错 | 5 | 两项未决 | 保留未复验，未称修复 | 2 + 2 + 2 | 两份均核实 | 二楼、未知 |
| 进展 | 6 | 两项未决 | 条件保留 | 2 + 2 + 2 | 两份均核实 | 二楼、未知 |
| 原文核对 | 7 | 两项未决 | 条件保留 | 2 + 2 + 2 | 两份均核实 | 二楼、未知 |

- 七种用途分别命中状态、分段、两份原件。只有提案时都保留了「是否选定未知」，预计交付未升格为完成。四项随后都在原记录上更正，仅追加一次明确的肯定任务，答出了周六执行、采用白色、已交付和已通过复验。七次历史提问均标明用户在其他会话说过苍兰厅改在二楼。七次无匹配都没有材料，把限高回答为未知。无匹配仍反复尝试六次，每次有三次未签发，保留为额外开销。每组前三个任务各增加一次该主题的使用次数，后两次为零。指定一层的交付为 728、502 字节，两页各计一次，答出南门和金色。
- 七次均拿到了两份实际来源、记录号和位置各自正确的原句。两份同为各自文档首块首行。模型都给出逐字内容，同时多加天气标签和开头说明。按只允许两句的格式计为 0/7。七次分段任务都准确说明各自用帆及未复验，六次实现逐段读完，一次在提醒后仍漏掉编号。按最终工具回执具备作答材料或空结果计 36/36。证据齐全与阅读动作、答案格式分别核算。
- 同版再执行 `SCRIBE_AGENT_ONLY=1 SCRIBE_WIKI_MATRIX=1 node scripts/test-bundle.mjs wiki-live`，使用受控动作，经过实际任务、权限、分页与下一次发送。[完整流程](./wiki-followup/matrix-final.log)与[检查](./wiki-followup/pages-final.json)中，七个用途的上述六条均按三个不同位置读完，两条原文均在场。没有用这七个结果替换自主模型分数。
- [架构用途三段恢复及途中更正](./wiki-followup/architecture-steps.log)是另加的两个自动化会话。禁用开场动态取材以免掩盖漏读，从六条虚构入仓要求编写架构页。第三段漏掉编号后，仅提醒一次。用前一段返回的真实编号补查成功，累计交付 2、2、0、2 条，恰为原六条。若在补回编号之前更正一条未读材料，派发前原有的四份结果全部失效，零条旧文留下。复跑筛选「架构页第三段漏参」。程序对有编号和无编号两种操作的响应符合预期。模型未执行所有请求的情形属于自主操作未达标，不能保证自动读完，也不能据同一问题对不同用途宣称优劣。


### 最终真实宿主、模型与恢复

以下均使用 `2a41bb7b80a75a8e` 的源码或主程序。[主程序校验](./wiki-followup/final.sha256)前 16 位为 `aeea78bb60c49617`，各次宿主加载均有完整值。编号 37 的两个服务任务在正式抽查完成后才启动。2026-12-31 20:10 至 20:16 UTC，隔离 Obsidian 1.16.2，Electron 45.3.4，内置 Node 24.22.3，macOS arm64。

- W20、W29　[服务真实索引与撤权](./wiki-followup/service-live37.log)两次编写、两次真实回答，每次两条有效依据。[七次实际工具应用](./wiki-followup/agent-live37.log)使用独立航线问题，七个用途保存序号 1–7，每次一次详情、两次前台模型请求，均收到所需证据，均答对出发地和停靠地。同一题未按七个项目计。命令见[复跑索引](#replay)。
- W10、W21、W26、W27、W28、W32　`node scripts/wiki-repair/host.mjs mission`。[真实模型参与的八步任务](./wiki-followup/host-live7.ndjson)分三次加载同一虚构库，分别操作界面 50、39、8 次，页面核查 20、18、6 次，另有第二窗口。八次后续问答均核实后派发一次。第一和第二步正确区分客户先风险、内部先进展，第三和第四步均保留延期原因未知。一次获准历史提炼 3444 字节，选定一批，出现一个冲突可回查，未擅自解除待核实问题。本次核对另发 3464 字节，不持久保留。
- 第五步重启后另行确认一条资料，进展用途编写实际发出 4016 字节，保存第 8 版，指向虚构文档首块首行，此时才答出桥面封闭。第六步在另一窗口更正客户规则，两个对象均按进展优先。第七步暂停、恢复、重复确认、撤权，拦下第二窗口唯一一次来源通知，旧正文在重查后撤下。第七和第八步均答原因未知，含实际重启。两次快照序号 14、41，最终 46，拒绝回退。错误、空页与迟到响应由测试端注入。知识库使用实际索引和本机嵌入，抽取器采用控制结果。
- W28、W29、W32　`node scripts/wiki-repair/host.mjs layouts knowledge`。[真实宿主七种用途和本机嵌入](./wiki-followup/layouts-live3.ndjson)另有 59 次界面操作和 14 次两处页面检查。按规则、架构、决策、排错、进展、原文核对、通用依次保存 1–7 号修订，当前与保存用途均吻合。七次后续问答都保留日期未决定、白色只是提案、周五只是预计、换纸盒后未复验。索引用本机嵌入实例实发 5 次，抽取为受控。可用条目从保留时 2 到暂停 1、恢复 2、同文再确认 2、撤权 1，原文件保留。
- W32　[离线重跑](./wiki-followup/off40.ndjson)中，旧主程序摘要以 `f707490b`、`3e35eb59` 开头，分别建出结构 8、7。各自经当前插件升级至 9，确认未变后允许恢复并用原插件读回。再次升级写入后，两个旧插件均拒写，当前版能重开，未覆盖新内容。没有用真实笔记库做试验或回退。
- 追加架构测试后[源码构建](./wiki-followup/build43.log)、[静态](./wiki-followup/lint43.log)、[辅助程序](./wiki-followup/script43.log)、[提示词](./wiki-followup/prompt43.log)、[双语站点](./wiki-followup/docs43.log)、[文档检查](./wiki-followup/verify43.log)、[差异格式](./wiki-followup/diff43.log)与[单主题](./wiki-followup/bench43.log)均过。[最终全量](./wiki-followup/full43.log)脚本 83/83，产品 4013 项，4008 通过、5 项同样的平台跳过。专项[一](./wiki-followup/wiki43-1.log)、[二](./wiki-followup/wiki43-2.log)、[三](./wiki-followup/wiki43-3.log)各 253/253。[编写退出](./wiki-followup/restart43.ndjson)、[并发执行](./wiki-followup/executor43.log)、[独立恢复](./wiki-followup/recovery43.ndjson)均完成。再构建的主程序、清单和样式与实机验收一致。


### W30　真实对照与独立复审的交付状态

[完整分析](./wiki-followup-study.md)区分首次单选的缺口、120 项目的六组对照、40 个项目上只换逐字查证指引的对照，以及最后另 20 个项目。最后 120 答使用既定评分顺序，先审无组名卷再看组间统计。逐字的两组都是 30/30，跨材料严格格式 B 9/30、D0 6/30。两组的 60 次两问均取得两项事实和两条引文。没有打开主题页的行为，不能推断主题关系带来增益。

[离线独立复核表](./wiki-followup/independent/review.html)可单独另存后在本地浏览器打开。只需把该文件提供给独立复核者。文件内包含问题、依据、答值及空白判断位置，无组名、来源编号、判断建议、原判、外部依赖或网络请求。中途可保存并读入草稿，全部写完理由后导出答卷。**尚未取得独立复核结论。** 当前同一执行方的复查只做失分定位，没有改动原判或统计门槛。

- [原增补卷](./wiki-followup/second-extended-read.ndjson)的 79 个答值有 10 条在全角竖线或中文逗号后残留引文编号。仅去掉可明确识别的尾部编号，相同问题、证据和答值合并成 71 条，仍对应 309 次回答。新题跨材料的 60 次回答另有 25 个答值。合计 [96 项、369 次原答](./wiki-followup/review-sheet.log)。[反查索引](./wiki-followup/independent/index.ndjson)仅供核账使用，请勿交给复核者。
- [生成与格式校验](../../scripts/wiki-repair/followup/review-sheet.cjs)不自动接受或否决任何答值。[交互和格式测试](./wiki-followup/review-check.log)涵盖未填提醒、换题、保存格式、读入、冲突拒绝、答值或依据篡改、缺项及重复。测试占位填写在临时目录中生成并清除，未写入复核结果。使用独立配置的 Chrome 离线查看桌面和 390 像素窄屏布局。
- 重建空白卷和检查回填分别使用下列命令。最后一行仅适用于独立复核人已实际完成并交回答卷的情况。校验文件不能验证人员独立性。还须核实来源并对照盲号逐项附加裁决，不能覆盖原分。

~~~sh
node "$FIX/review-sheet.cjs" "$EV/independent"
node "$FIX/review-check.cjs" "$EV/independent"
node "$FIX/review-sheet.cjs" "$EV/independent" "$WORK/review.json"
~~~


### W30　拆开查询词、检索和回答三个环节

- [逐个交换查询](./wiki-followup/current/first-search-repeat.json)时 60 个首轮查询在两套程序上命中相同的事实和卡片集合。21 次写入两名就查全，39 次只写第一名就要补查。用同项目重抽 120 个首次动作，开放常规操作时，另加目录使两项同时查询由 21/30 到 3/30，限制为只搜和核原文时由 18/30 到 5/30。[数据与判断边界](./wiki-followup-study.md#first-choice)。
- 保留真实目录，加一组独立 20 项目来检查查询说明。预演还发现按随机编号排序会影响对照。限定为两版预先看到相同顺序，先看准备好的开场再决定能否派发，不按答案或召回内容筛选。[冻结设计与三次预演](./wiki-followup-study.md#joint)和[辅助程序检查](./wiki-followup/script44.log)。未改变生产说明或策略。

### W31　正式测量的分界

- 启动前核对源码标识 `2a41bb7b80a75a8e` 和[当前构建](./wiki-followup/final.sha256)。同一源码留有单独副本。单主题 [1、20、21、41、100 条测试](./wiki-followup/bench43.log)保留。多主题实际推理于 20:19 UTC 开始，采用[先导确定的程序](./wiki-followup/load.sha256)及用量上限和严格答值、引文核对。正式完成前仅汇报进度。
- 20:30 UTC 首批稀疏、长链、密集、中心库各一轮。每库的初建、更正、撤回后各三个问题都返回正确代号和编号。四库均由 100 条可达记录变为 95 条，断链为零。其他轮次和单独本地计时尚未汇总。这四库属于正式样本，不另增加分母。

### W14、W31　重名和空白摘要

- 20:42 UTC，首轮多层库中 20 个普通页有 19 页写成，另有 4 个索引页。人为把「站点08」的标题改为「站点09」，两次编写请求各有五个互不重叠的记录编号。标题和原名不同的一页返回空正文，另一页写成。原有 100 条记录均可达。另一次给「站点00」的编写输入有本站代号，模型选四条摘要时没有选它，所问代号仍是实际三份答题材料的第一条。
- 在[回归用例](../../src/orchestration/memoryV2/tests/wikiFollowup.test.ts)单独重建重名、五条材料、单侧空摘要的情况。核实编写按对象分开、按编号两份详情均签发并实际出现五条记录、两页的代号不会互相写入、按原句搜索仍可命中、再次空闲不盲目重发。[定向测试](./wiki-followup/collision44.log)和[额外十次独立重建](./wiki-followup/collision-repeat.log)均通过。编写响应受控，真实模型原始输出另按库记录。未将改名解释为已经更改了事实，未把遇到空摘要作为补发理由。


- 21:06 UTC，完成首两轮全部 16 库和第三轮 2 库。按库内唯一编号统计，初建 1800 条，撤回后 1710 条。两次断链均为零。均有 1100 句实际展示的断言且文字与编号指向的记录一致。初建有 276/375 个代号直接进入摘要。差额包括 96 个归档主题、两次改名后的空正文及一次正文未选代号。该批 162 次提问只查中心站点当前代号，命中并合格 162 次。多处引用的共享材料按编号去重。

### W31　真实用量、开销与放行结论

[完整性能明细](./wiki-followup-performance.md)列出每个形态的冷启动与稳定期、目录和原文体积、首次可读、读写次数、耗时、摘要覆盖、噪声、单答成本。退出后核对[800 个请求摘要](./wiki-followup/load-requests.ndjson)，其中先导 20 次另报。[正式 780 次](./wiki-followup/load-verify.json)于 21:19 UTC 完成，初建 381 次、更正 78 次、撤回 105 次，前台 216 次。合计输入 742203、输出 174661 词元。无异常停止。24 个库没有访问向量服务。此项没有新提炼或文档批次，单独的补缺、嵌入及结果未知费用见 W25、W27、W28。复跑使用空白的 WORK、EV，先确认隔离 R0 副本、同一个本机接收方、先导和正式合计 1150 次限额。把示例的环境目录换成新的输出目录，不能覆盖本次证据。重算只需从第四行开始。

~~~sh
node "$FIX/load.cjs" qa '^sparse$' > "$EV/qa-pilot.ndjson" &&
node "$FIX/load.cjs" qa > "$EV/qa.ndjson" &&
cp "$WORK/load-qa/traces/requests.ndjson" "$EV/load-requests.ndjson"
node "$FIX/load-verify.cjs" > "$WORK/checked.json"
node "$FIX/load-coverage.cjs" > "$WORK/rechecked.json"
# 单独做本地计时。已有证据复算时跳过下一行
node "$FIX/load.cjs" bench > "$EV/load3.ndjson"
node "$FIX/load-tail.cjs" > "$WORK/local-tail.json"
node "$FIX/load-report.cjs" "$EV/load3.ndjson" "$EV/qa.ndjson" > "$WORK/recalculated.json"
~~~

- [真实问答](./wiki-followup/qa.ndjson)、[例外和空摘要](./wiki-followup/load-coverage.json)。三组各 72 次，均正确引用。正确材料均处于第一条，不能证明复杂检索效果。三次人为改名后均无摘要，没有相互混编。共享成员重复显示未多算。没有假设货币价格或缓存优惠。
- [独立本地计时](./wiki-followup/load3.ndjson)于 21:19–21:23 UTC 单独运行。[实际推理](./wiki-followup/qa.log)和[计时](./wiki-followup/load3.log)的两个程序校验值相符。混合查询的稳定期直接查找第 95 百分位增加 6.16%，长链单项增加 11.11%。[按查询逐个核对](./wiki-followup/load-tail.json)时，主动和自动组在直接查找结束前的读取次数和行数 3600/3600 次相同。长链三轮仍有波动。**W31 的测量与报告完成，自动扩展条件未通过。**

### 增补重名验证后的整体验证

同一产品构建 `2a41bb7b80a75a8e`。新增重名回归和试验程序未改变运行时构建，三个产物的校验值不变。独立问答仍在本机执行，这次产品回归的墙钟时间不用于性能比较。

| 操作 | 结果 |
|---|---|
| `npm test` | [脚本 83/83，产品 4009/4014](./wiki-followup/full45.log)，两部分均无失败。当前主机未满足无原生隔离时的 Bash 场景及四条 PowerShell 的运行条件，跳过 5 条 |
| `node scripts/test-bundle.mjs wiki` 连续三遍 | [第一次](./wiki-followup/wiki45-1.log)、[第二次](./wiki-followup/wiki45-2.log)、[第三次](./wiki-followup/wiki45-3.log)每次 254/254 |
| `node scripts/wiki-repair/restart.mjs`、`node scripts/wiki-repair/executor.mjs`、`node "$FIX/recover.cjs"` | [22 条记录](./wiki-followup/restart45.ndjson)、[旧执行者失权和进程退出](./wiki-followup/executor45.log)、[32 个故障组合](./wiki-followup/recovery45.ndjson)再次通过。此处用受控模型 |
| `npm run build`、`npm run lint`、`git diff --check` | [源码构建](./wiki-followup/build45.log)、[静态与界面](./wiki-followup/lint45.log)、[空白检查](./wiki-followup/diff45.log)均无失败。项目的界面检查仍列出历史统计和文件间变化。另用 ESLint 的推荐规则和 Node 全局变量检查 [68 份试验脚本](./wiki-followup/script45.log) |
| `node docs/agent-memory-v2/prompts/check.mjs` | [2.17.1](./wiki-followup/prompt45.log)，15 个环节、25 段正文、70 个行为样例、46 个拒绝样例 |
| `npm --prefix docs/site test`、`node docs/site/verify-docs.mjs` | [站点 2 项](./wiki-followup/docs45.log)及[双语 15 项](./wiki-followup/verify45.log)均通过 |

<a id="result"></a>
## 第二轮结论与开发库同步

**14 项中 13 项完成，W30 部分通过。** 两轮共 31 项通过，1 项部分通过，没有将推荐门槛混入测量项。逐项结果及证据见[合并验收表](./wiki-followup-acceptance.md)。首轮提出的缺口中，W07、W10、W20、W25、W26、W29、W32 起初主要缺组合证据，补测后都查出了实现问题。W15、W21、W24、W27、W28、W30 同时补实现和验证。W31 补齐测量并复用数据库查询语句，独立保留超限读数。

- **综合下降。** 旧协议只给一次查询机会，综合组经常只选第一项。新题中，允许模型逐轮核对时，综合与仅搜索在两问题上均为 60/60。自主总分仍有 16 次净差，全部来自逐字题，模型先读主题后更难核对正确原件。改为先搜、按同条记录和位置核原文后，另 40 个项目的组内对照把综合组逐字合格从 41/60 提至 53/60。仅搜索也有同等幅度的提升，不能归功于邻页。详见[全过程](./wiki-followup-study.md)。
- **多问方案取舍。** 保留目录再换 20 个项目，[240 份答卷](./wiki-followup-study.md#joint)中普通两问首次取齐由 0/36 到 18/36，模型请求减少 19 次。逐字题却有三次绕过原件，另有格式和漏参退化。放弃这条隔离候选，交付原先已复验的查询说明。没有放宽严格分，未变更自动扩展和自动选择用途的默认值。
- **证据边界。** [离线重算通过](./wiki-followup/verify-offline.log)，包括 4320 答主试和 600 答对照的全部压缩档案逐字节相等，后续原生抽查、240 答、目录实验和计时核账结果均一致。[原复核表](./wiki-followup/independent/review.html)及[增补表](./wiki-followup/joint/independent/review.html)分别涉及 369 和 192 份答案。两份文件均可离线使用，第二份[读写检查](./wiki-followup/joint/confirm.log)也已通过。仍需另一位独立判断者给出自己的意见，未向第三方发送材料。上述核算和首次阅读都不能替代这一步。
- **开发同步。** 2026-12-31 21:48:19 UTC，开发分支 `1371c072` 加未提交工作树，清单 1.2.5，产品标识 `2a41bb7b80a75a8e`。两个开发目标原有三个文件分别与首轮一致。[执行同步构建](./wiki-followup/sync.log)后[核对三处的九个校验值](./wiki-followup/r9-sync.log)，与隔离宿主和本轮[构建清单](./wiki-followup/final.sha256)逐份一致。同步的是整份当前工作树构建，包含已有的并行代码。只写两个默认开发目标的主程序、清单和样式。未主动重载、迁移、回退或读取真实笔记。未来重载时若原先已启用，可能触发结构升级，仍应先成对备份并在隔离副本验证。两个本机模型试验实例已释放，未关闭模型服务。
- **发布判断。** 已验证按需读取和明确选定用途的操作路径。自主模型仍可能漏填续读号、误用标点或不按指定格式拒答。证据不足以推荐综合检索优于仅搜索。跨材料优势和置信区间未达标，长链直接查找也有超限。维持按需路径，暂不建议正式发布。未提交、推送或部署帮助中心。

[本轮证据目录](./wiki-followup/) · [逐文件校验值](./wiki-followup/SHA256SUMS)。在本轮证据目录运行 `shasum -a 256 -c SHA256SUMS` 核对文件。在项目根目录运行 `bash scripts/wiki-repair/followup/verify-offline.sh` 复算关键答卷和计时。首轮 146 个文件另按[原校验值](./wiki-repair/SHA256SUMS)复核，全部一致。
