# 宿主设置行逐行核对

**机器验证。** 扫描生产源码中的 `new Setting(`，共 47 个构造点、9 个文件。展开重复使用的工厂和固定数据循环后，下表有 66 行。角色、目录与记忆的用户数据以每种实际布局的一行模板表示。第一列链接指向构造点；工厂右侧的链接指向具体调用或参数定义。

**读代码推断。** 名称和描述按简体中文、独立繁体译文（存在且不同时）、英文排列。内联的中英文二选一使用同一份中文覆盖中文地区；动态名称或描述列出原始值的来源。「—」表示该行没有设置名称或说明。说明可被设置页的帮助图标呈现。键默认为 `settings.json` 内的设置对象字段；本机授权、草稿、动作与只读数据另有标记。下列按钮和状态仅供定位，真实窗口显示待人工确认。


## 通用及高级设置

源码为 [<code>SettingsTab.ts</code>](../../src/interaction/SettingsTab.ts)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [174](../../src/interaction/SettingsTab.ts#L174) | `chatLocation` | 下拉，右侧栏、左侧栏或编辑器标签 | 聊天界面位置 ／ 聊天介面位置 ／ Chat location | 新建聊天界面时的打开位置。关闭当前聊天视图后，改动在下次打开时生效。 ／ 新建聊天介面時的開啟位置。關閉目前聊天檢視後，變更在下次開啟時生效。 ／ Where a new chat view opens. Changes apply after closing the current chat view. |
| [189](../../src/interaction/SettingsTab.ts#L189) | `confirmChatRemoval` | 开关 | 删除或归档对话前询问 ／ 刪除或封存對話前詢問 ／ Ask before deleting or archiving chats | 删除或归档对话前先弹窗确认。关闭后点击删除或归档会直接执行。 ／ 刪除或封存對話前先彈窗確認。關閉後點擊刪除或封存會直接執行。 ／ Show a confirmation before deleting or archiving a chat. Turn off to delete or archive right away. |
| [224](../../src/interaction/SettingsTab.ts#L224) | `communication.proxyUrl`、`communication.proxyCredentialId` | 文本框、保存代理及解除代理认证关联两个按钮。凭据关联由保存入口处理 | 代理服务器 URL ／ 代理伺服器 URL ／ Proxy URL | 模型请求的可选代理服务器 URL。 ／ 模型請求的可選代理伺服器 URL。 ／ Optional proxy URL for model requests. |
| [152](../../src/interaction/SettingsTab.ts#L152) | 分组标题 | 标题行 | 命令授权 ／ Command permissions | — |
| [160](../../src/interaction/SettingsTab.ts#L160) | 本机状态 `approvedCommands` | 无记录时一行文本 | 没有已允许的命令 ／ No allowed commands | 在审批卡片中选择“始终允许此命令”后，完整命令会出现在这里。 ／ Choose “Always allow this command” on an approval card to list the full command here. |
| [165](../../src/interaction/SettingsTab.ts#L165) | 本机状态 `approvedCommands` | 汇总行，清除全部按钮 | 已允许的命令 ／ Allowed commands | 这些完整命令只在记录时的工作目录中自动放行。 ／ These full commands are auto-approved only in the working folder recorded with them. |
| [184](../../src/interaction/SettingsTab.ts#L184) | 本机状态 `approvedCommands` | 每个已允许命令一行；移除按钮 | 动态：完整命令文本 | 动态：记录时的工作目录 |
| [245](../../src/interaction/SettingsTab.ts#L245) | 只读：清单版本 | 文本值 | 当前插件版本 ／ Current plugin version | — |

## 个性化 · 自定义指令

源码为 [<code>WritingRulesSettings.ts</code>](../../src/interaction/WritingRulesSettings.ts)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [8](../../src/interaction/WritingRulesSettings.ts#L8) | 分组标题 | 标题行 | 自定义指令 ／ 自訂指令 ／ Custom instructions | — |
| [9](../../src/interaction/WritingRulesSettings.ts#L9) | 打开库根目录规则文件编辑器 | 按钮 | AGENTS.md | — |

## 个性化 · 记忆与目录授权

源码为 [<code>ContextPreferences.ts</code>](../../src/interaction/ContextPreferences.ts)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [86](../../src/interaction/ContextPreferences.ts#L86) → [93](../../src/interaction/ContextPreferences.ts#L93) | 本机状态 `trustDirectoryRules` | 开关，保存中禁用 | 信任目录规则 ／ Trust folder instructions | 允许将此库相关目录中的 AGENTS.md 随当前任务发送给所用模型。请先核对这些文件的来源。 ／ Allow AGENTS.md files in relevant vault folders to be sent to the current model. Review the sources before enabling. |
| [86](../../src/interaction/ContextPreferences.ts#L86) → [97](../../src/interaction/ContextPreferences.ts#L97) | 本机状态 `longTermMemory` | 开关，保存中禁用 | 长期记忆 ／ Long-term memory | 在此库保存经你确认的记忆。索引和按需读取的记忆会发给当前模型。文件随笔记库存放。 ／ Save memories you approve in this vault. The index and requested entries are sent to the current model. Memory files are stored with the vault. |
| [105](../../src/interaction/ContextPreferences.ts#L105) | 打开管理弹窗 | 管理按钮 | 已保存的记忆 ／ Saved memories | — |
| [56](../../src/interaction/ContextPreferences.ts#L56) | 导入旧记忆 | 有旧记忆时出现；导入按钮 | 旧版长期记忆 ／ Memories from the previous version | 合并旧版记忆，保留现有同名主题。导入后仍由你决定是否启用长期记忆。 ／ Merge memories, keeping current topics with the same names. Long-term memory remains under your control. |
| [65](../../src/interaction/ContextPreferences.ts#L65) | 打开记忆条目 | 每个主题一行；打开按钮 | 当前记录的主题 | 当前摘要 +「 · 」+ 更新时间字符串前 10 个字符 |
| [11](../../src/interaction/ContextPreferences.ts#L11) | 记忆编辑草稿 `summary` | 单行文本；点击保存后写入当前主题 | 摘要 ／ Summary | — |
| [13](../../src/interaction/ContextPreferences.ts#L13) | 记忆编辑草稿 `content` | 多行文本；点击保存后写入当前主题 | 正文 ／ Notes | — |
| [16](../../src/interaction/ContextPreferences.ts#L16) | 保存草稿或打开删除确认 | 保存、删除按钮 | — | — |
| [31](../../src/interaction/ContextPreferences.ts#L31) | 取消或删除当前记忆 | 取消、删除按钮。位于二级确认弹窗 | — | — |

## 高级 · 数据目录与清理

源码为 [<code>dataDirectorySettings.ts</code>](../../src/interaction/dataDirectorySettings.ts)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [66](../../src/interaction/dataDirectorySettings.ts#L66) | 分组标题 | 标题行 | 数据目录 ／ 資料目錄 ／ Data directory | — |
| [69](../../src/interaction/dataDirectorySettings.ts#L69) → [68](../../src/interaction/dataDirectorySettings.ts#L68) | 只读：库内插件数据目录 | 打开目录按钮 | 应用数据 ／ 應用資料 ／ Plugin data | 当前库 `.scribe-ai` 的实际路径 |
| [69](../../src/interaction/dataDirectorySettings.ts#L69) → [68](../../src/interaction/dataDirectorySettings.ts#L68) | 只读：库内诊断日志目录 | 打开目录按钮 | 应用日志 ／ 應用日誌 ／ Diagnostic logs | 当前库 `.scribe-ai/logs` 的实际路径 |
| [76](../../src/interaction/dataDirectorySettings.ts#L76) → [86](../../src/interaction/dataDirectorySettings.ts#L86) | `logRetentionDays` | 下拉：7/30/90/180 天、永久，保留非标准已存天数 | 日志保留期 ／ 日誌保留期 ／ Log retention | 超过这个天数没有新记录的日志文件，会在插件下次启动时删除。 ／ 超過這個天數沒有新記錄的日誌檔案，會在此外掛下次啟動時刪除。 ／ Log files with no new entries for this long are removed at the next plugin start. |
| [76](../../src/interaction/dataDirectorySettings.ts#L76) → [90](../../src/interaction/dataDirectorySettings.ts#L90) | `spillCleanupDays` | 同上；0 表示关闭清理 | 临时结果清理周期（天） ／ 暫存結果清理週期（天） ／ Spill cleanup period (days) | 插件下次启动时删除早于该天数的私有临时结果文件；设为 0 可禁用清理。 ／ 此外掛下次啟動時刪除早於該天數的私有暫存結果檔案；設為 0 可停用清理。 ／ At the next plugin start, remove private spill files older than this many days. Set 0 to disable cleanup. |
| [94](../../src/interaction/dataDirectorySettings.ts#L94) | 清理日志和临时输出 | 操作按钮，执行中禁用 | 清除缓存 ／ 清除快取 ／ Clear cache；合计非零时在当前语言名称后追加空格与括号内的格式化容量 | 删除诊断日志和工具产生的临时结果。对话、技能和设置不受影响。 ／ 刪除診斷日誌和工具產生的暫存結果。對話、技能和設定不受影響。 ／ Delete diagnostic logs and temporary tool output. Conversations, skills and settings are kept. |

## 服务和高级 · 媒体模型与输出目录

源码为 [<code>mediaSettingsUi.ts</code>](../../src/interaction/mediaSettingsUi.ts)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [114](../../src/interaction/mediaSettingsUi.ts#L114) → [101](../../src/interaction/mediaSettingsUi.ts#L101) | `media.selections[image]` | 下拉；无候选禁用，旧选择不可用时保留提示 | 图片生成模型 ／ Image generation model | — |
| [114](../../src/interaction/mediaSettingsUi.ts#L114) → [102](../../src/interaction/mediaSettingsUi.ts#L102) | `media.selections[video]` | 下拉；无候选禁用，旧选择不可用时保留提示 | 视频生成模型 ／ Video generation model | — |
| [114](../../src/interaction/mediaSettingsUi.ts#L114) → [103](../../src/interaction/mediaSettingsUi.ts#L103) | `media.selections[speech-synthesis]` | 下拉；无候选禁用，旧选择不可用时保留提示 | 语音合成模型 ／ Speech synthesis model | — |
| [114](../../src/interaction/mediaSettingsUi.ts#L114) → [104](../../src/interaction/mediaSettingsUi.ts#L104) | `media.selections[speech-recognition]` | 下拉；无候选禁用，旧选择不可用时保留提示 | 语音识别模型 ／ Speech recognition model | — |
| [114](../../src/interaction/mediaSettingsUi.ts#L114) → [105](../../src/interaction/mediaSettingsUi.ts#L105) | `media.selections[image-edit]` | 下拉；无候选禁用，旧选择不可用时保留提示 | 图片编辑模型 ／ Image editing model | — |
| [114](../../src/interaction/mediaSettingsUi.ts#L114) → [106](../../src/interaction/mediaSettingsUi.ts#L106) | `media.selections[video-edit]` | 下拉；无候选禁用，旧选择不可用时保留提示 | 视频编辑模型 ／ Video editing model | — |
| [146](../../src/interaction/mediaSettingsUi.ts#L146) → [143](../../src/interaction/mediaSettingsUi.ts#L143) | `media.imageDirectory` | 单行路径；占位「素材／Media」，保存中禁用 | 图片保存目录 ／ Image output folder | 填写库内文件夹的相对路径。留空时，产物保存在对话的私有缓存。 ／ Enter a vault-relative folder path. Leave blank to keep outputs in the conversation’s private cache. |
| [146](../../src/interaction/mediaSettingsUi.ts#L146) → [144](../../src/interaction/mediaSettingsUi.ts#L144) | `media.videoDirectory` | 单行路径；占位「素材／Media」，保存中禁用 | 视频保存目录 ／ Video output folder | 填写库内文件夹的相对路径。留空时，产物保存在对话的私有缓存。 ／ Enter a vault-relative folder path. Leave blank to keep outputs in the conversation’s private cache. |
| [146](../../src/interaction/mediaSettingsUi.ts#L146) → [145](../../src/interaction/mediaSettingsUi.ts#L145) | `media.speechDirectory` | 单行路径；占位「素材／Media」，保存中禁用 | 生成语音保存目录 ／ Generated speech output folder | 填写库内文件夹的相对路径。留空时，产物保存在对话的私有缓存。 ／ Enter a vault-relative folder path. Leave blank to keep outputs in the conversation’s private cache. |

## 服务 · 媒体配置、文档解析、网络搜索

源码为 [<code>ServiceSettings.tsx</code>](../../src/interaction/ServiceSettings.tsx)。页面以三个横向子标签切换；每个子标签只有一张卡片，不再为媒体生成与语音、视频解析、PDF 解析或网页搜索显示独立标题。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [88](../../src/interaction/ServiceSettings.tsx#L88) → [114](../../src/interaction/ServiceSettings.tsx#L114) | `videoModel` | 下拉；可使用聊天模型，保留旧模型不可用提示 | 本地视频解析模型 ／ Local video analysis model | 先用 FFmpeg 检查和转码，再发送视频和当前问题。收到视频回执后，把带时间戳的结果交给聊天模型。 ／ Checks and converts local videos with FFmpeg, then sends the video and current question. Hands timestamped results to chat after video confirmation. |
| [88](../../src/interaction/ServiceSettings.tsx#L88) → [117](../../src/interaction/ServiceSettings.tsx#L117) | `videoLinkModel` | 下拉；可使用聊天模型，保留旧模型不可用提示 | 链接视频解析模型 ／ Linked video analysis model | 把公开 HTTPS 视频链接交给专用模型。只收直链的连接打开原链接；其他连接会下载并按需转码。收到回执后才交接结果。 ／ Analyzes public HTTPS video links. Link-only connections open the URL directly. Other connections download and convert as needed. Results require video confirmation. |
| [125](../../src/interaction/ServiceSettings.tsx#L125) → [159](../../src/interaction/ServiceSettings.tsx#L159) | `pdfModel` | 下拉；未配置、可用模型、已选择但不可用的模型 | PDF 解析模型 ／ PDF analysis model | 发送本轮附加的 PDF 原件和当前问题给选定模型，解析结果交给聊天模型。 ／ Sends the attached PDF and current question to this model, then passes its analysis to the chat model. |
| [168](../../src/interaction/ServiceSettings.tsx#L168) | `fileParsing.credentialId` | 宿主密钥选择器、关联与解除按钮；缺省复用模型设置关联的 DeepSeek 密钥 | 文件解析密钥 ／ File parsing API key | 上传 PDF、Word、PowerPoint 或图片到 DeepSeek 文件解析并生成资料报告；PDF 解析不可用时也接管 PDF，主模型不支持图片时接管图片。上传解析可能按页计费。 ／ Uploads PDFs, Word, PowerPoint or images to DeepSeek file parsing and hands the report to chat. Takes over PDFs when PDF analysis is unavailable and images when the chat model has no vision. Upload parsing may be billed per page. |
| [188](../../src/interaction/ServiceSettings.tsx#L188) | `webSearch.enabled` | 开关 | 启用网页搜索 ／ Enable web search | 允许支持工具调用的 Agent 根据任务自行搜索。搜索沿用聊天的权限模式。 ／ Let agents with tool access search when needed. Searches follow the chat permission mode. |
| [194](../../src/interaction/ServiceSettings.tsx#L194) | `webSearch.provider` | 下拉，切换后重建服务商专属行 | 搜索服务商 ／ Search provider | — |
| [219](../../src/interaction/ServiceSettings.tsx#L219) | `webSearch.credentialIds[provider]` | Exa 隐藏；宿主密钥选择器、关联与解除按钮；沿用模型页密钥时才有说明 | 搜索 API 密钥 ／ Search API key | 正在使用模型设置中关联的密钥。 ／ Uses the key linked in model settings.；其余状态为空 |
| [238](../../src/interaction/ServiceSettings.tsx#L238) | 测试当前服务商的搜索 | 测试按钮，搜索中禁用；进度与结果写入同组状态区域 | 测试搜索 ／ Test search | 发送一次关于 Obsidian 开发文档的公开查询，可能消耗额度。 ／ Sends one public query about Obsidian developer docs and may use quota. |
| [263](../../src/interaction/ServiceSettings.tsx#L263) → [277](../../src/interaction/ServiceSettings.tsx#L277) | `webSearch.maxResults` | 同组垂直排列的数字输入，1–20 | 搜索结果个数 ／ Results per search | — |
| [279](../../src/interaction/ServiceSettings.tsx#L279) | `webSearch.summaryLimit` | 同组垂直排列的自绘分段按钮；保留完整内容写 0，截断写当前长度 | 压缩方法 ／ Summary method | — |
| [263](../../src/interaction/ServiceSettings.tsx#L263) → [280](../../src/interaction/ServiceSettings.tsx#L280) | `webSearch.summaryLimit` | 数字输入，1–20000；仅选截断时显示 | 截断长度 ／ Truncate length | 每条摘要保留的字符数，超出部分会标注已截断。 ／ Characters kept in each summary; longer ones are marked as truncated. |

## 技能 · 共享目录与预算

源码为 [<code>skills/generalSettings.ts</code>](../../src/interaction/skills/generalSettings.ts)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [40](../../src/interaction/skills/generalSettings.ts#L40) | `skillSettings.sharedDirectories` | 添加文件夹按钮；系统选择失败时显示手工路径弹窗 | 从共享文件夹读取技能 ／ Read skills from shared folders | 选择存放技能的文件夹。这里的技能可直接引用；创建或安装技能时也可选择保存到这里。 ／ Select a folder containing skills. You can use its skills directly and choose it as a destination when creating or installing a skill. |
| [48](../../src/interaction/skills/generalSettings.ts#L48) | `skillSettings.sharedDirectories` | 每条目录一行；额外的移除图标按钮 | 当前共享目录的实际路径 | — |
| [30](../../src/interaction/skills/generalSettings.ts#L30) | 手工选择器草稿路径 | 单行文本 | 文件夹完整路径 ／ Full folder path | — |
| [32](../../src/interaction/skills/generalSettings.ts#L32) | 添加至 `skillSettings.sharedDirectories` | 添加按钮；先验证并规范化目录 | — | — |
| [55](../../src/interaction/skills/generalSettings.ts#L55) → [70](../../src/interaction/skills/generalSettings.ts#L70) | `skillSettings.catalogBudgetPercent` | 数字输入，失焦或回车提交 | 可用上下文占比（%） ／ Context share (percent) | 技能目录可以使用的模型上下文比例。默认 2%。 ／ Share of the model context used for the catalog. Default is 2%. |
| [55](../../src/interaction/skills/generalSettings.ts#L55) → [71](../../src/interaction/skills/generalSettings.ts#L71) | `skillSettings.catalogBudgetMaxTokens` | 数字输入，失焦或回车提交 | 最多使用的词元数 ／ Absolute token maximum | 模型可以接收的技能目录大小上限。默认 10000。 ／ Maximum catalog size even with a large context window. Default is 10,000 tokens. |

## 子助手 · 运行与角色编辑

源码为 [<code>SubagentSettings.ts</code>](../../src/interaction/SubagentSettings.ts)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [34](../../src/interaction/SubagentSettings.ts#L34) | `subagents.mode` | 下拉；自动、仅在要求时或关闭 | 分工方式 ／ Delegation | 自动分工会把可各自完成的复杂工作分开处理。子 Agent 会各自调用模型，可能增加用量。 ／ 自動分工會把可各自完成的複雜工作分開處理。子 Agent 會各自呼叫模型，可能增加用量。 ／ Automatic mode starts clearly independent work separately. Subagents make their own model requests, which may increase usage. |
| [45](../../src/interaction/SubagentSettings.ts#L45) → [63](../../src/interaction/SubagentSettings.ts#L63) | `subagents.maxConcurrent` | 正整数输入 | 并行子 Agent 上限 ／ 並行子 Agent 上限 ／ Parallel subagent limit | — |
| [45](../../src/interaction/SubagentSettings.ts#L45) → [64](../../src/interaction/SubagentSettings.ts#L64) | `subagents.maxDepth` | 正整数输入 | 分工层数 ／ 分工層數 ／ Delegation depth | 设为 1 时，只有主 Agent 可以分工。设为 2 时，子 Agent 可以再分一层。 ／ 設為 1 時，只有主 Agent 可以分工。設為 2 時，子 Agent 可以再分一層。 ／ At 1, only the main agent can delegate. At 2, its subagents can delegate one level further. |
| [66](../../src/interaction/SubagentSettings.ts#L66) | 打开新角色编辑器 | 带添加角色按钮的标题行 | 子 Agent 角色 ／ Subagent roles | — |
| [77](../../src/interaction/SubagentSettings.ts#L77) | 内置角色模板 | 编辑按钮；同名自定义配置生效时使用下一行模板 | default | 内置 · 处理没有专门角色的独立任务。 ／ 內建 · 处理没有专门角色的独立任务。 ／ Built-in · 处理没有专门角色的独立任务。 |
| [77](../../src/interaction/SubagentSettings.ts#L77) | 内置角色模板 | 编辑按钮；同名自定义配置生效时使用下一行模板 | worker | 内置 · 完成范围明确的写作、整理或修改工作。 ／ 內建 · 完成范围明确的写作、整理或修改工作。 ／ Built-in · 完成范围明确的写作、整理或修改工作。 |
| [77](../../src/interaction/SubagentSettings.ts#L77) | 内置角色模板 | 编辑按钮；同名自定义配置生效时使用下一行模板 | explorer | 内置 · 搜索和核对资料，找出与问题直接相关的证据。 ／ 內建 · 搜索和核对资料，找出与问题直接相关的证据。 ／ Built-in · 搜索和核对资料，找出与问题直接相关的证据。 |
| [77](../../src/interaction/SubagentSettings.ts#L77) | `subagents.roles[]` | 每个自定义角色一行；编辑及移除按钮，移除前确认 | 当前角色名 | 当前角色的 description 原文 |
| [109](../../src/interaction/SubagentSettings.ts#L109) | 草稿 → `subagents.roles[].name` | 单行文本 | 角色名称 ／ 角色名稱 ／ Role name | — |
| [113](../../src/interaction/SubagentSettings.ts#L113) | 草稿 → `subagents.roles[].description` | 单行文本 | 何时使用此角色 ／ 何時使用此角色 ／ When to use this role | — |
| [117](../../src/interaction/SubagentSettings.ts#L117) | 草稿 → `subagents.roles[].instructions` | 多行文本 | 角色指令 ／ 角色指示 ／ Instructions for this role | — |
| [122](../../src/interaction/SubagentSettings.ts#L122) | 草稿 → `subagents.roles[].readOnly` | 开关 | 只读角色 ／ 唯讀角色 ／ Read-only role | 允许此角色读取和搜索资料。 ／ 允許此角色讀取和搜尋資料。 ／ Allow this role to read and search material. |
| [128](../../src/interaction/SubagentSettings.ts#L128) | 草稿 → `subagents.roles[].model` | 宿主下拉；继承主模型时说明为空，旧模型不可用时保留禁用选项 | 模型 ／ Models | 此角色可能把分配的任务和资料发送给 {provider}。 ／ 此角色可能把分配的任務和資料傳送給 {provider}。 ／ This role may send its task and assigned material to {provider}.；{provider} 由所选服务商标签或标识替换，否则为空 |
| [143](../../src/interaction/SubagentSettings.ts#L143) | 草稿 → `subagents.roles[].model.reasoning` | 宿主下拉；没有可用档位时禁用，默认项沿用模型设置 | 推理档位 ／ 推理檔位 ／ Thinking level | — |

## 主聊天目标 · 编辑草稿

源码为 [<code>useChatGoal.tsx</code>](../../src/interaction/useChatGoal.tsx)。

| 构造行／展开处 | 设置键、数据或动作 | 控件及状态 | 名称 | 描述 |
|---|---|---|---|---|
| [52](../../src/interaction/useChatGoal.tsx#L52) | 目标草稿 `objective` | 多行文本，4 行 | 目标内容 ／ Objective | — |
| [58](../../src/interaction/useChatGoal.tsx#L58) | 目标草稿 `criteria[]` | 多行文本，3 行，每行一项 | 验收条件（每行一项） ／ Acceptance criteria (one per line) | 需要判断时，相关证据会发给本次模型另行复核，计入用量。 ／ 需要判斷時，相關證據會傳給本次模型另行複核，計入用量。 ／ When a criterion needs judgment, the same model reviews its evidence in a separate, metered request. |
| [64](../../src/interaction/useChatGoal.tsx#L64) | 取消或交付目标草稿 | 取消和保存按钮；验收条件留空时用目标本身。弹窗与斜杠面板复用这组行 | — | — |
