/** 仅用于本地发现与展示。注册身份、场景可用性和调用权限仍由运行时决定。 */
export type ToolKind = 'read' | 'search' | 'write' | 'edit' | 'notebook' | 'terminal' | 'generic';
type CatalogEntry = {
	presentation: readonly [icon: string, category: string, fields?: ToolKind];
	channel?: 'browser' | 'deferred';
	words: string;
	request?: RegExp;
};

const multiple = /批量|批处理|全部|所有|多个|多份|多篇|多文件|多条|多项|分别|一组|一批|逐(?:个|条|份)|(?:[两二三四五六七八九十]|[2-9]|\d{2,})\s*(?:篇|个|项|条|份)|\b(?:batch|bulk|multiple|several|each|all)\b/iu;
const background = /^后台$|(?:后台(?:运行|执行|启动|任务|作业|进程)|(?:启动|开启|运行|执行|挂到|放到).{0,16}后台)|\b(?:background(?:ed)?(?:\s+(?:task|job|process))?|run_in_background)\b/iu;
const jobControl = /(?:停止|取消|终止|查询|查看|检查|读取|等待|输出|进度|日志|状态)|\b(?:stop|cancel|kill|check|logs?|output|status)\b/iu;
const command = { words: '命令 命令行 执行 运行 终端 脚本 构建 测试 后台运行 后台执行 后台任务 后台作业 shell command run script terminal background job run_in_background',
	request: /命令|终端|运行脚本|编译|构建|执行测试|单元测试|\b(?:bash|powershell|shell|terminal|node|npm|git|python|run tests?|build)\b/iu };
