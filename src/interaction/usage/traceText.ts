import type { TraceSource, TraceStatus } from '../../orchestration/storage/modelTrace';
import type { PrefixCacheRetention, PrefixDiffCategory, PrefixMessageEvidence, PrefixMessageReuse, PrefixOptionCategory, PrefixOutcome, PrefixToolChanges, PrefixTransport, PrefixVerdict, PrefixWarmingSummary } from '../../communication/prefixStability';
import type { SavedCacheWarmingEvent } from '../../communication/cacheWarmer';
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
	prefixFirst: ['Prefix: first request', '前缀：首次建立基准', '前綴：首次建立基準'],
	prefixLegacy: ['Prefix: no baseline (legacy session)', '前缀：旧会话缺少基准（已重建）', '前綴：舊會話缺少基準（已重建）'],
	prefixInvalid: ['Prefix: baseline reset', '前缀：旧基准无效（已重建）', '前綴：舊基準無效（已重建）'],
	prefixRouteChanged: ['Prefix: route changed', '前缀：路由变更（已重建基准）', '前綴：路由變更（已重建基準）'],
	prefixIdentical: ['Prefix: unchanged', '前缀：与上次完全一致', '前綴：與上次完全一致'],
	prefixAppend: ['Prefix: stable (+{count} msg)', '前缀：稳定（纯追加 +{count} 条）', '前綴：穩定（純追加 +{count} 則）'],
	prefixBreakSystem: ['Prefix changed: system prompt', '前缀变化：系统指令变化', '前綴變化：系統指令變化'],
	prefixBreakTools: ['Prefix changed: tool declarations', '前缀变化：工具声明变化', '前綴變化：工具宣告變化'],
	prefixBreakHistoryAt: ['Prefix changed: message #{index}', '前缀变化：历史消息第 {index} 条改写', '前綴變化：歷史訊息第 {index} 則改寫'],
	prefixBreakHistoryRange: ['Prefix changed: messages #{start}-{end}', '前缀变化：历史消息第 {start}-{end} 条区间变化', '前綴變化：歷史訊息第 {start}-{end} 則區間變化'],
	prefixBreakShrink: ['Prefix changed: history shrank ({prev} -> {curr})', '前缀变化：历史消息缩短（{prev} -> {curr}）', '前綴變化：歷史訊息縮短（{prev} -> {curr}）'],
	prefixBreakShrinkAt: ['Prefix changed: history shrank ({prev} -> {curr}, from #{index})', '前缀变化：历史消息缩短（{prev} -> {curr}，第 {index} 条起）', '前綴變化：歷史訊息縮短（{prev} -> {curr}，第 {index} 則起）'],
	prefixBreakTransientTail: ['Prefix changed: temporary tail reminder changed or removed', '前缀变化：临时尾部提醒变化或撤下', '前綴變化：臨時尾部提醒變化或撤下'],
	prefixOptionsChanged: ['Model options changed: {list}', '模型选项变化：{list}', '模型選項變化：{list}'],
	optionToolChoice: ['tool choice', '工具选择', '工具選擇'],
	optionThinkingBudget: ['thinking budget', '思考预算', '思考預算'],
	optionReasoningEffort: ['reasoning effort', '推理强度', '推理強度'],
	optionCacheSettings: ['cache settings', '缓存设置', '快取設定'],
	optionMedia: ['media settings', '关键媒体设置', '關鍵媒體設定'],
	optionOutputFormat: ['structured output format', '结构化输出格式', '結構化輸出格式'],
	prefixSincePreviousDispatch: ['Since previous dispatch', '距上次实际派发', '距上次實際派發'],
	prefixSinceLastWarmed: ['Since last successful warming', '距上次成功保温', '距上次成功保溫'],
	prefixUnknown: ['unknown', '未知', '未知'],
	prefixYes: ['yes', '是', '是'],
	prefixNo: ['no', '否', '否'],
	prefixCacheRetention: ['Cache tier', '缓存档位', '快取檔位'],
	cacheRetentionShort: ['short (5 minutes)', '短档（5 分钟）', '短檔（5 分鐘）'],
	cacheRetentionLong: ['long (1 hour)', '长档（1 小时）', '長檔（1 小時）'],
	cacheRetentionNone: ['off', '关闭', '關閉'],
	prefixRestarted: ['Plugin restarted', '插件已重启', '外掛已重啟'],
	prefixTransport: ['Transport', '传输方式', '傳輸方式'],
	transportFull: ['full transmission', '全量传输', '全量傳輸'],
	transportThreadCreate: ['server thread created (full context)', '新建服务端线程（全量）', '新建伺服器執行緒（全量）'],
	transportThreadContinue: ['server thread continued (delta only)', '续接服务端线程（仅增量）', '續接伺服器執行緒（僅增量）'],
	transportThreadRebuilt: ['server thread rebuilt', '服务端线程已重建', '伺服器執行緒已重建'],
	transportThreadNote: ['Thread continuation sends only the delta; logical input comparison is kept separate and is not a whole-prefix invalidation.', '线程续接只发送增量，与逻辑输入比对分开记录，不当作整段前缀失效。', '執行緒續接只傳送增量，與邏輯輸入比對分開記錄，不當作整段前綴失效。'],
	prefixMessageCounts: ['Logical input {logical} messages; wire sent {wire} messages', '逻辑输入 {logical} 条消息；实际传输 {wire} 条', '邏輯輸入 {logical} 則訊息；實際傳輸 {wire} 則'],
	prefixPreviousBreakpoints: ['Previous breakpoints', '前次断点', '前次斷點'],
	prefixCurrentBreakpoints: ['Current breakpoints', '本次断点', '本次斷點'],
	prefixLookback: ['Lookback window: {count} positions', '查找范围：{count} 个位置', '查找範圍：{count} 個位置'],
	prefixLookbackRange: ['#{position} looks back to #{from}', '第 {position} 个断点回看至第 {from} 个位置', '第 {position} 個斷點回看至第 {from} 個位置'],
	prefixNoBreakpoints: ['none', '无', '無'],
	prefixCategory: ['First difference category', '首次差异类别', '首次差異類別'],
	prefixSystemEvidence: ['System comparison', '系统变化', '系統變化'],
	prefixMessageEvidence: ['Message comparison', '消息层变化', '訊息層變化'],
	prefixEvidenceChanged: ['changed', '有变化', '有變化'],
	prefixEvidenceUnchanged: ['unchanged', '无变化', '無變化'],
	messageEvidenceIdentical: ['messages unchanged', '消息一致', '訊息一致'],
	messageEvidenceAppend: ['messages appended (+{count})', '消息仅追加 +{count} 条', '訊息僅追加 +{count} 則'],
	messageEvidenceBreak: ['first message difference at #{index}', '首个消息差异在第 {index} 条', '首個訊息差異在第 {index} 則'],
	messageEvidenceBreakRange: ['first message difference in messages #{start}-{end}', '首个消息差异在第 {start}-{end} 条区间', '首個訊息差異在第 {start}-{end} 則區間'],
	messageEvidenceShrink: ['messages shortened ({prev} -> {curr}, from #{index})', '消息缩短（{prev} -> {curr}，第 {index} 条起）', '訊息縮短（{prev} -> {curr}，第 {index} 則起）'],
	messageEvidenceCategory: ['{detail} ({category})', '{detail}（{category}）', '{detail}（{category}）'],
	prefixToolChanges: ['Tool declarations', '工具声明变化', '工具宣告變化'],
	prefixToolsUnchanged: ['unchanged', '无变化', '無變化'],
	toolResidentChanged: ['resident declarations changed', '常驻声明变化', '常駐宣告變化'],
	toolDeferredChanged: ['deferred tools changed ({count} added)', '延迟工具变化（新增 {count} 个）', '延遲工具變化（新增 {count} 個）'],
	toolReferencesChanged: ['tool references changed', '实际工具引用变化', '實際工具引用變化'],
	toolBreakpointsChanged: ['tool cache breakpoints changed', '工具缓存断点变化', '工具快取斷點變化'],
	toolRawChanged: ['raw tool list changed', '原始工具列表变化', '原始工具列表變化'],
	prefixEstimatedStable: ['Same-content estimated tokens (local estimate)', '相同内容估算 Token（本地估算）', '相同內容估算 Token（本機估算）'],
	prefixReusableStable: ['Conservative reusable tokens by protocol (local estimate)', '按协议保守估算可复用 Token（本地估算）', '依協定保守預估可重用 Token（本機估算）'],
	prefixMessageReuse: ['Message-layer reuse', '消息层复用评估', '訊息層重用評估'],
	messageReuseReusable: ['reusable', '可复用', '可重用'],
	messageReuseUncertain: ['uncertain (thinking, tool choice or media changed)', '不确定（思考、工具选择或图片等变化）', '不確定（思考、工具選擇或圖片等變化）'],
	messageReuseUnknown: ['unknown', '未知', '未知'],
	prefixOutcome: ['Dispatch outcome', '本次派发结果', '本次派發結果'],
	outcomeConfirmed: ['confirmed success', '已确认成功响应', '已確認成功回應'],
	outcomeEmpty: ['empty response (candidate not updated)', '空结果（未更新候选基准）', '空結果（未更新候選基準）'],
	outcomeFailed: ['failed (candidate kept)', '失败（保留上次有效候选）', '失敗（保留上次有效候選）'],
	outcomeCancelled: ['cancelled (candidate kept)', '已取消（保留上次有效候选）', '已取消（保留上次有效候選）'],
	outcomeUnknown: ['unknown', '未知', '未知'],
	prefixProviderCacheWrite: ['Provider cache writes', '服务商实际缓存写入', '供應商實際快取寫入'],
	prefixPreviousSuccessfulAt: ['Since last confirmed success', '距上次确认成功派发', '距上次確認成功派發'],
	prefixStableBoundary: ['Stable prefix through', '稳定前缀截至', '穩定前綴截至'],
	prefixStableBoundaryValue: ['{messages} message(s), block {blocks}', '第 {messages} 条消息，第 {blocks} 个内容块', '第 {messages} 則訊息，第 {blocks} 個內容區塊'],
	prefixBuild: ['Build / record version', '构建标识 / 记录版本', '建置識別 / 記錄版本'],
	categoryRules: ['rules', '规则', '規則'],
	categorySkills: ['skill catalog', '技能目录', '技能目錄'],
	categoryMemory: ['memory', '记忆', '記憶'],
	categoryAttachments: ['attachments', '附件/材料', '附件/材料'],
	categoryReceipt: ['tool receipts', '工具回执', '工具回執'],
	categorySummary: ['summary', '摘要', '摘要'],
	categoryTransientTail: ['temporary tail', '临时尾部', '臨時尾部'],
	categoryOpening: ['opening', '开场', '開場'],
	categoryAgents: ['subagent catalog', '子代理目录', '子代理目錄'],
	categoryMcp: ['MCP context', 'MCP 上下文', 'MCP 上下文'],
	categoryReminder: ['reminder', '提醒', '提醒'],
	categoryOther: ['other', '其他', '其他'],
	categoryMixed: ['mixed', '混合', '混合'],
	prefixPreviousInput: ['Previous request input', '上一次请求输入量', '上一次請求輸入量'],
	prefixProviderCacheRead: ['Provider cache reads', '服务商实际缓存读取', '供應商實際快取讀取'],
	unknownNotReported: ['unknown (not reported)', '未知（服务商未报告）', '未知（供應商未報告）'],
	warmingDisabled: ['Warming: off', '保温：未启用', '保溫：未啟用'],
	warmingDisabledBeforeRestart: ['Warming: off before restart', '保温：重启前未启用', '保溫：重啟前未啟用'],
	warmingStoppedOnUnload: ['Warming: stopped on plugin close (not resumed after restart)', '保温：插件关闭已停止（重启后不自动补发）', '保溫：外掛關閉已停止（重啟後不自動補發）'],
	warmingStoppedOnRestart: ['Warming: stopped after restart (not resumed)', '保温：重启已停止（重启后不自动补发）', '保溫：重啟已停止（重啟後不自動補發）'],
	warmingWarmed: ['Warming: refreshed while idle', '保温：空闲时已执行保温', '保溫：閒置時已執行保溫'],
	warmingWarmedBeforeRestart: ['Warming: completed before restart (not resumed)', '保温：重启前已完成保温（重启后不自动补发）', '保溫：重啟前已完成保溫（重啟後不自動補發）'],
	warmingCancelled: ['Warming: cancelled ({reason})', '保温：已取消（{reason}）', '保溫：已取消（{reason}）'],
	warmingSkipped: ['Warming: not scheduled ({reason})', '保温：未触发（{reason}）', '保溫：未觸發（{reason}）'],
	warmingFailed: ['Warming: refresh failed', '保温：请求失败', '保溫：請求失敗'],
	warmingNotScheduled: ['Warming: not scheduled', '保温：此前未调度', '保溫：先前未排程'],
	warmingSessionStopped: ['Cache warming stopped when the plugin closed or restarted; it does not auto-resume. Provider cache hits are shown separately from provider usage reports.', '缓存保温已在插件关闭或重启时停止，不会在重启后自动补发；服务商实际缓存命中请以各次调用的「缓存读取」实报为准。', '快取保溫已在外掛關閉或重啟時停止，不會在重啟後自動補發；供應商實際快取命中請以各次呼叫的「快取讀取」實報為準。'],
	warmingSessionWarmed: ['Cache warming ran once while this session was idle. Provider cache hits are shown separately from provider usage reports.', '本会话空闲期间曾执行过一次缓存保温；服务商实际缓存命中请以各次调用的「缓存读取」实报为准。', '本會話閒置期間曾執行過一次快取保溫；供應商實際快取命中請以各次呼叫的「快取讀取」實報為準。'],
	warmingSessionWarmedBeforeRestart: ['Cache warming completed once before the plugin restarted; it does not auto-resume. Provider cache hits are shown separately from provider usage reports.', '本会话在插件重启前已完成一次缓存保温，重启后不会自动补发；服务商实际缓存命中请以各次调用的「缓存读取」实报为准。', '本會話在外掛重啟前已完成一次快取保溫，重啟後不會自動補發；供應商實際快取命中請以各次呼叫的「快取讀取」實報為準。'],
	warmingSessionDisabled: ['Cache warming was off for this session.', '本会话未启用缓存保温。', '本會話未啟用快取保溫。'],
	warmingSessionCancelled: ['Cache warming was cancelled ({reason}).', '本会话的缓存保温已取消（{reason}）。', '本會話的快取保溫已取消（{reason}）。'],
	warmingSessionSkipped: ['Cache warming was not scheduled ({reason}).', '本会话未触发缓存保温（{reason}）。', '本會話未觸發快取保溫（{reason}）。'],
	warmingSessionFailed: ['The last idle cache warming attempt failed without affecting chat.', '最近一次空闲缓存保温失败（不影响对话）。', '最近一次閒置快取保溫失敗（不影響對話）。'],
	warmingReasonDisabled: ['turned off', '已关闭开关', '已關閉開關'],
	warmingReasonUnreplayable: ['incompatible reasoning mode', '当前推理模式不支持重放', '目前推理模式不支援重放'],
	warmingReasonNoTtl: ['no cache TTL tier', '模型未配置缓存有效期档位', '模型未設定快取有效期限檔位'],
	warmingReasonUneconomical: ['estimated savings below threshold', '预计净收益不足', '預估淨收益不足'],
	warmingReasonIneligible: ['media or structured request', '含媒体或结构化输出', '含媒體或結構化輸出'],
	warmingReasonIdleLimit: ['beyond idle horizon', '超出空闲保温时限', '超出閒置保溫時限'],
	warmingReasonNewRequest: ['new request arrived', '收到新请求', '收到新請求'],
	warmingReasonSessionSwitched: ['session changed', '会话已切换或变更', '會話已切換或變更'],
	warmingReasonSettingsChanged: ['settings changed', '缓存或模型设置变更', '快取或模型設定變更'],
	warmingReasonRouteChanged: ['model route changed', '模型路由已变化', '模型路由已變化'],
	warmingReasonPermissionInvalid: ['permissions or credentials changed', '权限或凭据已变化', '權限或憑證已變化'],
	warmingReasonUnload: ['plugin closed', '插件关闭或卸载', '外掛關閉或卸載'],
	warmingReasonRequestFailed: ['request error', '请求失败', '請求失敗'],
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
	const label = (key: keyof typeof labels) => labels[key][index];
	const warmingReason = (reason?: string): string => {
		switch (reason) {
			case 'disabled': return label('warmingReasonDisabled');
			case 'unreplayable': return label('warmingReasonUnreplayable');
			case 'no-ttl': return label('warmingReasonNoTtl');
			case 'uneconomical': return label('warmingReasonUneconomical');
			case 'ineligible': return label('warmingReasonIneligible');
			case 'idle-limit': return label('warmingReasonIdleLimit');
			case 'new-request': return label('warmingReasonNewRequest');
			case 'session-switched': return label('warmingReasonSessionSwitched');
			case 'settings-changed': return label('warmingReasonSettingsChanged');
			case 'route-changed': return label('warmingReasonRouteChanged');
			case 'permission-invalid': return label('warmingReasonPermissionInvalid');
			case 'unload': return label('warmingReasonUnload');
			default: return label('warmingReasonRequestFailed');
		}
	};
	const prefixVerdict = (verdict: PrefixVerdict): string => {
		switch (verdict.kind) {
			case 'first': return label('prefixFirst');
			case 'no-baseline': return label(verdict.reason === 'invalid' ? 'prefixInvalid' : 'prefixLegacy');
			case 'route-changed': return label('prefixRouteChanged');
			case 'identical': return label('prefixIdentical');
			case 'append': return label('prefixAppend').replace('{count}', String(verdict.added));
			case 'break':
				if (verdict.category === 'transient-tail') return label('prefixBreakTransientTail');
				if (verdict.reason === 'system') return label('prefixBreakSystem');
				if (verdict.reason === 'tools') return label('prefixBreakTools');
				if (verdict.reason === 'shrink') {
					const prev = String(verdict.previousCount ?? '?');
					const curr = String(verdict.currentCount ?? '?');
					return verdict.atMessage !== undefined
						? label('prefixBreakShrinkAt').replace('{prev}', prev).replace('{curr}', curr).replace('{index}', String(verdict.atMessage + 1))
						: label('prefixBreakShrink').replace('{prev}', prev).replace('{curr}', curr);
				}
				if (verdict.atMessage !== undefined && verdict.atMessageEnd !== undefined && verdict.atMessageEnd > verdict.atMessage) {
					return label('prefixBreakHistoryRange')
						.replace('{start}', String(verdict.atMessage + 1))
						.replace('{end}', String(verdict.atMessageEnd + 1));
				}
				return label('prefixBreakHistoryAt').replace('{index}', String((verdict.atMessage ?? 0) + 1));
		}
	};
	const optionLabel = (category: PrefixOptionCategory): string => {
		switch (category) {
			case 'toolChoice': return label('optionToolChoice');
			case 'thinkingBudget': return label('optionThinkingBudget');
			case 'reasoningEffort': return label('optionReasoningEffort');
			case 'cacheSettings': return label('optionCacheSettings');
			case 'media': return label('optionMedia');
			case 'outputFormat': return label('optionOutputFormat');
		}
	};
	const messageReuse = (value: PrefixMessageReuse | undefined): string => {
		switch (value) {
			case 'reusable': return label('messageReuseReusable');
			case 'uncertain': return label('messageReuseUncertain');
			case 'unknown': return label('messageReuseUnknown');
			default: return label('prefixUnknown');
		}
	};
	const outcome = (value: PrefixOutcome | undefined): string => {
		switch (value) {
			case 'confirmed': return label('outcomeConfirmed');
			case 'empty': return label('outcomeEmpty');
			case 'failed': return label('outcomeFailed');
			case 'cancelled': return label('outcomeCancelled');
			case 'unknown': return label('outcomeUnknown');
			default: return label('prefixUnknown');
		}
	};
	const prefixOptions = (changed: readonly PrefixOptionCategory[]): string => label('prefixOptionsChanged')
		.replace('{list}', changed.map(optionLabel).join(', '));
	const warmingSummary = (warming: PrefixWarmingSummary): string => {
		switch (warming.state) {
			case 'disabled': return label('warmingDisabled');
			case 'disabled-before-restart': return label('warmingDisabledBeforeRestart');
			case 'stopped-on-unload': return label('warmingStoppedOnUnload');
			case 'stopped-on-restart': return label('warmingStoppedOnRestart');
			case 'warmed': return label(warming.restarted ? 'warmingWarmedBeforeRestart' : 'warmingWarmed');
			case 'cancelled': return label('warmingCancelled').replace('{reason}', warmingReason(warming.reason));
			case 'skipped': return label('warmingSkipped').replace('{reason}', warmingReason(warming.reason));
			case 'failed': return label('warmingFailed');
			case 'not-scheduled': return label('warmingNotScheduled');
		}
	};
	const sessionWarmingNote = (event: SavedCacheWarmingEvent, currentBootId?: string): string | undefined => {
		const restarted = Boolean(currentBootId && event.bootId !== currentBootId);
		if (event.state === 'stopped' || (restarted && event.state === 'scheduled')) {
			return label('warmingSessionStopped');
		}
		if (event.state === 'warmed') return label(restarted ? 'warmingSessionWarmedBeforeRestart' : 'warmingSessionWarmed');
		if (event.state === 'disabled') return label('warmingSessionDisabled');
		if (event.state === 'cancelled') return label('warmingSessionCancelled').replace('{reason}', warmingReason(event.reason));
		if (event.state === 'skipped') return label('warmingSessionSkipped').replace('{reason}', warmingReason(event.reason));
		if (event.state === 'failed') return label('warmingSessionFailed');
		return undefined;
	};
	const diffCategory = (category: PrefixDiffCategory): string => {
		switch (category) {
			case 'rules': return label('categoryRules');
			case 'skills': return label('categorySkills');
			case 'memory': return label('categoryMemory');
			case 'attachments': return label('categoryAttachments');
			case 'receipt': return label('categoryReceipt');
			case 'summary': return label('categorySummary');
			case 'transient-tail': return label('categoryTransientTail');
			case 'opening': return label('categoryOpening');
			case 'agents': return label('categoryAgents');
			case 'mcp': return label('categoryMcp');
			case 'reminder': return label('categoryReminder');
			case 'mixed': return label('categoryMixed');
			default: return label('categoryOther');
		}
	};
	const cacheRetention = (retention: PrefixCacheRetention | undefined): string => {
		switch (retention) {
			case 'short': return label('cacheRetentionShort');
			case 'long': return label('cacheRetentionLong');
			case 'none': return label('cacheRetentionNone');
			default: return label('prefixUnknown');
		}
	};
	const transportMode = (mode: PrefixTransport | undefined): string => {
		switch (mode) {
			case 'full': return label('transportFull');
			case 'thread-create': return label('transportThreadCreate');
			case 'thread-continue': return label('transportThreadContinue');
			default: return label('prefixUnknown');
		}
	};
	const systemEvidence = (changed: boolean | undefined): string => changed === undefined ? label('prefixUnknown')
		: changed ? label('prefixEvidenceChanged') : label('prefixEvidenceUnchanged');
	const messageEvidence = (evidence: PrefixMessageEvidence | undefined): string => {
		if (!evidence) return label('prefixUnknown');
		let detail: string;
		if (evidence.kind === 'identical') detail = label('messageEvidenceIdentical');
		else if (evidence.kind === 'append') detail = label('messageEvidenceAppend').replace('{count}', String(evidence.added ?? 0));
		else if (evidence.kind === 'shrink') detail = label('messageEvidenceShrink')
			.replace('{prev}', String(evidence.previousCount)).replace('{curr}', String(evidence.currentCount))
			.replace('{index}', String((evidence.atMessage ?? 0) + 1));
		else if (evidence.atMessage !== undefined && evidence.atMessageEnd !== undefined && evidence.atMessageEnd > evidence.atMessage) {
			detail = label('messageEvidenceBreakRange')
				.replace('{start}', String(evidence.atMessage + 1)).replace('{end}', String(evidence.atMessageEnd + 1));
		} else detail = label('messageEvidenceBreak').replace('{index}', String((evidence.atMessage ?? 0) + 1));
		return evidence.category
			? label('messageEvidenceCategory').replace('{detail}', detail).replace('{category}', diffCategory(evidence.category))
			: detail;
	};
	const toolChanges = (tools: PrefixToolChanges | undefined): string => {
		if (!tools) return label('prefixUnknown');
		const parts: string[] = [];
		if (tools.residentChanged) parts.push(label('toolResidentChanged'));
		if (tools.deferredChanged) parts.push(label('toolDeferredChanged').replace('{count}', String(tools.deferredAdded ?? 0)));
		if (tools.referencesChanged) parts.push(label('toolReferencesChanged'));
		if (tools.breakpointsChanged) parts.push(label('toolBreakpointsChanged'));
		if (!parts.length && tools.changed) parts.push(label('toolRawChanged'));
		return parts.length ? parts.join(', ') : label('prefixToolsUnchanged');
	};
	return {
		label,
		part: (key: PartKind) => parts[key][index],
		source: (key: TraceSource) => sources[key][index],
		status: (key: TraceStatus) => statuses[key][index],
		prefixVerdict,
		prefixOptions,
		messageReuse,
		outcome,
		warmingSummary,
		sessionWarmingNote,
		diffCategory,
		cacheRetention,
		transportMode,
		systemEvidence,
		messageEvidence,
		toolChanges,
	};
}
