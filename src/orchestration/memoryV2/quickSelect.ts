import type { MemoryV2Record, MemoryV2Relation, MemoryV2ScopeType } from './types';

export function normalizeText(text: string): string {
	return text.toLowerCase().replace(/\s+/gu, ' ').trim();
}

const sentencePunctuation = /[，。；：！？、,.!?;:'"“”‘’「」『』《》〈〉（）()[\]{}【】…—–·•|\\`]/gu;

/** 事实等价键：忽略大小写、空白与句读标点，但保留正负号、数值、比较符与度量符号，避免把 -5V 与 +5V 误合并。 */
export function factKey(text: string): string {
	return normalizeText(text)
		.replace(sentencePunctuation, '')
		.replace(/(?<!\d)\.(?!\d)/gu, '')
		.replace(/\s+/gu, '');
}

const stopBigrams = new Set([
	'帮我', '一下', '这个', '那个', '什么', '怎么', '可以', '请帮', '请把', '然后', '以及', '还是', '或者', '一个', '我们', '你们', '他们', '这次', '本轮', '注意', '需要',
	'取消', '改为', '改成', '换成', '改用', '改查', '不要', '不再', '然后', '还要', '接着', '继续', '看看', '查看', '另一', '一项', '内容',
]);
const conditionStop = /(?:仅当|只有|如果|若是|若|的时候|时候|用户|要求|需要|适用|条件|情况|才可|使用|时|当|在|的|了|才|仅|只)/gu;
const conditionEnglishStop = new Set(['only', 'when', 'whenever', 'if', 'the', 'a', 'an', 'for', 'of', 'to', 'and', 'or', 'user', 'ask', 'asks', 'asked', 'request', 'requests', 'requested', 'use', 'used', 'using', 'condition', 'conditions', 'case', 'time', 'times', 'works', 'work']);

/** 检索用词项：中文二元组与英文/数字片段，过短或常见停用词不计分。 */
export function lexicalTerms(text: string): string[] {
	const normalized = normalizeText(text);
	const terms = new Set<string>();
	for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._-]*/gu)) {
		const word = match[0];
		if (word.length >= 2 && !stopBigrams.has(word)) terms.add(word);
	}
	for (const match of normalized.matchAll(/\p{Script=Han}+/gu)) {
		const run = match[0];
		if (run.length === 1) continue;
		for (let index = 0; index + 2 <= run.length; index++) {
			const bigram = run.slice(index, index + 2);
			if (!stopBigrams.has(bigram)) terms.add(bigram);
		}
	}
	return [...terms];
}

/** 适用条件的确定性词项：中文短语保留整段，剥离“仅当/用户/要求/时”等条件虚词。 */
export function conditionTerms(text: string): string[] {
	const normalized = normalizeText(text);
	// 单独的“以后默认”表示持续有效。保留“发布以后”等含具体事件、对象或例外的条件。
	if (!normalized || /^(?:以后|今后|从现在起)(?:默认)?$/u.test(normalized)) return [];
	const terms = new Set<string>();
	const pieces = normalized
		.replace(/([a-z0-9][a-z0-9._-]*)/gu, ' $1 ')
		.replace(/[\p{Script=Han}]+/gu, (run) => ' ' + run.replace(conditionStop, ' ') + ' ')
		.split(/\s+/u)
		.map(piece => piece.trim())
		.filter(Boolean);
	for (const piece of pieces) {
		if (/^[a-z0-9][a-z0-9._-]*$/u.test(piece)) {
			if (piece.length >= 2 && !stopBigrams.has(piece) && !conditionEnglishStop.has(piece)) terms.add(piece);
		} else if (/\p{Script=Han}/u.test(piece) && piece.length >= 2) {
			terms.add(piece);
		}
	}
	return [...terms];
}

export function conditionsMatch(conditions: string, context: string): boolean {
	const outward=/(?:外发|对外|发给客户|发送给客户|面向客户|给客户)/u;
	const internal=/(?:内部|仅限内网|内用|不对外|禁止外发|不外发|不发给客户|不向外|无需外发|不再外发|不要外发)/u;
	if(outward.test(conditions)&&!internal.test(conditions)) {
		if(!outward.test(context)||internal.test(context)) return false;
		conditions=conditions.replace(outward,' ');
	} else if(internal.test(conditions)&&outward.test(context)&&!internal.test(context)) return false;
	const terms = conditionTerms(conditions);
	if (!terms.length) return true;
	const normalized = normalizeText(context);
	return terms.every(term => normalized.includes(term));
}

export interface ScoreInputs {
	query: string;
	queryTerms: readonly string[];
	subjectActive?: string;
}

