import { browserToolNames, commonToolNames, controlToolNames, requestedTool, supplementaryToolNames } from './toolCatalog';
export { browserToolNames, requestedTool, toolKeywords } from './toolCatalog';
import { adaptToolSearch } from './toolCompatibility';
import { objectSchema } from './defineTool';

// 本地和 MCP 查询兼容旧版空查询、无效页码和附加字段。调用通道不继承这些规则。
export const toolSearchInput = {
	inputSchema: objectSchema({ query: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, ['query']),
	adaptLegacyInput: adaptToolSearch,
};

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
export function excludesProgram(text: string): boolean {
	return [...text.matchAll(excludedChinese), ...text.matchAll(excludedEnglish)]
		.some(([excluded]) => /脚本|run_code|scripts?\b/iu.test(excluded));
}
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

// 常用读写、检索与能力发现独立保留。控制项和新发现的能力优先，按需填充剩余位置。
export const defaultToolLimit = 20;

/** 在原有工具旁补齐新能力。优先兑现本次发现的工具，只用空位保留近期实际使用的工具。 */
export function focusedToolNames(primary: readonly string[] | undefined, expanded: boolean,
	discovered: ReadonlySet<string> | undefined, used: ReadonlySet<string>) {
	if (!primary || !expanded) return primary;
	if (discovered?.size === 0) return;
	const names = new Set(primary);
	for (const name of discovered ?? []) {
		if (!names.has(name) && !supplementaryToolNames.has(name)) return;
		names.add(name);
	}
	if (names.size > defaultToolLimit) return;
	for (const name of used) {
		if (names.has(name)) continue;
		if (!supplementaryToolNames.has(name)) return;
		if (names.size < defaultToolLimit) names.add(name);
	}
	return [...names];
}

interface TaskSurface {
	text: string;
	browser: boolean;
	discovered: ReadonlySet<string>;
	used: ReadonlySet<string>;
	analyzeData?: boolean;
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
	// 优先保留发现入口、阶段控制和最近的搜索结果，再按任务和近期使用填充空位。
	const chosen = new Set<string>();
	const offer = (name: string) => { if (names.has(name) && chosen.size < defaultToolLimit) chosen.add(name); };
	offer('search_tools');
	for (const name of visible) if (controlToolNames.has(name)) offer(name);
	for (const name of task.discovered) offer(name);
	if (task.analyzeData) offer('run_code');
	for (const name of visible) if (tokens.has(name.toLowerCase())) offer(name);
	if (task.browser) {
		for (const name of browserToolNames) offer(name);
		if (/文件夹|文件名|输出目录|已有文件|\b(?:folder|filenames?|output directory)\b/iu.test(task.text)) offer('Glob');
	}
	if (task.conversations) {
		for (const name of task.conversations) offer(name);
		if (task.conversations.has('ArchiveConversations') || task.conversations.has('DeleteConversation')) offer('ListConversations');
	}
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
	for (const name of commonToolNames) offer(name);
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
