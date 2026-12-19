import type { Message, ToolCall } from '../types';

// 附件以外只接受用户开头直接要求只读分析一个带引号的精确目录及其全部文件。
// 不搜索近似路径，不解析转述、代码块、举例、子任务或写入目标。
export function literalDataFolder(instruction: string) {
	if (!/(?:只读|\bread[- ]only\b)/iu.test(instruction)) return;
	const lead = /^\s*(?:请(?:帮我)?\s*)?(?:读取|分析|汇总|统计|校验|比对|整理|检查|扫描|合并|处理|提取|(?:please\s+)?(?:read|analy[sz]e|process|summari[sz]e|validate|compare|inspect|scan|merge|check|extract)\s+)\s*/iu.exec(instruction);
	if (!lead) return;
	const scope = instruction.slice(lead[0].length);
	const quoted = /^(?:(?:目录|文件夹)\s*|(?:all|every)\s+(?:data\s+)?files?\s+(?:in|under)\s+(?:the\s+)?(?:(?:folder|directory)\s+)?)?(?:「([^」\n]+)」|“([^”\n]+)”|"([^"\n]+)"|`([^`\n]+)`|\[\[([^\]#|\n]+)\]\])/iu.exec(scope);
	if (!quoted) return;
	const rest = scope.slice(quoted[0].length);
	const whole = /^(?:all|every)\s/iu.test(scope) ? /^(?:[.,!\n]|$)/u.test(rest)
		: /^\s*(?:目录|文件夹)?(?:下|中|内|的)*\s*(?:全部|所有|全量)(?:的)?(?:数据文件|文件|表格|文档|笔记|数据)(?:[，。！,.\n]|$)/u.test(rest);
	return whole ? quoted.slice(1).find(Boolean) : undefined;
}

// 从明确声明的单个对象模板中读取顶层字段。字段值可为占位说明，不能当成可执行的 JSON。
function requestedFields(text: string) {
	const start = text.indexOf('{');
	if (start < 0 || !/(?:返回|输出|回复|格式|给出|return|output|format)\s*(?:为|as)?\s*[:：]?\s*$/iu.test(text.slice(0, start))) return;
	const fields = new Map<string, string>();
	const stack: string[] = [];
	let field = true;
	for (let i = start + 1; i < text.length; i++) {
		const c = text[i]!;
		if (field) {
			if (/\s/u.test(c)) continue;
			const match = /^"([^"\\\r\n]{1,80})"\s*:\s*/u.exec(text.slice(i));
			if (!match || fields.has(match[1]!) || fields.size >= 32) return;
			i += match[0].length - 1;
			fields.set(match[1]!, text[i + 1] ?? '');
			field = false;
		} else if (c === '"') {
			while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
		} else if (c === '[' || c === '{') stack.push(c === '[' ? ']' : '}');
		else if (c === ']' || c === '}') {
			if (!stack.length && c === '}') return text.slice(i + 1).includes('{') ? undefined : fields;
			if (stack.pop() !== c) return;
		} else if (!stack.length && c === ',') field = true;
	}
	return undefined;
}

