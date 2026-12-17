import { unwrapToolCall } from '../tools/deferredTools';
import type { ToolCall } from '../types';
import type { Localized, UiLanguage } from './uiLanguage';

// 统计的是调用次数。批量工具的一次调用不代表读取或保存了一个文件。
const phrases = {
	read: ['Files read {n}', '读取 {n} 个文件', '讀取 {n} 個檔案'],
	search: ['Searches {n}', '搜索 {n} 次资料', '搜尋 {n} 次資料'],
	discovery: ['Tool lookups {n}', '查找工具 {n} 次', '查找工具 {n} 次'],
	edit: ['Files edited {n}', '修改 {n} 个文件', '修改 {n} 個檔案'],
	terminal: ['Commands {n}', '运行 {n} 条命令', '執行 {n} 條指令'],
	job: ['Job actions {n}', '管理后台命令 {n} 次', '管理背景指令 {n} 次'],
	code: ['Code runs {n}', '执行代码 {n} 次', '執行程式碼 {n} 次'],
	page: ['Page reads {n}', '读取网页 {n} 次', '讀取網頁 {n} 次'],
	browser: ['Browser actions {n}', '操作浏览器 {n} 次', '操作瀏覽器 {n} 次'],
	extract: ['Extractions {n}', '提取网页 {n} 次', '擷取網頁 {n} 次'],
	merge: ['Merges {n}', '合并内容 {n} 次', '合併內容 {n} 次'],
	plan: ['Plan actions {n}', '更新 {n} 项计划', '更新 {n} 項計畫'],
	tasks: ['Task checks {n}', '查看待办 {n} 次', '查看待辦 {n} 次'],
	collab: ['Collaboration {n}', '协作 {n} 次', '協作 {n} 次'],
	question: ['Questions {n}', '提问 {n} 次', '提問 {n} 次'],
	chat: ['Chat actions {n}', '管理对话 {n} 次', '管理對話 {n} 次'],
	history: ['Chat reads {n}', '查看对话 {n} 次', '查看對話 {n} 次'],
	memory: ['Memory actions {n}', '操作记忆 {n} 次', '操作記憶 {n} 次'],
	skill: ['Skill reads {n}', '查阅技能 {n} 次', '查閱技能 {n} 次'],
	skillChange: ['Skill actions {n}', '管理技能 {n} 次', '管理技能 {n} 次'],
	app: ['Apps opened {n}', '打开轻应用 {n} 次', '開啟輕應用 {n} 次'],
	automation: ['Drafts {n}', '起草自动化 {n} 次', '起草自動化 {n} 次'],
	format: ['Formats set {n}', '设置格式 {n} 次', '設定格式 {n} 次'],
	image: ['Image tasks {n}', '处理图片 {n} 次', '處理圖片 {n} 次'],
	video: ['Video tasks {n}', '处理视频 {n} 次', '處理影片 {n} 次'],
	speech: ['Speech tasks {n}', '合成语音 {n} 次', '合成語音 {n} 次'],
	transcribe: ['Transcriptions {n}', '转写语音 {n} 次', '轉寫語音 {n} 次'],
	mcp: ['MCP calls {n}', '调用 MCP {n} 次', '呼叫 MCP {n} 次'],
	deferred: ['On-demand calls {n}', '按需调用 {n} 次', '按需呼叫 {n} 次'],
	other: ['Tool calls {n}', '调用 {n} 次工具', '呼叫 {n} 次工具'],
} satisfies Record<string, Localized<string>>;

export type ActionCategory = keyof typeof phrases;
// 参数展示与操作统计分开。例如新建和编辑都计为修改，代码执行不按终端命令解析。
export type ToolKind = 'read' | 'search' | 'write' | 'edit' | 'notebook' | 'terminal' | 'generic';
type Presentation = readonly [icon: string, category: ActionCategory, fields?: ToolKind];