const commandReceipt = /(?:命令|终端).{0,24}(?:回执|退出码|运行记录)|(?:回执|曾经|上次|原始).{0,16}命令|\b(?:command (?:receipt|history)|previous (?:shell )?command|recorded exit code)\b/iu;
const tasks = /待办|任务清单|任务列表|任务进度|任务依赖|认领|checklist|\btodos?\b|\b(?:task (?:list|status|tracker)|(?:add|update|create|list|claim|complete) (?:a )?tasks?)\b/iu;
const delegation = /子助手|子\s*(?:agent|智能体)|分工|委派|派人|并行调查|协作|\b(?:sub[- ]?agents?|delegat\w*|spawn|workers?)\b/iu;
// 中文用途词留在本地索引，按需检索不依赖模型收到的英文说明。
const catalog = {
	ReadFiles: { presentation: ['files', 'read'], words: '批量读取 多文件读取 多篇原文 read files originals' },
	Read: { presentation: ['file-text', 'read', 'read'], words: '读文件 读取文件 预览文件 文件内容 读取文档 读笔记 读取笔记 附件 read file preview' },
	BatchFiles: { presentation: ['files', 'edit'], words: '批量文件 多文件替换 批量修改 批量写入 批量备份 批量恢复 批量删除 batch files edits replacements' },
	Write: { presentation: ['file-plus', 'edit', 'write'], words: '写文件 写入笔记 新建 创建 保存 write create file' },
	Edit: { presentation: ['file-pen', 'edit', 'edit'], words: '局部修改 批注 替换 编辑 edit replace' },
	NotebookEdit: { presentation: ['notebook-pen', 'edit', 'notebook'], words: '编辑 单元格 代码块 笔记本 notebook jupyter ipynb cell' },
	BackupFile: { presentation: ['files', 'edit'], words: '备份文件 backup file', request: /备份|\bback ?up\b/iu },
	RestoreFile: { presentation: ['history', 'edit'], words: '从备份恢复文件 还原 restore file', request: /恢复|还原|\brestore\b/iu },
	DeleteFile: { presentation: ['trash-2', 'edit'], words: '删除文件 移除文件 delete remove file', request: /删除|移除|清理|\b(?:delete|remove)\b/iu },
	Glob: { presentation: ['search', 'search', 'search'], words: '文件名 目录 文件夹 搜索 查找 列出 路径 list files folders directories' },
	Grep: { presentation: ['search', 'search', 'search'], words: '搜索 查找 全文 内容 正则 关键词 匹配行 行数 search text regex' },
	ObsidianSearch: { presentation: ['search', 'search', 'search'], words: '属性 标签 笔记 小节 检索 搜索 tags properties notes sections' },
	web_search: { presentation: ['search', 'search', 'search'], words: '联网搜索 网页搜索 网络检索 搜索公开网页 搜索词 摘要 发布时间 查询 互联网 search web online internet',
		request: /联网(?:查|搜|检)|(?:搜索|检索)(?:互联网|网络|网页)|上网查|\b(?:web search|search (?:the )?(?:internet|web)|look up online)\b/iu },
	web_fetch: { presentation: ['globe', 'page', 'search'], words: '抓取 公开网页 抓取公开网页 网页 正文 链接 读取 markdown fetch web page url',
		request: /https?:\/\/|抓取网页|读取网页|网页正文|\bfetch (?:a |the )?(?:page|url|webpage)\b/iu },
	Bash: { presentation: ['terminal', 'terminal', 'terminal'], ...command },
	PowerShell: { presentation: ['terminal', 'terminal', 'terminal'], ...command },
	ShellJobOutput: { presentation: ['logs', 'job'], words: '后台命令 任务日志 输出 等待结束 shell output job log', request: /后台.{0,8}(?:输出|日志|进度|状态|结果)|(?:查看|等待|查询|读取).{0,8}后台|(?:output|logs?|status|check|wait).*background|background.*(?:output|logs?|status)/iu },
	ShellJobStop: { presentation: ['circle-stop', 'job'], words: '停止后台命令 终止任务 stop shell job', request: /(?:停止|终止|取消).{0,6}(?:后台|命令)|(?:stop|cancel|kill).{0,10}(?:shell|background)/iu },
	run_code: { presentation: ['code-xml', 'code'], words: '批量读取 批量 多文件 跨笔记 分析 统计 汇总 聚合 数据 筛选 只读 沙盒 javascript ptc batch aggregate statistics count',
		request: /批量|跨(?:多篇)?笔记|多(?:份文件|篇笔记)|汇总|统计|聚合|程序化|\b(?:ptc|aggregate|batch|summari[sz]e all)\b/iu },
	BrowserRead: { presentation: ['globe', 'page'], channel: 'browser', words: '浏览器 网页 标签 页面 快照 截图 读取 browser tabs read snapshot screenshot html' },
	BrowserAct: { presentation: ['mouse-pointer-click', 'browser'], channel: 'browser', words: '浏览器 网页 标签 打开 点击 输入 导航 操作 browser open click navigate html' },
	BrowserExtract: { presentation: ['file-down', 'extract'], channel: 'browser', words: '浏览器 网页 批量提取 提取 可见元素 抓取 采集 链接 目录 正文 段落 选择器 保存 browser extract paragraphs scrape dom css html' },
	BrowserMerge: { presentation: ['merge', 'merge'], channel: 'browser', words: '浏览器 网页 合并 合并暂存 校验 段数 字数 文本 browser merge verify txt' },
	search_tools: { presentation: ['list-filter', 'discovery'], words: '' },
	call_tool: { presentation: ['plug', 'deferred'], words: '' },
	AskUserQuestion: { presentation: ['circle-help', 'question'], words: '询问 用户 提问 澄清 问题 选项 选择 单选 多选 补充信息 ask question user clarify' },
	TaskList: { presentation: ['list-checks', 'tasks'], words: '待办 任务 清单 列表 状态 task list status todo', request: tasks },
	BatchTasks: { presentation: ['list-checks', 'tasks'], words: '批量待办 批量创建任务 批量更新任务 batch checklist tasks' },
	TaskCreate: { presentation: ['list-plus', 'plan'], words: '待办 任务 创建 新增 task create todo', request: tasks },
	TaskUpdate: { presentation: ['list-checks', 'plan'], words: '待办 任务 任务要求 更新 认领 完成 依赖 task update todo', request: tasks },
	EnterPlanMode: { presentation: ['clipboard-list', 'plan'], words: '进入 计划 规划 只读 计划确认 plan mode', request: /先.{0,8}(?:计划|规划|方案)|计划模式|\bplan (?:first|mode)\b/iu },
	SubmitPlan: { presentation: ['clipboard-check', 'plan'], words: '提交计划 计划确认 验收条件 submit plan' },
	ReportGoal: { presentation: ['target', 'plan'], words: '目标进展 验收项 report goal' },
	spawn_agent: { presentation: ['users', 'collab'], words: '派人 分工 创建 子助手 委派 并行 子智能体 spawn delegate worker subagent', request: delegation },
	contact_subagent: { presentation: ['users', 'collab'], words: '联系 回复 子助手 反馈 contact subagent' },
	manage_subagents: { presentation: ['users', 'collab'], words: '子助手 管理 状态 关闭 恢复 manage subagent status', request: delegation },
	report_to_parent: { presentation: ['users', 'collab'], words: '向派发方提问 交付结果 提交最终稿 补充信息 report parent' },
	review_subagent_result: { presentation: ['users', 'collab'], words: '验收 审查 子助手 结果 签收合计 review agent result' },
	read_subagent_result: { presentation: ['users', 'collab'], words: '读取 子助手 结果 read agent result' },
	wait_agent: { presentation: ['users', 'collab'], words: '等待 子助手 等待子助手 wait agent' },
	ListConversations: { presentation: ['messages-square', 'history'], channel: 'deferred', words: '对话标题 测试对话' },
	ReadConversation: { presentation: ['message-square-text', 'history'], channel: 'deferred', words: '工具调用 近期消息 对话目录' },
	WaitConversations: { presentation: ['clock', 'chat'], channel: 'deferred', words: '等待审批' },
	CreateConversation: { presentation: ['message-square-plus', 'chat'], channel: 'deferred', words: '后台启动 独立对话' },
	SendConversationMessage: { presentation: ['message-circle', 'chat'], channel: 'deferred', words: '' },
	ForkConversation: { presentation: ['git-branch', 'chat'], channel: 'deferred', words: '' },
	ArchiveConversations: { presentation: ['archive', 'chat'], channel: 'deferred', words: '归档 解除归档 取消归档 存档 解档 archive unarchive conversations' },
	UpdateConversation: { presentation: ['message-square', 'chat'], channel: 'deferred', words: '' },
	DeleteConversation: { presentation: ['trash-2', 'chat'], channel: 'deferred', words: '' },
	SearchChatHistory: { presentation: ['search', 'search'], words: '搜索会话 历史对话 聊天记录 命令回执 退出码 轮次 search chat history command receipt exit code', request: /(?:历史|上次|过去|最近).{0,6}(?:对话|聊天|会话)|聊天记录|chat history/iu },
	SearchLocal: { presentation: ['search', 'search', 'search'], words: '本地检索 本地搜索 语义检索 混合搜索 补查 历史对话 历史记忆 偏好 local hybrid search chats history recall memory semantic',
		request: /语义|(?:本地|混合)(?:检索|搜索)|补查|以前|上次|偏好|记忆|之前.{0,10}(说|提|决定)|\b(?:searchlocal|(?:local|hybrid) search|recall|semantic|remember|preferences?)\b/iu },
	KnowledgeLookup: { presentation: ['book-open', 'search', 'search'], words: '知识库 本地知识库 知识检索 文档检索 检索资料 资料库 文档库 语义检索 knowledge base knowledgebase lookup kb semantic documents',
		request: /知识库|知识检索|检索知识|文档检索|资料库|文档库|\bknowledge\s*base\b|\bknowledge\s+(?:lookup|search)\b|\bkb\b/iu },
	SearchMemory: { presentation: ['brain', 'search'], words: '长期记忆 偏好 项目决定 经验 记忆检索 经验召回 long-term memory preference decision experience recall',
		request: /长期记忆|项目决定|经验|偏好|\b(?:long[- ]term memory|memor(?:y|ies) search|preference|experience)\b/iu },
	WriteMemory: { presentation: ['brain', 'edit'], words: '记住 记下 记忆 更正 停用 忘记 保存偏好 项目决定 remember memory write correct supersede disable forget',
		request: /记住|记下|记到|更正|纠正|忘记|忘掉|(?:停用|禁用).{0,8}(?:记忆|偏好|决定|规则)|(?:撤销|撤回).{0,8}(?:记忆|操作|刚才|上一条)|\b(?:remember|forget)\b|\b(?:correct|disable)\b.{0,20}\bmemor(?:y|ies)\b/iu },
	read_skill: { presentation: ['book-open', 'skill'], words: '读取 技能 技能目录 操作说明 配套文本 配套文件 read skill', request: /技能|\bskills?\b/iu },
	list_skills: { presentation: ['library', 'skill'], channel: 'deferred', words: '列出 技能 技能名称 配套文件名 list skills', request: /列出.{0,4}技能|技能(?:清单|列表)|list skills/iu },
	list_curated_skills: { presentation: ['library', 'skill'], words: '精选技能 目录 curated skills', request: /精选技能|curated skills/iu },
	propose_skill: { presentation: ['book-plus', 'skillChange'], words: '新建技能 编写技能 create skill', request: /(?:创建|编写|新建).{0,8}技能|create.*skill/iu },
	install_skill: { presentation: ['download', 'skillChange'], words: '安装技能 install skill', request: /安装.{0,6}技能|install.*skill/iu },
	OpenSkillApp: { presentation: ['panels-top-left', 'app'], words: '打开 技能 轻应用 交互视图 应用 工具与权限 open skill app mini', request: /轻应用|技能应用|\b(?:skill|mini)[ -]?app\b/iu },
	DraftAutomation: { presentation: ['calendar-clock', 'automation'], words: '自动化 定时 闲时 提醒 钩子 automation schedule hook',
		request: /自动化|定时|周期性|每(?:隔|天|日|周|月|年|小时|分钟|个工作日)|闲时|空闲时|提醒我|钩子|触发器|监听|automation|\b(?:hook|recurring|schedule|remind)\b/iu },
	set_response_schema: { presentation: ['braces', 'format'], words: '固定结构 结构化输出 结果格式 json schema structured output', request: /结构化输出|(?:严格|只)(?:返回|输出).{0,10}json|json schema|structured output/iu },
	GenerateImage: { presentation: ['image', 'image'], words: '图片 图像 画图 文生图 生成 编辑 image draw',
		request: /出图|画(?:一|张|幅|个|图)|插图|海报|配图|封面|绘制|生图|修图|(?:生成|创建|修改|编辑|制作).{0,12}(?:图片?|图像|照片|图标)|\b(?:image|illustration|draw|picture|photo|poster)s?\b/iu },
	GenerateVideo: { presentation: ['video', 'video'], words: '视频 动画 生成 编辑 video',
		request: /视频|短片|动画|动图|\b(?:video|animation|movie)s?\b/iu },
	SynthesizeSpeech: { presentation: ['audio-lines', 'speech'], words: '合成语音 朗读 配音 tts audio speech',
		request: /语音|音频|配音|朗读|播客|有声|\b(?:tts|speech|audio|voice)\b/iu },
	TranscribeSpeech: { presentation: ['mic', 'transcribe'], words: '转写 听写 录音 音频 转文字 字幕 stt transcript speech',
		request: /转写|听写|录音|音频|语音|转文字|字幕|\b(?:stt|audio|transcri\w*)\b/iu },
	EditImage: { presentation: ['image', 'image'], words: '图片 编辑 image edit' },
	EditVideo: { presentation: ['video', 'video'], words: '视频 编辑 video edit' },
} as const satisfies Record<string, CatalogEntry>;

