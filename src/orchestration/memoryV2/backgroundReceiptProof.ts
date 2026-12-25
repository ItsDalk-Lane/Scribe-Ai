import type { BackgroundCandidate } from './backgroundContract';
import { assertions, compact, laterInvalidates, nonAffirmative } from './backgroundStatements';

/** 只投影工具实际操作。搜索词、说明、理由和自由备注不是执行动作。整段仅供本地比对。 */
export function invocationOf(call: { name: string; input: unknown }): string {
	const input = call.input as Record<string, unknown> | null;
	const shell = /^(?:Bash|PowerShell)$/iu.test(call.name);
	if (!input || typeof input !== 'object') return shell ? '' : call.name;
	if (shell) return typeof input.command === 'string' ? input.command.trim() : '';
	const keys = ['operation', 'action', 'source', 'destination', 'target', 'path', 'file_path'];
	return [call.name, ...keys.map(k => input[k]).filter((v): v is string => typeof v === 'string')].join(' ');
}

export const canonical = (v: string) => compact(v).replace(/前先/gu, '前').replace(/核验/gu, '校验');
const stripRun = (v: string) => canonical(v).replace(/^(?:已执行|已运行|通过运行|执行|运行|使用|先)/u, '');
const stripState = (v: string) => v.replace(/^(?:已经|已|确已)/u, '');

// 19 项通过不能证明 9 项通过。标识符不得在单词内部截断。
function observed(haystack: string, value: string): boolean {
	if (value.length < 2) return false;
	let offset = haystack.indexOf(value);
	while (offset >= 0) {
		const before = haystack[offset - 1] ?? '', after = haystack[offset + value.length] ?? '';
		if (!(/^[a-z0-9]/u.test(value) && /[a-z0-9_.]/u.test(before))
			&& !(/[a-z0-9]$/u.test(value) && /[a-z0-9_.]/u.test(after))) return true;
		offset = haystack.indexOf(value, offset + 1);
	}
	return false;
}

const inspection = /^(?:查(?:看|询|找|阅)|检(?:查|索|测)|搜(?:索|寻)|读(?:取)?|获取|列出|展示|显示|确认|核对|验证|统计)|(?:状态|日志)(?:查[看询]|检查|检索)|(?:^|[_\s-])(?:get|list|search|read|query|inspect|show|status|check|lookup|cat|grep|rg|ls|find)\b|^(?:Get|Read|List|Query|Search|Check|Inspect|Show)[A-Z_]/u;
const queryVerb = /查询|查看|检查|查找|检索|检测|读取|核对|确认|验证|统计|获取|列出|显示|状态|日志/gu;

function acceptedClauses(receipt: string): string[] {
	const raw = assertions(receipt).flatMap(part => part.split(/(?:但是|然而|但|而且|同时)/u));
	// 更正消息可能撤回同一动作的先前肯定，不能继续用已经撤回的分句作证明。
	const start = raw.reduce((last, text, i) => /更正|纠正|修正|撤回|勘误|correction/iu.test(text) ? i : last, 0);
	const active = raw.slice(start);
	const disputed = active.filter(nonAffirmative).map(canonical);
	return active.filter((part, i) => {
		if (!part || nonAffirmative(part) || laterInvalidates(active, i) || /^(?:待办|计划|预期|仅供参考|示例|目标|尚需|未完成)[:：]?$/u.test(active[i - 1] ?? '')) return false;
		// 同一对象的状态和动词可能倒置。只有所述动作与对象都相符，否定才影响这个分句。
		const statement = stripState(canonical(part));
		const verb = /完成|提交|执行|生效|通过|成功|确认|交付/u.exec(statement)?.[0];
		if (!verb) return true;
		const object = statement.replace(verb, '').replace(/^(?:已|了)|(?:已经|已|了)$/gu, '');
		return !disputed.some(other => other.includes(statement)
			|| (object.length >= 2 && other.includes(object) && other.includes(verb)));
	}).map(canonical);
}