// 目录名是数据定位信息。不要让它触发排序、组合、断言等操作建议。
export function calculationPurpose(text: string) {
	const folder = literalDataFolder(text);
	if (!folder) return text;
	const start = text.indexOf(folder, text.search(/[「“"`[]/u) + 1);
	return start < 0 ? text : text.slice(0, start) + text.slice(start + folder.length);
}

function prioritySelection(text: string) {
	return /并列|相同|同分|优先|平局|打破平手|次选|\b(?:ties?|tied|priorit(?:y|ies)|tie[- ]break\w*)\b/iu.test(text)
		&& /最[大小多少高低长短先优佳]|择优|选[取出]|排名|\b(?:best|least|lowest|highest|largest|smallest|choose|select|rank)\b/iu.test(text);
}

// 用户要求复算时，文件换序校验不能替代另一种解法。
export function independentCheck(text: string) {
	return /复核|复算|交叉(?:核对|验证)|二次(?:核对|验证|计算)|独立(?:验证|核对|计算)|(?:两次|多次|分别|不同).{0,14}(?:调用|方法|算法|验证|核验)|\b(?:verify|recompute|independently|double.check|cross.check|twice|second method)\b/iu.test(text);
}

export function calculationContract(text: string) {
	if (text.length > 8192 || independentCheck(text) || !/(?:只|仅)(?:返回|回复|输出|给出)\s*(?:一个)?JSON(?:\s*对象)?(?:[。，、,.!！\s]|$)|\b(?:only (?:return |output )?JSON|JSON only)\b/iu.test(text)
		|| /复核|再次|二次|独立验证|交叉验证|逐项核对|引用|出处|原文|解释|澄清|追问|\b(?:verify|cite|explain|double.check)\b/iu.test(text)) return;
	const path = literalDataFolder(text);
	const fields = path && requestedFields(text);
	return path && fields ? { path, fields } : undefined;
}

function object(x: unknown): x is Record<string, unknown> {
	return !!x && typeof x === 'object' && !Array.isArray(x);
}

function needsReview(value: unknown, depth = 0): boolean {
	if (depth > 12 || value == null) return true;
	if (typeof value === 'number') return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
	if (typeof value === 'string') return !value.trim() || /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value);
	if (typeof value === 'object') return Object.values(value).some(v => needsReview(v, depth + 1));
	return false;
}

function hasValue(value: unknown): boolean {
	return typeof value === 'object' && value !== null ? Object.values(value).some(hasValue) : Boolean(value);
}

// 先核对宿主证据，绝不从模型的业务结果推断输入已完整。顺序稳定不保证选对了记录或算法。
export function calculationEvidence(path: string, call: ToolCall, receipt: Message) {
	const input = call.input;
	if (call.name !== 'run_code' || !object(input) || !object(input.source)
		|| Object.keys(input.source).length !== 1 || input.source.path !== path
		|| receipt.role !== 'tool' || receipt.toolName !== call.name || !call.id || receipt.toolCallId !== call.id
		|| receipt.isError || receipt.skipped || receipt.incomplete || receipt.truncated) return;
	try {
		const reply: unknown = JSON.parse(receipt.content);
		if (!object(reply) || reply.incomplete || !Array.isArray(reply.citations) || reply.citations.length) return;
		const { parsed, calculation, result } = reply;
		if (!object(parsed) || !object(calculation) || parsed.allListedRead !== true
			|| typeof parsed.rejected !== 'number' || !Number.isSafeInteger(parsed.rejected) || parsed.rejected < 0
			|| typeof parsed.rows !== 'number' || !Number.isSafeInteger(parsed.rows) || parsed.rows <= 0
			|| typeof parsed.files !== 'number' || !Number.isSafeInteger(parsed.files) || parsed.files <= 0
			|| (parsed.files > 1 ? calculation.orderStable !== true || calculation.passes !== 2 : calculation.passes !== 1)) return;
		const used = Array.isArray(calculation.used) ? calculation.used : [];
		return { result, rejected: parsed.rejected, reversed: parsed.files > 1, priorities: calculation.priorities,
			keyTypeConflict: calculation.keyTypeConflict === true, ranked: used.includes('select') || used.includes('selector') };
	} catch { return; }
}

export function evidenceGuidance(text: string, path: string, call: ToolCall, receipt: Message) {
	const evidence = calculationEvidence(path, call, receipt);
	if (evidence?.keyTypeConflict) return 'A lookup missed an existing key of the other type (number versus string). Check key semantics. If the types should match, normalize both sides consistently and recompute. Preserve identifiers and explicit verification requirements.';
	if (independentCheck(calculationPurpose(text))) return 'Honor the requested independent checks. File reversal uses the same method. Compare completed answers before reporting.';
	if (!evidence) return 'Coverage or stability is unconfirmed. Resolve actual gaps in the requested scope before answering.';
	const { rejected, reversed, result } = evidence;
	const fields = text.length <= 8192 ? requestedFields(text) : undefined;
	if (fields && (!object(result) || [...fields.keys()].some(k => !Object.prototype.hasOwnProperty.call(result, k)))) {
		return 'The result lacks requested fields by name. If the values are unambiguous under other names or exact decimal text, format them directly. Only compute genuinely missing values. Never guess or round.';
	}
	if (result == null || result === '' || (typeof result === 'object' && (!Object.keys(result).length
		|| Object.values(result).some(v => v == null)))) {
		return 'Check whether the empty result follows from the requested filters. Inspect field names and numeric conversions in existing code first. Correct concrete omissions without sampling.';
	}
	return 'All listed files in the requested directory were read. '
		+ (reversed ? 'File order check passed. ' : '')
		+ (rejected ? 'Apply the requested rejection policy. If already accounted for, add no extra note. Otherwise disclose any material gap. ' : '')
		+ (evidence.ranked ? 'Selection items are final winners. counts[i] is the number tied through priority i within that contest. Earlier ties need not be final ties. ' : '')
		+ 'When the computation covers the requested scope, answer now in exactly the requested format. Omit unrequested diagnostics. Recompute only for a concrete omission, contradiction or wrong rule.';
}

export function calculationReply(text: string, call: ToolCall, receipt: Message): string | undefined {
	if (!object(call.input) || call.input.deliver !== true) return;
	const plan = calculationContract(text);
	if (!plan) return;
	const evidence = calculationEvidence(plan.path, call, receipt);
	if (!evidence || evidence.keyTypeConflict || evidence.rejected !== 0) return;
	const { result, priorities } = evidence;
	if (prioritySelection(text) && (typeof priorities !== 'number' || priorities < 2)) return;
	if (!object(result) || Object.keys(result).length !== plan.fields.size || needsReview(result)) return;
	for (const [name, hint] of plan.fields) {
		const value = result[name];
		if (!Object.prototype.hasOwnProperty.call(result, name) || (hint === '[' ? !Array.isArray(value)
			: hint === '{' ? !object(value) : typeof value === 'object')) return;
	}
	// 空结果及全零值可能只是字段不匹配，留给模型结合任务判断。
	if (!hasValue(result)) return;
	return JSON.stringify(result);
}
