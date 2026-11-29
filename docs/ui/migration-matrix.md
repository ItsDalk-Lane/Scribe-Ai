# UI 写法迁移对照与进度

本表按分支起点 `e4bff4ff40f970d3150091b285d95ec6eb705a42` 记录。阶段 0 只完成盘点。表中的目标来自用户决策和对源码的阅读，首次替换属于阶段 3。阶段 2 的展厅样例通过，不代表业务位置已经迁移。[用户决定](../ui-decisions.md) · [控件原表](control-inventory.md) · [视图与生命周期](surface-inventory.md)

**使用方法。** 先按区域找到文件，再按起点行号和“现有写法”区分同一行的不同节点。同一行的按钮、图标、菜单或开关可以各有条目。每个节点只有一个主目标。工厂定义与调用分别入账，一处调用生成多个运行实例时只追踪该调用。后续一批只改某行中的部分位置时，先把那几个行号拆成新行，再单独登记结果。完成该批后，在末列记录实际提交、独立审查结果及仍需宿主手测的项目。

| 进度 | 含义 |
|---|---|
| 待迁移 | 业务实现尚未换成目标原语或目标组合。 |
| 待复核保留 | 目标是既有宿主/浏览器能力或正文语义，尚待所属区域复核边界。 |
| 待核实 | 图形或语义组合有明确归属，具体适配或主题效果仍需验证。 |
| 后续更新 | 可按实际经过依次写“已迁移，待审”“审查通过，待人工确认”“已验收”或“保留已复核”，附证据。 |

**阶段 2B 交接。** 5 个既有原语和 14 个新增原语可以用于下面五个区域，图标绘制的宿主入口已经集中。阶段 2B 结束时 752 个业务位置保持起点状态，阶段 3 的实际迁移和宿主复核结果见各区域末列。[共享层验收](../ui-reports/phase-2B.md)

## 区域进度

| 阶段 3 区域 | 工作边界 | 当前进度 |
|---|---|---|
| 1 · 叶子组件与共用小部件 | 三种聊天视图的挂载与共用展示、消息、审批、计划、图标、徽标、空态、列表、原生媒体与正文边界。 | 分区迁移完成，14 项独立审查通过。108 条中 56 条迁移、52 条保留。 [区域报告](../ui-reports/phase-3-region-1.md) |
| 2 · 下拉、选择、标签、弹层与菜单 | 先在展厅覆盖场景，再迁移选择和弹层的触发、内容、关闭与焦点。输入区的候选面板及独立小根归本批。 | 分区迁移完成，18 项独立审查通过。125 条中 102 条迁移、23 条保留。 [区域报告](../ui-reports/phase-3-region-2.md) |
| 3 · 弹窗内容 | 模型、服务商、登录、技能导入/审阅、记忆、确认和图片预览等。宿主保留弹窗外壳。 | 分区迁移完成，15 项独立审查通过。88 条中 49 条迁移、39 条保留。 [区域报告](../ui-reports/phase-3-region-3.md) |
| 4 · 聊天输入区 | 主聊与侧聊共用编辑器、工具栏、输入区资料标签、排队消息。核对粘贴、拖放、输入法、自动增高与快捷键。 | 分区迁移完成，6 项独立审查通过。27 条中 20 条迁移、7 条保留。 [区域报告](../ui-reports/phase-3-region-4.md) |
| 5 · 设置行及设置页面 | 八个设置分区、MCP 配置与指令编辑。方案 A 保留宿主设置行，同时核对自绘控件、宿主控件与设置行样式。 | 分区迁移完成，13 项独立审查通过。137 条中 72 条迁移、65 条保留。 [区域报告](../ui-reports/phase-3-region-5.md) |

各位置以其实现归属登记一次。区域 2 建好的弹层会由区域 3 至 5 的页面使用，后续批次只登记新接入处。区域 3 中带有原生设置行的弹窗也遵循方案 A。区域 5 负责 MCP、指令编辑以及设置标签的整页接入。

**阶段 4。** 主聊天的组件和钩子结构已拆分，三个 JSX 键和五个区域的控件验收状态均沿用。以下源位置以起点行号为准。 [阶段 4 报告](../ui-reports/phase-4.md)

## 现有 27 类写法的分流