const presentations: Record<string, Presentation> = {
	Read: ['file-text', 'read', 'read'],
	Write: ['file-plus', 'edit', 'write'],
	Edit: ['file-pen', 'edit', 'edit'],
	NotebookEdit: ['notebook-pen', 'edit', 'notebook'],
	BackupFile: ['files', 'edit'],
	RestoreFile: ['history', 'edit'],
	DeleteFile: ['trash-2', 'edit'],
	Glob: ['search', 'search', 'search'],
	Grep: ['search', 'search', 'search'],
	ObsidianSearch: ['search', 'search', 'search'],
	web_search: ['search', 'search', 'search'],
	web_fetch: ['globe', 'page', 'search'],
	Bash: ['terminal', 'terminal', 'terminal'],
	PowerShell: ['terminal', 'terminal', 'terminal'],
	ShellJobOutput: ['logs', 'job'],
	ShellJobStop: ['circle-stop', 'job'],
	run_code: ['code-xml', 'code'],
	BrowserRead: ['globe', 'page'],
	BrowserAct: ['mouse-pointer-click', 'browser'],
	BrowserExtract: ['file-down', 'extract'],
	BrowserMerge: ['merge', 'merge'],
	search_tools: ['list-filter', 'discovery'],
	call_tool: ['plug', 'deferred'],
	search_mcp_tools: ['list-filter', 'discovery'],
	call_mcp_tool: ['plug', 'mcp'],
	AskUserQuestion: ['circle-help', 'question'],
	TaskList: ['list-checks', 'tasks'],
	TaskCreate: ['list-plus', 'plan'],
	TaskUpdate: ['list-checks', 'plan'],
	EnterPlanMode: ['clipboard-list', 'plan'],
	SubmitPlan: ['clipboard-check', 'plan'],
	ReportGoal: ['target', 'plan'],
	spawn_agent: ['users', 'collab'],
	contact_subagent: ['users', 'collab'],
	manage_subagents: ['users', 'collab'],
	report_to_parent: ['users', 'collab'],
	review_subagent_result: ['users', 'collab'],
	read_subagent_result: ['users', 'collab'],
	wait_agent: ['users', 'collab'],
	ListConversations: ['messages-square', 'history'],
	ReadConversation: ['message-square-text', 'history'],
	WaitConversations: ['clock', 'chat'],
	CreateConversation: ['message-square-plus', 'chat'],
	SendConversationMessage: ['message-circle', 'chat'],
	ForkConversation: ['git-branch', 'chat'],
	UpdateConversation: ['message-square', 'chat'],
	DeleteConversation: ['trash-2', 'chat'],
	SearchChatHistory: ['search', 'search'],
	MemoryRead: ['brain', 'memory'],
	MemorySave: ['brain', 'memory'],
	MemoryRemove: ['brain', 'memory'],
	read_skill: ['book-open', 'skill'],
	list_skills: ['library', 'skill'],
	list_curated_skills: ['library', 'skill'],
	propose_skill: ['book-plus', 'skillChange'],
	install_skill: ['download', 'skillChange'],
	OpenSkillApp: ['panels-top-left', 'app'],
	DraftAutomation: ['calendar-clock', 'automation'],
	set_response_schema: ['braces', 'format'],
	GenerateImage: ['image', 'image'],
	GenerateVideo: ['video', 'video'],
	SynthesizeSpeech: ['audio-lines', 'speech'],
	TranscribeSpeech: ['mic', 'transcribe'],
	// 保留历史记录中的旧名称。
	report_result: ['users', 'collab'],
	ask_parent: ['users', 'collab'],
	send_message: ['users', 'collab'],
	list_agents: ['users', 'collab'],
	interrupt_agent: ['users', 'collab'],
	close_agent: ['users', 'collab'],
	resume_agent: ['users', 'collab'],
	list_conversations: ['messages-square', 'history'],
	read_conversation: ['message-square-text', 'history'],
	SendToMainConversation: ['message-circle', 'chat'],
	MemorySearch: ['search', 'search'],
	HistorySearch: ['search', 'search'],
};

export function toolPresentation(name: string): Presentation {
	if (Object.prototype.hasOwnProperty.call(presentations, name)) return presentations[name]!;
	return name.startsWith('mcp__') ? ['plug', 'mcp'] : ['wrench', 'other'];
}

export function displayToolCall(call: ToolCall): ToolCall {
	const actual = unwrapToolCall(call);
	return actual.name.trim() ? actual : call;
}

export function categoryPhrase(category: ActionCategory, count: number, language: UiLanguage): string {
	return phrases[category][language === 'en' ? 0 : language === 'zh-CN' ? 1 : 2].replace('{n}', String(count));
}
