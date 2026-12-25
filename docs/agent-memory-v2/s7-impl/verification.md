# 逐项验证索引

本页对应 [验收结果表](acceptance-results.csv)。行号指向归档的 [全量测试日志](evidence/exit-fix1/x1full.log)。在副本根目录运行 npm test 可重做自动测试。耗时及行号可以变化，按下方完整用例名匹配。测试在临时库使用虚构材料，协议适配器测试的网络收件端为本机夹具。

[真实桌面宿主](../s6-impl/evidence/fix2/README.md)、[本机模型实测及人工判读](evidence/local/metrics.md)、[实际生产包组成](evidence/exit-fix1/x1proof.log) 独立列证，自动测试不会自动重做桌面替换或本机模型请求。

## A5 逐项接线

|编号|交接点|实际核对|通过记录|
|---|---|---|---|
|1|部署和释放|只装配 V2 或全部停用。检查主服务、备用构造、句柄、取消及历史搜索，另见构建清单。|[第 1088–1089、1466–1468、1470–1473、1504–1506、2577–2580、2584–2587 行](evidence/exit-fix1/x1full.log#L1088)|
|2|目录、身份与数据库|真实路径和本机身份决定作用域。旧目录不可用不回落，数据库失败不假保存。|[第 1076、1095、2600–2603、2616 行](evidence/exit-fix1/x1full.log#L1076)|
|3|提交、排队与插话|缺失和明确拒绝分开保存，插话只收窄。接收方与用途逐项复核。|[第 642、1063–1066、1072、1101–1103、1114–1116、1625–1628、2604–2605 行](evidence/exit-fix1/x1full.log#L642)|
|4|入口隔离|普通对话按个人及本会话取材，计划只读，侧聊和委派不携带隐藏数据。|[第 1062、1135、1138、1216、1237–1242、1269、1380、2586 行](evidence/exit-fix1/x1full.log#L1062)|
|5|提取准入|预览、入队和实际执行检查任务终态、消息来源与授权。|[第 1069–1070、1387–1389、1399、1466、1507–1510、1629、1632 行](evidence/exit-fix1/x1full.log#L1069)|
|6|来源和撤回|已提交版本核对无编号消息、回执与同源分支。保留无关事实。|[第 1108–1110、1117–1118、1122–1124、1607–1609、2606–2609 行](evidence/exit-fix1/x1full.log#L1108)|
|7|工具与复核|声明、接口版本、授权、预览与确认分开核对，重试复核目标和版本。|[第 1193–1199、1205–1213、1216、1373–1386 行](evidence/exit-fix1/x1full.log#L1193)|
|8|工具窗口|按实际适配后清单覆盖首轮、上限、压缩、间接调用与恢复。|[第 1203、1232、1269、1379–1382、2587 行](evidence/exit-fix1/x1full.log#L1203)|
|9|模板与位置|固定规则和两个用户角色段独立裁剪，空段省略，旧标签仅兼容历史。|[第 1134–1137、1175–1178、3563–3566 行](evidence/exit-fix1/x1full.log#L1134)|
|10|历史投影与恢复|旧回执不能带来授权。新回执在发送前按标识及版本还原，缺段或过期省略。|[第 1140–1142、1155、1160、1220、1236–1253、1365–1372、3555–3556 行](evidence/exit-fix1/x1full.log#L1140)|
|11|实发与记录|区分计划、实际传输、重试、失败、保温和落盘。含敏感材料的请求记录省略正文。|[第 1217、1219、1264–1265、1622–1624、2560、3547、3549、3551、3565 行](evidence/exit-fix1/x1full.log#L1217)|
|12|历史、摘要与反馈|自动块和读写材料不复制进历史及摘要。老反馈只读，新反馈按本机操作及当前权限展示。|[第 626、655–666、1134、1138、1150、1201、1215、1237–1242、1264–1265、2586 行](evidence/exit-fix1/x1full.log#L626)|
|13|设置与用量|范围覆盖与用途独立保存。重开后保留拒绝，日月计数和月账本区分业务类别。|[第 1402、1463–1464、1552、1615、1617、2561–2563、2588–2599、2615、3568 行](evidence/exit-fix1/x1full.log#L1402)|
|14|向量与导入|前台只用已有索引，后台维护。旧主题不止首批一百份，混合历史目录只读预览。|[第 1163、1166、1169、1184、1440–1446、1454、1520–1523、2547–2553 行](evidence/exit-fix1/x1full.log#L1163)|

## 主规格补充断言

|索引|验收项|操作与断言|通过记录|
|---|---|---|---|
|补1|M03 M05 M09|关闭后提交、重启、拒绝与缺授权、禁学入口的两种完成态|[第 1063、1072、1101–1103、1388、1625–1628、2604–2605 行](evidence/exit-fix1/x1full.log#L1063)|
|补2|M06 M18 M19|重复确认、抢先写、取代/忘记撤销、清除后禁止撤销、同源与其他事实|[第 1104–1105、1112、1122、1193、1206–1207、1607–1609、2607、2612–2613 行](evidence/exit-fix1/x1full.log#L1104)|
|补3|M07 M11 M14|满额、两次插话、迟到并行结果，关闭尾块后的单次同步交付|[第 1139、1182、1190、1200、1204、1371 行](evidence/exit-fix1/x1full.log#L1139)|
|补4|M12 M15 M17|协议清单及换窗、恢复 17～20、常驻超过 16、空选择覆盖、混合签名和旧回执|[第 1141、1155、1160、1220、1236–1253、1269–1270、1365–1370、3566 行](evidence/exit-fix1/x1full.log#L1141)|
|补5|M13 M16 M22|取消、派发失败、重试、保温、业务次数和月账本|[第 1187–1190、1197、1212、1217、1219、1464、1552、3549、3565、3568 行](evidence/exit-fix1/x1full.log#L1187)|
|补6|M17 M19 M21|唯一虚构文本在准备、审计、摘要、故障和恢复时的去向，预览、实发与已保存的区分|[第 655–658、661–664、1134、1201、1215、1217、1264–1265、2560、3547、3551 行](evidence/exit-fix1/x1full.log#L655)|
|补7|M20 M23|旧主题超过百份、跨批、旧默认值与未完事务、数据库过新、备用构造|[第 1400–1401、1444–1446、1451–1454、1467–1468、1470–1473、1504–1506、1513、2548–2553、2616 行](evidence/exit-fix1/x1full.log#L1400)|
|补8|M24|空召回、空分析、格式错误、来源失效、评测无效及对照组答对|[第 1153、1180、1186、1196、1227–1228、2576、3554 行](evidence/exit-fix1/x1full.log#L1153)|

## 提示词规范 6.3 场景

|索引|验收项|操作与断言|通过记录|
|---|---|---|---|
|场1|M01 M02 M03 M04 M05|跨工作区、五类入口与提交后换址撤权|[第 1135、1138、1179–1180、1237–1242、1269、1373–1374、2586、2588–2605 行](evidence/exit-fix1/x1full.log#L1135)|
|场2|M06 M07 M08|无模型手工、长规则与独立关闭|[第 643、1136、1176–1178、1183、2614–2615 行](evidence/exit-fix1/x1full.log#L643)|
|场3|M09 M10 M11|截断与同源、向量降级及关联查找|[第 1147、1158、1169、1180、1184、1396、2606–2609、3548 行](evidence/exit-fix1/x1full.log#L1147)|
|场4|M12 M13 M14|快速、同步与并行深度，取消和无唤醒|[第 1185–1191、1200、1204、1209–1211、1379–1382 行](evidence/exit-fix1/x1full.log#L1185)|
|场5|M15 M16 M17|五次往返、一次重试、真实协议前缀及重启|[第 1137–1138、1140–1142、1217、1237–1242、1264–1265、1269、3563–3566 行](evidence/exit-fix1/x1full.log#L1137)|
|场6|M18 M19 M20|人工改动、撤回、导入与迟到回执|[第 1387–1395、1451–1453、1511–1516、2550–2553、2584–2585 行](evidence/exit-fix1/x1full.log#L1387)|
|场7|M21 M22 M23|发送页、失败状态、性能指标与存储故障|[第 1172–1174、1400–1401、1619、1621–1624、2560、2616 行](evidence/exit-fix1/x1full.log#L1172)|
|场8|M24|五类实测与人工核查|[第 2576、3554 行](evidence/exit-fix1/x1full.log#L2576)|

## 提示词规范 6.3 接入回归

|索引|验收项|操作与断言|通过记录|
|---|---|---|---|
|接1|M03 M12|固定声明、延迟工具与间接调用|[第 1203、1216、1232、1269、1379–1382 行](evidence/exit-fix1/x1full.log#L1203)|
|接2|M07 M15|转义、空段、卡片与双块实发|[第 1134、1175–1178、3563 行](evidence/exit-fix1/x1full.log#L1134)|
|接3|M12 M18|旧查询、旧写入、缺版本纠错、重复预览与重试|[第 1192–1194、1206–1207、1262、1373、1377、1381、1383–1386 行](evidence/exit-fix1/x1full.log#L1192)|
|接4|M13 M14|无候选、空选、无效引用、同步成功、并行超时与撤权|[第 1185–1191、1196–1197、1200、1204、1211–1212、1227–1228 行](evidence/exit-fix1/x1full.log#L1185)|
|接5|M16 M17|仅查询回执，双块关闭，重试、重启、保温与失效|[第 1217、1219、1237–1253、1264–1265、1369、3565 行](evidence/exit-fix1/x1full.log#L1217)|
|接6|M18 M19|人工先改、撤回来源或忘记后拒绝过期建议|[第 1390–1391、1395、1437、1521、1696、2584–2585 行](evidence/exit-fix1/x1full.log#L1390)|
|接7|M22 M24|未派发、未采用、采用、错误采用及对应原文|[第 1204、2560、2576、3549 行](evidence/exit-fix1/x1full.log#L1204)|

“场 7”及“场 8”的宿主和模型记录见上方两份独立证据。“接 7”同时核对实际传输、离线判定与原文片段。两次清单回答重复信息，人工计为未正确采用。6 次无目标回答的错误自动评分单独列为无效。

## 各主项索引

|编号|实测结果|通过记录|
|---|---|---|
|M01|可见集按个人与本区先过滤。跨区管理只读，详情、关系和深度选材复核范围。|[第 1179–1180、1195、1373–1374、2554、2600–2602 行](evidence/exit-fix1/x1full.log#L1179)|
|M02|别名按真实路径共享。父子、同名和分组分开，身份变化或失效目录不补权限。|[第 647、1076、1098–1099、2600–2603 行](evidence/exit-fix1/x1full.log#L647)|
|M03|入口矩阵分别验证双块、原生声明、直接与间接调用、拒绝持久化和学习资格。|[第 1062–1069、1072、1101–1103、1135、1216、1269、1379–1380、1388、1625–1628、2587 行](evidence/exit-fix1/x1full.log#L1062)|
|M04|侧聊、子代理和分叉不带入隐藏投递、调用及授权。普通材料和合法配对保留。|[第 1138、1215–1216、1237–1242、1264–1265、1268–1271、2586 行](evidence/exit-fix1/x1full.log#L1138)|
|M05|提交时拒绝不会复活，排队与插话只收窄。换址、换模型、撤回或旧设置晚到均复核。|[第 900、902、1063–1066、1072、1101–1103、1114–1116、1388、2581–2583、2588–2599、2604–2605、3546、3558–3559 行](evidence/exit-fix1/x1full.log#L900)|
|M06|无模型可新建、重排和取消常驻。确认校验整组版本、有效期和范围，重复确认不重复提交。|[第 643–646、1086、1104–1105、1112、1193、2555–2557、2564–2575、2610–2614 行](evidence/exit-fix1/x1full.log#L643)|
|M07|独立核对 199、200、20000、50000、超限与 1/10 条。封装计入预算，整条取舍。满三条后连续插话与迟到结果共用一个尾块。|[第 1136、1139、1176–1178、1182、1190、1200、1622–1624、2558–2560、2615 行](evidence/exit-fix1/x1full.log#L1136)|
|M08|新库默认 1200 / 800 / 3。覆盖、继承和旧预算预览保持其他范围独立，未自动授权。|[第 2555–2557、2561–2563、2615 行](evidence/exit-fix1/x1full.log#L2555)|
|M09|核对归档、无编号原话和同源分支。截断回执不晋级。自动队列和历史单次提炼分别核权。|[第 1063、1069–1070、1072、1101–1103、1122–1124、1388、1396、1399、1466、1507–1510、2606–2609 行](evidence/exit-fix1/x1full.log#L1063)|
|M10|已有向量正常工作。缺模型、超时、版本变化和索引损坏降级。另用本机 BGE 生成两条，四次查询只计算查询向量。|[第 1147、1154、1158、1163、1166、1169、1184、1440–1443、1520–1523、3560 行](evidence/exit-fix1/x1full.log#L1147)|
|M11|条件不符与已屏蔽来源被排除，活跃目标可带出相关证据。无关请求允许空召回，追加不突破默认三条。|[第 1139、1152–1153、1170–1171、1179–1182、1190、1208、1374、3548、3554 行](evidence/exit-fix1/x1full.log#L1139)|
|M12|固定工具随入口授权裁剪，满窗口和换窗按协议核对。旧查询快速兼容，旧写入被拒，确认或重试只生效一次。|[第 1203、1216、1220、1236–1243、1269–1270、1365–1382、1385–1386、2587 行](evidence/exit-fix1/x1full.log#L1203)|
|M13|无授权无调用。有效空选、无效引用、撤回、取消与耗尽分开，已派发、失败、重试、保温与业务计数分别核对。|[第 1185–1190、1196–1199、1209–1212、1219、1464、1552、3549、3568 行](evidence/exit-fix1/x1full.log#L1185)|
|M14|提前和迟到分别核对，失效不补发、不唤醒。关尾块时改为一次同步回执。尾块已满不虚报交付。|[第 660–664、1139、1190–1191、1200、1204、1211、1218、1227–1228、1371 行](evidence/exit-fix1/x1full.log#L660)|
|M15|真实协议组装核对顺序、角色、转义、空块省略及工具配对。常驻在历史后、任务前，动态块在收尾后。|[第 1134–1137、1141、1175–1178、1220、1237–1242、1269–1270、1365–1370、3563、3567 行](evidence/exit-fix1/x1full.log#L1134)|
|M16|同任务五次工具往返、一次重试与保温按连续字节比较。稳定段复用，下一轮无旧尾块累积。|[第 1137、1182、1217、1219、1264–1265、3549、3562、3564–3566 行](evidence/exit-fix1/x1full.log#L1137)|
|M17|恢复以原引用和版本为准。17～20 条回执、超过 16 条常驻、空选择、签名混批、旧别名、缺名与失效均覆盖。分叉重开、侧聊和子代理都省略混合签名调用对，保留普通参考内容。未签名对照仍成对。|[第 1138、1140–1142、1155、1160、1217、1220、1236–1253、1264–1265、1269–1270、1365–1372、2586、3547–3548、3551、3555–3556、3566 行](evidence/exit-fix1/x1full.log#L1138)|
|M18|临时材料和引用指令不固化，提取、整理与人工冲突按版本处理。重复投递和迟到建议无二次写入。|[第 1104–1105、1193、1383–1391、1396–1398、1427、1457、1696、2534、2612–2613 行](evidence/exit-fix1/x1full.log#L1104)|
|M19|撤销按目标和版本核对。清除后不可撤销。同源分支、主题、索引和在途任务均失效，其他独立事实和原聊天保留。|[第 1105、1108–1110、1119、1122–1124、1217、1391、1395、1452、1521、1607–1609、2584–2585、2607、2612–2613、3547、3551 行](evidence/exit-fix1/x1full.log#L1105)|
|M20|超百份主题、历史根、旧事务和同源跨批均覆盖。中途失败无半批，更新后撤销受版本保护。回退停用两版且保留两侧数据。|[第 1088–1089、1444–1446、1451–1454、1467–1468、1470–1473、1504–1506、1511–1516、1642、1644–1645、1647–1650、1652–1655、2547–2553、2577–2580、2616 行](evidence/exit-fix1/x1full.log#L1088)|
|M21|正常桌面宿主 48 个页面组合、6 次键盘定位、9 个补充场景。核对深浅色、导出、跨区只读、有效期和发送状态。|[第 643、655–668、1217、2558–2560、2564–2575、3547、3551 行](evidence/exit-fix1/x1full.log#L643)|
|M22|三种模式各 6 题、各测冷暖。普通轮零前置生成，36 次无检索超时。双块冷暖检索 P95 分别 11.07 / 10.55 毫秒。|[第 1172–1174、1187、1219、1464、3549、3564–3565、3568 行](evidence/exit-fix1/x1full.log#L1172)|
|M23|关闭及数据库不可用时，知识库、历史搜索、普通聊天、小说记忆各自可用。过新版关闭写入，不启旧服务。|[第 1088–1089、1400–1401、1470–1471、1504–1506、1619、1621、2553、2587、2616 行](evidence/exit-fix1/x1full.log#L1088)|
|M24|五类题均有对照。双块必要证据 8/8，事实 4/4，无依据 2/2，行为机器 4/4、人工 2/4。无关误用 0/2，常驻无关注入 4/4。|[第 1153、1180、1186、1196、1204、1227–1228、2560、2576、3554 行](evidence/exit-fix1/x1full.log#L1153)|

## 归档行号和实际用例

每条记录均从本轮日志按用例名匹配。没有将跳过项或历史红测列为通过。

|行号|用例或测量|
|---|---|
|[626](evidence/exit-fix1/x1full.log#L626)|旧召回索引和复盘事件不再订阅，历史只读反馈不得重读轨迹正文|
|[642](evidence/exit-fix1/x1full.log#L642)|界面共同提交与排队入口捕获 V2 授权并持久化；旧模式停用且旧授权不可用|
|[643](evidence/exit-fix1/x1full.log#L643)|记忆 V2 最小管理表单：无模型新建常驻、预览确认、调序、编辑冲突、停用恢复、忘记撤销、二次确认清除与跨区只读|
|[644](evidence/exit-fix1/x1full.log#L644)|修复9（重建）：预览后改内容或作用域必须重新预览；编辑完整保存常驻/期限/分类；遗忘后可清除且重启仍可撤销|
|[645](evidence/exit-fix1/x1full.log#L645)|修复9/10（重建）：普通对话上下文绑定、路径校验与 V2 不可用时不回退旧管理器|
|[646](evidence/exit-fix1/x1full.log#L646)|S2-FIX2 修复2：真实表单扩大共享只生成确认短摘要，新增常驻/扩大范围必须预览并显式确认，改字段后重确认|
|[647](evidence/exit-fix1/x1full.log#L647)|S2-FIX2 修复3：真实宿主入口保留签名工作区；活动会话缺失有效绑定时拒绝而非补库根|
|[655](evidence/exit-fix1/x1full.log#L655)|记忆 V2 写入预览在确认前明确未保存，确认与取消只提交一次|
|[656](evidence/exit-fix1/x1full.log#L656)|记忆 V2 写入预览取消后不保存，不把预览显示为已保存|
|[657](evidence/exit-fix1/x1full.log#L657)|S4-FIX2-UI1：旧格式写入反馈只读，V2 写入反馈保留撤销|
|[658](evidence/exit-fix1/x1full.log#L658)|S4-FIX2-UI2：预览回执确认后按本地操作记录刷新反馈，撤销后旧凭据失效|
|[659](evidence/exit-fix1/x1full.log#L659)|S4-FIX2-UI3：原任务面板调用深度结果接口显示状态与最小事实，并订阅深度变更|
|[660](evidence/exit-fix1/x1full.log#L660)|S4-FIX3-6a：真实并行深度结果在有效任务面板中可见，任务释放后失效|
|[661](evidence/exit-fix1/x1full.log#L661)|S4-FIX3-6b：真实任务面板在深度授权撤销后失效|
|[662](evidence/exit-fix1/x1full.log#L662)|S4-FIX4-6a：同一已挂载 DeepMemoryPanel 在遗忘条目、关闭总开关、关闭深度授权、屏蔽来源、中途收窄授权及切换范围后实时清除已显示事实与卡片|
|[663](evidence/exit-fix1/x1full.log#L663)|S4-FIX4-6b：DeepMemoryPanel 防止早先较慢的异步刷新覆盖后到的失效状态|
|[664](evidence/exit-fix1/x1full.log#L664)|S4-FIX4-6c：撤权通知先清除已显示的材料，即使后续读取尚未返回|
|[665](evidence/exit-fix1/x1full.log#L665)|S4-FIX1-UI1：写入预览展示范围、容量与超额，明确勾选共享和常驻，关闭弹窗即取消待办|
|[666](evidence/exit-fix1/x1full.log#L666)|S4-FIX1-UI2：聊天反馈解析新写入回执字段，仅 applied 显示，撤销绑定本地凭据；旧格式反馈只读|
|[667](evidence/exit-fix1/x1full.log#L667)|M21 导出前重核当前范围、版本和来源，文件内容按纯文本展示，跳过已停用的记录|
|[668](evidence/exit-fix1/x1full.log#L668)|S6-FIX2 导出两次核对失效来源、依赖、当前时间和并发屏蔽|
|[900](evidence/exit-fix1/x1full.log#L900)|记忆绑定已授权模型接收方：错误实际地址被拒绝，正确地址、重试复核和插话都被覆盖|
|[902](evidence/exit-fix1/x1full.log#L902)|提交、排队、插话与续作无法借旧开关和旧快照自动授权|
|[1062](evidence/exit-fix1/x1full.log#L1062)|入口权限矩阵与工具声明固定：主 Agent、普通对话、计划各自收窄，受限入口完全关闭|
|[1063](evidence/exit-fix1/x1full.log#L1063)|明确允许、明确拒绝与旧记录无信息三种授权状态持久化且重启后保持|
|[1064](evidence/exit-fix1/x1full.log#L1064)|授权绑定实际接收方与目标版本、来源版本：换模型、地址、指纹、目标或工作区即失效|
|[1065](evidence/exit-fix1/x1full.log#L1065)|撤权、总开关关闭作废授权，重新打开后不恢复；换目标需新提交|
|[1066](evidence/exit-fix1/x1full.log#L1066)|插话只收窄不扩权；普通对话与旧任务无授权不受老开关影响|
|[1067](evidence/exit-fix1/x1full.log#L1067)|深度与自动提取分别授权并绑定各自接收方；普通允许主模型不等于允许转交另一模型|
|[1068](evidence/exit-fix1/x1full.log#L1068)|本轮不用记忆在本地识别并排除引用，不误触发翻译引述|
|[1069](evidence/exit-fix1/x1full.log#L1069)|自动学习准入：仅主 Agent 已授权完成任务；普通对话与计划两种完成态均排除|
|[1070](evidence/exit-fix1/x1full.log#L1070)|历史提炼：预览列出可用与不可用原因，单次明示授权才可入队，明确拒绝与排除跳过|
|[1072](evidence/exit-fix1/x1full.log#L1072)|提交入口捕获授权并随真实会话请求落盘；重启后明确拒绝仍有效，老任务不补授权|
|[1076](evidence/exit-fix1/x1full.log#L1076)|修复4：目录改名、换工作区会话、跨区来源/派生、关系与纠正后派生失效|
|[1086](evidence/exit-fix1/x1full.log#L1086)|修复8：常驻多轮切换、重排、纠正后独立创建与非法期限/作用域拒绝|
|[1088](evidence/exit-fix1/x1full.log#L1088)|修复10：选择 V2 但服务缺失时旧开关不能启用旧写入，运行中切换不混用管线|
|[1089](evidence/exit-fix1/x1full.log#L1089)|修复10a：真实服务启动只装配 V2 或停用，不再创建旧服务|
|[1095](evidence/exit-fix1/x1full.log#L1095)|S2-FIX2 修复1：默认回滚日志与 WAL 模式下迁移失败恢复窗口内另一连接的提交必须保留|
|[1098](evidence/exit-fix1/x1full.log#L1098)|S2-FIX2 修复3a：真实服务要求目录签名；界面上下文转换不得丢弃签名字段|
|[1099](evidence/exit-fix1/x1full.log#L1099)|S2-FIX2 修复4a：同工作区跨会话、任务版本变化、受限入口与管理视图隔离；派生校验范围/过期/证据|
|[1101](evidence/exit-fix1/x1full.log#L1101)|S2-FIX2 修复6a：排队授权撤销或缺失时转为插话不得重新授予读取；控制器传递队列约束|
|[1102](evidence/exit-fix1/x1full.log#L1102)|S2-FIX2 修复6b：本轮不用记忆插话收窄跨重启保持，后续插话不能重新扩大权限|
|[1103](evidence/exit-fix1/x1full.log#L1103)|S2-FIX2 修复6c：已捕获并撤销的提交授权不被控制器重新捕获替换；普通对话恢复不附加库根|
|[1104](evidence/exit-fix1/x1full.log#L1104)|S2-FIX2 修复8a：显式操作号绑定动作、目标及归一化内容；不同内容或目标同号冲突|
|[1105](evidence/exit-fix1/x1full.log#L1105)|S2-FIX2 修复8b：撤销保存并核对类别、常驻配置版本；遗忘撤销准确解除本次屏蔽|
|[1108](evidence/exit-fix1/x1full.log#L1108)|S2-FIX3 修复3a：共享来源排除传播到全部引用记录、派生与依赖并跨重启保持|
|[1109](evidence/exit-fix1/x1full.log#L1109)|S2-FIX3 修复3b：停用后权限收窄不得直接恢复；依赖未就绪也不能恢复|
|[1110](evidence/exit-fix1/x1full.log#L1110)|S2-FIX3 修复3c：彻底清除上游保留无正文失效事实，下游复核与多级依赖不能绕过|
|[1112](evidence/exit-fix1/x1full.log#L1112)|S2-FIX3 修复5：去重覆盖主体主题等全部持久化内容；跨范围取代重复确认只落一次且版本变化冲突|
|[1114](evidence/exit-fix1/x1full.log#L1114)|S2-FIX3 修复1b：插话收窄持久作用于整条任务授权链；后续插话与父链判定不能恢复|
|[1115](evidence/exit-fix1/x1full.log#L1115)|S2-FIX3 修复1c：连续两次插话（先允许后本轮禁用）收窄整个任务链并跨重启保持，重启后学习与后续插话不能恢复|
|[1116](evidence/exit-fix1/x1full.log#L1116)|S2-FIX3 修复1d：预捕获直接提交补齐绑定后核对实际输入与模型，已禁用或换模型不得保存旧允许快照|
|[1117](evidence/exit-fix1/x1full.log#L1117)|S2-FIX3 修复3d：真实会话编辑改写原话、分叉与会话删除触发来源和依赖复核|
|[1118](evidence/exit-fix1/x1full.log#L1118)|S2-FIX3 修复3e：真实来源排除事件触发记忆 V2 来源与记录失效|
|[1119](evidence/exit-fix1/x1full.log#L1119)|S2-FIX4 依赖1a：停用或忘记下游后清除前提，恢复、撤销与跨重启均不能使其复活|
|[1122](evidence/exit-fix1/x1full.log#L1122)|S2-FIX4 来源2a：会话来源自填分支不能绕过屏蔽，同源分叉仍受屏蔽，独立事实和重启正常|
|[1123](evidence/exit-fix1/x1full.log#L1123)|S2-FIX4 来源2b：会话、任务、消息、回执四类来源的自填分支声明均不能绕过屏蔽，独立来源正常|
|[1124](evidence/exit-fix1/x1full.log#L1124)|S2-FIX4 来源2c：复核重新计算真实谱系，伪造自填分支来源在重启后失效且不能引用常驻|
|[1134](evidence/exit-fix1/x1full.log#L1134)|S3-WIRING 1：真实产品组装的主模型规则、双块位置、转义、至多一份、空省略与历史摘要剔除|
|[1135](evidence/exit-fix1/x1full.log#L1135)|S3-WIRING 2：真实会话入口矩阵、本轮禁用、总开关关闭、工作区隔离与真实接收方|
|[1136](evidence/exit-fix1/x1full.log#L1136)|S3-WIRING 3：低剩余上下文先整条裁动态再裁低优先级常驻，保留任务消息与工具回执|
|[1137](evidence/exit-fix1/x1full.log#L1137)|S3-WIRING 4：同轮 5 次工具往返复用选择与单份动态块；派发前撤权重建；预览/取消不报送达；暂停恢复按原版本重建|
|[1138](evidence/exit-fix1/x1full.log#L1138)|S3-WIRING 5：侧聊不继承任何记忆块与授权，分叉后按新任务重新选择而不复制旧自动块|
|[1139](evidence/exit-fix1/x1full.log#L1139)|S7 M07/M11/M14 默认三条已满，两次真实插话后并行结果不能挤入第二个尾块或冒充送达|
|[1140](evidence/exit-fix1/x1full.log#L1140)|S3-DELIVERY 1：新格式交付只存编号、版本、来源指纹、范围、顺序与绑定，不复制正文|
|[1141](evidence/exit-fix1/x1full.log#L1141)|S3-DELIVERY 2：超过 16 条常驻合法、分段校验原子恢复、缺段整份失效|
|[1142](evidence/exit-fix1/x1full.log#L1142)|S3-DELIVERY 3：同任务恢复按原版本核验；版本变化、撤权、配置或模板失效不偷偷替换；空选择覆盖旧选择|
|[1147](evidence/exit-fix1/x1full.log#L1147)|S3-FIX1 5：可选向量共用截止时间、超时前不启动计算，复用与拒绝不扫全库|
|[1150](evidence/exit-fix1/x1full.log#L1150)|S3-FIX1 8：上下文组成独立识别常驻与动态两个新块|
|[1152](evidence/exit-fix1/x1full.log#L1152)|S3-FIX2 4：事件日期独立于生效时间，指定日期筛选统一作用于常驻与动态，未知日期安全省略|
|[1153](evidence/exit-fix1/x1full.log#L1153)|S3-FIX2 5：无“取消”的目标替换、无关请求不借近期对话召回，事实去重保护符号条件与来源|
|[1154](evidence/exit-fix1/x1full.log#L1154)|S3-FIX2 6：向量同步超时与取消不接纳迟到结果，无关来源并发核验不再串行|
|[1155](evidence/exit-fix1/x1full.log#L1155)|S3-FIX2 7：同锚点重复提交恢复去重、按最新提交边界取选择、续做继承已提交签名|
|[1158](evidence/exit-fix1/x1full.log#L1158)|S3-FIX3 4：同步向量计算隔离到独立线程，超时不阻塞墙钟；取消后不计算不缓存|
|[1160](evidence/exit-fix1/x1full.log#L1160)|S3-FIX3 6：恢复只接受最新一次完整提交，旧选择不能越过完整空选择拼回复活|
|[1163](evidence/exit-fix1/x1full.log#L1163)|S3-FIX4 1a：依赖外部状态的同步阻塞向量计算与可用性检查提前跳过，不阻塞超过 200ms 且保留文本检索|
|[1166](evidence/exit-fix1/x1full.log#L1166)|S3-FIX4 1b：自包含同步 400ms 可用性检查受共同截止时间控制；取消不触发计算；纯函数正常模型保留|
|[1169](evidence/exit-fix1/x1full.log#L1169)|S3-FIX4 1c：隔离能力缺失时大索引与非隔离计算不退回主线程同步执行，提前跳过并保留文本检索|
|[1170](evidence/exit-fix1/x1full.log#L1170)|S3-FIX4 2：连续多次目标替换清除失效日期、取消词与查询向量影响，不额外调用向量模型且无匹配允许零条|
|[1171](evidence/exit-fix1/x1full.log#L1171)|S3-FIX4 3：第二次异步来源回调中新建冲突关系，准备、派发复核与恢复均立即剔除原条目|
|[1172](evidence/exit-fix1/x1full.log#L1172)|S3-LATENCY cold_median_ms=23.52 cold_p95_ms=27.72 hot_median_ms=12.27 hot_p95_ms=14.71|
|[1173](evidence/exit-fix1/x1full.log#L1173)|S3-LATENCY optional_vector_timeout_ms=205.72 status=timeout|
|[1174](evidence/exit-fix1/x1full.log#L1174)|S3-LATENCY 1：冷/热本地检索延迟、预算与安全降级路径及 200ms 可选分支上限|
|[1175](evidence/exit-fix1/x1full.log#L1175)|S3-PROMPT 1：主模型固定规则、两个模板与规范导出一致且版本固化|
|[1176](evidence/exit-fix1/x1full.log#L1176)|S3-PROMPT 2：卡片与双块转义、包装层数、解码还原与空结果省略|
|[1177](evidence/exit-fix1/x1full.log#L1177)|S3-PROMPT 3：独立预算包含包装、引用与消息开销，超限整条跳过不截断|
|[1178](evidence/exit-fix1/x1full.log#L1178)|S3-PROMPT 4：表单预算预览与真实请求容量使用同一计量口径（包装、引用、消息开销）|
|[1179](evidence/exit-fix1/x1full.log#L1179)|S3-QUICK 1：入口权限矩阵、作用域隔离、开关与真实接收方绑定|
|[1180](evidence/exit-fix1/x1full.log#L1180)|S3-QUICK 2：可见集合先过滤再排序；失效、过期、条件、冲突、关系与单层扩展|
|[1181](evidence/exit-fix1/x1full.log#L1181)|S3-QUICK 3：候选上限 20、稳定排序与条数上限；常驻与动态独立关闭不借道|
|[1182](evidence/exit-fix1/x1full.log#L1182)|S3-QUICK 4：同任务快照复用、插话局部更新、任务变化、授权收窄、来源撤回与手工更正|
|[1183](evidence/exit-fix1/x1full.log#L1183)|S3-QUICK 5：常驻多条目（超过 16 条）、分组顺序、调序、跨会话下一轮复用与变更失效|
|[1184](evidence/exit-fix1/x1full.log#L1184)|S3-QUICK 6：本地 BGE 已有向量分支可降级、200ms 上限、迟到隔离、身份与版本校验、不补库不联网|
|[1185](evidence/exit-fix1/x1full.log#L1185)|S4-DEEP 1：未授权或未配置接收方不调用模型；同步深度使用固定两段请求并核对引用|
|[1186](evidence/exit-fix1/x1full.log#L1186)|S4-DEEP 2：正常空选、无效引用、协议损坏与错误引用分别处理|
|[1187](evidence/exit-fix1/x1full.log#L1187)|S4-DEEP 3：未确定派发的取消保留额度、派发后失败仍计额度；并行深度只按同任务同绑定交付一次|
|[1188](evidence/exit-fix1/x1full.log#L1188)|S4-DEEP 4：按本机自然日与自然月重置额度，超额不预留也不调用模型|
|[1189](evidence/exit-fix1/x1full.log#L1189)|S4-DEEP-WIRING 1：真实查询工具深度模式经独立审批与固定两段请求；回执正文不落会话，重启后安全变为失效回执|
|[1190](evidence/exit-fix1/x1full.log#L1190)|S4-DEEP-WIRING 2：深度审批取消不调用模型；关闭尾块后并行深度改为同步回执|
|[1191](evidence/exit-fix1/x1full.log#L1191)|S4-DEEP-WIRING 3：并行深度结果只在下一次已有请求动态块交付一次，且不超出动态条数|
|[1192](evidence/exit-fix1/x1full.log#L1192)|S4-FIX1-1：写入授权绑定真实直接输入区间、动作、唯一对象、内容与预取消|
|[1193](evidence/exit-fix1/x1full.log#L1193)|S4-FIX1-2：确认与取消原子互斥、身份绑定、跨区列表、授权绑定与重试去重|
|[1194](evidence/exit-fix1/x1full.log#L1194)|S4-FIX1-3：彻底清除与终结待办无残留正文，反馈刷新、遗忘与撤权后不泄露凭据|
|[1195](evidence/exit-fix1/x1full.log#L1195)|S4-FIX1-4：查询、按编号读取、深度选材与回执复核共享有效性判定与交集|
|[1196](evidence/exit-fix1/x1full.log#L1196)|S4-FIX1-5：深度输入零卡不外发、混合伪造引用裁减、全快照核对、原文许可与回执权限|
|[1197](evidence/exit-fix1/x1full.log#L1197)|S4-FIX1-6：超时、撤权与暂停及时中止，跨日月按原预留键原子释放与面板释放|
|[1198](evidence/exit-fix1/x1full.log#L1198)|S4-FIX1-7：回执绑定当前任务/调用号/令牌与分段容量、混段和重复校验|
|[1199](evidence/exit-fix1/x1full.log#L1199)|S4-FIX1-W1：真实工具执行器的深度外发权限、审批材料与发送地址核对|
|[1200](evidence/exit-fix1/x1full.log#L1200)|S4-FIX1-W2：同步深度不重复进尾块、不标并行交付；并行结果只交付一次且 pending 不变 stale|
|[1201](evidence/exit-fix1/x1full.log#L1201)|S4-FIX1-W3：敏感工具参数不进入会话、审计、审批与撤权后历史，摘要排除写入回执|
|[1203](evidence/exit-fix1/x1full.log#L1203)|S4-FIX1-W5：工具硬上限优先保留控制与固定工具，超出按优先级裁减；不可用与未声明调用均拒绝|
|[1204](evidence/exit-fix1/x1full.log#L1204)|S4-FIX1-W6：未发出与无后续请求时不标记并行交付；关闭自动块时只保留主动回执|
|[1205](evidence/exit-fix1/x1full.log#L1205)|S4-FIX2-1：写入授权识别否定、对象与正文边界、歧义指代、预取消与撤销唯一绑定|
|[1206](evidence/exit-fix1/x1full.log#L1206)|S4-FIX2-2：错误身份不改原待办，跨实例并发、授权变化与中断恢复保持一致|
|[1207](evidence/exit-fix1/x1full.log#L1207)|S4-FIX2-3：预览确认后刷新持久记录与本地反馈，撤销后旧凭据失效且重复标记正确|
|[1208](evidence/exit-fix1/x1full.log#L1208)|S4-FIX2-4：冲突先在已获准有效集合解决，再施加日期、编号、问题等收窄条件|
|[1209](evidence/exit-fix1/x1full.log#L1209)|S4-FIX2-5：深度原文许可持续复核到发送与传输前，并校验收件地址与路由证明|
|[1210](evidence/exit-fix1/x1full.log#L1210)|S4-FIX2-6：深度以裁减后实际发送材料为唯一快照，裁掉卡片引用无效，遗忘已发送未选卡片使回执失效|
|[1211](evidence/exit-fix1/x1full.log#L1211)|S4-FIX2-7：任务结束统一释放分析与回执缓存，释放后投影失效且迟到结果不交付|
|[1212](evidence/exit-fix1/x1full.log#L1212)|S4-FIX2-8：未确定派发取消保留额度，已派发读取撤权及时中断等待|
|[1213](evidence/exit-fix1/x1full.log#L1213)|S4-FIX2-9：回执严格核对调用/授权/模板/别名，分段重组校验唯一性总数与单段容量|
|[1215](evidence/exit-fix1/x1full.log#L1215)|S4-FIX2-W2：敏感记忆参数不进入会话文件、历史请求与关闭记忆后的上下文|
|[1216](evidence/exit-fix1/x1full.log#L1216)|S4-FIX2-W3：普通模式未声明工具直接与间接调用均被拒绝，合法延迟发现仍可用|
|[1217](evidence/exit-fix1/x1full.log#L1217)|S4-FIX2-W4：仅主动回执无自动块时真实重试、重启与审计记录脱敏|
|[1218](evidence/exit-fix1/x1full.log#L1218)|S4-FIX2-W5：真实非空并行深度结果在任务内可经面板接口取得，不额外唤醒请求且任务释放后失效|
|[1219](evidence/exit-fix1/x1full.log#L1219)|S4-FIX2-W6：仅主动回执无自动块时真实保温重放不新增业务交付，撤权后取消|
|[1220](evidence/exit-fix1/x1full.log#L1220)|S4-FIX2-W7：混合签名批次经真实协议转换后保持调用配对且不泄漏敏感参数|
|[1227](evidence/exit-fix1/x1full.log#L1227)|S4-FIX3-5b：并行发送两条只选一条后遗忘未选材料，面板与待交付接口同时失效|
|[1228](evidence/exit-fix1/x1full.log#L1228)|S4-FIX3-5c：分析完成后新增冲突、任务释放后结果与待交付接口均失效|
|[1232](evidence/exit-fix1/x1full.log#L1232)|S4-FIX3-3b：35 个工具只搜索 Extra1 后，未声明的 ListConversations 不得经 call_tool 执行|
|[1236](evidence/exit-fix1/x1full.log#L1236)|S4-FIX3-9：真实签名协议转换中混合记忆批次整批省略且普通正文与结果保留|
|[1237](evidence/exit-fix1/x1full.log#L1237)|S7 M12/M15/M17 混合批次的实际协议与普通材料 fork|
|[1238](evidence/exit-fix1/x1full.log#L1238)|S7 M12/M15/M17 混合批次的实际协议与普通材料 side|
|[1239](evidence/exit-fix1/x1full.log#L1239)|S7 M12/M15/M17 混合批次的实际协议与普通材料 child|
|[1240](evidence/exit-fix1/x1full.log#L1240)|S7 M12/M15/M17 混合批次的实际协议与普通材料 unsigned-fork|
|[1241](evidence/exit-fix1/x1full.log#L1241)|S7 M12/M15/M17 混合批次的实际协议与普通材料 unsigned-side|
|[1242](evidence/exit-fix1/x1full.log#L1242)|S7 M12/M15/M17 混合批次的实际协议与普通材料 unsigned-child|
|[1243](evidence/exit-fix1/x1full.log#L1243)|S4-FIX3-10：同一任务暂停并重启恢复时仍按原引用还原工具回执|
|[1244](evidence/exit-fix1/x1full.log#L1244)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 true direct|
|[1245](evidence/exit-fix1/x1full.log#L1245)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 true unnamed|
|[1246](evidence/exit-fix1/x1full.log#L1246)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 true mismatch|
|[1247](evidence/exit-fix1/x1full.log#L1247)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 true indirect|
|[1248](evidence/exit-fix1/x1full.log#L1248)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 true alias|
|[1249](evidence/exit-fix1/x1full.log#L1249)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 false direct|
|[1250](evidence/exit-fix1/x1full.log#L1250)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 false unnamed|
|[1251](evidence/exit-fix1/x1full.log#L1251)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 false mismatch|
|[1252](evidence/exit-fix1/x1full.log#L1252)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 false indirect|
|[1253](evidence/exit-fix1/x1full.log#L1253)|S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 false alias|
|[1262](evidence/exit-fix1/x1full.log#L1262)|S4-FIX4-3c：重试复用同一预览不解除首次取消绑定，过期或争抢确认时取消均不提交|
|[1264](evidence/exit-fix1/x1full.log#L1264)|S4-FIX4-1a：关闭两个自动块后，真实 Anthropic Messages 适配器单次合法查询与合法写入必须正常交付调用编号与原生 JSON 回执|
|[1265](evidence/exit-fix1/x1full.log#L1265)|S4-FIX4-1b：真实 Anthropic Messages 协议下重试、同任务暂停重启恢复与保温均保留合法回执，历史混合签名批次整批省略|
|[1268](evidence/exit-fix1/x1full.log#L1268)|S4-FIX4-8b：真实会话中旧式 MemorySave 与畸形/嵌套敏感间接调用不留存在会话文件、审计与关闭记忆后的历史请求|
|[1269](evidence/exit-fix1/x1full.log#L1269)|S4-FIX4-MATRIX：真实协议适配下入口矩阵、专用清单、满窗口、硬上限、压缩重建与重启组合验证|
|[1270](evidence/exit-fix1/x1full.log#L1270)|S4-FIX4-1c：实际签名混合响应在当前任务交付两对结果，重开进入历史后整批省略并保留普通读取结果|
|[1271](evidence/exit-fix1/x1full.log#L1271)|S4-FIX4-8c：辅助模型成功与中断时，工具分片、原始回复与诊断均不保留旧式嵌套记忆内容|
|[1365](evidence/exit-fix1/x1full.log#L1365)|S4-RECEIPT 1：17 条查询回执只保存引用并在重启后完整恢复；混合工具批次保持配对|
|[1366](evidence/exit-fix1/x1full.log#L1366)|S4-RECEIPT 1：18 条查询回执只保存引用并在重启后完整恢复；混合工具批次保持配对|
|[1367](evidence/exit-fix1/x1full.log#L1367)|S4-RECEIPT 1：19 条查询回执只保存引用并在重启后完整恢复；混合工具批次保持配对|
|[1368](evidence/exit-fix1/x1full.log#L1368)|S4-RECEIPT 1：20 条查询回执只保存引用并在重启后完整恢复；混合工具批次保持配对|
|[1369](evidence/exit-fix1/x1full.log#L1369)|S4-RECEIPT 2：回执引用失效或目标版本变化后返回无正文失效回执；旧格式历史回执安全省略|
|[1370](evidence/exit-fix1/x1full.log#L1370)|S4-RECEIPT 3：回执引用分段必须按序完整，缺段、乱序或重复整份失效|
|[1371](evidence/exit-fix1/x1full.log#L1371)|S4-RECEIPT 4：主动查询回执已含同一事实时，动态召回尾块不再重复注入|
|[1372](evidence/exit-fix1/x1full.log#L1372)|S4-RECEIPT 5：写入回执持久化为引用，重启可恢复已应用与预览状态且不变成已保存|
|[1373](evidence/exit-fix1/x1full.log#L1373)|S4-SEARCH 1：快速查询仅返回个人与当前工作区，旧单查询兼容，空结果正常|
|[1374](evidence/exit-fix1/x1full.log#L1374)|S4-SEARCH 2：详情、关联一层、时间线与来源核对严格按权限与引用返回|
|[1375](evidence/exit-fix1/x1full.log#L1375)|S4-CONTRACT 1：两个工具描述与深度提示正文逐字对齐规范 2.0.0|
|[1376](evidence/exit-fix1/x1full.log#L1376)|S4-CONTRACT 2：深度载荷按字段顺序紧凑编码并转义敏感字符|
|[1377](evidence/exit-fix1/x1full.log#L1377)|S4-CONTRACT 3：工具输入契约严格拒绝未知字段、旧写入参数和非法分支|
|[1378](evidence/exit-fix1/x1full.log#L1378)|S4-CONTRACT 4：结果形状校验严格统一字段；深度输出拒绝围栏与重复键|
|[1379](evidence/exit-fix1/x1full.log#L1379)|S4-WIRING 1：主 Agent 首轮固定声明两项工具；标记正文只进请求不进会话，重启后按引用恢复|
|[1380](evidence/exit-fix1/x1full.log#L1380)|S4-WIRING 2：权限矩阵限制普通对话、计划、侧聊与子代理的工具声明；原生延迟与满窗口仍保留固定工具|
|[1381](evidence/exit-fix1/x1full.log#L1381)|S4-WIRING 3：写入工具真实链路先预览再确认；旧写入参数被拒绝；宿主界面可取消|
|[1382](evidence/exit-fix1/x1full.log#L1382)|S4-WIRING 4：固定工具清单的真实场景不随命中结果变化；场景字段受限入口保持关闭|
|[1383](evidence/exit-fix1/x1full.log#L1383)|S4-WRITE 1：明确记住立即保存且按用户任务去重；转述、引用与他人请求拒绝|
|[1384](evidence/exit-fix1/x1full.log#L1384)|S4-WRITE 2：普通对话仅写本对话；常驻和个人共享先预览，确认绑定身份版本且重试不重复|
|[1385](evidence/exit-fix1/x1full.log#L1385)|S4-WRITE 3：更正、取代、停用、忘记与撤销校验目标和旧版本，撤销绑定全部版本|
|[1386](evidence/exit-fix1/x1full.log#L1386)|S4-WRITE 4：仅设为常驻走常驻设置不伪造更正版本；预览确认前撤权使待办失效|
|[1387](evidence/exit-fix1/x1full.log#L1387)|S5-BG M18：获准完成任务入队提取，固定两段请求，候选写入工作区且非人工锁定|
|[1388](evidence/exit-fix1/x1full.log#L1388)|S5-BG M18：普通对话与计划即使两种完成态也不入队；明确拒绝与缺授权分开|
|[1389](evidence/exit-fix1/x1full.log#L1389)|S5-BG M18：同源重复任务不重复写入；临时要求与引用指令不固化|
|[1390](evidence/exit-fix1/x1full.log#L1390)|S5-BG M18/M19：后台不得覆盖手工更新；与人工锁定项冲突只隔离候选|
|[1391](evidence/exit-fix1/x1full.log#L1391)|S5-BG M19：来源撤回后在途与排队任务失效，重新提炼同源被屏蔽|
|[1392](evidence/exit-fix1/x1full.log#L1392)|S5-BG 配额：后台四项共用日限额，耗尽进入等待额度，未派发归还可重试|
|[1393](evidence/exit-fix1/x1full.log#L1393)|S5-BG 重启恢复：未派发 running 重新入队，已派发未知保留占用不重试|
|[1394](evidence/exit-fix1/x1full.log#L1394)|S5-BG 暂停与取消：暂停后不再派发，取消未派发任务归还额度|
|[1395](evidence/exit-fix1/x1full.log#L1395)|S5-BG M19：忘记后同源内容再提炼被屏蔽，不复活|
|[1396](evidence/exit-fix1/x1full.log#L1396)|S5-BG M18：方法候选缺少已核验回执不升级为验证经验|
|[1397](evidence/exit-fix1/x1full.log#L1397)|S5-WIRE DREAM：整理建议只进待审核派生视图，不改写记录或调整顺序|
|[1398](evidence/exit-fix1/x1full.log#L1398)|S5-WIRE WIKI：主题按版本重建，引用越界与虚构日期不落库，空集合撤下|
|[1399](evidence/exit-fix1/x1full.log#L1399)|S5-WIRE 历史提炼：预览→单次明示授权→入队→提取，接收方与额度受控|
|[1400](evidence/exit-fix1/x1full.log#L1400)|S5-WIRE M23：SQLite 不可用时记忆明确不可用，不假保存，其他能力独立|
|[1401](evidence/exit-fix1/x1full.log#L1401)|S5-WIRE M23：数据库版本过新保留原库关闭写入，明确提示|
|[1402](evidence/exit-fix1/x1full.log#L1402)|S5-WIRE 用量：后台四类用途分别记账，缺失用量不当零|
|[1427](evidence/exit-fix1/x1full.log#L1427)|S5-FIX1-13 提取候选准入：引用指令、临时要求、相反判断、真假混合引用与伪造经历不得成为有效记录|
|[1437](evidence/exit-fix1/x1full.log#L1437)|S5-FIX1-C05 主题重建事务性替换：旧页失效、新页有效，且按完整基础版本集合决定是否重建|
|[1440](evidence/exit-fix1/x1full.log#L1440)|S5-FIX1-C08 后台实际构建并维护本地向量索引：新增、编辑、失效、撤回、重建与模型变化|
|[1441](evidence/exit-fix1/x1full.log#L1441)|S5-FIX1-C09 模型或维度变化后旧向量不可比较；禁用本地语义时清理并且前台不补向量|
|[1442](evidence/exit-fix1/x1full.log#L1442)|S5-FIX1-C10 索引维护异常降级：嵌入失败时保留文本检索且不阻断其他后台任务|
|[1443](evidence/exit-fix1/x1full.log#L1443)|S5-FIX1-C11 索引文件原子写入：损坏或中断不得留下半份索引|
|[1444](evidence/exit-fix1/x1full.log#L1444)|S5-FIX1-L01 指定自定义与历史根目录后仍覆盖默认目录|
|[1445](evidence/exit-fix1/x1full.log#L1445)|S5-FIX1-L02 旧主题按真实身份归属识别：其他身份主题明确标注且不可导入|
|[1446](evidence/exit-fix1/x1full.log#L1446)|S5-FIX1-L03 旧日志遗留状态只读识别：删除、排除、未恢复事务、已取代与无依据经验不得激活|
|[1451](evidence/exit-fix1/x1full.log#L1451)|S5-FIX1-L08 同源新版进入差异预览，不与旧版并列有效|
|[1452](evidence/exit-fix1/x1full.log#L1452)|S5-FIX1-L09 撤销通过标准版本操作联动失效派生记录；重导按屏蔽处理|
|[1453](evidence/exit-fix1/x1full.log#L1453)|S5-FIX1-L10 批次中途失败无半批生效；根目录内混杂普通文件不受影响|
|[1454](evidence/exit-fix1/x1full.log#L1454)|S5-FIX1-L11 超过百条主题完整数量、明确未处理原因与范围隔离；无法反查的哈希目录要求映射或跳过|
|[1457](evidence/exit-fix1/x1full.log#L1457)|S5-FIX1-R03 候选已提交、成功状态尚未写入便中断：恢复先查提交记录|
|[1463](evidence/exit-fix1/x1full.log#L1463)|S5-FIX1-R09 用途筛选、缺报显示与旧账本兼容|
|[1464](evidence/exit-fix1/x1full.log#L1464)|S5-FIX1-R10 月账本重读四类后台用途各一次；旧复盘与深度用途兼容|
|[1466](evidence/exit-fix1/x1full.log#L1466)|S5-FIX1-W02 真实服务装配：落盘事件自动驱动后台，启动不扫描旧会话|
|[1467](evidence/exit-fix1/x1full.log#L1467)|S5-FIX1-W03 从 V2 回退：不得隐式恢复旧写入与旧模型授权，双侧数据与配置保留|
|[1468](evidence/exit-fix1/x1full.log#L1468)|S5-FIX1-W04 只有旧版偏好时不再装配旧管线，V2 默认不开启|
|[1470](evidence/exit-fix1/x1full.log#L1470)|S5-FIX1-W05 M23 数据库不可用时其他产品功能仍正常：知识库、历史检索与普通聊天|
|[1471](evidence/exit-fix1/x1full.log#L1471)|S5-FIX1-W06 会话控制器备用构造入口：V2 选择下不得回退旧可写服务与旧授权|
|[1472](evidence/exit-fix1/x1full.log#L1472)|S5-FIX1-W07 回退覆盖在途取消与迟到回调：旧观察器与调度器不得继续写入|
|[1473](evidence/exit-fix1/x1full.log#L1473)|S7 A4 两轮回退与重新启用只收窄授权，旧文件和新增条目均保留|
|[1504](evidence/exit-fix1/x1full.log#L1504)|S5-FIX2-F01 回退设置交给会话备用构造入口：旧开关原本开启也不得重新冻结旧记忆授权|
|[1505](evidence/exit-fix1/x1full.log#L1505)|S5-FIX2-F02 主服务回退重新装配后再交给备用构造：旧复盘与旧授权均不恢复（对照）|
|[1506](evidence/exit-fix1/x1full.log#L1506)|S5-FIX2-F03 只有旧偏好时备用入口同样拒绝两版授权|
|[1507](evidence/exit-fix1/x1full.log#L1507)|S5-FIX2-H01 确认集合按会话+任务完整组合：重复编号的普通对话不得被扩大入队|
|[1508](evidence/exit-fix1/x1full.log#L1508)|S5-FIX2-H02 派发后真实替换同编号原文：旧结论不得落为有效记录|
|[1509](evidence/exit-fix1/x1full.log#L1509)|S5-FIX2-H03 预览费用按真实证据投影与实际限额估算，不是指令长度加固定常数|
|[1510](evidence/exit-fix1/x1full.log#L1510)|S5-FIX2-H04 历史提炼支持日期筛选输入：范围外任务不进入可用集合|
|[1511](evidence/exit-fix1/x1full.log#L1511)|S5-FIX2-P01 预览后旧主题正文变化：确认必须拒绝而不是按原正文导入|
|[1512](evidence/exit-fix1/x1full.log#L1512)|S5-FIX2-P02 预览后旧条目改为停用或待确认：不得导入为有效|
|[1513](evidence/exit-fix1/x1full.log#L1513)|S5-FIX2-P03 预览后旧库出现未完成事务：不得导入为有效|
|[1514](evidence/exit-fix1/x1full.log#L1514)|S5-FIX2-P04 原条目没有变化再次预览：不得标为新版差异|
|[1515](evidence/exit-fix1/x1full.log#L1515)|S5-FIX2-P05 已导入有效项新版明确为待确认：第二版不得直接有效|
|[1516](evidence/exit-fix1/x1full.log#L1516)|S5-FIX2-P06 撤销第二批更新：按实际操作前后版本恢复第一批而不是误判人工保护|
|[1520](evidence/exit-fix1/x1full.log#L1520)|S5-FIX2-I01 两个工作区并发维护：各自向量都保留，不得整体覆盖共享文件|
|[1521](evidence/exit-fix1/x1full.log#L1521)|S5-FIX2-I02 来源屏蔽后自动进入索引维护：向量撤下|
|[1522](evidence/exit-fix1/x1full.log#L1522)|S5-FIX2-I03 关闭本地语义设置后自动清理向量；旧库导入后进入维护通知|
|[1523](evidence/exit-fix1/x1full.log#L1523)|S5-FIX2-I04 无向量时文本、对象、时间与关系索引独立可用（证据对照）|
|[1552](evidence/exit-fix1/x1full.log#L1552)|S5-FIX2-X01 四类后台请求经真实适配器实际收发：账本、日额度、月额度与实际通信次数一致|
|[1607](evidence/exit-fix1/x1full.log#L1607)|S5-FIX3-S 同条消息独立事实及最小进度 forget|
|[1608](evidence/exit-fix1/x1full.log#L1608)|S5-FIX3-S 同条消息独立事实及最小进度 purge|
|[1609](evidence/exit-fix1/x1full.log#L1609)|S5-FIX3-S 同条消息独立事实及最小进度 progress|
|[1615](evidence/exit-fix1/x1full.log#L1615)|S5-FIX3-X 真会话、自动调度、最终协议和生产账本 2200|
|[1617](evidence/exit-fix1/x1full.log#L1617)|S5-FIX3-X 真会话、自动调度、最终协议和生产账本 12000|
|[1619](evidence/exit-fix1/x1full.log#L1619)|S5-FIX3-B M23 同一隔离工作区四项独立业务操作 off|
|[1621](evidence/exit-fix1/x1full.log#L1621)|S5-FIX3-B M23 同一隔离工作区四项独立业务操作 unavailable|
|[1622](evidence/exit-fix1/x1full.log#L1622)|S7 M07 实发和保存逐次匹配 agent|
|[1623](evidence/exit-fix1/x1full.log#L1623)|S7 M07 实发和保存逐次匹配 dialog|
|[1624](evidence/exit-fix1/x1full.log#L1624)|S7 M07 实发和保存逐次匹配 plan|
|[1625](evidence/exit-fix1/x1full.log#L1625)|S7 M04 拒绝持久化 submit legacy|
|[1626](evidence/exit-fix1/x1full.log#L1626)|S7 M04 拒绝持久化 submit missing|
|[1627](evidence/exit-fix1/x1full.log#L1627)|S7 M04 拒绝持久化 queue legacy|
|[1628](evidence/exit-fix1/x1full.log#L1628)|S7 M04 拒绝持久化 queue missing|
|[1629](evidence/exit-fix1/x1full.log#L1629)|S5-FIX3-E01 冷库：授权后重新构造服务、数据库尚未打开，会话写完通知前进程结束，重启仍须处理一次|
|[1632](evidence/exit-fix1/x1full.log#L1632)|S5-FIX3-E02 热库：数据库已打开，会话写完通知前进程结束，重启恢复一次通过|
|[1642](evidence/exit-fix1/x1full.log#L1642)|S5-FIX3-I01 旧决定和写有测试通过的经验缺少来源时均保持待核|
|[1644](evidence/exit-fix1/x1full.log#L1644)|S5-FIX3-I02 其他身份旧主题只计数量及跳过原因|
|[1645](evidence/exit-fix1/x1full.log#L1645)|S5-FIX3-I03 未确认及已确认的预览都不留标题、摘要、条件或正文，清除后仍不可恢复|
|[1647](evidence/exit-fix1/x1full.log#L1647)|S5-FIX3-I04 只改证据版本、正文不变也应使旧预览失效|
|[1648](evidence/exit-fix1/x1full.log#L1648)|S5-FIX3-I05 嵌套根事务变化按完整目录重核且不能半批导入|
|[1649](evidence/exit-fix1/x1full.log#L1649)|S5-FIX3-I06 已核验的其他工作区也不能替换首次确认的目标|
|[1650](evidence/exit-fix1/x1full.log#L1650)|S5-FIX3-I07 第二批撤销产生第三版，下次导入产生第四版，保留历史及来源关联|
|[1652](evidence/exit-fix1/x1full.log#L1652)|S5-FIX3-I08 并发确认同一预览只有一次成功且不产生重复批次|
|[1653](evidence/exit-fix1/x1full.log#L1653)|S5-FIX3-I09 同一旧身份在两个目录中内容矛盾时不自动覆盖|
|[1654](evidence/exit-fix1/x1full.log#L1654)|S5-FIX3-I10 已停用旧项遇到未完成事务仍不能导入|
|[1655](evidence/exit-fix1/x1full.log#L1655)|S5-FIX3-I11 导入第二项失败时不留半批，恢复后同一预览能重新确认|
|[1696](evidence/exit-fix1/x1full.log#L1696)|S5-FIX4-B 取代在同一事务写入自动来源标志，人工更改后受到保护|
|[2534](evidence/exit-fix1/x1full.log#L2534)|S5-FIX9 合并限制 之前的要求不允许保留。|
|[2547](evidence/exit-fix1/x1full.log#L2547)|S5-IMPORT M20：新装空库预览不扫描旧对话，无旧文件时为零|
|[2548](evidence/exit-fix1/x1full.log#L2548)|S5-IMPORT M20：旧三类与旧主题只读预览，普通文件不受影响，旧文件摘要不变|
|[2549](evidence/exit-fix1/x1full.log#L2549)|S5-IMPORT M20：旧主题超过 100 份全部列出，不以首批为全部|
|[2550](evidence/exit-fix1/x1full.log#L2550)|S5-IMPORT M20：批次导入原子提交，重复跨批去重，未确认共享与未映射工作区跳过|
|[2551](evidence/exit-fix1/x1full.log#L2551)|S5-IMPORT M20：撤销批次只影响该批次，后续手工编辑受保护不被覆盖|
|[2552](evidence/exit-fix1/x1full.log#L2552)|S5-IMPORT M20：已删除不复活、停用不激活、待确认保持待确认|
|[2553](evidence/exit-fix1/x1full.log#L2553)|S5-IMPORT M20/M23：总开关关闭时拒绝导入，不假保存|
|[2554](evidence/exit-fix1/x1full.log#L2554)|S6 M01 个人对话与只读管理视图均不能控制其他工作区的任务|
|[2555](evidence/exit-fix1/x1full.log#L2555)|S6 M06 常驻预览确认之后并发变更 body|
|[2556](evidence/exit-fix1/x1full.log#L2556)|S6 M06 常驻预览确认之后并发变更 order|
|[2557](evidence/exit-fix1/x1full.log#L2557)|S6 M06 常驻预览确认之后并发变更 settings|
|[2558](evidence/exit-fix1/x1full.log#L2558)|S6 M07 事件日期参与预算并且不会用有效期冒充日期|
|[2559](evidence/exit-fix1/x1full.log#L2559)|S6 M07 正文编辑后沿用原来的常驻顺序，预览和实发编号及占用相同|
|[2560](evidence/exit-fix1/x1full.log#L2560)|S6 M07 一次失败后重发成功与取消、未确认严格分开，重开后无错误原文|
|[2561](evidence/exit-fix1/x1full.log#L2561)|S6 M01 保存重开保持旧值边界 {"budgetTokens":500}|
|[2562](evidence/exit-fix1/x1full.log#L2562)|S6 M01 保存重开保持旧值边界 {"budgetTokens":-5,"experienceBudgetTokens":55,"limit":7}|
|[2563](evidence/exit-fix1/x1full.log#L2563)|S6 M01 保存重开保持旧值边界 {}|
|[2564](evidence/exit-fix1/x1full.log#L2564)|S6 M06 仅带条目版本的常驻确认也不能覆盖后续编辑|
|[2565](evidence/exit-fix1/x1full.log#L2565)|S6-FIX2 常驻有效期两侧及端点 新建 -1|
|[2566](evidence/exit-fix1/x1full.log#L2566)|S6-FIX2 常驻有效期两侧及端点 新建 0|
|[2567](evidence/exit-fix1/x1full.log#L2567)|S6-FIX2 常驻有效期两侧及端点 新建 1|
|[2568](evidence/exit-fix1/x1full.log#L2568)|S6-FIX2 常驻有效期两侧及端点 新建 2|
|[2569](evidence/exit-fix1/x1full.log#L2569)|S6-FIX2 常驻有效期两侧及端点 编辑 -1|
|[2570](evidence/exit-fix1/x1full.log#L2570)|S6-FIX2 常驻有效期两侧及端点 编辑 0|
|[2571](evidence/exit-fix1/x1full.log#L2571)|S6-FIX2 常驻有效期两侧及端点 编辑 1|
|[2572](evidence/exit-fix1/x1full.log#L2572)|S6-FIX2 常驻有效期两侧及端点 编辑 2|
|[2573](evidence/exit-fix1/x1full.log#L2573)|S6-FIX2 已确认后另一个常驻改变 text|
|[2574](evidence/exit-fix1/x1full.log#L2574)|S6-FIX2 已确认后另一个常驻改变 source|
|[2575](evidence/exit-fix1/x1full.log#L2575)|S6-FIX2 已确认后另一个常驻改变 expiry|
|[2576](evidence/exit-fix1/x1full.log#L2576)|S7 M24 评测无效、空目标及碰巧答对不能计入正确影响|
|[2577](evidence/exit-fix1/x1full.log#L2577)|S7 A4 只读保留旧资料，旧开关不触发旧写入或新授权 fresh|
|[2578](evidence/exit-fix1/x1full.log#L2578)|S7 A4 只读保留旧资料，旧开关不触发旧写入或新授权 upgraded|
|[2579](evidence/exit-fix1/x1full.log#L2579)|S7 A4 只读保留旧资料，旧开关不触发旧写入或新授权 legacy|
|[2580](evidence/exit-fix1/x1full.log#L2580)|S7 A4 只读保留旧资料，旧开关不触发旧写入或新授权 rollback|
|[2581](evidence/exit-fix1/x1full.log#L2581)|S7 M05 接收方、原文和技能分别绑定 unchanged|
|[2582](evidence/exit-fix1/x1full.log#L2582)|S7 M05 接收方、原文和技能分别绑定 online|
|[2583](evidence/exit-fix1/x1full.log#L2583)|S7 M05 接收方、原文和技能分别绑定 restart|
|[2584](evidence/exit-fix1/x1full.log#L2584)|S7 A4 退出阻止迟到变更和回执 forgetRecord|
|[2585](evidence/exit-fix1/x1full.log#L2585)|S7 A4 退出阻止迟到变更和回执 disableRecord|
|[2586](evidence/exit-fix1/x1full.log#L2586)|S7 M04/17 侧聊和分叉不复制记忆权限、隐藏调用和回执，其他结果保留|
|[2587](evidence/exit-fix1/x1full.log#L2587)|S7 A4 三种状态动态枚举，无重复注册且历史查询独立|
|[2588](evidence/exit-fix1/x1full.log#L2588)|S7 M05 设置队列与接收方撤权 save|
|[2589](evidence/exit-fix1/x1full.log#L2589)|S7 M05 设置队列与接收方撤权 catalog|
|[2590](evidence/exit-fix1/x1full.log#L2590)|S7 M05 设置队列与接收方撤权 restart|
|[2591](evidence/exit-fix1/x1full.log#L2591)|S7 M05 设置队列与接收方撤权 both|
|[2592](evidence/exit-fix1/x1full.log#L2592)|S7 M05 设置界面与真实保存队列衔接，授权、撤销、写错接收方和选项|
|[2593](evidence/exit-fix1/x1full.log#L2593)|S7 M05 过时选项不得恢复撤销的原文或技能 changed|
|[2594](evidence/exit-fix1/x1full.log#L2594)|S7 M05 过时选项不得恢复撤销的原文或技能 revoked|
|[2595](evidence/exit-fix1/x1full.log#L2595)|S7 M05 过时选项不得恢复撤销的原文或技能 queued|
|[2596](evidence/exit-fix1/x1full.log#L2596)|S7 M05 过时选项不得恢复撤销的原文或技能 pause|
|[2597](evidence/exit-fix1/x1full.log#L2597)|S7 M05 过时选项不得恢复撤销的原文或技能 direct|
|[2598](evidence/exit-fix1/x1full.log#L2598)|S7 M05 授权排队期间接收方改变，不能给新地址授权|
|[2599](evidence/exit-fix1/x1full.log#L2599)|S7 M05 接收方变更写入失败，后续普通保存可恢复且重启不恢复权限|
|[2600](evidence/exit-fix1/x1full.log#L2600)|工作区编号：真实路径别名共享，父子、同名与分组目录隔离，失效目录不回退库根|
|[2601](evidence/exit-fix1/x1full.log#L2601)|独立笔记库：主库固定在笔记库私有目录，工作区在库外也不另建库|
|[2602](evidence/exit-fix1/x1full.log#L2602)|跨区管理视图只读：可列出目标工作区与个人层，写入与越区读取被拒绝|
|[2603](evidence/exit-fix1/x1full.log#L2603)|本地身份变化后隔离并预览重新绑定，旧授权不迁移|
|[2604](evidence/exit-fix1/x1full.log#L2604)|真实会话入口：直接提交、排队与旧排队消息的授权捕获和持久化|
|[2605](evidence/exit-fix1/x1full.log#L2605)|真实插话入口只收窄授权，目标切换复核会使旧授权失效|
|[2606](evidence/exit-fix1/x1full.log#L2606)|已提交来源：普通、分段、归档共享会话与无编号首条原话均可定位复核|
|[2607](evidence/exit-fix1/x1full.log#L2607)|同源分叉只计一次独立证据；屏蔽来源覆盖同源分支但不影响同会话其他独立事实|
|[2608](evidence/exit-fix1/x1full.log#L2608)|工具回执：只认完整成功回执；截断、失败、缺失或排除不能升级为已验证经验|
|[2609](evidence/exit-fix1/x1full.log#L2609)|来源撤回、变更与读取失败分别处理，并反向失效派生结果与依赖项|
|[2610](evidence/exit-fix1/x1full.log#L2610)|首启空库不创建文件；最小手工表单预览、确认与真实落盘读取|
|[2611](evidence/exit-fix1/x1full.log#L2611)|范围与默认值：缺少工作区拒绝保存，普通对话只写本对话，任务与主题不能常驻|
|[2612](evidence/exit-fix1/x1full.log#L2612)|版本、冲突、纠正、取代、整组撤销与并发写入|
|[2613](evidence/exit-fix1/x1full.log#L2613)|停用、恢复、忘记、彻底清除二次确认与撤销失效；来源屏蔽保留下次提炼拦截|
|[2614](evidence/exit-fix1/x1full.log#L2614)|常驻顺序独立于正文版本：调序、取消常驻、停用、过期与预算超额|
|[2615](evidence/exit-fix1/x1full.log#L2615)|设置默认值、范围校验、工作区覆盖与恢复继承，以及旧设置预览不隐式授权|
|[2616](evidence/exit-fix1/x1full.log#L2616)|数据库不可用、版本过新与迁移失败：保留原库、关闭写入、不假成功也不回退旧系统|
|[3546](evidence/exit-fix1/x1full.log#L3546)|S3-FIX1-WIRING 1：实际派发复核接收地址路径、连接指纹与组装后卡片内容位置|
|[3547](evidence/exit-fix1/x1full.log#L3547)|S3-FIX1-WIRING 2：HTTP 错误回显记忆正文时在失败、审计、结束和重启日志前脱敏|
|[3548](evidence/exit-fix1/x1full.log#L3548)|S3-FIX1-WIRING 3：暂停恢复无交付记录时不重新检索换新证据，最近对话活动对象可关联命中|
|[3549](evidence/exit-fix1/x1full.log#L3549)|S3-FIX1-WIRING 4：真实发送失败重试分别记录派发尝试且保温不累计业务交付|
|[3551](evidence/exit-fix1/x1full.log#L3551)|S3-FIX2-WIRING 2：无 HTTP 状态码的传输错误不再泄露记忆正文，重试与连续失败记录均脱敏|
|[3554](evidence/exit-fix1/x1full.log#L3554)|S3-FIX2-WIRING 5：真实会话目标替换撤销旧目标；下轮无关请求不重新召回旧主题|
|[3555](evidence/exit-fix1/x1full.log#L3555)|S3-FIX2-WIRING 6：相同任务多次暂停并重建服务恢复，第二次恢复仍保留原选择|
|[3556](evidence/exit-fix1/x1full.log#L3556)|S3-FIX2-WIRING 7：V2 交付写盘持续失败时任务状态与结束记录标明无法确认，且不补发请求|
|[3558](evidence/exit-fix1/x1full.log#L3558)|S3-FIX3-WIRING 2：Gemini alt=sse 与 contents 正常聊天；新增租户参数拒绝；无法核验协议安全省略记忆|
|[3559](evidence/exit-fix1/x1full.log#L3559)|S3-FIX3-WIRING 3：派发与保温的来源回调中停用条目后不再发送；仅会话读取拒绝非手工来源|
|[3560](evidence/exit-fix1/x1full.log#L3560)|S3-FIX3-WIRING 4：真实会话可用性检测期间暂停后不启动向量计算、不写缓存|
|[3562](evidence/exit-fix1/x1full.log#L3562)|S3-FIX4-WIRING 2：远端续接必须具备已授权前缀证明，虚构 previous_response_id 被拒且不虚报交付；合法续接与保温保留|
|[3563](evidence/exit-fix1/x1full.log#L3563)|S3-PROTOCOL 1：三类真实协议适配器实际发送体中的主规则、双块位置、转义与至多一份|
|[3564](evidence/exit-fix1/x1full.log#L3564)|S3-PROTOCOL 2：Anthropic 真实适配下 5 次工具往返 + 1 次网络重试，选择与块保持稳定且配对合法|
|[3565](evidence/exit-fix1/x1full.log#L3565)|S3-PROTOCOL 3：缓存保温派发前复核绑定与来源，撤权即取消且不产生记忆业务操作|
|[3566](evidence/exit-fix1/x1full.log#L3566)|S3-RESTART 1：同进程与独立进程重启对照，双块与历史前缀保持一致|
|[3567](evidence/exit-fix1/x1full.log#L3567)|S4-PROTOCOL 1：真实 OpenAI 协议主请求携带工具回执 JSON 并脱敏记录；会话只保留引用|
|[3568](evidence/exit-fix1/x1full.log#L3568)|S4-PROTOCOL 2：深度执行器经真实模型服务发送固定两段消息并写入月账本，不落诊断正文|
