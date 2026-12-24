import type { Localized, UiLanguage } from '../interaction/uiLanguage';

const progressMarker = '[SCRIBE_PROGRESS]';
const intentOpening = '<scribe-intent>';
const intentClosing = '</scribe-intent>';
const summaryOpening = '<scribe-summary>';
const summaryClosing = '</scribe-summary>';

export const MAX_SEGMENT_SUMMARY_CHARS = 20;

const scTcPairs = [
	['读', '讀'], ['对', '對'], ['这', '這'], ['为', '為'], ['发', '發'], ['说', '說'], ['结', '結'], ['录', '錄'],
	['执', '執'], ['编', '編'], ['删', '刪'], ['页', '頁'], ['资', '資'], ['总', '總'], ['优', '優'], ['设', '設'],
	['导', '導'], ['处', '處'], ['运', '運'], ['测', '測'], ['错', '錯'], ['题', '題'], ['报', '報'], ['计', '計'],
	['标', '標'], ['权', '權'], ['审', '審'], ['备', '備'], ['历', '歷'], ['话', '話'], ['忆', '憶'], ['视', '視'],
	['语', '語'], ['频', '頻'], ['档', '檔'], ['记', '記'], ['检', '檢'], ['写', '寫'], ['个', '個'], ['们', '們'],
	['从', '從'], ['获', '獲'], ['给', '給'], ['将', '將'], ['让', '讓'], ['进', '進'], ['过', '過'], ['还', '還'],
	['选', '選'], ['项', '項'], ['应', '應'], ['条', '條'], ['关', '關'], ['联', '聯'], ['图', '圖'], ['网', '網'],
	['载', '載'], ['传', '傳'], ['转', '轉'], ['换', '換'], ['验', '驗'], ['证', '證'], ['确', '確'], ['认', '認'],
	['询', '詢'], ['问', '問'], ['数', '數'], ['据', '據'], ['库', '庫'], ['径', '徑'], ['节', '節'], ['签', '簽'],
	['码', '碼'], ['键', '鍵'], ['单', '單'], ['组', '組'], ['织', '織'], ['线', '線'], ['继', '繼'], ['续', '續'],
	['暂', '暫'], ['终', '終'], ['开', '開'], ['启', '啟'], ['闭', '閉'], ['连', '連'], ['断', '斷'], ['试', '試'],
	['误', '誤'], ['异', '異'], ['败', '敗'], ['胜', '勝'], ['补', '補'], ['减', '減'], ['扩', '擴'], ['缩', '縮'],
	['压', '壓'], ['览', '覽'], ['阅', '閱'], ['译', '譯'], ['评', '評'], ['论', '論'], ['议', '議'], ['讨', '討'],
	['诉', '訴'], ['访', '訪'], ['调', '調'], ['请', '請'], ['许', '許'], ['实', '實'], ['场', '場'], ['环', '環'],
	['时', '時'], ['间', '間'], ['现', '現'], ['显', '顯'], ['隐', '隱'], ['变', '變'], ['动', '動'], ['状', '狀'],
	['态', '態'], ['则', '則'], ['规', '規'], ['范', '範'], ['账', '賬'], ['号', '號'], ['称', '稱'], ['类', '類'],
	['级', '級'], ['层', '層'], ['构', '構'], ['块', '塊'], ['盘', '盤'], ['储', '儲'], ['缓', '緩'], ['队', '隊'],
	['栈', '棧'], ['树', '樹'], ['链', '鏈'], ['栏', '欄'], ['区', '區'], ['边', '邊'], ['点', '點'], ['体', '體'],
	['统', '統'], ['软', '軟'], ['络', '絡'], ['协', '協'], ['务', '務'], ['机', '機'], ['电', '電'], ['触', '觸'],
	['击', '擊'], ['滚', '滾'], ['弃', '棄'], ['归', '歸'], ['销', '銷'], ['洁', '潔'], ['扫', '掃'], ['较', '較'],
	['筛', '篩'], ['滤', '濾'], ['辑', '輯'], ['简', '簡'], ['释', '釋'], ['笔', '筆'], ['汇', '匯'], ['迁', '遷'],
	['绝', '絕'], ['锁', '鎖'], ['护', '護'], ['监', '監'], ['诊', '診'], ['踪', '蹤'], ['维', '維'], ['参', '參'],
	['属', '屬'], ['达', '達'], ['义', '義'], ['逻', '邏'], ['骤', '驟'], ['阶', '階'], ['输', '輸'], ['馈', '饋'],
	['响', '響'], ['创', '創'], ['贴', '貼'], ['装', '裝'], ['择', '擇'], ['驳', '駁'], ['挂', '掛'], ['唤', '喚'],
	['浏', '瀏'], ['预', '預'], ['纳', '納'], ['炼', '煉'], ['润', '潤'], ['绘', '繪'], ['摄', '攝'], ['识', '識'],
	['无', '無'], ['经', '經'], ['当', '當'], ['书', '書'], ['学', '學'], ['习', '習'], ['专', '專'], ['业', '業'],
] as const;

