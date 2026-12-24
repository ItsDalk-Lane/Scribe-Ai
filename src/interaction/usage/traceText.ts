import type { TraceSource, TraceStatus } from '../../orchestration/storage/modelTrace';
import type { PartKind } from './traceContent';
import type { Localized, UiLanguage } from '../uiLanguage';

const labels = {
	title: ['Model request trace', '模型调用轨迹', '模型呼叫軌跡'],
	bySession: ['By session', '按会话', '按會話'],
	byRequest: ['By request', '按调用', '按呼叫'],
	session: ['Session', '会话', '會話'],
	sessions: ['{count} sessions', '{count} 个会话', '{count} 個會話'],
	requests: ['{count} requests', '{count} 次调用', '{count} 次呼叫'],
	lastActivity: ['Last activity', '最近活动', '最近活動'],
	requestCount: ['Requests', '调用', '呼叫'],
	time: ['Time', '时间', '時間'],
	model: ['Model', '模型', '模型'],
	sourceStatus: ['Source and outcome', '来源与结束', '來源與結束'],
	inputOutput: ['Input / output', '输入 / 输出', '輸入 / 輸出'],
	in: ['in', '入', '入'],
	out: ['out', '出', '出'],
	cache: ['Cache reads', '缓存读取', '快取讀取'],
	duration: ['Duration', '耗时', '耗時'],
	tokens: ['Tokens', 'Token', 'Token'],
	input: ['Input', '输入', '輸入'],
	output: ['Output', '输出', '輸出'],
	toolDefinitions: ['Tool definitions', '工具定义', '工具定義'],
	showFull: ['Show full input', '查看完整输入', '查看完整輸入'],
	showAdded: ['Show only changes', '只看新增内容', '只看新增內容'],
	unchanged: ['Input unchanged', '这次输入与上次相同', '這次輸入與上次相同'],
	noInput: ['No input recorded', '未记录输入内容', '未記錄輸入內容'],
	noOutput: ['No output recorded', '未记录输出内容', '未記錄輸出內容'],
	untitled: ['Untitled session', '未命名会话', '未命名會話'],
	empty: ['No model requests with details in this selection.', '当前筛选范围内没有可查看详情的模型调用。', '目前篩選範圍內沒有可查看詳情的模型呼叫。'],
	loading: ['Loading model requests', '正在读取模型调用', '正在讀取模型呼叫'],
	loadFailed: ['Could not read model requests.', '无法读取模型调用记录。', '無法讀取模型呼叫記錄。'],
	unreadable: ['Could not read {count} sessions.', '有 {count} 个会话的记录无法读取。', '有 {count} 個會話的記錄無法讀取。'],
	missing: ['This request is no longer available.', '这条调用记录已无法读取。', '這條呼叫記錄已無法讀取。'],
	attempt: ['Attempt {count}', '第 {count} 次尝试', '第 {count} 次嘗試'],
	send: ['Send {count}', '第 {count} 次发送', '第 {count} 次傳送'],
	copy: ['Copy content', '复制内容', '複製內容'],
	copied: ['Copied', '已复制', '已複製'],
	copyFailed: ['Copy failed', '复制失败', '複製失敗'],
	expand: ['Expand', '展开', '展開'],
	collapse: ['Collapse', '收起', '收起'],
	more: ['Show more', '显示更多', '顯示更多'],
	refresh: ['Refresh requests', '刷新调用记录', '重新整理呼叫記錄'],
	ledgerDeltaNote: ['Total usage also retains deleted conversations and earlier requests without trace logs.', '总消耗还包含已删除对话及更早未保留轨迹日志的请求。', '總消耗亦包含已刪除對話及更早未保留軌跡日誌的請求。'],
} satisfies Record<string, Localized<string>>;

const parts: Record<PartKind, Localized<string>> = {
	system: ['System prompt', '系统提示词', '系統提示詞'],
	user: ['User message', '用户消息', '使用者訊息'],
	assistant: ['Assistant message', '助手消息', '助手訊息'],
	thinking: ['Reasoning', '思考过程', '思考過程'],
	toolResult: ['Tool result', '工具结果', '工具結果'],
	toolCall: ['Tool call', '工具调用', '工具呼叫'],
	toolDefinition: ['Tool', '工具', '工具'],
	raw: ['Raw content', '原始内容', '原始內容'],
};
const sources: Record<TraceSource, Localized<string>> = {
	main: ['Main session', '主会话', '主會話'],
	subagent: ['Subagent', '子代理', '子代理'],
	summary: ['Summary', '摘要', '摘要'],
	review: ['Review', '审核', '審核'],
	'goal-review': ['Goal review', '目标验收', '目標驗收'],
	pdf: ['PDF analysis', 'PDF 分析', 'PDF 分析'],
	document: ['Document analysis', '文档分析', '文件分析'],
	video: ['Video analysis', '视频分析', '影片分析'],
	media: ['Media', '媒体', '媒體'],
	'quick-action': ['Quick action', '快捷操作', '快捷操作'],
	completion: ['Inline completion', '行内补全', '行內補全'],
	knowledge: ['Knowledge base', '知识库', '知識庫'],
	other: ['Other', '其他', '其他'],
};
const statuses: Record<TraceStatus, Localized<string>> = {
	running: ['Sent', '已发送', '已傳送'],
	ended: ['Completed', '正常结束', '正常結束'],
	tools: ['Tool call', '工具调用', '工具呼叫'],
	limit: ['Output limit', '达到输出上限', '達到輸出上限'],
	failed: ['Failed', '失败', '失敗'],
	cancelled: ['Cancelled', '已取消', '已取消'],
};

export function traceText(language: UiLanguage) {
	const index = ({ en: 0, 'zh-CN': 1, 'zh-TW': 2 } as const)[language];
	return {
		label: (key: keyof typeof labels) => labels[key][index],
		part: (key: PartKind) => parts[key][index],
		source: (key: TraceSource) => sources[key][index],
		status: (key: TraceStatus) => statuses[key][index],
	};
}