export type ToolPresentation = readonly [icon: string,
	category: (typeof catalog)[keyof typeof catalog]['presentation'][1] | 'mcp' | 'other', fields?: ToolKind];

const entries: ReadonlyMap<string, CatalogEntry & { presentation: ToolPresentation }> = new Map(Object.entries(catalog));
export function catalogEntry(name: string) {
	return entries.get(name);
}

export const browserToolNames: ReadonlySet<string> = new Set([...entries].filter(([, item]) => item.channel === 'browser').map(([name]) => name));
export const deferredToolNames: ReadonlySet<string> = new Set([...entries].filter(([, item]) => item.channel).map(([name]) => name));

// 这些能力不需要启用额外的计划、协作、技能或外部服务上下文。
export const supplementaryToolNames: ReadonlySet<string> = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'ObsidianSearch', 'AskUserQuestion',
	'Bash', 'PowerShell', 'web_search', 'web_fetch', 'KnowledgeLookup'] satisfies (keyof typeof catalog)[]);

export const commonToolNames = ['search_tools', 'Read', 'Write', 'Edit', 'Glob', 'ObsidianSearch', 'Grep', 'KnowledgeLookup', 'web_search', 'AskUserQuestion'] as const satisfies readonly (keyof typeof catalog)[];
export const controlToolNames: ReadonlySet<string> = new Set(['SubmitPlan', 'ReportGoal', 'report_to_parent', 'contact_subagent', 'wait_agent',
	'review_subagent_result', 'read_subagent_result'] satisfies (keyof typeof catalog)[]);