const simplifiedOnly = new RegExp(`[${scTcPairs.map(([sc]) => sc).join('')}]`, 'u');
const traditionalOnly = new RegExp(`[${scTcPairs.map(([, tc]) => tc).join('')}]`, 'u');

function languageIndex(language: UiLanguage): 0 | 1 | 2 {
	return language === 'en' ? 0 : language === 'zh-CN' ? 1 : 2;
}

function pickLocalized(entry: Localized<string>, language: UiLanguage): string {
	return entry[languageIndex(language)];
}

/** Strip URLs, code spans, wikilinks, quotes, paths, and filenames before checking status prose language. */
function intentProseSkeleton(intent: string): string {
	return intent
		.replace(/https?:\/\/\S+/giu, ' ')
		.replace(/\[\[[^\]]+\]\]/gu, ' ')
		.replace(/`[^`]+`/gu, ' ')
		.replace(/(?:"[^"]*"|'[^']*'|「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”)/gu, ' ')
		.replace(/[^\s"'`<>()[\]{}]+[/\\][^\s"'`<>()[\]{}]+/gu, ' ')
		.replace(/[^\s"'`<>()[\]{}]+\.[a-z0-9]{1,8}\b/giu, ' ')
		.trim();
}

export function normalizeModelIntent(value: unknown, language?: UiLanguage): string | undefined {
	if (typeof value !== 'string') return undefined;
	const intent = value.trim().replace(/[.。．]+$/u, '').trimEnd();
	if (!intent || Array.from(intent).length > 48 || /[\r\n<>]/u.test(intent)) return undefined;
	const prose = intentProseSkeleton(intent);
	if (!language) {
		return /[A-Za-z\p{Script=Han}]/u.test(intent) ? intent : undefined;
	}
	// A Latin tool identifier or shared Han characters can occur inside prose
	// written in a different script. Quoted code and paths are already excluded.
	if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(prose)) return undefined;
	if (language === 'en') {
		if (!/[A-Za-z]/u.test(intent)) return undefined;
		if (!prose) return /[A-Za-z]/u.test(intent) && !/\p{Script=Han}/u.test(intent) ? intent : undefined;
		return /[A-Za-z]/u.test(prose) && !/\p{Script=Han}/u.test(prose) ? intent : undefined;
	}
	if (!/\p{Script=Han}/u.test(intent) || !/\p{Script=Han}/u.test(prose)) return undefined;
	if (language === 'zh-CN') return traditionalOnly.test(prose) ? undefined : intent;
	return simplifiedOnly.test(prose) ? undefined : intent;
}

const toolFallbackLabels = {
	read: ['Reading', '正在读取', '正在讀取'],
	write: ['Writing', '正在写入', '正在寫入'],
	edit: ['Editing', '正在编辑', '正在編輯'],
	delete: ['Deleting', '正在删除', '正在刪除'],
	backup: ['Checking backups', '正在核对备份', '正在核對備份'],
	search: ['Searching', '正在搜索', '正在搜尋'],
	shell: ['Running command', '正在运行命令', '正在執行指令'],
	webSearch: ['Searching the web', '正在搜索网页', '正在搜尋網頁'],
	webFetch: ['Reading web page', '正在读取网页', '正在讀取網頁'],
	browser: ['Using browser', '正在操作浏览器', '正在操作瀏覽器'],
	skill: ['Reading skill', '正在读取技能', '正在讀取技能'],
	discover: ['Finding tools', '正在查找工具', '正在查找工具'],
	runTool: ['Running {tool}', '正在执行 {tool}', '正在執行 {tool}'],
} as const satisfies Record<string, Localized<string>>;

const toolFallbackWithTarget = {
	read: ['Reading {target}', '正在读取 {target}', '正在讀取 {target}'],
	write: ['Writing {target}', '正在写入 {target}', '正在寫入 {target}'],
	edit: ['Editing {target}', '正在编辑 {target}', '正在編輯 {target}'],
	delete: ['Deleting {target}', '正在删除 {target}', '正在刪除 {target}'],
	backup: ['Checking backups: {target}', '正在核对备份：{target}', '正在核對備份：{target}'],
	search: ['Searching: {target}', '正在搜索：{target}', '正在搜尋：{target}'],
	shell: ['Running command: {target}', '正在运行命令：{target}', '正在執行指令：{target}'],
	webSearch: ['Searching the web: {target}', '正在搜索网页：{target}', '正在搜尋網頁：{target}'],
	webFetch: ['Reading web page: {target}', '正在读取网页：{target}', '正在讀取網頁：{target}'],
	browser: ['Using browser: {target}', '正在操作浏览器：{target}', '正在操作瀏覽器：{target}'],
	skill: ['Reading skill: {target}', '正在读取技能：{target}', '正在讀取技能：{target}'],
	discover: ['Finding tools: {target}', '正在查找工具：{target}', '正在查找工具：{target}'],
	runTool: ['Running {tool}: {target}', '正在执行 {tool}：{target}', '正在執行 {tool}：{target}'],
} as const satisfies Record<string, Localized<string>>;

type ToolFallbackKey = keyof typeof toolFallbackLabels;

function toolFallbackKey(name: string): ToolFallbackKey {
	switch (name) {
		case 'Read': case 'ReadNotebook': return 'read';
		case 'Write': return 'write';
		case 'Edit': case 'NotebookEdit': return 'edit';
		case 'DeleteFile': return 'delete';
		case 'RestoreFile': case 'ListBackups': return 'backup';
		case 'Glob': case 'Grep': case 'ObsidianSearch': case 'SearchHistory': case 'SearchConversations': case 'HistorySearch': case 'MemorySearch': case 'SearchLocal': case 'SearchChatHistory': return 'search';
		case 'Bash': case 'PowerShell': return 'shell';
		case 'web_search': return 'webSearch';
		case 'web_fetch': return 'webFetch';
		case 'BrowserRead': case 'BrowserAct': case 'BrowserExtract': case 'BrowserMerge': return 'browser';
		case 'read_skill': return 'skill';
		case 'search_tools': case 'search_mcp_tools': return 'discover';
		default: return 'runTool';
	}
}

export type StatusPhase =
	| 'file-upload-parse'
	| 'file-handoff'
	| 'pdf-parse'
	| 'pdf-handoff'
	| 'video-prepare-parse'
	| 'video-handoff'
	| 'goal-command-check';

const statusPhaseLabels = {
	'file-upload-parse': ['Uploading and parsing file', '正在上传并解析文件', '正在上傳並解析檔案'],
	'file-handoff': ['Handing off file analysis', '正在交接文件解析结果', '正在交接檔案解析結果'],
	'pdf-parse': ['Parsing PDF', '正在解析 PDF', '正在解析 PDF'],
	'pdf-handoff': ['Handing off PDF analysis', '正在交接 PDF 解析结果', '正在交接 PDF 解析結果'],
	'video-prepare-parse': ['Preparing and analyzing video', '正在准备并解析视频', '正在準備並解析影片'],
	'video-handoff': ['Video sent, handing off analysis', '视频已送达，正在交接解析结果', '影片已送達，正在交接解析結果'],
	'goal-command-check': ['Checking specified command exit code', '核对用户指定的命令退出码', '核對使用者指定的指令結束碼'],
} as const satisfies Record<StatusPhase, Localized<string>>;

export function statusPhaseIntent(phase: StatusPhase, language: UiLanguage = 'en'): string {
	return pickLocalized(statusPhaseLabels[phase], language);
}

/** Intent is display-only; fall back from tool args when missing or invalid without rejecting the call. */
export function fallbackToolIntent(call: { name: string; input?: unknown }, language: UiLanguage = 'en'): string {
	const args = call.input as Record<string, unknown> | null | undefined;
	const rawTarget = ['file_path', 'notebook_path', 'path', 'command', 'pattern', 'query', 'url', 'job_id', 'skill', 'name']
		.map((key) => args?.[key]).find((value) => typeof value === 'string' && value.trim());
	const key = toolFallbackKey(call.name);
	const cleanTarget = typeof rawTarget === 'string' ? rawTarget.trim().replace(/[\r\n<>]+/gu, ' ') : undefined;
	const template = cleanTarget ? pickLocalized(toolFallbackWithTarget[key], language) : pickLocalized(toolFallbackLabels[key], language);
	const text = template.replace('{tool}', call.name).replace('{target}', cleanTarget ?? '').replace(/[\r\n<>]/gu, ' ');
	return Array.from(text).slice(0, 48).join('');
}

export function normalizeSegmentSummary(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const cleaned = value.trim().replace(/\s+/gu, ' ').replace(/[.。．;；:：]+$/u, '').trimEnd();
	if (!cleaned || /[<>]/u.test(cleaned)) return undefined;
	const chars = Array.from(cleaned);
	return chars.length <= MAX_SEGMENT_SUMMARY_CHARS ? cleaned : `${chars.slice(0, MAX_SEGMENT_SUMMARY_CHARS - 1).join('')}…`;
}

export function thinkingHeadingIntent(content: string, complete: boolean, language?: UiLanguage): string | undefined {
	const firstLine = content.slice(0, 160).trimStart().split(/\r?\n/u, 2);
	const heading = firstLine[0]?.trim();
	if (!heading) return undefined;
	const bold = heading.match(/^\*\*(.+)\*\*$/u)?.[1];
	const markdown = complete || firstLine.length > 1 ? heading.match(/^#{1,6}\s+(.+?)\s*#*$/u)?.[1] : undefined;
	return normalizeModelIntent(bold ?? markdown, language);
}

export function splitResponseIntent(content: string, complete: boolean, acceptProgress = false, language?: UiLanguage): {
	intent?: string; segmentSummary?: string; progressOnly?: true; content: string;
} | undefined {
	const canWait = !complete && content.length < 320;
	let rest = content;
	const parsed: { intent?: string; segmentSummary?: string; progressOnly?: true } = {};
	for (let step = 0; step < (acceptProgress ? 3 : 2); step++) {
		const lead = rest.trimStart();
		if (step && !lead && canWait) return;
		if (acceptProgress && !parsed.progressOnly && lead.startsWith(progressMarker)) {
			parsed.progressOnly = true;
			rest = lead.slice(progressMarker.length).replace(/^[ \t]*\r?\n/u, '');
			continue;
		}
		const candidates = [];
		if (parsed.intent === undefined) candidates.push({ opening: intentOpening, closing: intentClosing });
		if (parsed.segmentSummary === undefined) candidates.push({ opening: summaryOpening, closing: summaryClosing });
		if (canWait && (candidates.some(({ opening }) => opening.startsWith(lead))
			|| (acceptProgress && !parsed.progressOnly && progressMarker.startsWith(lead)))) return;
		const match = candidates.find(({ opening }) => lead.startsWith(opening));
		if (!match) break;
		const end = lead.indexOf(match.closing, match.opening.length);
		if (end < 0) {
			if (canWait) return;
			break;
		}
		const raw = lead.slice(match.opening.length, end);
		if (match.opening === intentOpening) parsed.intent = normalizeModelIntent(raw, language);
		else parsed.segmentSummary = normalizeSegmentSummary(raw);
		const after = lead.slice(end + match.closing.length);
		if (canWait && /^[ \t]*\r?$/u.test(after)) return;
		rest = after.replace(/^[ \t]*\r?\n/u, '');
	}
	return { ...parsed, content: rest };
}