export function scoreRecord(record: MemoryV2Record, inputs: ScoreInputs): number {
	const query = normalizeText(inputs.query);
	const alias = safeCardAlias(record.id);
	let score = 0;
	if (query && (query.includes(normalizeText(record.id)) || query.includes(normalizeText(alias)))) score += 10;
	const title = normalizeText(record.title);
	const summary = normalizeText(record.summary);
	const body = normalizeText(record.body);
	const conditions = normalizeText(record.conditions);
	const subject = normalizeText(record.subject ?? '');
	const topic = normalizeText(record.topic ?? '');
	const primary = `${title}\n${summary}\n${subject}\n${topic}`;
	let matched = 0;
	for (const term of inputs.queryTerms) {
		if (primary.includes(term)) { score += 2; matched += 1; continue; }
		if (body.includes(term)) { score += 0.5; matched += 1; continue; }
		if (conditions.includes(term)) { score += 0.25; matched += 1; }
	}
	if (matched && title.length >= 2 && query.includes(title)) score += 3;
	if (matched && summary.length >= 2 && query.includes(summary)) score += 4;
	if (matched && subject.length >= 2 && query.includes(subject)) score += 4;
	if (matched && topic.length >= 2 && query.includes(topic)) score += 3;
	if (record.subject && inputs.subjectActive && normalizeText(record.subject) === normalizeText(inputs.subjectActive)) score += 3;
	if (record.kind === 'task' && record.scope.type === 'task' && /继续|下一步|进度|任务|剩下|待办|进行中|状态|status|continue|next|progress|remaining|todo/iu.test(query)) score += 0.8;
	if (score <= 0) return 0;
	score += record.scope.type === 'task' ? 0.4 : record.scope.type === 'conversation' ? 0.3 : record.scope.type === 'workspace' ? 0.2 : 0.1;
	score += record.evidenceKind === 'verified' ? 0.4 : record.evidenceKind === 'manual' ? 0.3 : 0;
	score += Math.min(0.1, record.independentSourceCount * 0.02);
	return Math.round(score * 10_000) / 10_000;
}

const scopePriority: Record<MemoryV2ScopeType, number> = { personal: 0, workspace: 1, conversation: 2, task: 3 };

export function safeCardAlias(id: string): string {
	return /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(id) ? id : 'm_' + simpleHash(id);
}

function simpleHash(value: string): string {
	// 稳定短别名映射：只用于不合规旧编号，避免把数据库键直接暴露给模型。
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
		h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0;
	}
	return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function conditionSpecificity(conditions: string): number {
	const terms = conditionTerms(conditions);
	if (terms.length) return terms.length;
	return normalizeText(conditions) ? 1 : 0;
}

/**
 * 冲突裁决：先按当前查询条件判断双方是否适用，命中的狭窄例外优先于通用默认；
 * 再按范围优先级与人工/已验证依据裁决，同等依据的冲突双方退出自动加载。
 */
export function conflictLosers(
	relations: readonly MemoryV2Relation[],
	records: ReadonlyMap<string, MemoryV2Record>,
	queryText?: string,
): Set<string> {
	const losers = new Set<string>();
	for (const relation of relations) {
		if (relation.kind !== 'conflict') continue;
		const left = records.get(relation.fromId);
		const right = records.get(relation.toId);
		if (!left || !right) continue;
		if (left.version !== relation.fromVersion || right.version !== relation.toVersion) continue;
		if (queryText !== undefined) {
			const leftApplies = conditionsMatch(left.conditions, queryText);
			const rightApplies = conditionsMatch(right.conditions, queryText);
			if (!leftApplies && !rightApplies) continue;
			if (leftApplies !== rightApplies) {
				losers.add(leftApplies ? right.id : left.id);
				continue;
			}
			const leftSpecific = conditionSpecificity(left.conditions);
			const rightSpecific = conditionSpecificity(right.conditions);
			if (leftSpecific !== rightSpecific) {
				losers.add(leftSpecific > rightSpecific ? right.id : left.id);
				continue;
			}
		} else if (conditionsMatch(left.conditions, '') !== conditionsMatch(right.conditions, '')) {
			losers.add(conditionsMatch(left.conditions, '') ? right.id : left.id);
			continue;
		}
		const rankLeft = scopePriority[left.scope.type];
		const rankRight = scopePriority[right.scope.type];
		if (rankLeft !== rankRight) {
			losers.add(rankLeft < rankRight ? left.id : right.id);
			continue;
		}
		const protectLeft = left.evidenceKind === 'manual' || left.evidenceKind === 'verified';
		const protectRight = right.evidenceKind === 'manual' || right.evidenceKind === 'verified';
		if (protectLeft !== protectRight) {
			losers.add(protectLeft ? right.id : left.id);
			continue;
		}
		losers.add(left.id);
		losers.add(right.id);
	}
	return losers;
}

export function compareStable(a: { score: number; alias: string }, b: { score: number; alias: string }): number {
	if (b.score !== a.score) return b.score - a.score;
	return a.alias.localeCompare(b.alias);
}