| 控件索引分类 | 起点命中数 | 主目标及例外 |
|---|---:|---|
| [按钮](control-inventory.md#按钮) | 223 | 普通自绘操作 → Button。角色为 tab、switch、radio、option 或属于菜单的项分别归 Tabs、Switch、分段单选、Select、Menu。宿主构造与 add* 保留。 |
| [图标按钮](control-inventory.md#图标按钮) | 61 | 自绘的独立动作 → IconButton。开关图案仍为 Switch，宿主标题栏、侧栏、设置额外按钮与宿主按钮保留。名称和提示依据文案表。 |
| [图标](control-inventory.md#图标) | 147 | 独立绘制 Obsidian 图标 → Icon。原生菜单/宿主按钮设置图标名保留宿主方法。品牌资源、内联品牌 SVG、首字母后备、技能文件图像独立保留。 |
| [单行输入](control-inventory.md#单行输入) | 52 | 自绘字段 → Input；保留 password、URL、数字约束、只读与后置赋值。设置行 addText 保留。 |
| [搜索](control-inventory.md#搜索) | 11 | 自绘搜索 → Input，保留 type=search 或原 text、过滤和定位。可编辑选择区的输入透传 combobox 属性。 |
| [多行输入](control-inventory.md#多行输入) | 21 | 自绘正文、MCP 配置、草稿、命令输入 → Textarea；宿主 addTextArea 保留。 |
| [下拉与选择](control-inventory.md#下拉与选择) | 25 | 自绘单选及原始 select → Select；复合表面由 Popover 容纳输入、分组、候选及内嵌控件。宿主 DropdownComponent/addDropdown 保留。 |
| [链接](control-inventory.md#链接) | 5 | 保留浏览器 a、实际 href、原有打开和媒体授权行为。MarkdownRenderer 负责正文。 |
| [开关](control-inventory.md#开关) | 15 | 自绘轨道、图标开关 → Switch，保留 aria-checked 与禁用状态；宿主 addToggle/ToggleComponent 保留。 |
| [复选](control-inventory.md#复选) | 4 | 共享复选框，内部保留原生 checkbox 类型与多选语义。模型清单的圆形外观也遵循此规则。 |
| [滑块](control-inventory.md#滑块) | 1 | 共享离散滑块，保留方向键、指针、数值与值文本。 |
| [分段与单选](control-inventory.md#分段与单选) | 10 | 单选 → 共享分段单选；可同时选择多个能力/输入模态的按压按钮分组 → Button 组合，保留独立 aria-pressed。 |
| [标签页](control-inventory.md#标签页) | 22 | 页签、页签列表和面板 → Tabs，标签上的重命名输入与关闭操作分别仍为 Input 和 IconButton。 |
| [浮层](control-inventory.md#浮层) | 19 | 自绘多控件浮面 → Popover，主列表/选项按 Select 或 Menu。details 内预览继续采用浏览器原生展开。交互式悬停预览属于 Popover。 |
| [菜单](control-inventory.md#菜单) | 8 | 宿主 Menu 保留；技能动作 → Menu 与菜单项；执行模式只能选一项，以 Select 拥有选中值，外层负责弹层表面。 |
| [提示](control-inventory.md#提示) | 203 | 浏览器 title 的纯文字提示待迁移到宿主；已用宿主 setTooltip 的待复核保留。保留既有文字、仅溢出显示的条件及名称语义；容器名称按可见文字关联，交互式内容走 Popover。 |
| [列表项](control-inventory.md#列表项) | 47 | 普通行 → ListItem，选项 → Select 候选，菜单动作 → Menu 项，树叶 → 保留 treeitem 的 Button。列表包住徽标时不丢失 li 语义。 |
| [徽标与标签](control-inventory.md#徽标与标签) | 20 | 装饰/状态/来源/引用标签 → Badge；summary 照旧承担展开语义。 |
| [卡片](control-inventory.md#卡片) | 13 | 由原有业务容器组合 ListItem、Badge、Button 等。仅有一个动作的可点卡片可用 Button。卡头另含动作时，展开按钮与其他操作并列。 |
| [空状态](control-inventory.md#空状态) | 16 | 独立的无内容或无匹配区域 → EmptyState。服务商卡头的数量／无模型短描述始终是行内副标题。 |
| [加载与状态](control-inventory.md#加载与状态) | 48 | 真实旋转指示 → Spinner；错误、进度文字、仅读屏说明继续保留状态/播报，已有文字动画按实际语义核实。 |
| [折叠](control-inventory.md#折叠) | 37 | 原生 details/summary 保留；自绘活动折叠以 Button 控制同一内容区。思考等级的内联编辑仍使用按钮与输入。 |
| [文件树](control-inventory.md#文件树) | 2 | 保留 tree/group 结构、目录原生折叠和文件选择，组合 ListItem/原生 li、Button 与 Icon。 |
| [进度](control-inventory.md#进度) | 4 | 原生 progress 保留值、最大值和可访问名称；环形图保留数值语义，任务状态图标用 Icon。 |
| [媒体与拖放](control-inventory.md#媒体与拖放) | 17 | 保留原生音视频播放及图片/原有链接，图片触发器与拖放入口组合 Button、Icon，排序手柄仍由 IconButton 转交拖动行为。 |
| [密钥](control-inventory.md#密钥) | 2 | 宿主 SecretComponent 保留，React 内需要挂载时用 NativeSlot 提供容器；自绘关联 Button/解除 IconButton 分列。 |
| [系统选择器](control-inventory.md#系统选择器) | 3 | 系统文件或目录选择窗口保留，取当前所属窗口；失败后的手工路径框归 Input。 |

上表的数字按各类分别统计。相同节点兼有动作、名称和提示时会重复出现在原索引。下方位置表按文件、构造写法、类、上下文合并跨类命中，再按目标排版。相同行号上的同类不同节点以“×2”标明。名称继承、仅提供 title 的地方以及宿主提示的具体实参见[图标名称与内联文案](copy-inventory.md)。

## 视图、弹窗与宿主能力

| 界面入口 | 所属批次与主目标 | 状态 |
|---|---|---|
| 主聊天 · [main.ts L72](../../src/main.ts#L72), [main.ts L109](../../src/main.ts#L109), [ChatTabs.tsx L277](../../src/interaction/ChatTabs.tsx#L277), [App.tsx L1170](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/App.tsx#L1170), [ChatView.tsx L61](../../src/interaction/ChatView.tsx#L61), [ChatView.tsx L69](../../src/interaction/ChatView.tsx#L69) | 1 · 宿主 ItemView 及 React 根；区域内原语接入 | 宿主挂载已复核，区域 1 内容迁移完成 |
| 侧聊 · [App.tsx L514](../../src/interaction/App.tsx#L514), [SideChatView.tsx L257](../../src/interaction/SideChatView.tsx#L257), [SideChatView.tsx L231](../../src/interaction/SideChatView.tsx#L231), [SideChatView.tsx L251](../../src/interaction/SideChatView.tsx#L251) | 1 · 宿主 ItemView 及已有叶子/React 根；输入区在 4 复用 | 宿主挂载已复核，区域 1 叶子内容迁移完成 |
| 子助手详情 · [App.tsx L581](../../src/interaction/App.tsx#L581), [SubagentView.tsx L76](../../src/interaction/SubagentView.tsx#L76), [conversationViews.ts L20](../../src/interaction/conversationViews.ts#L20), [SubagentView.tsx L34](../../src/interaction/SubagentView.tsx#L34), [SubagentView.tsx L41](../../src/interaction/SubagentView.tsx#L41) | 1 · 宿主 ItemView 及状态驱动的既有根 | 宿主挂载已复核，区域 1 内容迁移完成 |
| 技能设置 React 根 · [SettingsTab.ts L278](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/SettingsTab.ts#L278), [skillUi.tsx L16](../../src/interaction/skills/skillUi.tsx#L16), [skillUi.tsx L36](../../src/interaction/skills/skillUi.tsx#L36), [skillUi.tsx L39](../../src/interaction/skills/skillUi.tsx#L39), [SettingsTab.ts L323](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/SettingsTab.ts#L323) | 5 · 现有 React 根与宿主偏好设置行 | 共用挂载已验，技能草稿退出前依原顺序保存，关闭后释放。 [实机](../ui-reports/phase-3-region-5-host.md#共用设置导航与生命周期) |
| 技能弹窗 React 根 · [dialog.tsx L19](../../src/interaction/skills/dialog.tsx#L19), [dialog.tsx L25](../../src/interaction/skills/dialog.tsx#L25), [dialog.tsx L39](../../src/interaction/skills/dialog.tsx#L39) | 3 · DialogLayout，宿主 Modal 内 React 根 | 已迁移，沿用宿主弹窗及原 React 根，接入统一容器和键盘范围。 |
| 斜杠技能选择小根 · [App.tsx L1006](../../src/interaction/App.tsx#L1006), [SideChatView.tsx L164](../../src/interaction/SideChatView.tsx#L164), [TaskInput.tsx L203](../../src/interaction/components/TaskInput.tsx#L203), [TaskInput.tsx L205](../../src/interaction/components/TaskInput.tsx#L205), [SlashSuggestions.tsx L190](../../src/interaction/components/SlashSuggestions.tsx#L190) | 2 · Popover 的技能列表内容，保留独立根与释放回调 | 已迁移。区域 4 将内容根接入共用挂载，原容器及退出释放经独立审查和实机复核。 |
| 会话回顾与压缩小根 · [App.tsx L1115](../../src/interaction/App.tsx#L1115), [slashActions.tsx L24](../../src/interaction/slashActions.tsx#L24), [slashActions.tsx L26](../../src/interaction/slashActions.tsx#L26), [SlashSuggestions.tsx L190](../../src/interaction/components/SlashSuggestions.tsx#L190) | 2 · Popover 自定义内容，正文用宿主 MarkdownRenderer | 已迁移。区域 4 共用挂载继续由 Obsidian 渲染 Markdown，双文档和迟到渲染独立复核通过。 |
| 逐文件差异小根 · [App.tsx L1118](../../src/interaction/App.tsx#L1118), [slashActions.tsx L224](../../src/interaction/slashActions.tsx#L224), [slashActions.tsx L230](../../src/interaction/slashActions.tsx#L230), [SlashSuggestions.tsx L190](../../src/interaction/components/SlashSuggestions.tsx#L190) | 2 · Popover 自定义差异内容，原生折叠 | 已迁移并复核保留原生展开。区域 4 共用挂载，退出释放经独立审查和实机复核。 |
| 通用 · [SettingsTab.ts L171](../../src/interaction/SettingsTab.ts#L171) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 保留已复核（原生设置行、界面语言及日志保留）。 [实机](../ui-reports/phase-3-region-5-host.md#普通原生设置行) |
| 个性化 · [SettingsTab.ts L272](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/SettingsTab.ts#L272), [WritingRulesSettings.ts L6](../../src/interaction/WritingRulesSettings.ts#L6), [ContextPreferences.ts L82](../../src/interaction/ContextPreferences.ts#L82) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 保留原生设置行。写作编辑器和两层弹窗已迁移；本地记忆、目录上下文使用已复核的原入口。 |
| 模型 · [SettingsTab.ts L200](../../src/interaction/SettingsTab.ts#L200), [ModelSettings.ts L32](../../src/interaction/ModelSettings.ts#L32) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 自绘服务商卡头、下层列表和空态已迁移，原生动作保留已复核。 [实机](../ui-reports/phase-3-region-5-host.md#模型设置的服务商卡片) |
| 服务 · [SettingsTab.ts L277](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/SettingsTab.ts#L277), [ServiceSettings.ts L13](../../src/interaction/ServiceSettings.ts#L13), [mediaSettingsUi.ts L38](../../src/interaction/mediaSettingsUi.ts#L38) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 原生服务设置保留，网页摘要分段已迁移，媒体字段及帮助按位置表复核。 [实机](../ui-reports/phase-3-region-5-host.md#mcp-与网页摘要分段单选) |
| 技能 · [skillUi.tsx L153](../../src/interaction/skills/skillUi.tsx#L153), [skillDetails.tsx L207](../../src/interaction/skills/skillDetails.tsx#L207), [generalSettings.ts L7](../../src/interaction/skills/generalSettings.ts#L7) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 列表、详情和文件树已迁移，原生目录选择与预算保留已复核。 [实机](../ui-reports/phase-3-region-5-host.md#技能列表与搜索) |
| 子助手 · [SettingsTab.ts L279](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/SettingsTab.ts#L279), [SubagentSettings.ts L14](../../src/interaction/SubagentSettings.ts#L14) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 保留已复核（原生设置行和既有角色编辑入口）。 [实机](../ui-reports/phase-3-region-5-host.md#普通原生设置行) |
| MCP · [SettingsTab.ts L280](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/SettingsTab.ts#L280), [McpSettings.ts L12](../../src/interaction/McpSettings.ts#L12) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 行内自绘控件、设置导航和纯文字提示已迁移，原生菜单和阈值控件保留已复核。 [实机](../ui-reports/phase-3-region-5-host.md#mcp-列表阈值和排序) |
| 高级 · [SettingsTab.ts L210](../../src/interaction/SettingsTab.ts#L210), [dataDirectorySettings.ts L66](../../src/interaction/dataDirectorySettings.ts#L66), [mediaSettingsUi.ts L82](../../src/interaction/mediaSettingsUi.ts#L82) | 5 · 原设置页挂载；保留宿主行，自绘内容按位置表接入 | 保留已复核（原生高级设置行与数据目录说明）。 [实机](../ui-reports/phase-3-region-5-host.md#普通原生设置行) |
| 添加服务商 · [ModelSettings.ts L75](../../src/interaction/ModelSettings.ts#L75), [ModelSettings.ts L247](../../src/interaction/ModelSettings.ts#L247) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享正文、搜索、分类和卡片已迁移。宿主外壳、配置窗交接及可访问计数已复核。 [实机](../ui-reports/phase-3-region-3-host.md#添加服务商) |
| 配置服务商 · [ModelSettings.ts L140](../../src/interaction/ModelSettings.ts#L140), [ModelSettings.ts L307](../../src/interaction/ModelSettings.ts#L307), [ModelSettings.ts L384](../../src/interaction/ModelSettings.ts#L384), [ProviderConfigModal.ts L82](../../src/interaction/ProviderConfigModal.ts#L82) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 外层共享布局和两个输入已验收，宿主原生动作与下拉已复核。模型候选和常驻已添加模型列表均接入共享层，键盘移除与子窗回焦已复核。 [外层实机](../ui-reports/phase-3-region-3-host.md#配置服务商) · [候选实机](../ui-reports/phase-3-region-3-host.md#模型候选面板) · [常驻列表实机](../ui-reports/phase-3-region-3-host.md#已添加模型列表) |
| 配置单个模型 · [ModelSettings.ts L167](../../src/interaction/ModelSettings.ts#L167), [ProviderConfigModal.ts L607](../../src/interaction/ProviderConfigModal.ts#L607), [ModelConfigModal.ts L97](../../src/interaction/ModelConfigModal.ts#L97), [modelConfigFields.ts L149](../../src/interaction/modelConfigFields.ts#L149) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享正文、类型、预设及档位已迁移。宿主按钮、下拉、开关、取消和草稿交接已复核。 [实机](../ui-reports/phase-3-region-3-host.md#配置单个模型) |
| 登录提示 · [ProviderConfigModal.ts L417](../../src/interaction/ProviderConfigModal.ts#L417), [oauthInteraction.ts L98](../../src/interaction/oauthInteraction.ts#L98) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 交互提示已使用共享布局和输入。设备码沿用宿主通知。服务商设置入口按其所属条目复核。 [实机](../ui-reports/phase-3-region-3-host.md#登录提示) |
| MCP 服务器编辑 · [McpSettings.ts L44](../../src/interaction/McpSettings.ts#L44), [McpSettings.ts L173](../../src/interaction/McpSettings.ts#L173), [McpSettingsEditor.ts L11](../../src/interaction/McpSettingsEditor.ts#L11), [mcpServerForm.ts L123](../../src/interaction/mcpServerForm.ts#L123) | 5 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享正文、分区选择、连接输入和工具控件已迁移，宿主外壳与保存入口已复核。 [实机](../ui-reports/phase-3-region-5-host.md#mcp-编辑器外层和工具) |
| MCP 导入配置 · [McpSettings.ts L45](../../src/interaction/McpSettings.ts#L45), [McpSettings.ts L190](../../src/interaction/McpSettings.ts#L190) | 5 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享正文、预览与多行输入已迁移，宿主外壳及取消已复核。 [实机](../ui-reports/phase-3-region-5-host.md#mcp-导入弹窗) |
| 自定义指令编辑 · [SettingsTab.ts L206](../../src/interaction/SettingsTab.ts#L206), [WritingRulesSettings.ts L13](../../src/interaction/WritingRulesSettings.ts#L13) | 5 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享正文、输入和图标已迁移；原生设置行、弹窗外壳、焦点与并发写保护已复核。 [实机](../ui-reports/phase-3-region-5-host.md#写作规则编辑器) |
| 未保存指令 · [WritingRulesSettings.ts L77](../../src/interaction/WritingRulesSettings.ts#L77), [WritingRulesSettings.ts L83](../../src/interaction/WritingRulesSettings.ts#L83) | 5 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享操作容器已迁移；原生按键、继续、丢弃与保存确认已复核。 [实机](../ui-reports/phase-3-region-5-host.md#写作规则编辑器) |
| 管理长期记忆 · [ContextPreferences.ts L108](../../src/interaction/ContextPreferences.ts#L108), [ContextPreferences.ts L51](../../src/interaction/ContextPreferences.ts#L51) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享正文和空态已迁移。原生列表设置行、刷新和导入已复核。 [实机](../ui-reports/phase-3-region-3-host.md#长期记忆弹窗) |
| 编辑记忆 · [ContextPreferences.ts L70](../../src/interaction/ContextPreferences.ts#L70), [ContextPreferences.ts L8](../../src/interaction/ContextPreferences.ts#L8) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享正文和动作已迁移。原生字段及保存错误回执已复核。 [实机](../ui-reports/phase-3-region-3-host.md#长期记忆弹窗) |
| 删除记忆 · [ContextPreferences.ts L29](../../src/interaction/ContextPreferences.ts#L29), [ContextPreferences.ts L30](../../src/interaction/ContextPreferences.ts#L30) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享动作区已迁移。宿主嵌套确认和逐层取消已复核。 [实机](../ui-reports/phase-3-region-3-host.md#长期记忆弹窗) |
| 添加共享技能目录 · [generalSettings.ts L45](../../src/interaction/skills/generalSettings.ts#L45), [generalSettings.ts L27](../../src/interaction/skills/generalSettings.ts#L27) | 5 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 原生系统选择器和原生设置行保留。系统失败时的手工弹窗改用共享布局，输入、保存及错误按原入口。 [实机](../ui-reports/phase-3-region-5-host.md#共享技能目录及原生预算) |
| 子助手角色编辑 · [SubagentSettings.ts L68](../../src/interaction/SubagentSettings.ts#L68), [SubagentSettings.ts L105](../../src/interaction/SubagentSettings.ts#L105) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 内容已迁移。六个原生字段、保存与取消已复核。 [实机](../ui-reports/phase-3-region-3-host.md#子助手角色编辑) |
| 编辑目标 · [useChatGoal.tsx L264](../../src/interaction/useChatGoal.tsx#L264), [useChatGoal.tsx L77](../../src/interaction/useChatGoal.tsx#L77), [useChatGoal.tsx L79](../../src/interaction/useChatGoal.tsx#L79) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共享弹窗正文和动作已迁移。原生设置行、浏览器焦点与斜杠入口均已复核。 [实机](../ui-reports/phase-3-region-3-host.md#目标编辑) |
| 图片预览 · [renderChatMedia.ts L98](../../src/interaction/renderChatMedia.ts#L98), [GeneratedMedia.tsx L63](../../src/interaction/components/GeneratedMedia.tsx#L63), [PastedImageThumbnail.tsx L23](../../src/interaction/components/PastedImageThumbnail.tsx#L23), [imagePreview.ts L8](../../src/interaction/imagePreview.ts#L8) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 内容已迁移，宿主外壳、原生图片与失败回退已复核。 [实机](../ui-reports/phase-3-region-3-host.md#图片预览) |
| 通用操作确认 · [ConfirmModal.ts L16](../../src/interaction/ConfirmModal.ts#L16), [App.tsx L323](../../src/interaction/App.tsx#L323), [App.tsx L384](../../src/interaction/App.tsx#L384), [App.tsx L427](../../src/interaction/App.tsx#L427), [App.tsx L648](../../src/interaction/App.tsx#L648), [useChatGoal.tsx L94](../../src/interaction/useChatGoal.tsx#L94), [ModelSettings.ts L81](../../src/interaction/ModelSettings.ts#L81), [ModelSettings.ts L176](../../src/interaction/ModelSettings.ts#L176), [ProviderConfigModal.ts L806](../../src/interaction/ProviderConfigModal.ts#L806), [SubagentSettings.ts L80](../../src/interaction/SubagentSettings.ts#L80), [mcpSettingsControls.ts L18](../../src/interaction/mcpSettingsControls.ts#L18), [McpSettingsEditor.ts L171](../../src/interaction/McpSettingsEditor.ts#L171) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 内容已迁移，原生外壳和按钮已复核。 [实机与对照](../ui-reports/phase-3-region-3-host.md#通用操作确认) |
| 续做发送预览 · [SubagentRequests.tsx L39](../../src/interaction/components/SubagentRequests.tsx#L39), [ResumeConfirmModal.ts L17](../../src/interaction/ResumeConfirmModal.ts#L17) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 内容已迁移，原生外壳、折叠及确认按钮已复核。 [实机及离线回执](../ui-reports/phase-3-region-3-host.md#续做发送预览) |
| 技能弹窗系列 · [dialog.tsx L22](../../src/interaction/skills/dialog.tsx#L22), [main.ts L44](../../src/main.ts#L44), [skillUi.tsx L22](../../src/interaction/skills/skillUi.tsx#L22), [skillUi.tsx L105](../../src/interaction/skills/skillUi.tsx#L105), [skillUi.tsx L119](../../src/interaction/skills/skillUi.tsx#L119), [skillUi.tsx L130](../../src/interaction/skills/skillUi.tsx#L130), [importDialogs.tsx L22](../../src/interaction/skills/importDialogs.tsx#L22), [importDialogs.tsx L127](../../src/interaction/skills/importDialogs.tsx#L127), [importDialogs.tsx L184](../../src/interaction/skills/importDialogs.tsx#L184) | 3 · DialogLayout（仅内容）＋宿主 Modal 外壳；嵌入的 Setting 与宿主控件保留 | 共用确认、审阅、本地导入、系统搜索及内置恢复已迁移，技能设置详情另经区域 5 验收。 [弹窗实机](../ui-reports/phase-3-region-3-host.md#技能审阅和存放位置) · [详情实机](../ui-reports/phase-3-region-5-host.md#技能详情与文件树) |
| 设置 → 服务中的搜索 API 密钥，以及模型服务商配置弹窗中的凭据 · [ServiceSettings.ts L154](../../src/interaction/ServiceSettings.ts#L154), [ProviderConfigModal.ts L320](../../src/interaction/ProviderConfigModal.ts#L320), [credentialLink.ts L14](../../src/interaction/credentialLink.ts#L14), [credentialLink.ts L39](../../src/interaction/credentialLink.ts#L39) | 3 / 5 · 宿主 SecretComponent 以及原生选择窗口，在 React 中使用 NativeSlot | 保留已复核（宿主选择器）。行内自绘操作在区域 1 迁移。 |
| 设置 → MCP 的服务器编辑弹窗 · [mcpServerForm.ts L147](../../src/interaction/mcpServerForm.ts#L147), [mcpServerForm.ts L162](../../src/interaction/mcpServerForm.ts#L162), [mcpServerForm.ts L72](../../src/interaction/mcpServerForm.ts#L72), [mcpServerForm.ts L167](../../src/interaction/mcpServerForm.ts#L167), [mcpServerForm.ts L171](../../src/interaction/mcpServerForm.ts#L171), [mcpServerForm.ts L30](../../src/interaction/mcpServerForm.ts#L30), [mcpServerForm.ts L48](../../src/interaction/mcpServerForm.ts#L48) | 5 · 宿主 SecretComponent 以及原生选择窗口，在 React 中使用 NativeSlot | 保留已复核（宿主密钥选择及原生弹窗）。插件连接及解除按钮使用共享层与宿主提示。 [实机](../ui-reports/phase-3-region-5-host.md#mcp-服务器工具及凭据提示) |
| 聊天历史／已归档 · [ChatView.tsx L42](../../src/interaction/ChatView.tsx#L42), [ChatNavigation.tsx](../../src/interaction/components/ChatNavigation.tsx) | 2 · Popover，保留原生标题动作和确认窗 | 已迁移，独立审查通过。 [验证记录](../ui-reports/phase-3-region-2-host.md#主聊历史与归档) |
| 指标详情、任务清单 · [用量和上下文](../../src/interaction/components/ChatMetrics.tsx), [任务清单](../../src/interaction/components/ChatTaskProgress.tsx), [指标详情](../../src/interaction/components/MetricPopover.tsx) | 2 · Popover，保留悬停、固定和原始数据 | 已迁移，独立复审通过。 [实机](../ui-reports/phase-3-region-2-host.md#会话用量和任务清单) |
| 后台命令任务 · [后台任务面板](../../src/interaction/components/BackgroundShellJobs.tsx) | 2 · 共享 Popover、按钮、列表行、状态标识及宿主提示 | 已迁移，独立复审通过。 [实机](../ui-reports/phase-3-region-2-host.md#后台命令任务) |
| 模型与服务商选择 · [模型与服务商浮层](../../src/interaction/components/ChatModelPicker.tsx) | 2 · 共享 Popover、列表行、按钮、搜索输入和空状态 | 已迁移，独立复审通过。 [实机](../ui-reports/phase-3-region-2-host.md#聊天模型与服务商选择) |
| 资料、技能、斜杠建议与命令二级面板 · [ContextPicker.tsx L327](../../src/interaction/components/ContextPicker.tsx#L327), [ContextPicker.tsx L359](../../src/interaction/components/ContextPicker.tsx#L359), [SkillTextArea.tsx L283](../../src/interaction/components/SkillTextArea.tsx#L283), [SlashSuggestions.tsx L432](../../src/interaction/components/SlashSuggestions.tsx#L432), [SlashSuggestions.tsx L200](../../src/interaction/components/SlashSuggestions.tsx#L200) | 2 · Popover，内部候选、动作、内容与宿主菜单按下方节点分列 | 已迁移。草稿持焦时由编辑器管理活动候选，二级面板通过共享浮层在所属窗口显示。 |
| 斜杠命令 `/mcp` · [App.tsx L1008](../../src/interaction/App.tsx#L1008), [slashActions.tsx L52](../../src/interaction/slashActions.tsx#L52), [SideChatView.tsx L165](../../src/interaction/SideChatView.tsx#L165), [slashActions.tsx L43](../../src/interaction/slashActions.tsx#L43), [slashActions.tsx L104](../../src/interaction/slashActions.tsx#L104), [slashActions.tsx L138](../../src/interaction/slashActions.tsx#L138), [SlashSuggestions.tsx L190](../../src/interaction/components/SlashSuggestions.tsx#L190) | 2 · Popover，内部候选、动作、内容与宿主菜单按下方节点分列 | 已迁移（主聊选择和提示模板入口，侧聊只读；状态刷新及退出释放订阅。） |
| 主聊天斜杠命令 `/agents` · [App.tsx L1008](../../src/interaction/App.tsx#L1008), [slashActions.tsx L142](../../src/interaction/slashActions.tsx#L142), [slashActions.tsx L158](../../src/interaction/slashActions.tsx#L158), [SlashSuggestions.tsx L190](../../src/interaction/components/SlashSuggestions.tsx#L190) | 2 · Popover，内部候选、动作、内容与宿主菜单按下方节点分列 | 已迁移（共享角色行和动作，延续现有角色范围、禁用与设置订阅。） |
| 执行模式 · [聊天工具栏的单选](../../src/interaction/components/ExecutionModePicker.tsx#L45) | 2 · 使用共享 Select，明确选择「完全访问」后沿用宿主确认。确认窗内容归区域 3 | 已迁移，独立复审通过。早期构建实机验证取消与回焦，最终交接用离线 Chromium 复验。 [验收记录](../ui-reports/phase-3-region-2-host.md#主聊执行模式) |
| 子助手列表 · [子助手活动和面板](../../src/interaction/components/SubagentsPanel.tsx) | 2 · 共享 Popover、按钮、列表项、状态标识和输入框，保留宿主菜单 | 已迁移，独立复审通过。 [实机](../ui-reports/phase-3-region-2-host.md#子助手面板和详情) |
| 文本选区工具条 · [选区和操作](../../src/interaction/components/TranscriptSelection.tsx) | 2 · Popover，按首个可见选区矩形定位 | 已迁移，独立复审通过。 [实机](../ui-reports/phase-3-region-2-host.md#聊天正文选区) |
| 轮次导航与预览 · [宽窄栏导航](../../src/interaction/components/JumpNavigator.tsx), [轮次预览内容](../../src/interaction/components/TurnNavigator.tsx) | 2 · Popover，保留刻度导航及有序列表 | 已迁移，独立复审通过。 [实机](../ui-reports/phase-3-region-2-host.md#聊天轮次导航) |
| 服务商配置中的模型名单 · [ProviderConfigModal.ts L521](../../src/interaction/ProviderConfigModal.ts#L521), [ProviderConfigModal.ts L528](../../src/interaction/ProviderConfigModal.ts#L528) | 3 · Popover，内嵌 Tabs、Input、复选框及 ListItem | 已迁移，Obsidian 原生逐层 Esc、键盘、搜索与草稿保留通过。 [实机](../ui-reports/phase-3-region-3-host.md#模型候选面板) |
| 技能页的「添加技能」 · [菜单入口](../../src/interaction/skills/skillUi.tsx#L172) | 2 · 共享 Menu 与宿主弹窗交接。弹窗内容归区域 3，设置页其余接入归区域 5 | 已迁移，独立复审通过。实机核对菜单键盘、回焦及本地导入弹窗交接。 [验收记录](../ui-reports/phase-3-region-2-host.md#技能页的添加菜单) |
| 原生菜单 · [ChatTabBar.tsx L102](../../src/interaction/components/ChatTabBar.tsx#L102), [ChatTabBar.tsx L198](../../src/interaction/components/ChatTabBar.tsx#L198), [McpSettings.ts L43](../../src/interaction/McpSettings.ts#L43), [McpSettings.ts L90](../../src/interaction/McpSettings.ts#L90), [McpSettings.ts L138](../../src/interaction/McpSettings.ts#L138), [SubagentsPanel.tsx L209](../../src/interaction/components/SubagentsPanel.tsx#L209) | 2 / 5 · 宿主 Menu 及其菜单项 | 保留已复核，覆盖主聊标签、子助手及 MCP 的添加、过滤和排序入口。 [主聊实机](../ui-reports/phase-3-region-2-host.md#主聊标签栏) · [MCP 实机](../ui-reports/phase-3-region-5-host.md#mcp-列表阈值和排序) |
| 聊天消息的引用展开 · [消息内引用](../../src/interaction/components/ChatTurn.tsx#L107) | 1 · 保留浏览器原生折叠 | 保留已复核。 |
| 返回最新回合 · [正文导航按钮](../../src/interaction/components/ExecutionView.tsx#L152) | 1 · IconButton 与宿主文字提示 | 已迁移，独立审查通过。 |
| 模型配置的内联编辑 · [模型配置弹窗](../../src/interaction/ModelConfigModal.ts#L510) | 3 · 内联编辑区使用 Button 与 Input | 已迁移并通过独立复审。保留回车提交、原档位限制与回焦，宿主 Esc 顺序经同入口对照。 [实机与离线复核](../ui-reports/phase-3-region-3-host.md#配置单个模型) |
| 输入区的引用展开 · [资料标签](../../src/interaction/components/ContextPicker.tsx#L49) | 4 · 保留浏览器原生折叠 | 保留已复核。实机用空格展开引用、Tab 到正文，移除后焦点回编辑器。 [实机记录](../ui-reports/phase-3-region-4-host.md#已选资料与引用) |
| 设置页帮助说明 · [帮助图标的文字提示](../../src/interaction/settingsHelp.ts#L9) | 5 · 保留宿主提示 | 保留已复核，Obsidian 展示原说明，图标已由共用宿主入口绘制。 [实机](../ui-reports/phase-3-region-5-host.md#普通原生设置行) |
| 原生文件与文件夹选择 · [系统窗口入口](../../src/interaction/externalReferencePicker.ts#L42) | 2 / 3 / 5 · 保留所属文档的系统窗口 | 保留已复核。资料离线回放，本地技能导入和共享技能目录取得真实系统选择窗口证据。 [实机](../ui-reports/phase-3-region-5-host.md#共享技能目录及原生预算) |

另按宿主调用表继承以下目标。本表每项涵盖所链接章节中的**全部文件和行号**。已进入下方控件位置表的同一个构造只需登记一次。Setting 工厂的动态设置键和状态变体按[逐行设置清单](settings-rows.md)分别核对；方案 A 没有 SettingsSection / SettingsRow 迁移目标。

| 宿主或资料入口 | 绑定的目标 | 进度 |
|---|---|---|
| [extends ItemView（3 处）](host-inventory.md#extends-itemview3-处) | 保留宿主 ItemView | 保留已复核（三处挂载，区域 1 添加共享样式作用域） |
| [extends Modal（7 处）](host-inventory.md#extends-modal7-处) | 保留宿主外壳；插件内容用 DialogLayout | 原生外壳保留已复核（模型、服务商、登录、MCP 和写作编辑等）。 |
| [extends PluginSettingTab（1 处）](host-inventory.md#extends-pluginsettingtab1-处) | 保留宿主 PluginSettingTab | 保留已复核（两种设置入口、重复打开、焦点和释放）。 [实机](../ui-reports/phase-3-region-5-host.md#共用设置导航与生命周期) |
| [MarkdownRenderer.render（2 处）](host-inventory.md#markdownrendererrender2-处) | 保留宿主 MarkdownRenderer 与渲染生命周期 | 保留已复核（聊天正文与技能预览） |
| [pickExternalReference（3 处）](host-inventory.md#pickexternalreference3-处) | 保留系统文件/目录选择窗口 | 保留已复核，资料替身及本地技能导入、共享技能目录原生窗口各按入口验收。 |
| [vaultSuggestions（2 处）](host-inventory.md#vaultsuggestions2-处) | 库内候选接入共享 Popover，沿用 Vault 搜索逻辑 | 主聊手动选择和草稿内引用均已迁移并通过实机验证。读代码确认 `/review` 的笔记选择也进入已迁移的斜杠二级选择面板，沿用原筛选。 [聊天资料验收记录](../ui-reports/phase-3-region-2-host.md#聊天参考资料选择) · [斜杠二级面板验收记录](../ui-reports/phase-3-region-2-host.md#斜杠命令候选和二级面板) |
| [宿主 setTooltip（4 处）](host-inventory.md#宿主-settooltip4-处) | 保留宿主提示；文案和仅溢出条件按各调用处核对 | 保留已复核（两个设置帮助调用、技能列表和技能详情各一处）。 |
| [控件的 setTooltip（9 处）](host-inventory.md#控件的-settooltip9-处) | 保留宿主提示；文案和仅溢出条件按各调用处核对 | 保留已复核（模型及服务商设置、角色和技能目录的宿主提示）。 |
| [构造 ButtonComponent（31 处）](host-inventory.md#构造-buttoncomponent31-处) | 保留宿主 ButtonComponent | 保留已复核，覆盖配置、确认、模型卡片和指令等原生按钮。 |
| [构造 Component（2 处）](host-inventory.md#构造-component2-处) | 保留宿主 MarkdownRenderer 与渲染生命周期 | 保留已复核（原宿主组件挂载及释放） |
| [构造 DropdownComponent（12 处）](host-inventory.md#构造-dropdowncomponent12-处) | 保留宿主 DropdownComponent | 保留已复核，覆盖模型、媒体、服务商、角色、登录及 MCP 加载方式。 |
| [构造 Menu（6 处）](host-inventory.md#构造-menu6-处) | 保留宿主 Menu | 保留已复核（主聊两处、子助手一处、MCP 三处）。 |
| [构造 Modal（11 处）](host-inventory.md#构造-modal11-处) | 保留宿主外壳；插件内容用 DialogLayout | 保留已复核（对话框外壳）。共享正文改动及原生回退路径见各区域。 |
| [构造 Notice（51 处）](host-inventory.md#构造-notice51-处) | 保留宿主 Notice | 保留已复核（原生通知、登录设备码及错误反馈，按区域登记）。 |
| [构造 SecretComponent（2 处）](host-inventory.md#构造-secretcomponent2-处) | 保留宿主密钥控件；React 挂载点用 NativeSlot | 保留已复核，服务商和 MCP 两处均继续调用原生选择器。 |
| [构造 Setting（48 处）](host-inventory.md#构造-setting48-处) | 保留宿主 Setting | 保留已复核，按方案 A 及各业务入口的设置行台账检查。 |
| [构造 ToggleComponent（2 处）](host-inventory.md#构造-togglecomponent2-处) | 保留宿主 ToggleComponent | 保留已复核（单模型媒体与服务商级宿主开关）。 |
| [设置行 addButton（19 处）](host-inventory.md#设置行-addbutton19-处) | 保留宿主 addButton | 保留已复核（原生设置行动作）。 |
| [设置行 addDropdown（7 处）](host-inventory.md#设置行-adddropdown7-处) | 保留宿主 addDropdown | 保留已复核（原生设置行下拉）。 |
| [设置行 addExtraButton（2 处）](host-inventory.md#设置行-addextrabutton2-处) | 保留宿主 addExtraButton | 保留已复核（角色及共享目录行的附加动作）。 |
| [设置行 addText（9 处）](host-inventory.md#设置行-addtext9-处) | 保留宿主 addText | 保留已复核（原生设置行文字及数值语义）。 |
| [设置行 addTextArea（4 处）](host-inventory.md#设置行-addtextarea4-处) | 保留宿主 addTextArea | 保留已复核（记忆正文、角色指令和目标编辑） |
| [设置行 addToggle（5 处）](host-inventory.md#设置行-addtoggle5-处) | 保留宿主 addToggle | 保留已复核（原生设置行开关）。 |

宿主 SettingGroup 在生产源码没有直接构造；设置页使用宿主的设置分组定义。库内资料候选是插件选择面板，系统文件选择器和宿主密钥选择器分别有独立归属。正文继续使用原有 Markdown 渲染、远程媒体点击授权与原生播放机制。[宿主调用来源](host-inventory.md) · [现有消息正文样式](style-inventory.md)

## 实现位置与状态

下列行号全部指向分支起点。相同文件的同类位置可共同更新。按钮形状、菜单角色与视觉状态重叠时，以该行的“主目标”确定实际拥有交互语义的原语；配套图标、提示、原生选项、列表或触发器按周边节点配合。含触发器、列表及其他控件的复杂面板按 Popover 处理。列表中只能选一个值的区域以 Select 管理选择，保持当前可编辑输入的 activedescendant、IME、禁用项与选择时机；具体无头库适配在 2A 待核实。

### 区域 1 · 叶子与共用内容

| 起点文件 | 行（同一写法） | 现有写法 | 主目标 | 状态／批次证据 |
|---|---|---|---|---|
| interaction/App.tsx | [1279](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/App.tsx#L1279) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（近期区存在时按原名称分组） |
| interaction/ChatTabs.tsx | [263](../../src/interaction/ChatTabs.tsx#L263) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（加载历史状态正文） |
| interaction/ChatView.tsx | [41](../../src/interaction/ChatView.tsx#L41), [42](../../src/interaction/ChatView.tsx#L42) | 宿主方法 addAction | 宿主 addAction 保留 | 保留已复核（宿主视图工具栏入口） |
| interaction/components/ActivityDisclosure.tsx | [34](../../src/interaction/components/ActivityDisclosure.tsx#L34) | JSX button (type=button) | Button | 已迁移（共享折叠动作和宿主溢出提示） |
| interaction/components/ActivityDisclosure.tsx | [36](../../src/interaction/components/ActivityDisclosure.tsx#L36) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（共享折叠动作和宿主溢出提示） |
| interaction/components/ActivityDisclosure.tsx | [37](../../src/interaction/components/ActivityDisclosure.tsx#L37), [42](../../src/interaction/components/ActivityDisclosure.tsx#L42) | JSX ChatIcon | Icon | 已迁移（共享折叠动作和宿主溢出提示） |
| interaction/components/ApprovalView.tsx | [35](../../src/interaction/components/ApprovalView.tsx#L35) | DOM section | 卡片组合（内部原语分列） | 已迁移（审批卡片，独立复审通过） |
| interaction/components/ApprovalView.tsx | [37](../../src/interaction/components/ApprovalView.tsx#L37) | JSX ChatIcon | Icon | 已迁移（审批卡片，独立复审通过） |
| interaction/components/ApprovalView.tsx | [57](../../src/interaction/components/ApprovalView.tsx#L57), [58](../../src/interaction/components/ApprovalView.tsx#L58) | JSX button (type=button) | Button | 已迁移（审批卡片，独立复审通过） |
| interaction/components/ChatGoalStatus.tsx | [23](../../src/interaction/components/ChatGoalStatus.tsx#L23) | JSX time | 语义容器/正文（名称随载体） | 保留已复核（时间及状态卡片语义） |
| interaction/components/ChatGoalStatus.tsx | [38](../../src/interaction/components/ChatGoalStatus.tsx#L38) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（时间及状态卡片语义） |
| interaction/components/ChatGoalStatus.tsx | [40](../../src/interaction/components/ChatGoalStatus.tsx#L40) | JSX button (type=button) | Button | 已迁移（共享目标操作及宿主提示） |
| interaction/components/ChatGoalStatus.tsx | [42](../../src/interaction/components/ChatGoalStatus.tsx#L42), [45](../../src/interaction/components/ChatGoalStatus.tsx#L45), [50](../../src/interaction/components/ChatGoalStatus.tsx#L50), [52](../../src/interaction/components/ChatGoalStatus.tsx#L52), [54](../../src/interaction/components/ChatGoalStatus.tsx#L54), [56](../../src/interaction/components/ChatGoalStatus.tsx#L56) | JSX ChatIcon | Icon | 已迁移（共享目标操作及宿主提示） |
| interaction/components/ChatGoalStatus.tsx | [44](../../src/interaction/components/ChatGoalStatus.tsx#L44) | JSX span | 浏览器 title → 宿主文字提示 | 已迁移（共享目标操作及宿主提示） |
| interaction/components/ChatGoalStatus.tsx | [49](../../src/interaction/components/ChatGoalStatus.tsx#L49), [51](../../src/interaction/components/ChatGoalStatus.tsx#L51), [53](../../src/interaction/components/ChatGoalStatus.tsx#L53), [55](../../src/interaction/components/ChatGoalStatus.tsx#L55) | JSX button (type=button) | IconButton | 已迁移（共享目标操作及宿主提示） |
| interaction/components/ChatGoalStatus.tsx | [66](../../src/interaction/components/ChatGoalStatus.tsx#L66), [68](../../src/interaction/components/ChatGoalStatus.tsx#L68) | JSX li | ListItem | 已迁移（共享目标操作及宿主提示） |
| interaction/components/ChatIcon.tsx | [6](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ChatIcon.tsx#L6) | 宿主图标 setIcon | Icon | 已迁移（绘制由共享图标统一，后续区域局部尺寸仍按台账） |
| interaction/components/ChatMarkdown.tsx | [46](../../src/interaction/components/ChatMarkdown.tsx#L46) | DOM a | 原生链接 | 保留已复核（宿主 Markdown 正文内的引用链接与提示） |
| interaction/components/ChatMetrics.tsx | [92](../../src/interaction/components/ChatMetrics.tsx#L92) | JSX ContextRing | 指标图形（保留数值语义） | 保留已复核（装饰性用量环，百分比由可见文字与进度条表达） |
| interaction/components/ChatMetrics.tsx | [95](../../src/interaction/components/ChatMetrics.tsx#L95) | JSX progress | 原生 progress | 保留已复核（原生进度条与数值语义；指标浮层归区域 2） |
| interaction/components/ChatPlanCard.tsx | [27](../../src/interaction/components/ChatPlanCard.tsx#L27) | JSX section | 卡片组合（内部原语分列） | 已迁移（计划卡片，独立复审通过） |
| interaction/components/ChatPlanCard.tsx | [28](../../src/interaction/components/ChatPlanCard.tsx#L28) | JSX details | 原生 details/summary | 保留已复核（浏览器原生折叠） |
| interaction/components/ChatPlanCard.tsx | [29](../../src/interaction/components/ChatPlanCard.tsx#L29) | JSX summary | 原生 details/summary | 保留已复核（浏览器原生折叠） |
| interaction/components/ChatPlanCard.tsx | [31](../../src/interaction/components/ChatPlanCard.tsx#L31) | JSX textarea | Textarea | 已迁移（计划卡片，独立复审通过） |
| interaction/components/ChatPlanCard.tsx | [36](../../src/interaction/components/ChatPlanCard.tsx#L36) | JSX li | ListItem | 已迁移（计划卡片，独立复审通过） |
| interaction/components/ChatPlanCard.tsx | [43](../../src/interaction/components/ChatPlanCard.tsx#L43), [44](../../src/interaction/components/ChatPlanCard.tsx#L44), [46](../../src/interaction/components/ChatPlanCard.tsx#L46), [47](../../src/interaction/components/ChatPlanCard.tsx#L47), [48](../../src/interaction/components/ChatPlanCard.tsx#L48), [49](../../src/interaction/components/ChatPlanCard.tsx#L49) | JSX button (type=button) | Button | 已迁移（计划卡片，独立复审通过） |
| interaction/components/ChatTaskProgress.tsx | [19](../../src/interaction/components/ChatTaskProgress.tsx#L19) | JSX ChatIcon | Icon | 已迁移（共享图标、加载指示及列表项，独立复审通过） |
| interaction/components/ChatTaskProgress.tsx | [29](../../src/interaction/components/ChatTaskProgress.tsx#L29) | JSX span (role=status) | 状态正文/播报（沿用语义） | 保留已复核（任务计数及读取失败播报） |
| interaction/components/ChatTaskProgress.tsx | [33](../../src/interaction/components/ChatTaskProgress.tsx#L33), [39](../../src/interaction/components/ChatTaskProgress.tsx#L39) | JSX span | 状态正文/播报（沿用语义） | 保留已复核（任务计数及读取失败播报） |
| interaction/components/ChatTaskProgress.tsx | [35](../../src/interaction/components/ChatTaskProgress.tsx#L35), [38](../../src/interaction/components/ChatTaskProgress.tsx#L38) | JSX TaskMark | Icon（任务状态） | 已迁移（共享图标、加载指示及列表项，独立复审通过） |
| interaction/components/ChatTaskProgress.tsx | [37](../../src/interaction/components/ChatTaskProgress.tsx#L37) | JSX li | ListItem | 已迁移（共享图标、加载指示及列表项，独立复审通过） |
| interaction/components/ChatTurn.tsx | [41](../../src/interaction/components/ChatTurn.tsx#L41) | JSX time | 浏览器 title → 宿主文字提示 | 已迁移（宿主文字提示，独立审查通过） |
| interaction/components/ChatTurn.tsx | [100](../../src/interaction/components/ChatTurn.tsx#L100), [329](../../src/interaction/components/ChatTurn.tsx#L329), [349](../../src/interaction/components/ChatTurn.tsx#L349) | JSX div (role=group) | 语义容器/正文（名称随载体） | 保留已复核（列表、警示及原生引用展开） |
| interaction/components/ChatTurn.tsx | [102](../../src/interaction/components/ChatTurn.tsx#L102) | JSX ul | 语义容器/正文（名称随载体） | 保留已复核（列表、警示及原生引用展开） |
| interaction/components/ChatTurn.tsx | [103](../../src/interaction/components/ChatTurn.tsx#L103), [123](../../src/interaction/components/ChatTurn.tsx#L123) | JSX li | Badge | 已迁移（共享徽标、图标及列表项，独立审查通过） |
| interaction/components/ChatTurn.tsx | [104](../../src/interaction/components/ChatTurn.tsx#L104), [108](../../src/interaction/components/ChatTurn.tsx#L108), [117](../../src/interaction/components/ChatTurn.tsx#L117), [124](../../src/interaction/components/ChatTurn.tsx#L124), [138](../../src/interaction/components/ChatTurn.tsx#L138), [141](../../src/interaction/components/ChatTurn.tsx#L141), [156](../../src/interaction/components/ChatTurn.tsx#L156), [180](../../src/interaction/components/ChatTurn.tsx#L180), [342](../../src/interaction/components/ChatTurn.tsx#L342), [346](../../src/interaction/components/ChatTurn.tsx#L346), [355](../../src/interaction/components/ChatTurn.tsx#L355) | JSX ChatIcon | Icon | 已迁移（共享徽标、图标及列表项，独立审查通过） |
| interaction/components/ChatTurn.tsx | [106](../../src/interaction/components/ChatTurn.tsx#L106), [114](../../src/interaction/components/ChatTurn.tsx#L114) | JSX li | ListItem | 已迁移（共享徽标、图标及列表项，独立审查通过） |
| interaction/components/ChatTurn.tsx | [107](../../src/interaction/components/ChatTurn.tsx#L107), [115](../../src/interaction/components/ChatTurn.tsx#L115) | JSX details | 原生 details/summary | 保留已复核（列表、警示及原生引用展开） |
| interaction/components/ChatTurn.tsx | [108](../../src/interaction/components/ChatTurn.tsx#L108), [116](../../src/interaction/components/ChatTurn.tsx#L116) | JSX summary | 原生 details/summary | 保留已复核（列表、警示及原生引用展开） |
| interaction/components/ChatTurn.tsx | [111](../../src/interaction/components/ChatTurn.tsx#L111), [120](../../src/interaction/components/ChatTurn.tsx#L120) | JSX pre | 语义容器/正文（名称随载体） | 保留已复核（列表、警示及原生引用展开） |
| interaction/components/ChatTurn.tsx | [134](../../src/interaction/components/ChatTurn.tsx#L134), [137](../../src/interaction/components/ChatTurn.tsx#L137), [140](../../src/interaction/components/ChatTurn.tsx#L140), [153](../../src/interaction/components/ChatTurn.tsx#L153), [341](../../src/interaction/components/ChatTurn.tsx#L341) | JSX button (type=button) | Button | 已迁移（共享消息及活动动作，宿主溢出提示） |
| interaction/components/ChatTurn.tsx | [155](../../src/interaction/components/ChatTurn.tsx#L155) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（共享消息及活动动作，宿主溢出提示） |
| interaction/components/ChatTurn.tsx | [178](../../src/interaction/components/ChatTurn.tsx#L178) | JSX div (role=live && item.tone === 'error' ? 'alert' : undefined) | 浏览器 title → 宿主文字提示 | 已迁移（宿主文字提示，独立审查通过） |
| interaction/components/ChatTurn.tsx | [286](../../src/interaction/components/ChatTurn.tsx#L286) | JSX ActivityDisclosure | 卡片组合（内部原语分列） | 已迁移（共享消息及活动动作，宿主溢出提示） |
| interaction/components/ChatTurn.tsx | [344](../../src/interaction/components/ChatTurn.tsx#L344), [354](../../src/interaction/components/ChatTurn.tsx#L354) | JSX button (type=button) | IconButton | 已迁移（复制反馈操作，独立审查通过） |
| interaction/components/CollaborationActivity.tsx | [11](../../src/interaction/components/CollaborationActivity.tsx#L11) | JSX button (type=button) | Button | 已迁移（协作来源动作） |
| interaction/components/EditableConversation.tsx | [46](../../src/interaction/components/EditableConversation.tsx#L46) | JSX input (type=text) | Input | 已迁移（历史与最近会话共用控件，独立审查通过） |
| interaction/components/EditableConversation.tsx | [48](../../src/interaction/components/EditableConversation.tsx#L48) | JSX button (type=submit) | IconButton | 已迁移（历史与最近会话共用控件，独立审查通过） |
| interaction/components/EditableConversation.tsx | [49](../../src/interaction/components/EditableConversation.tsx#L49), [51](../../src/interaction/components/EditableConversation.tsx#L51), [61](../../src/interaction/components/EditableConversation.tsx#L61), [64](../../src/interaction/components/EditableConversation.tsx#L64), [67](../../src/interaction/components/EditableConversation.tsx#L67) | JSX ChatIcon | Icon | 已迁移（历史与最近会话共用控件，独立审查通过） |
| interaction/components/EditableConversation.tsx | [50](../../src/interaction/components/EditableConversation.tsx#L50), [57](../../src/interaction/components/EditableConversation.tsx#L57), [62](../../src/interaction/components/EditableConversation.tsx#L62), [65](../../src/interaction/components/EditableConversation.tsx#L65) | JSX button (type=button) | IconButton | 已迁移（历史与最近会话共用控件，独立审查通过） |
| interaction/components/ExecutionView.tsx | [129](../../src/interaction/components/ExecutionView.tsx#L129) | JSX div (role=region) | 语义容器/正文（名称随载体） | 保留已复核（原执行区角色及名称） |
| interaction/components/ExecutionView.tsx | [144](../../src/interaction/components/ExecutionView.tsx#L144) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（加载历史状态正文） |
| interaction/components/ExecutionView.tsx | [152](../../src/interaction/components/ExecutionView.tsx#L152) | JSX button (type=button) | IconButton | 已迁移（返回最新回合，独立审查通过） |
| interaction/components/ExecutionView.tsx | [161](../../src/interaction/components/ExecutionView.tsx#L161) | JSX ChatIcon | Icon | 已迁移（返回最新回合，独立审查通过） |
| interaction/components/FileChanges.tsx | [11](../../src/interaction/components/FileChanges.tsx#L11) | JSX div (role=region) | 语义容器/正文（名称随载体） | 保留已复核（原差异区域与可聚焦容器） |
| interaction/components/FileChanges.tsx | [26](../../src/interaction/components/FileChanges.tsx#L26) | JSX td | 语义容器/正文（名称随载体） | 保留已复核（原差异表头、单元格与行变更读屏名称） |
| interaction/components/FileChanges.tsx | [42](../../src/interaction/components/FileChanges.tsx#L42) | JSX details | 原生 details/summary | 保留已复核（原生全文折叠及默认展开条件） |
| interaction/components/FileChanges.tsx | [43](../../src/interaction/components/FileChanges.tsx#L43) | JSX summary | 原生 details/summary | 保留已复核（原生全文折叠及默认展开条件） |
| interaction/components/GeneratedMedia.tsx | [23](../../src/interaction/components/GeneratedMedia.tsx#L23) | JSX audio | 原生媒体播放器 | 保留已复核（原生播放、图片及加载错误） |
| interaction/components/GeneratedMedia.tsx | [23](../../src/interaction/components/GeneratedMedia.tsx#L23) | JSX video | 原生媒体播放器 | 保留已复核（原生播放、图片及加载错误） |
| interaction/components/GeneratedMedia.tsx | [56](../../src/interaction/components/GeneratedMedia.tsx#L56) | JSX span (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原生播放、图片及加载错误） |
| interaction/components/GeneratedMedia.tsx | [59](../../src/interaction/components/GeneratedMedia.tsx#L59) | JSX MediaPlayer | 原生媒体播放器 | 保留已复核（原生播放、图片及加载错误） |
| interaction/components/GeneratedMedia.tsx | [60](../../src/interaction/components/GeneratedMedia.tsx#L60) | JSX button (type=button) | Button（预览缩略图） | 已迁移（共享图片预览按钮） |
| interaction/components/GeneratedMedia.tsx | [65](../../src/interaction/components/GeneratedMedia.tsx#L65) | JSX img | 原生图片 | 保留已复核（原生播放、图片及加载错误） |
| interaction/components/GeneratedVideoJobs.tsx | [46](../../src/interaction/components/GeneratedVideoJobs.tsx#L46) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原有视频任务状态） |
| interaction/components/GeneratedVideoJobs.tsx | [60](../../src/interaction/components/GeneratedVideoJobs.tsx#L60) | JSX section | 卡片组合（内部原语分列） | 已迁移（继续查询使用共享按钮） |
| interaction/components/GeneratedVideoJobs.tsx | [61](../../src/interaction/components/GeneratedVideoJobs.tsx#L61) | JSX div (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原有视频任务状态） |
| interaction/components/GeneratedVideoJobs.tsx | [67](../../src/interaction/components/GeneratedVideoJobs.tsx#L67) | JSX button (type=button) | Button | 已迁移（继续查询使用共享按钮） |
| interaction/components/PastedImageThumbnail.tsx | [20](../../src/interaction/components/PastedImageThumbnail.tsx#L20) | JSX button (type=button) | Button（预览缩略图） | 已迁移（共享按钮，实机及独立复审通过） |
| interaction/components/PastedImageThumbnail.tsx | [25](../../src/interaction/components/PastedImageThumbnail.tsx#L25) | JSX img | 原生图片 | 保留已复核（图片加载及文字回退） |
| interaction/components/ShimmerText.tsx | [61](../../src/interaction/components/ShimmerText.tsx#L61) | JSX span | 工作中文字（既有播报与动效） | 保留已复核（状态行单次播报；动效遵循减弱动态效果和窗口可见性） |
| interaction/components/SkillActivityRow.tsx | [67](../../src/interaction/components/SkillActivityRow.tsx#L67) | JSX ActivityDisclosure | 卡片组合（内部原语分列） | 已迁移（共享活动展开和图标） |
| interaction/components/SkillActivityRow.tsx | [69](../../src/interaction/components/SkillActivityRow.tsx#L69) | JSX ChatIcon | Icon | 已迁移（共享活动展开和图标） |
| interaction/components/SkillActivityRow.tsx | [71](../../src/interaction/components/SkillActivityRow.tsx#L71), [77](../../src/interaction/components/SkillActivityRow.tsx#L77) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（原区段与可聚焦的格式化正文） |
| interaction/components/SkillActivityRow.tsx | [73](../../src/interaction/components/SkillActivityRow.tsx#L73), [79](../../src/interaction/components/SkillActivityRow.tsx#L79) | JSX pre | 语义容器/正文（名称随载体） | 保留已复核（原区段与可聚焦的格式化正文） |
| interaction/components/SkillActivityRow.tsx | [74](../../src/interaction/components/SkillActivityRow.tsx#L74) | JSX span (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原运行状态播报） |
| interaction/components/SubagentRequests.tsx | [56](../../src/interaction/components/SubagentRequests.tsx#L56), [73](../../src/interaction/components/SubagentRequests.tsx#L73), [74](../../src/interaction/components/SubagentRequests.tsx#L74) | JSX button (type=button) | Button | 已迁移（共享请求卡操作及图标） |
| interaction/components/SubagentRequests.tsx | [59](../../src/interaction/components/SubagentRequests.tsx#L59), [67](../../src/interaction/components/SubagentRequests.tsx#L67) | JSX ChatIcon | Icon | 已迁移（共享请求卡操作及图标） |
| interaction/components/SubagentRequests.tsx | [65](../../src/interaction/components/SubagentRequests.tsx#L65) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（子助手请求原分区及可访问名称） |
| interaction/components/ToolActivityRow.tsx | [55](../../src/interaction/components/ToolActivityRow.tsx#L55), [88](../../src/interaction/components/ToolActivityRow.tsx#L88) | JSX ActivityDisclosure | 卡片组合（内部原语分列） | 已迁移（共享活动、展开和图标） |
| interaction/components/ToolActivityRow.tsx | [95](../../src/interaction/components/ToolActivityRow.tsx#L95) | JSX ChatIcon | Icon | 已迁移（共享活动、展开和图标） |
| interaction/components/ToolActivityRow.tsx | [113](../../src/interaction/components/ToolActivityRow.tsx#L113) | JSX pre | 语义容器/正文（名称随载体） | 保留已复核（原区段、可聚焦正文及文本选择） |
| interaction/components/ToolActivityRow.tsx | [136](../../src/interaction/components/ToolActivityRow.tsx#L136) | JSX a | 原生链接 | 保留已复核（原生链接沿用选择和打开行为，路径提示交给宿主） |
| interaction/components/ToolActivityRow.tsx | [150](../../src/interaction/components/ToolActivityRow.tsx#L150), [163](../../src/interaction/components/ToolActivityRow.tsx#L163) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（原区段、可聚焦正文及文本选择） |
| interaction/components/ToolActivityRow.tsx | [165](../../src/interaction/components/ToolActivityRow.tsx#L165) | JSX button (type=button) | Button | 已迁移（共享活动、展开和图标） |
| interaction/components/WorkingRow.tsx | [27](../../src/interaction/components/WorkingRow.tsx#L27) | JSX div (role=status) | 状态正文/播报（沿用语义） | 保留已复核（单次状态播报及原文字动效） |
| interaction/components/WorkingRow.tsx | [28](../../src/interaction/components/WorkingRow.tsx#L28) | JSX ChatIcon | Spinner | 已迁移（共享 Spinner，区域 1 首项复审通过） |
| interaction/components/WorkingRow.tsx | [31](../../src/interaction/components/WorkingRow.tsx#L31) | JSX ShimmerText | 工作中文字（既有播报与动效） | 保留已复核（单次状态播报及原文字动效） |
| interaction/components/WorkingRow.tsx | [32](../../src/interaction/components/WorkingRow.tsx#L32) | JSX span | 状态正文/播报（沿用语义） | 保留已复核（单次状态播报及原文字动效） |
| interaction/credentialLink.ts | [11](../../src/interaction/credentialLink.ts#L11) | DOM span | Badge | 已迁移（共享宿主 DOM 原语） |
| interaction/credentialLink.ts | [14](../../src/interaction/credentialLink.ts#L14) | 宿主构造 SecretComponent | 宿主 SecretComponent 保留 | 保留已复核（宿主密钥选择、关联和保存顺序） |
| interaction/credentialLink.ts | [15](../../src/interaction/credentialLink.ts#L15) | DOM button (type=button) | Button | 已迁移（共享宿主 DOM 原语） |
| interaction/credentialLink.ts | [16](../../src/interaction/credentialLink.ts#L16) | DOM button (type=button) | IconButton | 已迁移（共享宿主 DOM 原语） |
| interaction/credentialLink.ts | [19](../../src/interaction/credentialLink.ts#L19) | 宿主图标 setIcon | Icon | 已迁移（共享宿主 DOM 原语） |
| interaction/modelCapabilityIcons.ts | [64](../../src/interaction/modelCapabilityIcons.ts#L64) | DOM span (role=img) | Badge | 已迁移（主题徽标、共享图标与宿主提示） |
| interaction/modelCapabilityIcons.ts | [65](../../src/interaction/modelCapabilityIcons.ts#L65) | 宿主图标 setIcon | Icon | 已迁移（主题徽标、共享图标与宿主提示） |
| interaction/paintProviderIcon.ts | [7](../../src/interaction/paintProviderIcon.ts#L7) | DOM img | 资源图片/品牌标识，保留 | 保留已复核（本地品牌资源与原首字母回退） |
| interaction/paintProviderIcon.ts | [15](../../src/interaction/paintProviderIcon.ts#L15) | DOM svg | 资源图片/品牌标识，保留 | 保留已复核（本地品牌资源与原首字母回退） |
| interaction/renderChatMedia.ts | [31](../../src/interaction/renderChatMedia.ts#L31) | DOM audio / video | 原生媒体播放器 | 保留已复核（浏览器原生播放控制及附件来源） |
| interaction/renderChatMedia.ts | [43](../../src/interaction/renderChatMedia.ts#L43), [142](../../src/interaction/renderChatMedia.ts#L142) | DOM span | 状态正文/播报（沿用语义） | 保留已复核（原媒体状态文本） |
| interaction/renderChatMedia.ts | [77](../../src/interaction/renderChatMedia.ts#L77) | DOM a | 原生链接 | 保留已复核（原主动打开链接及媒体访问边界） |
| interaction/renderChatMedia.ts | [110](../../src/interaction/renderChatMedia.ts#L110) | 对已渲染链接追加行为 a | 原生链接 | 保留已复核（原主动打开链接及媒体访问边界） |
| interaction/renderChatMedia.ts | [136](../../src/interaction/renderChatMedia.ts#L136) | DOM img | 原生图片 | 保留已复核（原图片节点与放大入口） |
| interaction/renderChatMedia.ts | [152](../../src/interaction/renderChatMedia.ts#L152) | DOM img / a | 正文图片/已有链接，保留放大行为 | 保留已复核（原图片节点与放大入口） |
| interaction/skills/dialog.tsx | [14](../../src/interaction/skills/dialog.tsx#L14) | JSX button (type=button) | IconButton | 已迁移（技能页共用图标动作，独立审查通过） |
| interaction/skills/dialog.tsx | [15](../../src/interaction/skills/dialog.tsx#L15) | JSX ChatIcon | Icon | 已迁移（技能页共用图标动作，独立审查通过） |
| interaction/skills/skillDetails.tsx | [30](../../src/interaction/skills/skillDetails.tsx#L30) | JSX button (type=button, role=switch) | Switch | 已迁移（共享开关，技能列表及详情独立审查通过） |
| main.ts | [72](../../src/main.ts#L72) | 宿主方法 addRibbonIcon | 宿主 addRibbonIcon 保留 | 保留已复核（宿主功能区入口） |

### 区域 2 · 选择与弹层

| 起点文件 | 行（同一写法） | 现有写法 | 主目标 | 状态／批次证据 |
|---|---|---|---|---|
| interaction/ChatTabs.tsx | [283](../../src/interaction/ChatTabs.tsx#L283) | JSX div (role=tabpanel) | Tabs | 已迁移（按原可见状态常驻面板，保留面板关联） |
| interaction/components/BackgroundShellJobs.tsx | [109](../../src/interaction/components/BackgroundShellJobs.tsx#L109) | JSX span | Badge | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [113](../../src/interaction/components/BackgroundShellJobs.tsx#L113), [180](../../src/interaction/components/BackgroundShellJobs.tsx#L180), [538](../../src/interaction/components/BackgroundShellJobs.tsx#L538), [597](../../src/interaction/components/BackgroundShellJobs.tsx#L597) | JSX ChatIcon | Icon | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [118](../../src/interaction/components/BackgroundShellJobs.tsx#L118) | JSX span | 浏览器 title → 宿主文字提示 | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [125](../../src/interaction/components/BackgroundShellJobs.tsx#L125), [126](../../src/interaction/components/BackgroundShellJobs.tsx#L126), [524](../../src/interaction/components/BackgroundShellJobs.tsx#L524) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [156](../../src/interaction/components/BackgroundShellJobs.tsx#L156), [194](../../src/interaction/components/BackgroundShellJobs.tsx#L194), [590](../../src/interaction/components/BackgroundShellJobs.tsx#L590), [601](../../src/interaction/components/BackgroundShellJobs.tsx#L601) | JSX button (type=button) | Button | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [168](../../src/interaction/components/BackgroundShellJobs.tsx#L168), [558](../../src/interaction/components/BackgroundShellJobs.tsx#L558), [589](../../src/interaction/components/BackgroundShellJobs.tsx#L589) | JSX li | ListItem | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [172](../../src/interaction/components/BackgroundShellJobs.tsx#L172) | JSX button (type=button) | Button（终止操作含图标态） | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [199](../../src/interaction/components/BackgroundShellJobs.tsx#L199) | JSX pre | 语义容器/正文（名称随载体） | 保留已复核（原生输出正文与列表语义） |
| interaction/components/BackgroundShellJobs.tsx | [515](../../src/interaction/components/BackgroundShellJobs.tsx#L515) | JSX button (type=button) | Button（面板触发器） | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [545](../../src/interaction/components/BackgroundShellJobs.tsx#L545) | JSX section (role=dialog) | Popover | 已迁移（后台任务浮层，独立复审通过） |
| interaction/components/BackgroundShellJobs.tsx | [557](../../src/interaction/components/BackgroundShellJobs.tsx#L557) | JSX ul | 语义容器/正文（名称随载体） | 保留已复核（原生输出正文与列表语义） |
| interaction/components/ChatModelPicker.tsx | [28](../../src/interaction/components/ChatModelPicker.tsx#L28) | 品牌图标 paintProviderIcon | 资源图片/品牌标识，保留 | 保留已复核（资源图片与品牌标识） |
| interaction/components/ChatModelPicker.tsx | [131](../../src/interaction/components/ChatModelPicker.tsx#L131), [157](../../src/interaction/components/ChatModelPicker.tsx#L157) | JSX button (type=button) | Button（面板触发器） | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatModelPicker.tsx | [146](../../src/interaction/components/ChatModelPicker.tsx#L146), [162](../../src/interaction/components/ChatModelPicker.tsx#L162), [171](../../src/interaction/components/ChatModelPicker.tsx#L171), [178](../../src/interaction/components/ChatModelPicker.tsx#L178), [196](../../src/interaction/components/ChatModelPicker.tsx#L196) | JSX ChatIcon | Icon | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatModelPicker.tsx | [148](../../src/interaction/components/ChatModelPicker.tsx#L148) | JSX div (role=dialog) | Popover | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatModelPicker.tsx | [162](../../src/interaction/components/ChatModelPicker.tsx#L162), [171](../../src/interaction/components/ChatModelPicker.tsx#L171) | JSX ProviderIcon | 资源图片/品牌标识，保留 | 保留已复核（资源图片与品牌标识） |
| interaction/components/ChatModelPicker.tsx | [164](../../src/interaction/components/ChatModelPicker.tsx#L164), [182](../../src/interaction/components/ChatModelPicker.tsx#L182) | JSX div (role=group) | Popover 内的共享列表，沿用分组语义 | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatModelPicker.tsx | [165](../../src/interaction/components/ChatModelPicker.tsx#L165), [191](../../src/interaction/components/ChatModelPicker.tsx#L191) | JSX button (type=button) | 共享 ListItem 内的 Button 列表选择动作 | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatModelPicker.tsx | [179](../../src/interaction/components/ChatModelPicker.tsx#L179) | JSX input (type=search) | Input | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatModelPicker.tsx | [192](../../src/interaction/components/ChatModelPicker.tsx#L192) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatModelPicker.tsx | [198](../../src/interaction/components/ChatModelPicker.tsx#L198) | JSX p (role=status) | EmptyState | 已迁移（模型与服务商弹层，独立复审通过） |
| interaction/components/ChatNavigation.tsx | [24](../../src/interaction/components/ChatNavigation.tsx#L24) | JSX li | ListItem | 已迁移（历史与最近列表共享，原回调及提示保留） |
| interaction/components/ChatNavigation.tsx | [26](../../src/interaction/components/ChatNavigation.tsx#L26) | JSX button (type=button) | Button（ListItem 内动作） | 已迁移（历史与最近列表共享，原回调及提示保留） |
| interaction/components/ChatNavigation.tsx | [28](../../src/interaction/components/ChatNavigation.tsx#L28), [113](../../src/interaction/components/ChatNavigation.tsx#L113), [117](../../src/interaction/components/ChatNavigation.tsx#L117) ×2 | JSX ChatIcon | Icon | 已迁移（历史与最近列表共享，原回调及提示保留） |
| interaction/components/ChatNavigation.tsx | [29](../../src/interaction/components/ChatNavigation.tsx#L29) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（历史与最近列表共享，原回调及提示保留） |
| interaction/components/ChatNavigation.tsx | [104](../../src/interaction/components/ChatNavigation.tsx#L104) | JSX section (role=dialog) | Popover | 已迁移（原生标题与确认、历史及归档共用浮层，独立复审通过） |
| interaction/components/ChatNavigation.tsx | [112](../../src/interaction/components/ChatNavigation.tsx#L112) | JSX button (type=button) | IconButton | 已迁移（历史与最近列表共享，原回调及提示保留） |
| interaction/components/ChatNavigation.tsx | [116](../../src/interaction/components/ChatNavigation.tsx#L116) | JSX button (type=button) | Button | 已迁移（历史与最近列表共享，原回调及提示保留） |
| interaction/components/ChatNavigation.tsx | [119](../../src/interaction/components/ChatNavigation.tsx#L119) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（加载、空历史与空归档的原状态播报） |
| interaction/components/ChatTabBar.tsx | [102](../../src/interaction/components/ChatTabBar.tsx#L102), [198](../../src/interaction/components/ChatTabBar.tsx#L198) | 宿主构造 Menu | 宿主 Menu 保留 | 保留已复核（右键和溢出菜单使用各自的宿主菜单及动作） |
| interaction/components/ChatTabBar.tsx | [103](../../src/interaction/components/ChatTabBar.tsx#L103), [105](../../src/interaction/components/ChatTabBar.tsx#L105), [203](../../src/interaction/components/ChatTabBar.tsx#L203) | 宿主图标 setIcon | 宿主菜单项图标 | 保留已复核（标签原生菜单项图标，在第 7 项复核） |
| interaction/components/ChatTabBar.tsx | [150](../../src/interaction/components/ChatTabBar.tsx#L150) | JSX div (role=tablist) | Tabs | 已迁移（共享标签和行内控件，状态及截断提示交宿主） |
| interaction/components/ChatTabBar.tsx | [157](../../src/interaction/components/ChatTabBar.tsx#L157) | JSX input (type=text) | Input | 已迁移（共享标签和行内控件，状态及截断提示交宿主） |
| interaction/components/ChatTabBar.tsx | [174](../../src/interaction/components/ChatTabBar.tsx#L174) | JSX button (type=button, role=tab) | Tabs | 已迁移（共享标签和行内控件，状态及截断提示交宿主） |
| interaction/components/ChatTabBar.tsx | [178](../../src/interaction/components/ChatTabBar.tsx#L178) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（共享标签和行内控件，状态及截断提示交宿主） |
| interaction/components/ChatTabBar.tsx | [186](../../src/interaction/components/ChatTabBar.tsx#L186), [191](../../src/interaction/components/ChatTabBar.tsx#L191), [209](../../src/interaction/components/ChatTabBar.tsx#L209) | JSX ChatIcon | Icon | 已迁移（共享标签和行内控件，状态及截断提示交宿主） |
| interaction/components/ChatTabBar.tsx | [189](../../src/interaction/components/ChatTabBar.tsx#L189), [196](../../src/interaction/components/ChatTabBar.tsx#L196) | JSX button (type=button) | IconButton | 已迁移（共享标签和行内控件，状态及截断提示交宿主） |
| interaction/components/ContextPicker.tsx | [240](../../src/interaction/components/ContextPicker.tsx#L240) | 系统对话框 pickExternalReference | 系统文件/文件夹选择器 | 保留已复核（系统选择器及读取状态播报） |
| interaction/components/ContextPicker.tsx | [327](../../src/interaction/components/ContextPicker.tsx#L327) | JSX div (role=group) | Popover | 已迁移（资料弹层，独立审查通过） |
| interaction/components/ContextPicker.tsx | [331](../../src/interaction/components/ContextPicker.tsx#L331) | JSX button (type=button) | IconButton | 已迁移（资料弹层，独立审查通过） |
| interaction/components/ContextPicker.tsx | [333](../../src/interaction/components/ContextPicker.tsx#L333), [351](../../src/interaction/components/ContextPicker.tsx#L351) | JSX ChatIcon | Icon | 已迁移（资料弹层，独立审查通过） |
| interaction/components/ContextPicker.tsx | [335](../../src/interaction/components/ContextPicker.tsx#L335) | JSX input (type=text, role=combobox) | 共享候选搜索输入 | 已迁移（区域 4 复核命名、活动项和实机回焦） |
| interaction/components/ContextPicker.tsx | [345](../../src/interaction/components/ContextPicker.tsx#L345) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（系统选择器及读取状态播报） |
| interaction/components/ContextPicker.tsx | [347](../../src/interaction/components/ContextPicker.tsx#L347) | JSX p (role=status) | EmptyState | 已迁移（资料弹层，独立审查通过） |
| interaction/components/ContextPicker.tsx | [348](../../src/interaction/components/ContextPicker.tsx#L348) | JSX div (role=listbox) | 共享候选列表及列表行 | 已迁移（区域 4 复核与资料搜索的命名和关联） |
| interaction/components/ContextPicker.tsx | [349](../../src/interaction/components/ContextPicker.tsx#L349) | JSX button (type=button, role=option) | 共享 ListItem 与 Button，保留编辑框的活动候选 | 已迁移（资料弹层，独立审查通过） |
| interaction/components/ContextPicker.tsx | [387](../../src/interaction/components/ContextPicker.tsx#L387) | JSX input (type=text) | Input | 已迁移（资料弹层，独立审查通过） |
| interaction/components/ContextPicker.tsx | [405](../../src/interaction/components/ContextPicker.tsx#L405) | JSX button (type=button) | Button | 已迁移（资料弹层，独立审查通过） |
| interaction/components/ExecutionModePicker.tsx | [61](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ExecutionModePicker.tsx#L61) | JSX button (type=button) | IconButton | 已迁移（共享单选和主题图标，原确认与焦点交接） |
| interaction/components/ExecutionModePicker.tsx | [70](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ExecutionModePicker.tsx#L70), [80](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ExecutionModePicker.tsx#L80), [85](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ExecutionModePicker.tsx#L85) | JSX ChatIcon | Icon | 已迁移（共享单选和主题图标，原确认与焦点交接） |
| interaction/components/ExecutionModePicker.tsx | [72](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ExecutionModePicker.tsx#L72) | JSX div (role=group) | Select（执行模式单选） | 已迁移（共享单选和主题图标，原确认与焦点交接） |
| interaction/components/ExecutionModePicker.tsx | [75](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ExecutionModePicker.tsx#L75) | JSX button (type=button) | Select 候选 | 已迁移（共享单选和主题图标，原确认与焦点交接） |
| interaction/components/JumpNavigator.tsx | [110](../../src/interaction/components/JumpNavigator.tsx#L110) | JSX nav | 导航容器（组合 Button 与 Popover） | 已迁移（原导航和列表语义保留，宽窄入口使用共享控件） |
| interaction/components/JumpNavigator.tsx | [125](../../src/interaction/components/JumpNavigator.tsx#L125) | JSX button (type=button) | IconButton | 已迁移（原导航和列表语义保留，宽窄入口使用共享控件） |
| interaction/components/JumpNavigator.tsx | [127](../../src/interaction/components/JumpNavigator.tsx#L127) | JSX ChatIcon | Icon | 已迁移（原导航和列表语义保留，宽窄入口使用共享控件） |
| interaction/components/JumpNavigator.tsx | [131](../../src/interaction/components/JumpNavigator.tsx#L131) | JSX li | ListItem | 已迁移（原导航和列表语义保留，宽窄入口使用共享控件） |
| interaction/components/JumpNavigator.tsx | [133](../../src/interaction/components/JumpNavigator.tsx#L133) | JSX button (type=button) | Button（导航刻度） | 已迁移（原导航和列表语义保留，宽窄入口使用共享控件） |
| interaction/components/JumpNavigator.tsx | [142](../../src/interaction/components/JumpNavigator.tsx#L142) | DOM div | Popover | 已迁移（原导航和列表语义保留，宽窄入口使用共享控件） |
| interaction/components/MetricPopover.tsx | [118](../../src/interaction/components/MetricPopover.tsx#L118), [147](../../src/interaction/components/MetricPopover.tsx#L147) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（共享弹层和触发器，原可见数据与悬停和固定保留） |
| interaction/components/MetricPopover.tsx | [129](../../src/interaction/components/MetricPopover.tsx#L129) | JSX button (type=button) | Button（面板触发器） | 已迁移（共享弹层和触发器，原可见数据与悬停和固定保留） |
| interaction/components/MetricPopover.tsx | [133](../../src/interaction/components/MetricPopover.tsx#L133), [139](../../src/interaction/components/MetricPopover.tsx#L139) | JSX ChatIcon | Icon | 已迁移（共享弹层和触发器，原可见数据与悬停和固定保留） |
| interaction/components/MetricPopover.tsx | [136](../../src/interaction/components/MetricPopover.tsx#L136) | JSX section (role=dialog) | Popover | 已迁移（共享弹层和触发器，原可见数据与悬停和固定保留） |
| interaction/components/SkillTextArea.tsx | [51](../../src/interaction/components/SkillTextArea.tsx#L51) | JSX button (type=button, role=id ? 'option' : undefined) | 共享 ListItem 与 Button，输入候选保留活动项 | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [55](../../src/interaction/components/SkillTextArea.tsx#L55) | JSX span | Badge | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [58](../../src/interaction/components/SkillTextArea.tsx#L58) | JSX button (type=button, role=switch) | Switch | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [60](../../src/interaction/components/SkillTextArea.tsx#L60), [286](../../src/interaction/components/SkillTextArea.tsx#L286) | JSX ChatIcon | Icon | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [283](../../src/interaction/components/SkillTextArea.tsx#L283) | JSX div | Popover | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [285](../../src/interaction/components/SkillTextArea.tsx#L285) | JSX input | Input | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [286](../../src/interaction/components/SkillTextArea.tsx#L286) | JSX button (type=button) | IconButton | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [288](../../src/interaction/components/SkillTextArea.tsx#L288) | JSX button (type=button) | Button | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [289](../../src/interaction/components/SkillTextArea.tsx#L289) | JSX details | 原生 details/summary | 保留已复核（宿主原生折叠与读取状态） |
| interaction/components/SkillTextArea.tsx | [290](../../src/interaction/components/SkillTextArea.tsx#L290) | JSX summary | 原生 details/summary | 保留已复核（宿主原生折叠与读取状态） |
| interaction/components/SkillTextArea.tsx | [291](../../src/interaction/components/SkillTextArea.tsx#L291) | JSX li | ListItem | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [293](../../src/interaction/components/SkillTextArea.tsx#L293) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（宿主原生折叠与读取状态） |
| interaction/components/SkillTextArea.tsx | [294](../../src/interaction/components/SkillTextArea.tsx#L294) | JSX p (role=status) | EmptyState | 已迁移（技能候选和管理，独立复审通过） |
| interaction/components/SkillTextArea.tsx | [295](../../src/interaction/components/SkillTextArea.tsx#L295) | JSX div (role=manage ? 'group' : 'listbox') | 共享候选列表及管理分组 | 已迁移（区域 4 独立复核命名、活动项和管理分组） |
| interaction/components/SlashSkillPanel.tsx | [61](../../src/interaction/components/SlashSkillPanel.tsx#L61) | JSX input (type=search) | Input | 已迁移（斜杠技能管理内容，独立审查通过） |
| interaction/components/SlashSkillPanel.tsx | [63](../../src/interaction/components/SlashSkillPanel.tsx#L63) | JSX button (type=button) | Button | 已迁移（斜杠技能管理内容，独立审查通过） |
| interaction/components/SlashSkillPanel.tsx | [65](../../src/interaction/components/SlashSkillPanel.tsx#L65) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原生折叠、播报和分组语义） |
| interaction/components/SlashSkillPanel.tsx | [66](../../src/interaction/components/SlashSkillPanel.tsx#L66) | JSX p (role=status) | EmptyState | 已迁移（斜杠技能管理内容，独立审查通过） |
| interaction/components/SlashSkillPanel.tsx | [67](../../src/interaction/components/SlashSkillPanel.tsx#L67) | JSX details | 原生 details/summary | 保留已复核（原生折叠、播报和分组语义） |
| interaction/components/SlashSkillPanel.tsx | [68](../../src/interaction/components/SlashSkillPanel.tsx#L68) | JSX summary | 原生 details/summary | 保留已复核（原生折叠、播报和分组语义） |
| interaction/components/SlashSkillPanel.tsx | [69](../../src/interaction/components/SlashSkillPanel.tsx#L69) | JSX li | ListItem | 已迁移（斜杠技能管理内容，独立审查通过） |
| interaction/components/SlashSkillPanel.tsx | [71](../../src/interaction/components/SlashSkillPanel.tsx#L71) | JSX div (role=group) | 语义容器/正文（名称随载体） | 保留已复核（原生折叠、播报和分组语义） |
| interaction/components/SlashSuggestions.tsx | [200](../../src/interaction/components/SlashSuggestions.tsx#L200) | JSX div (role=dialog) | Popover | 已迁移（共享浮层，二级内容与原回执逐层处理） |
| interaction/components/SlashSuggestions.tsx | [208](../../src/interaction/components/SlashSuggestions.tsx#L208), [210](../../src/interaction/components/SlashSuggestions.tsx#L210), [440](../../src/interaction/components/SlashSuggestions.tsx#L440), [443](../../src/interaction/components/SlashSuggestions.tsx#L443) | JSX ChatIcon | Icon | 已迁移（共享图标，沿用原名称） |
| interaction/components/SlashSuggestions.tsx | [208](../../src/interaction/components/SlashSuggestions.tsx#L208), [210](../../src/interaction/components/SlashSuggestions.tsx#L210) | JSX button (type=button) | IconButton | 已迁移（共享返回和关闭图标按钮） |
| interaction/components/SlashSuggestions.tsx | [213](../../src/interaction/components/SlashSuggestions.tsx#L213) | JSX input (type=search) | Input | 已迁移（共享搜索输入，保留初始焦点） |
| interaction/components/SlashSuggestions.tsx | [217](../../src/interaction/components/SlashSuggestions.tsx#L217) | JSX button (type=button) | 共享列表行和按钮 | 已迁移（共享列表行和按钮） |
| interaction/components/SlashSuggestions.tsx | [225](../../src/interaction/components/SlashSuggestions.tsx#L225) | JSX textarea | Textarea | 已迁移（共享多行输入，普通 Enter 换行） |
| interaction/components/SlashSuggestions.tsx | [232](../../src/interaction/components/SlashSuggestions.tsx#L232) | JSX input (type=text) | Input | 已迁移（共享单行输入，保留确认策略） |
| interaction/components/SlashSuggestions.tsx | [240](../../src/interaction/components/SlashSuggestions.tsx#L240), [241](../../src/interaction/components/SlashSuggestions.tsx#L241), [247](../../src/interaction/components/SlashSuggestions.tsx#L247), [248](../../src/interaction/components/SlashSuggestions.tsx#L248) | JSX button (type=button) | Button | 已迁移（共享确认和取消按钮） |
| interaction/components/SlashSuggestions.tsx | [432](../../src/interaction/components/SlashSuggestions.tsx#L432) | JSX div (role=panel ? undefined : 'listbox') | 共享候选 Popover（编辑器管理活动候选） | 已迁移（区域 4 复核列表和二级对话框之间的可访问性与回焦） |
| interaction/components/SlashSuggestions.tsx | [435](../../src/interaction/components/SlashSuggestions.tsx#L435) | JSX button (type=button, role=option) | 共享列表行和按钮 | 已迁移（共享行与按钮，保留活动后代和禁用语义） |
| interaction/components/SlashSuggestions.tsx | [437](../../src/interaction/components/SlashSuggestions.tsx#L437) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（原溢出条件触发宿主文字提示） |
| interaction/components/SubagentsPanel.tsx | [47](../../src/interaction/components/SubagentsPanel.tsx#L47) | JSX div (role=group) | 语义容器/正文（名称随载体） | 保留已复核（宿主菜单与正文语义） |
| interaction/components/SubagentsPanel.tsx | [51](../../src/interaction/components/SubagentsPanel.tsx#L51), [77](../../src/interaction/components/SubagentsPanel.tsx#L77), [108](../../src/interaction/components/SubagentsPanel.tsx#L108), [254](../../src/interaction/components/SubagentsPanel.tsx#L254), [257](../../src/interaction/components/SubagentsPanel.tsx#L257) | JSX ChatIcon | Icon | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [76](../../src/interaction/components/SubagentsPanel.tsx#L76), [255](../../src/interaction/components/SubagentsPanel.tsx#L255) | JSX button (type=button) | IconButton | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [79](../../src/interaction/components/SubagentsPanel.tsx#L79) | JSX div (role=region) | 语义容器/正文（名称随载体） | 保留已复核（宿主菜单与正文语义） |
| interaction/components/SubagentsPanel.tsx | [107](../../src/interaction/components/SubagentsPanel.tsx#L107), [108](../../src/interaction/components/SubagentsPanel.tsx#L108) | JSX span | Badge | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [209](../../src/interaction/components/SubagentsPanel.tsx#L209) | 宿主构造 Menu | 宿主 Menu 保留 | 保留已复核（宿主菜单与正文语义） |
| interaction/components/SubagentsPanel.tsx | [231](../../src/interaction/components/SubagentsPanel.tsx#L231) | JSX button (type=button) | Button（面板触发器） | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [237](../../src/interaction/components/SubagentsPanel.tsx#L237) | JSX div (role=dialog) | Popover | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [243](../../src/interaction/components/SubagentsPanel.tsx#L243) | JSX li | ListItem | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [244](../../src/interaction/components/SubagentsPanel.tsx#L244) | JSX button (type=button) | Button（ListItem 内动作） | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [253](../../src/interaction/components/SubagentsPanel.tsx#L253), [272](../../src/interaction/components/SubagentsPanel.tsx#L272) | JSX button (type=button) | Button | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [270](../../src/interaction/components/SubagentsPanel.tsx#L270) | JSX textarea | Textarea | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/SubagentsPanel.tsx | [273](../../src/interaction/components/SubagentsPanel.tsx#L273) | JSX button (type=submit) | Button | 已迁移（子助手面板和详情动作，独立复审通过） |
| interaction/components/ThinkingSlider.tsx | [39](../../src/interaction/components/ThinkingSlider.tsx#L39) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（原推理档位区段与名称） |
| interaction/components/ThinkingSlider.tsx | [41](../../src/interaction/components/ThinkingSlider.tsx#L41) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（仅原档位文字溢出时交给宿主） |
| interaction/components/ThinkingSlider.tsx | [43](../../src/interaction/components/ThinkingSlider.tsx#L43) | JSX div (role=slider) | 共享离散滑块 | 已迁移（共享离散滑块、原键鼠行为和回车发送隔离） |
| interaction/components/TranscriptSelection.tsx | [124](../../src/interaction/components/TranscriptSelection.tsx#L124) | JSX div (role=group) | Popover | 已迁移（按正文首个可见选区定位，保留动作和原键盘顺序） |
| interaction/components/TranscriptSelection.tsx | [133](../../src/interaction/components/TranscriptSelection.tsx#L133), [134](../../src/interaction/components/TranscriptSelection.tsx#L134) | JSX button (type=button) | Button | 已迁移（按正文首个可见选区定位，保留动作和原键盘顺序） |
| interaction/components/TurnNavigator.tsx | [20](../../src/interaction/components/TurnNavigator.tsx#L20) | JSX button (type=button) | Button | 已迁移（预览动作继续交付所选轮次） |
| interaction/skills/skillUi.tsx | [174](../../src/interaction/skills/skillUi.tsx#L174) | JSX ChatIcon | Icon | 已迁移（共享添加菜单与原生弹窗焦点交接，独立复审通过） |
| interaction/skills/skillUi.tsx | [174](../../src/interaction/skills/skillUi.tsx#L174) | JSX button (type=button) | Button | 已迁移（共享添加菜单与原生弹窗焦点交接，独立复审通过） |
| interaction/skills/skillUi.tsx | [175](../../src/interaction/skills/skillUi.tsx#L175), [180](../../src/interaction/skills/skillUi.tsx#L180) ×2 | JSX button | Menu 项 | 已迁移（共享添加菜单与原生弹窗焦点交接，独立复审通过） |
| interaction/skills/skillUi.tsx | [175](../../src/interaction/skills/skillUi.tsx#L175) | JSX div | Menu | 已迁移（共享添加菜单与原生弹窗焦点交接，独立复审通过） |
| interaction/slashActions.tsx | [111](../../src/interaction/slashActions.tsx#L111) | DOM p | EmptyState | 已迁移（主聊与侧聊复用共享 MCP 空状态，沿用原提示） |
| interaction/slashActions.tsx | [118](../../src/interaction/slashActions.tsx#L118), [149](../../src/interaction/slashActions.tsx#L149) | DOM div (role=listitem) | ListItem | 已迁移（共享列表行，保持可访问列表与状态名称） |
| interaction/slashActions.tsx | [119](../../src/interaction/slashActions.tsx#L119), [132](../../src/interaction/slashActions.tsx#L132), [150](../../src/interaction/slashActions.tsx#L150) | DOM button (type=button) | Button（ListItem 内动作） | 已迁移（共享服务、提示模板和角色按钮） |
| interaction/slashActions.tsx | [120](../../src/interaction/slashActions.tsx#L120) | DOM div | 行内只读内容 | 保留已复核（侧聊 MCP 服务行仅显示状态） |
| interaction/slashActions.tsx | [225](../../src/interaction/slashActions.tsx#L225) | JSX details | 原生 details/summary | 保留已复核（浏览器处理折叠，末条默认展开） |
| interaction/slashActions.tsx | [226](../../src/interaction/slashActions.tsx#L226) | JSX summary | 原生 details/summary | 保留已复核（原笔记路径和键盘展开） |

### 区域 3 · 弹窗内容

| 起点文件 | 行（同一写法） | 现有写法 | 主目标 | 状态／批次证据 |
|---|---|---|---|---|
| interaction/ConfirmModal.ts | [21](../../src/interaction/ConfirmModal.ts#L21) | DOM input (type=checkbox) | 共享复选框（原生 checkbox） | 已迁移（共享复选框，原生勾选语义） |
| interaction/ConfirmModal.ts | [28](../../src/interaction/ConfirmModal.ts#L28), [29](../../src/interaction/ConfirmModal.ts#L29) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（两个宿主按钮、禁用与操作时序） |
| interaction/ContextPreferences.ts | [11](../../src/interaction/ContextPreferences.ts#L11) | 宿主方法 addText | 宿主 addText 保留 | 保留已复核（原生摘要输入） |
| interaction/ContextPreferences.ts | [13](../../src/interaction/ContextPreferences.ts#L13) | 宿主方法 addTextArea | 宿主 addTextArea 保留 | 保留已复核（原生正文输入） |
| interaction/ContextPreferences.ts | [17](../../src/interaction/ContextPreferences.ts#L17), [29](../../src/interaction/ContextPreferences.ts#L29), [32](../../src/interaction/ContextPreferences.ts#L32), [33](../../src/interaction/ContextPreferences.ts#L33), [59](../../src/interaction/ContextPreferences.ts#L59), [66](../../src/interaction/ContextPreferences.ts#L66) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（管理、编辑和嵌套确认的宿主按钮） |
| interaction/ContextPreferences.ts | [64](../../src/interaction/ContextPreferences.ts#L64) | DOM p | EmptyState | 已迁移（原生空态段落复用共享样式） |
| interaction/ModelConfigModal.ts | [221](../../src/interaction/ModelConfigModal.ts#L221), [471](../../src/interaction/ModelConfigModal.ts#L471), [472](../../src/interaction/ModelConfigModal.ts#L472) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（测试连接与取消、保存沿用宿主按钮） |
| interaction/ModelConfigModal.ts | [231](../../src/interaction/ModelConfigModal.ts#L231), [247](../../src/interaction/ModelConfigModal.ts#L247), [513](../../src/interaction/ModelConfigModal.ts#L513), [582](../../src/interaction/ModelConfigModal.ts#L582) | DOM input (type=text) | Input | 已迁移（共享输入保留连接校验、数字及档位编辑） |
| interaction/ModelConfigModal.ts | [262](../../src/interaction/ModelConfigModal.ts#L262) | 宿主构造 DropdownComponent | 宿主 DropdownComponent 保留 | 保留已复核（原协议下拉与禁用） |
| interaction/ModelConfigModal.ts | [277](../../src/interaction/ModelConfigModal.ts#L277) | DOM div (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原状态播报） |
| interaction/ModelConfigModal.ts | [279](../../src/interaction/ModelConfigModal.ts#L279) | DOM div (role=group) | 共享分段单选 | 已迁移（分段组关联可见模型类型标题） |
| interaction/ModelConfigModal.ts | [387](../../src/interaction/ModelConfigModal.ts#L387) | DOM div | 多项按压按钮组（Button 组合） | 已迁移（各能力为独立按压操作） |
| interaction/ModelConfigModal.ts | [394](../../src/interaction/ModelConfigModal.ts#L394), [481](../../src/interaction/ModelConfigModal.ts#L481) | DOM button (type=button) | Button（独立 aria-pressed） | 已迁移（共享按钮保留 aria-pressed、禁用及回调） |
| interaction/ModelConfigModal.ts | [400](../../src/interaction/ModelConfigModal.ts#L400) | DOM div | 语义容器/正文（名称随载体） | 保留已复核（原提示内容和语义） |
| interaction/ModelConfigModal.ts | [430](../../src/interaction/ModelConfigModal.ts#L430) | DOM button (type=button) | 共享分段单选 | 已迁移（共享原生选择、已选确认及确定类型锁定） |
| interaction/ModelConfigModal.ts | [433](../../src/interaction/ModelConfigModal.ts#L433), [484](../../src/interaction/ModelConfigModal.ts#L484), [509](../../src/interaction/ModelConfigModal.ts#L509), [546](../../src/interaction/ModelConfigModal.ts#L546) | 宿主图标 setIcon | Icon | 已迁移（共享图标，原画法） |
| interaction/ModelConfigModal.ts | [476](../../src/interaction/ModelConfigModal.ts#L476) | DOM div (role=group) | 多项按压按钮组（Button 组合） | 已迁移（按压组沿用各项独立状态） |
| interaction/ModelConfigModal.ts | [506](../../src/interaction/ModelConfigModal.ts#L506), [544](../../src/interaction/ModelConfigModal.ts#L544) | DOM button (type=button) | IconButton | 已迁移（共享图标按钮、原焦点和不可删除保护） |
| interaction/ModelConfigModal.ts | [510](../../src/interaction/ModelConfigModal.ts#L510) | DOM div | 内联编辑区（Button 与 Input） | 已迁移（共享输入、按钮组合） |
| interaction/ModelConfigModal.ts | [517](../../src/interaction/ModelConfigModal.ts#L517), [554](../../src/interaction/ModelConfigModal.ts#L554), [597](../../src/interaction/ModelConfigModal.ts#L597) | DOM button (type=button) | Button | 已迁移（原档位与数值预设共享按钮） |
| interaction/ModelConfigModal.ts | [540](../../src/interaction/ModelConfigModal.ts#L540) | DOM span | Badge | 已迁移（档位共享徽标） |
| interaction/ModelSettings.ts | [267](../../src/interaction/ModelSettings.ts#L267) | DOM input (type=search) | Input | 已迁移（共享搜索保留原占位提示、焦点与查询） |
| interaction/ModelSettings.ts | [279](../../src/interaction/ModelSettings.ts#L279) | DOM button | 共享分段单选 | 已迁移（原生单选，已选空格保留一次刷新） |
| interaction/ModelSettings.ts | [282](../../src/interaction/ModelSettings.ts#L282) | DOM span | Badge | 已迁移（共享数量徽标，读屏名称随结果即时更新） |
| interaction/ModelSettings.ts | [293](../../src/interaction/ModelSettings.ts#L293) | DOM div | EmptyState | 已迁移（共享空态） |
| interaction/ModelSettings.ts | [330](../../src/interaction/ModelSettings.ts#L330), [366](../../src/interaction/ModelSettings.ts#L366) | DOM div (role=button) | Button（可点击卡片） | 已迁移（共享按钮保留 Enter／空格即时打开及回焦） |
| interaction/ModelSettings.ts | [335](../../src/interaction/ModelSettings.ts#L335), [341](../../src/interaction/ModelSettings.ts#L341), [382](../../src/interaction/ModelSettings.ts#L382) | 宿主图标 setIcon | Icon | 已迁移（共享图标及原画法） |
| interaction/ModelSettings.ts | [338](../../src/interaction/ModelSettings.ts#L338), [374](../../src/interaction/ModelSettings.ts#L374) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（沿用溢出条件并调用宿主提示） |
| interaction/ModelSettings.ts | [371](../../src/interaction/ModelSettings.ts#L371) | 品牌图标 paintProviderIcon | 资源图片/品牌标识，保留 | 保留已复核（保留目录品牌资源） |
| interaction/ProviderConfigModal.ts | [289](../../src/interaction/ProviderConfigModal.ts#L289), [341](../../src/interaction/ProviderConfigModal.ts#L341), [374](../../src/interaction/ProviderConfigModal.ts#L374) | 宿主构造 DropdownComponent | 宿主 DropdownComponent 保留 | 保留已复核（原变体、本地预设及协议下拉） |
| interaction/ProviderConfigModal.ts | [299](../../src/interaction/ProviderConfigModal.ts#L299), [350](../../src/interaction/ProviderConfigModal.ts#L350), [538](../../src/interaction/ProviderConfigModal.ts#L538) | DOM input (type=text) | Input | 已迁移（名称、地址和手输模型号用共享输入） |
| interaction/ProviderConfigModal.ts | [331](../../src/interaction/ProviderConfigModal.ts#L331), [390](../../src/interaction/ProviderConfigModal.ts#L390), [391](../../src/interaction/ProviderConfigModal.ts#L391), [396](../../src/interaction/ProviderConfigModal.ts#L396), [398](../../src/interaction/ProviderConfigModal.ts#L398), [399](../../src/interaction/ProviderConfigModal.ts#L399), [542](../../src/interaction/ProviderConfigModal.ts#L542), [575](../../src/interaction/ProviderConfigModal.ts#L575), [602](../../src/interaction/ProviderConfigModal.ts#L602) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（登录、保存、获取和已添加模型配置仍用宿主按钮） |
| interaction/ProviderConfigModal.ts | [521](../../src/interaction/ProviderConfigModal.ts#L521) | DOM button (type=button) | Button（面板触发器） | 已迁移（添加模型共享触发按钮） |
| interaction/ProviderConfigModal.ts | [525](../../src/interaction/ProviderConfigModal.ts#L525), [638](../../src/interaction/ProviderConfigModal.ts#L638), [743](../../src/interaction/ProviderConfigModal.ts#L743) | 宿主图标 setIcon | Icon | 已迁移（候选入口和两份列表的共享图标） |
| interaction/ProviderConfigModal.ts | [528](../../src/interaction/ProviderConfigModal.ts#L528) | DOM div | Popover | 已迁移（共享弹层，统一门户及原生 Modal 键盘范围） |
| interaction/ProviderConfigModal.ts | [533](../../src/interaction/ProviderConfigModal.ts#L533) | DOM input (type=search) | Input | 已迁移（共享搜索保留两次打开间的值） |
| interaction/ProviderConfigModal.ts | [563](../../src/interaction/ProviderConfigModal.ts#L563) | DOM div (role=tablist) | Tabs | 已迁移（共享选项卡组和直接后续 Tab） |
| interaction/ProviderConfigModal.ts | [564](../../src/interaction/ProviderConfigModal.ts#L564) | DOM div (role=status) | 状态正文/播报（沿用语义） | 保留已复核（来源、时间和结果状态同顺序播报） |
| interaction/ProviderConfigModal.ts | [567](../../src/interaction/ProviderConfigModal.ts#L567), [642](../../src/interaction/ProviderConfigModal.ts#L642) | DOM div | EmptyState | 已迁移（候选和常驻列表用共享空态） |
| interaction/ProviderConfigModal.ts | [576](../../src/interaction/ProviderConfigModal.ts#L576), [604](../../src/interaction/ProviderConfigModal.ts#L604) | 宿主提示 setTooltip | 宿主文字提示 | 保留已复核（原宿主获取和配置按钮提示） |
| interaction/ProviderConfigModal.ts | [591](../../src/interaction/ProviderConfigModal.ts#L591), [727](../../src/interaction/ProviderConfigModal.ts#L727) | DOM div (role=listitem) | ListItem | 已迁移（候选与常驻的共享列表项） |
| interaction/ProviderConfigModal.ts | [594](../../src/interaction/ProviderConfigModal.ts#L594), [739](../../src/interaction/ProviderConfigModal.ts#L739) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（两份列表仅溢出时调用宿主文字提示） |
| interaction/ProviderConfigModal.ts | [603](../../src/interaction/ProviderConfigModal.ts#L603) | 宿主图标 setIcon | 宿主按钮的图标 | 保留已复核（原生模型配置按钮图标） |
| interaction/ProviderConfigModal.ts | [637](../../src/interaction/ProviderConfigModal.ts#L637), [742](../../src/interaction/ProviderConfigModal.ts#L742) | DOM span | IconButton | 已迁移（两份名单的共享移除按钮，常驻列表补完整模型描述及键盘回焦） |
| interaction/ProviderConfigModal.ts | [654](../../src/interaction/ProviderConfigModal.ts#L654) | DOM span | Spinner | 已迁移（获取中的共享加载指示，原生按钮语义） |
| interaction/ProviderConfigModal.ts | [705](../../src/interaction/ProviderConfigModal.ts#L705) | DOM button (type=button, role=tab) | Tabs | 已迁移（共享选项卡保持原键盘切换） |
| interaction/ProviderConfigModal.ts | [731](../../src/interaction/ProviderConfigModal.ts#L731) | DOM input (type=checkbox) | 共享复选框（原生 checkbox） | 已迁移（原生共享多选及勾选后焦点） |
| interaction/ResumeConfirmModal.ts | [33](../../src/interaction/ResumeConfirmModal.ts#L33) | DOM details | 原生 details/summary | 保留已复核（范围依照原生详情展开） |
| interaction/ResumeConfirmModal.ts | [34](../../src/interaction/ResumeConfirmModal.ts#L34) | DOM summary | 原生 details/summary | 保留已复核（保留可键盘展开的资料范围标题） |
| interaction/ResumeConfirmModal.ts | [36](../../src/interaction/ResumeConfirmModal.ts#L36) | DOM li | ListItem | 已迁移（原生列表项复用共享外观） |
| interaction/ResumeConfirmModal.ts | [39](../../src/interaction/ResumeConfirmModal.ts#L39) | DOM div (role=region) | 语义容器/正文（名称随载体） | 保留已复核（原名称、滚动和内容顺序） |
| interaction/ResumeConfirmModal.ts | [54](../../src/interaction/ResumeConfirmModal.ts#L54), [55](../../src/interaction/ResumeConfirmModal.ts#L55) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（宿主确认与取消按钮） |
| interaction/SubagentSettings.ts | [109](../../src/interaction/SubagentSettings.ts#L109), [113](../../src/interaction/SubagentSettings.ts#L113) | 宿主方法 addText | 宿主 addText 保留 | 保留已复核（原生名称与角色说明） |
| interaction/SubagentSettings.ts | [117](../../src/interaction/SubagentSettings.ts#L117) | 宿主方法 addTextArea | 宿主 addTextArea 保留 | 保留已复核（原生角色指令） |
| interaction/SubagentSettings.ts | [122](../../src/interaction/SubagentSettings.ts#L122) | 宿主方法 addToggle | 宿主 addToggle 保留 | 保留已复核（原生只读角色选项） |
| interaction/SubagentSettings.ts | [129](../../src/interaction/SubagentSettings.ts#L129), [143](../../src/interaction/SubagentSettings.ts#L143) | 宿主构造 DropdownComponent | 宿主 DropdownComponent 保留 | 保留已复核（继承、不可用模型及推理档位） |
| interaction/SubagentSettings.ts | [168](../../src/interaction/SubagentSettings.ts#L168), [169](../../src/interaction/SubagentSettings.ts#L169) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（原生取消、保存与失败回执） |
| interaction/imagePreview.ts | [12](../../src/interaction/imagePreview.ts#L12) | DOM img | 原生图片 | 保留已复核（共享正文中的原生图像和尺寸限制） |
| interaction/imagePreview.ts | [15](../../src/interaction/imagePreview.ts#L15) | DOM p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原生失败播报） |
| interaction/imagePreview.ts | [19](../../src/interaction/imagePreview.ts#L19) | DOM a | 原生链接 | 保留已复核（远程失败时显示原链接） |
| interaction/modelConfigFields.ts | [37](../../src/interaction/modelConfigFields.ts#L37), [101](../../src/interaction/modelConfigFields.ts#L101), [107](../../src/interaction/modelConfigFields.ts#L107), [167](../../src/interaction/modelConfigFields.ts#L167) | 宿主构造 DropdownComponent | 宿主 DropdownComponent 保留 | 保留已复核（宿主下拉及各媒体字段映射） |
| interaction/modelConfigFields.ts | [59](../../src/interaction/modelConfigFields.ts#L59), [93](../../src/interaction/modelConfigFields.ts#L93) | DOM input (type=text) | Input | 已迁移（共享文本输入，媒体字段原生语义） |
| interaction/modelConfigFields.ts | [130](../../src/interaction/modelConfigFields.ts#L130) | DOM input (type=number) | Input | 已迁移（共享数值输入保持范围与解析） |
| interaction/modelConfigFields.ts | [143](../../src/interaction/modelConfigFields.ts#L143) | 宿主构造 ToggleComponent | 宿主 ToggleComponent 保留 | 保留已复核（宿主原生开关） |
| interaction/modelConfigFields.ts | [160](../../src/interaction/modelConfigFields.ts#L160) | DOM div (role=group) | 语义容器/正文（名称随载体） | 保留已复核（媒体自绘字段仍按原语义组合） |
| interaction/modelConfigFields.ts | [180](../../src/interaction/modelConfigFields.ts#L180) | DOM input (type=number ? 'number' : 'text') | Input | 已迁移（适配原文本或数值类型） |
| interaction/oauthInteraction.ts | [37](../../src/interaction/oauthInteraction.ts#L37) | 宿主构造 DropdownComponent | 宿主 DropdownComponent 保留 | 保留已复核（原生下拉及选项 ID） |
| interaction/oauthInteraction.ts | [40](../../src/interaction/oauthInteraction.ts#L40) | DOM input (type=this.prompt.type === 'secret' ? 'password' : 'text') | Input | 已迁移（共享输入，保留原生密码和占位语义） |
| interaction/oauthInteraction.ts | [55](../../src/interaction/oauthInteraction.ts#L55), [56](../../src/interaction/oauthInteraction.ts#L56) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（宿主提交与取消按钮） |
| interaction/oauthInteraction.ts | [109](../../src/interaction/oauthInteraction.ts#L109) | DOM input (type=text) | Input | 已迁移（同一共享输入，设备码留在原生通知并只读） |
| interaction/skills/dialog.tsx | [50](../../src/interaction/skills/dialog.tsx#L50), [51](../../src/interaction/skills/dialog.tsx#L51), [85](../../src/interaction/skills/dialog.tsx#L85), [86](../../src/interaction/skills/dialog.tsx#L86) | JSX button (type=button) | Button | 已迁移（共享确认、取消和保存动作） |
| interaction/skills/dialog.tsx | [77](../../src/interaction/skills/dialog.tsx#L77) | JSX textarea | Textarea | 已迁移（共享草稿文本区域与原高度） |
| interaction/skills/dialog.tsx | [80](../../src/interaction/skills/dialog.tsx#L80) | JSX select | Select | 已迁移（共享单选，默认当前库和目录语义） |
| interaction/skills/importDialogs.tsx | [13](../../src/interaction/skills/importDialogs.tsx#L13), [153](../../src/interaction/skills/importDialogs.tsx#L153) | JSX details | 原生 details/summary | 保留已复核（包随附文件和系统格式修正均原生展开） |
| interaction/skills/importDialogs.tsx | [13](../../src/interaction/skills/importDialogs.tsx#L13) | JSX li | ListItem | 已迁移（包随附文件使用共享列表项） |
| interaction/skills/importDialogs.tsx | [13](../../src/interaction/skills/importDialogs.tsx#L13), [153](../../src/interaction/skills/importDialogs.tsx#L153) | JSX summary | 原生 details/summary | 保留已复核（两个原生折叠标题） |
| interaction/skills/importDialogs.tsx | [62](../../src/interaction/skills/importDialogs.tsx#L62) | 系统对话框 pickExternalReference | 系统文件/文件夹选择器 | 保留已复核（文件夹与文件的原生选择和取消） |
| interaction/skills/importDialogs.tsx | [71](../../src/interaction/skills/importDialogs.tsx#L71) | JSX button (type=button) | Button（拖放区） | 已迁移（本地导入拖放与点击共享按钮） |
| interaction/skills/importDialogs.tsx | [84](../../src/interaction/skills/importDialogs.tsx#L84), [87](../../src/interaction/skills/importDialogs.tsx#L87), [88](../../src/interaction/skills/importDialogs.tsx#L88), [89](../../src/interaction/skills/importDialogs.tsx#L89) | JSX ChatIcon | Icon | 已迁移（本地导入四处共享图标） |
| interaction/skills/importDialogs.tsx | [87](../../src/interaction/skills/importDialogs.tsx#L87), [88](../../src/interaction/skills/importDialogs.tsx#L88), [89](../../src/interaction/skills/importDialogs.tsx#L89), [92](../../src/interaction/skills/importDialogs.tsx#L92), [141](../../src/interaction/skills/importDialogs.tsx#L141), [142](../../src/interaction/skills/importDialogs.tsx#L142), [155](../../src/interaction/skills/importDialogs.tsx#L155), [201](../../src/interaction/skills/importDialogs.tsx#L201), [204](../../src/interaction/skills/importDialogs.tsx#L204) | JSX button | Button | 已迁移（本地、系统搜索、内置恢复动作使用共享按钮） |
| interaction/skills/importDialogs.tsx | [91](../../src/interaction/skills/importDialogs.tsx#L91) | JSX input | Input | 已迁移（手工路径共享输入与原提交） |
| interaction/skills/importDialogs.tsx | [143](../../src/interaction/skills/importDialogs.tsx#L143), [154](../../src/interaction/skills/importDialogs.tsx#L154), [198](../../src/interaction/skills/importDialogs.tsx#L198) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原生状态播报与加载顺序） |
| interaction/skills/importDialogs.tsx | [145](../../src/interaction/skills/importDialogs.tsx#L145) | JSX p | EmptyState | 已迁移（系统搜索空列表复用共享空态） |
| interaction/skills/importDialogs.tsx | [146](../../src/interaction/skills/importDialogs.tsx#L146), [202](../../src/interaction/skills/importDialogs.tsx#L202) | JSX div | 卡片组合（内部原语分列） | 保留已复核（系统与恢复卡片组合共享动作和状态） |
| interaction/skills/importDialogs.tsx | [147](../../src/interaction/skills/importDialogs.tsx#L147) | JSX input (type=checkbox) | 共享复选框（原生 checkbox） | 已迁移（共享复选框保留原生键盘语义） |
| interaction/skills/importDialogs.tsx | [203](../../src/interaction/skills/importDialogs.tsx#L203) | JSX small (role=status) | 状态正文/播报（沿用语义） | 保留已复核（恢复结果原生播报） |
| interaction/useChatGoal.tsx | [52](../../src/interaction/useChatGoal.tsx#L52), [58](../../src/interaction/useChatGoal.tsx#L58) | 宿主方法 addTextArea | 宿主 addTextArea 保留 | 保留已复核（原生设置多行输入、默认值和说明） |
| interaction/useChatGoal.tsx | [64](../../src/interaction/useChatGoal.tsx#L64), [65](../../src/interaction/useChatGoal.tsx#L65) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（原生取消、保存与校验回执） |

### 区域 4 · 输入区

| 起点文件 | 行（同一写法） | 现有写法 | 主目标 | 状态／批次证据 |
|---|---|---|---|---|
| interaction/components/ContextPicker.tsx | [47](../../src/interaction/components/ContextPicker.tsx#L47) | JSX ul | 语义容器/正文（名称随载体） | 保留已复核（原生列表、引用折叠与正文） |
| interaction/components/ContextPicker.tsx | [48](../../src/interaction/components/ContextPicker.tsx#L48), [70](../../src/interaction/components/ContextPicker.tsx#L70) | JSX li | Badge | 已迁移（已选资料和引用，独立审查通过） |
| interaction/components/ContextPicker.tsx | [49](../../src/interaction/components/ContextPicker.tsx#L49) | JSX details | 原生 details/summary | 保留已复核（原生列表、引用折叠与正文） |
| interaction/components/ContextPicker.tsx | [52](../../src/interaction/components/ContextPicker.tsx#L52), [59](../../src/interaction/components/ContextPicker.tsx#L59), [66](../../src/interaction/components/ContextPicker.tsx#L66), [86](../../src/interaction/components/ContextPicker.tsx#L86) | JSX ChatIcon | Icon | 已迁移（已选资料和引用，独立审查通过） |
| interaction/components/ContextPicker.tsx | [52](../../src/interaction/components/ContextPicker.tsx#L52) | JSX summary | 原生 details/summary | 保留已复核（原生列表、引用折叠与正文） |
| interaction/components/ContextPicker.tsx | [53](../../src/interaction/components/ContextPicker.tsx#L53) | JSX pre | 语义容器/正文（名称随载体） | 保留已复核（原生列表、引用折叠与正文） |
| interaction/components/ContextPicker.tsx | [55](../../src/interaction/components/ContextPicker.tsx#L55), [72](../../src/interaction/components/ContextPicker.tsx#L72) | JSX button (type=button) | IconButton | 已迁移（已选资料和引用，独立审查通过） |
| interaction/components/ContextPicker.tsx | [67](../../src/interaction/components/ContextPicker.tsx#L67) | JSX span | 浏览器 title → 宿主文字提示 | 已迁移（已选资料和引用，独立审查通过） |
| interaction/components/QueuedMessages.tsx | [80](../../src/interaction/components/QueuedMessages.tsx#L80) | JSX img | 原生图片 | 保留已复核（原生图片、列表与状态播报） |
| interaction/components/QueuedMessages.tsx | [85](../../src/interaction/components/QueuedMessages.tsx#L85) | JSX span (role=img) | 文件标识组合（Icon 与文字） | 已迁移（排队消息和附件，独立复审与实机通过） |
| interaction/components/QueuedMessages.tsx | [86](../../src/interaction/components/QueuedMessages.tsx#L86) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（排队消息和附件，独立复审与实机通过） |
| interaction/components/QueuedMessages.tsx | [87](../../src/interaction/components/QueuedMessages.tsx#L87), [101](../../src/interaction/components/QueuedMessages.tsx#L101), [176](../../src/interaction/components/QueuedMessages.tsx#L176), [197](../../src/interaction/components/QueuedMessages.tsx#L197) | JSX ChatIcon | Icon | 已迁移（排队消息和附件，独立复审与实机通过） |
| interaction/components/QueuedMessages.tsx | [98](../../src/interaction/components/QueuedMessages.tsx#L98) | JSX button (type=button) | IconButton | 已迁移（排队消息和附件，独立复审与实机通过） |
| interaction/components/QueuedMessages.tsx | [174](../../src/interaction/components/QueuedMessages.tsx#L174) | JSX button (type=button) | Button | 已迁移（排队消息和附件，独立复审与实机通过） |
| interaction/components/QueuedMessages.tsx | [179](../../src/interaction/components/QueuedMessages.tsx#L179) | JSX ul | 语义容器/正文（名称随载体） | 保留已复核（原生图片、列表与状态播报） |
| interaction/components/QueuedMessages.tsx | [188](../../src/interaction/components/QueuedMessages.tsx#L188) | JSX li | ListItem | 已迁移（排队消息和附件，独立复审与实机通过） |
| interaction/components/QueuedMessages.tsx | [201](../../src/interaction/components/QueuedMessages.tsx#L201) | JSX SkillTextArea | Textarea | 已迁移（共用原生多行输入，独立审查与实机通过） |
| interaction/components/QueuedMessages.tsx | [205](../../src/interaction/components/QueuedMessages.tsx#L205) | JSX span (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原生图片、列表与状态播报） |
| interaction/components/QueuedMessages.tsx | [208](../../src/interaction/components/QueuedMessages.tsx#L208), [215](../../src/interaction/components/QueuedMessages.tsx#L215), [220](../../src/interaction/components/QueuedMessages.tsx#L220), [223](../../src/interaction/components/QueuedMessages.tsx#L223), [225](../../src/interaction/components/QueuedMessages.tsx#L225), [229](../../src/interaction/components/QueuedMessages.tsx#L229) | JSX Action | IconButton | 已迁移（排队消息和附件，独立复审与实机通过） |
| interaction/components/SkillTextArea.tsx | [221](../../src/interaction/components/SkillTextArea.tsx#L221), [225](../../src/interaction/components/SkillTextArea.tsx#L225) | JSX span | Badge | 已迁移（共用原生多行输入，独立审查与实机通过） |
| interaction/components/SkillTextArea.tsx | [222](../../src/interaction/components/SkillTextArea.tsx#L222) | JSX ChatIcon | Icon | 已迁移（共用原生多行输入，独立审查与实机通过） |
| interaction/components/SkillTextArea.tsx | [227](../../src/interaction/components/SkillTextArea.tsx#L227) | JSX textarea | Textarea | 已迁移（共用原生多行输入，独立审查与实机通过） |
| interaction/components/TaskInput.tsx | [272](../../src/interaction/components/TaskInput.tsx#L272) | JSX SkillTextArea | Textarea | 已迁移（共用原生多行输入，独立审查与实机通过） |
| interaction/components/TaskInput.tsx | [339](../../src/interaction/components/TaskInput.tsx#L339), [347](../../src/interaction/components/TaskInput.tsx#L347), [368](../../src/interaction/components/TaskInput.tsx#L368), [370](../../src/interaction/components/TaskInput.tsx#L370) | JSX button (type=button) | IconButton | 已迁移（输入区工具栏，独立复审与实机通过） |
| interaction/components/TaskInput.tsx | [346](../../src/interaction/components/TaskInput.tsx#L346), [355](../../src/interaction/components/TaskInput.tsx#L355), [364](../../src/interaction/components/TaskInput.tsx#L364) ×2, [369](../../src/interaction/components/TaskInput.tsx#L369), [372](../../src/interaction/components/TaskInput.tsx#L372), [385](../../src/interaction/components/TaskInput.tsx#L385) | JSX ChatIcon | Icon | 已迁移（输入区工具栏，独立复审与实机通过） |
| interaction/components/TaskInput.tsx | [361](../../src/interaction/components/TaskInput.tsx#L361), [374](../../src/interaction/components/TaskInput.tsx#L374) | JSX button (type=button) | Button | 已迁移（输入区工具栏，独立复审与实机通过） |
| interaction/components/TaskInput.tsx | [381](../../src/interaction/components/TaskInput.tsx#L381) | JSX button (type=busy ? 'button' : 'submit') | IconButton | 已迁移（输入区工具栏，独立复审与实机通过） |

### 区域 5 · 设置行与设置页面

| 起点文件 | 行（同一写法） | 现有写法 | 主目标 | 状态／批次证据 |
|---|---|---|---|---|
| interaction/ContextPreferences.ts | [86](../../src/interaction/ContextPreferences.ts#L86) | 宿主方法 addToggle | 宿主 addToggle 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ContextPreferences.ts | [105](../../src/interaction/ContextPreferences.ts#L105) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/McpSettings.ts | [20](../../src/interaction/McpSettings.ts#L20), [86](../../src/interaction/McpSettings.ts#L86) | 列表辅助调用 mcpButton | Button | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [203](../../src/interaction/McpSettings.ts#L203), [204](../../src/interaction/McpSettings.ts#L204) | 导入辅助调用 mcpButton | Button | 已迁移（MCP 导入弹窗原生与集成独立复核通过） |
| interaction/McpSettings.ts | [21](../../src/interaction/McpSettings.ts#L21), [135](../../src/interaction/McpSettings.ts#L135) | 宿主图标 setIcon | Icon | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [43](../../src/interaction/McpSettings.ts#L43), [90](../../src/interaction/McpSettings.ts#L90), [138](../../src/interaction/McpSettings.ts#L138) | 宿主构造 Menu | 宿主 Menu 保留 | 保留已复核（原生菜单、图标与下拉） |
| interaction/McpSettings.ts | [44](../../src/interaction/McpSettings.ts#L44), [45](../../src/interaction/McpSettings.ts#L45), [46](../../src/interaction/McpSettings.ts#L46) | 宿主图标 setIcon | 宿主菜单项图标 | 保留已复核（原生菜单、图标与下拉） |
| interaction/McpSettings.ts | [57](../../src/interaction/McpSettings.ts#L57) | DOM input (type=number) | Input | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [62](../../src/interaction/McpSettings.ts#L62) | 宿主构造 DropdownComponent | 宿主 DropdownComponent 保留 | 保留已复核（原生菜单、图标与下拉） |
| interaction/McpSettings.ts | [83](../../src/interaction/McpSettings.ts#L83) | 辅助调用 mcpSegments | 共享分段单选 | 已迁移（共用分段，原生与集成独立审查通过） |
| interaction/McpSettings.ts | [97](../../src/interaction/McpSettings.ts#L97) | 辅助调用 mcpSearch | Input | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [101](../../src/interaction/McpSettings.ts#L101) | DOM div (role=status) 列表 | 状态正文/播报（沿用语义） | 保留已复核（原排序通知） |
| interaction/McpSettings.ts | [200](../../src/interaction/McpSettings.ts#L200) | DOM div (role=status) 导入 | 状态正文/播报（沿用语义） | 保留已复核（原导入诊断及预览状态） |
| interaction/McpSettings.ts | [124](../../src/interaction/McpSettings.ts#L124) | DOM div | EmptyState | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [129](../../src/interaction/McpSettings.ts#L129) | DOM div (role=listitem) | ListItem | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [131](../../src/interaction/McpSettings.ts#L131) | DOM button (type=button) | IconButton | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [169](../../src/interaction/McpSettings.ts#L169) | DOM button (type=button) | Button | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [176](../../src/interaction/McpSettings.ts#L176) | 辅助调用 mcpSwitch | Switch | 已迁移（MCP 列表原生验收及集成独立复核通过） |
| interaction/McpSettings.ts | [199](../../src/interaction/McpSettings.ts#L199) | DOM textarea | Textarea | 已迁移（MCP 导入弹窗原生与集成独立复核通过） |
| interaction/McpSettings.ts | [201](../../src/interaction/McpSettings.ts#L201) | DOM p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原导入诊断及预览状态） |
| interaction/McpSettingsEditor.ts | [31](../../src/interaction/McpSettingsEditor.ts#L31) | DOM div (role=status) | 状态正文/播报（沿用语义） | 保留已复核（状态提示和原生参数正文） |
| interaction/McpSettingsEditor.ts | [38](../../src/interaction/McpSettingsEditor.ts#L38), [115](../../src/interaction/McpSettingsEditor.ts#L115) | 辅助调用 mcpSwitch | Switch | 已迁移（MCP 编辑器外层与工具，原生及集成复核通过） |
| interaction/McpSettingsEditor.ts | [56](../../src/interaction/McpSettingsEditor.ts#L56) | 辅助调用 mcpSegments | 共享分段单选 | 已迁移（共用分段，原生与集成独立审查通过） |
| interaction/McpSettingsEditor.ts | [71](../../src/interaction/McpSettingsEditor.ts#L71) | 辅助调用 mcpSearch | Input | 已迁移（MCP 编辑器外层与工具，原生及集成复核通过） |
| interaction/McpSettingsEditor.ts | [90](../../src/interaction/McpSettingsEditor.ts#L90) | DOM div | EmptyState | 已迁移（MCP 编辑器外层与工具，原生及集成复核通过） |
| interaction/McpSettingsEditor.ts | [95](../../src/interaction/McpSettingsEditor.ts#L95), [131](../../src/interaction/McpSettingsEditor.ts#L131), [140](../../src/interaction/McpSettingsEditor.ts#L140), [149](../../src/interaction/McpSettingsEditor.ts#L149), [170](../../src/interaction/McpSettingsEditor.ts#L170), [178](../../src/interaction/McpSettingsEditor.ts#L178), [180](../../src/interaction/McpSettingsEditor.ts#L180) | 辅助调用 mcpButton | Button | 已迁移（MCP 编辑器外层与工具，原生及集成复核通过） |
| interaction/McpSettingsEditor.ts | [99](../../src/interaction/McpSettingsEditor.ts#L99) | DOM pre | 语义容器/正文（名称随载体） | 保留已复核（状态提示和原生参数正文） |
| interaction/McpSettingsEditor.ts | [106](../../src/interaction/McpSettingsEditor.ts#L106) | 宿主图标 setIcon | Icon | 已迁移（MCP 编辑器外层与工具，原生及集成复核通过） |
| interaction/ModelSettings.ts | [68](../../src/interaction/ModelSettings.ts#L68) | DOM button (type=button) | Button | 已迁移（模型页卡片、空态及列表，独立复审与实机通过） |
| interaction/ModelSettings.ts | [70](../../src/interaction/ModelSettings.ts#L70), [105](../../src/interaction/ModelSettings.ts#L105) | 宿主图标 setIcon | Icon | 已迁移（模型页卡片、空态及列表，独立复审与实机通过） |
| interaction/ModelSettings.ts | [78](../../src/interaction/ModelSettings.ts#L78), [198](../../src/interaction/ModelSettings.ts#L198) | DOM div | EmptyState | 已迁移（模型页卡片、空态及列表，独立复审与实机通过） |
| interaction/ModelSettings.ts | [98](../../src/interaction/ModelSettings.ts#L98) | DOM div (role=listitem) | 卡片组合（内部原语分列） | 已迁移（模型页卡片、空态及列表，独立复审与实机通过） |
| interaction/ModelSettings.ts | [100](../../src/interaction/ModelSettings.ts#L100) | DOM div (role=button) | 组合卡头（独立展开 Button 与并列的宿主开关、配置、删除动作） | 已迁移（模型页卡片、空态及列表，独立复审与实机通过） |
| interaction/ModelSettings.ts | [107](../../src/interaction/ModelSettings.ts#L107) | 品牌图标 paintProviderIcon | 资源图片/品牌标识，保留 | 保留已复核（原生作用、品牌和状态文字） |
| interaction/ModelSettings.ts | [111](../../src/interaction/ModelSettings.ts#L111) | DOM span | 行内只读内容（有模型显示数量，无模型显示原简短副标题） | 保留已复核（原生作用、品牌和状态文字） |
| interaction/ModelSettings.ts | [124](../../src/interaction/ModelSettings.ts#L124) | 宿主构造 ToggleComponent | 宿主 ToggleComponent 保留 | 保留已复核（原生作用、品牌和状态文字） |
| interaction/ModelSettings.ts | [127](../../src/interaction/ModelSettings.ts#L127), [138](../../src/interaction/ModelSettings.ts#L138), [147](../../src/interaction/ModelSettings.ts#L147), [165](../../src/interaction/ModelSettings.ts#L165), [173](../../src/interaction/ModelSettings.ts#L173) | 宿主提示 setTooltip | 宿主文字提示 | 保留已复核（原生作用、品牌和状态文字） |
| interaction/ModelSettings.ts | [136](../../src/interaction/ModelSettings.ts#L136), [145](../../src/interaction/ModelSettings.ts#L145), [163](../../src/interaction/ModelSettings.ts#L163), [171](../../src/interaction/ModelSettings.ts#L171) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（原生作用、品牌和状态文字） |
| interaction/ModelSettings.ts | [137](../../src/interaction/ModelSettings.ts#L137), [146](../../src/interaction/ModelSettings.ts#L146), [164](../../src/interaction/ModelSettings.ts#L164), [172](../../src/interaction/ModelSettings.ts#L172) | 宿主图标 setIcon | 宿主按钮的图标 | 保留已复核（原生作用、品牌和状态文字） |
| interaction/ModelSettings.ts | [158](../../src/interaction/ModelSettings.ts#L158) | DOM div (role=listitem) | ListItem | 已迁移（模型页卡片、空态及列表，独立复审与实机通过） |
| interaction/ServiceSettings.ts | [35](../../src/interaction/ServiceSettings.ts#L35), [73](../../src/interaction/ServiceSettings.ts#L73), [124](../../src/interaction/ServiceSettings.ts#L124) | 宿主方法 addDropdown | 宿主 addDropdown 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ServiceSettings.ts | [67](../../src/interaction/ServiceSettings.ts#L67), [138](../../src/interaction/ServiceSettings.ts#L138) | DOM div (role=status) | 状态正文/播报（沿用语义） | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ServiceSettings.ts | [120](../../src/interaction/ServiceSettings.ts#L120) | 宿主方法 addToggle | 宿主 addToggle 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ServiceSettings.ts | [170](../../src/interaction/ServiceSettings.ts#L170) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ServiceSettings.ts | [190](../../src/interaction/ServiceSettings.ts#L190) | DOM details | 原生 details/summary | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ServiceSettings.ts | [191](../../src/interaction/ServiceSettings.ts#L191) | DOM summary | 原生 details/summary | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ServiceSettings.ts | [194](../../src/interaction/ServiceSettings.ts#L194) | 宿主图标 setIcon | Icon | 已迁移（已接共用宿主图标，独立复核与实机验证） |
| interaction/ServiceSettings.ts | [201](../../src/interaction/ServiceSettings.ts#L201) | 宿主方法 addText | 宿主 addText 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/ServiceSettings.ts | [227](../../src/interaction/ServiceSettings.ts#L227) | 辅助调用 mcpSegments | 共享分段单选 | 已迁移（共用分段，原生与集成独立审查通过） |
| interaction/SettingsTab.ts | [90](../../src/interaction/SettingsTab.ts#L90) | DOM div (role=tablist) | Tabs | 已迁移（共用设置导航，原生与合入独立复核） |
| interaction/SettingsTab.ts | [95](../../src/interaction/SettingsTab.ts#L95), [99](../../src/interaction/SettingsTab.ts#L99), [103](../../src/interaction/SettingsTab.ts#L103), [107](../../src/interaction/SettingsTab.ts#L107), [111](../../src/interaction/SettingsTab.ts#L111), [115](../../src/interaction/SettingsTab.ts#L115), [119](../../src/interaction/SettingsTab.ts#L119), [123](../../src/interaction/SettingsTab.ts#L123) | DOM div (role=tabpanel) | Tabs | 已迁移（共用设置导航，原生与合入独立复核） |
| interaction/SettingsTab.ts | [129](../../src/interaction/SettingsTab.ts#L129), [134](../../src/interaction/SettingsTab.ts#L134), [139](../../src/interaction/SettingsTab.ts#L139), [144](../../src/interaction/SettingsTab.ts#L144), [149](../../src/interaction/SettingsTab.ts#L149), [154](../../src/interaction/SettingsTab.ts#L154), [159](../../src/interaction/SettingsTab.ts#L159), [164](../../src/interaction/SettingsTab.ts#L164) | DOM div (role=tab) | Tabs | 已迁移（共用设置导航，原生与合入独立复核） |
| interaction/SettingsTab.ts | [177](../../src/interaction/SettingsTab.ts#L177) | 宿主方法 addDropdown | 宿主 addDropdown 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SettingsTab.ts | [192](../../src/interaction/SettingsTab.ts#L192), [235](../../src/interaction/SettingsTab.ts#L235) | 宿主方法 addToggle | 宿主 addToggle 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SettingsTab.ts | [227](../../src/interaction/SettingsTab.ts#L227) | 宿主方法 addText | 宿主 addText 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SettingsTab.ts | [228](../../src/interaction/SettingsTab.ts#L228), [229](../../src/interaction/SettingsTab.ts#L229) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SubagentSettings.ts | [34](../../src/interaction/SubagentSettings.ts#L34) | 宿主方法 addDropdown | 宿主 addDropdown 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SubagentSettings.ts | [45](../../src/interaction/SubagentSettings.ts#L45) | 宿主方法 addText | 宿主 addText 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SubagentSettings.ts | [78](../../src/interaction/SubagentSettings.ts#L78), [94](../../src/interaction/SubagentSettings.ts#L94) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SubagentSettings.ts | [79](../../src/interaction/SubagentSettings.ts#L79) | 宿主图标 setIcon | 宿主按钮的图标 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SubagentSettings.ts | [79](../../src/interaction/SubagentSettings.ts#L79) | 宿主提示 setTooltip | 宿主文字提示 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/SubagentSettings.ts | [79](../../src/interaction/SubagentSettings.ts#L79) | 宿主方法 addExtraButton | 宿主 addExtraButton 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/WritingRulesSettings.ts | [10](../../src/interaction/WritingRulesSettings.ts#L10) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（方案 A，原生行与宿主按钮） |
| interaction/WritingRulesSettings.ts | [37](../../src/interaction/WritingRulesSettings.ts#L37), [45](../../src/interaction/WritingRulesSettings.ts#L45), [50](../../src/interaction/WritingRulesSettings.ts#L50), [51](../../src/interaction/WritingRulesSettings.ts#L51), [86](../../src/interaction/WritingRulesSettings.ts#L86), [88](../../src/interaction/WritingRulesSettings.ts#L88), [90](../../src/interaction/WritingRulesSettings.ts#L90) | 宿主构造 ButtonComponent | 宿主 ButtonComponent 保留 | 保留已复核（方案 A，原生行与宿主按钮） |
| interaction/WritingRulesSettings.ts | [40](../../src/interaction/WritingRulesSettings.ts#L40) | 宿主图标 setIcon | Icon | 已迁移（编辑器共享图标与多行输入） |
| interaction/WritingRulesSettings.ts | [54](../../src/interaction/WritingRulesSettings.ts#L54) | DOM textarea | Textarea | 已迁移（编辑器共享图标与多行输入） |
| interaction/dataDirectorySettings.ts | [71](../../src/interaction/dataDirectorySettings.ts#L71), [101](../../src/interaction/dataDirectorySettings.ts#L101) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/dataDirectorySettings.ts | [76](../../src/interaction/dataDirectorySettings.ts#L76) | 宿主方法 addDropdown | 宿主 addDropdown 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/mcpServerForm.ts | [14](../../src/interaction/mcpServerForm.ts#L14) | DOM input (type=options.type ?? 'text') | Input | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [22](../../src/interaction/mcpServerForm.ts#L22) | DOM textarea | Textarea | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [30](../../src/interaction/mcpServerForm.ts#L30) | 宿主构造 SecretComponent | 宿主 SecretComponent 保留 | 保留已复核（宿主密钥和原生折叠） |
| interaction/mcpServerForm.ts | [31](../../src/interaction/mcpServerForm.ts#L31) | DOM button (type=button) | Button | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [33](../../src/interaction/mcpServerForm.ts#L33) | DOM span | Badge | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [35](../../src/interaction/mcpServerForm.ts#L35) | DOM button (type=button) | IconButton | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [36](../../src/interaction/mcpServerForm.ts#L36) | 宿主图标 setIcon | Icon | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [69](../../src/interaction/mcpServerForm.ts#L69) | DOM input (type=text) | Input | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [80](../../src/interaction/mcpServerForm.ts#L80), [160](../../src/interaction/mcpServerForm.ts#L160) | 辅助调用 mcpButton | Button | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [128](../../src/interaction/mcpServerForm.ts#L128), [137](../../src/interaction/mcpServerForm.ts#L137), [140](../../src/interaction/mcpServerForm.ts#L140), [146](../../src/interaction/mcpServerForm.ts#L146), [155](../../src/interaction/mcpServerForm.ts#L155), [169](../../src/interaction/mcpServerForm.ts#L169), [170](../../src/interaction/mcpServerForm.ts#L170), [174](../../src/interaction/mcpServerForm.ts#L174), [181](../../src/interaction/mcpServerForm.ts#L181), [182](../../src/interaction/mcpServerForm.ts#L182) | 辅助调用 input | Input | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [130](../../src/interaction/mcpServerForm.ts#L130) | DOM select | Select | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [145](../../src/interaction/mcpServerForm.ts#L145), [148](../../src/interaction/mcpServerForm.ts#L148), [163](../../src/interaction/mcpServerForm.ts#L163), [173](../../src/interaction/mcpServerForm.ts#L173), [183](../../src/interaction/mcpServerForm.ts#L183) | 辅助调用 textarea | Textarea | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpServerForm.ts | [164](../../src/interaction/mcpServerForm.ts#L164), [178](../../src/interaction/mcpServerForm.ts#L178) | DOM details | 原生 details/summary | 保留已复核（宿主密钥和原生折叠） |
| interaction/mcpServerForm.ts | [165](../../src/interaction/mcpServerForm.ts#L165), [179](../../src/interaction/mcpServerForm.ts#L179) | DOM summary | 原生 details/summary | 保留已复核（宿主密钥和原生折叠） |
| interaction/mcpServerForm.ts | [185](../../src/interaction/mcpServerForm.ts#L185) | DOM input (type=checkbox) | 共享复选框（原生 checkbox） | 已迁移（连接表单原生与集成独立复核通过） |
| interaction/mcpSettingsControls.ts | [30](../../src/interaction/mcpSettingsControls.ts#L30) | DOM button (type=button) | Button | 已迁移（最后使用处接共享按钮和图标，原帮助函数移除） |
| interaction/mcpSettingsControls.ts | [31](../../src/interaction/mcpSettingsControls.ts#L31) | 宿主图标 setIcon | Icon | 已迁移（最后使用处接共享按钮和图标，原帮助函数移除） |
| interaction/mcpSettingsControls.ts | [37](../../src/interaction/mcpSettingsControls.ts#L37) | DOM div (role=group) | 共享分段单选 | 已迁移（原生分段单选，独立复核通过） |
| interaction/mcpSettingsControls.ts | [39](../../src/interaction/mcpSettingsControls.ts#L39) | 辅助调用 mcpButton | 共享分段单选 | 已迁移（原生分段单选，独立复核通过） |
| interaction/mcpSettingsControls.ts | [48](../../src/interaction/mcpSettingsControls.ts#L48) | DOM input (type=search) | Input | 已迁移（使用共享搜索和开关适配） |
| interaction/mcpSettingsControls.ts | [54](../../src/interaction/mcpSettingsControls.ts#L54) | DOM button (type=button, role=switch) | Switch | 已迁移（使用共享搜索和开关适配） |
| interaction/mediaSettingsUi.ts | [22](../../src/interaction/mediaSettingsUi.ts#L22) | 宿主方法 addText | 宿主 addText 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/mediaSettingsUi.ts | [43](../../src/interaction/mediaSettingsUi.ts#L43), [85](../../src/interaction/mediaSettingsUi.ts#L85) | DOM div (role=status) | 状态正文/播报（沿用语义） | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/mediaSettingsUi.ts | [59](../../src/interaction/mediaSettingsUi.ts#L59) | 宿主方法 addDropdown | 宿主 addDropdown 保留 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/settingsHelp.ts | [7](../../src/interaction/settingsHelp.ts#L7) | DOM span | 宿主文字提示（图标触发点） | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/settingsHelp.ts | [8](../../src/interaction/settingsHelp.ts#L8) | 宿主图标 setIcon | Icon | 已迁移（已接共用宿主图标，独立复核与实机验证） |
| interaction/settingsHelp.ts | [9](../../src/interaction/settingsHelp.ts#L9), [24](../../src/interaction/settingsHelp.ts#L24) | 宿主提示 setTooltip | 宿主文字提示 | 保留已复核（方案 A，普通原生设置与宿主说明） |
| interaction/skills/generalSettings.ts | [30](../../src/interaction/skills/generalSettings.ts#L30), [55](../../src/interaction/skills/generalSettings.ts#L55) | 宿主方法 addText | 宿主 addText 保留 | 保留已复核（方案 A，目录选择、预算、额外按钮和通知保持原生） |
| interaction/skills/generalSettings.ts | [32](../../src/interaction/skills/generalSettings.ts#L32), [42](../../src/interaction/skills/generalSettings.ts#L42) | 宿主方法 addButton | 宿主 addButton 保留 | 保留已复核（方案 A，目录选择、预算、额外按钮和通知保持原生） |
| interaction/skills/generalSettings.ts | [44](../../src/interaction/skills/generalSettings.ts#L44) | 系统对话框 pickExternalReference | 系统文件/文件夹选择器 | 保留已复核（方案 A，目录选择、预算、额外按钮和通知保持原生） |
| interaction/skills/generalSettings.ts | [49](../../src/interaction/skills/generalSettings.ts#L49) | 宿主图标 setIcon | 宿主按钮的图标 | 保留已复核（方案 A，目录选择、预算、额外按钮和通知保持原生） |
| interaction/skills/generalSettings.ts | [49](../../src/interaction/skills/generalSettings.ts#L49) | 宿主提示 setTooltip | 宿主文字提示 | 保留已复核（方案 A，目录选择、预算、额外按钮和通知保持原生） |
| interaction/skills/generalSettings.ts | [49](../../src/interaction/skills/generalSettings.ts#L49) | 宿主方法 addExtraButton | 宿主 addExtraButton 保留 | 保留已复核（方案 A，目录选择、预算、额外按钮和通知保持原生） |
| interaction/skills/skillDetails.tsx | [50](../../src/interaction/skills/skillDetails.tsx#L50) | JSX ul (role=prefix ? 'group' : 'tree') | 文件树组合（保留 tree/group） | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [53](../../src/interaction/skills/skillDetails.tsx#L53), [55](../../src/interaction/skills/skillDetails.tsx#L55), [74](../../src/interaction/skills/skillDetails.tsx#L74), [89](../../src/interaction/skills/skillDetails.tsx#L89), [108](../../src/interaction/skills/skillDetails.tsx#L108), [219](../../src/interaction/skills/skillDetails.tsx#L219), [231](../../src/interaction/skills/skillDetails.tsx#L231) | JSX ChatIcon | Icon | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [53](../../src/interaction/skills/skillDetails.tsx#L53), [74](../../src/interaction/skills/skillDetails.tsx#L74) | JSX details | 原生 details/summary | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [53](../../src/interaction/skills/skillDetails.tsx#L53), [74](../../src/interaction/skills/skillDetails.tsx#L74) | JSX summary | 原生 details/summary | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [55](../../src/interaction/skills/skillDetails.tsx#L55) | JSX button (type=button, role=treeitem) | Button（文件树叶项） | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [84](../../src/interaction/skills/skillDetails.tsx#L84) | JSX input | Input | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [85](../../src/interaction/skills/skillDetails.tsx#L85) | JSX span (role=img) | 宿主文字提示（图标触发点） | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [88](../../src/interaction/skills/skillDetails.tsx#L88) | 宿主提示 setTooltip | 宿主文字提示 | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [90](../../src/interaction/skills/skillDetails.tsx#L90), [244](../../src/interaction/skills/skillDetails.tsx#L244) | JSX textarea | Textarea | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [94](../../src/interaction/skills/skillDetails.tsx#L94), [108](../../src/interaction/skills/skillDetails.tsx#L108), [219](../../src/interaction/skills/skillDetails.tsx#L219), [229](../../src/interaction/skills/skillDetails.tsx#L229), [250](../../src/interaction/skills/skillDetails.tsx#L250), [251](../../src/interaction/skills/skillDetails.tsx#L251) | JSX button | Button | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [107](../../src/interaction/skills/skillDetails.tsx#L107) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [109](../../src/interaction/skills/skillDetails.tsx#L109), [227](../../src/interaction/skills/skillDetails.tsx#L227), [243](../../src/interaction/skills/skillDetails.tsx#L243) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [111](../../src/interaction/skills/skillDetails.tsx#L111) | JSX span | 语义容器/正文（名称随载体） | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [207](../../src/interaction/skills/skillDetails.tsx#L207), [220](../../src/interaction/skills/skillDetails.tsx#L220) | JSX IconButton | IconButton | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [208](../../src/interaction/skills/skillDetails.tsx#L208) | JSX SkillIcon | 资源图片/品牌标识，保留 | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [209](../../src/interaction/skills/skillDetails.tsx#L209), [210](../../src/interaction/skills/skillDetails.tsx#L210) | JSX span | Badge | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [212](../../src/interaction/skills/skillDetails.tsx#L212) | JSX SkillSwitch | Switch | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [232](../../src/interaction/skills/skillDetails.tsx#L232) | JSX small (role=status) | 状态正文/播报（沿用语义） | 保留已复核（原生折叠、正文、资源标识、状态及提示） |
| interaction/skills/skillDetails.tsx | [233](../../src/interaction/skills/skillDetails.tsx#L233) | JSX div (role=radiogroup) | 共享分段单选 | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillDetails.tsx | [240](../../src/interaction/skills/skillDetails.tsx#L240), [241](../../src/interaction/skills/skillDetails.tsx#L241) | JSX button (type=button, role=radio) | 共享分段单选 | 已迁移（文件树组合、技能详情与共用输入和选择） |
| interaction/skills/skillUi.tsx | [167](../../src/interaction/skills/skillUi.tsx#L167) | JSX input (type=text) | Input | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [169](../../src/interaction/skills/skillUi.tsx#L169), [170](../../src/interaction/skills/skillUi.tsx#L170), [171](../../src/interaction/skills/skillUi.tsx#L171), [194](../../src/interaction/skills/skillUi.tsx#L194), [201](../../src/interaction/skills/skillUi.tsx#L201) | JSX ChatIcon | Icon | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [169](../../src/interaction/skills/skillUi.tsx#L169) | JSX button | IconButton | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [171](../../src/interaction/skills/skillUi.tsx#L171), [190](../../src/interaction/skills/skillUi.tsx#L190) | JSX button (type=button) | Button | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [182](../../src/interaction/skills/skillUi.tsx#L182), [183](../../src/interaction/skills/skillUi.tsx#L183), [184](../../src/interaction/skills/skillUi.tsx#L184), [202](../../src/interaction/skills/skillUi.tsx#L202) | JSX p (role=status) | 状态正文/播报（沿用语义） | 保留已复核（状态播报、内容容器、资源图标和宿主提示） |
| interaction/skills/skillUi.tsx | [189](../../src/interaction/skills/skillUi.tsx#L189) | JSX div | 卡片组合（内部原语分列） | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [189](../../src/interaction/skills/skillUi.tsx#L189) | JSX section | 语义容器/正文（名称随载体） | 保留已复核（状态播报、内容容器、资源图标和宿主提示） |
| interaction/skills/skillUi.tsx | [191](../../src/interaction/skills/skillUi.tsx#L191) | JSX SkillIcon | 资源图片/品牌标识，保留 | 保留已复核（状态播报、内容容器、资源图标和宿主提示） |
| interaction/skills/skillUi.tsx | [192](../../src/interaction/skills/skillUi.tsx#L192) | 溢出提示 updateOverflowTitle | 浏览器 title → 宿主文字提示（仅在原有溢出条件成立时） | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [193](../../src/interaction/skills/skillUi.tsx#L193) | JSX span (role=img) | 宿主文字提示（图标触发点） | 保留已复核（状态播报、内容容器、资源图标和宿主提示） |
| interaction/skills/skillUi.tsx | [194](../../src/interaction/skills/skillUi.tsx#L194) | 宿主提示 setTooltip | 宿主文字提示 | 保留已复核（状态播报、内容容器、资源图标和宿主提示） |
| interaction/skills/skillUi.tsx | [195](../../src/interaction/skills/skillUi.tsx#L195) | JSX span | Badge | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [198](../../src/interaction/skills/skillUi.tsx#L198), [199](../../src/interaction/skills/skillUi.tsx#L199) | JSX IconButton | IconButton | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [199](../../src/interaction/skills/skillUi.tsx#L199) | JSX SkillSwitch | Switch | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [201](../../src/interaction/skills/skillUi.tsx#L201) | JSX div | EmptyState（库中无技能） | 已迁移（技能列表的共享呈现与操作） |
| interaction/skills/skillUi.tsx | [201](../../src/interaction/skills/skillUi.tsx#L201) | JSX p | EmptyState（搜索无匹配） | 已迁移（技能列表的共享呈现与操作） |

## 纯文字提示的附加迁移项

同一个节点的主目标可能是按钮、链接、只读正文或原生媒体，提示单独按本表更新。插件直接写给浏览器的 title 改由 Obsidian 展示，原来的 aria-label、aria-description、键盘提示和动态文字继续按各自条件生效。两种文字相同的图标按钮只显示一份宿主提示；两者有区别时需同时保留原可访问名称和原提示内容，在展厅核实单一可见提示。需要新增或改变界面文案或可访问名称时先取得人工确认。已交给宿主提示 API 的位置列在宿主能力表，保留原调用与提示文字。

以下是按实际写入 DOM 的节点从生产源码提取的起点清单。封装调用的位置见上方各区域；这里按最终属性写入处计数。原消息正文中的引用保持链接和宿主渲染语义。

| 写入位置 | 当前写法 → 目标 | 状态 |
|---|---|---|
| interaction/McpSettings.ts · [169](../../src/interaction/McpSettings.ts#L169) | DOM 构造的 title → 宿主纯文字提示 | 已迁移（单一宿主状态提示，保留原可访问名称和诊断） |
| interaction/McpSettingsEditor.ts · [96](../../src/interaction/McpSettingsEditor.ts#L96) | DOM 后置 title → 宿主纯文字提示 | 已迁移（宿主工具名提示，保留工具展开） |
| interaction/ModelConfigModal.ts · [331](../../src/interaction/ModelConfigModal.ts#L331), [352](../../src/interaction/ModelConfigModal.ts#L352) | DOM 后置 title → 宿主纯文字提示 | 已迁移（宿主文字提示，字段名称与状态说明仍可访问） |
| interaction/ModelConfigModal.ts · [507](../../src/interaction/ModelConfigModal.ts#L507), [544](../../src/interaction/ModelConfigModal.ts#L544) | DOM 构造的 title → 宿主纯文字提示 | 已迁移（宿主文字提示，字段名称与状态说明仍可访问） |
| interaction/SettingsTab.ts · [254](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/SettingsTab.ts#L254) | DOM 后置 title → 宿主纯文字提示 | 已迁移（服务设置的技能警告沿用原文，提示交由 Obsidian） |
| interaction/components/ActivityDisclosure.tsx · [35](../../src/interaction/components/ActivityDisclosure.tsx#L35) | 原生 JSX title → 宿主纯文字提示 | 已迁移（显式及溢出提示交给宿主） |
| interaction/components/BackgroundShellJobs.tsx · [118](../../src/interaction/components/BackgroundShellJobs.tsx#L118), [177](../../src/interaction/components/BackgroundShellJobs.tsx#L177) | 原生 JSX title → 宿主纯文字提示 | 已迁移（宿主纯文字提示） |
| interaction/components/ChatGoalStatus.tsx · [24](../../src/interaction/components/ChatGoalStatus.tsx#L24), [44](../../src/interaction/components/ChatGoalStatus.tsx#L44), [49](../../src/interaction/components/ChatGoalStatus.tsx#L49), [51](../../src/interaction/components/ChatGoalStatus.tsx#L51), [53](../../src/interaction/components/ChatGoalStatus.tsx#L53), [55](../../src/interaction/components/ChatGoalStatus.tsx#L55) | 原生 JSX title → 宿主纯文字提示 | 已迁移（宿主提示，目标计时保留完整读屏名称） |
| interaction/components/ChatMarkdown.tsx · [46](../../src/interaction/components/ChatMarkdown.tsx#L46) | 正文引用原有路径提示 | 保留已复核（按任务书 §1.1 保留 Markdown 正文及引用；外部工具链接另行迁移） |
| interaction/components/ChatModelPicker.tsx · [133](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ChatModelPicker.tsx#L133) | 原生 JSX title → 宿主纯文字提示 | 已迁移（宿主文字提示，读屏名称保留） |
| interaction/components/ChatNavigation.tsx · [112](../../src/interaction/components/ChatNavigation.tsx#L112) | 原生 JSX title → 宿主纯文字提示 | 已迁移（归档返回图标使用宿主提示及原读屏说明） |
| interaction/components/ChatTabBar.tsx · [177](../../src/interaction/components/ChatTabBar.tsx#L177), [189](../../src/interaction/components/ChatTabBar.tsx#L189), [197](../../src/interaction/components/ChatTabBar.tsx#L197) | 原生 JSX title → 宿主纯文字提示 | 已迁移（第 7 项已复核，截断、关闭与更多操作使用宿主提示。） |
| interaction/components/ChatTurn.tsx · [41](../../src/interaction/components/ChatTurn.tsx#L41), [103](../../src/interaction/components/ChatTurn.tsx#L103), [116](../../src/interaction/components/ChatTurn.tsx#L116), [123](../../src/interaction/components/ChatTurn.tsx#L123), [178](../../src/interaction/components/ChatTurn.tsx#L178) | 原生 JSX title → 宿主纯文字提示 | 已迁移（日期、资料位置及通知提示由宿主处理） |
| interaction/components/ContextPicker.tsx · [67](../../src/interaction/components/ContextPicker.tsx#L67), [76](../../src/interaction/components/ContextPicker.tsx#L76) | 原生 JSX title → 宿主纯文字提示 | 已迁移（资料全路径与移除说明由宿主提示处理） |
| interaction/components/EditableConversation.tsx · [48](../../src/interaction/components/EditableConversation.tsx#L48), [50](../../src/interaction/components/EditableConversation.tsx#L50), [58](../../src/interaction/components/EditableConversation.tsx#L58), [63](../../src/interaction/components/EditableConversation.tsx#L63), [66](../../src/interaction/components/EditableConversation.tsx#L66) | 原生 JSX title → 宿主纯文字提示 | 已迁移（短提示由宿主处理，原可访问名称完整） |
| interaction/components/ExecutionModePicker.tsx · [65](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/components/ExecutionModePicker.tsx#L65) | 原生 JSX title → 宿主纯文字提示 | 已迁移（宿主说明与原完整可访问名称均保留） |
| interaction/components/ExecutionView.tsx · [152](../../src/interaction/components/ExecutionView.tsx#L152) | 原生 JSX title → 宿主纯文字提示 | 已迁移（同名悬停提示由宿主处理） |
| interaction/components/JumpNavigator.tsx · [紧凑触发器](../../src/interaction/components/JumpNavigator.tsx) | 原生 JSX title → 宿主纯文字提示 | 已迁移（使用共享图标按钮，原标题和可访问名称保留） |
| interaction/components/QueuedMessages.tsx · [81](../../src/interaction/components/QueuedMessages.tsx#L81), [99](../../src/interaction/components/QueuedMessages.tsx#L99) | 原生 JSX title → 宿主纯文字提示 | 已迁移（图像和行内操作用宿主提示，保留原名与禁用说明） |
| interaction/components/SkillTextArea.tsx · [52](../../src/interaction/components/SkillTextArea.tsx#L52), [59](../../src/interaction/components/SkillTextArea.tsx#L59), [286](../../src/interaction/components/SkillTextArea.tsx#L286) | 原生 JSX title → 宿主纯文字提示 | 已迁移（宿主提示，保留候选描述和开关名称） |
| interaction/components/SlashSuggestions.tsx · [208](../../src/interaction/components/SlashSuggestions.tsx#L208), [210](../../src/interaction/components/SlashSuggestions.tsx#L210) | 原生 JSX title → 宿主纯文字提示 | 已迁移（返回和关闭共享图标按钮，沿用原宿主文字提示和可访问名称。） |
| interaction/components/SubagentsPanel.tsx · [76](../../src/interaction/components/SubagentsPanel.tsx#L76) | 原生 JSX title → 宿主纯文字提示 | 已迁移（宿主提示，保留详情关闭按钮名称） |
| interaction/components/TaskInput.tsx · [340](../../src/interaction/components/TaskInput.tsx#L340), [369](../../src/interaction/components/TaskInput.tsx#L369), [371](../../src/interaction/components/TaskInput.tsx#L371), [384](../../src/interaction/components/TaskInput.tsx#L384) | 原生 JSX title → 宿主纯文字提示 | 已迁移（共享图标按钮交宿主处理，原提示及快捷键全文保留） |
| interaction/components/ToolActivityRow.tsx · [136](../../src/interaction/components/ToolActivityRow.tsx#L136) | 原生 JSX title → 宿主纯文字提示 | 已迁移（单一宿主路径提示，保留原链接角色、完整名称及描述） |
| interaction/mcpServerForm.ts · [35](../../src/interaction/mcpServerForm.ts#L35) | DOM 构造的 title → 宿主纯文字提示 | 已迁移（解除关联的原名和原描述由独立替身复核） |
| interaction/mcpServerForm.ts · [43](../../src/interaction/mcpServerForm.ts#L43) | DOM 后置 title → 宿主纯文字提示 | 已迁移（原生提示、钥匙串入口与回焦已复核） |
| interaction/modelCapabilityIcons.ts · [64](../../src/interaction/modelCapabilityIcons.ts#L64) | DOM 构造的 title → 宿主纯文字提示 | 已迁移（保留原图标名称及宿主提示） |
| interaction/overflowTitle.ts · [2](../../src/interaction/overflowTitle.ts#L2) | DOM 后置 title → 宿主纯文字提示。仅当目标宽或高溢出时读取原文本，恢复可容纳时清除提示 | 已迁移（现有生产调用均传入 Obsidian 提示回调，旧浏览器 title 写法仅保留为省略回调时的默认分支） |
| interaction/skills/dialog.tsx · [14](../../src/interaction/skills/dialog.tsx#L14) | 原生 JSX title → 宿主纯文字提示 | 已迁移（同名悬停提示由宿主处理） |

## 分支起点的例外及复核条件

| 位置与边界 | 保留的行为及辅助目标 | 状态 |
|---|---|---|
| [消息回答组合](../../src/interaction/components/AnswerContent.tsx#L6)、[消息 Markdown](../../src/interaction/components/ChatMarkdown.tsx#L89)、[技能预览](../../src/interaction/skills/skillDetails.tsx#L43) | 回答保留现有计划/目标标记过滤和媒体开关，技能预览沿用原文件来源。宿主 MarkdownRenderer 与组件清理保持原挂载。只有外部容器参加间距与布局整合。 | 保留已复核（区域 1 正文边界） |
| [服务商卡头](../../src/interaction/ModelSettings.ts#L100)、[卡头动作区](../../src/interaction/ModelSettings.ts#L121)、[展开控制](../../src/interaction/ModelSettings.ts#L220)、[点击与键盘](../../src/interaction/ModelSettings.ts#L229) | 标题区是可聚焦的独立展开 Button，与宿主启停开关、配置按钮、删除按钮并列，各自独立接收焦点。点击标题或按 Enter／空格只切换一次，保持展开状态的播报及原有刷新时机。三个宿主操作各自处理点击、键盘和禁用状态，不触发展开。 | 已迁移并独立复审，标题按钮与三个原生动作各自独立。 [实机](../ui-reports/phase-3-region-5-host.md#模型设置的服务商卡片) |
| [卡头副标题](../../src/interaction/ModelSettings.ts#L111)、[展开内容中的空态](../../src/interaction/ModelSettings.ts#L198) | 卡头常驻，副标题有模型时显示数量、无模型时显示原短文案。展开区在没有模型行时单独展示 EmptyState。 | 原副标题保留已复核，展开内容的空态已迁移。 [实机](../ui-reports/phase-3-region-5-host.md#模型设置的服务商卡片) |
| [多选能力](../../src/interaction/ModelConfigModal.ts#L394)、[输入模态](../../src/interaction/ModelConfigModal.ts#L481)、[模型类别](../../src/interaction/ModelConfigModal.ts#L430)、[模型清单](../../src/interaction/ProviderConfigModal.ts#L731)、[后置页签面板角色](../../src/interaction/ProviderConfigModal.ts#L695) | 能力与模态可同时选中多个，分别保留独立按压状态。模型类别只能单选。清单每种模型可独立勾选，圆形外观沿用原生复选语义。结果容器在有分类时关联当前页签，无分类时用 group。 | 区域 3 已迁移并通过独立复审。保留独立按压、原生单选和圆形复选语义，页签与面板仍相关联。 |
| [技能菜单同一行的两项](../../src/interaction/skills/skillUi.tsx#L180)、[同一行的技能开关与卸载按钮](../../src/interaction/skills/skillUi.tsx#L199) | 系统搜索和本地导入各是 Menu 项。列表开关归 Switch，卸载是单独的 IconButton。技能列表“添加”是菜单的触发按钮。 | 菜单、宿主导入、系统搜索、技能列表及设置导航均已在各区域独立复核。 |
| [后台命令停止](../../src/interaction/components/BackgroundShellJobs.tsx#L172)、[模型目录刷新](../../src/interaction/ProviderConfigModal.ts#L575) | 停止操作的普通/等待状态仅有图标，确认/失败状态又有可见文字，按同一 Button 处理并具备图标态名称，保持焦点与按钮身份。刷新是宿主按钮，忙碌转圈单独归 Spinner。 | 区域 2 的后台停止及区域 3 的原生目录刷新按钮、共享忙碌指示均已通过独立审查。 |
| [复合技能候选](../../src/interaction/components/SkillTextArea.tsx#L51)、[选择框](../../src/interaction/components/ContextPicker.tsx#L335)、[嵌套模型选择](../../src/interaction/components/ChatModelPicker.tsx#L148) | 技能候选复用共享列表行与 Button，保留输入框的活动候选和管理分组，启停使用 Switch。资料搜索使用 Input 与共享列表行，编辑器管理活动候选；模型外层 Popover 另容纳共享搜索、服务商子列表和离散滑块。 | 模型、资料和技能候选已迁移并通过独立审查。 |
| [引用原生展开](../../src/interaction/components/ContextPicker.tsx#L49)、[轮次预览](../../src/interaction/components/JumpNavigator.tsx#L142)、[指标详情](../../src/interaction/components/MetricPopover.tsx#L136) | 点开 details 的引用保留原生展开。可悬停后点击的预览与可固定的指标详情归 Popover。纯文字的名称、说明与溢出提示交给宿主，新增名称仍需人工确认。 | 轮次与指标浮层已迁移并通过独立复核。区域 4 独立审查和实机确认保留原生引用展开。 |
| [读取品牌图像](../../src/interaction/paintProviderIcon.ts#L4)、[技能资源图像](../../src/interaction/skills/skillDetails.tsx#L19)、[宿主菜单项图标](../../src/interaction/components/ChatTabBar.tsx#L103) | 品牌图片/SVG/首字母与技能图片保留其资源来源。宿主 MenuItem/ButtonComponent 的 setIcon 是给宿主控件配置图标名。插件绘制普通 Obsidian 图标的独立 setIcon 收敛到共享 Icon 对宿主的适配。 | 保留已复核（品牌资源、技能图像及原生菜单图标）。技能普通控件图标接入共享绘图。 |
| [原生折叠目录和文件叶子](../../src/interaction/skills/skillDetails.tsx#L50)、[技能拖放导入](../../src/interaction/skills/importDialogs.tsx#L71)、[服务重排手柄](../../src/interaction/McpSettings.ts#L131) | 文件树保留 tree/group/treeitem、目录展开和选中文件。拖放区保留事件、来源窗口与点击选取替代路径；排序手柄另保留宿主重排菜单。 | 原生目录折叠、文件选中及本地拖放入口经复核保留，树叶、图标和 MCP 排序手柄接入共享控件。 |
| [宿主设置行及自绘嵌入](settings-rows.md)、[密钥代理按钮](../../src/interaction/credentialLink.ts#L39)、[MCP 密钥代理按钮](../../src/interaction/mcpServerForm.ts#L48) | 原生设置行及宿主已有实例保留，行内自绘操作用共享原语。NativeSlot 仅为 React 中的宿主专有控件提供挂载与释放，实际关联、解除、重绘保持原入口。 | 方案 A 已完成。宿主设置行和密钥选择器保留已复核，行内自绘动作接入共享层。 [保留样式](../ui-reports/phase-3-region-5.md#方案-a-保留的宿主样式) |
| [弹层与层级](overlay-inventory.md)、[类名的非样式用途](class-contracts.md) | 按所属区域核对窗口迁移、弹窗内 Esc、外部点击、悬停与固定切换、嵌套焦点和回退。改动类名时同步复核定位、状态写入和测试。 | 各区域已登记原生与独立回放的层级、关闭和回焦。区域 4 已打开候选随聊天标签迁窗仍属实机验证边界。 [输入区实机](../ui-reports/phase-3-region-4-host.md) · [设置实机](../ui-reports/phase-3-region-5-host.md) |

**机器验证范围。** 源码位置和 27 个控件分类来自分支起点的控件、宿主与视图盘点。**读代码推断。** 目标与例外列保留起点确定的归属，末列按区域记录实际进度和证据。主题、焦点、层叠及迁窗的已测场景与待补范围见各区域的复核清单。 [区域 3 复核清单](../ui-reports/phase-3-region-3.md#实机复核清单及边界) · [区域 4 复核清单](../ui-reports/phase-3-region-4.md#原生与展厅清单) · [区域 5 复核清单](../ui-reports/phase-3-region-5.md#原生验收替身及验证边界)