export function toolKeywords(name: string): string {
	return catalogEntry(name)?.words ?? '';
}

// 跨文件计算需要一并发现文件、读取并在程序内聚合。具体路径和算法由模型按请求确定。
export function aggregateFiles(text: string, selectedData = false) {
	const structured = selectedData || /\.(?:csv|tsv|jsonl?|ndjson)\b/iu.test(text);
	return (structured || /文件夹|目录|文件|笔记|文档|表格|数据集|\.(?:txt|md|csv|tsv|jsonl?|ndjson)\b|\b(?:files?|folder|directory|notes?|documents?)\b/iu.test(text)
		&& (multiple.test(text) || /文件夹|目录|跨笔记|\b(?:files|folder|directory|notes|documents)\b/iu.test(text)))
		&& /统计|合计|总计|总和|求和|平均|最大值|最小值|计数|汇总|聚合|去重|查重|筛选|关联|排序|校验|提取|分组|合并数据|计算|核对|比对|求解|分析.{0,48}(?:表格|数据)|\b(?:calculate|compute|solve|reconcile|analy[sz]e|count|aggregate|sum|totals?|average|statistics|deduplicate|join|group|filter|extract|sort|validate)\b/iu.test(text);
}

export function requestedTool(name: string, text: string): boolean {
	if (name === 'ReadFiles') return (requestedTool('BatchFiles', text) && /编辑|修改|替换|改为|改成|删除|移除|edit|update|replace|delete|remove/iu.test(text))
		|| (multiple.test(text) && /读取|原文|通读|read|originals/iu.test(text) && /文件|笔记|文档|files?|notes?|documents?/iu.test(text));
	if (name === 'BatchFiles') return multiple.test(text)
		&& /文件|笔记|文档|副本|\.md\b|\b(?:files?|notes?|documents?|backups?)\b/iu.test(text)
		&& /写入|生成|新建|创建|编辑|修改|替换|备份|还原|恢复|删除|移除|改为|改成|\b(?:write|create|edit|update|replace|backup|back up|restore|delete|remove)\b/iu.test(text);
	if (name === 'BatchTasks') return multiple.test(text) && (tasks.test(text) || /任务项|任务条目|(?:创建|更新|新建|添加|完成).{0,8}(?<!后台)任务(?!执行)|\bchecklist\b/iu.test(text));
	if (name === 'run_code' && !/\b(?:run_code|ptc)\b/iu.test(text)) {
		if (aggregateFiles(text)) return true;
		const analysis = /读取|取证|统计|聚合|汇总|分析|计数|求和|筛选|对比|比对|分类|查重|找出|提取|\b(?:analy[sz]e|compare|summari[sz]e|count|aggregate|extract|filter|read|statistics)\b/iu;
		if (!analysis.test(text) && /归档|待办|任务|替换|删除|修改|写入|编辑|创建|备份|恢复|还原|archive|task|edit|delete|replace|backup|restore|write|create/iu.test(text)) return false;
		if (analysis.test(text) && multiple.test(text)) return true;
	}
	if (catalogEntry(name)?.request === command.request && background.test(text) && !jobControl.test(text)
		&& !/后台(?:对话|聊天|助手)|子助手|自动化|定时提醒|background (?:chat|agent)/iu.test(text)) return true;
	if ((name === 'SearchChatHistory' || catalogEntry(name)?.request === command.request) && commandReceipt.test(text)) {
		if (name === 'SearchChatHistory') return true;
		if (!/(?:执行|运行)(?!的|过|了|记录|结果)|重跑|重试|\b(?:run|rerun|execute)\b/iu.test(text)) return false;
	}
	return catalogEntry(name)?.request?.test(text) ?? false;
}