/** 分别核验命令、回执中报告的状态和实际做过的步骤。只有同一次成功调用的材料能够一起证明一个候选。 */
export function receiptBasis(invocation: string, receipt: string) {
	const command = stripRun(invocation);
	const readOnly = inspection.test(invocation) || inspection.test(invocation.toLowerCase());
	const inert = /^(?:echo|printf|write-output|write-host|print|输出|打印|复述)(?:\s|$)/iu.test(invocation);
	const observations = inert ? [] : acceptedClauses(receipt);
	const operationNames: string[] = [];
	if (!readOnly && !inert && /\btests?\b/iu.test(invocation) && /\btests?\b/iu.test(receipt)) operationNames.push('验证测试', '运行测试');
	if (!readOnly && !inert && /\bbuild\b/iu.test(invocation) && /\bbuild\b/iu.test(receipt)) operationNames.push('构建');
	const labels = [command, ...observations, ...operationNames];
	const contains = (text: string) => labels.some(term => observed(term, canonical(text)));
	const isCommand = (text: string) => !!command && !inert && command === stripRun(text);
	const isInspection = (text: string) => {
		const name = stripRun(text).replace(/(?:完成|成功|通过)$/u, '');
		const object = command.replace(queryVerb, '');
		return readOnly && object.length >= 2 && name !== object && name.replace(queryVerb, '') === object;
	};
	const condition = (text: string) => {
		if (!contains(text)) return false;
		const when = canonical(text);
		return observed(command, when) || isInspection(text) || operationNames.includes(when);
	};
	const result = (text: string) => {
		const state = canonical(text);
		if (state.length < 2) return false;
		return observations.some(observation => {
			if (stripState(observation) === stripState(state)) return true;
			// 顺序说明中的前置步骤不自动构成结果，只取句末有凭据的结论。
			const parts = observation.split(/(?:之后|以后|然后|随后|后|并且|并|最终|结果为|返回)/u);
			return parts.length > 1 && stripState(parts[parts.length - 1]!) === stripState(state);
		});
	};
	const clause = (text: string, requireAction: boolean): boolean => {
		if (isCommand(text)) return true;
		// 读操作可以证明查询本身以及观察到的状态。被查询的业务动作不能成为查询执行过的方法。
		if (readOnly && requireAction) return isInspection(text) && result(text);
		if (result(text)) {
			// 方法不能只凭成功分句取信。动作所指对象也须和实际命令一致，不能只匹配一个通用条件。
			if (requireAction) return observed(stripState(canonical(text)), command);
			return true;
		}
		const full = stripRun(text);
		// 原始步骤可带操作范围，摘要允许在条件中另行给出范围，如“批量归档前校验清单”。
		if (full.includes('前') && observations.some(item => item.endsWith(full) && item.startsWith(command))) return true;
		const pieces = full.split(/(?:并验证|验证|得到|结果为|返回|确认)/u);
		return pieces.length === 2 && isCommand(pieces[0]!) && result(pieces[1]!);
	};
	const action = (text: string, requireAction = false): boolean => {
		const claims = assertions(text);
		if (!observations.length || !claims.length) return false;
		if (claims.length === 1) return clause(claims[0]!, requireAction);
		// 命令与结果分开出现时也须逐项匹配，不能用一个真实结果掩盖未执行的动作。
		return isCommand(claims[0]!) && claims.slice(1).every(item => result(item) && (!readOnly || !requireAction || isInspection(item)));
	};
	const steps = (items: string[]) => {
		if (!items.length) return false;
		if (readOnly) return items.length === 1 && (isCommand(items[0]!) || isInspection(items[0]!));
		const trace = [command, ...observations].join('\n');
		let offset = 0;
		for (const item of items) {
			const value = stripRun(item);
			let index = trace.indexOf(value, offset);
			if (index >= 0 && index < command.length && !isCommand(item)) index = trace.indexOf(value, command.length);
			if (index < 0 && /^(?:补齐|修复|解决)/u.test(value)) {
				const verb = value.slice(0, 2), object = value.slice(2);
				const at = trace.indexOf(verb, offset);
				if (at >= 0 && observed(trace.slice(command.length, at), object)) index = at;
			}
			if (index < 0 || value.length < 2) return false;
			offset = index + (trace.startsWith(value, index) ? value.length : 2);
		}
		return true;
	};
	return { contains, action, result, steps, condition, observations };
}

export function receiptProof(c: BackgroundCandidate, invocation: string, receipt: string): boolean {
	if (!invocation || !receipt) return false;
	const proof = receiptBasis(invocation, receipt);
	if (!proof.action(c.summary, c.kind === 'method') || (c.when && !proof.condition(c.when))) return false;
	if (c.result && !proof.result(c.result)) return false;
	if (c.subject && !proof.contains(c.subject.replace(/(?:流程|方法|操作)$/u, ''))) return false;
	if (c.topic && !proof.contains(c.topic)) {
		const pair = c.topic.match(/^(.{2,})(校验|核验|验证|测试)$/u);
		if (!pair || !proof.contains(pair[2]! + pair[1]!)) return false;
	}
	if (c.limit && !proof.contains(c.limit.replace(/^仅验证了|情形。?$/gu, ''))) return false;
	if (c.kind === 'event') {
		// 分开匹配命令和结果，避免去除句读后让命令尾部与回执开头的数字粘连。
		return assertions(c.summary).some(part => proof.result(part));
	}
	return Boolean(c.result) && proof.steps(c.steps);
}
