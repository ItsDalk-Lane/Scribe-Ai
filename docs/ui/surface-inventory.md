# 界面入口与挂载位置

**机器验证。** 在起点提交上扫描生产源码，得到 3 个宿主视图子类、1 个设置页子类、7 个宿主弹窗子类、11 处直接构造宿主弹窗、8 处创建 React 根、3 处 React portal 和 6 处原生菜单构造。这里统计代码位置。同一个弹窗工厂可显示多种内容。复核命令如下，排除测试和随包分发的技能示例文本。

```sh
rg -n 'extends (ItemView|PluginSettingTab|Modal)|new Modal\(|createRoot\(|createPortal\(|\.unmount\(|new Menu\(' src -g '!*.test.*' -g '!builtinSkillAssets.ts'
```

## 视图与 React 根

**读代码推断。** 根负责渲染或卸载一棵独立的 React 组件树。portal 把同一棵树中的内容放入另一处 DOM 节点，沿用原树的上下文。聊天标签内切换会话、设置子页和弹层展开，均需先区分这两种情况。宿主在启动时注册三个视图，并另行注册设置页。[注册位置](../../src/main.ts#L66) · [设置入口](../../src/main.ts#L82)

| 使用入口与内容 | 根的创建与卸载 |
|---|---|
| 主聊天。侧栏按钮或命令打开聊天，设置决定叶子位置。技能创建、修复与立即使用也可把草稿送入聊天。标签栏在同一根内按会话渲染首页、最近会话、对话时间线、审批、计划、输入区等。[按钮与命令](../../src/main.ts#L72) · [技能入口](../../src/main.ts#L109) · [聊天工作区](../../src/interaction/ChatTabs.tsx#L277) · [首页与对话](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/App.tsx#L1170) | 宿主打开视图时在内容区建根。关闭时清空标签与历史入口回调、处理尚未交付的草稿，并卸载该根。[建根](../../src/interaction/ChatView.tsx#L61) · [卸载](../../src/interaction/ChatView.tsx#L69) |
| 侧聊。用户从选区或排队消息发起，已为同一主聊天打开的侧聊接收草稿。新叶子确定类型并加载后才创建侧聊。[发起](../../src/interaction/App.tsx#L514) · [复用或新建叶子](../../src/interaction/SideChatView.tsx#L257) | 新侧聊交付给视图时在内容区建根并同步首次渲染。接收后续草稿沿用原根。关闭时结束侧聊、解绑父聊天与叶子、卸载并清理附件。[建根](../../src/interaction/SideChatView.tsx#L231) · [卸载](../../src/interaction/SideChatView.tsx#L251) |
| 子助手详情。聊天或另一子助手的详情均能打开对应记录；宿主用聊天与助手标识匹配侧栏叶子，恢复时读入保存的视图状态。[主聊天入口](../../src/interaction/App.tsx#L581) · [详情入口](../../src/interaction/SubagentView.tsx#L76) · [匹配和打开](../../src/interaction/conversationViews.ts#L20) | 打开时在内容区建根，状态变化重新订阅并向同一根渲染。关闭时先取消订阅再卸载。[建根](../../src/interaction/SubagentView.tsx#L34) · [卸载](../../src/interaction/SubagentView.tsx#L41) |
| 技能设置。技能分区首次激活时建根，内部切换列表与详情；列表内的技能偏好另以宿主设置行渲染到一个子容器。[创建入口](../../src/interaction/SettingsTab.ts#L278) · [偏好挂载](../../src/interaction/skills/skillUi.tsx#L16) | 挂在技能分区容器。模块返回释放函数；整页重绘、宿主自定义设置项销毁或隐藏设置页时，公共清理入口调用它。仅切离技能分区时会调用离开回调并隐藏面板。[建根](../../src/interaction/skills/skillUi.tsx#L36) · [卸载函数](../../src/interaction/skills/skillUi.tsx#L39) · [调用清理](../../src/interaction/SettingsTab.ts#L323) |
| 技能弹窗。下表的技能草稿、导入、恢复和确认等弹窗共用该入口。[弹窗工厂](../../src/interaction/skills/dialog.tsx#L19) | 构造宿主弹窗后在内容区建根，打开时渲染。关闭时取消活动，再通过微任务卸载，避免和父设置页同步卸载冲突。[建根](../../src/interaction/skills/dialog.tsx#L25) · [卸载](../../src/interaction/skills/dialog.tsx#L39) |
| 斜杠命令的技能选择。主聊与侧聊分别分派命令，输入框在自定义面板容器中渲染可筛选技能列表。[主聊](../../src/interaction/App.tsx#L1006) · [侧聊](../../src/interaction/SideChatView.tsx#L164) | 内容工厂创建并返回卸载函数，面板内容的副作用在更换或移除时调用它。[建根](../../src/interaction/components/TaskInput.tsx#L203) · [卸载](../../src/interaction/components/TaskInput.tsx#L205) · [清理传递](../../src/interaction/components/SlashSuggestions.tsx#L190) |
| 会话回顾与压缩结果。主聊天在取得摘要后显示 Markdown 内容。宿主仍负责 Markdown 正文。[打开摘要](../../src/interaction/App.tsx#L1115) | 在斜杠面板的内容容器中建根，退回、关闭或替换内容时执行渲染函数返回的清理。[建根](../../src/interaction/slashActions.tsx#L24) · [卸载](../../src/interaction/slashActions.tsx#L26) · [清理传递](../../src/interaction/components/SlashSuggestions.tsx#L190) |
| 笔记改动差异。主聊天命令打开折叠的逐文件改动。[打开差异](../../src/interaction/App.tsx#L1118) | 同一面板机制中的另一处建根与卸载。[建根](../../src/interaction/slashActions.tsx#L224) · [卸载](../../src/interaction/slashActions.tsx#L230) · [清理传递](../../src/interaction/components/SlashSuggestions.tsx#L190) |

## 设置页的八个分区

**读代码推断。** 宿主既可通过自定义设置项的渲染回调进入，也可直接调用设置页显示方法。两条路径都先清理旧页面，再重建标签栏。切离模型与服务页时释放当页资源、清空内容，下次进入重建。[宿主设置定义](../../src/interaction/SettingsTab.ts#L45) · [显示入口](../../src/interaction/SettingsTab.ts#L73) · [分区调度](../../src/interaction/SettingsTab.ts#L257) · [隐藏入口](../../src/interaction/SettingsTab.ts#L341)

| 分区 | 界面实现与入口 |
|---|---|
| 通用 | 聊天打开位置、会话删除确认；宿主设置行。[通用面板](../../src/interaction/SettingsTab.ts#L171) |
| 个性化 | 长期记忆及目录规则设置；宿主设置行，包含打开管理、编辑弹窗的按钮。[分区](../../src/interaction/SettingsTab.ts#L272) · [目录规则](../../src/interaction/WritingRulesSettings.ts#L6) · [记忆](../../src/interaction/ContextPreferences.ts#L82) |
| 模型 | 命令式 DOM 绘制服务商、模型清单和操作区，混用宿主按钮与开关。[入口](../../src/interaction/SettingsTab.ts#L200) · [内容](../../src/interaction/ModelSettings.ts#L32) |
| 服务 | 媒体配置、文档解析、网络搜索三个横向子标签；媒体配置合并媒体生成与语音、本地及链接视频解析；文档解析包含 PDF 解析与 DeepSeek 文件解析模型。使用宿主设置行及自绘分组，子标签切换记住上次选择。[入口](../../src/interaction/SettingsTab.ts#L277) · [服务](../../src/interaction/ServiceSettings.tsx#L24) · [媒体选项](../../src/interaction/mediaSettingsUi.ts#L95) |
| 技能 | React 列表/详情，偏好嵌入宿主控件。详情包括预览、文件树、编辑、元信息和依赖检查。[页面切换](../../src/interaction/skills/skillUi.tsx#L153) · [详情](../../src/interaction/skills/skillDetails.tsx#L207) · [偏好](../../src/interaction/skills/generalSettings.ts#L7) |
| 子助手 | 运行方式、并发参数、角色管理；宿主设置行，角色编辑另开弹窗。[入口](../../src/interaction/SettingsTab.ts#L279) · [内容](../../src/interaction/SubagentSettings.ts#L14) |
| MCP | 命令式 DOM、宿主菜单和下拉。包含列表、搜索、排序、状态、工具启停和导入入口。[入口](../../src/interaction/SettingsTab.ts#L280) · [内容](../../src/interaction/McpSettings.ts#L12) |
| 高级 | 网络、权限、数据目录与缓存、媒体输出目录、版本。宿主设置行及自绘分组。[高级面板](../../src/interaction/SettingsTab.ts#L210) · [数据目录](../../src/interaction/dataDirectorySettings.ts#L66) · [媒体目录](../../src/interaction/mediaSettingsUi.ts#L82) |

## 宿主弹窗

**机器验证**给出构造点，**读代码推断**给出入口与内容。下列 18 行一一对应 7 个子类及 11 个直接构造点。“宿主 DOM”指宿主提供外壳，插件通过 DOM 及宿主控件绘制内容。技能弹窗一行共用一个 React 建根点。

| 弹窗 | 入口、实现及内容 |
|---|---|
| 添加服务商 | 模型页添加按钮打开；宿主 DOM，含服务商分类与搜索。[打开](../../src/interaction/ModelSettings.ts#L75) · [子类](../../src/interaction/ModelSettings.ts#L247) |
| 配置服务商 | 已添加服务商的设置按钮、新建自定义或选择预设服务商。宿主 DOM，内部另有模型选择浮层。[编辑](../../src/interaction/ModelSettings.ts#L140) · [自定义](../../src/interaction/ModelSettings.ts#L307) · [预设](../../src/interaction/ModelSettings.ts#L384) · [子类](../../src/interaction/ProviderConfigModal.ts#L82) |
| 配置单个模型 | 服务商卡片或配置弹窗的已添加模型列表。宿主 DOM，媒体字段按操作渲染。[卡片](../../src/interaction/ModelSettings.ts#L167) · [列表](../../src/interaction/ProviderConfigModal.ts#L607) · [实例化](../../src/interaction/ModelConfigModal.ts#L97) · [媒体参数](../../src/interaction/modelConfigFields.ts#L149) |
| 登录提示 | 服务商配置的登录流程请求用户输入或选择，宿主输入及按钮。浏览器登录另开外部网页。[登录入口](../../src/interaction/ProviderConfigModal.ts#L417) · [弹窗](../../src/interaction/oauthInteraction.ts#L98) |
| MCP 服务器编辑 | 快速创建或打开列表行；宿主 DOM，分别显示创建表单或现有服务的工具、登录、状态等内容。[创建](../../src/interaction/McpSettings.ts#L44) · [编辑](../../src/interaction/McpSettings.ts#L173) · [子类](../../src/interaction/McpSettingsEditor.ts#L11) · [表单](../../src/interaction/mcpServerForm.ts#L123) |
| MCP 导入配置 | 添加菜单中的导入项；宿主 DOM，包含输入、预检和确认。[打开](../../src/interaction/McpSettings.ts#L45) · [子类](../../src/interaction/McpSettings.ts#L190) |
| 自定义指令编辑 | 个性化设置打开，宿主 DOM，支持编辑、查看来源及保存。[打开](../../src/interaction/SettingsTab.ts#L206) · [子类](../../src/interaction/WritingRulesSettings.ts#L13) |
| 未保存指令 | 编辑器有未保存内容时关闭，弹出二级确认；宿主按钮。[触发条件](../../src/interaction/WritingRulesSettings.ts#L77) · [弹窗](../../src/interaction/WritingRulesSettings.ts#L83) |
| 管理长期记忆 | 个性化中的已保存记忆，宿主设置行，含旧版导入及已保存条目。[打开](../../src/interaction/ContextPreferences.ts#L108) · [弹窗](../../src/interaction/ContextPreferences.ts#L51) |
| 编辑记忆 | 从管理列表选择条目；宿主设置行编辑摘要与正文。[打开](../../src/interaction/ContextPreferences.ts#L70) · [弹窗](../../src/interaction/ContextPreferences.ts#L8) |
| 删除记忆 | 编辑记忆内的删除按钮打开二级确认；宿主设置行。[操作](../../src/interaction/ContextPreferences.ts#L29) · [弹窗](../../src/interaction/ContextPreferences.ts#L30) |
| 添加共享技能目录 | 文件夹选择器抛错时改为手动填写路径；宿主设置行。[触发](../../src/interaction/skills/generalSettings.ts#L45) · [弹窗](../../src/interaction/skills/generalSettings.ts#L27) |
| 子助手角色编辑 | 新建或编辑角色时打开；宿主设置行、模型和思考等级下拉及操作按钮。[打开](../../src/interaction/SubagentSettings.ts#L68) · [弹窗](../../src/interaction/SubagentSettings.ts#L105) |
| 编辑目标 | 聊天目标编辑在没有斜杠面板上下文时打开宿主弹窗；斜杠命令调用相同绘制函数时嵌入命令面板。内容均为宿主设置行。[入口](../../src/interaction/useChatGoal.tsx#L264) · [两种容器](../../src/interaction/useChatGoal.tsx#L77) · [弹窗](../../src/interaction/useChatGoal.tsx#L79) |
| 图片预览 | 聊天 Markdown 图片、生成图片和粘贴缩略图；宿主 DOM，展示一张图，关闭后在触发元素仍连接时恢复焦点。[Markdown](../../src/interaction/renderChatMedia.ts#L98) · [生成图片](../../src/interaction/components/GeneratedMedia.tsx#L63) · [缩略图](../../src/interaction/components/PastedImageThumbnail.tsx#L23) · [弹窗](../../src/interaction/imagePreview.ts#L8) |
| 通用操作确认 | 宿主 DOM，可含勾选项。覆盖完全访问、删除或归档聊天、变更排队请求接收方、目标确认、移除模型或服务商、删除子助手角色、许可本机 MCP 或删除服务器。[工厂](../../src/interaction/ConfirmModal.ts#L16) · [权限](../../src/interaction/App.tsx#L323) · [删除](../../src/interaction/App.tsx#L384) · [归档](../../src/interaction/App.tsx#L427) · [队列](../../src/interaction/App.tsx#L648) · [目标](../../src/interaction/useChatGoal.tsx#L94) · [服务商](../../src/interaction/ModelSettings.ts#L81) · [模型](../../src/interaction/ModelSettings.ts#L176) · [配置页](../../src/interaction/ProviderConfigModal.ts#L806) · [角色](../../src/interaction/SubagentSettings.ts#L80) · [许可](../../src/interaction/mcpSettingsControls.ts#L18) · [MCP 删除](../../src/interaction/McpSettingsEditor.ts#L171) |
| 续做发送预览 | 主聊天自身的续做请求在当前标签获得选择时自动打开，子助手的请求由用户进入预览。宿主 DOM 展示接收方及出站内容，支持取消和外部中止。[打开](../../src/interaction/components/SubagentRequests.tsx#L39) · [弹窗](../../src/interaction/ResumeConfirmModal.ts#L17) |
| 技能弹窗系列 | 宿主外壳内 React 根。包括工具发起的草稿审阅和 GitHub 安装、设置页本地导入和系统搜索、包审阅（新装或覆盖）、内置技能恢复与重置、启用后使用及卸载确认。包审阅可从系统搜索结果再次打开。[工厂](../../src/interaction/skills/dialog.tsx#L22) · [工具入口](../../src/main.ts#L44) · [草稿和 GitHub](../../src/interaction/skills/skillUi.tsx#L22) · [启用](../../src/interaction/skills/skillUi.tsx#L105) · [卸载](../../src/interaction/skills/skillUi.tsx#L119) · [导入/恢复](../../src/interaction/skills/skillUi.tsx#L130) · [包审阅](../../src/interaction/skills/importDialogs.tsx#L22) · [嵌套审阅](../../src/interaction/skills/importDialogs.tsx#L127) · [重置确认](../../src/interaction/skills/importDialogs.tsx#L184) |

### 通过宿主控件打开的密钥选择窗口

**读代码推断。** 以下入口把自绘关联按钮的点击转交给嵌入的 Obsidian 密钥控件。插件绘制入口和关联状态，密钥选择窗口由 Obsidian 打开并管理。上表的 18 处只统计插件直接构造的弹窗及弹窗子类。

| 用户入口 | 自绘触发器与宿主边界 |
|---|---|
| 设置 → 服务中的搜索 API 密钥，以及模型服务商配置弹窗中的凭据 | 两处都在控件行里嵌入宿主密钥控件，点击可见的关联按钮后转发到它的原生按钮。解除关联由旁边独立的按钮处理。[搜索服务](../../src/interaction/ServiceSettings.tsx#L205) · [模型服务商](../../src/interaction/ProviderConfigModal.ts#L320) · [宿主控件](../../src/interaction/credentialLink.ts#L14) · [点击转交](../../src/interaction/credentialLink.ts#L39) |
| 设置 → MCP 的服务器编辑弹窗 | 本地服务的环境变量、远程服务的请求头分别为每项创建密钥选择入口。远程认证另有访问令牌、OAuth 客户端密钥入口。四种字段复用 MCP 表单中的自绘关联按钮并转交宿主控件。[本地环境变量](../../src/interaction/mcpServerForm.ts#L147) · [远程请求头](../../src/interaction/mcpServerForm.ts#L162) · [逐项创建](../../src/interaction/mcpServerForm.ts#L72) · [访问令牌](../../src/interaction/mcpServerForm.ts#L167) · [客户端密钥](../../src/interaction/mcpServerForm.ts#L171) · [宿主控件](../../src/interaction/mcpServerForm.ts#L30) · [点击转交](../../src/interaction/mcpServerForm.ts#L48) |

## 浮层与宿主菜单

**读代码推断。** 表中前三类使用 portal，目标均由触发节点的祖先取得。其他 React 浮层在原树的 DOM 内显示，宿主菜单由 Obsidian 决定挂载。斜杠内容内部独立的小根见上表。

| 界面 | 触发、容器与源码 |
|---|---|
| 聊天历史／已归档 | 视图标题栏的历史按钮将 React 内容投到所在 `.view-header`。[标题按钮](../../src/interaction/ChatView.tsx#L42) · [容器](../../src/interaction/components/ChatNavigation.tsx#L49) · [portal](../../src/interaction/components/ChatNavigation.tsx#L104) |
| 指标详情、任务清单 | 点击或悬停指标，投到触发按钮最近的聊天容器 `.scribe-app`，多个指标复用同一面板实现。[用量](../../src/interaction/components/ChatMetrics.tsx#L26) · [任务清单](../../src/interaction/components/ChatTaskProgress.tsx#L35) · [目标](../../src/interaction/components/MetricPopover.tsx#L27) · [portal](../../src/interaction/components/MetricPopover.tsx#L136) |
| 后台命令任务 | 任务指示器打开列表与输出详情；投到触发节点最近的 `.scribe-app`。[容器](../../src/interaction/components/BackgroundShellJobs.tsx#L278) · [portal](../../src/interaction/components/BackgroundShellJobs.tsx#L544) |
| 模型与服务商选择 | 输入区模型按钮打开 React 面板，服务商在面板内再开列表。[模型](../../src/interaction/components/ChatModelPicker.tsx#L148) · [服务商](../../src/interaction/components/ChatModelPicker.tsx#L164) |
| 资料、技能、斜杠建议与命令二级面板 | 输入区按钮或光标处语法唤出候选；在输入区原树中绘制。资料选择含外部路径选择失败的手工表单。斜杠面板复用选择、填写、确认、信息及自定义内容外壳。[资料](../../src/interaction/components/ContextPicker.tsx#L327) · [手工路径](../../src/interaction/components/ContextPicker.tsx#L359) · [技能](../../src/interaction/components/SkillTextArea.tsx#L283) · [命令候选](../../src/interaction/components/SlashSuggestions.tsx#L432) · [二级面板](../../src/interaction/components/SlashSuggestions.tsx#L200) |
| 斜杠命令 `/mcp` | 主聊天可选择服务或进入提示模板流程，侧聊以只读行展示同一批服务的状态。列表直接在面板的 DOM 容器中绘制，沿用输入区已有的 React 根。首次绘制后订阅 MCP 状态，面板更换或关闭时由 React 副作用执行返回的取消订阅函数。[主聊天分派](../../src/interaction/App.tsx#L1008) · [主聊选择](../../src/interaction/slashActions.tsx#L52) · [侧聊分派](../../src/interaction/SideChatView.tsx#L165) · [只读入口](../../src/interaction/slashActions.tsx#L43) · [绘制](../../src/interaction/slashActions.tsx#L104) · [订阅与释放函数](../../src/interaction/slashActions.tsx#L138) · [清理传递](../../src/interaction/components/SlashSuggestions.tsx#L190) |
| 主聊天斜杠命令 `/agents` | 角色与可用状态通过命令式 DOM 写入同一二级面板，选择角色时回填当前任务接收方。角色设置改变时重画，返回的取消设置订阅函数也由面板更换或卸载时执行。[主聊天入口](../../src/interaction/App.tsx#L1008) · [绘制与选择](../../src/interaction/slashActions.tsx#L142) · [设置订阅与释放函数](../../src/interaction/slashActions.tsx#L158) · [清理传递](../../src/interaction/components/SlashSuggestions.tsx#L190) |
| 执行模式 | 输入区模式图标展开按钮列表，显示在同一 React 子树。[触发和弹层](../../src/interaction/components/ExecutionModePicker.tsx#L45) |
| 子助手列表 | 状态胶囊可悬停或固定展开，本地列表还可打开宿主管理菜单。[胶囊与列表](../../src/interaction/components/SubagentsPanel.tsx#L229) · [宿主菜单](../../src/interaction/components/SubagentsPanel.tsx#L209) |
| 文本选区工具条 | 根据消息区实际选区矩形定位，工具条在 React 原树中提供引用和侧聊操作。[选区文档](../../src/interaction/components/TranscriptSelection.tsx#L27) · [工具条](../../src/interaction/components/TranscriptSelection.tsx#L124) |
| 轮次导航与预览 | 宽屏使用标记与旁侧预览卡，紧凑布局可展开标记列表；同一 React 容器。[紧凑列表](../../src/interaction/components/JumpNavigator.tsx#L125) · [预览](../../src/interaction/components/JumpNavigator.tsx#L142) · [预览内容](../../src/interaction/components/TurnNavigator.tsx#L20) |
| 服务商配置中的模型名单 | 宿主弹窗内通过 DOM 在触发器所属区域建立选择面板。[触发](../../src/interaction/ProviderConfigModal.ts#L521) · [浮层](../../src/interaction/ProviderConfigModal.ts#L528) |
| 技能页操作菜单 | 添加技能按钮旁在 React 原树绘制菜单，本地导入等操作继续打开宿主弹窗。[菜单](../../src/interaction/skills/skillUi.tsx#L172) |
| 原生菜单 | 聊天标签上下文、溢出页签，MCP 的添加、筛选、重排及子助手行操作，共 6 个构造点。传给宿主的坐标与文档来自锚点或鼠标事件。[聊天上下文](../../src/interaction/components/ChatTabBar.tsx#L102) · [溢出](../../src/interaction/components/ChatTabBar.tsx#L198) · [添加](../../src/interaction/McpSettings.ts#L43) · [筛选](../../src/interaction/McpSettings.ts#L90) · [重排](../../src/interaction/McpSettings.ts#L138) · [助手管理](../../src/interaction/components/SubagentsPanel.tsx#L209) |
| 其他展开内容及宿主边界 | 输入区或历史消息的引用预览通过原生 details 在条目内展开；模型弹窗“思考等级”的编辑器切换同一容器内的显隐；聊天区域的跳至底部是浮动按钮。纯文字提示由宿主、title 或截断检测提供，嵌入式文件/文件夹选择会调用系统对话框。[输入区引用](../../src/interaction/components/ContextPicker.tsx#L49) · [历史引用](../../src/interaction/components/ChatTurn.tsx#L107) · [等级编辑](../../src/interaction/ModelConfigModal.ts#L510) · [跳转按钮](../../src/interaction/components/ExecutionView.tsx#L152) · [宿主提示](../../src/interaction/settingsHelp.ts#L9) · [系统对话框](../../src/interaction/externalReferencePicker.ts#L42) |

**待人工确认。** 将视图在主窗口与弹出窗口间双向拖动，再分别展开历史、后台任务、模型、指标和选区工具条。现有实现多在效果建立时从所属元素取文档或窗口并绑定监听；生产界面源码未找到显式注册元素迁移回调。宿主类型声明提供该回调，返回解绑函数，其声明旁未标注最低版本。已展开的界面迁移时，旧文档监听是否及时重建、焦点恢复和定位是否正确，需要在 Obsidian 中观察。[监听](../../src/interaction/components/MetricPopover.tsx#L56) · [窗口测量](../../src/interaction/components/useComposerPopoverPosition.ts#L9)
