# 前端盘点与迁移对照

分支起点为 `e4bff4ff40f970d3150091b285d95ec6eb705a42`。表内的“机器验证”表示在这个版本上扫描源文件或运行命令所得。“读代码推断”表示根据渲染路径和 CSS 声明判断。起点的主题覆盖、真实焦点、宿主默认尺寸和多窗口表现待人工确认，后续已取得的证据见迁移进度。 [迁移进度](#10-迁移对照表)

## 1. 控件清单

**机器验证。** 对 `src/` 内的生产 TypeScript、TSX 逐节点扫描。单计 JSX 原生表单标签，共 125 个按钮、13 个单行输入、7 个文本域和 1 个下拉框。另有 1 个 JSX 链接、12 组原生折叠标签，1 个进度条，音频和视频标签各 1 个。命令式 DOM 构造、宿主控件、封装调用和后置属性赋值另行收录。按类别可以直接查文件、行号、各写法及类名；对照样式索引可查声明值和完整选择器。索引以源码位置为单位，同一构造位置在列表中重复渲染时计作一处。[控件位置索引](ui/control-inventory.md) · [尺寸、圆角和色彩索引](ui/control-style-index.md)

**读代码推断。** 同一个裸按钮可能先受到 Obsidian 的控件规则，再受到带 `scribe-` 前缀的祖先规则、状态规则和主题覆盖。下表记录机制及有区分度的值。未单独声明的属性由宿主或祖先决定；宿主变量保留原名，像素换算待人工确认。源码总表每类标题下列出该类的具体实现形式与位置数。

| 控件 | 写法与外观差异（读代码推断） | 代表位置 |
|---|---|---|
| 文字按钮 | JSX、命令式创建、宿主按钮构造和设置行按钮均有使用。宿主 `mod-cta`、`mod-warning` 与无类普通按钮共享主题基础样式；插件另有纯文字、图文、分段、整行点击等写法。输入区方形操作为 28px，主要操作圆角 50%、强调色底；宿主主按钮与警告按钮在插件作用域内悬停、按下分别使用现有强调色变量。 | [审批按钮](../src/interaction/components/ApprovalView.tsx#L57) · [输入区](../styles.css#L1235) · [弹窗操作](../src/interaction/ConfirmModal.ts#L28) |
| 图标按钮、图标 | 纯图标按钮有 JSX、命令式按钮、点击 span、宿主额外按钮、视图标题与侧栏图标。技能按钮借用 `clickable-icon`；技能卡上是 28px 方框、16px 图标、透明底及次要文字色。宿主图标经 React 包装或直接绘制；服务商品牌还使用图片、内嵌 SVG 或首字母。 | [技能按钮](../src/interaction/skills/dialog.tsx#L14) · [模型移除](../src/interaction/ProviderConfigModal.ts#L637) · [品牌图标](../src/interaction/paintProviderIcon.ts#L4) |
| 单行输入、搜索 | 裸 JSX、DOM 输入、设置行文本组件。用途包括重命名、路径、数量、密码、过滤。表单宽字段常为 100%；标签重命名高 28px、圆角 `--radius-s`；其余由宿主输入框及所在面板 CSS 共同决定。搜索既有 search、包在 `search-input-container` 的输入，也有 text 输入配清空图标或组合框结果。 | [重命名](../styles.css#L187) · [MCP 搜索](../src/interaction/mcpSettingsControls.ts#L46) · [技能搜索](../src/interaction/skills/skillUi.tsx#L167) |
| 链接 | 工具参数中的可访问笔记以链接呈现，保留打开笔记和选中文字的行为；该链接使用主题链接色、细节圆角，悬停或键盘聚焦时加下划线。Markdown 中的笔记引用和媒体链接沿用宿主正文与现有转换机制。远程媒体先展示链接，普通点击才打开预览或播放器；远程图片加载失败时，预览弹窗提供打开原地址的链接。迁移时保留锚点、地址、打开方式和正文样式边界。 | [工具目标](../src/interaction/components/ToolActivityRow.tsx#L136) · [正文笔记](../src/interaction/components/ChatMarkdown.tsx#L46) · [裸媒体网址](../src/interaction/renderChatMedia.ts#L77) · [远程媒体交互](../src/interaction/renderChatMedia.ts#L110) · [预览失败](../src/interaction/imagePreview.ts#L19) |
| 多行输入 | 普通文本域、宿主设置行文本域、输入区带技能与引用叠层的编辑器。聊天文本域宽 100%，高 60–240px、横向内边距 8px、`--radius-m`、透明背景、`--text-normal`；MCP 配置文本域用等宽字并可垂直缩放。 | [输入区样式](../styles.css#L899) · [编辑叠层](../src/interaction/components/SkillTextArea.tsx#L207) · [MCP 表单](../src/interaction/mcpServerForm.ts#L21) |
| 下拉与选择 | 宿主下拉构造器、设置行下拉、JSX select 和 DOM select（`dropdown`）；另有带搜索的资料组合框、模型分组选择与服务商候选面板。后者宽至 440px、高至 400px、`--radius-m`、`--background-primary`，与原生下拉的主题外观不同。 | [原生下拉](../src/interaction/mcpServerForm.ts#L130) · [模型面板](../styles.css#L4346) · [资料选择](../src/interaction/components/ContextPicker.tsx#L327) |
| 开关 | 宿主独立及设置行开关；插件自绘有三种外观。MCP 轨道 30×17px、圆角 10px；技能页轨道宽取宿主变量、默认 36px，圆角默认 24px；技能建议行使用 28px 图标按钮。前两者关闭态为边框悬停色，开启态为强调色。 | [MCP](../styles.css#L5699) · [技能轨道](../styles.css#L5196) · [建议行](../styles.css#L5158) |
| 复选框 | 四处构造，见索引。技能导入、确认弹窗及 MCP 高级设置沿用原生复选框；模型名单将 checkbox 绘成 16px 圆形，未选主题底色、选中强调色，仍允许多选。 | [模型复选样式](../styles.css#L4467) · [确认框](../src/interaction/ConfirmModal.ts#L19) |
| 滑块 | 1 种自绘离散滑块，拖动和方向键均更新档位。轨道高 21px、圆角 999px、由 #008c61 到 #0588ef 的渐变；滑块直径 23px，用 `--text-on-accent`。 | [指针与键盘](../src/interaction/components/ThinkingSlider.tsx#L43) · [轨道](../styles.css#L1175) |
| 标签页、分段与单选 | 聊天使用 button 标签页，28px 条高、`--radius-s`；设置使用 div 标签页，内边距 6×8px、圆角 0，活动项有强调色下边线；模型候选用 button 标签页。技能预览/编辑使用 radio 角色的按钮，外组 8px 圆角，选中态强调色底。另有依靠 pressed 属性或活动类切换的筛选组。 | [聊天](../src/interaction/components/ChatTabBar.tsx#L150) · [设置](../styles.css#L3162) · [技能分段](../styles.css#L5262) · [分类筛选](../src/interaction/ModelSettings.ts#L279) |
| 弹层、菜单与提示 | 自绘有输入区定位面板、上层挂载的历史/指标/后台任务面板、选区工具条、引用与轮次预览、页内下拉菜单。相邻输入区弹层圆角 `--radius-m`、4px 内边距、主题主背景；指标面板 12px 内边距并使用次要文字色；技能操作菜单圆角 `--radius-m`。原生 Menu、纯文本 title、宿主悬停提示、仅溢出才赋 title 的提示分别保留来源。指标详情、任务列表及轮次预览可以交互，不能按纯文字提示归并。 | [输入区弹层](../styles.css#L1302) · [指标面板](../styles.css#L2063) · [技能菜单](../styles.css#L5207) · [宿主菜单](../src/interaction/McpSettings.ts#L43) · [溢出标题](../src/interaction/overflowTitle.ts#L1) |
| 列表项 | 既有原生列表项，也有 role 列表条目、带多个操作的 div 行和作为选项的按钮。模型列表行可带复选框或末端操作。模型选择器里的选项由祖先限定的按钮样式控制，最小高度 32px、圆角取自 `--radius-s`。历史和技能列表各用自己的行样式。手动模型输入行、密钥操作行、目标栏和服务商切换容器承担布局，索引按各自内部控件收录。旧模型选择行内边距 12px、字号 `--font-ui-small`、`--text-normal`；需同时核对同一区域的后续覆盖规则。 | [模型行](../styles.css#L3861) · [历史行](../src/interaction/components/ChatNavigation.tsx#L26) · [子助手行](../src/interaction/components/SubagentsPanel.tsx#L242) |
| 徽标、标签 | 技能来源徽标使用 `--radius-s`、`--text-muted` 和主题 hover 底色；技能提及标签为 999px 圆角并带渐变。子助手徽标为 16px、圆角 5px、基底 #4384ff；模型能力按图标分别赋色。输入区可移除资料标签与消息内只读标签分别出现。 | [技能徽标](../styles.css#L5204) · [提及标签](../styles.css#L5056) · [子助手](../styles.css#L4728) · [模型能力](../src/interaction/modelCapabilityIcons.ts#L64) |
| 卡片 | 包括计划、审批、工具执行与思考折叠、技能列表、服务商选择、生成视频任务。计划卡高至 45%、8×12px 内边距、主题边框及 `--radius-m`；技能卡按设置行高度、透明底，仅下边框；审批卡单独定义表面与边框。 | [计划](../styles.css#L3961) · [审批](../styles.css#L3012) · [技能](../styles.css#L5184) · [视频](../src/interaction/components/GeneratedVideoJobs.tsx#L60) |
| 空状态、加载与错误 | 有纯文本段落、含图标的空面板、明确的状态播报、旋转图标、文字动画和状态点。历史加载提示 24×4px 内边距、`--scribe-muted`；技能空面板最小高 9rem，虚线边框、`--radius-m`；模型刷新转圈 16px、圆角 50%。有的同一段落按数据切换加载或空结果。 | [聊天加载](../styles.css#L1608) · [技能空状态](../styles.css#L5210) · [转圈](../styles.css#L4299) · [动画文字](../src/interaction/components/ShimmerText.tsx#L5) |
| 折叠、树与进度 | 浏览器 details/summary、插件展开按钮、技能文件树、上下文进度条、环形指标及任务状态图标。树叶子由 button 构成，目录以 details 递归展开。进度条高 4px，环形图使用锥形渐变；任务图标随枚举状态切换。 | [折叠](../src/interaction/components/ActivityDisclosure.tsx#L34) · [源文件树](../src/interaction/skills/skillDetails.tsx#L48) · [进度](../styles.css#L2058) |
| 媒体、拖放与宿主专有控件 | 浏览器画音视频播放控制，插件控制容器和加载报错；生成图片和粘贴缩略图有可点击放大操作。技能导入区同时支持点击选择与拖放，MCP 排序另有拖动把手。密钥使用宿主选择器，插件自绘关联与解除按钮。保留系统文件对话框、宿主通知和 Markdown 渲染内容边界。 | [媒体](../src/interaction/components/GeneratedMedia.tsx#L8) · [动态播放器](../src/interaction/renderChatMedia.ts#L29) · [导入区](../src/interaction/skills/importDialogs.tsx#L71) · [密钥](../src/interaction/credentialLink.ts#L14) |

**用户决定。** 复选框保留原生勾选语义并进入共享层，搜索与数字输入归入共享输入框，宿主专有控件保留，这几项已有用户决定。其余类型也经用户确认，其中离散滑块和分段单选进入共享层，交互式悬停预览使用共享弹层。原生折叠、进度条、链接与媒体播放保留浏览器语义，卡片、文件树和拖放区组合共享控件。[决策记录](ui-decisions.md)

## 2. 页面、视图、弹窗与浮层

机器验证。生产源码有 3 个宿主视图、8 处 React 建根、3 处 portal，另有 1 个含 8 个分区的设置页。7 个弹窗子类及 11 个直接构造点覆盖模型、登录、MCP、技能、记忆、权限等界面。逐项入口、挂载与卸载位置见[界面清单](ui/surface-inventory.md)。

读代码推断。主聊天的多个聊天标签共用一个 React 根。侧聊在新叶子接到会话时建根，已打开的侧聊接收草稿时复用。主聊的 MCP 与角色选择、侧聊的只读 MCP 列表共享斜杠面板的 DOM 容器，面板更换或关闭时取消各自订阅。搜索服务、模型服务商与 MCP 服务器编辑器的密钥选择窗口由嵌入的宿主控件打开。历史面板挂在所在视图的标题栏，指标和后台任务面板挂在最近的聊天根容器。窗口迁移时的定位、焦点及监听重绑待人工确认。

## 3. 宿主界面及设置行

**机器验证。** 生产源码有 48 处设置行构造，通知 51 处，直接调用宿主或组件提示接口 13 处，密钥控件 2 处。构造数按源码计，一个工厂可生成多个用户可见的设置行。宿主 API 清单列出每个调用位置，设置行表按实际用途展开。[宿主调用清单](ui/host-inventory.md) · [设置行逐行核对](ui/settings-rows.md)

**读代码推断。** 设置行为方案 A 的保留边界。宿主弹窗内可以嵌入自绘表单，自绘按钮也可触发宿主密钥选择器；替换按钮时须维持原有调用与清理。宿主窗口中的键盘、焦点和提示表现待人工确认。

## 4. 样式与内联写入

**机器验证。** 样式表共 5,807 行、3,570 条声明。固定颜色字面量出现 28 次，涉及 22 个不同值。另有 134 条圆角、90 条字号、16 条层级声明，`!important` 为 0。9 个生产文件中有 23 处内联样式写入。附表给出计数口径、逐项取值、动画、主题兼容和消息正文相关选择器。[样式统计与证据](ui/style-inventory.md)

**读代码推断。** 现行 CSS 的 7 个布局变量在运行时从交互组件写入。拟移入的设计变量中有 6 个与遗留变量同名。后续应逐个核对作用域和实际级联。默认主题、社区主题以及消息正文的实际外观待人工确认。

## 5. 弹层、挂载位置与层级

**机器验证。** 生产代码有 3 处 React portal（组件可以把内容渲染到当前树以外的 DOM 容器）和 6 处宿主菜单构造。样式表给 16 处选择器声明了层级。**读代码推断。** 有的弹层在输入区内定位，有的按触发按钮所处的文档查找祖先容器，有的跟随选区或指针坐标。每一类的嵌套、所在弹窗、Esc、外部点击及回焦路径见对照表。移动已经打开的视图后是否继续接收正确窗口的事件待人工确认。[弹层与层级对照](ui/overlay-inventory.md)

## 6. 参与行为和测试的类名

**机器验证。** 对生产与测试源码检查 DOM 选择器、宿主类名接口、动态拼接和测试断言，逐个记录读取位置及来源。**读代码推断。** 移除类名或插入包装元素会影响部分面板的锚点、回焦、对宿主弹窗的识别，以及 Markdown 链接和媒体的点击处理。即使控件外观已迁移，应先查对应读取方与测试约束。[类名使用清单](ui/class-contracts.md)


## 7. 超过建议行数的界面文件

**机器验证。** 按 `wc -l` 口径统计界面目录的 TS/TSX 与插件注册入口。仓库约定为文件达到约 200–300 行时考虑拆分；本表以超过 300 行作为盘点边界。样式表单独计为 5,807 行。[仓库约定](../AGENTS.md#L174)

| 生产源码 | 行数 | 承担的工作（读代码推断） |
|---|---:|---|
| [src/interaction/uiText.ts](../src/interaction/uiText.ts) | 1,840 | 简体、繁体和英语文案 |
| [src/interaction/App.tsx](../src/interaction/App.tsx) | 1,287 | 主聊天组件、状态、订阅和操作路由 |
| [src/interaction/ProviderConfigModal.ts](../src/interaction/ProviderConfigModal.ts) | 819 | 模型服务商配置弹窗 |
| [src/interaction/ModelConfigModal.ts](../src/interaction/ModelConfigModal.ts) | 745 | 单个模型配置弹窗 |
| [src/interaction/components/BackgroundShellJobs.tsx](../src/interaction/components/BackgroundShellJobs.tsx) | 634 | 后台命令任务列表、悬停和操作弹层 |
| [src/interaction/components/SlashSuggestions.tsx](../src/interaction/components/SlashSuggestions.tsx) | 447 | 斜杠命令菜单、搜索和二级面板 |
| [src/interaction/ModelSettings.ts](../src/interaction/ModelSettings.ts) | 411 | 服务商及模型列表、添加服务商弹窗 |
| [src/interaction/components/ContextPicker.tsx](../src/interaction/components/ContextPicker.tsx) | 409 | 资料选择、搜索和引用操作 |
| [src/interaction/components/TaskInput.tsx](../src/interaction/components/TaskInput.tsx) | 392 | 输入框、附件和发送交互 |
| [src/interaction/components/ChatTurn.tsx](../src/interaction/components/ChatTurn.tsx) | 360 | 单轮聊天内容与操作 |
| [src/interaction/SettingsTab.ts](../src/interaction/SettingsTab.ts) | 345 | 插件设置页、分区生命周期与导航 |
| [src/interaction/chatGoal.ts](../src/interaction/chatGoal.ts) | 338 | 目标进展和回执判断逻辑 |
| [src/interaction/useChatGoal.tsx](../src/interaction/useChatGoal.tsx) | 323 | 目标编辑弹窗与聊天目标操作 |
| [src/interaction/components/SkillTextArea.tsx](../src/interaction/components/SkillTextArea.tsx) | 301 | 输入框的技能、资料提及和候选 |

**机器验证。** 超过 300 行的界面测试还有[chatTurnContent.test.ts](../src/interaction/tests/chatTurnContent.test.ts)（569 行）、[modelConfigModal.test.ts](../src/interaction/tests/modelConfigModal.test.ts)（336 行）、[providerModelPicker.test.ts](../src/interaction/tests/providerModelPicker.test.ts)（303 行）。

处于 201–300 行范围的生产文件有[ChatTabs.tsx](../src/interaction/ChatTabs.tsx)（296）、[SideChatView.tsx](../src/interaction/SideChatView.tsx)（282）、[SubagentsPanel.tsx](../src/interaction/components/SubagentsPanel.tsx)（277）、[main.ts](../src/main.ts)（271）、[skillDetails.tsx](../src/interaction/skills/skillDetails.tsx)（253）、[QueuedMessages.tsx](../src/interaction/components/QueuedMessages.tsx)（242）、[slashActions.tsx](../src/interaction/slashActions.tsx)（242）、[ServiceSettings.ts](../src/interaction/ServiceSettings.ts)（236）、[McpSettings.ts](../src/interaction/McpSettings.ts)（233）、[mcpServerForm.ts](../src/interaction/mcpServerForm.ts)（227）、[McpSettingsEditor.ts](../src/interaction/McpSettingsEditor.ts)（212）、[ChatTabBar.tsx](../src/interaction/components/ChatTabBar.tsx)（211）、[chatTurnContent.ts](../src/interaction/chatTurnContent.ts)（206）、[importDialogs.tsx](../src/interaction/skills/importDialogs.tsx)（206）、[skillUi.tsx](../src/interaction/skills/skillUi.tsx)（206）、[ChatModelPicker.tsx](../src/interaction/components/ChatModelPicker.tsx)（204）。

**读代码推断。** 主聊天文件有 1,287 行，顶层主组件从第 124 行开始，最终界面返回段从第 1,160 行开始。按用户决定，阶段 4 只机械搬移视图片段或相邻钩子，并保留调用顺序。单纯搬出最后一段 JSX 仍会留下超过 300 行的文件；可达到的最终长度要等后续逐次拆分审查。[主组件](../src/interaction/App.tsx#L124) · [最终返回段](../src/interaction/App.tsx#L1160)

## 8. 文案与图标按钮的可访问名称

**机器验证。** 集中词典和业务内联文案并存。控件清单所列的 61 处纯图标按钮构造或调用中，40 处同时传入可访问名称与标题，11 处直接传入可访问名称，7 处由宿主控件设置提示，3 处由宿主图标注册入口接收文字。附表另列条件图标、后置赋值、可能为空的名称与实际有可见文字的控件。[文案与图标名称明细](ui/copy-inventory.md)

**读代码推断。** 后续文案核对需要同时比较集中词典和内联调用。判断重复悬停提示或最终可访问名称，需要在 Obsidian 检查控件状态。本阶段新增的界面文案和可访问名称均为 0。

## 9. 已确认的禁改范围

**机器验证。** 清单首行为起点提交，路径以仓库根为基准，目录项涵盖其全部后代。清单合计 60 个路径条目，覆盖起点提交中的 285 个文件，逐项可由 Git 解析，与当前工作树比较差异为空。清单覆盖模型与传输、运行时与工具、存储和设置定义、界面目录中的数据逻辑、现有构建补丁、类型检查、格式与发布校验。**用户确认。** 60 项路径覆盖 285 个起点文件。用户已确认冻结此范围，并同意阶段 0 全部通过审查后进入阶段 1。[禁改路径](ui/frozen-paths.txt)

**读代码推断。** 审批框与自动审核共用文件差异计算。审核请求从差异中筛出实际变更行，因此将这处界面目录中的计算也纳入禁改范围。[差异计算](../src/interaction/approvalDiff.ts#L25) · [自动审核输入](../src/orchestration/policies/approvalReview.ts#L26)

**读代码推断。** 主入口包含视图注册，阶段 2A 可在此增加开发展厅注册。构建配置只开放展厅编译期裁剪与对应的发布断言。包清单及锁文件只开放路线图允许的脚本、依赖及锁记录。CI 的日常与标签构建可接入界面检查并提供起点历史。这些混合职责文件按变动内容评审，现有 React DOM 补丁、发布断言和其他构建设置均受保护。交互目录中未列入冻结的文件继续受纯界面、文案及行为约束。

## 10. 迁移对照表

**机器验证。** 逐位置台账覆盖控件清单中 27 类的 752 个文件与行号组合，按阶段 3 的五个区域排列。同一行有多个控件时分列构造或标注数量。宿主入口与复用的根另表列出。**读代码推断。** 阶段 0 为每行登记主要迁移目标或宿主保留边界。各区域验收后的实际进度在台账末列更新。[逐项迁移台账](ui/migration-matrix.md)

**阶段 1 机器核对。** 752 个位置的状态与阶段 0 一致。首次建立样式和控件的自动计数，遗留合计 1,166 项。此数统计样式声明及可识别的控件用法，与逐位置台账的统计单位不同。[阶段 1 报告](ui-reports/phase-1.md)

**阶段 2A 当前进度。** 按钮、单行输入、单选下拉、浮层和菜单的共享实现及其开发展厅已通过独立代码审查。现有业务界面的 752 处仍沿用原状态，本轮迁移 0 处。Obsidian 展厅的五项实机验收均已通过独立审查。[样例与机器验证](ui-reports/phase-2A.md) · [宿主观测](ui-reports/phase-2A-host.md)

**阶段 2B 当前进度。** 共享层和开发展厅已覆盖 19 个原语。新增 14 个逐项通过独立审查。12 个现有文件已改从统一入口调用宿主图标绘制函数，原渲染节点和交互仍在各业务入口。752 个业务位置继续按原台账留给阶段 3 分区迁移。[阶段 2B 报告](ui-reports/phase-2B.md) · [Obsidian 实机记录](ui-reports/phase-2B-host.md)

**阶段 3 区域 1。** 叶子组件和共用小部件的 14 个实施项逐项通过独立对抗性审查。台账的 108 条中，56 条接入共享层，52 条按宿主、浏览器或文档语义复核后保留。Obsidian 证据覆盖图片、历史会话、模型能力和凭据行。下拉与弹层、弹窗内容、聊天输入、设置页沿用各自的区域台账。 [区域报告](ui-reports/phase-3-region-1.md) · [Obsidian 实机记录](ui-reports/phase-3-region-1-host.md)

**阶段 3 区域 2。** 下拉、选择、标签、弹层和菜单共 18 个实施项逐项通过独立审查。区域主台账 125 条，102 条接入共享层、23 条保留并复核。C1 从 154 降至 90，正式包通过类型、全量测试与发布检查。Obsidian 实机证据记录实际层级、窄栏交互、回焦和迁窗。 [区域报告](ui-reports/phase-3-region-2.md) · [实机记录](ui-reports/phase-3-region-2-host.md)

**阶段 3 区域 3。** 弹窗内容的 15 个实施项逐项通过独立审查。主台账 88 条，49 条接入共享层，39 条按宿主、浏览器和展示语义复核保留。全部实施项有隔离库 Obsidian 证据。候选弹层的迟到回执和跨文档迁移另以独立回放复核。 [区域报告](ui-reports/phase-3-region-3.md) · [实机记录](ui-reports/phase-3-region-3-host.md)

**阶段 3 区域 4。** 聊天输入的 6 个实施项逐项独立审查通过。主台账 27 条，20 条接入共享层，7 条按浏览器和展示语义复核保留。主聊、侧聊、排队编辑、系统简体拼音及斜杠面板取得 Obsidian 原生证据。拖放、图片粘贴及窗口隔离有独立替身对照。三处斜杠内容直接挂载均已归入共用入口。 [区域报告](ui-reports/phase-3-region-4.md) · [实机记录](ui-reports/phase-3-region-4-host.md)

**阶段 3 区域 5。** 设置行及设置页面的 13 个实施项逐项通过独立审查。主台账 137 条中，72 条接入共享层，65 条按方案 A 与宿主边界保留。实际 Obsidian 核对两种设置入口、模型卡、MCP、写作规则和技能。直接创建标准控件、业务根及交互角色三项计数归零，95 处原生调用保留。区域 5 报告列出既有宿主样式及版本边界。 [区域报告](ui-reports/phase-3-region-5.md) · [实机记录](ui-reports/phase-3-region-5-host.md)

**阶段 4。** 主聊天先建立 2 项行为基线，再分别迁出 3 组相邻钩子和 2 段展示，逐项独立审查。组件由 1,287 行减至 1,162 行，原有 36 个局部操作各自保留，共 796 行。Obsidian 原生核对欢迎和时间线切换，以及计划与排队编辑的组合。 [阶段 4 报告](ui-reports/phase-4.md)

**阶段 5。** 迁移主台账 485 条均已有结果，299 条接入共享层，186 条沿用户确认的宿主与语义边界保留。发布构建必须通过 UI 检查。收尾清除 21 个无引用的旧类，更新遗留基线和协作规则。各阶段数字及未覆盖的宿主场景汇总于最终报告。 [最终报告](ui-reports/phase-5.md) · [现行界面规则](../AGENTS.md#界面实现约定)

## 11. 第一批迁移顺序与风险

**读代码推断。** 下列顺序遵循任务书的五个区域。风险判断依据是一次替换能影响多少入口、是否依赖宿主窗口、是否要保留焦点和异步清理。阶段 1 先建立基线，阶段 2 在开发展厅验收控件，业务迁移才从第一行开始。[逐位置台账](ui/migration-matrix.md) · [弹层交互记录](ui/overlay-inventory.md)

| 区域与次序 | 先做什么 | 这一批怎样发现行为回退 |
|---|---|---|
| 1 · 低，叶子组件与共用展示 | 从无需管理输入和焦点的图标、徽标、空状态、加载指示开始，再接入独立的文字和图标操作。 | 比较默认、禁用、错误、无数据与长文本。纯图标保留原名称、快捷键描述和提示。媒体链接、正文渲染及现存类名读取以原行为为对照。 |
| 2 · 高，选择与弹层 | 先做单层、绑定单个触发元素的选择，再做共享输入区候选、按坐标或选区打开的工具条、嵌套子面板及可固定的悬停详情。 | 分别验证激活和悬停、外部点击、每层 Esc、关闭后回焦、主题、拖到另一个窗口；在 Modal 内检查只关闭最内层。宿主菜单继续用原入口。 |
| 3 · 中到高，宿主弹窗内的内容 | 先做小型确认和只读预览，再到模型与服务商配置、可编辑技能弹窗。涉及子弹窗、宿主密钥选择和异步查询的组合排在本区域最后。 | 检查取消、确认、错误、关闭时清理、候选加载、键盘和嵌套；并列操作分别可用，原生设置行与密钥控件仍走宿主。 |
| 4 · 高，聊天输入 | 先替换工具栏、标签和只读附件边界，再让共享编辑器接入区域 2 已迁移的建议面板。本批登记编辑器与面板的接入。 | 在主聊天、侧聊和排队消息编辑器分别核对中文输入法组合期间按回车、文本选区、键盘导航与快捷键，并检查选择候选或关闭面板后焦点回到原编辑器。另对照粘贴、拖放、自动增高、排队与停止的事件时序。 |
| 5 · 按页面从低到高，设置行 | 先核对普通展示行，再替换明确属于插件自绘的行内操作；模型设置、MCP、指令编辑以及包含订阅和子弹窗的页面放在本区域后段。 | 用 66 条设置行记录核对键、名称、描述、值、控制类型与顺序。区分隐藏分区、重绘与整页卸载。保留宿主设置行，以及方案 A 约定待人工取舍的遗留样式。 |

同一区域先挑调用方少、交互可直接观测的一项试迁并独立审查，再复用经过验证的组件处理共享入口。阶段 4 的主聊天拆分排在全部区域确认之后，避免在迁移控件的同时改变钩子顺序。宿主观测和待实机项随各区报告登记。
