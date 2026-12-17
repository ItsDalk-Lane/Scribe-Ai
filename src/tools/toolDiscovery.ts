/** 只用于排序和选择首批定义。可用性、可见性、执行权限仍由工具场景与执行器判断。 */
export const browserToolNames: ReadonlySet<string> = new Set(['BrowserRead', 'BrowserAct', 'BrowserExtract', 'BrowserMerge']);

const command = { words: '命令 命令行 执行 运行 终端 脚本 构建 测试 shell command run script terminal',
	request: /命令|终端|运行脚本|编译|构建|执行测试|单元测试|\b(?:bash|powershell|shell|terminal|node|npm|git|python|run tests?|build)\b/iu };
const commandReceipt = /(?:命令|终端).{0,24}(?:回执|退出码|运行记录)|(?:回执|曾经|上次|原始).{0,16}命令|\b(?:command (?:receipt|history)|previous (?:shell )?command|recorded exit code)\b/iu;
const tasks = /待办|任务清单|任务列表|任务进度|任务依赖|认领|checklist|\btodos?\b|\b(?:task (?:list|status|tracker)|(?:add|update|create|list|claim|complete) (?:a )?tasks?)\b/iu;
const delegation = /子助手|子\s*(?:agent|智能体)|分工|委派|派人|并行调查|协作|\b(?:sub[- ]?agents?|delegat\w*|spawn|workers?)\b/iu;
const purposes: Record<string, { words: string; request?: RegExp }> = {
	AskUserQuestion: { words: '询问 用户 提问 澄清 问题 选项 选择 ask question user clarify' },
	Read: { words: '读文件 读取文件 预览文件 文件内容 读取文档 读笔记 读取笔记 附件 read file preview' },
	Write: { words: '写文件 写入笔记 新建 创建 保存 write create file' },
	Edit: { words: '局部修改 批注 替换 编辑 edit replace' },
	Glob: { words: '文件名 目录 文件夹 搜索 查找 列出 路径 list files folders directories' },
	Grep: { words: '搜索 查找 全文 内容 正则 关键词 search text regex' },
	ObsidianSearch: { words: '属性 标签 笔记 小节 检索 搜索 tags properties notes sections' },
	web_search: { words: '联网搜索 网页搜索 网络检索 查询 互联网 search web online internet',
		request: /联网(?:查|搜|检)|(?:搜索|检索)(?:互联网|网络|网页)|上网查|\b(?:web search|search (?:the )?(?:internet|web)|look up online)\b/iu },
	web_fetch: { words: '抓取 公开网页 网页 正文 链接 读取 markdown fetch web page url',
		request: /https?:\/\/|抓取网页|读取网页|网页正文|\bfetch (?:a |the )?(?:page|url|webpage)\b/iu },
	run_code: { words: '批量读取 批量 多文件 跨笔记 分析 统计 汇总 聚合 数据 筛选 只读 沙盒 javascript ptc batch aggregate statistics count',
		request: /批量|跨(?:多篇)?笔记|多(?:份文件|篇笔记)|汇总|统计|聚合|程序化|\b(?:ptc|aggregate|batch|summari[sz]e all)\b/iu },
	Bash: command, PowerShell: command,
	ShellJobOutput: { words: '后台命令 任务日志 输出 shell output job log', request: /后台.{0,6}(?:命令|输出|日志)|shell job/iu },
	ShellJobStop: { words: '停止后台命令 终止任务 stop shell job', request: /(?:停止|终止|取消).{0,6}(?:后台|命令)|stop shell/iu },
	BackupFile: { words: '备份文件 backup file', request: /备份|\bback ?up\b/iu },
	RestoreFile: { words: '从备份恢复文件 还原 restore file', request: /恢复|还原|\brestore\b/iu },
	DeleteFile: { words: '删除文件 移除文件 delete remove file', request: /删除|移除|清理|\b(?:delete|remove)\b/iu },
	TaskList: { words: '待办 任务 清单 列表 状态 task list status todo', request: tasks },
	TaskCreate: { words: '待办 任务 创建 新增 task create todo', request: tasks },
	TaskUpdate: { words: '待办 任务 更新 认领 完成 依赖 task update todo', request: tasks },
	EnterPlanMode: { words: '进入 计划 规划 只读 plan mode', request: /先.{0,8}(?:计划|规划|方案)|计划模式|\bplan (?:first|mode)\b/iu },
	spawn_agent: { words: '派人 分工 创建 子助手 委派 并行 子智能体 spawn delegate worker subagent', request: delegation },
	manage_subagents: { words: '子助手 管理 状态 关闭 恢复 manage subagent status', request: delegation },
	set_response_schema: { words: '结构化输出 结果格式 json schema structured output', request: /结构化输出|(?:严格|只)(?:返回|输出).{0,10}json|json schema|structured output/iu },
	SearchChatHistory: { words: '搜索会话 历史对话 聊天记录 命令回执 退出码 轮次 search chat history command receipt exit code', request: /(?:历史|上次|过去|最近).{0,6}(?:对话|聊天|会话)|聊天记录|chat history/iu },
	MemoryRead: { words: '读取 长期记忆 read memory', request: /记忆|我的偏好|\bmemor(?:y|ies)\b/iu },
	MemorySave: { words: '保存记忆 记住 偏好 save memory', request: /记住|记到|保存.{0,4}记忆|\bremember\b/iu },
	MemoryRemove: { words: '删除记忆 忘记 偏好 remove memory', request: /忘掉|忘记|删除.{0,6}记忆|\bforget\b/iu },
	read_skill: { words: '读取 技能 read skill', request: /技能|\bskills?\b/iu },
	list_skills: { words: '列出 技能 list skills', request: /列出.{0,4}技能|技能(?:清单|列表)|list skills/iu },
	list_curated_skills: { words: '精选技能 目录 curated skills', request: /精选技能|curated skills/iu },
	install_skill: { words: '安装技能 install skill', request: /安装.{0,6}技能|install.*skill/iu },
	propose_skill: { words: '新建技能 编写技能 create skill', request: /(?:创建|编写|新建).{0,8}技能|create.*skill/iu },
	OpenSkillApp: { words: '打开 技能 轻应用 交互视图 应用 open skill app mini', request: /轻应用|技能应用|\b(?:skill|mini)[ -]?app\b/iu },
	BrowserRead: { words: '浏览器 网页 标签 页面 快照 截图 读取 browser tabs read snapshot screenshot html' },
	BrowserAct: { words: '浏览器 网页 标签 打开 点击 输入 导航 操作 browser open click navigate html' },
	BrowserExtract: { words: '浏览器 网页 批量提取 提取 抓取 采集 链接 目录 正文 段落 选择器 保存 browser extract paragraphs scrape dom css html' },
	BrowserMerge: { words: '浏览器 网页 合并 校验 文本 browser merge verify txt' },
	NotebookEdit: { words: '编辑 单元格 代码块 笔记本 notebook jupyter ipynb cell' },
	contact_subagent: { words: '联系 回复 子助手 反馈 contact subagent' },
	wait_agent: { words: '等待 子助手 等待子助手 wait agent' },
	review_subagent_result: { words: '验收 审查 子助手 结果 review agent result' },
	read_subagent_result: { words: '读取 子助手 结果 read agent result' },
	DraftAutomation: { words: '自动化 定时 闲时 提醒 钩子 automation schedule hook',
		request: /自动化|定时|周期性|每(?:隔|天|日|周|月|年|小时|分钟|个工作日)|闲时|空闲时|提醒我|钩子|触发器|监听|automation|\b(?:hook|recurring|schedule|remind)\b/iu },
	GenerateImage: { words: '图片 图像 画图 文生图 生成 编辑 image draw',
		request: /出图|画(?:一|张|幅|个|图)|插图|海报|配图|封面|绘制|生图|修图|(?:生成|创建|修改|编辑|制作).{0,12}(?:图片?|图像|照片|图标)|\b(?:image|illustration|draw|picture|photo|poster)s?\b/iu },
	GenerateVideo: { words: '视频 动画 生成 编辑 video',
		request: /视频|短片|动画|动图|\b(?:video|animation|movie)s?\b/iu },
	SynthesizeSpeech: { words: '合成语音 朗读 配音 tts audio speech',
		request: /语音|音频|配音|朗读|播客|有声|\b(?:tts|speech|audio|voice)\b/iu },
	TranscribeSpeech: { words: '转写 听写 录音 音频 转文字 字幕 stt transcript speech',
		request: /转写|听写|录音|音频|语音|转文字|字幕|\b(?:stt|audio|transcri\w*)\b/iu },
};

