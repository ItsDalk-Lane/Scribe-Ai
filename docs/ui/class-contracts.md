# 类名的行为与测试依赖

阶段 0.6。此清单用于改类名或 DOM 结构前核对使用者。所有行号以重构前源码为基线。控件的完整外观索引见[控件盘点](control-inventory.md)和[样式索引](control-style-index.md)。

## 运行时读取

**机器验证。** 扫描 src 下全部 389 个 TS/TSX 文件，其中含 76 个测试文件。对插件代码沿语法树核对 DOM 查询、类名读写、JSX、宿主类名 API 和条件表达式，另核对测试中的选择器替身、正则及内嵌技能资源。下表有 33 个由生产逻辑读取的不同类名。位置列保留选择器、属性约束和调用方法，可直接检查改名、改层级或改元素类型的影响。

| 类名 | 行为用途 | 读取方式与位置 | 来源或写入处 |
| --- | --- | --- | --- |
| `internal-embed` | 宿主嵌入边界。链接处理、媒体扫描避开嵌入内部的特定节点；已有嵌入时监测宿主随后插入图片。 | `closest(.internal-embed)` [ChatMarkdown.tsx 32](../../src/interaction/components/ChatMarkdown.tsx#L32)、[81](../../src/interaction/components/ChatMarkdown.tsx#L81)<br>`closest(pre, a, button, .internal-embed)` [ChatMarkdown.tsx 42](../../src/interaction/components/ChatMarkdown.tsx#L42)<br>`` closest(`a, button, ${ignored}`) `` [renderChatMedia.ts 70](../../src/interaction/renderChatMedia.ts#L70)<br>`closest(ignored)` [renderChatMedia.ts 104](../../src/interaction/renderChatMedia.ts#L104)<br>`querySelector(.internal-embed)` [renderChatMedia.ts 166](../../src/interaction/renderChatMedia.ts#L166) | 宿主 DOM 或宿主 Markdown 渲染器。 |
| `internal-link` | 宿主 Markdown 的内部链接。查双链目标、修正失效链接、把点击送往工作区；可打开的内联笔记引用也写入此类。 | `querySelectorAll(a.internal-link[data-href])` [ChatMarkdown.tsx 30](../../src/interaction/components/ChatMarkdown.tsx#L30)<br>`closest(a.internal-link[data-href])` [ChatMarkdown.tsx 79](../../src/interaction/components/ChatMarkdown.tsx#L79) | 宿主 DOM 或宿主 Markdown 渲染器。[ChatMarkdown.tsx 46](../../src/interaction/components/ChatMarkdown.tsx#L46) |
| `is-drop-target` | MCP 行拖放结束时寻找并清除残留的投放标记。 | `querySelector(.is-drop-target)` [McpSettings.ts 151](../../src/interaction/McpSettings.ts#L151) | 插件标记。[McpSettings.ts 151](../../src/interaction/McpSettings.ts#L151)、[155](../../src/interaction/McpSettings.ts#L155)、[158](../../src/interaction/McpSettings.ts#L158)、[165](../../src/interaction/McpSettings.ts#L165) |
| `modal` | 技能详情向上重置滚动位置时，以宿主弹窗为遍历边界。 | `classList.contains('modal')` [skillDetails.tsx 164](../../src/interaction/skills/skillDetails.tsx#L164) | 宿主 DOM 或宿主 Markdown 渲染器。 |
| `modal-container` | 宿主 Modal 外壳，历史面板的外部点击关闭需跳过此区域。 | `closest(.modal-container)` [ChatNavigation.tsx 76](../../src/interaction/components/ChatNavigation.tsx#L76) | 宿主 DOM 或宿主 Markdown 渲染器。 |
| `scribe-app` | 审批按钮移除时找输入区回焦；多个弹层寻找自己的聊天根，计算尺寸、选择 portal 目标或检测悬停宽度。 | `closest(.scribe-app)` [ApprovalView.tsx 11](../../src/interaction/components/ApprovalView.tsx#L11) · [BackgroundShellJobs.tsx 278](../../src/interaction/components/BackgroundShellJobs.tsx#L278)、[294](../../src/interaction/components/BackgroundShellJobs.tsx#L294) · [ChatModelPicker.tsx 77](../../src/interaction/components/ChatModelPicker.tsx#L77) · [JumpNavigator.tsx 46](../../src/interaction/components/JumpNavigator.tsx#L46) · [MetricPopover.tsx 27](../../src/interaction/components/MetricPopover.tsx#L27) · [useComposerPopoverPosition.ts 11](../../src/interaction/components/useComposerPopoverPosition.ts#L11) | 插件标记。[App.tsx 1161](../../src/interaction/App.tsx#L1161) · [SideChatView.tsx 151](../../src/interaction/SideChatView.tsx#L151) · [SubagentView.tsx 69](../../src/interaction/SubagentView.tsx#L69) |
| `scribe-chat-media-link` | 事件委托读媒体链接标记；出错后移除该标记，允许恢复普通链接。 | `hasClass('scribe-chat-media-link')` [renderChatMedia.ts 113](../../src/interaction/renderChatMedia.ts#L113) | 插件标记。[renderChatMedia.ts 48](../../src/interaction/renderChatMedia.ts#L48)、[110](../../src/interaction/renderChatMedia.ts#L110) |
| `scribe-chat-provider-options` | 鼠标离开模型服务商行后，如焦点仍在子菜单内就保持展开。 | `closest(.scribe-chat-provider-options)` [ChatModelPicker.tsx 152](../../src/interaction/components/ChatModelPicker.tsx#L152) | 插件标记。[ChatModelPicker.tsx 164](../../src/interaction/components/ChatModelPicker.tsx#L164) |
| `scribe-chat-run` | 导航在正文直接子项中匹配任务 ID，聚焦并滚动到该轮。 | `querySelectorAll(:scope > .scribe-chat-run)` [ExecutionView.tsx 116](../../src/interaction/components/ExecutionView.tsx#L116) | 插件标记。[ChatTurn.tsx 326](../../src/interaction/components/ChatTurn.tsx#L326) |
| `scribe-chat-scroll` | 用正文滚动窗口判断指标触发器是否已经滚出，可结束显示。 | `closest(.scribe-chat-scroll)` [MetricPopover.tsx 63](../../src/interaction/components/MetricPopover.tsx#L63) | 插件标记。[ExecutionView.tsx 130](../../src/interaction/components/ExecutionView.tsx#L130) · [SubagentsPanel.tsx 79](../../src/interaction/components/SubagentsPanel.tsx#L79) |
| `scribe-chat-zoomable` | 媒体扫描去重和事件委托用同一标记。点击或键盘操作定位正确图片后打开预览。 | `matches(zoomable)` [renderChatMedia.ts 151](../../src/interaction/renderChatMedia.ts#L151)<br>`closest(zoomable)` [renderChatMedia.ts 180](../../src/interaction/renderChatMedia.ts#L180)<br>`querySelector(zoomable)` [renderChatMedia.ts 181](../../src/interaction/renderChatMedia.ts#L181) | 插件标记。[GeneratedMedia.tsx 65](../../src/interaction/components/GeneratedMedia.tsx#L65) · [renderChatMedia.ts 152](../../src/interaction/renderChatMedia.ts#L152) |
| `scribe-compose-form` | 聊天模型菜单额外观察输入表单尺寸。 | `closest(.scribe-compose-form)` [ChatModelPicker.tsx 102](../../src/interaction/components/ChatModelPicker.tsx#L102) | 插件标记。[TaskInput.tsx 265](../../src/interaction/components/TaskInput.tsx#L265) |
| `scribe-composer-capsules` | 区分底部状态胶囊和时间线中的指标，决定可用上边界。 | `closest(.scribe-composer-capsules)` [MetricPopover.tsx 61](../../src/interaction/components/MetricPopover.tsx#L61) | 插件标记。[App.tsx 1190](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/App.tsx#L1190) |
| `scribe-composer-context` | 上下文指标从按钮末端对齐，并使用自己的上边界。 | `closest(.scribe-composer-context)` [MetricPopover.tsx 62](../../src/interaction/components/MetricPopover.tsx#L62) | 插件标记。[TaskInput.tsx 377](../../src/interaction/components/TaskInput.tsx#L377) |
| `scribe-context-chip-remove` | 移除附件后寻找相邻、未禁用的移除按钮回焦。 | `querySelector(.scribe-context-chip-remove:not(:disabled))` [ContextPicker.tsx 81](../../src/interaction/components/ContextPicker.tsx#L81) | 插件标记。[ContextPicker.tsx 55](../../src/interaction/components/ContextPicker.tsx#L55)、[74](../../src/interaction/components/ContextPicker.tsx#L74) |
| `scribe-hidden` | 模型参数编辑器读此标记决定打开/关闭，以及是否响应 Enter/Esc。 | `hasClass('scribe-hidden')` [ModelConfigModal.ts 558](../../src/interaction/ModelConfigModal.ts#L558)、[562](../../src/interaction/ModelConfigModal.ts#L562) | 插件标记。[ModelConfigModal.ts 295](../../src/interaction/ModelConfigModal.ts#L295)、[296](../../src/interaction/ModelConfigModal.ts#L296)、[298](../../src/interaction/ModelConfigModal.ts#L298)、[343](../../src/interaction/ModelConfigModal.ts#L343)、[354](../../src/interaction/ModelConfigModal.ts#L354)、[408](../../src/interaction/ModelConfigModal.ts#L408)、[415](../../src/interaction/ModelConfigModal.ts#L415)、[510](../../src/interaction/ModelConfigModal.ts#L510)、[519](../../src/interaction/ModelConfigModal.ts#L519) · [ProviderConfigModal.ts 306](../../src/interaction/ProviderConfigModal.ts#L306)、[449](../../src/interaction/ProviderConfigModal.ts#L449)、[530](../../src/interaction/ProviderConfigModal.ts#L530)、[671](../../src/interaction/ProviderConfigModal.ts#L671)、[694](../../src/interaction/ProviderConfigModal.ts#L694)、[724](../../src/interaction/ProviderConfigModal.ts#L724) · [credentialLink.ts 27](../../src/interaction/credentialLink.ts#L27)、[28](../../src/interaction/credentialLink.ts#L28) · [modelConfigFields.ts 52](../../src/interaction/modelConfigFields.ts#L52)、[62](../../src/interaction/modelConfigFields.ts#L62) |
| `scribe-history-panel` | 聊天内关闭删除/归档确认后，从触发元素寻找还可接收焦点的历史面板。 | `closest(.scribe-history-panel)` [App.tsx 395](../../src/interaction/App.tsx#L395) | 插件标记。[ChatNavigation.tsx 104](../../src/interaction/components/ChatNavigation.tsx#L104) |
| `scribe-input` | 审批结束时找回焦点；输入组件还用字符串 includes 判断是否启用技能标签叠层及相关编辑行为。后者是子串检查，排队编辑器传自己的类。 | `querySelector(textarea.scribe-input)` [ApprovalView.tsx 17](../../src/interaction/components/ApprovalView.tsx#L17)<br>`className.includes('scribe-input')` [SkillTextArea.tsx 80](../../src/interaction/components/SkillTextArea.tsx#L80) | 插件标记。[TaskInput.tsx 293](../../src/interaction/components/TaskInput.tsx#L293) |
| `scribe-job-count` | 后台任务指示器按实际文字溢出更新提示。 | `querySelector(.scribe-job-count)` [BackgroundShellJobs.tsx 524](../../src/interaction/components/BackgroundShellJobs.tsx#L524) | 插件标记。[BackgroundShellJobs.tsx 541](../../src/interaction/components/BackgroundShellJobs.tsx#L541) |
| `scribe-metric-label` | 固定指标关闭后，先判断同根内是否已有另一展开指标，再决定回焦。 | `querySelector(.scribe-metric-label[aria-expanded="true"])` [MetricPopover.tsx 39](../../src/interaction/components/MetricPopover.tsx#L39) | 插件标记。[MetricPopover.tsx 129](../../src/interaction/components/MetricPopover.tsx#L129) |
| `scribe-model-panel-capabilities` | 模型设置卡刷新能力徽标前移除旧节点。 | `querySelector(.scribe-model-panel-capabilities)` [ModelSettings.ts 211](../../src/interaction/ModelSettings.ts#L211) | 插件标记。[modelCapabilityIcons.ts 61](../../src/interaction/modelCapabilityIcons.ts#L61) |
| `scribe-queue-file-name` | 排队资料文件名被截断时提供完整提示。 | `querySelector(.scribe-queue-file-name)` [QueuedMessages.tsx 86](../../src/interaction/components/QueuedMessages.tsx#L86) | 插件标记。[QueuedMessages.tsx 88](../../src/interaction/components/QueuedMessages.tsx#L88) |
| `scribe-setting-help` | 防止重复创建图标，更新 tooltip 或在说明清空时移除。 | `querySelector(:scope > .scribe-setting-help)` [settingsHelp.ts 19](../../src/interaction/settingsHelp.ts#L19) | 插件标记。[settingsHelp.ts 7](../../src/interaction/settingsHelp.ts#L7) · [skillDetails.tsx 85](../../src/interaction/skills/skillDetails.tsx#L85) · [skillUi.tsx 193](../../src/interaction/skills/skillUi.tsx#L193) |
| `scribe-subagents-panel` | 主聊天组合快捷键避让子助手列表及其后代。 | `closest(select, [role="dialog"], .scribe-subagents-panel)` [App.tsx 1164](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/App.tsx#L1164) | 插件标记。[SubagentsPanel.tsx 229](../../src/interaction/components/SubagentsPanel.tsx#L229) |
| `scribe-task-input` | 指标弹层以输入区上边界计算可用空间并订阅尺寸。 | `querySelector(.scribe-task-input)` [MetricPopover.tsx 60](../../src/interaction/components/MetricPopover.tsx#L60) | 插件标记。[TaskInput.tsx 264](../../src/interaction/components/TaskInput.tsx#L264) |
| `scribe-thinking-chip` | 重绘思考等级时定位并移除旧标签。 | `querySelectorAll(.scribe-thinking-chip)` [ModelConfigModal.ts 537](../../src/interaction/ModelConfigModal.ts#L537) | 插件标记。[ModelConfigModal.ts 540](../../src/interaction/ModelConfigModal.ts#L540) |
| `scribe-turn-marker` | 定位已预览轮次，以标记实际矩形放置预览卡；Esc 回焦该标记。 | `querySelector([data-previewed] > .scribe-turn-marker)` [JumpNavigator.tsx 75](../../src/interaction/components/JumpNavigator.tsx#L75)、[121](../../src/interaction/components/JumpNavigator.tsx#L121) | 插件标记。[JumpNavigator.tsx 133](../../src/interaction/components/JumpNavigator.tsx#L133) |
| `setting-item` | 宿主设置行，监测内容变化后遍历现有与新增行，同步说明提示。 | `querySelectorAll(.setting-item)` [settingsHelp.ts 31](../../src/interaction/settingsHelp.ts#L31) | 宿主 DOM 或宿主 Markdown 渲染器。 |
| `setting-item-description` | 从宿主说明取最新文案同步给图标。 | `querySelector(:scope > .setting-item-description)` [settingsHelp.ts 18](../../src/interaction/settingsHelp.ts#L18) | 宿主 DOM 或宿主 Markdown 渲染器。[TaskInput.tsx 334](../../src/interaction/components/TaskInput.tsx#L334)、[335](../../src/interaction/components/TaskInput.tsx#L335) |
| `setting-item-info` | 宿主设置行的直接信息区。 | `querySelector(:scope > .setting-item-info)` [settingsHelp.ts 15](../../src/interaction/settingsHelp.ts#L15) | 宿主 DOM 或宿主 Markdown 渲染器。 |
| `setting-item-name` | 在标题的直接子级查找或创建帮助图标。 | `querySelector(:scope > .setting-item-name)` [settingsHelp.ts 16](../../src/interaction/settingsHelp.ts#L16) | 宿主 DOM 或宿主 Markdown 渲染器。 |
| `status-bar` | 宿主状态栏。观测其显隐并调整当前窗口聊天的底部空间。 | `querySelector(.status-bar)` [chatStatusBarSpace.ts 2](../../src/interaction/components/chatStatusBarSpace.ts#L2) | 宿主 DOM 或宿主 Markdown 渲染器。 |
| `view-header` | 宿主视图标题栏，历史面板的 portal 目标。 | `closest(.view-header)` [ChatNavigation.tsx 49](../../src/interaction/components/ChatNavigation.tsx#L49) | 宿主 DOM 或宿主 Markdown 渲染器。 |

**读代码推断。** 媒体的 ignored 常量包括 .internal-embed，zoomable 为 img.scribe-chat-zoomable；表中同时保留定义位置和动态调用表达式。[renderChatMedia.ts L9](../../src/interaction/renderChatMedia.ts#L9) · [renderChatMedia.ts L10](../../src/interaction/renderChatMedia.ts#L10)

## 状态写入和命令式类名 API

**机器验证。** 下表包括生产代码所有 classList、宿主 addClass、removeClass、toggleClass、setClass、直接赋值 className 的写位置。前表已列 hasClass 和 classList.contains 的读位置。相同参数和含义按来源合并。写入状态即使只有 CSS 消费，也需要替代显示效果；标为行为或测试使用的行还需要保留对应读取机制。

| 写入方法 | 参数或赋值表达式 | 用途 | 全部位置 |
| --- | --- | --- | --- |
| `addClass` | `'is-active'` | 状态/标记写入 | [ModelSettings.ts 280](../../src/interaction/ModelSettings.ts#L280) |
| `addClass` | `'is-drop-target'` | 状态/标记写入、生产逻辑读取 | [McpSettings.ts 155](../../src/interaction/McpSettings.ts#L155) |
| `addClass` | `'scribe-add-provider-modal'` | 添加外观或容器样式 | [ModelSettings.ts 264](../../src/interaction/ModelSettings.ts#L264) |
| `addClass` | `'scribe-chat-media-link'` | 状态/标记写入、生产逻辑读取 | [renderChatMedia.ts 110](../../src/interaction/renderChatMedia.ts#L110) |
| `addClass` | `'scribe-chat-player'` | 添加外观或容器样式 | [renderChatMedia.ts 32](../../src/interaction/renderChatMedia.ts#L32) |
| `addClass` | `'scribe-chat-zoomable'` | 状态/标记写入、生产逻辑读取 | [renderChatMedia.ts 152](../../src/interaction/renderChatMedia.ts#L152) |
| `addClass` | `'scribe-configure-modal'` | 添加外观或容器样式 | [ProviderConfigModal.ts 151](../../src/interaction/ProviderConfigModal.ts#L151) |
| `addClass` | `'scribe-data-path'` | 添加外观或容器样式 | [dataDirectorySettings.ts 70](../../src/interaction/dataDirectorySettings.ts#L70) |
| `addClass` | `'scribe-dialog-content'` | 添加外观或容器样式 | [ModelConfigModal.ts 153](../../src/interaction/ModelConfigModal.ts#L153) · [ModelSettings.ts 265](../../src/interaction/ModelSettings.ts#L265) · [ProviderConfigModal.ts 152](../../src/interaction/ProviderConfigModal.ts#L152) |
| `addClass` | `'scribe-goal-modal'` | 添加外观或容器样式 | [useChatGoal.tsx 80](../../src/interaction/useChatGoal.tsx#L80) |
| `addClass` | `'scribe-image-preview-modal'` | 添加外观或容器样式 | [imagePreview.ts 9](../../src/interaction/imagePreview.ts#L9) |
| `addClass` | `'scribe-instructions-modal'` | 添加外观或容器样式 | [WritingRulesSettings.ts 31](../../src/interaction/WritingRulesSettings.ts#L31) |
| `addClass` | `'scribe-instructions-overlay'` | 添加外观或容器样式 | [WritingRulesSettings.ts 30](../../src/interaction/WritingRulesSettings.ts#L30) |
| `addClass` | `'scribe-mcp-modal'` | 添加外观或容器样式 | [McpSettingsEditor.ts 18](../../src/interaction/McpSettingsEditor.ts#L18) |
| `addClass` | `'scribe-mcp-modal', 'scribe-mcp-import'` | 添加外观或容器样式 | [McpSettings.ts 194](../../src/interaction/McpSettings.ts#L194) |
| `addClass` | `'scribe-mcp-panel'` | 添加外观或容器样式 | [McpSettings.ts 16](../../src/interaction/McpSettings.ts#L16) |
| `addClass` | `'scribe-model-config-modal'` | 添加外观或容器样式 | [ModelConfigModal.ts 152](../../src/interaction/ModelConfigModal.ts#L152) |
| `addClass` | `'scribe-models-panel'` | 添加外观或容器样式 | [ModelSettings.ts 41](../../src/interaction/ModelSettings.ts#L41) |
| `addClass` | `'scribe-number-control'` | 添加外观或容器样式 | [ModelConfigModal.ts 580](../../src/interaction/ModelConfigModal.ts#L580) |
| `addClass` | `'scribe-resume-modal'` | 添加外观或容器样式 | [ResumeConfirmModal.ts 18](../../src/interaction/ResumeConfirmModal.ts#L18) |
| `addClass` | `'scribe-role-modal'` | 添加外观或容器样式 | [SubagentSettings.ts 106](../../src/interaction/SubagentSettings.ts#L106) |
| `addClass` | `'scribe-settings-host'` | 测试读取 | [SettingsTab.ts 61](../../src/interaction/SettingsTab.ts#L61) |
| `addClass` | `'scribe-skill-modal'` | 添加外观或容器样式 | [dialog.tsx 24](../../src/interaction/skills/dialog.tsx#L24) |
| `classList.add` | `'has-thumbnail'` | 状态/标记写入 | [PastedImageThumbnail.tsx 9](../../src/interaction/components/PastedImageThumbnail.tsx#L9) |
| `classList.remove` | `'has-thumbnail'` | 状态/标记写入 | [PastedImageThumbnail.tsx 10](../../src/interaction/components/PastedImageThumbnail.tsx#L10) |
| `classList.toggle` | `'is-open', currentTarget.open` | 状态/标记写入 | [ChatTurn.tsx 32](../../src/interaction/components/ChatTurn.tsx#L32) · [ContextPicker.tsx 50](../../src/interaction/components/ContextPicker.tsx#L50) |
| `className =` | `'external-link'` | 宿主外链样式 | [renderChatMedia.ts 78](../../src/interaction/renderChatMedia.ts#L78) |
| `className =` | `'scribe-chat-media-error'` | 添加外观或容器样式 | [renderChatMedia.ts 43](../../src/interaction/renderChatMedia.ts#L43)、[141](../../src/interaction/renderChatMedia.ts#L141) |
| `className =` | `'scribe-connection-status is-error'` | 状态/标记写入 | [ModelConfigModal.ts 688](../../src/interaction/ModelConfigModal.ts#L688) |
| `className =` | `'scribe-connection-status is-success'` | 状态/标记写入 | [ModelConfigModal.ts 684](../../src/interaction/ModelConfigModal.ts#L684) |
| `className =` | `chatModel ? 'scribe-connection-status' : 'scribe-connection-status scribe-hidden'` | 状态/标记写入、生产逻辑读取、测试读取 | [ModelConfigModal.ts 343](../../src/interaction/ModelConfigModal.ts#L343) |
| `removeClass` | `'is-drop-target'` | 状态/标记写入、生产逻辑读取 | [McpSettings.ts 151](../../src/interaction/McpSettings.ts#L151)、[158](../../src/interaction/McpSettings.ts#L158)、[165](../../src/interaction/McpSettings.ts#L165) |
| `removeClass` | `'scribe-chat-media-link'` | 状态/标记写入、生产逻辑读取 | [renderChatMedia.ts 48](../../src/interaction/renderChatMedia.ts#L48) |
| `setClass` | `'mod-cta'` | 添加外观或容器样式 | [ResumeConfirmModal.ts 55](../../src/interaction/ResumeConfirmModal.ts#L55) |
| `setClass` | `'mod-warning'` | 添加外观或容器样式 | [ConfirmModal.ts 29](../../src/interaction/ConfirmModal.ts#L29) · [ProviderConfigModal.ts 396](../../src/interaction/ProviderConfigModal.ts#L396) · [dataDirectorySettings.ts 101](../../src/interaction/dataDirectorySettings.ts#L101) |
| `setClass` | `'scribe-danger-icon'` | 添加外观或容器样式 | [ModelSettings.ts 149](../../src/interaction/ModelSettings.ts#L149)、[175](../../src/interaction/ModelSettings.ts#L175) |
| `setClass` | `'scribe-icon-button'` | 添加外观或容器样式 | [ModelSettings.ts 139](../../src/interaction/ModelSettings.ts#L139)、[148](../../src/interaction/ModelSettings.ts#L148)、[166](../../src/interaction/ModelSettings.ts#L166)、[174](../../src/interaction/ModelSettings.ts#L174) · [ProviderConfigModal.ts 605](../../src/interaction/ProviderConfigModal.ts#L605) |
| `setClass` | `'scribe-instructions-back'` | 添加外观或容器样式 | [WritingRulesSettings.ts 37](../../src/interaction/WritingRulesSettings.ts#L37) |
| `setClass` | `'scribe-model-fetch'` | 测试读取 | [ProviderConfigModal.ts 575](../../src/interaction/ProviderConfigModal.ts#L575) |
| `toggleClass` | `'has-skill-warning', count > 0` | 状态/标记写入 | [SettingsTab.ts 252](../../src/interaction/SettingsTab.ts#L252) |
| `toggleClass` | `'is-active', entry.id === tab.id` | 状态/标记写入 | [ModelSettings.ts 288](../../src/interaction/ModelSettings.ts#L288) |
| `toggleClass` | `'is-active', selected` | 状态/标记写入 | [SettingsTab.ts 286](../../src/interaction/SettingsTab.ts#L286) |
| `toggleClass` | `'is-linked', linked` | 状态/标记写入 | [credentialLink.ts 26](../../src/interaction/credentialLink.ts#L26) · [mcpServerForm.ts 45](../../src/interaction/mcpServerForm.ts#L45) |
| `toggleClass` | `'is-open', isOpen` | 状态/标记写入 | [ModelSettings.ts 154](../../src/interaction/ModelSettings.ts#L154) |
| `toggleClass` | `'is-open', nowOpen` | 状态/标记写入 | [ModelSettings.ts 225](../../src/interaction/ModelSettings.ts#L225) |
| `toggleClass` | `'is-selected', selected` | 状态/标记写入 | [ModelConfigModal.ts 488](../../src/interaction/ModelConfigModal.ts#L488) |
| `toggleClass` | `'is-selected', this.caps.structuredOutput` | 状态/标记写入 | [ModelConfigModal.ts 319](../../src/interaction/ModelConfigModal.ts#L319) |
| `toggleClass` | `'is-selected', this.caps[item.key]` | 状态/标记写入 | [ModelConfigModal.ts 396](../../src/interaction/ModelConfigModal.ts#L396)、[406](../../src/interaction/ModelConfigModal.ts#L406) |
| `toggleClass` | `'is-selected', this.draftType === type` | 状态/标记写入 | [ModelConfigModal.ts 446](../../src/interaction/ModelConfigModal.ts#L446) |
| `toggleClass` | `'is-source', this.showingSource` | 状态/标记写入 | [WritingRulesSettings.ts 165](../../src/interaction/WritingRulesSettings.ts#L165) |
| `toggleClass` | `'scribe-hidden', !activeType` | 状态/标记写入、生产逻辑读取、测试读取 | [ProviderConfigModal.ts 694](../../src/interaction/ProviderConfigModal.ts#L694) |
| `toggleClass` | `'scribe-hidden', !chatModel` | 状态/标记写入、生产逻辑读取、测试读取 | [ModelConfigModal.ts 295](../../src/interaction/ModelConfigModal.ts#L295)、[296](../../src/interaction/ModelConfigModal.ts#L296) |
| `toggleClass` | `'scribe-hidden', !connection.issue` | 状态/标记写入、生产逻辑读取、测试读取 | [ModelConfigModal.ts 354](../../src/interaction/ModelConfigModal.ts#L354) |
| `toggleClass` | `'scribe-hidden', !empty` | 状态/标记写入、生产逻辑读取、测试读取 | [ProviderConfigModal.ts 306](../../src/interaction/ProviderConfigModal.ts#L306) |
| `toggleClass` | `'scribe-hidden', !isCustom` | 状态/标记写入、生产逻辑读取、测试读取 | [modelConfigFields.ts 52](../../src/interaction/modelConfigFields.ts#L52) |
| `toggleClass` | `'scribe-hidden', !linked` | 状态/标记写入、生产逻辑读取、测试读取 | [credentialLink.ts 27](../../src/interaction/credentialLink.ts#L27)、[28](../../src/interaction/credentialLink.ts#L28) |
| `toggleClass` | `'scribe-hidden', !open` | 状态/标记写入、生产逻辑读取、测试读取 | [ModelConfigModal.ts 519](../../src/interaction/ModelConfigModal.ts#L519) · [ProviderConfigModal.ts 449](../../src/interaction/ProviderConfigModal.ts#L449) |
| `toggleClass` | `'scribe-hidden', !panelStatus` | 状态/标记写入、生产逻辑读取、测试读取 | [ProviderConfigModal.ts 671](../../src/interaction/ProviderConfigModal.ts#L671) |
| `toggleClass` | `'scribe-hidden', !size \|\| Boolean(preset)` | 状态/标记写入、生产逻辑读取、测试读取 | [modelConfigFields.ts 62](../../src/interaction/modelConfigFields.ts#L62) |
| `toggleClass` | `'scribe-hidden', !this.caps.reasoning` | 状态/标记写入、生产逻辑读取、测试读取 | [ModelConfigModal.ts 408](../../src/interaction/ModelConfigModal.ts#L408)、[415](../../src/interaction/ModelConfigModal.ts#L415) |
| `toggleClass` | `'scribe-hidden', !this.panelOpen` | 状态/标记写入、生产逻辑读取、测试读取 | [ProviderConfigModal.ts 530](../../src/interaction/ProviderConfigModal.ts#L530) |
| `toggleClass` | `'scribe-hidden', true` | 状态/标记写入、生产逻辑读取、测试读取 | [ModelConfigModal.ts 298](../../src/interaction/ModelConfigModal.ts#L298) |
| `toggleClass` | `'scribe-hidden', visible.length > 0 \|\| this.fetchRequest !== null \|\| Boolean(this.catalogMessage && !catalog)` | 状态/标记写入、生产逻辑读取、测试读取 | [ProviderConfigModal.ts 724](../../src/interaction/ProviderConfigModal.ts#L724) |

## 动态类名与向下传递

**读代码推断。** 条件不仅出现在切换 API，也出现在 JSX、模板字符串与 DOM 创建参数中。相同表达式的固定与可选部分须一并搜索。

| 写入位置 | 保留的表达式 | 取值来源与含义 |
| --- | --- | --- |
| [ModelConfigModal.ts L343](../../src/interaction/ModelConfigModal.ts#L343) | `chatModel ? 'scribe-connection-status' : 'scribe-connection-status scribe-hidden'` | 模型是否支持聊天决定连接状态区域的可见性。 |
| [ModelSettings.ts L117](../../src/interaction/ModelSettings.ts#L117) | `` `scribe-provider-status ${hasCredential ? 'is-ready' : 'is-missing'}` `` | 服务商凭据可用状态。 |
| [ProviderConfigModal.ts L706](../../src/interaction/ProviderConfigModal.ts#L706) | `['scribe-choice-button', ...(selected ? ['is-selected'] : [])].join(' ')` | 当前选中的模型类型标签。 |
| [ActivityDisclosure.tsx L32](../../src/interaction/components/ActivityDisclosure.tsx#L32) | `` `scribe-activity-disclosure ${className}` `` | 父调用点传入 scribe-tool-group、scribe-tool-card、scribe-tool-card scribe-skill-activity 或 scribe-thinking-card。[ToolActivityRow.tsx L55](../../src/interaction/components/ToolActivityRow.tsx#L55) · [ToolActivityRow.tsx L88](../../src/interaction/components/ToolActivityRow.tsx#L88) · [SkillActivityRow.tsx L67](../../src/interaction/components/SkillActivityRow.tsx#L67) · [ChatTurn.tsx L286](../../src/interaction/components/ChatTurn.tsx#L286) |
| [ApprovalView.tsx L58](../../src/interaction/components/ApprovalView.tsx#L58) | `shell ? 'mod-warning' : 'mod-cta'` | 命令审批与其他审批分别使用宿主警告和主要操作外观。 |
| [BackgroundShellJobs.tsx L158](../../src/interaction/components/BackgroundShellJobs.tsx#L158) | `` `scribe-job-row${live ? ' is-live' : ' is-settled'}` `` | 运行、已结束、停止确认/失败及列表折叠状态，由组件数据派生。 |
| [BackgroundShellJobs.tsx L169](../../src/interaction/components/BackgroundShellJobs.tsx#L169) | `` `scribe-job-row-line${live ? ' is-live' : ''}` `` | 运行、已结束、停止确认/失败及列表折叠状态，由组件数据派生。 |
| [BackgroundShellJobs.tsx L174](../../src/interaction/components/BackgroundShellJobs.tsx#L174) | `` `scribe-job-stop${kill.state === 'armed' ? ' is-armed' : ''}${kill.state === 'failed' ? ' is-failed' : ''}` `` | 运行、已结束、停止确认/失败及列表折叠状态，由组件数据派生。 |
| [BackgroundShellJobs.tsx L596](../../src/interaction/components/BackgroundShellJobs.tsx#L596) | `` `scribe-job-section-chevron${settledExpanded ? ' is-open' : ''}` `` | 运行、已结束、停止确认/失败及列表折叠状态，由组件数据派生。 |
| [FileChanges.tsx L23](../../src/interaction/components/FileChanges.tsx#L23) | `` `scribe-approval-diff-row is-${row.kind}` `` | 差异行类型为 context / remove / add，分别产生 is-context、is-remove、is-add。[approvalDiff.ts L4](../../src/interaction/approvalDiff.ts#L4) |
| [ToolActivityRow.tsx L151](../../src/interaction/components/ToolActivityRow.tsx#L151) | `command ? 'scribe-chat-pre scribe-tool-command' : 'scribe-chat-pre'` | 命令内容额外使用命令输出外观。 |
| [mcpServerForm.ts L7](../../src/interaction/mcpServerForm.ts#L7) | `` `scribe-mcp-field${wide ? ' is-wide' : ''}` `` | 调用者选择是否跨列。 |
| [mcpSettingsControls.ts L30](../../src/interaction/mcpSettingsControls.ts#L30) | `cls` | 按钮工厂的第三个参数，缺省为空。当前非空调用为 scribe-icon-text-button、scribe-mcp-tool-name、mod-warning、mod-cta。[McpSettings.ts L20](../../src/interaction/McpSettings.ts#L20) · [McpSettings.ts L204](../../src/interaction/McpSettings.ts#L204) · [McpSettingsEditor.ts L95](../../src/interaction/McpSettingsEditor.ts#L95) · [McpSettingsEditor.ts L170](../../src/interaction/McpSettingsEditor.ts#L170) · [McpSettingsEditor.ts L180](../../src/interaction/McpSettingsEditor.ts#L180) · [mcpServerForm.ts L80](../../src/interaction/mcpServerForm.ts#L80) |
| [modelConfigFields.ts L30](../../src/interaction/modelConfigFields.ts#L30) | `stacked ? 'scribe-form-field is-stacked' : 'scribe-form-field'` | 由字段布局参数决定是否纵向堆叠。 |
| [skillDetails.tsx L111](../../src/interaction/skills/skillDetails.tsx#L111) | `item.ready ? 'is-ready' : 'is-missing'` | 依赖检查结果显示就绪或缺失。 |

另外，技能文本输入把接收的属性展开到原生 textarea。字段是否传 scribe-input 会同时决定标签叠层、光标和删除处理，普通聊天和排队编辑分别核对。[SkillTextArea.tsx L80](../../src/interaction/components/SkillTextArea.tsx#L80) · [SkillTextArea.tsx L227](../../src/interaction/components/SkillTextArea.tsx#L227) · [TaskInput.tsx L293](../../src/interaction/components/TaskInput.tsx#L293) · [QueuedMessages.tsx L201](../../src/interaction/components/QueuedMessages.tsx#L201)

## 测试中的类名契约

**机器验证。** 以下测试通过类名定位节点、检查状态，或对生成 HTML 的文字进行匹配。等号、子串与正则的匹配范围不同。

| 类名／匹配式 | 类型 | 依赖 | 测试位置 |
| --- | --- | --- | --- |
| `.status-bar` | 宿主查找 | 查询替身仅对这个精确选择器交付状态栏，用于核对聊天底部留白。 | [chatStatusBarSpace.test.ts 25](../../src/interaction/tests/chatStatusBarSpace.test.ts#L25) |
| `:scope > .setting-item-name` | 部分匹配 | 替身按 endsWith('name') 区分标题和说明；未对 .setting-item 等其他选择器逐字断言。 | [settingsHelp.test.ts 21](../../src/interaction/tests/settingsHelp.test.ts#L21)、[22](../../src/interaction/tests/settingsHelp.test.ts#L22)、[23](../../src/interaction/tests/settingsHelp.test.ts#L23)、[24](../../src/interaction/tests/settingsHelp.test.ts#L24) |
| `scribe-settings-native / scribe-settings-host` | 精确相等 | 分别检查宿主设置分组描述及设置行容器的完整类字符串。 | [settingsTab.test.ts 130](../../src/interaction/tests/settingsTab.test.ts#L130)、[142](../../src/interaction/tests/settingsTab.test.ts#L142) |
| `scribe-model-panel-capabilities` | 精确相等 | 能力图标父容器传入的 cls 字符串必须相等。 | [modelCapabilityIcons.test.ts 46](../../src/interaction/tests/modelCapabilityIcons.test.ts#L46) |
| `/\bscribe-hidden\b/u` | 状态正则 | 以单词边界断言模型连接测试按钮对相应模型是否隐藏。 | [modelConfigModal.test.ts 118](../../src/interaction/tests/modelConfigModal.test.ts#L118)、[140](../../src/interaction/tests/modelConfigModal.test.ts#L140)、[215](../../src/interaction/tests/modelConfigModal.test.ts#L215) |
| `scribe-models-header-actions` | 精确相等 | 以完整 className 取得已配置模型区动作栏。 | [providerModelPicker.test.ts 167](../../src/interaction/tests/providerModelPicker.test.ts#L167) |
| `scribe-model-trigger` | 相等及 token | 第一次查找用完整字符串，之后按空格拆开检查是否含该 token。 | [providerModelPicker.test.ts 176](../../src/interaction/tests/providerModelPicker.test.ts#L176)、[180](../../src/interaction/tests/providerModelPicker.test.ts#L180) |
| `scribe-model-panel / scribe-manual-model-row` | token 及相等 | 目录按 token 匹配；手填行是整个 className 精确相等。 | [providerModelPicker.test.ts 193](../../src/interaction/tests/providerModelPicker.test.ts#L193)、[194](../../src/interaction/tests/providerModelPicker.test.ts#L194) |
| `scribe-model-fetch-spinner / scribe-model-fetch` | token | 按空格拆分 className，定位忙碌指示器及获取按钮。 | [providerModelPicker.test.ts 232](../../src/interaction/tests/providerModelPicker.test.ts#L232)、[233](../../src/interaction/tests/providerModelPicker.test.ts#L233) |
| `secret-field` | 替身及精确相等 | 密钥组件替身创建输入框，再按完整 className 寻找。该名称来自测试替身。 | [providerModelPicker.test.ts 84](../../src/interaction/tests/providerModelPicker.test.ts#L84)、[229](../../src/interaction/tests/providerModelPicker.test.ts#L229) |
| `class="scribe-compose-action scribe-compose-primary" disabled` | 渲染 HTML 正反断言 | 正则依赖两个类的顺序、引号、与 disabled 紧邻。后续多次复用同一正则。 | [pdfComposer.test.tsx 33](../../src/interaction/tests/pdfComposer.test.tsx#L33)、[36](../../src/interaction/tests/pdfComposer.test.tsx#L36)、[41](../../src/interaction/tests/pdfComposer.test.tsx#L41)、[45](../../src/interaction/tests/pdfComposer.test.tsx#L45)、[49](../../src/interaction/tests/pdfComposer.test.tsx#L49) |
| `/scribe-generated-media/u` | HTML 子串正则 | 检查未被消息引用的生成媒体任务有渲染标记，匹配 HTML 中任意位置。 | [generatedVideoJobs.test.tsx 30](../../src/interaction/tests/generatedVideoJobs.test.tsx#L30) |

测试专用或由测试额外锁定的类可从下表追到生产者。

| 测试使用的类 | 生产者或替身 |
| --- | --- |
| `scribe-compose-action` | [ExecutionModePicker.tsx 61](../../src/interaction/components/ExecutionModePicker.tsx#L61) · [QueuedMessages.tsx 98](../../src/interaction/components/QueuedMessages.tsx#L98) · [TaskInput.tsx 339](../../src/interaction/components/TaskInput.tsx#L339)、[347](../../src/interaction/components/TaskInput.tsx#L347)、[361](../../src/interaction/components/TaskInput.tsx#L361)、[368](../../src/interaction/components/TaskInput.tsx#L368)、[370](../../src/interaction/components/TaskInput.tsx#L370)、[374](../../src/interaction/components/TaskInput.tsx#L374)、[381](../../src/interaction/components/TaskInput.tsx#L381) |
| `scribe-compose-primary` | [TaskInput.tsx 381](../../src/interaction/components/TaskInput.tsx#L381) |
| `scribe-generated-media` | [GeneratedMedia.tsx 70](../../src/interaction/components/GeneratedMedia.tsx#L70) |
| `scribe-hidden` | [ModelConfigModal.ts 295](../../src/interaction/ModelConfigModal.ts#L295)、[296](../../src/interaction/ModelConfigModal.ts#L296)、[298](../../src/interaction/ModelConfigModal.ts#L298)、[343](../../src/interaction/ModelConfigModal.ts#L343)、[354](../../src/interaction/ModelConfigModal.ts#L354)、[408](../../src/interaction/ModelConfigModal.ts#L408)、[415](../../src/interaction/ModelConfigModal.ts#L415)、[510](../../src/interaction/ModelConfigModal.ts#L510)、[519](../../src/interaction/ModelConfigModal.ts#L519) · [ProviderConfigModal.ts 306](../../src/interaction/ProviderConfigModal.ts#L306)、[449](../../src/interaction/ProviderConfigModal.ts#L449)、[530](../../src/interaction/ProviderConfigModal.ts#L530)、[671](../../src/interaction/ProviderConfigModal.ts#L671)、[694](../../src/interaction/ProviderConfigModal.ts#L694)、[724](../../src/interaction/ProviderConfigModal.ts#L724) · [credentialLink.ts 27](../../src/interaction/credentialLink.ts#L27)、[28](../../src/interaction/credentialLink.ts#L28) · [modelConfigFields.ts 52](../../src/interaction/modelConfigFields.ts#L52)、[62](../../src/interaction/modelConfigFields.ts#L62) |
| `scribe-manual-model-row` | [ProviderConfigModal.ts 537](../../src/interaction/ProviderConfigModal.ts#L537) |
| `scribe-model-fetch` | [ProviderConfigModal.ts 575](../../src/interaction/ProviderConfigModal.ts#L575) |
| `scribe-model-fetch-spinner` | [ProviderConfigModal.ts 654](../../src/interaction/ProviderConfigModal.ts#L654) |
| `scribe-model-panel` | [ProviderConfigModal.ts 528](../../src/interaction/ProviderConfigModal.ts#L528) |
| `scribe-model-panel-capabilities` | [modelCapabilityIcons.ts 61](../../src/interaction/modelCapabilityIcons.ts#L61) |
| `scribe-model-trigger` | [ProviderConfigModal.ts 521](../../src/interaction/ProviderConfigModal.ts#L521) |
| `scribe-models-header-actions` | [ModelSettings.ts 66](../../src/interaction/ModelSettings.ts#L66) |
| `scribe-settings-host` | [SettingsTab.ts 61](../../src/interaction/SettingsTab.ts#L61) |
| `scribe-settings-native` | [SettingsTab.ts 70](../../src/interaction/SettingsTab.ts#L70) |
| `secret-field` | [providerModelPicker.test.ts L84](../../src/interaction/tests/providerModelPicker.test.ts#L84)（测试替身） |
| `status-bar` | Obsidian 状态栏，由宿主生成。 |

提供模拟 DOM 的测试另有动态参数 className / cls / name，传入值来自实际界面。在模型配置和服务商目录替身里，toggleClass 用空格拆成集合再合并；设置页替身写整串或忽略 toggleClass；目录替身的 querySelector 只解析标签及属性。属于测试设施，不能据此推定浏览器选择器支持范围。[modelConfigModal.test.ts L30](../../src/interaction/tests/modelConfigModal.test.ts#L30) · [providerModelPicker.test.ts L40](../../src/interaction/tests/providerModelPicker.test.ts#L40) · [providerModelPicker.test.ts L97](../../src/interaction/tests/providerModelPicker.test.ts#L97) · [settingsTab.test.ts L21](../../src/interaction/tests/settingsTab.test.ts#L21)

## 宿主外观与固定输出

宿主样式类中，setting-item 系列、internal-link 等还参与读取，见首表。下列为生产界面直接传入的宿主或宿主渲染类；其事件、状态判断依赖已在前表列明。

| 写出的宿主类 | 来源和位置 |
| --- | --- |
| `mod-cta` | [McpSettings.ts 204](../../src/interaction/McpSettings.ts#L204) · [McpSettingsEditor.ts 180](../../src/interaction/McpSettingsEditor.ts#L180) · [ResumeConfirmModal.ts 55](../../src/interaction/ResumeConfirmModal.ts#L55) · [ApprovalView.tsx 58](../../src/interaction/components/ApprovalView.tsx#L58) · [ChatPlanCard.tsx 44](../../src/interaction/components/ChatPlanCard.tsx#L44)、[49](../../src/interaction/components/ChatPlanCard.tsx#L49) · [SlashSuggestions.tsx 241](../../src/interaction/components/SlashSuggestions.tsx#L241)、[248](../../src/interaction/components/SlashSuggestions.tsx#L248) · [SubagentRequests.tsx 74](../../src/interaction/components/SubagentRequests.tsx#L74) · [SubagentsPanel.tsx 273](../../src/interaction/components/SubagentsPanel.tsx#L273) · [dialog.tsx 51](../../src/interaction/skills/dialog.tsx#L51)、[86](../../src/interaction/skills/dialog.tsx#L86) · [importDialogs.tsx 142](../../src/interaction/skills/importDialogs.tsx#L142)、[155](../../src/interaction/skills/importDialogs.tsx#L155)、[201](../../src/interaction/skills/importDialogs.tsx#L201)、[204](../../src/interaction/skills/importDialogs.tsx#L204) · [skillDetails.tsx 219](../../src/interaction/skills/skillDetails.tsx#L219) · [skillUi.tsx 174](../../src/interaction/skills/skillUi.tsx#L174) |
| `mod-warning` | [ConfirmModal.ts 29](../../src/interaction/ConfirmModal.ts#L29) · [McpSettingsEditor.ts 170](../../src/interaction/McpSettingsEditor.ts#L170) · [ProviderConfigModal.ts 396](../../src/interaction/ProviderConfigModal.ts#L396) · [ApprovalView.tsx 58](../../src/interaction/components/ApprovalView.tsx#L58) · [dataDirectorySettings.ts 101](../../src/interaction/dataDirectorySettings.ts#L101) |
| `clickable-icon` | [McpSettings.ts 131](../../src/interaction/McpSettings.ts#L131) · [dialog.tsx 14](../../src/interaction/skills/dialog.tsx#L14) |
| `markdown-rendered` | [ChatMarkdown.tsx 72](../../src/interaction/components/ChatMarkdown.tsx#L72) · [skillDetails.tsx 39](../../src/interaction/skills/skillDetails.tsx#L39) |
| `setting-item-description` | [TaskInput.tsx 334](../../src/interaction/components/TaskInput.tsx#L334)、[335](../../src/interaction/components/TaskInput.tsx#L335) |
| `internal-link` | [ChatMarkdown.tsx 46](../../src/interaction/components/ChatMarkdown.tsx#L46) |
| `external-link` | [renderChatMedia.ts 78](../../src/interaction/renderChatMedia.ts#L78) |
| `dropdown` | [mcpServerForm.ts 130](../../src/interaction/mcpServerForm.ts#L130) |
| `search-input-container` | [mcpSettingsControls.ts 47](../../src/interaction/mcpSettingsControls.ts#L47) |

另有 9 处调用宿主 setCta() 设定主要操作的外观。具体 CSS 类由宿主添加，业务代码不读取这些按钮的类名。[ContextPreferences.ts 17](../../src/interaction/ContextPreferences.ts#L17) · [ModelConfigModal.ts 472](../../src/interaction/ModelConfigModal.ts#L472) · [ProviderConfigModal.ts 391](../../src/interaction/ProviderConfigModal.ts#L391)、[399](../../src/interaction/ProviderConfigModal.ts#L399) · [SubagentSettings.ts 169](../../src/interaction/SubagentSettings.ts#L169) · [WritingRulesSettings.ts 51](../../src/interaction/WritingRulesSettings.ts#L51)、[90](../../src/interaction/WritingRulesSettings.ts#L90) · [oauthInteraction.ts 56](../../src/interaction/oauthInteraction.ts#L56) · [useChatGoal.tsx 65](../../src/interaction/useChatGoal.tsx#L65)

静态 JSX className 和 DOM 创建参数主要用于让 CSS 选择容器或控件。下面按文件列出未被前述生产及测试读取的固定样式名称；已列在状态/动态表中的条件名可在那里查看表达式。没有查找到非样式读取的类仍可能由插件 CSS 或宿主主题使用。

| 来源文件 | 固定输出的类与声明行 |
| --- | --- |
| [App.tsx 1170](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/App.tsx#L1170) | `scribe-chat-hero` 1170、`scribe-chat-icon` 1171、`scribe-chat-recents` 1279 |
| [ChatTabs.tsx 263](../../src/interaction/ChatTabs.tsx#L263) | `scribe-chat-loading` 263、`scribe-chat-tab-panel` 283、`scribe-chat-workspace` 263,277 |
| [ConfirmModal.ts 20](../../src/interaction/ConfirmModal.ts#L20) | `is-end` 27、`scribe-confirm-checkbox` 20、`scribe-modal-actions` 27 |
| [ContextPreferences.ts 84](../../src/interaction/ContextPreferences.ts#L84) | `scribe-settings-group` 84 |
| [McpSettings.ts 17](../../src/interaction/McpSettings.ts#L17) | `scribe-icon-text-icon` 21、`scribe-mcp-actions` 202、`scribe-mcp-announcement` 101、`scribe-mcp-code` 199、`scribe-mcp-description` 197,201、`scribe-mcp-empty` 124、`scribe-mcp-field` 198、`scribe-mcp-header` 18、`scribe-mcp-issue` 200、`scribe-mcp-list` 98、`scribe-mcp-loading` 19、`scribe-mcp-page` 17、`scribe-mcp-reorder` 131、`scribe-mcp-row` 129、`scribe-mcp-row-main` 169、`scribe-mcp-status-dot` 171、`scribe-mcp-threshold` 56、`scribe-mcp-toolbar` 79、`scribe-mcp-type` 88,175、`scribe-mcp-version` 174 |
| [McpSettingsEditor.ts 23](../../src/interaction/McpSettingsEditor.ts#L23) | `scribe-mcp-actions` 169、`scribe-mcp-auth` 42、`scribe-mcp-description` 130、`scribe-mcp-empty` 90、`scribe-mcp-fields` 60、`scribe-mcp-issue` 23,43、`scribe-mcp-list` 72、`scribe-mcp-modal-heading` 30、`scribe-mcp-status` 31、`scribe-mcp-status-dot` 32、`scribe-mcp-tool` 93、`scribe-mcp-tool-detail` 97、`scribe-mcp-tool-head` 94、`scribe-mcp-tool-switch` 34,113、`scribe-mcp-toolbar` 52、`scribe-mcp-tools` 67 |
| [ModelConfigModal.ts 215](../../src/interaction/ModelConfigModal.ts#L215) | `scribe-choice-button` 394,431,482、`scribe-choice-group` 279,387,477、`scribe-connection-status` 220、`scribe-custom-number` 583、`scribe-dialog-fields` 228,281、`scribe-dialog-heading` 216、`scribe-dialog-muted` 219,277,280,368,384,400、`scribe-dialog-scroll` 227、`scribe-dialog-title` 217、`scribe-full-input` 232,248、`scribe-input-modality` 431,482、`scribe-modal-action-group` 470、`scribe-model-config-body` 227、`scribe-model-config-footer` 469、`scribe-model-config-header` 215、`scribe-number-preset` 598、`scribe-number-presets` 581、`scribe-thinking-add` 506、`scribe-thinking-chips` 505,511、`scribe-thinking-editor` 510、`scribe-thinking-entry` 512 |
| [ModelSettings.ts 61](../../src/interaction/ModelSettings.ts#L61) | `scribe-add-provider-card` 331,367、`scribe-add-provider-detail` 339,376、`scribe-add-provider-grid` 292、`scribe-add-provider-label` 336,372、`scribe-add-provider-name` 337,373、`scribe-configured-model-name` 160、`scribe-configured-model-row` 158、`scribe-dialog-muted` 266、`scribe-icon-text-button` 68、`scribe-icon-text-icon` 69、`scribe-model-panel-summary` 159、`scribe-model-row-actions` 162、`scribe-models-empty` 78,198,293、`scribe-models-header` 61、`scribe-models-heading` 62、`scribe-models-title` 63、`scribe-provider-actions` 121、`scribe-provider-card` 98、`scribe-provider-categories` 271、`scribe-provider-category` 279、`scribe-provider-category-count` 282、`scribe-provider-chevron` 104、`scribe-provider-content` 152、`scribe-provider-header` 101、`scribe-provider-heading` 108、`scribe-provider-icon-tile` 106,334,370、`scribe-provider-list` 77、`scribe-provider-models` 152、`scribe-provider-plus` 340,381、`scribe-provider-search` 268、`scribe-provider-subline` 110、`scribe-provider-title` 109 |
| [ProviderConfigModal.ts 77](../../src/interaction/ProviderConfigModal.ts#L77) | `is-between` 395、`is-end` 389、`is-warn` 303、`scribe-dialog-fields` 284、`scribe-dialog-header` 182、`scribe-dialog-muted` 184,564、`scribe-dialog-scroll` 283、`scribe-dialog-title` 183、`scribe-field-note` 303、`scribe-form-control` 79、`scribe-form-field` 77、`scribe-full-input` 300,351,539、`scribe-modal-action-group` 397、`scribe-modal-actions` 389,395、`scribe-model-added-count` 588、`scribe-model-added-list` 579、`scribe-model-added-rows` 589、`scribe-model-added-title` 587、`scribe-model-bar` 518、`scribe-model-checklist` 566、`scribe-model-context` 599、`scribe-model-fetch-label` 653、`scribe-model-panel-meta` 601、`scribe-model-panel-name` 593,738、`scribe-model-panel-remove` 637,742、`scribe-model-panel-row` 591,727、`scribe-model-panel-summary` 592,737、`scribe-model-panel-title` 532、`scribe-model-picker` 519、`scribe-model-radio` 732、`scribe-model-trigger-icon` 524、`scribe-model-type-results` 565、`scribe-model-type-tabs` 563、`scribe-models-empty` 567,642、`scribe-provider-search` 534 |
| [ResumeConfirmModal.ts 28](../../src/interaction/ResumeConfirmModal.ts#L28) | `is-end` 53、`scribe-chat-content` 28、`scribe-chat-pre` 51、`scribe-modal-actions` 53、`scribe-resume-contents` 40 |
| [ServiceSettings.tsx 24](../../src/interaction/ServiceSettings.tsx#L24) | `scribe-search-advanced` 260、`scribe-service-settings` 25、`scribe-settings-description` 158,165,177、`scribe-settings-group` 73,121,173、`scribe-settings-panel` 63、`scribe-settings-subtabs` 46、`scribe-settings-tab` 55、`scribe-settings-tabs` 46 |
| [SettingsTab.ts 91](../../src/interaction/SettingsTab.ts#L91) | `scribe-settings-group` 172,212,231,242、`scribe-settings-group-title` 173,213、`scribe-settings-panel` 96,100,104,108,112,116,120,124、`scribe-settings-skills-panel` 112、`scribe-settings-tab` 130,135,140,145,150,155,160,165、`scribe-settings-tabs` 91 |
| [SideChatView.tsx 151](../../src/interaction/SideChatView.tsx#L151) | `scribe-side-chat` 151 |
| [SubagentSettings.ts 31](../../src/interaction/SubagentSettings.ts#L31) | `is-end` 167、`scribe-modal-actions` 167、`scribe-settings-group` 31,33、`scribe-settings-group-title` 32 |
| [SubagentView.tsx 64](../../src/interaction/SubagentView.tsx#L64) | `scribe-chat-error` 64、`scribe-subagent-sidebar` 69 |
| [WritingRulesSettings.ts 7](../../src/interaction/WritingRulesSettings.ts#L7) | `is-end` 85、`scribe-instructions-actions` 44、`scribe-instructions-body` 53、`scribe-instructions-error` 59、`scribe-instructions-heading` 36、`scribe-instructions-input` 55、`scribe-instructions-toolbar` 35、`scribe-modal-actions` 85、`scribe-settings-group` 7 |
| [ActivityDisclosure.tsx 33](../../src/interaction/components/ActivityDisclosure.tsx#L33) | `scribe-activity-body` 46、`scribe-activity-chevron` 42、`scribe-activity-expansion` 45、`scribe-activity-heading` 33、`scribe-activity-label` 38、`scribe-activity-toggle` 34 |
| [ApprovalView.tsx 35](../../src/interaction/components/ApprovalView.tsx#L35) | `scribe-approval-actions` 56、`scribe-approval-body` 41、`scribe-approval-view` 35、`scribe-approval-warning` 36、`scribe-chat-actions` 56、`scribe-chat-disclosure` 43,46,47,48,49、`scribe-chat-path` 45、`scribe-chat-pre` 53 |
| [BackgroundShellJobs.tsx 109](../../src/interaction/components/BackgroundShellJobs.tsx#L109) | `is-settled` 166、`is-static` 166、`scribe-job-activity` 537、`scribe-job-chevron-box` 112、`scribe-job-clear` 601、`scribe-job-control` 510、`scribe-job-copy` 194、`scribe-job-dot` 109、`scribe-job-duration` 118、`scribe-job-indicator` 539、`scribe-job-item` 168、`scribe-job-kind` 136,147、`scribe-job-label` 125、`scribe-job-main` 131、`scribe-job-menu` 548、`scribe-job-menu-body` 557、`scribe-job-notice` 186,556,628、`scribe-job-output` 199、`scribe-job-panel` 188、`scribe-job-primary` 132、`scribe-job-prompt` 191、`scribe-job-row` 166、`scribe-job-secondary` 135、`scribe-job-section` 558,589、`scribe-job-section-toggle` 592、`scribe-job-status` 126、`scribe-job-terminal` 189、`scribe-job-terminal-command` 190、`scribe-job-trigger` 518 |
| [ChatGoalStatus.tsx 23](../../src/interaction/components/ChatGoalStatus.tsx#L23) | `scribe-chat-error` 37、`scribe-chat-icon-button` 49,51,53,55、`scribe-goal-status` 38、`scribe-goal-status-actions` 48、`scribe-goal-status-chevron` 45、`scribe-goal-status-details` 59、`scribe-goal-status-icon` 42、`scribe-goal-status-objective` 44、`scribe-goal-status-row` 39、`scribe-goal-status-time` 23、`scribe-goal-status-toggle` 40 |
| [ChatIcon.tsx 8](../../src/interaction/components/ChatIcon.tsx#L8) | `scribe-chat-icon` 8 |
| [ChatMarkdown.tsx 72](../../src/interaction/components/ChatMarkdown.tsx#L72) | `scribe-answer-markdown` 112、`scribe-markdown-block` 72 |
| [ChatMetrics.tsx 95](../../src/interaction/components/ChatMetrics.tsx#L95) | `scribe-context-progress` 95 |
| [ChatModelPicker.tsx 30](../../src/interaction/components/ChatModelPicker.tsx#L30) | `scribe-chat-model-body` 175、`scribe-chat-model-options` 182、`scribe-chat-model-panel` 148、`scribe-chat-model-picker` 120、`scribe-chat-model-search` 176、`scribe-chat-provider-icon` 30、`scribe-chat-provider-row` 149、`scribe-chat-provider-trigger` 157、`scribe-compose-effort` 145、`scribe-compose-model` 131 |
| [ChatNavigation.tsx 23](../../src/interaction/components/ChatNavigation.tsx#L23) | `scribe-chat-icon-button` 112、`scribe-chat-loading` 119、`scribe-conversation-list` 23、`scribe-conversation-row` 26、`scribe-conversation-title` 29、`scribe-history-archive-entry` 116、`scribe-history-archive-header` 111 |
| [ChatPlanCard.tsx 27](../../src/interaction/components/ChatPlanCard.tsx#L27) | `scribe-modal-actions` 41、`scribe-task-card` 27、`scribe-task-card-plan` 30 |
| [ChatTabBar.tsx 149](../../src/interaction/components/ChatTabBar.tsx#L149) | `scribe-chat-tab-action` 196、`scribe-chat-tab-close` 189、`scribe-chat-tab-item` 155、`scribe-chat-tab-list` 150、`scribe-chat-tab-rename` 157、`scribe-chat-tab-select` 174、`scribe-chat-tab-strip` 149 |
| [ChatTaskProgress.tsx 19](../../src/interaction/components/ChatTaskProgress.tsx#L19) | `scribe-chat-task-count` 34、`scribe-chat-task-list` 36、`scribe-chat-task-mark` 19、`scribe-working-announcement` 33,39 |
| [ChatTurn.tsx 100](../../src/interaction/components/ChatTurn.tsx#L100) | `is-user` 100、`scribe-assistant-actions` 339,352、`scribe-assistant-turn` 329,349、`scribe-chat-message` 100、`scribe-chat-pre` 111,120、`scribe-chat-timeline` 260、`scribe-expand-message` 134、`scribe-message-action` 137,140,341,344,354、`scribe-message-actions` 136,339,352、`scribe-message-chip` 103,108,116,123、`scribe-message-context` 102、`scribe-message-selection` 107,115、`scribe-process-summary` 153、`scribe-reply-copy` 344,354、`scribe-subagent-report` 349、`scribe-thinking-card` 286、`scribe-thinking-live` 288、`scribe-thinking-preview` 290、`scribe-timeline-notice` 178、`scribe-turn-process` 152、`scribe-turn-thinking` 294、`scribe-user-actions` 136、`scribe-user-prompt` 130 |
| [CollaborationActivity.tsx 9](../../src/interaction/components/CollaborationActivity.tsx#L9) | `scribe-collab-agent-name` 11、`scribe-collab-event` 9、`scribe-subagent-activity-link` 11 |
| [ContextPicker.tsx 47](../../src/interaction/components/ContextPicker.tsx#L47) | `scribe-chat-error` 344,386,406、`scribe-chat-loading` 345,347、`scribe-chat-pre` 53、`scribe-chat-quote-chip` 48、`scribe-context-chip` 48,70、`scribe-context-chips` 47、`scribe-context-name` 67、`scribe-context-path` 385、`scribe-context-popover` 327、`scribe-reference-menu` 327、`scribe-reference-search` 330、`scribe-selection-preview` 49 |
| [EditableConversation.tsx 36](../../src/interaction/components/EditableConversation.tsx#L36) | `scribe-chat-icon-button` 48,50,57,62,65、`scribe-conversation-delete` 65、`scribe-conversation-editor` 36、`scribe-history-actions` 56 |
| [ExecutionModePicker.tsx 45](../../src/interaction/components/ExecutionModePicker.tsx#L45) | `scribe-compose-execution` 61、`scribe-context-popover` 72、`scribe-execution-menu` 72、`scribe-execution-option` 81、`scribe-execution-picker` 45 |
| [ExecutionView.tsx 128](../../src/interaction/components/ExecutionView.tsx#L128) | `scribe-chat-column` 143、`scribe-chat-jump` 152、`scribe-chat-loading` 144、`scribe-execution-view` 128 |
| [FileChanges.tsx 11](../../src/interaction/components/FileChanges.tsx#L11) | `scribe-approval-diff` 11、`scribe-approval-diff-content` 29、`scribe-approval-diff-group` 13、`scribe-approval-full-text` 42、`scribe-approval-line-ending` 31、`scribe-chat-pre` 46,50 |
| [GeneratedMedia.tsx 21](../../src/interaction/components/GeneratedMedia.tsx#L21) | `scribe-chat-media-error` 56、`scribe-chat-player` 21、`scribe-generated-image-preview` 60 |
| [GeneratedVideoJobs.tsx 46](../../src/interaction/components/GeneratedVideoJobs.tsx#L46) | `scribe-chat-media-error` 46、`scribe-generated-video-job` 60 |
| [JumpNavigator.tsx 110](../../src/interaction/components/JumpNavigator.tsx#L110) | `scribe-turn-nav-items` 128、`scribe-turn-nav-label` 137、`scribe-turn-nav-toggle` 125、`scribe-turn-navigator` 110、`scribe-turn-preview` 142、`scribe-turn-tick` 136 |
| [MetricPopover.tsx 121](../../src/interaction/components/MetricPopover.tsx#L121) | `scribe-context-ring` 152、`scribe-metric-anchor` 121、`scribe-metric-panel` 136 |
| [PastedImageThumbnail.tsx 20](../../src/interaction/components/PastedImageThumbnail.tsx#L20) | `scribe-pasted-image-button` 20 |
| [QueuedMessages.tsx 80](../../src/interaction/components/QueuedMessages.tsx#L80) | `scribe-queue-action` 98、`scribe-queue-actions` 206、`scribe-queue-editor` 201、`scribe-queue-expansion` 178、`scribe-queue-file` 85、`scribe-queue-file-size` 89、`scribe-queue-files` 198、`scribe-queue-heading` 174、`scribe-queue-image` 80、`scribe-queue-list` 179、`scribe-queue-preview` 204、`scribe-queue-row` 188、`scribe-queue-status` 205、`scribe-queued-messages` 173 |
| [ShimmerText.tsx 61](../../src/interaction/components/ShimmerText.tsx#L61) | `scribe-working-shimmer` 61 |
| [SkillActivityRow.tsx 67](../../src/interaction/components/SkillActivityRow.tsx#L67) | `scribe-chat-pre` 73,79、`scribe-skill-activity` 67、`scribe-skill-caption` 74,80、`scribe-tool-body` 70、`scribe-tool-card` 67、`scribe-tool-status` 69 |
| [SkillTextArea.tsx 50](../../src/interaction/components/SkillTextArea.tsx#L50) | `scribe-composer-skill-field` 208、`scribe-context-popover` 283、`scribe-skill-badge` 55、`scribe-skill-mention-chip` 221,225、`scribe-skill-mention-layer` 220、`scribe-skill-menu-description` 56、`scribe-skill-menu-header` 284、`scribe-skill-menu-name` 54、`scribe-skill-menu-row` 50、`scribe-skill-scan-notices` 289、`scribe-skill-suggestions` 283、`scribe-target-mention-chip` 221、`scribe-target-mention-icon` 222 |
| [SlashSkillPanel.tsx 61](../../src/interaction/components/SlashSkillPanel.tsx#L61) | `scribe-skill-command-list` 71、`scribe-skill-scan-notices` 67、`scribe-slash-panel-field` 61、`scribe-slash-panel-info` 63,65,66 |
| [SlashSuggestions.tsx 200](../../src/interaction/components/SlashSuggestions.tsx#L200) | `scribe-context-popover` 433、`scribe-slash-name` 219,441、`scribe-slash-panel` 200、`scribe-slash-panel-actions` 239,246、`scribe-slash-panel-custom` 254、`scribe-slash-panel-field` 213,225,232、`scribe-slash-panel-head` 207、`scribe-slash-panel-info` 251、`scribe-slash-panel-list` 215、`scribe-slash-panel-message` 245、`scribe-slash-panel-title` 209、`scribe-slash-row` 217、`scribe-slash-suggestions` 433 |
| [SubagentRequests.tsx 56](../../src/interaction/components/SubagentRequests.tsx#L56) | `scribe-approval-actions` 72、`scribe-approval-body` 71、`scribe-approval-view` 65、`scribe-approval-warning` 66、`scribe-chat-actions` 72、`scribe-message-action` 56、`scribe-subagent-request-source` 56 |
| [SubagentsPanel.tsx 47](../../src/interaction/components/SubagentsPanel.tsx#L47) | `scribe-agent-badge` 107、`scribe-agent-mark` 108、`scribe-chat-column` 83、`scribe-chat-error` 239、`scribe-chat-icon-button` 76、`scribe-subagent-activity` 47、`scribe-subagent-compose` 262、`scribe-subagent-copy` 248、`scribe-subagent-count` 235、`scribe-subagent-detail` 72、`scribe-subagent-entry` 243、`scribe-subagent-header` 73、`scribe-subagent-list` 240、`scribe-subagent-log` 79、`scribe-subagent-model` 75、`scribe-subagent-more` 255、`scribe-subagent-name` 74、`scribe-subagent-note` 249、`scribe-subagent-popover` 237、`scribe-subagent-row` 244、`scribe-subagent-row-name` 248、`scribe-subagent-status` 250、`scribe-subagent-stop` 253、`scribe-subagent-toggle` 231、`scribe-timeline-notice` 50 |
| [TaskInput.tsx 337](../../src/interaction/components/TaskInput.tsx#L337) | `scribe-chat-error` 337、`scribe-compose-mode` 361、`scribe-compose-mode-icon` 364、`scribe-compose-queue-resume` 374、`scribe-compose-reference` 339、`scribe-compose-slash` 347、`scribe-compose-submit` 367、`scribe-compose-toolbar` 338 |
| [ThinkingSlider.tsx 39](../../src/interaction/components/ThinkingSlider.tsx#L39) | `scribe-thinking-caption` 40、`scribe-thinking-card-slider` 39、`scribe-thinking-thumb` 68、`scribe-thinking-ticks` 65、`scribe-thinking-track` 43 |
| [ToolActivityRow.tsx 55](../../src/interaction/components/ToolActivityRow.tsx#L55) | `scribe-chat-pre` 113,164、`scribe-shell-preview` 109、`scribe-tool-body` 97、`scribe-tool-card` 88、`scribe-tool-group` 55、`scribe-tool-group-rows` 57、`scribe-tool-heading` 89、`scribe-tool-more` 165、`scribe-tool-status` 94、`scribe-tool-target` 136 |
| [TranscriptSelection.tsx 124](../../src/interaction/components/TranscriptSelection.tsx#L124) | `scribe-selection-actions` 124 |
| [TurnNavigator.tsx 21](../../src/interaction/components/TurnNavigator.tsx#L21) | `scribe-turn-preview-action` 21、`scribe-turn-preview-reply` 23 |
| [WorkingRow.tsx 27](../../src/interaction/components/WorkingRow.tsx#L27) | `scribe-timeline-activity` 27、`scribe-working-announcement` 32、`scribe-working-elapsed` 29、`scribe-working-separator` 30 |
| [credentialLink.ts 11](../../src/interaction/credentialLink.ts#L11) | `scribe-secret-button` 15、`scribe-secret-dot` 11、`scribe-secret-host` 13、`scribe-secret-row` 12、`scribe-secret-unlink` 17 |
| [mcpServerForm.ts 22](../../src/interaction/mcpServerForm.ts#L22) | `is-wide` 62,67,138,139,152,153,158,164,167,171,178,184、`scribe-mcp-advanced` 164,178、`scribe-mcp-auth` 158、`scribe-mcp-code` 22、`scribe-mcp-description` 139,153,159、`scribe-mcp-fields` 64,138,152,166,180、`scribe-mcp-required` 184、`scribe-mcp-secret-label` 32、`scribe-mcp-secret-map` 62、`scribe-mcp-secret-name` 69、`scribe-mcp-secret-picker` 28、`scribe-mcp-secret-row` 67、`scribe-secret-button` 31、`scribe-secret-dot` 33、`scribe-secret-host` 29、`scribe-secret-row` 28、`scribe-secret-unlink` 35 |
| [mcpSettingsControls.ts 31](../../src/interaction/mcpSettingsControls.ts#L31) | `scribe-icon-text-icon` 31、`scribe-mcp-group` 37 |
| [mediaSettingsUi.ts 39](../../src/interaction/mediaSettingsUi.ts#L39) | `scribe-settings-description` 43,85、`scribe-settings-group` 39,83、`scribe-settings-group-title` 40,84 |
| [modelConfigFields.ts 32](../../src/interaction/modelConfigFields.ts#L32) | `scribe-dialog-fields` 160、`scribe-dialog-muted` 96、`scribe-form-control` 32、`scribe-full-input` 59,93,130,180、`scribe-settings-group-title` 161 |
| [oauthInteraction.ts 41](../../src/interaction/oauthInteraction.ts#L41) | `is-end` 54、`scribe-full-input` 41、`scribe-modal-actions` 54 |
| [dialog.tsx 48](../../src/interaction/skills/dialog.tsx#L48) | `scribe-skill-dialog-actions` 50,85、`scribe-skill-dialog-body` 48,75、`scribe-skill-draft` 77、`scribe-skill-draft-editor` 77、`scribe-skill-draft-name` 77、`scribe-skill-error` 84、`scribe-skill-field` 79 |
| [generalSettings.ts 17](../../src/interaction/skills/generalSettings.ts#L17) | `scribe-settings-group` 17,18、`scribe-settings-group-title` 19,39、`scribe-skill-shared` 17 |
| [importDialogs.tsx 12](../../src/interaction/skills/importDialogs.tsx#L12) | `scribe-skill-card` 146,202、`scribe-skill-dialog-body` 70,140,197、`scribe-skill-diff` 15,153、`scribe-skill-drop` 71、`scribe-skill-error` 17,86,151,200、`scribe-skill-import-row` 146、`scribe-skill-inline` 87,141、`scribe-skill-meta` 12、`scribe-skill-warning` 16,144,152 |
| [skillDetails.tsx 27](../../src/interaction/skills/skillDetails.tsx#L27) | `scribe-skill-badge` 209,210、`scribe-skill-dependency` 111、`scribe-skill-dependency-head` 107、`scribe-skill-detail` 206、`scribe-skill-detail-description` 216、`scribe-skill-detail-head` 207、`scribe-skill-doc-head` 231、`scribe-skill-document` 231、`scribe-skill-error` 93,228,243,249、`scribe-skill-field` 83,85、`scribe-skill-file-editor` 244、`scribe-skill-icon` 27、`scribe-skill-inline` 208,219,249、`scribe-skill-meta` 211,217、`scribe-skill-metadata` 74、`scribe-skill-page` 206、`scribe-skill-preview` 46、`scribe-skill-segments` 233、`scribe-skill-switch` 30、`scribe-skill-workspace` 230 |
| [skillUi.tsx 19](../../src/interaction/skills/skillUi.tsx#L19) | `scribe-settings-group` 165、`scribe-skill-actions` 171、`scribe-skill-badge` 195、`scribe-skill-card` 189、`scribe-skill-empty` 201、`scribe-skill-error` 157、`scribe-skill-inline` 191,198、`scribe-skill-library` 165、`scribe-skill-list` 189、`scribe-skill-menu` 175、`scribe-skill-menu-anchor` 172、`scribe-skill-meta` 166,183,184,202、`scribe-skill-page` 156、`scribe-skill-preferences` 19、`scribe-skill-search` 167、`scribe-skill-search-clear` 169、`scribe-skill-summary` 190、`scribe-skill-toolbar` 166 |
| [slashActions.tsx 111](../../src/interaction/slashActions.tsx#L111) | `scribe-mcp-status-dot` 127、`scribe-mcp-type` 129、`scribe-slash-agent-description` 153、`scribe-slash-agent-row` 150、`scribe-slash-mcp-row` 119,120,132、`scribe-slash-mcp-status` 130、`scribe-slash-panel-list` 114,147、`scribe-slash-panel-message` 111,146 |
| [useChatGoal.tsx 63](../../src/interaction/useChatGoal.tsx#L63) | `scribe-chat-error` 63 |

## 无类选择器与独立技能资源

**机器验证。** 单纯按标签、ARIA、data 属性或 ID 查找的调用也经核对。以下几个易被误当成类：聊天标签查询使用经 CSS.escape 转义的动态 ID，MCP 重绘依 data-mcp-action，后台任务焦点常量由 button、a[href] 和 tabindex 组成，均不产生动态类名。[ChatTabBar.tsx L77](../../src/interaction/components/ChatTabBar.tsx#L77) · [McpSettings.ts L181](../../src/interaction/McpSettings.ts#L181) · [BackgroundShellJobs.tsx L15](../../src/interaction/components/BackgroundShellJobs.tsx#L15)

内置技能资源是 src 扫描范围的一部分。这里的 HTML 随技能文件交付，属于独立生成的评审页面。下表按内嵌文件内行号列出选择器调用、classList 及 className 直接赋值。技能页面自行生成的 HTML 与外观由各自的模板维护。其余技能文档里 .matches 是正则函数示例。[builtinSkills.ts L22](../../src/skills/library/builtinSkills.ts#L22)

`assets/eval_review.html`　[builtinSkillAssets.ts L43](../../src/skills/library/builtinSkillAssets.ts#L43)

| 资源内行 | 查找或写入 |
| --- | --- |
| 81 | `headerRow.className = 'section-header';` |
| 118 | `const inputs = document.querySelectorAll('.query-input');` |

`eval-viewer/viewer.html`　[builtinSkillAssets.ts L53](../../src/skills/library/builtinSkillAssets.ts#L53)

| 资源内行 | 查找或写入 |
| --- | --- |
| 721 | `badge.className = "config-badge " + (isBaseline ? "config-baseline" : "config-primary");` |
| 756 | `doneBtn.classList.add("ready");` |
| 760 | `document.querySelector(".main").scrollTop = 0;` |
| 776,937 | `fileDiv.className = "output-file";` |
| 780,940 | `header.className = "output-file-header";` |
| 785,945 | `dlBtn.className = "dl-btn";` |
| 793 | `content.className = "output-file-content";` |
| 812,972 | `a.className = "download-link";` |
| 870,927 | `content.classList.remove("open");` |
| 871 | `document.getElementById("grades-arrow").classList.remove("open");` |
| 910,989 | `content.classList.toggle("open");` |
| 911,990 | `arrow.classList.toggle("open");` |
| 928 | `document.getElementById("prev-outputs-arrow").classList.remove("open");` |
| 953 | `fc.className = "output-file-content";` |
| 1049,1059 | `document.getElementById("done-overlay").classList.add("visible");` |
| 1066 | `document.getElementById("done-overlay").classList.remove("visible");` |
| 1073 | `toast.classList.add("visible");` |
| 1074 | `setTimeout(() => toast.classList.remove("visible"), 2000);` |
| 1107 | `document.querySelectorAll(".view-tab").forEach(t => t.classList.remove("active"));` |
| 1108 | `document.querySelectorAll(".view-panel").forEach(p => p.classList.remove("active"));` |
| 1109 | `` document.querySelector(`[onclick="switchView('${view}')"]`).classList.add("active"); `` |
| 1110 | `document.getElementById("panel-" + view).classList.add("active");` |