// 每个本机工具都要说明重复使用时的优先路径。此表只指导选择，不授予脚本或批量入口执行权限。
type Strategy = 'single' | 'native' | 'run_code' | 'BatchFiles' | 'BatchTasks' | 'ArchiveConversations';
const strategies = {
	ReadFiles: 'native', Read: 'run_code', Glob: 'run_code', Grep: 'run_code', ObsidianSearch: 'run_code', SearchChatHistory: 'run_code',
	ListConversations: 'run_code', TaskList: 'run_code', run_code: 'native',
	Write: 'BatchFiles', Edit: 'BatchFiles', NotebookEdit: 'BatchFiles', BackupFile: 'BatchFiles',
	RestoreFile: 'BatchFiles', DeleteFile: 'BatchFiles', BatchFiles: 'native',
	TaskCreate: 'BatchTasks', TaskUpdate: 'BatchTasks', BatchTasks: 'native',
	UpdateConversation: 'ArchiveConversations', ArchiveConversations: 'native', DeleteConversation: 'native',
	WaitConversations: 'native', ReadConversation: 'single', CreateConversation: 'single', SendConversationMessage: 'single',
	ForkConversation: 'single', search_tools: 'native', call_tool: 'single', AskUserQuestion: 'native',
	BrowserAct: 'native', BrowserExtract: 'native', BrowserMerge: 'native', BrowserRead: 'single',
	Bash: 'single', PowerShell: 'single', ShellJobOutput: 'single', ShellJobStop: 'single', web_search: 'native', web_fetch: 'single',
	EnterPlanMode: 'single', SubmitPlan: 'single', ReportGoal: 'single', DraftAutomation: 'single', set_response_schema: 'single',
	spawn_agent: 'single', contact_subagent: 'single', manage_subagents: 'single', wait_agent: 'native',
	report_to_parent: 'single', review_subagent_result: 'single', read_subagent_result: 'single',
	SearchLocal: 'single',
	KnowledgeLookup: 'single',
	SearchMemory: 'single',
	WriteMemory: 'single',
	read_skill: 'single', list_skills: 'single', list_curated_skills: 'single', propose_skill: 'single', install_skill: 'single',
	OpenSkillApp: 'single', GenerateImage: 'single', GenerateVideo: 'single', SynthesizeSpeech: 'single',
	TranscribeSpeech: 'single', EditImage: 'single', EditVideo: 'single',
} as const satisfies Record<keyof typeof catalog, Strategy>;

export function repeatedOperation(name: string): Strategy | undefined {
	return entries.has(name) ? strategies[name as keyof typeof catalog] : undefined;
}