export function toolKeywords(name: string): string {
	return purposes[name]?.words ?? '';
}

export function requestedTool(name: string, text: string): boolean {
	if ((name === 'SearchChatHistory' || purposes[name] === command) && commandReceipt.test(text)) {
		if (name === 'SearchChatHistory') return true;
		if (!/(?:执行|运行)(?!的|过|了|记录|结果)|重跑|重试|\b(?:run|rerun|execute)\b/iu.test(text)) return false;
	}
	return purposes[name]?.request?.test(text) ?? false;
}

// 只处理明确列举的否定项，在新分句或肯定操作前停止。始终原样交付用户指令。
function excludedList(prefix: RegExp, action: RegExp, connector: RegExp) {
	return new RegExp(prefix.source + action.source + '(?:' + connector.source + action.source + ')*', 'giu');
}
const excludedChinese = excludedList(
	/(?:不要|不想|不允许|不得|禁止|不用|无需|不必|不需要|避免|不)(?:再|去)?/,
	/\s*(?:使用|用|调用|借助|通过|走|运行|执行)?\s*(?:任何|外部|内置|系统|网页)?(?:终端(?:命令)?|脚本|命令行?|子助手|自动化|浏览器|联网(?:检索|搜索)?|搜索|工具|MCP|Bash|PowerShell|shell|run_code|备份|删除|委派|分工|并行|修改|编辑|安装技能|记住|保存记忆)/,
	/\s*(?:或者|以及|或|和|与|及|、)/,
);
const excludedEnglish = excludedList(
	/\b(?:do not|don't|without|never|no)\s+/,
	/(?:(?:use|using|call|calling|run|running)\s+)?(?:the\s+)?(?:bash|powershell|shell|terminal|browser|agents?|mcp|scripts?|commands?|web search|run_code|backups?)\b/,
	/\s+(?:or|and|nor)\s+/,
);
export function routingText(text: string): string {
	return text.replace(excludedChinese, ' ').replace(excludedEnglish, ' ');
}

/** 来源和动作同时出现才聚焦，单独提及网址、调试浏览器代码等仍可使用通用工具。 */
export function browserRequest(instruction: string): 'focus' | 'include' | undefined {
	const text = routingText(instruction);
	const explicit = /\bBrowser(?:Act|Read|Extract|Merge)\b|网页浏览器|浏览器标签|网页标签|内置浏览器|\bbrowser tab\b/iu.test(text);
	const source = /https?:\/\/|\bwww\.|网站|网页|浏览器|站点|在线目录|\b(?:website|webpage|web page|browser|html)\b/iu.test(text);
	const action = /打开|访问|抓取|采集|提取|摘取|抽取|导出|下载|保存|抓下来|读取|点击|截图|填写|筛选|\b(?:open|visit|scrape|extract|download|save|click|capture|read)\b/iu.test(text);
	if (!explicit && !(source && action)) return;
	if (/(?:不要|禁止|不用|无需|不允许|不)(?:使用|调用)?(?:内置)?(?:网页)?浏览器|(?:do not|don't|without) (?:use |using )?(?:the )?browser/iu.test(instruction)) return;
	return /(?:MCP|脚本|代码|插件开发|自动化|定时|钩子|技能|终端|子助手|分工|并行|排查|实现|原理|修复|测试用例|修改笔记|批注|\b(?:shell|Bash|agents?|code|implement|debug)\b)/iu.test(text) ? 'include' : 'focus';
}

// 常用读写、检索与能力发现独立保留。仅当同轮并行发现的能力与必要控制项合计超过预算时允许临时扩展。
export const defaultToolLimit = 10;
// 这些能力不需要启用额外的计划、协作、技能或外部服务上下文。
const supplements = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'ObsidianSearch', 'AskUserQuestion',
	'Bash', 'PowerShell', 'web_search', 'web_fetch']);

/** 在原有工具旁补齐新能力。优先兑现本次发现的工具，只用空位保留近期实际使用的工具。 */
export function focusedToolNames(primary: readonly string[] | undefined, expanded: boolean,
	discovered: ReadonlySet<string> | undefined, used: ReadonlySet<string>) {
	if (!primary || !expanded) return primary;
	if (discovered?.size === 0) return;
	const names = new Set(primary);
	for (const name of discovered ?? []) {
		if (!names.has(name) && !supplements.has(name)) return;
		names.add(name);
	}
	if (names.size > defaultToolLimit) return;
	for (const name of used) {
		if (names.has(name)) continue;
		if (!supplements.has(name)) return;
		if (names.size < defaultToolLimit) names.add(name);
	}
	return [...names];
}
const common = ['search_tools', 'Read', 'Write', 'Edit', 'Glob', 'ObsidianSearch', 'Grep', 'web_search', 'AskUserQuestion'];
const controls = new Set(['SubmitPlan', 'ReportGoal', 'report_to_parent', 'contact_subagent', 'wait_agent',
	'review_subagent_result', 'read_subagent_result']);

interface TaskSurface {
	text: string;
	browser: boolean;
	discovered: ReadonlySet<string>;
	used: ReadonlySet<string>;
	searchedWeb?: boolean;
	conversations?: ReadonlySet<string>;
	hasMcp: boolean;
	hasSkills: boolean;
	hasChildren: boolean;
	hasTasks: boolean;
	sideChat: boolean;
	generic: boolean;
}

export function taskToolNames(visible: readonly string[], task: TaskSurface): ReadonlySet<string> {
	const names = new Set(visible);
	if (!names.has('search_tools')) return names;
	if (!task.hasMcp) {
		const direct = visible.filter(name => name !== 'search_tools' && name !== 'call_tool');
		if (direct.length <= 2) return new Set(direct);
	}
	const tokens = new Set(task.text.toLowerCase().match(/[a-z_]\w*/gu));
	// 搜索结果必须在下一次请求可调用。其余位置按运行阶段、用户目的、最近实际使用和基础读写依次填充。
	const chosen = new Set<string>();
	const offer = (name: string) => { if (names.has(name) && chosen.size < defaultToolLimit) chosen.add(name); };
	offer('search_tools');
	for (const name of visible) if (controls.has(name)) offer(name);
	for (const name of task.discovered) if (names.has(name)) chosen.add(name);
	for (const name of visible) if (tokens.has(name.toLowerCase())) offer(name);
	if (task.browser) {
		for (const name of browserToolNames) offer(name);
		if (/文件夹|文件名|输出目录|已有文件|\b(?:folder|filenames?|output directory)\b/iu.test(task.text)) offer('Glob');
	}
	if (task.conversations) for (const name of task.conversations) offer(name);
	if (task.searchedWeb) { offer('web_search'); offer('web_fetch'); }
	for (const name of visible) if (requestedTool(name, task.text)) offer(name);
	offer('Read');
	if (task.hasChildren) offer('manage_subagents');
	if (task.hasTasks) { offer('TaskUpdate'); offer('TaskList'); }
	for (const name of task.used) offer(name);
	if (task.hasSkills) offer('read_skill');
	if (task.hasMcp) offer('call_tool');
	if (task.sideChat) { offer('SendConversationMessage'); offer('CreateConversation'); }
	if (task.generic) { offer('Bash'); offer('PowerShell'); }
	offer('NotebookEdit');
	for (const name of common) offer(name);
	return chosen;
}

/** 网页阅读、保存和本地资料对照需要不同的工具。未提供的常规能力仍能用搜索按需加载。 */
export function browserTaskTools(instruction: string): string[] {
	const text = routingText(instruction);
	const save = /保存|导出|下载|写入|存到|收集|归档|合并|生成文件|\b(?:save|export|download|archive|merge|write)\b/iu.test(text);
	const files = /本地文件|已有文件|原有笔记|读取文件|读回|回读|对照笔记|现有笔记|本地资料|\.md\b|\b(?:local files?|existing notes?|read back)\b/iu.test(text);
	const plain = /\.txt\b|纯文本|保留原文|批量提取|\bplain text\b/iu.test(text);
	return ['BrowserAct', 'BrowserRead', 'BrowserExtract', 'AskUserQuestion', 'search_tools',
		...(save ? ['BrowserMerge', 'Glob'] : []),
		...(files ? ['Read'] : []),
		...(save && (!plain || files) ? ['Write'] : []),
		...(!/https?:\/\//iu.test(text) || /联网检索|搜索引擎|\bweb search\b/iu.test(text) ? ['web_search'] : [])];
}
