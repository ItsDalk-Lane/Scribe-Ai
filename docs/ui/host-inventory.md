# 宿主控件与调用入口

**读代码推断。** 用户选定方案 A。原生设置行及其文字框、下拉框、开关、按钮继续由宿主绘制。设置页返回一个分组定义，在宿主提供的控件容器内绘制插件页面。生产源码中对 `SettingGroup` 类的直接使用为 0 处。普通设置行中自绘的按钮、图标和其他内容按控件清单逐一迁移。页内的说明观察器会读取宿主节点中的描述文字，把最新文本同步给标题旁的提示图标。[设置页分组](../../src/interaction/SettingsTab.ts#L45) · [描述观察器](../../src/interaction/settingsHelp.ts#L29) · [设置行明细](settings-rows.md)

**读代码推断。** 宿主创建弹窗外壳、右键菜单、通知、悬停提示、密钥选择器及 Markdown 正文。密钥字段的插件按钮代理打开宿主选择器。获取文件和目录有两条不同的路径：库内候选由插件根据 Vault 数据筛选，通过自绘面板展示，库外文件和文件夹则可通过当前窗口的桌面对话框选择。生产源码没有继承或直接构造宿主输入建议器的调用。技能和斜杠命令的匹配列表也由插件绘制。[窗口与间接入口](surface-inventory.md) · [库内候选](../../src/interaction/vaultSuggestions.ts#L7) · [系统窗口](../../src/interaction/externalReferencePicker.ts#L37)

**机器验证。** 以下按生产语法树的调用节点计数，排除测试夹具以及嵌入的示例字符串。同一个工厂在运行时可以绘制多行。设置行的业务键、名称、描述、按钮和条件另见逐行表。

### extends ItemView（3 处）

- `src/interaction/ChatView.tsx` [L12](../../src/interaction/ChatView.tsx#L12)
- `src/interaction/SideChatView.tsx` [L216](../../src/interaction/SideChatView.tsx#L216)
- `src/interaction/SubagentView.tsx` [L15](../../src/interaction/SubagentView.tsx#L15)

### extends Modal（7 处）

- `src/interaction/McpSettings.ts` [L190](../../src/interaction/McpSettings.ts#L190)
- `src/interaction/McpSettingsEditor.ts` [L11](../../src/interaction/McpSettingsEditor.ts#L11)
- `src/interaction/ModelConfigModal.ts` [L50](../../src/interaction/ModelConfigModal.ts#L50)
- `src/interaction/ModelSettings.ts` [L247](../../src/interaction/ModelSettings.ts#L247)
- `src/interaction/ProviderConfigModal.ts` [L82](../../src/interaction/ProviderConfigModal.ts#L82)
- `src/interaction/WritingRulesSettings.ts` [L13](../../src/interaction/WritingRulesSettings.ts#L13)
- `src/interaction/oauthInteraction.ts` [L10](../../src/interaction/oauthInteraction.ts#L10)

### extends PluginSettingTab（1 处）

- `src/interaction/SettingsTab.ts` [L24](../../src/interaction/SettingsTab.ts#L24)

### MarkdownRenderer.render（2 处）

- `src/interaction/components/ChatMarkdown.tsx` [L89](../../src/interaction/components/ChatMarkdown.tsx#L89)
- `src/interaction/skills/skillDetails.tsx` [L43](../../src/interaction/skills/skillDetails.tsx#L43)

### pickExternalReference（3 处）

- `src/interaction/components/ContextPicker.tsx` [L240](../../src/interaction/components/ContextPicker.tsx#L240)
- `src/interaction/skills/generalSettings.ts` [L44](../../src/interaction/skills/generalSettings.ts#L44)
- `src/interaction/skills/importDialogs.tsx` [L62](../../src/interaction/skills/importDialogs.tsx#L62)

### vaultSuggestions（2 处）

- `src/interaction/App.tsx` [L968](../../src/interaction/App.tsx#L968)
- `src/interaction/components/ContextPicker.tsx` [L259](../../src/interaction/components/ContextPicker.tsx#L259)

### 宿主 setTooltip（4 处）

- `src/interaction/settingsHelp.ts` [L9](../../src/interaction/settingsHelp.ts#L9)、[L24](../../src/interaction/settingsHelp.ts#L24)
- `src/interaction/skills/skillDetails.tsx` [L88](../../src/interaction/skills/skillDetails.tsx#L88)
- `src/interaction/skills/skillUi.tsx` [L194](../../src/interaction/skills/skillUi.tsx#L194)

### 控件的 setTooltip（9 处）

- `src/interaction/ModelSettings.ts` [L127](../../src/interaction/ModelSettings.ts#L127)、[L138](../../src/interaction/ModelSettings.ts#L138)、[L147](../../src/interaction/ModelSettings.ts#L147)、[L165](../../src/interaction/ModelSettings.ts#L165)、[L173](../../src/interaction/ModelSettings.ts#L173)
- `src/interaction/ProviderConfigModal.ts` [L576](../../src/interaction/ProviderConfigModal.ts#L576)、[L604](../../src/interaction/ProviderConfigModal.ts#L604)
- `src/interaction/SubagentSettings.ts` [L79](../../src/interaction/SubagentSettings.ts#L79)
- `src/interaction/skills/generalSettings.ts` [L49](../../src/interaction/skills/generalSettings.ts#L49)

### 构造 ButtonComponent（31 处）

- `src/interaction/ConfirmModal.ts` [L28](../../src/interaction/ConfirmModal.ts#L28)、[L29](../../src/interaction/ConfirmModal.ts#L29)
- `src/interaction/ModelConfigModal.ts` [L221](../../src/interaction/ModelConfigModal.ts#L221)、[L471](../../src/interaction/ModelConfigModal.ts#L471)、[L472](../../src/interaction/ModelConfigModal.ts#L472)
- `src/interaction/ModelSettings.ts` [L136](../../src/interaction/ModelSettings.ts#L136)、[L145](../../src/interaction/ModelSettings.ts#L145)、[L163](../../src/interaction/ModelSettings.ts#L163)、[L171](../../src/interaction/ModelSettings.ts#L171)
- `src/interaction/ProviderConfigModal.ts` [L331](../../src/interaction/ProviderConfigModal.ts#L331)、[L390](../../src/interaction/ProviderConfigModal.ts#L390)、[L391](../../src/interaction/ProviderConfigModal.ts#L391)、[L396](../../src/interaction/ProviderConfigModal.ts#L396)、[L398](../../src/interaction/ProviderConfigModal.ts#L398)、[L399](../../src/interaction/ProviderConfigModal.ts#L399)、[L542](../../src/interaction/ProviderConfigModal.ts#L542)、[L575](../../src/interaction/ProviderConfigModal.ts#L575)、[L602](../../src/interaction/ProviderConfigModal.ts#L602)
- `src/interaction/ResumeConfirmModal.ts` [L54](../../src/interaction/ResumeConfirmModal.ts#L54)、[L55](../../src/interaction/ResumeConfirmModal.ts#L55)
- `src/interaction/SubagentSettings.ts` [L168](../../src/interaction/SubagentSettings.ts#L168)、[L169](../../src/interaction/SubagentSettings.ts#L169)
- `src/interaction/WritingRulesSettings.ts` [L37](../../src/interaction/WritingRulesSettings.ts#L37)、[L45](../../src/interaction/WritingRulesSettings.ts#L45)、[L50](../../src/interaction/WritingRulesSettings.ts#L50)、[L51](../../src/interaction/WritingRulesSettings.ts#L51)、[L86](../../src/interaction/WritingRulesSettings.ts#L86)、[L88](../../src/interaction/WritingRulesSettings.ts#L88)、[L90](../../src/interaction/WritingRulesSettings.ts#L90)
- `src/interaction/oauthInteraction.ts` [L55](../../src/interaction/oauthInteraction.ts#L55)、[L56](../../src/interaction/oauthInteraction.ts#L56)

### 构造 Component（2 处）

- `src/interaction/components/ChatMarkdown.tsx` [L73](../../src/interaction/components/ChatMarkdown.tsx#L73)
- `src/interaction/skills/skillDetails.tsx` [L40](../../src/interaction/skills/skillDetails.tsx#L40)

### 构造 DropdownComponent（12 处）

- `src/interaction/McpSettings.ts` [L62](../../src/interaction/McpSettings.ts#L62)
- `src/interaction/ModelConfigModal.ts` [L262](../../src/interaction/ModelConfigModal.ts#L262)
- `src/interaction/ProviderConfigModal.ts` [L289](../../src/interaction/ProviderConfigModal.ts#L289)、[L341](../../src/interaction/ProviderConfigModal.ts#L341)、[L374](../../src/interaction/ProviderConfigModal.ts#L374)
- `src/interaction/SubagentSettings.ts` [L129](../../src/interaction/SubagentSettings.ts#L129)、[L143](../../src/interaction/SubagentSettings.ts#L143)
- `src/interaction/modelConfigFields.ts` [L37](../../src/interaction/modelConfigFields.ts#L37)、[L101](../../src/interaction/modelConfigFields.ts#L101)、[L107](../../src/interaction/modelConfigFields.ts#L107)、[L167](../../src/interaction/modelConfigFields.ts#L167)
- `src/interaction/oauthInteraction.ts` [L37](../../src/interaction/oauthInteraction.ts#L37)

### 构造 Menu（6 处）

- `src/interaction/McpSettings.ts` [L43](../../src/interaction/McpSettings.ts#L43)、[L90](../../src/interaction/McpSettings.ts#L90)、[L138](../../src/interaction/McpSettings.ts#L138)
- `src/interaction/components/ChatTabBar.tsx` [L102](../../src/interaction/components/ChatTabBar.tsx#L102)、[L198](../../src/interaction/components/ChatTabBar.tsx#L198)
- `src/interaction/components/SubagentsPanel.tsx` [L209](../../src/interaction/components/SubagentsPanel.tsx#L209)

### 构造 Modal（11 处）

- `src/interaction/ConfirmModal.ts` [L16](../../src/interaction/ConfirmModal.ts#L16)
- `src/interaction/ContextPreferences.ts` [L8](../../src/interaction/ContextPreferences.ts#L8)、[L30](../../src/interaction/ContextPreferences.ts#L30)、[L51](../../src/interaction/ContextPreferences.ts#L51)
- `src/interaction/ResumeConfirmModal.ts` [L17](../../src/interaction/ResumeConfirmModal.ts#L17)
- `src/interaction/SubagentSettings.ts` [L105](../../src/interaction/SubagentSettings.ts#L105)
- `src/interaction/WritingRulesSettings.ts` [L83](../../src/interaction/WritingRulesSettings.ts#L83)
- `src/interaction/imagePreview.ts` [L8](../../src/interaction/imagePreview.ts#L8)
- `src/interaction/skills/dialog.tsx` [L22](../../src/interaction/skills/dialog.tsx#L22)
- `src/interaction/skills/generalSettings.ts` [L27](../../src/interaction/skills/generalSettings.ts#L27)
- `src/interaction/useChatGoal.tsx` [L79](../../src/interaction/useChatGoal.tsx#L79)

### 构造 Notice（51 处）

- `src/interaction/App.tsx` [L330](../../src/interaction/App.tsx#L330)、[L359](../../src/interaction/App.tsx#L359)
- `src/interaction/ChatTabs.tsx` [L98](../../src/interaction/ChatTabs.tsx#L98)、[L103](../../src/interaction/ChatTabs.tsx#L103)、[L226](../../src/interaction/ChatTabs.tsx#L226)
- `src/interaction/ContextPreferences.ts` [L62](../../src/interaction/ContextPreferences.ts#L62)、[L72](../../src/interaction/ContextPreferences.ts#L72)、[L89](../../src/interaction/ContextPreferences.ts#L89)
- `src/interaction/McpSettings.ts` [L39](../../src/interaction/McpSettings.ts#L39)、[L51](../../src/interaction/McpSettings.ts#L51)、[L221](../../src/interaction/McpSettings.ts#L221)
- `src/interaction/ModelConfigModal.ts` [L701](../../src/interaction/ModelConfigModal.ts#L701)、[L706](../../src/interaction/ModelConfigModal.ts#L706)、[L712](../../src/interaction/ModelConfigModal.ts#L712)、[L742](../../src/interaction/ModelConfigModal.ts#L742)
- `src/interaction/ModelSettings.ts` [L132](../../src/interaction/ModelSettings.ts#L132)
- `src/interaction/ProviderConfigModal.ts` [L428](../../src/interaction/ProviderConfigModal.ts#L428)、[L433](../../src/interaction/ProviderConfigModal.ts#L433)、[L468](../../src/interaction/ProviderConfigModal.ts#L468)、[L511](../../src/interaction/ProviderConfigModal.ts#L511)、[L757](../../src/interaction/ProviderConfigModal.ts#L757)、[L801](../../src/interaction/ProviderConfigModal.ts#L801)
- `src/interaction/SettingsTab.ts` [L219](../../src/interaction/SettingsTab.ts#L219)、[L221](../../src/interaction/SettingsTab.ts#L221)、[L238](../../src/interaction/SettingsTab.ts#L238)
- `src/interaction/SubagentSettings.ts` [L27](../../src/interaction/SubagentSettings.ts#L27)、[L172](../../src/interaction/SubagentSettings.ts#L172)、[L175](../../src/interaction/SubagentSettings.ts#L175)、[L180](../../src/interaction/SubagentSettings.ts#L180)
- `src/interaction/WritingRulesSettings.ts` [L153](../../src/interaction/WritingRulesSettings.ts#L153)
- `src/interaction/components/ChatMarkdown.tsx` [L59](../../src/interaction/components/ChatMarkdown.tsx#L59)
- `src/interaction/components/ChatTurn.tsx` [L254](../../src/interaction/components/ChatTurn.tsx#L254)、[L256](../../src/interaction/components/ChatTurn.tsx#L256)
- `src/interaction/components/ExecutionView.tsx` [L63](../../src/interaction/components/ExecutionView.tsx#L63)
- `src/interaction/components/QueuedMessages.tsx` [L153](../../src/interaction/components/QueuedMessages.tsx#L153)
- `src/interaction/dataDirectorySettings.ts` [L46](../../src/interaction/dataDirectorySettings.ts#L46)、[L106](../../src/interaction/dataDirectorySettings.ts#L106)、[L108](../../src/interaction/dataDirectorySettings.ts#L108)
- `src/interaction/oauthInteraction.ts` [L84](../../src/interaction/oauthInteraction.ts#L84)、[L89](../../src/interaction/oauthInteraction.ts#L89)
- `src/interaction/skills/generalSettings.ts` [L15](../../src/interaction/skills/generalSettings.ts#L15)、[L46](../../src/interaction/skills/generalSettings.ts#L46)、[L64](../../src/interaction/skills/generalSettings.ts#L64)
- `src/interaction/skills/skillDetails.tsx` [L173](../../src/interaction/skills/skillDetails.tsx#L173)
- `src/interaction/skills/skillUi.tsx` [L124](../../src/interaction/skills/skillUi.tsx#L124)、[L139](../../src/interaction/skills/skillUi.tsx#L139)
- `src/main.ts` [L32](../../src/main.ts#L32)、[L41](../../src/main.ts#L41)、[L52](../../src/main.ts#L52)、[L58](../../src/main.ts#L58)、[L95](../../src/main.ts#L95)

### 构造 SecretComponent（2 处）

- `src/interaction/credentialLink.ts` [L14](../../src/interaction/credentialLink.ts#L14)
- `src/interaction/mcpServerForm.ts` [L30](../../src/interaction/mcpServerForm.ts#L30)

### 构造 Setting（48 处）

- `src/interaction/ContextPreferences.ts` [L11](../../src/interaction/ContextPreferences.ts#L11)、[L13](../../src/interaction/ContextPreferences.ts#L13)、[L16](../../src/interaction/ContextPreferences.ts#L16)、[L31](../../src/interaction/ContextPreferences.ts#L31)、[L56](../../src/interaction/ContextPreferences.ts#L56)、[L65](../../src/interaction/ContextPreferences.ts#L65)、[L86](../../src/interaction/ContextPreferences.ts#L86)、[L105](../../src/interaction/ContextPreferences.ts#L105)
- `src/interaction/ServiceSettings.ts` [L35](../../src/interaction/ServiceSettings.ts#L35)、[L70](../../src/interaction/ServiceSettings.ts#L70)、[L116](../../src/interaction/ServiceSettings.ts#L116)、[L117](../../src/interaction/ServiceSettings.ts#L117)、[L123](../../src/interaction/ServiceSettings.ts#L123)、[L149](../../src/interaction/ServiceSettings.ts#L149)、[L168](../../src/interaction/ServiceSettings.ts#L168)、[L200](../../src/interaction/ServiceSettings.ts#L200)、[L216](../../src/interaction/ServiceSettings.ts#L216)
- `src/interaction/SettingsTab.ts` [L174](../../src/interaction/SettingsTab.ts#L174)、[L189](../../src/interaction/SettingsTab.ts#L189)、[L224](../../src/interaction/SettingsTab.ts#L224)、[L232](../../src/interaction/SettingsTab.ts#L232)、[L245](../../src/interaction/SettingsTab.ts#L245)
- `src/interaction/SubagentSettings.ts` [L34](../../src/interaction/SubagentSettings.ts#L34)、[L45](../../src/interaction/SubagentSettings.ts#L45)、[L66](../../src/interaction/SubagentSettings.ts#L66)、[L77](../../src/interaction/SubagentSettings.ts#L77)、[L109](../../src/interaction/SubagentSettings.ts#L109)、[L113](../../src/interaction/SubagentSettings.ts#L113)、[L117](../../src/interaction/SubagentSettings.ts#L117)、[L122](../../src/interaction/SubagentSettings.ts#L122)、[L128](../../src/interaction/SubagentSettings.ts#L128)、[L143](../../src/interaction/SubagentSettings.ts#L143)
- `src/interaction/WritingRulesSettings.ts` [L8](../../src/interaction/WritingRulesSettings.ts#L8)、[L9](../../src/interaction/WritingRulesSettings.ts#L9)
- `src/interaction/dataDirectorySettings.ts` [L66](../../src/interaction/dataDirectorySettings.ts#L66)、[L69](../../src/interaction/dataDirectorySettings.ts#L69)、[L76](../../src/interaction/dataDirectorySettings.ts#L76)、[L94](../../src/interaction/dataDirectorySettings.ts#L94)
- `src/interaction/mediaSettingsUi.ts` [L59](../../src/interaction/mediaSettingsUi.ts#L59)、[L90](../../src/interaction/mediaSettingsUi.ts#L90)
- `src/interaction/skills/generalSettings.ts` [L30](../../src/interaction/skills/generalSettings.ts#L30)、[L32](../../src/interaction/skills/generalSettings.ts#L32)、[L40](../../src/interaction/skills/generalSettings.ts#L40)、[L48](../../src/interaction/skills/generalSettings.ts#L48)、[L55](../../src/interaction/skills/generalSettings.ts#L55)
- `src/interaction/useChatGoal.tsx` [L52](../../src/interaction/useChatGoal.tsx#L52)、[L58](../../src/interaction/useChatGoal.tsx#L58)、[L64](../../src/interaction/useChatGoal.tsx#L64)

### 构造 ToggleComponent（2 处）

- `src/interaction/ModelSettings.ts` [L124](../../src/interaction/ModelSettings.ts#L124)
- `src/interaction/modelConfigFields.ts` [L143](../../src/interaction/modelConfigFields.ts#L143)

### 设置行 addButton（19 处）

- `src/interaction/ContextPreferences.ts` [L17](../../src/interaction/ContextPreferences.ts#L17)、[L29](../../src/interaction/ContextPreferences.ts#L29)、[L32](../../src/interaction/ContextPreferences.ts#L32)、[L33](../../src/interaction/ContextPreferences.ts#L33)、[L59](../../src/interaction/ContextPreferences.ts#L59)、[L66](../../src/interaction/ContextPreferences.ts#L66)、[L105](../../src/interaction/ContextPreferences.ts#L105)
- `src/interaction/ServiceSettings.ts` [L170](../../src/interaction/ServiceSettings.ts#L170)
- `src/interaction/SettingsTab.ts` [L229](../../src/interaction/SettingsTab.ts#L229)、[L228](../../src/interaction/SettingsTab.ts#L228)
- `src/interaction/SubagentSettings.ts` [L78](../../src/interaction/SubagentSettings.ts#L78)、[L94](../../src/interaction/SubagentSettings.ts#L94)
- `src/interaction/WritingRulesSettings.ts` [L10](../../src/interaction/WritingRulesSettings.ts#L10)
- `src/interaction/dataDirectorySettings.ts` [L71](../../src/interaction/dataDirectorySettings.ts#L71)、[L101](../../src/interaction/dataDirectorySettings.ts#L101)
- `src/interaction/skills/generalSettings.ts` [L32](../../src/interaction/skills/generalSettings.ts#L32)、[L42](../../src/interaction/skills/generalSettings.ts#L42)
- `src/interaction/useChatGoal.tsx` [L65](../../src/interaction/useChatGoal.tsx#L65)、[L64](../../src/interaction/useChatGoal.tsx#L64)

### 设置行 addDropdown（7 处）

- `src/interaction/ServiceSettings.ts` [L35](../../src/interaction/ServiceSettings.ts#L35)、[L73](../../src/interaction/ServiceSettings.ts#L73)、[L124](../../src/interaction/ServiceSettings.ts#L124)
- `src/interaction/SettingsTab.ts` [L177](../../src/interaction/SettingsTab.ts#L177)
- `src/interaction/SubagentSettings.ts` [L34](../../src/interaction/SubagentSettings.ts#L34)
- `src/interaction/dataDirectorySettings.ts` [L76](../../src/interaction/dataDirectorySettings.ts#L76)
- `src/interaction/mediaSettingsUi.ts` [L59](../../src/interaction/mediaSettingsUi.ts#L59)

### 设置行 addExtraButton（2 处）

- `src/interaction/SubagentSettings.ts` [L79](../../src/interaction/SubagentSettings.ts#L79)
- `src/interaction/skills/generalSettings.ts` [L49](../../src/interaction/skills/generalSettings.ts#L49)

### 设置行 addText（9 处）

- `src/interaction/ContextPreferences.ts` [L11](../../src/interaction/ContextPreferences.ts#L11)
- `src/interaction/ServiceSettings.ts` [L201](../../src/interaction/ServiceSettings.ts#L201)
- `src/interaction/SettingsTab.ts` [L227](../../src/interaction/SettingsTab.ts#L227)
- `src/interaction/SubagentSettings.ts` [L45](../../src/interaction/SubagentSettings.ts#L45)、[L109](../../src/interaction/SubagentSettings.ts#L109)、[L113](../../src/interaction/SubagentSettings.ts#L113)
- `src/interaction/mediaSettingsUi.ts` [L22](../../src/interaction/mediaSettingsUi.ts#L22)
- `src/interaction/skills/generalSettings.ts` [L30](../../src/interaction/skills/generalSettings.ts#L30)、[L55](../../src/interaction/skills/generalSettings.ts#L55)

### 设置行 addTextArea（4 处）

- `src/interaction/ContextPreferences.ts` [L13](../../src/interaction/ContextPreferences.ts#L13)
- `src/interaction/SubagentSettings.ts` [L117](../../src/interaction/SubagentSettings.ts#L117)
- `src/interaction/useChatGoal.tsx` [L52](../../src/interaction/useChatGoal.tsx#L52)、[L58](../../src/interaction/useChatGoal.tsx#L58)

### 设置行 addToggle（5 处）

- `src/interaction/ContextPreferences.ts` [L86](../../src/interaction/ContextPreferences.ts#L86)
- `src/interaction/ServiceSettings.ts` [L120](../../src/interaction/ServiceSettings.ts#L120)
- `src/interaction/SettingsTab.ts` [L192](../../src/interaction/SettingsTab.ts#L192)、[L235](../../src/interaction/SettingsTab.ts#L235)
- `src/interaction/SubagentSettings.ts` [L122](../../src/interaction/SubagentSettings.ts#L122)
