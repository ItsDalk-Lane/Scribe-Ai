# 控件位置索引

机器验证。逐节点解析生产 TypeScript 和 JSX。表内的源码行链接指向构造位置或辅助调用。循环产生的控件只计一个位置。一个按钮可兼属选择项、提示、开关等类别。图标自身与承载图标的按钮分列。

读代码推断。创建方式区分 JSX、命令式 DOM、应用封装、宿主 API。无类名的元素还可能受到祖先选择器、元素类型和宿主默认 CSS 影响。上下文列对 JSX 记录最近带类的包围节点，对 DOM 记录插入对象。类名列保留条件拼接；CSS 列给出可从当前标签、明确类名与祖先得出的基础规则，以及沿调用路径核查的专属规则。带状态及媒体条件的规则仅在对应状态和条件下生效。动态插入或无法证明归属的条目，按插入点与外观索引复核。列表项收录语义列表条目、重复显示的视觉条目及其操作按钮。尺寸、圆角、文字与底色的完整声明按选择器列在[外观索引](control-style-index.md)；下文行号均以分支起点为准。

## 按钮

本类覆盖 223 个源码位置。创建或调用形式包括 DOM button、DOM div、DOM img / a、DOM span、JSX button、宿主方法 addAction、宿主方法 addButton、宿主方法 addExtraButton、宿主方法 addRibbonIcon、宿主构造 ButtonComponent、辅助调用 mcpButton。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ChatView.tsx | [41](../../src/interaction/ChatView.tsx#L41), [42](../../src/interaction/ChatView.tsx#L42) | 宿主方法 addAction | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/ConfirmModal.ts | [28](../../src/interaction/ConfirmModal.ts#L28) | 宿主构造 ButtonComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ConfirmModal.ts | [29](../../src/interaction/ConfirmModal.ts#L29) | 宿主构造 ButtonComponent | `mod-warning` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ContextPreferences.ts | [17](../../src/interaction/ContextPreferences.ts#L17) | 宿主方法 addButton | `mod-cta` | — | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ContextPreferences.ts | [29](../../src/interaction/ContextPreferences.ts#L29), [32](../../src/interaction/ContextPreferences.ts#L32), [33](../../src/interaction/ContextPreferences.ts#L33), [59](../../src/interaction/ContextPreferences.ts#L59), [66](../../src/interaction/ContextPreferences.ts#L66), [105](../../src/interaction/ContextPreferences.ts#L105) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [20](../../src/interaction/McpSettings.ts#L20) | 辅助调用 mcpButton | `scribe-icon-text-button` | `heading` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [86](../../src/interaction/McpSettings.ts#L86) | 辅助调用 mcpButton | — | `toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [131](../../src/interaction/McpSettings.ts#L131) | DOM button (type=button) | `clickable-icon scribe-mcp-reorder` | `row` | [L5667](../../styles.css#L5667) |
| interaction/McpSettings.ts | [169](../../src/interaction/McpSettings.ts#L169) | DOM button (type=button) | `scribe-mcp-row-main` | `row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [203](../../src/interaction/McpSettings.ts#L203) | 辅助调用 mcpButton | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [204](../../src/interaction/McpSettings.ts#L204) | 辅助调用 mcpButton | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/McpSettingsEditor.ts | [95](../../src/interaction/McpSettingsEditor.ts#L95) | 辅助调用 mcpButton | `scribe-mcp-tool-name` | `head` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettingsEditor.ts | [131](../../src/interaction/McpSettingsEditor.ts#L131), [140](../../src/interaction/McpSettingsEditor.ts#L140), [149](../../src/interaction/McpSettingsEditor.ts#L149) | 辅助调用 mcpButton | — | `auth` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettingsEditor.ts | [170](../../src/interaction/McpSettingsEditor.ts#L170) | 辅助调用 mcpButton | `mod-warning` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/McpSettingsEditor.ts | [178](../../src/interaction/McpSettingsEditor.ts#L178) | 辅助调用 mcpButton | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettingsEditor.ts | [180](../../src/interaction/McpSettingsEditor.ts#L180) | 辅助调用 mcpButton | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ModelConfigModal.ts | [221](../../src/interaction/ModelConfigModal.ts#L221) | 宿主构造 ButtonComponent | — | `header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [394](../../src/interaction/ModelConfigModal.ts#L394) | DOM button (type=button) | `scribe-choice-button` | `capsGroup` | [L4534](../../styles.css#L4534) |
| interaction/ModelConfigModal.ts | [430](../../src/interaction/ModelConfigModal.ts#L430) | DOM button (type=button) | `scribe-choice-button scribe-input-modality` | `typeGroup` | [L4534](../../styles.css#L4534) |
| interaction/ModelConfigModal.ts | [471](../../src/interaction/ModelConfigModal.ts#L471) | 宿主构造 ButtonComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [472](../../src/interaction/ModelConfigModal.ts#L472) | 宿主构造 ButtonComponent | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ModelConfigModal.ts | [481](../../src/interaction/ModelConfigModal.ts#L481) | DOM button (type=button) | `scribe-choice-button scribe-input-modality` | `choices` | [L4534](../../styles.css#L4534) |
| interaction/ModelConfigModal.ts | [506](../../src/interaction/ModelConfigModal.ts#L506) | DOM button (type=button) | `scribe-thinking-add` | `chips` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [517](../../src/interaction/ModelConfigModal.ts#L517) | DOM button (type=button) | — | `entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [544](../../src/interaction/ModelConfigModal.ts#L544) | DOM button (type=button) | — | `chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [554](../../src/interaction/ModelConfigModal.ts#L554) | DOM button (type=button) | — | `presets` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [597](../../src/interaction/ModelConfigModal.ts#L597) | DOM button (type=button) | `scribe-number-preset` | `presetsRow` | [L4573](../../styles.css#L4573) |
| interaction/ModelSettings.ts | [68](../../src/interaction/ModelSettings.ts#L68) | DOM button (type=button) | `scribe-icon-text-button` | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [100](../../src/interaction/ModelSettings.ts#L100) | DOM div (role=button) | `scribe-provider-header` | `card` | [L3454](../../styles.css#L3454) |
| interaction/ModelSettings.ts | [136](../../src/interaction/ModelSettings.ts#L136) | 宿主构造 ButtonComponent | `scribe-icon-button` | `actions` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [145](../../src/interaction/ModelSettings.ts#L145) | 宿主构造 ButtonComponent | `scribe-icon-button scribe-danger-icon` | `actions` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [163](../../src/interaction/ModelSettings.ts#L163) | 宿主构造 ButtonComponent | `scribe-icon-button` | `modelActions` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [171](../../src/interaction/ModelSettings.ts#L171) | 宿主构造 ButtonComponent | `scribe-icon-button scribe-danger-icon` | `modelActions` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [279](../../src/interaction/ModelSettings.ts#L279) | DOM button | `scribe-provider-category` | `categories` | [L4128](../../styles.css#L4128) |
| interaction/ModelSettings.ts | [330](../../src/interaction/ModelSettings.ts#L330), [366](../../src/interaction/ModelSettings.ts#L366) | DOM div (role=button) | `scribe-add-provider-card` | `grid` | [L4168](../../styles.css#L4168) |
| interaction/ProviderConfigModal.ts | [331](../../src/interaction/ProviderConfigModal.ts#L331) | 宿主构造 ButtonComponent | — | `credentialControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [390](../../src/interaction/ProviderConfigModal.ts#L390) | 宿主构造 ButtonComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [391](../../src/interaction/ProviderConfigModal.ts#L391) | 宿主构造 ButtonComponent | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ProviderConfigModal.ts | [396](../../src/interaction/ProviderConfigModal.ts#L396) | 宿主构造 ButtonComponent | `mod-warning` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ProviderConfigModal.ts | [398](../../src/interaction/ProviderConfigModal.ts#L398) | 宿主构造 ButtonComponent | — | `right` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [399](../../src/interaction/ProviderConfigModal.ts#L399) | 宿主构造 ButtonComponent | `mod-cta` | `right` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ProviderConfigModal.ts | [521](../../src/interaction/ProviderConfigModal.ts#L521) | DOM button (type=button) | `scribe-model-trigger` | `picker` | [L4321](../../styles.css#L4321) |
| interaction/ProviderConfigModal.ts | [542](../../src/interaction/ProviderConfigModal.ts#L542) | 宿主构造 ButtonComponent | — | `manualRow` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [575](../../src/interaction/ProviderConfigModal.ts#L575) | 宿主构造 ButtonComponent | `scribe-model-fetch` | `bar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [602](../../src/interaction/ProviderConfigModal.ts#L602) | 宿主构造 ButtonComponent | `scribe-icon-button` | `meta` | [L3575](../../styles.css#L3575) |
| interaction/ProviderConfigModal.ts | [637](../../src/interaction/ProviderConfigModal.ts#L637), [742](../../src/interaction/ProviderConfigModal.ts#L742) | DOM span | `scribe-model-panel-remove` | — | [L4484](../../styles.css#L4484) |
| interaction/ProviderConfigModal.ts | [705](../../src/interaction/ProviderConfigModal.ts#L705) | DOM button (type=button, role=tab) | `['scribe-choice-button', ...(selected ? ['is-selected'] : [])].join(' ')` | `typeTabs` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ResumeConfirmModal.ts | [54](../../src/interaction/ResumeConfirmModal.ts#L54) | 宿主构造 ButtonComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ResumeConfirmModal.ts | [55](../../src/interaction/ResumeConfirmModal.ts#L55) | 宿主构造 ButtonComponent | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/ServiceSettings.ts | [170](../../src/interaction/ServiceSettings.ts#L170) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [228](../../src/interaction/SettingsTab.ts#L228), [229](../../src/interaction/SettingsTab.ts#L229) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [78](../../src/interaction/SubagentSettings.ts#L78), [94](../../src/interaction/SubagentSettings.ts#L94) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [79](../../src/interaction/SubagentSettings.ts#L79) | 宿主方法 addExtraButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [168](../../src/interaction/SubagentSettings.ts#L168) | 宿主构造 ButtonComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [169](../../src/interaction/SubagentSettings.ts#L169) | 宿主构造 ButtonComponent | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/WritingRulesSettings.ts | [10](../../src/interaction/WritingRulesSettings.ts#L10) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/WritingRulesSettings.ts | [37](../../src/interaction/WritingRulesSettings.ts#L37) | 宿主构造 ButtonComponent | `scribe-instructions-back` | `heading` | 按插入点查[外观索引](control-style-index.md) |
| interaction/WritingRulesSettings.ts | [45](../../src/interaction/WritingRulesSettings.ts#L45), [50](../../src/interaction/WritingRulesSettings.ts#L50), [86](../../src/interaction/WritingRulesSettings.ts#L86), [88](../../src/interaction/WritingRulesSettings.ts#L88) | 宿主构造 ButtonComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/WritingRulesSettings.ts | [51](../../src/interaction/WritingRulesSettings.ts#L51), [90](../../src/interaction/WritingRulesSettings.ts#L90) | 宿主构造 ButtonComponent | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/components/ActivityDisclosure.tsx | [34](../../src/interaction/components/ActivityDisclosure.tsx#L34) | JSX button (type=button) | `scribe-activity-toggle` | `scribe-activity-heading` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ApprovalView.tsx | [57](../../src/interaction/components/ApprovalView.tsx#L57) | JSX button (type=button) | — | `scribe-chat-actions scribe-approval-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ApprovalView.tsx | [58](../../src/interaction/components/ApprovalView.tsx#L58) | JSX button (type=button) | `shell ? 'mod-warning' : 'mod-cta'` | `scribe-chat-actions scribe-approval-actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/components/BackgroundShellJobs.tsx | [156](../../src/interaction/components/BackgroundShellJobs.tsx#L156) | JSX button (type=button) | `scribe-job-row${live ? ' is-live' : ' is-settled'}` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [172](../../src/interaction/components/BackgroundShellJobs.tsx#L172) | JSX button (type=button) | `scribe-job-stop${kill.state === 'armed' ? ' is-armed' : ''}${kill.state === 'failed' ? ' is-failed' : ''}` | `scribe-job-row-line${live ? ' is-live' : ''}` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [194](../../src/interaction/components/BackgroundShellJobs.tsx#L194) | JSX button (type=button) | `scribe-job-copy` | `scribe-job-terminal-command` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [515](../../src/interaction/components/BackgroundShellJobs.tsx#L515) | JSX button (type=button) | `scribe-job-trigger` | `scribe-job-control` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [590](../../src/interaction/components/BackgroundShellJobs.tsx#L590) | JSX button (type=button) | `scribe-job-section-toggle` | `scribe-job-section` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [601](../../src/interaction/components/BackgroundShellJobs.tsx#L601) | JSX button (type=button) | `scribe-job-clear` | `scribe-job-section` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatGoalStatus.tsx | [40](../../src/interaction/components/ChatGoalStatus.tsx#L40) | JSX button (type=button) | `scribe-goal-status-toggle` | `scribe-goal-status-row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatGoalStatus.tsx | [49](../../src/interaction/components/ChatGoalStatus.tsx#L49), [51](../../src/interaction/components/ChatGoalStatus.tsx#L51), [53](../../src/interaction/components/ChatGoalStatus.tsx#L53), [55](../../src/interaction/components/ChatGoalStatus.tsx#L55) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-goal-status-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [131](../../src/interaction/components/ChatModelPicker.tsx#L131) | JSX button (type=button) | `scribe-compose-model` | `scribe-chat-model-picker` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [157](../../src/interaction/components/ChatModelPicker.tsx#L157) | JSX button (type=button) | `scribe-chat-provider-trigger` | `scribe-chat-provider-row` | [L1114](../../styles.css#L1114) |
| interaction/components/ChatModelPicker.tsx | [165](../../src/interaction/components/ChatModelPicker.tsx#L165) | JSX button (type=button) | — | `scribe-chat-provider-options` | [L1114](../../styles.css#L1114)、[L1143](../../styles.css#L1143) |
| interaction/components/ChatModelPicker.tsx | [191](../../src/interaction/components/ChatModelPicker.tsx#L191) | JSX button (type=button) | — | `scribe-chat-model-options` | [L1114](../../styles.css#L1114)、[L1143](../../styles.css#L1143)、[L1147](../../styles.css#L1147) |
| interaction/components/ChatNavigation.tsx | [26](../../src/interaction/components/ChatNavigation.tsx#L26) | JSX button (type=button) | `scribe-conversation-row` | `scribe-conversation-list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatNavigation.tsx | [112](../../src/interaction/components/ChatNavigation.tsx#L112) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-history-archive-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatNavigation.tsx | [116](../../src/interaction/components/ChatNavigation.tsx#L116) | JSX button (type=button) | `scribe-history-archive-entry` | `scribe-history-panel` | [L745](../../styles.css#L745) |
| interaction/components/ChatPlanCard.tsx | [43](../../src/interaction/components/ChatPlanCard.tsx#L43), [46](../../src/interaction/components/ChatPlanCard.tsx#L46), [47](../../src/interaction/components/ChatPlanCard.tsx#L47), [48](../../src/interaction/components/ChatPlanCard.tsx#L48) | JSX button (type=button) | — | `scribe-modal-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatPlanCard.tsx | [44](../../src/interaction/components/ChatPlanCard.tsx#L44), [49](../../src/interaction/components/ChatPlanCard.tsx#L49) | JSX button (type=button) | `mod-cta` | `scribe-modal-actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/components/ChatTabBar.tsx | [174](../../src/interaction/components/ChatTabBar.tsx#L174) | JSX button (type=button, role=tab) | `scribe-chat-tab-select` | `scribe-chat-tab-item` | [L119](../../styles.css#L119) |
| interaction/components/ChatTabBar.tsx | [189](../../src/interaction/components/ChatTabBar.tsx#L189) | JSX button (type=button) | `scribe-chat-tab-close` | `scribe-chat-tab-item` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [196](../../src/interaction/components/ChatTabBar.tsx#L196) | JSX button (type=button) | `scribe-chat-tab-action` | `scribe-chat-tab-strip` | [L100](../../styles.css#L100) |
| interaction/components/ChatTurn.tsx | [134](../../src/interaction/components/ChatTurn.tsx#L134) | JSX button (type=button) | `scribe-expand-message` | `scribe-chat-message is-user` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [137](../../src/interaction/components/ChatTurn.tsx#L137), [140](../../src/interaction/components/ChatTurn.tsx#L140) | JSX button (type=button) | `scribe-message-action` | `scribe-message-actions scribe-user-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [153](../../src/interaction/components/ChatTurn.tsx#L153) | JSX button (type=button) | `scribe-process-summary` | `scribe-turn-process` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [341](../../src/interaction/components/ChatTurn.tsx#L341) | JSX button (type=button) | `scribe-message-action` | `scribe-message-actions scribe-assistant-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [344](../../src/interaction/components/ChatTurn.tsx#L344), [354](../../src/interaction/components/ChatTurn.tsx#L354) | JSX button (type=button) | `scribe-message-action scribe-reply-copy` | `scribe-message-actions scribe-assistant-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/CollaborationActivity.tsx | [11](../../src/interaction/components/CollaborationActivity.tsx#L11) | JSX button (type=button) | `scribe-subagent-activity-link scribe-collab-agent-name` | `scribe-collab-event` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [55](../../src/interaction/components/ContextPicker.tsx#L55) | JSX button (type=button) | `scribe-context-chip-remove` | `scribe-context-chip scribe-chat-quote-chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [72](../../src/interaction/components/ContextPicker.tsx#L72) | JSX button (type=button) | `scribe-context-chip-remove` | `scribe-context-chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [331](../../src/interaction/components/ContextPicker.tsx#L331) | JSX button (type=button) | — | `scribe-reference-search` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [349](../../src/interaction/components/ContextPicker.tsx#L349) | JSX button (type=button, role=option) | — | `scribe-context-popover scribe-reference-menu` | [L1354](../../styles.css#L1354)、[L1359](../../styles.css#L1359)、[L5309](../../styles.css#L5309) |
| interaction/components/ContextPicker.tsx | [405](../../src/interaction/components/ContextPicker.tsx#L405) | JSX button (type=button) | — | `scribe-context-path` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [48](../../src/interaction/components/EditableConversation.tsx#L48) | JSX button (type=submit) | `scribe-chat-icon-button` | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [50](../../src/interaction/components/EditableConversation.tsx#L50) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [57](../../src/interaction/components/EditableConversation.tsx#L57), [62](../../src/interaction/components/EditableConversation.tsx#L62) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-history-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [65](../../src/interaction/components/EditableConversation.tsx#L65) | JSX button (type=button) | `scribe-chat-icon-button scribe-conversation-delete` | `scribe-history-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionModePicker.tsx | [61](../../src/interaction/components/ExecutionModePicker.tsx#L61) | JSX button (type=button) | `scribe-compose-action scribe-compose-execution` | `scribe-execution-picker` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionModePicker.tsx | [75](../../src/interaction/components/ExecutionModePicker.tsx#L75) | JSX button (type=button) | — | `scribe-context-popover scribe-execution-menu` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionView.tsx | [152](../../src/interaction/components/ExecutionView.tsx#L152) | JSX button (type=button) | `scribe-chat-jump` | `scribe-execution-view` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/GeneratedMedia.tsx | [60](../../src/interaction/components/GeneratedMedia.tsx#L60) | JSX button (type=button) | `scribe-generated-image-preview` | — | [L2265](../../styles.css#L2265) |
| interaction/components/GeneratedVideoJobs.tsx | [67](../../src/interaction/components/GeneratedVideoJobs.tsx#L67) | JSX button (type=button) | — | `scribe-generated-video-job` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/JumpNavigator.tsx | [125](../../src/interaction/components/JumpNavigator.tsx#L125) | JSX button (type=button) | `scribe-turn-nav-toggle` | `scribe-turn-navigator` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/JumpNavigator.tsx | [133](../../src/interaction/components/JumpNavigator.tsx#L133) | JSX button (type=button) | `scribe-turn-marker` | `scribe-turn-nav-items` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/MetricPopover.tsx | [129](../../src/interaction/components/MetricPopover.tsx#L129) | JSX button (type=button) | `scribe-metric-label` | `scribe-metric-anchor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/PastedImageThumbnail.tsx | [20](../../src/interaction/components/PastedImageThumbnail.tsx#L20) | JSX button (type=button) | `scribe-pasted-image-button` | — | [L1454](../../styles.css#L1454)、[L1464](../../styles.css#L1464) |
| interaction/components/QueuedMessages.tsx | [98](../../src/interaction/components/QueuedMessages.tsx#L98) | JSX button (type=button) | `scribe-compose-action scribe-queue-action` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/QueuedMessages.tsx | [174](../../src/interaction/components/QueuedMessages.tsx#L174) | JSX button (type=button) | `scribe-queue-heading` | `scribe-queued-messages` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [51](../../src/interaction/components/SkillTextArea.tsx#L51) | JSX button (type=button, role=id ? 'option' : undefined) | — | `scribe-skill-menu-row` | [L5141](../../styles.css#L5141)、[L5151](../../styles.css#L5151) |
| interaction/components/SkillTextArea.tsx | [58](../../src/interaction/components/SkillTextArea.tsx#L58) | JSX button (type=button, role=switch) | — | `scribe-skill-menu-row` | [L5158](../../styles.css#L5158) |
| interaction/components/SkillTextArea.tsx | [286](../../src/interaction/components/SkillTextArea.tsx#L286) | JSX button (type=button) | — | `scribe-skill-menu-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [288](../../src/interaction/components/SkillTextArea.tsx#L288) | JSX button (type=button) | — | `scribe-skill-suggestions scribe-context-popover` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSkillPanel.tsx | [63](../../src/interaction/components/SlashSkillPanel.tsx#L63) | JSX button (type=button) | — | `scribe-slash-panel-info` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [208](../../src/interaction/components/SlashSuggestions.tsx#L208), [210](../../src/interaction/components/SlashSuggestions.tsx#L210) | JSX button (type=button) | — | `scribe-slash-panel-head` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [217](../../src/interaction/components/SlashSuggestions.tsx#L217) | JSX button (type=button) | `scribe-slash-row` | `scribe-slash-panel-list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [240](../../src/interaction/components/SlashSuggestions.tsx#L240), [247](../../src/interaction/components/SlashSuggestions.tsx#L247) | JSX button (type=button) | — | `scribe-slash-panel-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [241](../../src/interaction/components/SlashSuggestions.tsx#L241), [248](../../src/interaction/components/SlashSuggestions.tsx#L248) | JSX button (type=button) | `mod-cta` | `scribe-slash-panel-actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/components/SlashSuggestions.tsx | [435](../../src/interaction/components/SlashSuggestions.tsx#L435) | JSX button (type=button, role=option) | — | `scribe-context-popover scribe-slash-suggestions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentRequests.tsx | [56](../../src/interaction/components/SubagentRequests.tsx#L56) | JSX button (type=button) | `scribe-message-action scribe-subagent-request-source` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentRequests.tsx | [73](../../src/interaction/components/SubagentRequests.tsx#L73) | JSX button (type=button) | — | `scribe-chat-actions scribe-approval-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentRequests.tsx | [74](../../src/interaction/components/SubagentRequests.tsx#L74) | JSX button (type=button) | `mod-cta` | `scribe-chat-actions scribe-approval-actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/components/SubagentsPanel.tsx | [76](../../src/interaction/components/SubagentsPanel.tsx#L76) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-subagent-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [231](../../src/interaction/components/SubagentsPanel.tsx#L231) | JSX button (type=button) | `scribe-subagent-toggle` | `scribe-subagents-panel` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [244](../../src/interaction/components/SubagentsPanel.tsx#L244) | JSX button (type=button) | `scribe-subagent-row` | `scribe-subagent-entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [253](../../src/interaction/components/SubagentsPanel.tsx#L253) | JSX button (type=button) | `scribe-subagent-stop` | `scribe-subagent-entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [255](../../src/interaction/components/SubagentsPanel.tsx#L255) | JSX button (type=button) | `scribe-subagent-more` | `scribe-subagent-entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [272](../../src/interaction/components/SubagentsPanel.tsx#L272) | JSX button (type=button) | — | `scribe-subagent-compose` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [273](../../src/interaction/components/SubagentsPanel.tsx#L273) | JSX button (type=submit) | `mod-cta` | `scribe-subagent-compose` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/components/TaskInput.tsx | [339](../../src/interaction/components/TaskInput.tsx#L339) | JSX button (type=button) | `scribe-compose-action scribe-compose-reference` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [347](../../src/interaction/components/TaskInput.tsx#L347) | JSX button (type=button) | `scribe-compose-action scribe-compose-slash` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [361](../../src/interaction/components/TaskInput.tsx#L361) | JSX button (type=button) | `scribe-compose-action scribe-compose-mode` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [368](../../src/interaction/components/TaskInput.tsx#L368), [370](../../src/interaction/components/TaskInput.tsx#L370) | JSX button (type=button) | `scribe-compose-action` | `scribe-compose-submit` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [374](../../src/interaction/components/TaskInput.tsx#L374) | JSX button (type=button) | `scribe-compose-action scribe-compose-queue-resume` | `scribe-compose-submit` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [381](../../src/interaction/components/TaskInput.tsx#L381) | JSX button (type=busy ? 'button' : 'submit') | `scribe-compose-action scribe-compose-primary` | `scribe-compose-submit` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ToolActivityRow.tsx | [165](../../src/interaction/components/ToolActivityRow.tsx#L165) | JSX button (type=button) | `scribe-tool-more` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TranscriptSelection.tsx | [133](../../src/interaction/components/TranscriptSelection.tsx#L133), [134](../../src/interaction/components/TranscriptSelection.tsx#L134) | JSX button (type=button) | — | `scribe-selection-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TurnNavigator.tsx | [20](../../src/interaction/components/TurnNavigator.tsx#L20) | JSX button (type=button) | `scribe-turn-preview-action` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/credentialLink.ts | [15](../../src/interaction/credentialLink.ts#L15) | DOM button (type=button) | `scribe-secret-button` | `row` | [L3766](../../styles.css#L3766) |
| interaction/credentialLink.ts | [16](../../src/interaction/credentialLink.ts#L16) | DOM button (type=button) | `scribe-secret-unlink` | `row` | [L3776](../../styles.css#L3776) |
| interaction/dataDirectorySettings.ts | [71](../../src/interaction/dataDirectorySettings.ts#L71) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/dataDirectorySettings.ts | [101](../../src/interaction/dataDirectorySettings.ts#L101) | 宿主方法 addButton | `mod-warning` | — | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/mcpServerForm.ts | [31](../../src/interaction/mcpServerForm.ts#L31) | DOM button (type=button) | `scribe-secret-button` | `controls` | [L3766](../../styles.css#L3766) |
| interaction/mcpServerForm.ts | [35](../../src/interaction/mcpServerForm.ts#L35) | DOM button (type=button) | `scribe-secret-unlink` | `controls` | [L3776](../../styles.css#L3776) |
| interaction/mcpServerForm.ts | [80](../../src/interaction/mcpServerForm.ts#L80) | 辅助调用 mcpButton | `scribe-icon-text-button` | `group` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [160](../../src/interaction/mcpServerForm.ts#L160) | 辅助调用 mcpButton | — | `query` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpSettingsControls.ts | [30](../../src/interaction/mcpSettingsControls.ts#L30) | DOM button (type=button) | `[参数 cls]` | `parent` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpSettingsControls.ts | [39](../../src/interaction/mcpSettingsControls.ts#L39) | 辅助调用 mcpButton | — | `group` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpSettingsControls.ts | [54](../../src/interaction/mcpSettingsControls.ts#L54) | DOM button (type=button, role=switch) | — | `parent` | [L5699](../../styles.css#L5699)、[L5712](../../styles.css#L5712)、[L5723](../../styles.css#L5723)、[L5724](../../styles.css#L5724) |
| interaction/oauthInteraction.ts | [55](../../src/interaction/oauthInteraction.ts#L55) | 宿主构造 ButtonComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/oauthInteraction.ts | [56](../../src/interaction/oauthInteraction.ts#L56) | 宿主构造 ButtonComponent | `mod-cta` | `actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/renderChatMedia.ts | [152](../../src/interaction/renderChatMedia.ts#L152) | DOM img / a | `scribe-chat-zoomable` | — | [L2247](../../styles.css#L2247) |
| interaction/skills/dialog.tsx | [14](../../src/interaction/skills/dialog.tsx#L14) | JSX button (type=button) | `clickable-icon` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/dialog.tsx | [50](../../src/interaction/skills/dialog.tsx#L50), [85](../../src/interaction/skills/dialog.tsx#L85) | JSX button (type=button) | — | `scribe-skill-dialog-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/dialog.tsx | [51](../../src/interaction/skills/dialog.tsx#L51), [86](../../src/interaction/skills/dialog.tsx#L86) | JSX button (type=button) | `mod-cta` | `scribe-skill-dialog-actions` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/skills/generalSettings.ts | [32](../../src/interaction/skills/generalSettings.ts#L32), [42](../../src/interaction/skills/generalSettings.ts#L42) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/generalSettings.ts | [49](../../src/interaction/skills/generalSettings.ts#L49) | 宿主方法 addExtraButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [71](../../src/interaction/skills/importDialogs.tsx#L71) | JSX button (type=button) | `scribe-skill-drop` | `scribe-skill-dialog-body` | [L5210](../../styles.css#L5210)、[L5211](../../styles.css#L5211) |
| interaction/skills/importDialogs.tsx | [87](../../src/interaction/skills/importDialogs.tsx#L87), [88](../../src/interaction/skills/importDialogs.tsx#L88), [89](../../src/interaction/skills/importDialogs.tsx#L89), [141](../../src/interaction/skills/importDialogs.tsx#L141) | JSX button | — | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [92](../../src/interaction/skills/importDialogs.tsx#L92) | JSX button | — | `scribe-skill-dialog-body` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [142](../../src/interaction/skills/importDialogs.tsx#L142) | JSX button | `mod-cta` | `scribe-skill-inline` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/skills/importDialogs.tsx | [155](../../src/interaction/skills/importDialogs.tsx#L155) | JSX button | `mod-cta` | `scribe-skill-card scribe-skill-import-row` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/skills/importDialogs.tsx | [201](../../src/interaction/skills/importDialogs.tsx#L201) | JSX button | `mod-cta` | `scribe-skill-dialog-body` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/skills/importDialogs.tsx | [204](../../src/interaction/skills/importDialogs.tsx#L204) | JSX button | `mod-cta` | `scribe-skill-card` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/skills/skillDetails.tsx | [30](../../src/interaction/skills/skillDetails.tsx#L30) | JSX button (type=button, role=switch) | `scribe-skill-switch` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [55](../../src/interaction/skills/skillDetails.tsx#L55) | JSX button (type=button, role=treeitem) | — | — | [L5254](../../styles.css#L5254)、[L5259](../../styles.css#L5259) |
| interaction/skills/skillDetails.tsx | [94](../../src/interaction/skills/skillDetails.tsx#L94) | JSX button | — | `scribe-skill-metadata` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [108](../../src/interaction/skills/skillDetails.tsx#L108) | JSX button | — | `scribe-skill-dependency-head` | [L5214](../../styles.css#L5214) |
| interaction/skills/skillDetails.tsx | [219](../../src/interaction/skills/skillDetails.tsx#L219) | JSX button | `mod-cta` | `scribe-skill-inline` | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/skills/skillDetails.tsx | [229](../../src/interaction/skills/skillDetails.tsx#L229) | JSX button | — | `scribe-skill-page scribe-skill-detail` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [240](../../src/interaction/skills/skillDetails.tsx#L240), [241](../../src/interaction/skills/skillDetails.tsx#L241) | JSX button (type=button, role=radio) | — | `scribe-skill-segments` | [L5263](../../styles.css#L5263) |
| interaction/skills/skillDetails.tsx | [250](../../src/interaction/skills/skillDetails.tsx#L250), [251](../../src/interaction/skills/skillDetails.tsx#L251) | JSX button | — | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [169](../../src/interaction/skills/skillUi.tsx#L169) | JSX button | `scribe-skill-search-clear` | `scribe-skill-search` | [L5177](../../styles.css#L5177) |
| interaction/skills/skillUi.tsx | [171](../../src/interaction/skills/skillUi.tsx#L171) | JSX button (type=button) | — | `scribe-skill-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [174](../../src/interaction/skills/skillUi.tsx#L174) | JSX button (type=button) | `mod-cta` | `scribe-skill-menu-anchor` | [L5178](../../styles.css#L5178)、[L5179](../../styles.css#L5179)、[L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| interaction/skills/skillUi.tsx | [175](../../src/interaction/skills/skillUi.tsx#L175), [180](../../src/interaction/skills/skillUi.tsx#L180), [180](../../src/interaction/skills/skillUi.tsx#L180) | JSX button | — | `scribe-skill-menu` | [L5208](../../styles.css#L5208) |
| interaction/skills/skillUi.tsx | [190](../../src/interaction/skills/skillUi.tsx#L190) | JSX button (type=button) | `scribe-skill-summary` | `scribe-skill-card` | 按插入点查[外观索引](control-style-index.md) |
| interaction/slashActions.tsx | [119](../../src/interaction/slashActions.tsx#L119), [132](../../src/interaction/slashActions.tsx#L132) | DOM button (type=button) | `scribe-slash-mcp-row` | `item` | [L5407](../../styles.css#L5407) |
| interaction/slashActions.tsx | [150](../../src/interaction/slashActions.tsx#L150) | DOM button (type=button) | `scribe-slash-agent-row` | `item` | 按插入点查[外观索引](control-style-index.md) |
| interaction/useChatGoal.tsx | [64](../../src/interaction/useChatGoal.tsx#L64) | 宿主方法 addButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/useChatGoal.tsx | [65](../../src/interaction/useChatGoal.tsx#L65) | 宿主方法 addButton | `mod-cta` | — | [L34](../../styles.css#L34)、[L39](../../styles.css#L39) |
| main.ts | [72](../../src/main.ts#L72) | 宿主方法 addRibbonIcon | — | — | 按插入点查[外观索引](control-style-index.md) |

## 图标按钮

本类覆盖 61 个源码位置。创建或调用形式包括 DOM button、DOM span、JSX Action、JSX IconButton、JSX button、宿主方法 addAction、宿主方法 addExtraButton、宿主方法 addRibbonIcon、宿主构造 ButtonComponent。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ChatView.tsx | [41](../../src/interaction/ChatView.tsx#L41), [42](../../src/interaction/ChatView.tsx#L42) | 宿主方法 addAction | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [131](../../src/interaction/McpSettings.ts#L131) | DOM button (type=button) | `clickable-icon scribe-mcp-reorder` | `row` | [L5667](../../styles.css#L5667) |
| interaction/ModelConfigModal.ts | [506](../../src/interaction/ModelConfigModal.ts#L506) | DOM button (type=button) | `scribe-thinking-add` | `chips` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [544](../../src/interaction/ModelConfigModal.ts#L544) | DOM button (type=button) | — | `chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [136](../../src/interaction/ModelSettings.ts#L136) | 宿主构造 ButtonComponent | `scribe-icon-button` | `actions` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [145](../../src/interaction/ModelSettings.ts#L145) | 宿主构造 ButtonComponent | `scribe-icon-button scribe-danger-icon` | `actions` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [163](../../src/interaction/ModelSettings.ts#L163) | 宿主构造 ButtonComponent | `scribe-icon-button` | `modelActions` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [171](../../src/interaction/ModelSettings.ts#L171) | 宿主构造 ButtonComponent | `scribe-icon-button scribe-danger-icon` | `modelActions` | [L3575](../../styles.css#L3575) |
| interaction/ProviderConfigModal.ts | [602](../../src/interaction/ProviderConfigModal.ts#L602) | 宿主构造 ButtonComponent | `scribe-icon-button` | `meta` | [L3575](../../styles.css#L3575) |
| interaction/ProviderConfigModal.ts | [637](../../src/interaction/ProviderConfigModal.ts#L637), [742](../../src/interaction/ProviderConfigModal.ts#L742) | DOM span | `scribe-model-panel-remove` | — | [L4484](../../styles.css#L4484) |
| interaction/SubagentSettings.ts | [79](../../src/interaction/SubagentSettings.ts#L79) | 宿主方法 addExtraButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatGoalStatus.tsx | [49](../../src/interaction/components/ChatGoalStatus.tsx#L49), [51](../../src/interaction/components/ChatGoalStatus.tsx#L51), [53](../../src/interaction/components/ChatGoalStatus.tsx#L53), [55](../../src/interaction/components/ChatGoalStatus.tsx#L55) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-goal-status-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatNavigation.tsx | [112](../../src/interaction/components/ChatNavigation.tsx#L112) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-history-archive-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [189](../../src/interaction/components/ChatTabBar.tsx#L189) | JSX button (type=button) | `scribe-chat-tab-close` | `scribe-chat-tab-item` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [196](../../src/interaction/components/ChatTabBar.tsx#L196) | JSX button (type=button) | `scribe-chat-tab-action` | `scribe-chat-tab-strip` | [L100](../../styles.css#L100) |
| interaction/components/ChatTurn.tsx | [344](../../src/interaction/components/ChatTurn.tsx#L344), [354](../../src/interaction/components/ChatTurn.tsx#L354) | JSX button (type=button) | `scribe-message-action scribe-reply-copy` | `scribe-message-actions scribe-assistant-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [55](../../src/interaction/components/ContextPicker.tsx#L55) | JSX button (type=button) | `scribe-context-chip-remove` | `scribe-context-chip scribe-chat-quote-chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [72](../../src/interaction/components/ContextPicker.tsx#L72) | JSX button (type=button) | `scribe-context-chip-remove` | `scribe-context-chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [331](../../src/interaction/components/ContextPicker.tsx#L331) | JSX button (type=button) | — | `scribe-reference-search` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [48](../../src/interaction/components/EditableConversation.tsx#L48) | JSX button (type=submit) | `scribe-chat-icon-button` | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [50](../../src/interaction/components/EditableConversation.tsx#L50) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [57](../../src/interaction/components/EditableConversation.tsx#L57), [62](../../src/interaction/components/EditableConversation.tsx#L62) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-history-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [65](../../src/interaction/components/EditableConversation.tsx#L65) | JSX button (type=button) | `scribe-chat-icon-button scribe-conversation-delete` | `scribe-history-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionModePicker.tsx | [61](../../src/interaction/components/ExecutionModePicker.tsx#L61) | JSX button (type=button) | `scribe-compose-action scribe-compose-execution` | `scribe-execution-picker` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionView.tsx | [152](../../src/interaction/components/ExecutionView.tsx#L152) | JSX button (type=button) | `scribe-chat-jump` | `scribe-execution-view` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/JumpNavigator.tsx | [125](../../src/interaction/components/JumpNavigator.tsx#L125) | JSX button (type=button) | `scribe-turn-nav-toggle` | `scribe-turn-navigator` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/QueuedMessages.tsx | [98](../../src/interaction/components/QueuedMessages.tsx#L98) | JSX button (type=button) | `scribe-compose-action scribe-queue-action` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/QueuedMessages.tsx | [208](../../src/interaction/components/QueuedMessages.tsx#L208), [215](../../src/interaction/components/QueuedMessages.tsx#L215), [220](../../src/interaction/components/QueuedMessages.tsx#L220), [223](../../src/interaction/components/QueuedMessages.tsx#L223), [225](../../src/interaction/components/QueuedMessages.tsx#L225), [229](../../src/interaction/components/QueuedMessages.tsx#L229) | JSX Action | `scribe-compose-action scribe-queue-action` | `scribe-queue-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [58](../../src/interaction/components/SkillTextArea.tsx#L58) | JSX button (type=button, role=switch) | — | `scribe-skill-menu-row` | [L5158](../../styles.css#L5158) |
| interaction/components/SkillTextArea.tsx | [286](../../src/interaction/components/SkillTextArea.tsx#L286) | JSX button (type=button) | — | `scribe-skill-menu-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [208](../../src/interaction/components/SlashSuggestions.tsx#L208), [210](../../src/interaction/components/SlashSuggestions.tsx#L210) | JSX button (type=button) | — | `scribe-slash-panel-head` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [76](../../src/interaction/components/SubagentsPanel.tsx#L76) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-subagent-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [255](../../src/interaction/components/SubagentsPanel.tsx#L255) | JSX button (type=button) | `scribe-subagent-more` | `scribe-subagent-entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [339](../../src/interaction/components/TaskInput.tsx#L339) | JSX button (type=button) | `scribe-compose-action scribe-compose-reference` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [347](../../src/interaction/components/TaskInput.tsx#L347) | JSX button (type=button) | `scribe-compose-action scribe-compose-slash` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [368](../../src/interaction/components/TaskInput.tsx#L368), [370](../../src/interaction/components/TaskInput.tsx#L370) | JSX button (type=button) | `scribe-compose-action` | `scribe-compose-submit` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [381](../../src/interaction/components/TaskInput.tsx#L381) | JSX button (type=busy ? 'button' : 'submit') | `scribe-compose-action scribe-compose-primary` | `scribe-compose-submit` | 按插入点查[外观索引](control-style-index.md) |
| interaction/credentialLink.ts | [16](../../src/interaction/credentialLink.ts#L16) | DOM button (type=button) | `scribe-secret-unlink` | `row` | [L3776](../../styles.css#L3776) |
| interaction/mcpServerForm.ts | [35](../../src/interaction/mcpServerForm.ts#L35) | DOM button (type=button) | `scribe-secret-unlink` | `controls` | [L3776](../../styles.css#L3776) |
| interaction/skills/dialog.tsx | [14](../../src/interaction/skills/dialog.tsx#L14) | JSX button (type=button) | `clickable-icon` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/generalSettings.ts | [49](../../src/interaction/skills/generalSettings.ts#L49) | 宿主方法 addExtraButton | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [207](../../src/interaction/skills/skillDetails.tsx#L207) | JSX IconButton | `clickable-icon` | `scribe-skill-detail-head` | [L5234](../../styles.css#L5234) |
| interaction/skills/skillDetails.tsx | [220](../../src/interaction/skills/skillDetails.tsx#L220) | JSX IconButton | `clickable-icon` | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [169](../../src/interaction/skills/skillUi.tsx#L169) | JSX button | `scribe-skill-search-clear` | `scribe-skill-search` | [L5177](../../styles.css#L5177) |
| interaction/skills/skillUi.tsx | [198](../../src/interaction/skills/skillUi.tsx#L198), [199](../../src/interaction/skills/skillUi.tsx#L199) | JSX IconButton | `clickable-icon` | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |
| main.ts | [72](../../src/main.ts#L72) | 宿主方法 addRibbonIcon | — | — | 按插入点查[外观索引](control-style-index.md) |

## 图标

本类覆盖 147 个源码位置。创建或调用形式包括 DOM img、DOM span、DOM svg、JSX ChatIcon、JSX ProviderIcon、JSX SkillIcon、品牌图标 paintProviderIcon、宿主图标 setIcon。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/McpSettings.ts | [21](../../src/interaction/McpSettings.ts#L21) | 宿主图标 setIcon | — | `add.createSpan({ cls: 'scribe-icon-text-icon', attr: { 'aria-hidden': 'true` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [44](../../src/interaction/McpSettings.ts#L44) | 宿主图标 setIcon | — | `plus` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [45](../../src/interaction/McpSettings.ts#L45) | 宿主图标 setIcon | — | `file-json` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [46](../../src/interaction/McpSettings.ts#L46) | 宿主图标 setIcon | — | `clipboard-copy` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [135](../../src/interaction/McpSettings.ts#L135) | 宿主图标 setIcon | — | `handle` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettingsEditor.ts | [106](../../src/interaction/McpSettingsEditor.ts#L106) | 宿主图标 setIcon | — | `icon` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [433](../../src/interaction/ModelConfigModal.ts#L433), [484](../../src/interaction/ModelConfigModal.ts#L484) | 宿主图标 setIcon | — | `button.createSpan({ attr: { 'aria-hidden': 'true' } })` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [509](../../src/interaction/ModelConfigModal.ts#L509) | 宿主图标 setIcon | — | `trigger` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [546](../../src/interaction/ModelConfigModal.ts#L546) | 宿主图标 setIcon | — | `remove` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [70](../../src/interaction/ModelSettings.ts#L70) | 宿主图标 setIcon | — | `addProvIcon` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [105](../../src/interaction/ModelSettings.ts#L105) | 宿主图标 setIcon | — | `chevron` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [107](../../src/interaction/ModelSettings.ts#L107), [371](../../src/interaction/ModelSettings.ts#L371) | 品牌图标 paintProviderIcon | — | `tile` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [137](../../src/interaction/ModelSettings.ts#L137) | 宿主图标 setIcon | `scribe-icon-button` | `settings-2` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [146](../../src/interaction/ModelSettings.ts#L146) | 宿主图标 setIcon | `scribe-icon-button scribe-danger-icon` | `trash-2` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [164](../../src/interaction/ModelSettings.ts#L164) | 宿主图标 setIcon | `scribe-icon-button` | `pencil` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [172](../../src/interaction/ModelSettings.ts#L172) | 宿主图标 setIcon | `scribe-icon-button scribe-danger-icon` | `x` | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [335](../../src/interaction/ModelSettings.ts#L335) | 宿主图标 setIcon | — | `tile` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [341](../../src/interaction/ModelSettings.ts#L341), [382](../../src/interaction/ModelSettings.ts#L382) | 宿主图标 setIcon | — | `plus` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [525](../../src/interaction/ProviderConfigModal.ts#L525) | 宿主图标 setIcon | — | `chevron` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [603](../../src/interaction/ProviderConfigModal.ts#L603) | 宿主图标 setIcon | `scribe-icon-button` | `pencil` | [L3575](../../styles.css#L3575) |
| interaction/ProviderConfigModal.ts | [638](../../src/interaction/ProviderConfigModal.ts#L638), [743](../../src/interaction/ProviderConfigModal.ts#L743) | 宿主图标 setIcon | — | `remove` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ServiceSettings.ts | [194](../../src/interaction/ServiceSettings.ts#L194) | 宿主图标 setIcon | — | `chevron` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [79](../../src/interaction/SubagentSettings.ts#L79) | 宿主图标 setIcon | — | `trash-2` | 按插入点查[外观索引](control-style-index.md) |
| interaction/WritingRulesSettings.ts | [40](../../src/interaction/WritingRulesSettings.ts#L40) | 宿主图标 setIcon | — | `arrow` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ActivityDisclosure.tsx | [37](../../src/interaction/components/ActivityDisclosure.tsx#L37) | JSX ChatIcon | `scribe-chat-icon` | `scribe-activity-heading` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ActivityDisclosure.tsx | [42](../../src/interaction/components/ActivityDisclosure.tsx#L42) | JSX ChatIcon | `scribe-chat-icon` | `scribe-activity-chevron` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ApprovalView.tsx | [37](../../src/interaction/components/ApprovalView.tsx#L37) | JSX ChatIcon | `scribe-chat-icon` | `scribe-approval-warning` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/BackgroundShellJobs.tsx | [113](../../src/interaction/components/BackgroundShellJobs.tsx#L113) | JSX ChatIcon | `scribe-chat-icon` | `scribe-job-chevron-box` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/BackgroundShellJobs.tsx | [180](../../src/interaction/components/BackgroundShellJobs.tsx#L180) | JSX ChatIcon | `scribe-chat-icon` | `scribe-job-stop${kill.state === 'armed' ? ' is-armed' : ''}${kill.state === 'failed' ? ' is-failed' : ''}` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/BackgroundShellJobs.tsx | [538](../../src/interaction/components/BackgroundShellJobs.tsx#L538) | JSX ChatIcon | `scribe-chat-icon` | `scribe-job-activity` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/BackgroundShellJobs.tsx | [597](../../src/interaction/components/BackgroundShellJobs.tsx#L597) | JSX ChatIcon | `scribe-chat-icon` | `scribe-job-section-chevron${settledExpanded ? ' is-open' : ''}` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatGoalStatus.tsx | [42](../../src/interaction/components/ChatGoalStatus.tsx#L42) | JSX ChatIcon | `scribe-chat-icon` | `scribe-goal-status-icon` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatGoalStatus.tsx | [45](../../src/interaction/components/ChatGoalStatus.tsx#L45) | JSX ChatIcon | `scribe-chat-icon` | `scribe-goal-status-chevron` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatGoalStatus.tsx | [50](../../src/interaction/components/ChatGoalStatus.tsx#L50), [52](../../src/interaction/components/ChatGoalStatus.tsx#L52), [54](../../src/interaction/components/ChatGoalStatus.tsx#L54), [56](../../src/interaction/components/ChatGoalStatus.tsx#L56) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-icon-button` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatIcon.tsx | [6](../../src/interaction/components/ChatIcon.tsx#L6) | 宿主图标 setIcon | — | `element` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatModelPicker.tsx | [28](../../src/interaction/components/ChatModelPicker.tsx#L28) | 品牌图标 paintProviderIcon | — | `element` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [146](../../src/interaction/components/ChatModelPicker.tsx#L146) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-model` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatModelPicker.tsx | [162](../../src/interaction/components/ChatModelPicker.tsx#L162) | JSX ProviderIcon | — | `scribe-chat-provider-trigger` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [162](../../src/interaction/components/ChatModelPicker.tsx#L162) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-provider-trigger` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatModelPicker.tsx | [171](../../src/interaction/components/ChatModelPicker.tsx#L171) | JSX ProviderIcon | — | `scribe-chat-provider-options` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [171](../../src/interaction/components/ChatModelPicker.tsx#L171) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-provider-options` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatModelPicker.tsx | [178](../../src/interaction/components/ChatModelPicker.tsx#L178) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-model-search` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatModelPicker.tsx | [196](../../src/interaction/components/ChatModelPicker.tsx#L196) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-model-options` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatNavigation.tsx | [28](../../src/interaction/components/ChatNavigation.tsx#L28) | JSX ChatIcon | `scribe-chat-icon` | `scribe-conversation-row` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatNavigation.tsx | [113](../../src/interaction/components/ChatNavigation.tsx#L113) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-icon-button` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatNavigation.tsx | [117](../../src/interaction/components/ChatNavigation.tsx#L117), [117](../../src/interaction/components/ChatNavigation.tsx#L117) | JSX ChatIcon | `scribe-chat-icon` | `scribe-history-archive-entry` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTabBar.tsx | [103](../../src/interaction/components/ChatTabBar.tsx#L103) | 宿主图标 setIcon | — | `pencil` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [105](../../src/interaction/components/ChatTabBar.tsx#L105) | 宿主图标 setIcon | — | `x` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [186](../../src/interaction/components/ChatTabBar.tsx#L186) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-tab-select` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTabBar.tsx | [191](../../src/interaction/components/ChatTabBar.tsx#L191) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-tab-close` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTabBar.tsx | [203](../../src/interaction/components/ChatTabBar.tsx#L203) | 宿主图标 setIcon | — | `tab.status ? statusIcons[tab.status] : 'message-circle'` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [209](../../src/interaction/components/ChatTabBar.tsx#L209) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-tab-action` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTaskProgress.tsx | [19](../../src/interaction/components/ChatTaskProgress.tsx#L19) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-task-mark` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTurn.tsx | [104](../../src/interaction/components/ChatTurn.tsx#L104), [108](../../src/interaction/components/ChatTurn.tsx#L108), [117](../../src/interaction/components/ChatTurn.tsx#L117), [124](../../src/interaction/components/ChatTurn.tsx#L124) | JSX ChatIcon | `scribe-chat-icon` | `scribe-message-chip` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTurn.tsx | [138](../../src/interaction/components/ChatTurn.tsx#L138), [141](../../src/interaction/components/ChatTurn.tsx#L141), [342](../../src/interaction/components/ChatTurn.tsx#L342) | JSX ChatIcon | `scribe-chat-icon` | `scribe-message-action` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTurn.tsx | [156](../../src/interaction/components/ChatTurn.tsx#L156) | JSX ChatIcon | `scribe-chat-icon` | `scribe-process-summary` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTurn.tsx | [180](../../src/interaction/components/ChatTurn.tsx#L180) | JSX ChatIcon | `scribe-chat-icon` | `scribe-timeline-notice` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ChatTurn.tsx | [346](../../src/interaction/components/ChatTurn.tsx#L346), [355](../../src/interaction/components/ChatTurn.tsx#L355) | JSX ChatIcon | `scribe-chat-icon` | `scribe-message-action scribe-reply-copy` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ContextPicker.tsx | [52](../../src/interaction/components/ContextPicker.tsx#L52) | JSX ChatIcon | `scribe-chat-icon` | `scribe-selection-preview` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ContextPicker.tsx | [59](../../src/interaction/components/ContextPicker.tsx#L59), [86](../../src/interaction/components/ContextPicker.tsx#L86) | JSX ChatIcon | `scribe-chat-icon` | `scribe-context-chip-remove` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ContextPicker.tsx | [66](../../src/interaction/components/ContextPicker.tsx#L66) | JSX ChatIcon | `scribe-chat-icon` | `scribe-context-chips` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ContextPicker.tsx | [333](../../src/interaction/components/ContextPicker.tsx#L333) | JSX ChatIcon | `scribe-chat-icon` | `scribe-reference-search` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ContextPicker.tsx | [351](../../src/interaction/components/ContextPicker.tsx#L351) | JSX ChatIcon | `scribe-chat-icon` | `scribe-context-popover scribe-reference-menu` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/EditableConversation.tsx | [49](../../src/interaction/components/EditableConversation.tsx#L49), [51](../../src/interaction/components/EditableConversation.tsx#L51), [61](../../src/interaction/components/EditableConversation.tsx#L61), [64](../../src/interaction/components/EditableConversation.tsx#L64) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-icon-button` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/EditableConversation.tsx | [67](../../src/interaction/components/EditableConversation.tsx#L67) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-icon-button scribe-conversation-delete` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ExecutionModePicker.tsx | [70](../../src/interaction/components/ExecutionModePicker.tsx#L70) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-action scribe-compose-execution` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ExecutionModePicker.tsx | [80](../../src/interaction/components/ExecutionModePicker.tsx#L80), [85](../../src/interaction/components/ExecutionModePicker.tsx#L85) | JSX ChatIcon | `scribe-chat-icon` | `scribe-context-popover scribe-execution-menu` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ExecutionView.tsx | [161](../../src/interaction/components/ExecutionView.tsx#L161) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-jump` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/JumpNavigator.tsx | [127](../../src/interaction/components/JumpNavigator.tsx#L127) | JSX ChatIcon | `scribe-chat-icon` | `scribe-turn-nav-toggle` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/MetricPopover.tsx | [133](../../src/interaction/components/MetricPopover.tsx#L133) | JSX ChatIcon | `scribe-chat-icon` | `scribe-metric-label` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/MetricPopover.tsx | [139](../../src/interaction/components/MetricPopover.tsx#L139) | JSX ChatIcon | `scribe-chat-icon` | `scribe-metric-panel` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/QueuedMessages.tsx | [87](../../src/interaction/components/QueuedMessages.tsx#L87) | JSX ChatIcon | `scribe-chat-icon` | `scribe-queue-file` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/QueuedMessages.tsx | [101](../../src/interaction/components/QueuedMessages.tsx#L101) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-action scribe-queue-action` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/QueuedMessages.tsx | [176](../../src/interaction/components/QueuedMessages.tsx#L176) | JSX ChatIcon | `scribe-chat-icon` | `scribe-queue-heading` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/QueuedMessages.tsx | [197](../../src/interaction/components/QueuedMessages.tsx#L197) | JSX ChatIcon | `scribe-chat-icon` | `scribe-queue-row` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SkillActivityRow.tsx | [69](../../src/interaction/components/SkillActivityRow.tsx#L69) | JSX ChatIcon | `scribe-chat-icon` | `scribe-tool-status` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SkillTextArea.tsx | [60](../../src/interaction/components/SkillTextArea.tsx#L60) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-menu-row` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SkillTextArea.tsx | [222](../../src/interaction/components/SkillTextArea.tsx#L222) | JSX ChatIcon | `scribe-chat-icon` | `scribe-target-mention-icon` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SkillTextArea.tsx | [286](../../src/interaction/components/SkillTextArea.tsx#L286) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-menu-header` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SlashSuggestions.tsx | [208](../../src/interaction/components/SlashSuggestions.tsx#L208), [210](../../src/interaction/components/SlashSuggestions.tsx#L210) | JSX ChatIcon | `scribe-chat-icon` | `scribe-slash-panel-head` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SlashSuggestions.tsx | [440](../../src/interaction/components/SlashSuggestions.tsx#L440), [443](../../src/interaction/components/SlashSuggestions.tsx#L443) | JSX ChatIcon | `scribe-chat-icon` | `scribe-context-popover scribe-slash-suggestions` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SubagentRequests.tsx | [59](../../src/interaction/components/SubagentRequests.tsx#L59) | JSX ChatIcon | `scribe-chat-icon` | `scribe-message-action scribe-subagent-request-source` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SubagentRequests.tsx | [67](../../src/interaction/components/SubagentRequests.tsx#L67) | JSX ChatIcon | `scribe-chat-icon` | `scribe-approval-warning` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SubagentsPanel.tsx | [51](../../src/interaction/components/SubagentsPanel.tsx#L51) | JSX ChatIcon | `scribe-chat-icon` | `scribe-timeline-notice` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SubagentsPanel.tsx | [77](../../src/interaction/components/SubagentsPanel.tsx#L77) | JSX ChatIcon | `scribe-chat-icon` | `scribe-chat-icon-button` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SubagentsPanel.tsx | [108](../../src/interaction/components/SubagentsPanel.tsx#L108) | JSX ChatIcon | `scribe-chat-icon` | `scribe-agent-mark` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SubagentsPanel.tsx | [254](../../src/interaction/components/SubagentsPanel.tsx#L254) | JSX ChatIcon | `scribe-chat-icon` | `scribe-subagent-stop` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/SubagentsPanel.tsx | [257](../../src/interaction/components/SubagentsPanel.tsx#L257) | JSX ChatIcon | `scribe-chat-icon` | `scribe-subagent-more` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/TaskInput.tsx | [346](../../src/interaction/components/TaskInput.tsx#L346) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-action scribe-compose-reference` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/TaskInput.tsx | [355](../../src/interaction/components/TaskInput.tsx#L355) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-action scribe-compose-slash` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/TaskInput.tsx | [364](../../src/interaction/components/TaskInput.tsx#L364), [364](../../src/interaction/components/TaskInput.tsx#L364) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-mode-icon` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/TaskInput.tsx | [369](../../src/interaction/components/TaskInput.tsx#L369), [372](../../src/interaction/components/TaskInput.tsx#L372) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-action` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/TaskInput.tsx | [385](../../src/interaction/components/TaskInput.tsx#L385) | JSX ChatIcon | `scribe-chat-icon` | `scribe-compose-action scribe-compose-primary` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/ToolActivityRow.tsx | [95](../../src/interaction/components/ToolActivityRow.tsx#L95) | JSX ChatIcon | `scribe-chat-icon` | `scribe-tool-status` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/components/WorkingRow.tsx | [28](../../src/interaction/components/WorkingRow.tsx#L28) | JSX ChatIcon | `scribe-chat-icon` | `scribe-timeline-activity` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/credentialLink.ts | [19](../../src/interaction/credentialLink.ts#L19) | 宿主图标 setIcon | — | `unlink` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [36](../../src/interaction/mcpServerForm.ts#L36) | 宿主图标 setIcon | — | `remove` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpSettingsControls.ts | [31](../../src/interaction/mcpSettingsControls.ts#L31) | 宿主图标 setIcon | — | `button.createSpan({ cls: 'scribe-icon-text-icon', attr: { 'aria-hidden': 't` | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelCapabilityIcons.ts | [65](../../src/interaction/modelCapabilityIcons.ts#L65) | 宿主图标 setIcon | — | `badge` | 按插入点查[外观索引](control-style-index.md) |
| interaction/paintProviderIcon.ts | [7](../../src/interaction/paintProviderIcon.ts#L7) | DOM img | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/paintProviderIcon.ts | [15](../../src/interaction/paintProviderIcon.ts#L15) | DOM svg | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/settingsHelp.ts | [7](../../src/interaction/settingsHelp.ts#L7) | DOM span | `scribe-setting-help` | — | [L3260](../../styles.css#L3260) |
| interaction/settingsHelp.ts | [8](../../src/interaction/settingsHelp.ts#L8) | 宿主图标 setIcon | — | `help` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/dialog.tsx | [15](../../src/interaction/skills/dialog.tsx#L15) | JSX ChatIcon | `scribe-chat-icon` | `clickable-icon` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/generalSettings.ts | [49](../../src/interaction/skills/generalSettings.ts#L49) | 宿主图标 setIcon | — | `x` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [84](../../src/interaction/skills/importDialogs.tsx#L84) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-drop` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/importDialogs.tsx | [87](../../src/interaction/skills/importDialogs.tsx#L87), [88](../../src/interaction/skills/importDialogs.tsx#L88), [89](../../src/interaction/skills/importDialogs.tsx#L89) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-inline` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillDetails.tsx | [53](../../src/interaction/skills/skillDetails.tsx#L53), [55](../../src/interaction/skills/skillDetails.tsx#L55) | JSX ChatIcon | `scribe-chat-icon` | — | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillDetails.tsx | [74](../../src/interaction/skills/skillDetails.tsx#L74) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-metadata` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillDetails.tsx | [89](../../src/interaction/skills/skillDetails.tsx#L89) | JSX ChatIcon | `scribe-chat-icon` | `scribe-setting-help` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillDetails.tsx | [108](../../src/interaction/skills/skillDetails.tsx#L108) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-dependency-head` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillDetails.tsx | [208](../../src/interaction/skills/skillDetails.tsx#L208) | JSX SkillIcon | — | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [219](../../src/interaction/skills/skillDetails.tsx#L219) | JSX ChatIcon | `scribe-chat-icon` | `mod-cta` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillDetails.tsx | [231](../../src/interaction/skills/skillDetails.tsx#L231) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-doc-head` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillUi.tsx | [169](../../src/interaction/skills/skillUi.tsx#L169) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-search-clear` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillUi.tsx | [170](../../src/interaction/skills/skillUi.tsx#L170) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-search` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillUi.tsx | [171](../../src/interaction/skills/skillUi.tsx#L171) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-actions` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillUi.tsx | [174](../../src/interaction/skills/skillUi.tsx#L174) | JSX ChatIcon | `scribe-chat-icon` | `mod-cta` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillUi.tsx | [191](../../src/interaction/skills/skillUi.tsx#L191) | JSX SkillIcon | — | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [194](../../src/interaction/skills/skillUi.tsx#L194) | JSX ChatIcon | `scribe-chat-icon` | `scribe-setting-help` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |
| interaction/skills/skillUi.tsx | [201](../../src/interaction/skills/skillUi.tsx#L201) | JSX ChatIcon | `scribe-chat-icon` | `scribe-skill-empty` | [L867](../../styles.css#L867)、[L874](../../styles.css#L874) |

## 单行输入

本类覆盖 52 个源码位置。创建或调用形式包括 DOM input、JSX input、宿主方法 addText、辅助调用 input、辅助调用 mcpSearch。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ContextPreferences.ts | [11](../../src/interaction/ContextPreferences.ts#L11) | 宿主方法 addText | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [57](../../src/interaction/McpSettings.ts#L57) | DOM input (type=number) | — | `thresholdLabel` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [97](../../src/interaction/McpSettings.ts#L97) | 辅助调用 mcpSearch | — | `toolbar` | [L5576](../../styles.css#L5576) |
| interaction/McpSettingsEditor.ts | [71](../../src/interaction/McpSettingsEditor.ts#L71) | 辅助调用 mcpSearch | — | `tools` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [231](../../src/interaction/ModelConfigModal.ts#L231) | DOM input (type=text) | `scribe-full-input` | `modelControl` | [L3819](../../styles.css#L3819) |
| interaction/ModelConfigModal.ts | [247](../../src/interaction/ModelConfigModal.ts#L247) | DOM input (type=text) | `scribe-full-input` | `baseUrlControl` | [L3819](../../styles.css#L3819) |
| interaction/ModelConfigModal.ts | [513](../../src/interaction/ModelConfigModal.ts#L513) | DOM input (type=text) | — | `entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [582](../../src/interaction/ModelConfigModal.ts#L582) | DOM input (type=text) | `scribe-custom-number` | `container` | [L4594](../../styles.css#L4594) |
| interaction/ModelSettings.ts | [267](../../src/interaction/ModelSettings.ts#L267) | DOM input (type=search) | `scribe-provider-search` | `this.contentEl` | [L3432](../../styles.css#L3432) |
| interaction/ProviderConfigModal.ts | [299](../../src/interaction/ProviderConfigModal.ts#L299) | DOM input (type=text) | `scribe-full-input` | `nameControl` | [L3819](../../styles.css#L3819) |
| interaction/ProviderConfigModal.ts | [350](../../src/interaction/ProviderConfigModal.ts#L350) | DOM input (type=text) | `scribe-full-input` | `baseUrlControl` | [L3819](../../styles.css#L3819) |
| interaction/ProviderConfigModal.ts | [533](../../src/interaction/ProviderConfigModal.ts#L533) | DOM input (type=search) | `scribe-provider-search` | `panel` | [L3432](../../styles.css#L3432) |
| interaction/ProviderConfigModal.ts | [538](../../src/interaction/ProviderConfigModal.ts#L538) | DOM input (type=text) | `scribe-full-input` | `manualRow` | [L3819](../../styles.css#L3819) |
| interaction/ServiceSettings.ts | [201](../../src/interaction/ServiceSettings.ts#L201) | 宿主方法 addText | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [227](../../src/interaction/SettingsTab.ts#L227) | 宿主方法 addText | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [45](../../src/interaction/SubagentSettings.ts#L45), [109](../../src/interaction/SubagentSettings.ts#L109), [113](../../src/interaction/SubagentSettings.ts#L113) | 宿主方法 addText | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [179](../../src/interaction/components/ChatModelPicker.tsx#L179) | JSX input (type=search) | — | `scribe-chat-model-search` | [L1092](../../styles.css#L1092) |
| interaction/components/ChatTabBar.tsx | [157](../../src/interaction/components/ChatTabBar.tsx#L157) | JSX input (type=text) | `scribe-chat-tab-rename` | `scribe-chat-tab-item` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [335](../../src/interaction/components/ContextPicker.tsx#L335) | JSX input (type=text, role=combobox) | — | `scribe-reference-search` | [L1344](../../styles.css#L1344) |
| interaction/components/ContextPicker.tsx | [387](../../src/interaction/components/ContextPicker.tsx#L387) | JSX input (type=text) | — | `scribe-context-path` | [L1544](../../styles.css#L1544) |
| interaction/components/EditableConversation.tsx | [46](../../src/interaction/components/EditableConversation.tsx#L46) | JSX input (type=text) | — | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [285](../../src/interaction/components/SkillTextArea.tsx#L285) | JSX input | — | `scribe-skill-menu-header` | [L5135](../../styles.css#L5135) |
| interaction/components/SlashSkillPanel.tsx | [61](../../src/interaction/components/SlashSkillPanel.tsx#L61) | JSX input (type=search) | `scribe-slash-panel-field` | — | [L5443](../../styles.css#L5443) |
| interaction/components/SlashSuggestions.tsx | [213](../../src/interaction/components/SlashSuggestions.tsx#L213) | JSX input (type=search) | `scribe-slash-panel-field` | `scribe-slash-panel` | [L5443](../../styles.css#L5443) |
| interaction/components/SlashSuggestions.tsx | [232](../../src/interaction/components/SlashSuggestions.tsx#L232) | JSX input (type=text) | `scribe-slash-panel-field` | `scribe-slash-panel` | [L5443](../../styles.css#L5443) |
| interaction/mcpServerForm.ts | [14](../../src/interaction/mcpServerForm.ts#L14) | DOM input (type=options.type ?? 'text') | — | `field(parent, name, options.wide, options.hint)` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [69](../../src/interaction/mcpServerForm.ts#L69) | DOM input (type=text) | `scribe-mcp-secret-name` | `row` | [L5746](../../styles.css#L5746) |
| interaction/mcpServerForm.ts | [128](../../src/interaction/mcpServerForm.ts#L128), [137](../../src/interaction/mcpServerForm.ts#L137) | 辅助调用 input | — | `parent` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [140](../../src/interaction/mcpServerForm.ts#L140), [146](../../src/interaction/mcpServerForm.ts#L146) | 辅助调用 input | — | `local` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [155](../../src/interaction/mcpServerForm.ts#L155) | 辅助调用 input | — | `remote` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [169](../../src/interaction/mcpServerForm.ts#L169), [170](../../src/interaction/mcpServerForm.ts#L170), [174](../../src/interaction/mcpServerForm.ts#L174) | 辅助调用 input | — | `authFields` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [181](../../src/interaction/mcpServerForm.ts#L181), [182](../../src/interaction/mcpServerForm.ts#L182) | 辅助调用 input | — | `advancedFields` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpSettingsControls.ts | [48](../../src/interaction/mcpSettingsControls.ts#L48) | DOM input (type=search) | — | `container` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mediaSettingsUi.ts | [22](../../src/interaction/mediaSettingsUi.ts#L22) | 宿主方法 addText | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelConfigFields.ts | [59](../../src/interaction/modelConfigFields.ts#L59) | DOM input (type=text) | `scribe-full-input` | `custom` | [L3819](../../styles.css#L3819) |
| interaction/modelConfigFields.ts | [93](../../src/interaction/modelConfigFields.ts#L93) | DOM input (type=text) | `scribe-full-input` | `voiceField` | [L3819](../../styles.css#L3819) |
| interaction/modelConfigFields.ts | [130](../../src/interaction/modelConfigFields.ts#L130) | DOM input (type=number) | `scribe-full-input` | `formField(fields, label)` | [L3819](../../styles.css#L3819) |
| interaction/modelConfigFields.ts | [180](../../src/interaction/modelConfigFields.ts#L180) | DOM input (type=number ? 'number' : 'text') | `scribe-full-input` | `control` | [L3819](../../styles.css#L3819) |
| interaction/oauthInteraction.ts | [40](../../src/interaction/oauthInteraction.ts#L40) | DOM input (type=this.prompt.type === 'secret' ? 'password' : 'text') | `scribe-full-input` | `this.contentEl` | [L3819](../../styles.css#L3819) |
| interaction/oauthInteraction.ts | [109](../../src/interaction/oauthInteraction.ts#L109) | DOM input (type=text) | — | `label` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/generalSettings.ts | [30](../../src/interaction/skills/generalSettings.ts#L30), [55](../../src/interaction/skills/generalSettings.ts#L55) | 宿主方法 addText | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [91](../../src/interaction/skills/importDialogs.tsx#L91) | JSX input | — | `scribe-skill-dialog-body` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [84](../../src/interaction/skills/skillDetails.tsx#L84) | JSX input | — | `scribe-skill-field` | [L5224](../../styles.css#L5224) |
| interaction/skills/skillUi.tsx | [167](../../src/interaction/skills/skillUi.tsx#L167) | JSX input (type=text) | — | `scribe-skill-search` | [L5176](../../styles.css#L5176) |

## 搜索

本类覆盖 11 个源码位置。创建或调用形式包括 DOM input、JSX input、辅助调用 mcpSearch。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/McpSettings.ts | [97](../../src/interaction/McpSettings.ts#L97) | 辅助调用 mcpSearch | — | `toolbar` | [L5576](../../styles.css#L5576) |
| interaction/McpSettingsEditor.ts | [71](../../src/interaction/McpSettingsEditor.ts#L71) | 辅助调用 mcpSearch | — | `tools` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [267](../../src/interaction/ModelSettings.ts#L267) | DOM input (type=search) | `scribe-provider-search` | `this.contentEl` | [L3432](../../styles.css#L3432) |
| interaction/ProviderConfigModal.ts | [533](../../src/interaction/ProviderConfigModal.ts#L533) | DOM input (type=search) | `scribe-provider-search` | `panel` | [L3432](../../styles.css#L3432) |
| interaction/components/ChatModelPicker.tsx | [179](../../src/interaction/components/ChatModelPicker.tsx#L179) | JSX input (type=search) | — | `scribe-chat-model-search` | [L1092](../../styles.css#L1092) |
| interaction/components/ContextPicker.tsx | [335](../../src/interaction/components/ContextPicker.tsx#L335) | JSX input (type=text, role=combobox) | — | `scribe-reference-search` | [L1344](../../styles.css#L1344) |
| interaction/components/SkillTextArea.tsx | [285](../../src/interaction/components/SkillTextArea.tsx#L285) | JSX input | — | `scribe-skill-menu-header` | [L5135](../../styles.css#L5135) |
| interaction/components/SlashSkillPanel.tsx | [61](../../src/interaction/components/SlashSkillPanel.tsx#L61) | JSX input (type=search) | `scribe-slash-panel-field` | — | [L5443](../../styles.css#L5443) |
| interaction/components/SlashSuggestions.tsx | [213](../../src/interaction/components/SlashSuggestions.tsx#L213) | JSX input (type=search) | `scribe-slash-panel-field` | `scribe-slash-panel` | [L5443](../../styles.css#L5443) |
| interaction/mcpSettingsControls.ts | [48](../../src/interaction/mcpSettingsControls.ts#L48) | DOM input (type=search) | — | `container` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [167](../../src/interaction/skills/skillUi.tsx#L167) | JSX input (type=text) | — | `scribe-skill-search` | [L5176](../../styles.css#L5176) |

## 多行输入

本类覆盖 21 个源码位置。创建或调用形式包括 DOM textarea、JSX SkillTextArea、JSX textarea、宿主方法 addTextArea、辅助调用 textarea。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ContextPreferences.ts | [13](../../src/interaction/ContextPreferences.ts#L13) | 宿主方法 addTextArea | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [199](../../src/interaction/McpSettings.ts#L199) | DOM textarea | `scribe-mcp-code` | `label` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [117](../../src/interaction/SubagentSettings.ts#L117) | 宿主方法 addTextArea | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/WritingRulesSettings.ts | [54](../../src/interaction/WritingRulesSettings.ts#L54) | DOM textarea | `scribe-instructions-input` | `body` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatPlanCard.tsx | [31](../../src/interaction/components/ChatPlanCard.tsx#L31) | JSX textarea | — | `scribe-task-card-plan` | [L3983](../../styles.css#L3983) |
| interaction/components/QueuedMessages.tsx | [201](../../src/interaction/components/QueuedMessages.tsx#L201) | JSX SkillTextArea | `scribe-queue-editor` | `scribe-queue-row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [227](../../src/interaction/components/SkillTextArea.tsx#L227) | JSX textarea | — | `scribe-composer-skill-field` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [225](../../src/interaction/components/SlashSuggestions.tsx#L225) | JSX textarea | `scribe-slash-panel-field` | `scribe-slash-panel` | [L5443](../../styles.css#L5443) |
| interaction/components/SubagentsPanel.tsx | [270](../../src/interaction/components/SubagentsPanel.tsx#L270) | JSX textarea | — | `scribe-subagent-compose` | [L4967](../../styles.css#L4967) |
| interaction/components/TaskInput.tsx | [272](../../src/interaction/components/TaskInput.tsx#L272) | JSX SkillTextArea | `scribe-input` | `scribe-compose-form` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [22](../../src/interaction/mcpServerForm.ts#L22) | DOM textarea | `scribe-mcp-code` | `field(parent, name, true, hint)` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [145](../../src/interaction/mcpServerForm.ts#L145), [148](../../src/interaction/mcpServerForm.ts#L148) | 辅助调用 textarea | — | `local` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [163](../../src/interaction/mcpServerForm.ts#L163) | 辅助调用 textarea | — | `remote` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [173](../../src/interaction/mcpServerForm.ts#L173) | 辅助调用 textarea | — | `authFields` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [183](../../src/interaction/mcpServerForm.ts#L183) | 辅助调用 textarea | — | `advancedFields` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/dialog.tsx | [77](../../src/interaction/skills/dialog.tsx#L77) | JSX textarea | `scribe-skill-draft-editor` | `scribe-skill-draft` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [90](../../src/interaction/skills/skillDetails.tsx#L90) | JSX textarea | — | `scribe-skill-field` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [244](../../src/interaction/skills/skillDetails.tsx#L244) | JSX textarea | `scribe-skill-file-editor` | `scribe-skill-document` | [L5270](../../styles.css#L5270)、[L5271](../../styles.css#L5271) |
| interaction/useChatGoal.tsx | [52](../../src/interaction/useChatGoal.tsx#L52), [58](../../src/interaction/useChatGoal.tsx#L58) | 宿主方法 addTextArea | — | — | 按插入点查[外观索引](control-style-index.md) |

## 下拉与选择

本类覆盖 25 个源码位置。创建或调用形式包括 DOM select、JSX div、JSX input、JSX select、宿主方法 addDropdown、宿主构造 DropdownComponent。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/McpSettings.ts | [62](../../src/interaction/McpSettings.ts#L62) | 宿主构造 DropdownComponent | — | `loading` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [262](../../src/interaction/ModelConfigModal.ts#L262) | 宿主构造 DropdownComponent | — | `protocolControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [289](../../src/interaction/ProviderConfigModal.ts#L289) | 宿主构造 DropdownComponent | — | `variantControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [341](../../src/interaction/ProviderConfigModal.ts#L341) | 宿主构造 DropdownComponent | — | `presetControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [374](../../src/interaction/ProviderConfigModal.ts#L374) | 宿主构造 DropdownComponent | — | `protocolControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ServiceSettings.ts | [35](../../src/interaction/ServiceSettings.ts#L35), [73](../../src/interaction/ServiceSettings.ts#L73), [124](../../src/interaction/ServiceSettings.ts#L124) | 宿主方法 addDropdown | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [177](../../src/interaction/SettingsTab.ts#L177) | 宿主方法 addDropdown | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [34](../../src/interaction/SubagentSettings.ts#L34) | 宿主方法 addDropdown | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [129](../../src/interaction/SubagentSettings.ts#L129) | 宿主构造 DropdownComponent | — | `modelRow.controlEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [143](../../src/interaction/SubagentSettings.ts#L143) | 宿主构造 DropdownComponent | — | `new Setting(content).setName(text.thinkingLevel).controlEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [148](../../src/interaction/components/ChatModelPicker.tsx#L148) | JSX div (role=dialog) | `scribe-chat-model-panel` | `scribe-chat-model-picker` | [L1002](../../styles.css#L1002) |
| interaction/components/ContextPicker.tsx | [327](../../src/interaction/components/ContextPicker.tsx#L327) | JSX div (role=group) | `scribe-context-popover scribe-reference-menu` | — | [L1302](../../styles.css#L1302) |
| interaction/components/ContextPicker.tsx | [335](../../src/interaction/components/ContextPicker.tsx#L335) | JSX input (type=text, role=combobox) | — | `scribe-reference-search` | [L1344](../../styles.css#L1344) |
| interaction/components/ContextPicker.tsx | [348](../../src/interaction/components/ContextPicker.tsx#L348) | JSX div (role=listbox) | — | `scribe-context-popover scribe-reference-menu` | 按插入点查[外观索引](control-style-index.md) |
| interaction/dataDirectorySettings.ts | [76](../../src/interaction/dataDirectorySettings.ts#L76) | 宿主方法 addDropdown | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [130](../../src/interaction/mcpServerForm.ts#L130) | DOM select | `dropdown` | `field(parent, tr('连接类型', 'Connection type'))` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mediaSettingsUi.ts | [59](../../src/interaction/mediaSettingsUi.ts#L59) | 宿主方法 addDropdown | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelConfigFields.ts | [37](../../src/interaction/modelConfigFields.ts#L37) | 宿主构造 DropdownComponent | — | `formField(container, label)` | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelConfigFields.ts | [101](../../src/interaction/modelConfigFields.ts#L101) | 宿主构造 DropdownComponent | — | `formField(fields, formatLabel)` | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelConfigFields.ts | [107](../../src/interaction/modelConfigFields.ts#L107) | 宿主构造 DropdownComponent | — | `formField(fields, sampleRateLabel)` | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelConfigFields.ts | [167](../../src/interaction/modelConfigFields.ts#L167) | 宿主构造 DropdownComponent | — | `control` | 按插入点查[外观索引](control-style-index.md) |
| interaction/oauthInteraction.ts | [37](../../src/interaction/oauthInteraction.ts#L37) | 宿主构造 DropdownComponent | — | `this.contentEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/dialog.tsx | [80](../../src/interaction/skills/dialog.tsx#L80) | JSX select | — | `scribe-skill-field` | [L5224](../../styles.css#L5224) |

## 链接

本类覆盖 5 个源码位置。创建或调用形式包括 DOM a、JSX a、对已渲染链接追加行为 a。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/components/ChatMarkdown.tsx | [46](../../src/interaction/components/ChatMarkdown.tsx#L46) | DOM a | `internal-link` | `宿主 Markdown 块` | 沿用宿主链接与主题 |
| interaction/components/ToolActivityRow.tsx | [136](../../src/interaction/components/ToolActivityRow.tsx#L136) | JSX a | `scribe-tool-target` | — | [L2415](../../styles.css#L2415)、[L2423](../../styles.css#L2423)、[L2356](../../styles.css#L2356) |
| interaction/imagePreview.ts | [19](../../src/interaction/imagePreview.ts#L19) | DOM a | — | `预览弹窗内容` | 沿用宿主链接与主题 |
| interaction/renderChatMedia.ts | [77](../../src/interaction/renderChatMedia.ts#L77) | DOM a | `external-link` | `宿主 Markdown 块` | 沿用宿主链接与主题 |
| interaction/renderChatMedia.ts | [110](../../src/interaction/renderChatMedia.ts#L110) | 对已渲染链接追加行为 a | `scribe-chat-media-link` | `宿主 Markdown 块` | 沿用宿主链接与主题 |

## 开关

本类覆盖 15 个源码位置。创建或调用形式包括 DOM button、JSX SkillSwitch、JSX button、宿主方法 addToggle、宿主构造 ToggleComponent、辅助调用 mcpSwitch。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ContextPreferences.ts | [86](../../src/interaction/ContextPreferences.ts#L86) | 宿主方法 addToggle | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [176](../../src/interaction/McpSettings.ts#L176) | 辅助调用 mcpSwitch | — | `row` | [L5699](../../styles.css#L5699)、[L5712](../../styles.css#L5712)、[L5723](../../styles.css#L5723)、[L5724](../../styles.css#L5724) |
| interaction/McpSettingsEditor.ts | [38](../../src/interaction/McpSettingsEditor.ts#L38) | 辅助调用 mcpSwitch | — | `enableSetting` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettingsEditor.ts | [115](../../src/interaction/McpSettingsEditor.ts#L115) | 辅助调用 mcpSwitch | — | `control` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [124](../../src/interaction/ModelSettings.ts#L124) | 宿主构造 ToggleComponent | — | `actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ServiceSettings.ts | [120](../../src/interaction/ServiceSettings.ts#L120) | 宿主方法 addToggle | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [192](../../src/interaction/SettingsTab.ts#L192), [235](../../src/interaction/SettingsTab.ts#L235) | 宿主方法 addToggle | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [122](../../src/interaction/SubagentSettings.ts#L122) | 宿主方法 addToggle | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [58](../../src/interaction/components/SkillTextArea.tsx#L58) | JSX button (type=button, role=switch) | — | `scribe-skill-menu-row` | [L5158](../../styles.css#L5158) |
| interaction/mcpSettingsControls.ts | [54](../../src/interaction/mcpSettingsControls.ts#L54) | DOM button (type=button, role=switch) | — | `parent` | [L5699](../../styles.css#L5699)、[L5712](../../styles.css#L5712)、[L5723](../../styles.css#L5723)、[L5724](../../styles.css#L5724) |
| interaction/modelConfigFields.ts | [143](../../src/interaction/modelConfigFields.ts#L143) | 宿主构造 ToggleComponent | — | `formField(fields, label)` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [30](../../src/interaction/skills/skillDetails.tsx#L30) | JSX button (type=button, role=switch) | `scribe-skill-switch` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [212](../../src/interaction/skills/skillDetails.tsx#L212) | JSX SkillSwitch | `scribe-skill-switch` | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [199](../../src/interaction/skills/skillUi.tsx#L199) | JSX SkillSwitch | `scribe-skill-switch` | `scribe-skill-inline` | 按插入点查[外观索引](control-style-index.md) |

## 复选

本类覆盖 4 个源码位置。创建或调用形式包括 DOM input、JSX input。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ConfirmModal.ts | [21](../../src/interaction/ConfirmModal.ts#L21) | DOM input (type=checkbox) | — | `label` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [731](../../src/interaction/ProviderConfigModal.ts#L731) | DOM input (type=checkbox) | `scribe-model-radio` | `row` | [L4467](../../styles.css#L4467) |
| interaction/mcpServerForm.ts | [185](../../src/interaction/mcpServerForm.ts#L185) | DOM input (type=checkbox) | — | `requiredLabel` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [147](../../src/interaction/skills/importDialogs.tsx#L147) | JSX input (type=checkbox) | — | `scribe-skill-card scribe-skill-import-row` | 按插入点查[外观索引](control-style-index.md) |

## 滑块

本类覆盖 1 个源码位置。创建或调用形式包括 JSX div。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/components/ThinkingSlider.tsx | [43](../../src/interaction/components/ThinkingSlider.tsx#L43) | JSX div (role=slider) | `scribe-thinking-track` | `scribe-thinking-card-slider` | [L1175](../../styles.css#L1175) |

## 分段与单选

本类覆盖 10 个源码位置。创建或调用形式包括 DOM button、DOM div、JSX button、JSX div、辅助调用 mcpSegments。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/McpSettings.ts | [83](../../src/interaction/McpSettings.ts#L83) | 辅助调用 mcpSegments | — | `toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettingsEditor.ts | [56](../../src/interaction/McpSettingsEditor.ts#L56) | 辅助调用 mcpSegments | — | `navigation` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [279](../../src/interaction/ModelConfigModal.ts#L279) | DOM div (role=group) | `scribe-choice-group` | `typeControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [387](../../src/interaction/ModelConfigModal.ts#L387) | DOM div | `scribe-choice-group` | `capsControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [476](../../src/interaction/ModelConfigModal.ts#L476) | DOM div (role=group) | `scribe-choice-group` | `container` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [279](../../src/interaction/ModelSettings.ts#L279) | DOM button | `scribe-provider-category` | `categories` | [L4128](../../styles.css#L4128) |
| interaction/ServiceSettings.ts | [227](../../src/interaction/ServiceSettings.ts#L227) | 辅助调用 mcpSegments | — | `method.controlEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [233](../../src/interaction/skills/skillDetails.tsx#L233) | JSX div (role=radiogroup) | `scribe-skill-segments` | `scribe-skill-doc-head` | [L5262](../../styles.css#L5262) |
| interaction/skills/skillDetails.tsx | [240](../../src/interaction/skills/skillDetails.tsx#L240), [241](../../src/interaction/skills/skillDetails.tsx#L241) | JSX button (type=button, role=radio) | — | `scribe-skill-segments` | [L5263](../../styles.css#L5263) |

## 标签页

本类覆盖 22 个源码位置。创建或调用形式包括 DOM button、DOM div、JSX button、JSX div。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ChatTabs.tsx | [283](../../src/interaction/ChatTabs.tsx#L283) | JSX div (role=tabpanel) | `scribe-chat-tab-panel` | `scribe-chat-workspace` | [L205](../../styles.css#L205) |
| interaction/ProviderConfigModal.ts | [563](../../src/interaction/ProviderConfigModal.ts#L563) | DOM div (role=tablist) | `scribe-model-type-tabs` | `panel` | [L4372](../../styles.css#L4372) |
| interaction/ProviderConfigModal.ts | [705](../../src/interaction/ProviderConfigModal.ts#L705) | DOM button (type=button, role=tab) | `['scribe-choice-button', ...(selected ? ['is-selected'] : [])].join(' ')` | `typeTabs` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [90](../../src/interaction/SettingsTab.ts#L90) | DOM div (role=tablist) | `scribe-settings-tabs` | `containerEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [95](../../src/interaction/SettingsTab.ts#L95), [99](../../src/interaction/SettingsTab.ts#L99), [103](../../src/interaction/SettingsTab.ts#L103), [107](../../src/interaction/SettingsTab.ts#L107), [115](../../src/interaction/SettingsTab.ts#L115), [119](../../src/interaction/SettingsTab.ts#L119), [123](../../src/interaction/SettingsTab.ts#L123) | DOM div (role=tabpanel) | `scribe-settings-panel` | `containerEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [111](../../src/interaction/SettingsTab.ts#L111) | DOM div (role=tabpanel) | `scribe-settings-panel scribe-settings-skills-panel` | `containerEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SettingsTab.ts | [129](../../src/interaction/SettingsTab.ts#L129), [134](../../src/interaction/SettingsTab.ts#L134), [139](../../src/interaction/SettingsTab.ts#L139), [144](../../src/interaction/SettingsTab.ts#L144), [149](../../src/interaction/SettingsTab.ts#L149), [154](../../src/interaction/SettingsTab.ts#L154), [159](../../src/interaction/SettingsTab.ts#L159), [164](../../src/interaction/SettingsTab.ts#L164) | DOM div (role=tab) | `scribe-settings-tab` | `tabList` | [L3162](../../styles.css#L3162) |
| interaction/components/ChatTabBar.tsx | [150](../../src/interaction/components/ChatTabBar.tsx#L150) | JSX div (role=tablist) | `scribe-chat-tab-list` | `scribe-chat-tab-strip` | [L74](../../styles.css#L74) |
| interaction/components/ChatTabBar.tsx | [174](../../src/interaction/components/ChatTabBar.tsx#L174) | JSX button (type=button, role=tab) | `scribe-chat-tab-select` | `scribe-chat-tab-item` | [L119](../../styles.css#L119) |

## 浮层

本类覆盖 19 个源码位置。创建或调用形式包括 DOM div、JSX details、JSX div、JSX nav、JSX section。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ProviderConfigModal.ts | [528](../../src/interaction/ProviderConfigModal.ts#L528) | DOM div | `scribe-model-panel` | `picker` | [L4346](../../styles.css#L4346) |
| interaction/components/BackgroundShellJobs.tsx | [545](../../src/interaction/components/BackgroundShellJobs.tsx#L545) | JSX section (role=dialog) | `scribe-job-menu` | `scribe-job-control` | [L2630](../../styles.css#L2630) |
| interaction/components/ChatModelPicker.tsx | [148](../../src/interaction/components/ChatModelPicker.tsx#L148) | JSX div (role=dialog) | `scribe-chat-model-panel` | `scribe-chat-model-picker` | [L1002](../../styles.css#L1002) |
| interaction/components/ChatModelPicker.tsx | [164](../../src/interaction/components/ChatModelPicker.tsx#L164) | JSX div (role=group) | `scribe-chat-provider-options` | `scribe-chat-provider-row` | [L1024](../../styles.css#L1024) |
| interaction/components/ChatNavigation.tsx | [104](../../src/interaction/components/ChatNavigation.tsx#L104) | JSX section (role=dialog) | `scribe-history-panel` | — | [L718](../../styles.css#L718) |
| interaction/components/ChatTurn.tsx | [107](../../src/interaction/components/ChatTurn.tsx#L107), [115](../../src/interaction/components/ChatTurn.tsx#L115) | JSX details | `scribe-message-selection` | `scribe-message-context` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [49](../../src/interaction/components/ContextPicker.tsx#L49) | JSX details | `scribe-selection-preview` | `scribe-context-chip scribe-chat-quote-chip` | [L1496](../../styles.css#L1496) |
| interaction/components/ContextPicker.tsx | [327](../../src/interaction/components/ContextPicker.tsx#L327) | JSX div (role=group) | `scribe-context-popover scribe-reference-menu` | — | [L1302](../../styles.css#L1302) |
| interaction/components/ExecutionModePicker.tsx | [72](../../src/interaction/components/ExecutionModePicker.tsx#L72) | JSX div (role=group) | `scribe-context-popover scribe-execution-menu` | `scribe-execution-picker` | [L1302](../../styles.css#L1302)、[L1373](../../styles.css#L1373) |
| interaction/components/JumpNavigator.tsx | [110](../../src/interaction/components/JumpNavigator.tsx#L110) | JSX nav | `scribe-turn-navigator` | — | [L1615](../../styles.css#L1615) |
| interaction/components/JumpNavigator.tsx | [142](../../src/interaction/components/JumpNavigator.tsx#L142) | DOM div | `scribe-turn-preview` | — | [L1706](../../styles.css#L1706) |
| interaction/components/MetricPopover.tsx | [136](../../src/interaction/components/MetricPopover.tsx#L136) | JSX section (role=dialog) | `scribe-metric-panel` | `scribe-metric-anchor` | [L2063](../../styles.css#L2063) |
| interaction/components/SkillTextArea.tsx | [283](../../src/interaction/components/SkillTextArea.tsx#L283) | JSX div | `scribe-skill-suggestions scribe-context-popover` | `scribe-composer-skill-field` | [L1302](../../styles.css#L1302)、[L5107](../../styles.css#L5107) |
| interaction/components/SlashSuggestions.tsx | [200](../../src/interaction/components/SlashSuggestions.tsx#L200) | JSX div (role=dialog) | `scribe-slash-panel` | — | [L5362](../../styles.css#L5362) |
| interaction/components/SlashSuggestions.tsx | [432](../../src/interaction/components/SlashSuggestions.tsx#L432) | JSX div (role=panel ? undefined : 'listbox') | `scribe-context-popover scribe-slash-suggestions` | — | [L1302](../../styles.css#L1302) |
| interaction/components/SubagentsPanel.tsx | [237](../../src/interaction/components/SubagentsPanel.tsx#L237) | JSX div (role=dialog) | `scribe-subagent-popover` | `scribe-subagents-panel` | [L4788](../../styles.css#L4788) |
| interaction/components/TranscriptSelection.tsx | [124](../../src/interaction/components/TranscriptSelection.tsx#L124) | JSX div (role=group) | `scribe-selection-actions` | — | [L4673](../../styles.css#L4673) |
| interaction/skills/skillUi.tsx | [175](../../src/interaction/skills/skillUi.tsx#L175) | JSX div | `scribe-skill-menu` | `scribe-skill-menu-anchor` | [L5207](../../styles.css#L5207) |

## 菜单

本类覆盖 8 个源码位置。创建或调用形式包括 JSX div、宿主构造 Menu。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/McpSettings.ts | [43](../../src/interaction/McpSettings.ts#L43), [90](../../src/interaction/McpSettings.ts#L90), [138](../../src/interaction/McpSettings.ts#L138) | 宿主构造 Menu | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [102](../../src/interaction/components/ChatTabBar.tsx#L102), [198](../../src/interaction/components/ChatTabBar.tsx#L198) | 宿主构造 Menu | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionModePicker.tsx | [72](../../src/interaction/components/ExecutionModePicker.tsx#L72) | JSX div (role=group) | `scribe-context-popover scribe-execution-menu` | `scribe-execution-picker` | [L1302](../../styles.css#L1302)、[L1373](../../styles.css#L1373) |
| interaction/components/SubagentsPanel.tsx | [209](../../src/interaction/components/SubagentsPanel.tsx#L209) | 宿主构造 Menu | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [175](../../src/interaction/skills/skillUi.tsx#L175) | JSX div | `scribe-skill-menu` | `scribe-skill-menu-anchor` | [L5207](../../styles.css#L5207) |

## 提示

本类覆盖 203 个源码位置。创建或调用形式包括 DOM button、DOM div、DOM input、DOM pre、DOM span、DOM textarea、JSX ActivityDisclosure、JSX SkillTextArea、JSX a、JSX button、JSX div、JSX img、JSX input、JSX li、JSX nav、JSX pre、JSX progress、JSX section、JSX span、JSX summary、JSX td、JSX textarea、JSX time、JSX ul、宿主提示 setTooltip、溢出提示 updateOverflowTitle。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/App.tsx | [1279](https://github.com/ItsDalk-Lane/Scribe-Ai/blob/e4bff4ff40f970d3150091b285d95ec6eb705a42/src/interaction/App.tsx#L1279) | JSX section | `scribe-chat-recents` | `scribe-app` | [L707](../../styles.css#L707) |
| interaction/McpSettings.ts | [131](../../src/interaction/McpSettings.ts#L131) | DOM button (type=button) | `clickable-icon scribe-mcp-reorder` | `row` | [L5667](../../styles.css#L5667) |
| interaction/McpSettings.ts | [169](../../src/interaction/McpSettings.ts#L169) | DOM button (type=button) | `scribe-mcp-row-main` | `row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettingsEditor.ts | [99](../../src/interaction/McpSettingsEditor.ts#L99) | DOM pre | — | `detail` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [231](../../src/interaction/ModelConfigModal.ts#L231) | DOM input (type=text) | `scribe-full-input` | `modelControl` | [L3819](../../styles.css#L3819) |
| interaction/ModelConfigModal.ts | [247](../../src/interaction/ModelConfigModal.ts#L247) | DOM input (type=text) | `scribe-full-input` | `baseUrlControl` | [L3819](../../styles.css#L3819) |
| interaction/ModelConfigModal.ts | [279](../../src/interaction/ModelConfigModal.ts#L279) | DOM div (role=group) | `scribe-choice-group` | `typeControl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [400](../../src/interaction/ModelConfigModal.ts#L400) | DOM div | `scribe-dialog-muted` | `capsControl` | [L3707](../../styles.css#L3707) |
| interaction/ModelConfigModal.ts | [476](../../src/interaction/ModelConfigModal.ts#L476) | DOM div (role=group) | `scribe-choice-group` | `container` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [506](../../src/interaction/ModelConfigModal.ts#L506) | DOM button (type=button) | `scribe-thinking-add` | `chips` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [513](../../src/interaction/ModelConfigModal.ts#L513) | DOM input (type=text) | — | `entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [544](../../src/interaction/ModelConfigModal.ts#L544) | DOM button (type=button) | — | `chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelConfigModal.ts | [582](../../src/interaction/ModelConfigModal.ts#L582) | DOM input (type=text) | `scribe-custom-number` | `container` | [L4594](../../styles.css#L4594) |
| interaction/ModelSettings.ts | [127](../../src/interaction/ModelSettings.ts#L127) | 宿主提示 setTooltip | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [138](../../src/interaction/ModelSettings.ts#L138), [165](../../src/interaction/ModelSettings.ts#L165) | 宿主提示 setTooltip | `scribe-icon-button` | — | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [147](../../src/interaction/ModelSettings.ts#L147), [173](../../src/interaction/ModelSettings.ts#L173) | 宿主提示 setTooltip | `scribe-icon-button scribe-danger-icon` | — | [L3575](../../styles.css#L3575) |
| interaction/ModelSettings.ts | [267](../../src/interaction/ModelSettings.ts#L267) | DOM input (type=search) | `scribe-provider-search` | `this.contentEl` | [L3432](../../styles.css#L3432) |
| interaction/ModelSettings.ts | [330](../../src/interaction/ModelSettings.ts#L330), [366](../../src/interaction/ModelSettings.ts#L366) | DOM div (role=button) | `scribe-add-provider-card` | `grid` | [L4168](../../styles.css#L4168) |
| interaction/ModelSettings.ts | [338](../../src/interaction/ModelSettings.ts#L338), [374](../../src/interaction/ModelSettings.ts#L374) | 溢出提示 updateOverflowTitle | — | `nameEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [533](../../src/interaction/ProviderConfigModal.ts#L533) | DOM input (type=search) | `scribe-provider-search` | `panel` | [L3432](../../styles.css#L3432) |
| interaction/ProviderConfigModal.ts | [563](../../src/interaction/ProviderConfigModal.ts#L563) | DOM div (role=tablist) | `scribe-model-type-tabs` | `panel` | [L4372](../../styles.css#L4372) |
| interaction/ProviderConfigModal.ts | [576](../../src/interaction/ProviderConfigModal.ts#L576) | 宿主提示 setTooltip | `scribe-model-fetch` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [594](../../src/interaction/ProviderConfigModal.ts#L594), [739](../../src/interaction/ProviderConfigModal.ts#L739) | 溢出提示 updateOverflowTitle | — | `name` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ProviderConfigModal.ts | [604](../../src/interaction/ProviderConfigModal.ts#L604) | 宿主提示 setTooltip | `scribe-icon-button` | — | [L3575](../../styles.css#L3575) |
| interaction/ProviderConfigModal.ts | [731](../../src/interaction/ProviderConfigModal.ts#L731) | DOM input (type=checkbox) | `scribe-model-radio` | `row` | [L4467](../../styles.css#L4467) |
| interaction/ResumeConfirmModal.ts | [39](../../src/interaction/ResumeConfirmModal.ts#L39) | DOM div (role=region) | `scribe-resume-contents` | `modal.contentEl` | [L4099](../../styles.css#L4099) |
| interaction/SettingsTab.ts | [90](../../src/interaction/SettingsTab.ts#L90) | DOM div (role=tablist) | `scribe-settings-tabs` | `containerEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/SubagentSettings.ts | [79](../../src/interaction/SubagentSettings.ts#L79) | 宿主提示 setTooltip | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/WritingRulesSettings.ts | [54](../../src/interaction/WritingRulesSettings.ts#L54) | DOM textarea | `scribe-instructions-input` | `body` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ActivityDisclosure.tsx | [34](../../src/interaction/components/ActivityDisclosure.tsx#L34) | JSX button (type=button) | `scribe-activity-toggle` | `scribe-activity-heading` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ActivityDisclosure.tsx | [36](../../src/interaction/components/ActivityDisclosure.tsx#L36) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [118](../../src/interaction/components/BackgroundShellJobs.tsx#L118) | JSX span | `scribe-job-duration` | — | [L2857](../../styles.css#L2857) |
| interaction/components/BackgroundShellJobs.tsx | [125](../../src/interaction/components/BackgroundShellJobs.tsx#L125), [126](../../src/interaction/components/BackgroundShellJobs.tsx#L126), [524](../../src/interaction/components/BackgroundShellJobs.tsx#L524) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [156](../../src/interaction/components/BackgroundShellJobs.tsx#L156) | JSX button (type=button) | `scribe-job-row${live ? ' is-live' : ' is-settled'}` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [172](../../src/interaction/components/BackgroundShellJobs.tsx#L172) | JSX button (type=button) | `scribe-job-stop${kill.state === 'armed' ? ' is-armed' : ''}${kill.state === 'failed' ? ' is-failed' : ''}` | `scribe-job-row-line${live ? ' is-live' : ''}` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [199](../../src/interaction/components/BackgroundShellJobs.tsx#L199) | JSX pre | `scribe-job-output` | `scribe-job-terminal` | [L2988](../../styles.css#L2988) |
| interaction/components/BackgroundShellJobs.tsx | [545](../../src/interaction/components/BackgroundShellJobs.tsx#L545) | JSX section (role=dialog) | `scribe-job-menu` | `scribe-job-control` | [L2630](../../styles.css#L2630) |
| interaction/components/BackgroundShellJobs.tsx | [557](../../src/interaction/components/BackgroundShellJobs.tsx#L557) | JSX ul | `scribe-job-menu-body` | `scribe-job-menu` | [L2650](../../styles.css#L2650) |
| interaction/components/ChatGoalStatus.tsx | [23](../../src/interaction/components/ChatGoalStatus.tsx#L23) | JSX time | `scribe-goal-status-time` | — | [L4053](../../styles.css#L4053) |
| interaction/components/ChatGoalStatus.tsx | [38](../../src/interaction/components/ChatGoalStatus.tsx#L38) | JSX section | `scribe-goal-status` | — | [L3989](../../styles.css#L3989) |
| interaction/components/ChatGoalStatus.tsx | [44](../../src/interaction/components/ChatGoalStatus.tsx#L44) | JSX span | `scribe-goal-status-objective` | `scribe-goal-status-toggle` | [L4046](../../styles.css#L4046) |
| interaction/components/ChatGoalStatus.tsx | [49](../../src/interaction/components/ChatGoalStatus.tsx#L49), [51](../../src/interaction/components/ChatGoalStatus.tsx#L51), [53](../../src/interaction/components/ChatGoalStatus.tsx#L53), [55](../../src/interaction/components/ChatGoalStatus.tsx#L55) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-goal-status-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatMetrics.tsx | [95](../../src/interaction/components/ChatMetrics.tsx#L95) | JSX progress | `scribe-context-progress` | — | [L2137](../../styles.css#L2137) |
| interaction/components/ChatModelPicker.tsx | [131](../../src/interaction/components/ChatModelPicker.tsx#L131) | JSX button (type=button) | `scribe-compose-model` | `scribe-chat-model-picker` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [148](../../src/interaction/components/ChatModelPicker.tsx#L148) | JSX div (role=dialog) | `scribe-chat-model-panel` | `scribe-chat-model-picker` | [L1002](../../styles.css#L1002) |
| interaction/components/ChatModelPicker.tsx | [157](../../src/interaction/components/ChatModelPicker.tsx#L157) | JSX button (type=button) | `scribe-chat-provider-trigger` | `scribe-chat-provider-row` | [L1114](../../styles.css#L1114) |
| interaction/components/ChatModelPicker.tsx | [164](../../src/interaction/components/ChatModelPicker.tsx#L164) | JSX div (role=group) | `scribe-chat-provider-options` | `scribe-chat-provider-row` | [L1024](../../styles.css#L1024) |
| interaction/components/ChatModelPicker.tsx | [179](../../src/interaction/components/ChatModelPicker.tsx#L179) | JSX input (type=search) | — | `scribe-chat-model-search` | [L1092](../../styles.css#L1092) |
| interaction/components/ChatModelPicker.tsx | [182](../../src/interaction/components/ChatModelPicker.tsx#L182) | JSX div (role=group) | `scribe-chat-model-options` | `scribe-chat-model-body` | [L1103](../../styles.css#L1103) |
| interaction/components/ChatModelPicker.tsx | [192](../../src/interaction/components/ChatModelPicker.tsx#L192) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatNavigation.tsx | [29](../../src/interaction/components/ChatNavigation.tsx#L29) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatNavigation.tsx | [104](../../src/interaction/components/ChatNavigation.tsx#L104) | JSX section (role=dialog) | `scribe-history-panel` | — | [L718](../../styles.css#L718) |
| interaction/components/ChatNavigation.tsx | [112](../../src/interaction/components/ChatNavigation.tsx#L112) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-history-archive-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatPlanCard.tsx | [27](../../src/interaction/components/ChatPlanCard.tsx#L27) | JSX section | `scribe-task-card` | — | [L3961](../../styles.css#L3961) |
| interaction/components/ChatPlanCard.tsx | [31](../../src/interaction/components/ChatPlanCard.tsx#L31) | JSX textarea | — | `scribe-task-card-plan` | [L3983](../../styles.css#L3983) |
| interaction/components/ChatTabBar.tsx | [150](../../src/interaction/components/ChatTabBar.tsx#L150) | JSX div (role=tablist) | `scribe-chat-tab-list` | `scribe-chat-tab-strip` | [L74](../../styles.css#L74) |
| interaction/components/ChatTabBar.tsx | [157](../../src/interaction/components/ChatTabBar.tsx#L157) | JSX input (type=text) | `scribe-chat-tab-rename` | `scribe-chat-tab-item` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [174](../../src/interaction/components/ChatTabBar.tsx#L174) | JSX button (type=button, role=tab) | `scribe-chat-tab-select` | `scribe-chat-tab-item` | [L119](../../styles.css#L119) |
| interaction/components/ChatTabBar.tsx | [178](../../src/interaction/components/ChatTabBar.tsx#L178) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [189](../../src/interaction/components/ChatTabBar.tsx#L189) | JSX button (type=button) | `scribe-chat-tab-close` | `scribe-chat-tab-item` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTabBar.tsx | [196](../../src/interaction/components/ChatTabBar.tsx#L196) | JSX button (type=button) | `scribe-chat-tab-action` | `scribe-chat-tab-strip` | [L100](../../styles.css#L100) |
| interaction/components/ChatTurn.tsx | [41](../../src/interaction/components/ChatTurn.tsx#L41) | JSX time | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [100](../../src/interaction/components/ChatTurn.tsx#L100) | JSX div (role=group) | `scribe-chat-message is-user` | — | [L1836](../../styles.css#L1836) |
| interaction/components/ChatTurn.tsx | [102](../../src/interaction/components/ChatTurn.tsx#L102) | JSX ul | `scribe-message-context` | `scribe-chat-message is-user` | [L1848](../../styles.css#L1848) |
| interaction/components/ChatTurn.tsx | [103](../../src/interaction/components/ChatTurn.tsx#L103), [123](../../src/interaction/components/ChatTurn.tsx#L123) | JSX li | `scribe-message-chip` | `scribe-message-context` | [L1858](../../styles.css#L1858) |
| interaction/components/ChatTurn.tsx | [111](../../src/interaction/components/ChatTurn.tsx#L111), [120](../../src/interaction/components/ChatTurn.tsx#L120) | JSX pre | `scribe-chat-pre` | `scribe-message-selection` | [L2309](../../styles.css#L2309) |
| interaction/components/ChatTurn.tsx | [116](../../src/interaction/components/ChatTurn.tsx#L116) | JSX summary | `scribe-message-chip` | `scribe-message-selection` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [155](../../src/interaction/components/ChatTurn.tsx#L155) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [178](../../src/interaction/components/ChatTurn.tsx#L178) | JSX div (role=live && item.tone === 'error' ? 'alert' : undefined) | `scribe-timeline-notice` | — | [L2155](../../styles.css#L2155) |
| interaction/components/ChatTurn.tsx | [329](../../src/interaction/components/ChatTurn.tsx#L329) | JSX div (role=group) | `scribe-assistant-turn` | `scribe-chat-run` | [L1912](../../styles.css#L1912) |
| interaction/components/ChatTurn.tsx | [344](../../src/interaction/components/ChatTurn.tsx#L344), [354](../../src/interaction/components/ChatTurn.tsx#L354) | JSX button (type=button) | `scribe-message-action scribe-reply-copy` | `scribe-message-actions scribe-assistant-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [349](../../src/interaction/components/ChatTurn.tsx#L349) | JSX div (role=group) | `scribe-assistant-turn scribe-subagent-report` | `scribe-chat-run` | [L1912](../../styles.css#L1912) |
| interaction/components/CollaborationActivity.tsx | [11](../../src/interaction/components/CollaborationActivity.tsx#L11) | JSX button (type=button) | `scribe-subagent-activity-link scribe-collab-agent-name` | `scribe-collab-event` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [47](../../src/interaction/components/ContextPicker.tsx#L47) | JSX ul | `scribe-context-chips` | — | [L1399](../../styles.css#L1399) |
| interaction/components/ContextPicker.tsx | [53](../../src/interaction/components/ContextPicker.tsx#L53) | JSX pre | `scribe-chat-pre` | `scribe-selection-preview` | [L2309](../../styles.css#L2309) |
| interaction/components/ContextPicker.tsx | [55](../../src/interaction/components/ContextPicker.tsx#L55) | JSX button (type=button) | `scribe-context-chip-remove` | `scribe-context-chip scribe-chat-quote-chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [67](../../src/interaction/components/ContextPicker.tsx#L67) | JSX span | `scribe-context-name` | `scribe-context-chips` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [72](../../src/interaction/components/ContextPicker.tsx#L72) | JSX button (type=button) | `scribe-context-chip-remove` | `scribe-context-chip` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [327](../../src/interaction/components/ContextPicker.tsx#L327) | JSX div (role=group) | `scribe-context-popover scribe-reference-menu` | — | [L1302](../../styles.css#L1302) |
| interaction/components/ContextPicker.tsx | [331](../../src/interaction/components/ContextPicker.tsx#L331) | JSX button (type=button) | — | `scribe-reference-search` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [335](../../src/interaction/components/ContextPicker.tsx#L335) | JSX input (type=text, role=combobox) | — | `scribe-reference-search` | [L1344](../../styles.css#L1344) |
| interaction/components/ContextPicker.tsx | [348](../../src/interaction/components/ContextPicker.tsx#L348) | JSX div (role=listbox) | — | `scribe-context-popover scribe-reference-menu` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [387](../../src/interaction/components/ContextPicker.tsx#L387) | JSX input (type=text) | — | `scribe-context-path` | [L1544](../../styles.css#L1544) |
| interaction/components/EditableConversation.tsx | [46](../../src/interaction/components/EditableConversation.tsx#L46) | JSX input (type=text) | — | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [48](../../src/interaction/components/EditableConversation.tsx#L48) | JSX button (type=submit) | `scribe-chat-icon-button` | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [50](../../src/interaction/components/EditableConversation.tsx#L50) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-conversation-editor` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [57](../../src/interaction/components/EditableConversation.tsx#L57), [62](../../src/interaction/components/EditableConversation.tsx#L62) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-history-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/EditableConversation.tsx | [65](../../src/interaction/components/EditableConversation.tsx#L65) | JSX button (type=button) | `scribe-chat-icon-button scribe-conversation-delete` | `scribe-history-actions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionModePicker.tsx | [61](../../src/interaction/components/ExecutionModePicker.tsx#L61) | JSX button (type=button) | `scribe-compose-action scribe-compose-execution` | `scribe-execution-picker` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ExecutionModePicker.tsx | [72](../../src/interaction/components/ExecutionModePicker.tsx#L72) | JSX div (role=group) | `scribe-context-popover scribe-execution-menu` | `scribe-execution-picker` | [L1302](../../styles.css#L1302)、[L1373](../../styles.css#L1373) |
| interaction/components/ExecutionView.tsx | [129](../../src/interaction/components/ExecutionView.tsx#L129) | JSX div (role=region) | `scribe-chat-scroll` | `scribe-execution-view` | [L1584](../../styles.css#L1584) |
| interaction/components/ExecutionView.tsx | [152](../../src/interaction/components/ExecutionView.tsx#L152) | JSX button (type=button) | `scribe-chat-jump` | `scribe-execution-view` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/FileChanges.tsx | [11](../../src/interaction/components/FileChanges.tsx#L11) | JSX div (role=region) | `scribe-approval-diff` | — | [L3081](../../styles.css#L3081) |
| interaction/components/FileChanges.tsx | [26](../../src/interaction/components/FileChanges.tsx#L26) | JSX td | — | `scribe-approval-diff-row is-${row.kind}` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/GeneratedMedia.tsx | [60](../../src/interaction/components/GeneratedMedia.tsx#L60) | JSX button (type=button) | `scribe-generated-image-preview` | — | [L2265](../../styles.css#L2265) |
| interaction/components/GeneratedVideoJobs.tsx | [60](../../src/interaction/components/GeneratedVideoJobs.tsx#L60) | JSX section | `scribe-generated-video-job` | — | [L2258](../../styles.css#L2258) |
| interaction/components/JumpNavigator.tsx | [110](../../src/interaction/components/JumpNavigator.tsx#L110) | JSX nav | `scribe-turn-navigator` | — | [L1615](../../styles.css#L1615) |
| interaction/components/JumpNavigator.tsx | [125](../../src/interaction/components/JumpNavigator.tsx#L125) | JSX button (type=button) | `scribe-turn-nav-toggle` | `scribe-turn-navigator` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/JumpNavigator.tsx | [133](../../src/interaction/components/JumpNavigator.tsx#L133) | JSX button (type=button) | `scribe-turn-marker` | `scribe-turn-nav-items` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/MetricPopover.tsx | [118](../../src/interaction/components/MetricPopover.tsx#L118) | 溢出提示 updateOverflowTitle | — | `trigger.current` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/MetricPopover.tsx | [136](../../src/interaction/components/MetricPopover.tsx#L136) | JSX section (role=dialog) | `scribe-metric-panel` | `scribe-metric-anchor` | [L2063](../../styles.css#L2063) |
| interaction/components/MetricPopover.tsx | [147](../../src/interaction/components/MetricPopover.tsx#L147) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/PastedImageThumbnail.tsx | [20](../../src/interaction/components/PastedImageThumbnail.tsx#L20) | JSX button (type=button) | `scribe-pasted-image-button` | — | [L1454](../../styles.css#L1454)、[L1464](../../styles.css#L1464) |
| interaction/components/QueuedMessages.tsx | [80](../../src/interaction/components/QueuedMessages.tsx#L80) | JSX img | `scribe-queue-image` | — | [L560](../../styles.css#L560)、[L569](../../styles.css#L569) |
| interaction/components/QueuedMessages.tsx | [85](../../src/interaction/components/QueuedMessages.tsx#L85) | JSX span (role=img) | `scribe-queue-file` | — | [L560](../../styles.css#L560)、[L574](../../styles.css#L574) |
| interaction/components/QueuedMessages.tsx | [86](../../src/interaction/components/QueuedMessages.tsx#L86) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/QueuedMessages.tsx | [98](../../src/interaction/components/QueuedMessages.tsx#L98) | JSX button (type=button) | `scribe-compose-action scribe-queue-action` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/QueuedMessages.tsx | [179](../../src/interaction/components/QueuedMessages.tsx#L179) | JSX ul | `scribe-queue-list` | `scribe-queue-expansion` | [L524](../../styles.css#L524) |
| interaction/components/QueuedMessages.tsx | [201](../../src/interaction/components/QueuedMessages.tsx#L201) | JSX SkillTextArea | `scribe-queue-editor` | `scribe-queue-row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillActivityRow.tsx | [71](../../src/interaction/components/SkillActivityRow.tsx#L71), [77](../../src/interaction/components/SkillActivityRow.tsx#L77) | JSX section | — | `scribe-tool-body` | [L2519](../../styles.css#L2519) |
| interaction/components/SkillActivityRow.tsx | [73](../../src/interaction/components/SkillActivityRow.tsx#L73), [79](../../src/interaction/components/SkillActivityRow.tsx#L79) | JSX pre | `scribe-chat-pre` | `scribe-tool-body` | [L2309](../../styles.css#L2309) |
| interaction/components/SkillTextArea.tsx | [51](../../src/interaction/components/SkillTextArea.tsx#L51) | JSX button (type=button, role=id ? 'option' : undefined) | — | `scribe-skill-menu-row` | [L5141](../../styles.css#L5141)、[L5151](../../styles.css#L5151) |
| interaction/components/SkillTextArea.tsx | [58](../../src/interaction/components/SkillTextArea.tsx#L58) | JSX button (type=button, role=switch) | — | `scribe-skill-menu-row` | [L5158](../../styles.css#L5158) |
| interaction/components/SkillTextArea.tsx | [283](../../src/interaction/components/SkillTextArea.tsx#L283) | JSX div | `scribe-skill-suggestions scribe-context-popover` | `scribe-composer-skill-field` | [L1302](../../styles.css#L1302)、[L5107](../../styles.css#L5107) |
| interaction/components/SkillTextArea.tsx | [285](../../src/interaction/components/SkillTextArea.tsx#L285) | JSX input | — | `scribe-skill-menu-header` | [L5135](../../styles.css#L5135) |
| interaction/components/SkillTextArea.tsx | [286](../../src/interaction/components/SkillTextArea.tsx#L286) | JSX button (type=button) | — | `scribe-skill-menu-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [295](../../src/interaction/components/SkillTextArea.tsx#L295) | JSX div (role=manage ? 'group' : 'listbox') | — | `scribe-skill-suggestions scribe-context-popover` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSkillPanel.tsx | [61](../../src/interaction/components/SlashSkillPanel.tsx#L61) | JSX input (type=search) | `scribe-slash-panel-field` | — | [L5443](../../styles.css#L5443) |
| interaction/components/SlashSkillPanel.tsx | [71](../../src/interaction/components/SlashSkillPanel.tsx#L71) | JSX div (role=group) | `scribe-skill-command-list` | — | [L5488](../../styles.css#L5488) |
| interaction/components/SlashSuggestions.tsx | [200](../../src/interaction/components/SlashSuggestions.tsx#L200) | JSX div (role=dialog) | `scribe-slash-panel` | — | [L5362](../../styles.css#L5362) |
| interaction/components/SlashSuggestions.tsx | [208](../../src/interaction/components/SlashSuggestions.tsx#L208), [210](../../src/interaction/components/SlashSuggestions.tsx#L210) | JSX button (type=button) | — | `scribe-slash-panel-head` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [213](../../src/interaction/components/SlashSuggestions.tsx#L213) | JSX input (type=search) | `scribe-slash-panel-field` | `scribe-slash-panel` | [L5443](../../styles.css#L5443) |
| interaction/components/SlashSuggestions.tsx | [225](../../src/interaction/components/SlashSuggestions.tsx#L225) | JSX textarea | `scribe-slash-panel-field` | `scribe-slash-panel` | [L5443](../../styles.css#L5443) |
| interaction/components/SlashSuggestions.tsx | [232](../../src/interaction/components/SlashSuggestions.tsx#L232) | JSX input (type=text) | `scribe-slash-panel-field` | `scribe-slash-panel` | [L5443](../../styles.css#L5443) |
| interaction/components/SlashSuggestions.tsx | [432](../../src/interaction/components/SlashSuggestions.tsx#L432) | JSX div (role=panel ? undefined : 'listbox') | `scribe-context-popover scribe-slash-suggestions` | — | [L1302](../../styles.css#L1302) |
| interaction/components/SlashSuggestions.tsx | [437](../../src/interaction/components/SlashSuggestions.tsx#L437) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentRequests.tsx | [56](../../src/interaction/components/SubagentRequests.tsx#L56) | JSX button (type=button) | `scribe-message-action scribe-subagent-request-source` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentRequests.tsx | [65](../../src/interaction/components/SubagentRequests.tsx#L65) | JSX section | `scribe-approval-view` | — | [L3012](../../styles.css#L3012) |
| interaction/components/SubagentsPanel.tsx | [47](../../src/interaction/components/SubagentsPanel.tsx#L47) | JSX div (role=group) | `scribe-subagent-activity` | — | [L4974](../../styles.css#L4974) |
| interaction/components/SubagentsPanel.tsx | [76](../../src/interaction/components/SubagentsPanel.tsx#L76) | JSX button (type=button) | `scribe-chat-icon-button` | `scribe-subagent-header` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [79](../../src/interaction/components/SubagentsPanel.tsx#L79) | JSX div (role=region) | `scribe-chat-scroll scribe-subagent-log` | `scribe-subagent-detail` | [L1584](../../styles.css#L1584)、[L4947](../../styles.css#L4947) |
| interaction/components/SubagentsPanel.tsx | [237](../../src/interaction/components/SubagentsPanel.tsx#L237) | JSX div (role=dialog) | `scribe-subagent-popover` | `scribe-subagents-panel` | [L4788](../../styles.css#L4788) |
| interaction/components/SubagentsPanel.tsx | [253](../../src/interaction/components/SubagentsPanel.tsx#L253) | JSX button (type=button) | `scribe-subagent-stop` | `scribe-subagent-entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [255](../../src/interaction/components/SubagentsPanel.tsx#L255) | JSX button (type=button) | `scribe-subagent-more` | `scribe-subagent-entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [270](../../src/interaction/components/SubagentsPanel.tsx#L270) | JSX textarea | — | `scribe-subagent-compose` | [L4967](../../styles.css#L4967) |
| interaction/components/TaskInput.tsx | [272](../../src/interaction/components/TaskInput.tsx#L272) | JSX SkillTextArea | `scribe-input` | `scribe-compose-form` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [339](../../src/interaction/components/TaskInput.tsx#L339) | JSX button (type=button) | `scribe-compose-action scribe-compose-reference` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [347](../../src/interaction/components/TaskInput.tsx#L347) | JSX button (type=button) | `scribe-compose-action scribe-compose-slash` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [361](../../src/interaction/components/TaskInput.tsx#L361) | JSX button (type=button) | `scribe-compose-action scribe-compose-mode` | `scribe-compose-toolbar` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [368](../../src/interaction/components/TaskInput.tsx#L368), [370](../../src/interaction/components/TaskInput.tsx#L370) | JSX button (type=button) | `scribe-compose-action` | `scribe-compose-submit` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TaskInput.tsx | [381](../../src/interaction/components/TaskInput.tsx#L381) | JSX button (type=busy ? 'button' : 'submit') | `scribe-compose-action scribe-compose-primary` | `scribe-compose-submit` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ThinkingSlider.tsx | [39](../../src/interaction/components/ThinkingSlider.tsx#L39) | JSX section | `scribe-thinking-card-slider` | — | [L1152](../../styles.css#L1152) |
| interaction/components/ThinkingSlider.tsx | [41](../../src/interaction/components/ThinkingSlider.tsx#L41) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ThinkingSlider.tsx | [43](../../src/interaction/components/ThinkingSlider.tsx#L43) | JSX div (role=slider) | `scribe-thinking-track` | `scribe-thinking-card-slider` | [L1175](../../styles.css#L1175) |
| interaction/components/ToolActivityRow.tsx | [88](../../src/interaction/components/ToolActivityRow.tsx#L88) | JSX ActivityDisclosure | `scribe-tool-card` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ToolActivityRow.tsx | [113](../../src/interaction/components/ToolActivityRow.tsx#L113) | JSX pre | `scribe-chat-pre` | `scribe-shell-preview` | [L2309](../../styles.css#L2309)、[L2515](../../styles.css#L2515) |
| interaction/components/ToolActivityRow.tsx | [136](../../src/interaction/components/ToolActivityRow.tsx#L136) | JSX a | `scribe-tool-target` | — | [L2415](../../styles.css#L2415)、[L2423](../../styles.css#L2423)、[L2356](../../styles.css#L2356) |
| interaction/components/ToolActivityRow.tsx | [150](../../src/interaction/components/ToolActivityRow.tsx#L150), [163](../../src/interaction/components/ToolActivityRow.tsx#L163) | JSX section | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/TranscriptSelection.tsx | [124](../../src/interaction/components/TranscriptSelection.tsx#L124) | JSX div (role=group) | `scribe-selection-actions` | — | [L4673](../../styles.css#L4673) |
| interaction/components/TurnNavigator.tsx | [20](../../src/interaction/components/TurnNavigator.tsx#L20) | JSX button (type=button) | `scribe-turn-preview-action` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/credentialLink.ts | [16](../../src/interaction/credentialLink.ts#L16) | DOM button (type=button) | `scribe-secret-unlink` | `row` | [L3776](../../styles.css#L3776) |
| interaction/mcpServerForm.ts | [35](../../src/interaction/mcpServerForm.ts#L35) | DOM button (type=button) | `scribe-secret-unlink` | `controls` | [L3776](../../styles.css#L3776) |
| interaction/mcpServerForm.ts | [69](../../src/interaction/mcpServerForm.ts#L69) | DOM input (type=text) | `scribe-mcp-secret-name` | `row` | [L5746](../../styles.css#L5746) |
| interaction/mcpSettingsControls.ts | [37](../../src/interaction/mcpSettingsControls.ts#L37) | DOM div (role=group) | `scribe-mcp-group` | `parent` | [L5580](../../styles.css#L5580) |
| interaction/mcpSettingsControls.ts | [48](../../src/interaction/mcpSettingsControls.ts#L48) | DOM input (type=search) | — | `container` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpSettingsControls.ts | [54](../../src/interaction/mcpSettingsControls.ts#L54) | DOM button (type=button, role=switch) | — | `parent` | [L5699](../../styles.css#L5699)、[L5712](../../styles.css#L5712)、[L5723](../../styles.css#L5723)、[L5724](../../styles.css#L5724) |
| interaction/modelCapabilityIcons.ts | [64](../../src/interaction/modelCapabilityIcons.ts#L64) | DOM span (role=img) | — | `badges` | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelConfigFields.ts | [59](../../src/interaction/modelConfigFields.ts#L59) | DOM input (type=text) | `scribe-full-input` | `custom` | [L3819](../../styles.css#L3819) |
| interaction/modelConfigFields.ts | [93](../../src/interaction/modelConfigFields.ts#L93) | DOM input (type=text) | `scribe-full-input` | `voiceField` | [L3819](../../styles.css#L3819) |
| interaction/modelConfigFields.ts | [130](../../src/interaction/modelConfigFields.ts#L130) | DOM input (type=number) | `scribe-full-input` | `formField(fields, label)` | [L3819](../../styles.css#L3819) |
| interaction/modelConfigFields.ts | [160](../../src/interaction/modelConfigFields.ts#L160) | DOM div (role=group) | `scribe-dialog-fields` | `container` | 按插入点查[外观索引](control-style-index.md) |
| interaction/modelConfigFields.ts | [180](../../src/interaction/modelConfigFields.ts#L180) | DOM input (type=number ? 'number' : 'text') | `scribe-full-input` | `control` | [L3819](../../styles.css#L3819) |
| interaction/settingsHelp.ts | [7](../../src/interaction/settingsHelp.ts#L7) | DOM span | `scribe-setting-help` | — | [L3260](../../styles.css#L3260) |
| interaction/settingsHelp.ts | [9](../../src/interaction/settingsHelp.ts#L9), [24](../../src/interaction/settingsHelp.ts#L24) | 宿主提示 setTooltip | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/dialog.tsx | [14](../../src/interaction/skills/dialog.tsx#L14) | JSX button (type=button) | `clickable-icon` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/dialog.tsx | [77](../../src/interaction/skills/dialog.tsx#L77) | JSX textarea | `scribe-skill-draft-editor` | `scribe-skill-draft` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/generalSettings.ts | [49](../../src/interaction/skills/generalSettings.ts#L49) | 宿主提示 setTooltip | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [147](../../src/interaction/skills/importDialogs.tsx#L147) | JSX input (type=checkbox) | — | `scribe-skill-card scribe-skill-import-row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [30](../../src/interaction/skills/skillDetails.tsx#L30) | JSX button (type=button, role=switch) | `scribe-skill-switch` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [50](../../src/interaction/skills/skillDetails.tsx#L50) | JSX ul (role=prefix ? 'group' : 'tree') | — | — | [L5251](../../styles.css#L5251)、[L5253](../../styles.css#L5253) |
| interaction/skills/skillDetails.tsx | [55](../../src/interaction/skills/skillDetails.tsx#L55) | JSX button (type=button, role=treeitem) | — | — | [L5254](../../styles.css#L5254)、[L5259](../../styles.css#L5259) |
| interaction/skills/skillDetails.tsx | [85](../../src/interaction/skills/skillDetails.tsx#L85) | JSX span (role=img) | `scribe-setting-help` | `scribe-skill-field` | [L3260](../../styles.css#L3260) |
| interaction/skills/skillDetails.tsx | [88](../../src/interaction/skills/skillDetails.tsx#L88) | 宿主提示 setTooltip | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [107](../../src/interaction/skills/skillDetails.tsx#L107) | JSX section | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [111](../../src/interaction/skills/skillDetails.tsx#L111) | JSX span | `item.ready ? 'is-ready' : 'is-missing'` | `scribe-skill-dependency` | [L5275](../../styles.css#L5275) |
| interaction/skills/skillDetails.tsx | [233](../../src/interaction/skills/skillDetails.tsx#L233) | JSX div (role=radiogroup) | `scribe-skill-segments` | `scribe-skill-doc-head` | [L5262](../../styles.css#L5262) |
| interaction/skills/skillDetails.tsx | [244](../../src/interaction/skills/skillDetails.tsx#L244) | JSX textarea | `scribe-skill-file-editor` | `scribe-skill-document` | [L5270](../../styles.css#L5270)、[L5271](../../styles.css#L5271) |
| interaction/skills/skillUi.tsx | [167](../../src/interaction/skills/skillUi.tsx#L167) | JSX input (type=text) | — | `scribe-skill-search` | [L5176](../../styles.css#L5176) |
| interaction/skills/skillUi.tsx | [169](../../src/interaction/skills/skillUi.tsx#L169) | JSX button | `scribe-skill-search-clear` | `scribe-skill-search` | [L5177](../../styles.css#L5177) |
| interaction/skills/skillUi.tsx | [189](../../src/interaction/skills/skillUi.tsx#L189) | JSX section | `scribe-skill-list` | `scribe-settings-group scribe-skill-library` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [192](../../src/interaction/skills/skillUi.tsx#L192) | 溢出提示 updateOverflowTitle | — | `currentTarget` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [193](../../src/interaction/skills/skillUi.tsx#L193) | JSX span (role=img) | `scribe-setting-help` | `scribe-skill-inline` | [L3260](../../styles.css#L3260) |
| interaction/skills/skillUi.tsx | [194](../../src/interaction/skills/skillUi.tsx#L194) | 宿主提示 setTooltip | — | — | 按插入点查[外观索引](control-style-index.md) |

## 列表项

本类覆盖 47 个源码位置。创建或调用形式包括 DOM button、DOM div、DOM li、JSX button、JSX div、JSX li。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/McpSettings.ts | [129](../../src/interaction/McpSettings.ts#L129) | DOM div (role=listitem) | `scribe-mcp-row` | `list` | [L5613](../../styles.css#L5613)、[L5634](../../styles.css#L5634) |
| interaction/ModelSettings.ts | [98](../../src/interaction/ModelSettings.ts#L98) | DOM div (role=listitem) | `scribe-provider-card` | `list` | [L3443](../../styles.css#L3443) |
| interaction/ModelSettings.ts | [158](../../src/interaction/ModelSettings.ts#L158) | DOM div (role=listitem) | `scribe-configured-model-row` | `content` | [L3632](../../styles.css#L3632) |
| interaction/ModelSettings.ts | [330](../../src/interaction/ModelSettings.ts#L330), [366](../../src/interaction/ModelSettings.ts#L366) | DOM div (role=button) | `scribe-add-provider-card` | `grid` | [L4168](../../styles.css#L4168) |
| interaction/ProviderConfigModal.ts | [591](../../src/interaction/ProviderConfigModal.ts#L591) | DOM div (role=listitem) | `scribe-model-panel-row` | `rows` | [L4400](../../styles.css#L4400) |
| interaction/ProviderConfigModal.ts | [727](../../src/interaction/ProviderConfigModal.ts#L727) | DOM div (role=listitem) | `scribe-model-panel-row` | `list` | [L4400](../../styles.css#L4400) |
| interaction/ResumeConfirmModal.ts | [36](../../src/interaction/ResumeConfirmModal.ts#L36) | DOM li | — | `paths` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [168](../../src/interaction/components/BackgroundShellJobs.tsx#L168) | JSX li | `scribe-job-item` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/BackgroundShellJobs.tsx | [558](../../src/interaction/components/BackgroundShellJobs.tsx#L558), [589](../../src/interaction/components/BackgroundShellJobs.tsx#L589) | JSX li | `scribe-job-section` | `scribe-job-menu-body` | [L2662](../../styles.css#L2662) |
| interaction/components/ChatGoalStatus.tsx | [66](../../src/interaction/components/ChatGoalStatus.tsx#L66), [68](../../src/interaction/components/ChatGoalStatus.tsx#L68) | JSX li | — | `scribe-goal-status-details` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatModelPicker.tsx | [165](../../src/interaction/components/ChatModelPicker.tsx#L165) | JSX button (type=button) | — | `scribe-chat-provider-options` | [L1114](../../styles.css#L1114)、[L1143](../../styles.css#L1143) |
| interaction/components/ChatModelPicker.tsx | [191](../../src/interaction/components/ChatModelPicker.tsx#L191) | JSX button (type=button) | — | `scribe-chat-model-options` | [L1114](../../styles.css#L1114)、[L1143](../../styles.css#L1143)、[L1147](../../styles.css#L1147) |
| interaction/components/ChatNavigation.tsx | [24](../../src/interaction/components/ChatNavigation.tsx#L24) | JSX li | — | `scribe-conversation-list` | [L762](../../styles.css#L762) |
| interaction/components/ChatNavigation.tsx | [26](../../src/interaction/components/ChatNavigation.tsx#L26) | JSX button (type=button) | `scribe-conversation-row` | `scribe-conversation-list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatPlanCard.tsx | [36](../../src/interaction/components/ChatPlanCard.tsx#L36) | JSX li | — | `scribe-task-card-plan` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTaskProgress.tsx | [37](../../src/interaction/components/ChatTaskProgress.tsx#L37) | JSX li | — | `scribe-chat-task-list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [103](../../src/interaction/components/ChatTurn.tsx#L103), [123](../../src/interaction/components/ChatTurn.tsx#L123) | JSX li | `scribe-message-chip` | `scribe-message-context` | [L1858](../../styles.css#L1858) |
| interaction/components/ChatTurn.tsx | [106](../../src/interaction/components/ChatTurn.tsx#L106), [114](../../src/interaction/components/ChatTurn.tsx#L114) | JSX li | — | `scribe-message-context` | [L1858](../../styles.css#L1858) |
| interaction/components/ContextPicker.tsx | [48](../../src/interaction/components/ContextPicker.tsx#L48) | JSX li | `scribe-context-chip scribe-chat-quote-chip` | `scribe-context-chips` | [L1410](../../styles.css#L1410) |
| interaction/components/ContextPicker.tsx | [70](../../src/interaction/components/ContextPicker.tsx#L70) | JSX li | `scribe-context-chip` | `scribe-context-chips` | [L1410](../../styles.css#L1410) |
| interaction/components/ContextPicker.tsx | [349](../../src/interaction/components/ContextPicker.tsx#L349) | JSX button (type=button, role=option) | — | `scribe-context-popover scribe-reference-menu` | [L1354](../../styles.css#L1354)、[L1359](../../styles.css#L1359)、[L5309](../../styles.css#L5309) |
| interaction/components/ExecutionModePicker.tsx | [75](../../src/interaction/components/ExecutionModePicker.tsx#L75) | JSX button (type=button) | — | `scribe-context-popover scribe-execution-menu` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/JumpNavigator.tsx | [131](../../src/interaction/components/JumpNavigator.tsx#L131) | JSX li | — | `scribe-turn-nav-items` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/QueuedMessages.tsx | [188](../../src/interaction/components/QueuedMessages.tsx#L188) | JSX li | `scribe-queue-row` | `scribe-queue-list` | [L535](../../styles.css#L535) |
| interaction/components/SkillTextArea.tsx | [51](../../src/interaction/components/SkillTextArea.tsx#L51) | JSX button (type=button, role=id ? 'option' : undefined) | — | `scribe-skill-menu-row` | [L5141](../../styles.css#L5141)、[L5151](../../styles.css#L5151) |
| interaction/components/SkillTextArea.tsx | [291](../../src/interaction/components/SkillTextArea.tsx#L291) | JSX li | — | `scribe-skill-scan-notices` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSkillPanel.tsx | [69](../../src/interaction/components/SlashSkillPanel.tsx#L69) | JSX li | — | `scribe-skill-scan-notices` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [217](../../src/interaction/components/SlashSuggestions.tsx#L217) | JSX button (type=button) | `scribe-slash-row` | `scribe-slash-panel-list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSuggestions.tsx | [435](../../src/interaction/components/SlashSuggestions.tsx#L435) | JSX button (type=button, role=option) | — | `scribe-context-popover scribe-slash-suggestions` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [243](../../src/interaction/components/SubagentsPanel.tsx#L243) | JSX li | `scribe-subagent-entry` | `scribe-subagent-list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SubagentsPanel.tsx | [244](../../src/interaction/components/SubagentsPanel.tsx#L244) | JSX button (type=button) | `scribe-subagent-row` | `scribe-subagent-entry` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [13](../../src/interaction/skills/importDialogs.tsx#L13) | JSX li | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [146](../../src/interaction/skills/importDialogs.tsx#L146) | JSX div | `scribe-skill-card scribe-skill-import-row` | `scribe-skill-dialog-body` | [L5184](../../styles.css#L5184) |
| interaction/skills/importDialogs.tsx | [202](../../src/interaction/skills/importDialogs.tsx#L202) | JSX div | `scribe-skill-card` | `scribe-skill-dialog-body` | [L5184](../../styles.css#L5184) |
| interaction/skills/skillDetails.tsx | [55](../../src/interaction/skills/skillDetails.tsx#L55) | JSX button (type=button, role=treeitem) | — | — | [L5254](../../styles.css#L5254)、[L5259](../../styles.css#L5259) |
| interaction/skills/skillUi.tsx | [189](../../src/interaction/skills/skillUi.tsx#L189) | JSX div | `scribe-skill-card` | `scribe-skill-list` | [L5184](../../styles.css#L5184) |
| interaction/slashActions.tsx | [118](../../src/interaction/slashActions.tsx#L118), [149](../../src/interaction/slashActions.tsx#L149) | DOM div (role=listitem) | — | `list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/slashActions.tsx | [119](../../src/interaction/slashActions.tsx#L119), [132](../../src/interaction/slashActions.tsx#L132) | DOM button (type=button) | `scribe-slash-mcp-row` | `item` | [L5407](../../styles.css#L5407) |
| interaction/slashActions.tsx | [120](../../src/interaction/slashActions.tsx#L120) | DOM div | `scribe-slash-mcp-row` | `item` | [L5407](../../styles.css#L5407) |
| interaction/slashActions.tsx | [150](../../src/interaction/slashActions.tsx#L150) | DOM button (type=button) | `scribe-slash-agent-row` | `item` | 按插入点查[外观索引](control-style-index.md) |

## 徽标与标签

本类覆盖 20 个源码位置。创建或调用形式包括 DOM span、JSX li、JSX span、JSX summary。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ModelConfigModal.ts | [540](../../src/interaction/ModelConfigModal.ts#L540) | DOM span | `scribe-thinking-chip` | `chips` | [L4616](../../styles.css#L4616)、[L4628](../../styles.css#L4628) |
| interaction/ModelSettings.ts | [282](../../src/interaction/ModelSettings.ts#L282) | DOM span | `scribe-provider-category-count` | — | [L4153](../../styles.css#L4153) |
| interaction/components/BackgroundShellJobs.tsx | [109](../../src/interaction/components/BackgroundShellJobs.tsx#L109) | JSX span | `scribe-job-dot` | — | [L2781](../../styles.css#L2781) |
| interaction/components/ChatTurn.tsx | [103](../../src/interaction/components/ChatTurn.tsx#L103), [123](../../src/interaction/components/ChatTurn.tsx#L123) | JSX li | `scribe-message-chip` | `scribe-message-context` | [L1858](../../styles.css#L1858) |
| interaction/components/ChatTurn.tsx | [108](../../src/interaction/components/ChatTurn.tsx#L108), [116](../../src/interaction/components/ChatTurn.tsx#L116) | JSX summary | `scribe-message-chip` | `scribe-message-selection` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [48](../../src/interaction/components/ContextPicker.tsx#L48) | JSX li | `scribe-context-chip scribe-chat-quote-chip` | `scribe-context-chips` | [L1410](../../styles.css#L1410) |
| interaction/components/ContextPicker.tsx | [70](../../src/interaction/components/ContextPicker.tsx#L70) | JSX li | `scribe-context-chip` | `scribe-context-chips` | [L1410](../../styles.css#L1410) |
| interaction/components/SkillTextArea.tsx | [55](../../src/interaction/components/SkillTextArea.tsx#L55) | JSX span | `scribe-skill-badge` | `scribe-skill-menu-row` | [L5204](../../styles.css#L5204) |
| interaction/components/SkillTextArea.tsx | [221](../../src/interaction/components/SkillTextArea.tsx#L221) | JSX span | `scribe-skill-mention-chip scribe-target-mention-chip` | `scribe-skill-mention-layer` | [L5055](../../styles.css#L5055)、[L5078](../../styles.css#L5078) |
| interaction/components/SkillTextArea.tsx | [225](../../src/interaction/components/SkillTextArea.tsx#L225) | JSX span | `scribe-skill-mention-chip` | `scribe-skill-mention-layer` | [L5055](../../styles.css#L5055) |
| interaction/components/SubagentsPanel.tsx | [107](../../src/interaction/components/SubagentsPanel.tsx#L107) | JSX span | `scribe-agent-badge` | — | [L4728](../../styles.css#L4728) |
| interaction/components/SubagentsPanel.tsx | [108](../../src/interaction/components/SubagentsPanel.tsx#L108) | JSX span | `scribe-agent-mark` | `scribe-agent-badge` | [L4750](../../styles.css#L4750) |
| interaction/credentialLink.ts | [11](../../src/interaction/credentialLink.ts#L11) | DOM span | `scribe-secret-dot` | `name` | [L3787](../../styles.css#L3787) |
| interaction/mcpServerForm.ts | [33](../../src/interaction/mcpServerForm.ts#L33) | DOM span | `scribe-secret-dot` | `link` | [L3787](../../styles.css#L3787) |
| interaction/modelCapabilityIcons.ts | [64](../../src/interaction/modelCapabilityIcons.ts#L64) | DOM span (role=img) | — | `badges` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [209](../../src/interaction/skills/skillDetails.tsx#L209), [210](../../src/interaction/skills/skillDetails.tsx#L210) | JSX span | `scribe-skill-badge` | `scribe-skill-inline` | [L5204](../../styles.css#L5204) |
| interaction/skills/skillUi.tsx | [195](../../src/interaction/skills/skillUi.tsx#L195) | JSX span | `scribe-skill-badge` | `scribe-skill-inline` | [L5204](../../styles.css#L5204) |

## 卡片

本类覆盖 13 个源码位置。创建或调用形式包括 DOM div、DOM section、JSX ActivityDisclosure、JSX div、JSX section。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ModelSettings.ts | [98](../../src/interaction/ModelSettings.ts#L98) | DOM div (role=listitem) | `scribe-provider-card` | `list` | [L3443](../../styles.css#L3443) |
| interaction/ModelSettings.ts | [330](../../src/interaction/ModelSettings.ts#L330), [366](../../src/interaction/ModelSettings.ts#L366) | DOM div (role=button) | `scribe-add-provider-card` | `grid` | [L4168](../../styles.css#L4168) |
| interaction/components/ApprovalView.tsx | [35](../../src/interaction/components/ApprovalView.tsx#L35) | DOM section | `scribe-approval-view` | — | [L3012](../../styles.css#L3012) |
| interaction/components/ChatPlanCard.tsx | [27](../../src/interaction/components/ChatPlanCard.tsx#L27) | JSX section | `scribe-task-card` | — | [L3961](../../styles.css#L3961) |
| interaction/components/ChatTurn.tsx | [286](../../src/interaction/components/ChatTurn.tsx#L286) | JSX ActivityDisclosure | `scribe-thinking-card` | `scribe-chat-timeline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/GeneratedVideoJobs.tsx | [60](../../src/interaction/components/GeneratedVideoJobs.tsx#L60) | JSX section | `scribe-generated-video-job` | — | [L2258](../../styles.css#L2258) |
| interaction/components/SkillActivityRow.tsx | [67](../../src/interaction/components/SkillActivityRow.tsx#L67) | JSX ActivityDisclosure | `scribe-tool-card scribe-skill-activity` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ToolActivityRow.tsx | [55](../../src/interaction/components/ToolActivityRow.tsx#L55) | JSX ActivityDisclosure | `scribe-tool-group` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ToolActivityRow.tsx | [88](../../src/interaction/components/ToolActivityRow.tsx#L88) | JSX ActivityDisclosure | `scribe-tool-card` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [146](../../src/interaction/skills/importDialogs.tsx#L146) | JSX div | `scribe-skill-card scribe-skill-import-row` | `scribe-skill-dialog-body` | [L5184](../../styles.css#L5184) |
| interaction/skills/importDialogs.tsx | [202](../../src/interaction/skills/importDialogs.tsx#L202) | JSX div | `scribe-skill-card` | `scribe-skill-dialog-body` | [L5184](../../styles.css#L5184) |
| interaction/skills/skillUi.tsx | [189](../../src/interaction/skills/skillUi.tsx#L189) | JSX div | `scribe-skill-card` | `scribe-skill-list` | [L5184](../../styles.css#L5184) |

## 空状态

本类覆盖 16 个源码位置。创建或调用形式包括 DOM div、DOM p、DOM span、JSX div、JSX p。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ContextPreferences.ts | [64](../../src/interaction/ContextPreferences.ts#L64) | DOM p | — | `modal.contentEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/McpSettings.ts | [124](../../src/interaction/McpSettings.ts#L124) | DOM div | `scribe-mcp-empty` | `list` | [L5627](../../styles.css#L5627) |
| interaction/McpSettingsEditor.ts | [90](../../src/interaction/McpSettingsEditor.ts#L90) | DOM div | `scribe-mcp-empty` | `toolList` | [L5627](../../styles.css#L5627) |
| interaction/ModelSettings.ts | [78](../../src/interaction/ModelSettings.ts#L78) | DOM div | `scribe-models-empty` | `panel` | [L3526](../../styles.css#L3526) |
| interaction/ModelSettings.ts | [111](../../src/interaction/ModelSettings.ts#L111) | DOM span | — | `subline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ModelSettings.ts | [198](../../src/interaction/ModelSettings.ts#L198) | DOM div | `scribe-models-empty` | `content` | [L3526](../../styles.css#L3526) |
| interaction/ModelSettings.ts | [293](../../src/interaction/ModelSettings.ts#L293) | DOM div | `scribe-models-empty` | `this.contentEl` | [L3526](../../styles.css#L3526) |
| interaction/ProviderConfigModal.ts | [567](../../src/interaction/ProviderConfigModal.ts#L567) | DOM div | `scribe-models-empty` | `results` | [L3526](../../styles.css#L3526) |
| interaction/ProviderConfigModal.ts | [642](../../src/interaction/ProviderConfigModal.ts#L642) | DOM div | `scribe-models-empty` | `rows` | [L3526](../../styles.css#L3526) |
| interaction/components/ChatModelPicker.tsx | [198](../../src/interaction/components/ChatModelPicker.tsx#L198) | JSX p (role=status) | — | `scribe-chat-model-options` | [L1107](../../styles.css#L1107) |
| interaction/components/SkillTextArea.tsx | [294](../../src/interaction/components/SkillTextArea.tsx#L294) | JSX p (role=status) | — | `scribe-skill-suggestions scribe-context-popover` | [L5113](../../styles.css#L5113) |
| interaction/components/SlashSkillPanel.tsx | [66](../../src/interaction/components/SlashSkillPanel.tsx#L66) | JSX p (role=status) | `scribe-slash-panel-info` | — | [L5472](../../styles.css#L5472) |
| interaction/skills/importDialogs.tsx | [145](../../src/interaction/skills/importDialogs.tsx#L145) | JSX p | — | `scribe-skill-dialog-body` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [201](../../src/interaction/skills/skillUi.tsx#L201) | JSX p | — | `scribe-skill-list` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [201](../../src/interaction/skills/skillUi.tsx#L201) | JSX div | `scribe-skill-empty` | `scribe-skill-list` | [L5210](../../styles.css#L5210) |
| interaction/slashActions.tsx | [111](../../src/interaction/slashActions.tsx#L111) | DOM p | `scribe-slash-panel-message` | `host` | [L5464](../../styles.css#L5464) |

## 加载与状态

本类覆盖 48 个源码位置。创建或调用形式包括 DOM div、DOM p、DOM span、JSX ShimmerText、JSX div、JSX p、JSX small、JSX span。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ChatTabs.tsx | [263](../../src/interaction/ChatTabs.tsx#L263) | JSX p (role=status) | `scribe-chat-loading` | `scribe-chat-workspace` | [L1608](../../styles.css#L1608) |
| interaction/McpSettings.ts | [101](../../src/interaction/McpSettings.ts#L101) | DOM div (role=status) | `scribe-mcp-announcement` | `page` | [L2190](../../styles.css#L2190) |
| interaction/McpSettings.ts | [200](../../src/interaction/McpSettings.ts#L200) | DOM div (role=status) | `scribe-mcp-issue` | `contentEl` | [L5762](../../styles.css#L5762) |
| interaction/McpSettings.ts | [201](../../src/interaction/McpSettings.ts#L201) | DOM p (role=status) | `scribe-mcp-description` | `contentEl` | [L5561](../../styles.css#L5561) |
| interaction/McpSettingsEditor.ts | [31](../../src/interaction/McpSettingsEditor.ts#L31) | DOM div (role=status) | `scribe-mcp-status` | `heading` | [L5759](../../styles.css#L5759) |
| interaction/ModelConfigModal.ts | [277](../../src/interaction/ModelConfigModal.ts#L277) | DOM div (role=status) | `scribe-dialog-muted` | `fields` | [L3707](../../styles.css#L3707) |
| interaction/ProviderConfigModal.ts | [564](../../src/interaction/ProviderConfigModal.ts#L564) | DOM div (role=status) | `scribe-dialog-muted` | `panel` | [L3707](../../styles.css#L3707) |
| interaction/ProviderConfigModal.ts | [654](../../src/interaction/ProviderConfigModal.ts#L654) | DOM span | `scribe-model-fetch-spinner` | `fetchControl` | [L4299](../../styles.css#L4299) |
| interaction/ServiceSettings.ts | [67](../../src/interaction/ServiceSettings.ts#L67) | DOM div (role=status) | `scribe-settings-description` | `pdfGroup` | [L3282](../../styles.css#L3282) |
| interaction/ServiceSettings.ts | [138](../../src/interaction/ServiceSettings.ts#L138) | DOM div (role=status) | `scribe-settings-description` | `searchGroup` | [L3282](../../styles.css#L3282) |
| interaction/components/ChatModelPicker.tsx | [198](../../src/interaction/components/ChatModelPicker.tsx#L198) | JSX p (role=status) | — | `scribe-chat-model-options` | [L1107](../../styles.css#L1107) |
| interaction/components/ChatNavigation.tsx | [119](../../src/interaction/components/ChatNavigation.tsx#L119) | JSX p (role=status) | `scribe-chat-loading` | `scribe-history-panel` | [L1608](../../styles.css#L1608) |
| interaction/components/ChatTaskProgress.tsx | [29](../../src/interaction/components/ChatTaskProgress.tsx#L29) | JSX span (role=status) | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTaskProgress.tsx | [33](../../src/interaction/components/ChatTaskProgress.tsx#L33) | JSX span | `scribe-working-announcement` | — | [L2190](../../styles.css#L2190) |
| interaction/components/ChatTaskProgress.tsx | [39](../../src/interaction/components/ChatTaskProgress.tsx#L39) | JSX span | `scribe-working-announcement` | `scribe-chat-task-list` | [L2190](../../styles.css#L2190) |
| interaction/components/ContextPicker.tsx | [345](../../src/interaction/components/ContextPicker.tsx#L345), [347](../../src/interaction/components/ContextPicker.tsx#L347) | JSX p (role=status) | `scribe-chat-loading` | `scribe-context-popover scribe-reference-menu` | [L1608](../../styles.css#L1608) |
| interaction/components/ExecutionView.tsx | [144](../../src/interaction/components/ExecutionView.tsx#L144) | JSX p (role=status) | `scribe-chat-loading` | `scribe-chat-column` | [L1608](../../styles.css#L1608) |
| interaction/components/GeneratedMedia.tsx | [56](../../src/interaction/components/GeneratedMedia.tsx#L56) | JSX span (role=status) | `scribe-chat-media-error` | — | [L2292](../../styles.css#L2292) |
| interaction/components/GeneratedVideoJobs.tsx | [46](../../src/interaction/components/GeneratedVideoJobs.tsx#L46) | JSX p (role=status) | `scribe-chat-media-error` | — | [L2292](../../styles.css#L2292) |
| interaction/components/GeneratedVideoJobs.tsx | [61](../../src/interaction/components/GeneratedVideoJobs.tsx#L61) | JSX div (role=status) | — | `scribe-generated-video-job` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/QueuedMessages.tsx | [205](../../src/interaction/components/QueuedMessages.tsx#L205) | JSX span (role=status) | `scribe-queue-status` | `scribe-queue-row` | [L589](../../styles.css#L589)、[L615](../../styles.css#L615) |
| interaction/components/ShimmerText.tsx | [61](../../src/interaction/components/ShimmerText.tsx#L61) | JSX span | `scribe-working-shimmer` | — | [L2177](../../styles.css#L2177) |
| interaction/components/SkillActivityRow.tsx | [74](../../src/interaction/components/SkillActivityRow.tsx#L74) | JSX span (role=status) | `scribe-skill-caption` | `scribe-tool-body` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [293](../../src/interaction/components/SkillTextArea.tsx#L293), [294](../../src/interaction/components/SkillTextArea.tsx#L294) | JSX p (role=status) | — | `scribe-skill-suggestions scribe-context-popover` | [L5113](../../styles.css#L5113) |
| interaction/components/SlashSkillPanel.tsx | [65](../../src/interaction/components/SlashSkillPanel.tsx#L65), [66](../../src/interaction/components/SlashSkillPanel.tsx#L66) | JSX p (role=status) | `scribe-slash-panel-info` | — | [L5472](../../styles.css#L5472) |
| interaction/components/WorkingRow.tsx | [27](../../src/interaction/components/WorkingRow.tsx#L27) | JSX div (role=status) | `scribe-timeline-activity` | — | [L2155](../../styles.css#L2155) |
| interaction/components/WorkingRow.tsx | [31](../../src/interaction/components/WorkingRow.tsx#L31) | JSX ShimmerText | — | `scribe-timeline-activity` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/WorkingRow.tsx | [32](../../src/interaction/components/WorkingRow.tsx#L32) | JSX span | `scribe-working-announcement` | `scribe-timeline-activity` | [L2190](../../styles.css#L2190) |
| interaction/imagePreview.ts | [15](../../src/interaction/imagePreview.ts#L15) | DOM p (role=status) | — | `modal.contentEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mediaSettingsUi.ts | [43](../../src/interaction/mediaSettingsUi.ts#L43) | DOM div (role=status) | `scribe-settings-description` | `section` | [L3282](../../styles.css#L3282) |
| interaction/mediaSettingsUi.ts | [85](../../src/interaction/mediaSettingsUi.ts#L85) | DOM div (role=status) | `scribe-settings-description` | `group` | [L3282](../../styles.css#L3282) |
| interaction/renderChatMedia.ts | [43](../../src/interaction/renderChatMedia.ts#L43), [142](../../src/interaction/renderChatMedia.ts#L142) | DOM span | `scribe-chat-media-error` | — | [L2292](../../styles.css#L2292) |
| interaction/skills/importDialogs.tsx | [143](../../src/interaction/skills/importDialogs.tsx#L143), [198](../../src/interaction/skills/importDialogs.tsx#L198) | JSX p (role=status) | — | `scribe-skill-dialog-body` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [154](../../src/interaction/skills/importDialogs.tsx#L154) | JSX p (role=status) | — | `scribe-skill-card scribe-skill-import-row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [203](../../src/interaction/skills/importDialogs.tsx#L203) | JSX small (role=status) | — | `scribe-skill-card` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [109](../../src/interaction/skills/skillDetails.tsx#L109) | JSX p (role=status) | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [227](../../src/interaction/skills/skillDetails.tsx#L227) | JSX p (role=status) | — | `scribe-skill-page scribe-skill-detail` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [232](../../src/interaction/skills/skillDetails.tsx#L232) | JSX small (role=status) | — | `scribe-skill-doc-head` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [243](../../src/interaction/skills/skillDetails.tsx#L243) | JSX p (role=status) | — | `scribe-skill-document` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [182](../../src/interaction/skills/skillUi.tsx#L182) | JSX p (role=status) | — | `scribe-settings-group scribe-skill-library` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillUi.tsx | [183](../../src/interaction/skills/skillUi.tsx#L183), [184](../../src/interaction/skills/skillUi.tsx#L184), [202](../../src/interaction/skills/skillUi.tsx#L202) | JSX p (role=status) | `scribe-skill-meta` | `scribe-settings-group scribe-skill-library` | [L5182](../../styles.css#L5182) |

## 折叠

本类覆盖 37 个源码位置。创建或调用形式包括 DOM details、DOM div、DOM summary、JSX ActivityDisclosure、JSX details、JSX summary。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/ModelConfigModal.ts | [510](../../src/interaction/ModelConfigModal.ts#L510) | DOM div | `scribe-thinking-editor scribe-hidden` | — | [L4660](../../styles.css#L4660) |
| interaction/ResumeConfirmModal.ts | [33](../../src/interaction/ResumeConfirmModal.ts#L33) | DOM details | — | `modal.contentEl` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ResumeConfirmModal.ts | [34](../../src/interaction/ResumeConfirmModal.ts#L34) | DOM summary | — | `scope` | 按插入点查[外观索引](control-style-index.md) |
| interaction/ServiceSettings.ts | [190](../../src/interaction/ServiceSettings.ts#L190) | DOM details | `scribe-mcp-advanced scribe-search-advanced` | `searchGroup` | [L5751](../../styles.css#L5751)、[L5754](../../styles.css#L5754) |
| interaction/ServiceSettings.ts | [191](../../src/interaction/ServiceSettings.ts#L191) | DOM summary | — | `advanced` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatPlanCard.tsx | [28](../../src/interaction/components/ChatPlanCard.tsx#L28) | JSX details | — | `scribe-task-card` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatPlanCard.tsx | [29](../../src/interaction/components/ChatPlanCard.tsx#L29) | JSX summary | — | `scribe-task-card` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [107](../../src/interaction/components/ChatTurn.tsx#L107), [115](../../src/interaction/components/ChatTurn.tsx#L115) | JSX details | `scribe-message-selection` | `scribe-message-context` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [108](../../src/interaction/components/ChatTurn.tsx#L108), [116](../../src/interaction/components/ChatTurn.tsx#L116) | JSX summary | `scribe-message-chip` | `scribe-message-selection` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTurn.tsx | [286](../../src/interaction/components/ChatTurn.tsx#L286) | JSX ActivityDisclosure | `scribe-thinking-card` | `scribe-chat-timeline` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ContextPicker.tsx | [49](../../src/interaction/components/ContextPicker.tsx#L49) | JSX details | `scribe-selection-preview` | `scribe-context-chip scribe-chat-quote-chip` | [L1496](../../styles.css#L1496) |
| interaction/components/ContextPicker.tsx | [52](../../src/interaction/components/ContextPicker.tsx#L52) | JSX summary | — | `scribe-selection-preview` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/FileChanges.tsx | [42](../../src/interaction/components/FileChanges.tsx#L42) | JSX details | `scribe-approval-full-text` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/FileChanges.tsx | [43](../../src/interaction/components/FileChanges.tsx#L43) | JSX summary | — | `scribe-approval-full-text` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillActivityRow.tsx | [67](../../src/interaction/components/SkillActivityRow.tsx#L67) | JSX ActivityDisclosure | `scribe-tool-card scribe-skill-activity` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SkillTextArea.tsx | [289](../../src/interaction/components/SkillTextArea.tsx#L289) | JSX details | `scribe-skill-scan-notices` | `scribe-skill-suggestions scribe-context-popover` | [L5118](../../styles.css#L5118) |
| interaction/components/SkillTextArea.tsx | [290](../../src/interaction/components/SkillTextArea.tsx#L290) | JSX summary | — | `scribe-skill-scan-notices` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/SlashSkillPanel.tsx | [67](../../src/interaction/components/SlashSkillPanel.tsx#L67) | JSX details | `scribe-skill-scan-notices` | — | [L5118](../../styles.css#L5118) |
| interaction/components/SlashSkillPanel.tsx | [68](../../src/interaction/components/SlashSkillPanel.tsx#L68) | JSX summary | — | `scribe-skill-scan-notices` | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ToolActivityRow.tsx | [55](../../src/interaction/components/ToolActivityRow.tsx#L55) | JSX ActivityDisclosure | `scribe-tool-group` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ToolActivityRow.tsx | [88](../../src/interaction/components/ToolActivityRow.tsx#L88) | JSX ActivityDisclosure | `scribe-tool-card` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [164](../../src/interaction/mcpServerForm.ts#L164) | DOM details | `scribe-mcp-advanced is-wide` | `remote` | [L5751](../../styles.css#L5751) |
| interaction/mcpServerForm.ts | [165](../../src/interaction/mcpServerForm.ts#L165) | DOM summary | — | `auth` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [178](../../src/interaction/mcpServerForm.ts#L178) | DOM details | `scribe-mcp-advanced is-wide` | `parent` | [L5751](../../styles.css#L5751) |
| interaction/mcpServerForm.ts | [179](../../src/interaction/mcpServerForm.ts#L179) | DOM summary | — | `advanced` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [13](../../src/interaction/skills/importDialogs.tsx#L13) | JSX details | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [13](../../src/interaction/skills/importDialogs.tsx#L13) | JSX summary | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [153](../../src/interaction/skills/importDialogs.tsx#L153) | JSX details | — | `scribe-skill-card scribe-skill-import-row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [153](../../src/interaction/skills/importDialogs.tsx#L153) | JSX summary | — | `scribe-skill-card scribe-skill-import-row` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [53](../../src/interaction/skills/skillDetails.tsx#L53) | JSX details | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [53](../../src/interaction/skills/skillDetails.tsx#L53) | JSX summary | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [74](../../src/interaction/skills/skillDetails.tsx#L74) | JSX details | `scribe-skill-metadata` | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/skillDetails.tsx | [74](../../src/interaction/skills/skillDetails.tsx#L74) | JSX summary | — | `scribe-skill-metadata` | 按插入点查[外观索引](control-style-index.md) |
| interaction/slashActions.tsx | [225](../../src/interaction/slashActions.tsx#L225) | JSX details | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/slashActions.tsx | [226](../../src/interaction/slashActions.tsx#L226) | JSX summary | — | — | 按插入点查[外观索引](control-style-index.md) |

## 文件树

本类覆盖 2 个源码位置。创建或调用形式包括 JSX button、JSX ul。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/skills/skillDetails.tsx | [50](../../src/interaction/skills/skillDetails.tsx#L50) | JSX ul (role=prefix ? 'group' : 'tree') | — | — | [L5251](../../styles.css#L5251)、[L5253](../../styles.css#L5253) |
| interaction/skills/skillDetails.tsx | [55](../../src/interaction/skills/skillDetails.tsx#L55) | JSX button (type=button, role=treeitem) | — | — | [L5254](../../styles.css#L5254)、[L5259](../../styles.css#L5259) |

## 进度

本类覆盖 4 个源码位置。创建或调用形式包括 JSX ContextRing、JSX TaskMark、JSX progress。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/components/ChatMetrics.tsx | [92](../../src/interaction/components/ChatMetrics.tsx#L92) | JSX ContextRing | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatMetrics.tsx | [95](../../src/interaction/components/ChatMetrics.tsx#L95) | JSX progress | `scribe-context-progress` | — | [L2137](../../styles.css#L2137) |
| interaction/components/ChatTaskProgress.tsx | [35](../../src/interaction/components/ChatTaskProgress.tsx#L35) | JSX TaskMark | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/ChatTaskProgress.tsx | [38](../../src/interaction/components/ChatTaskProgress.tsx#L38) | JSX TaskMark | — | `scribe-chat-task-list` | 按插入点查[外观索引](control-style-index.md) |

## 媒体与拖放

本类覆盖 17 个源码位置。创建或调用形式包括 DOM a、DOM audio / video、DOM button、DOM div、DOM img、DOM img / a、JSX MediaPlayer、JSX audio、JSX button、JSX img、JSX video、对已渲染链接追加行为 a。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/McpSettings.ts | [129](../../src/interaction/McpSettings.ts#L129) | DOM div (role=listitem) | `scribe-mcp-row` | `list` | [L5613](../../styles.css#L5613)、[L5634](../../styles.css#L5634) |
| interaction/McpSettings.ts | [131](../../src/interaction/McpSettings.ts#L131) | DOM button (type=button) | `clickable-icon scribe-mcp-reorder` | `row` | [L5667](../../styles.css#L5667) |
| interaction/components/GeneratedMedia.tsx | [23](../../src/interaction/components/GeneratedMedia.tsx#L23) | JSX video | `scribe-chat-player` | — | [L2282](../../styles.css#L2282)、[L2288](../../styles.css#L2288) |
| interaction/components/GeneratedMedia.tsx | [23](../../src/interaction/components/GeneratedMedia.tsx#L23) | JSX audio | `scribe-chat-player` | — | [L2282](../../styles.css#L2282) |
| interaction/components/GeneratedMedia.tsx | [59](../../src/interaction/components/GeneratedMedia.tsx#L59) | JSX MediaPlayer | — | — | 按插入点查[外观索引](control-style-index.md) |
| interaction/components/GeneratedMedia.tsx | [60](../../src/interaction/components/GeneratedMedia.tsx#L60) | JSX button (type=button) | `scribe-generated-image-preview` | — | [L2265](../../styles.css#L2265) |
| interaction/components/GeneratedMedia.tsx | [65](../../src/interaction/components/GeneratedMedia.tsx#L65) | JSX img | `scribe-chat-zoomable` | `scribe-generated-image-preview` | [L2247](../../styles.css#L2247)、[L2276](../../styles.css#L2276) |
| interaction/components/PastedImageThumbnail.tsx | [20](../../src/interaction/components/PastedImageThumbnail.tsx#L20) | JSX button (type=button) | `scribe-pasted-image-button` | — | [L1454](../../styles.css#L1454)、[L1464](../../styles.css#L1464) |
| interaction/components/PastedImageThumbnail.tsx | [25](../../src/interaction/components/PastedImageThumbnail.tsx#L25) | JSX img | — | `scribe-pasted-image-button` | [L1468](../../styles.css#L1468) |
| interaction/imagePreview.ts | [12](../../src/interaction/imagePreview.ts#L12) | DOM img | — | `scribe-image-preview-modal` | [L2302](../../styles.css#L2302) |
| interaction/imagePreview.ts | [19](../../src/interaction/imagePreview.ts#L19) | DOM a | — | `预览弹窗内容` | 沿用宿主链接与主题 |
| interaction/renderChatMedia.ts | [31](../../src/interaction/renderChatMedia.ts#L31) | DOM audio / video | `scribe-chat-player` | — | [L2282](../../styles.css#L2282) |
| interaction/renderChatMedia.ts | [77](../../src/interaction/renderChatMedia.ts#L77) | DOM a | `external-link` | `宿主 Markdown 块` | 沿用宿主链接与主题 |
| interaction/renderChatMedia.ts | [110](../../src/interaction/renderChatMedia.ts#L110) | 对已渲染链接追加行为 a | `scribe-chat-media-link` | `宿主 Markdown 块` | 沿用宿主链接与主题 |
| interaction/renderChatMedia.ts | [136](../../src/interaction/renderChatMedia.ts#L136) | DOM img | — | `宿主 Markdown 块` | 按插入点查[外观索引](control-style-index.md) |
| interaction/renderChatMedia.ts | [152](../../src/interaction/renderChatMedia.ts#L152) | DOM img / a | `scribe-chat-zoomable` | — | [L2247](../../styles.css#L2247) |
| interaction/skills/importDialogs.tsx | [71](../../src/interaction/skills/importDialogs.tsx#L71) | JSX button (type=button) | `scribe-skill-drop` | `scribe-skill-dialog-body` | [L5210](../../styles.css#L5210)、[L5211](../../styles.css#L5211) |

## 密钥

本类覆盖 2 个源码位置。创建或调用形式包括 宿主构造 SecretComponent。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/credentialLink.ts | [14](../../src/interaction/credentialLink.ts#L14) | 宿主构造 SecretComponent | — | `app` | 按插入点查[外观索引](control-style-index.md) |
| interaction/mcpServerForm.ts | [30](../../src/interaction/mcpServerForm.ts#L30) | 宿主构造 SecretComponent | — | `app` | 按插入点查[外观索引](control-style-index.md) |

## 系统选择器

本类覆盖 3 个源码位置。创建或调用形式包括 系统对话框 pickExternalReference。

| 文件（src/ 下） | 行 | 写法 | 控件类 | 包围类或插入点 | CSS 线索 |
|---|---|---|---|---|---|
| interaction/components/ContextPicker.tsx | [240](../../src/interaction/components/ContextPicker.tsx#L240) | 系统对话框 pickExternalReference | — | `document` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/generalSettings.ts | [44](../../src/interaction/skills/generalSettings.ts#L44) | 系统对话框 pickExternalReference | — | `container.ownerDocument` | 按插入点查[外观索引](control-style-index.md) |
| interaction/skills/importDialogs.tsx | [62](../../src/interaction/skills/importDialogs.tsx#L62) | 系统对话框 pickExternalReference | — | `host.current.ownerDocument` | 按插入点查[外观索引](control-style-index.md) |

