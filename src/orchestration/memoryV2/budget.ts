import { Buffer } from 'node:buffer';
import { safeCardAlias } from './quickSelect';
import type { MemoryV2Record, MemoryV2BudgetOverflow, MemoryV2BudgetPreview } from './types';

/** 消息包装开销：与上下文整包计量一致，每条参考块消息按 32 字节、约 16 Token 计入。 */
export const BLOCK_MESSAGE_OVERHEAD_BYTES = 32;
export const BLOCK_MESSAGE_OVERHEAD_TOKENS = 16;

/** 纯文本字节估算（每 Token 约两字节 UTF-8）；界面必须标明为估算。 */
export function estimateTextTokens(text: string): number {
	return Math.ceil(Buffer.byteLength(text, 'utf8') / 2);
}

/** 完整参考块估算：已转义包装正文 + 消息开销（与真实序列化和发送记录共用同一口径）。 */
export function estimateTokens(text: string): number {
	return estimateTextTokens(text) + BLOCK_MESSAGE_OVERHEAD_TOKENS;
}

export interface BudgetCard {
	recordId?: string;
	id: string;
	version: number;
	scope: string;
	text: string;
	when: string;
	at: string | null;
	refs: string[];
	title: string;
	pinnedGroup?: 'manual' | 'confirmed' | 'topic' | null;
	rank?: number;
}

/** 按提示词规范 1.2 序列化：JSON 紧凑编码后把 < > & 与行分隔符转成小写四位 Unicode 转义。 */
export function escapeSerializedJson(json: string): string {
	return json.replace(/[<>&\u2028\u2029]/gu, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

// 预览与实际派发共用序列化字段、日期和优先级。有效期只控制可用性。
export function recordBudgetCard(record: MemoryV2Record) {
	return {
		id: safeCardAlias(record.id), recordId: record.id, version: record.version, scope: record.scope.type,
		text: record.summary, when: record.conditions, at: record.eventDate ?? null,
		refs: record.sourceIds.slice(0, 6), title: record.title || record.summary.slice(0, 40),
		pinnedGroup: record.pinGroup, rank: record.pinOrder ?? Number.MAX_SAFE_INTEGER,
	};
}

export function compareResidents(a: BudgetCard, b: BudgetCard): number {
	const group = (card: BudgetCard) => card.pinnedGroup === 'manual' ? 0 : card.pinnedGroup === 'confirmed' ? 1 : 2;
	return group(a) - group(b) || (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id);
}

function serializeCard(card: BudgetCard): Record<string, unknown> {
	return { id: card.id, v: card.version, scope: card.scope, text: card.text, when: card.when, at: card.at, refs: card.refs };
}

export function renderBudgetCard(card: BudgetCard): string {
	return escapeSerializedJson(JSON.stringify(serializeCard(card)));
}

/** 只序列化一次对象正文（不含外标签）；由渲染器按受控段落标签生成一层外包装。 */
export function residentSectionText(items: readonly BudgetCard[]): string {
	if (items.some(item=>item.recordId?.startsWith('view:'))) {
		const lines=['个人铁律', ...items.filter(c=>c.recordId?.startsWith('view:R')).map(c=>c.text),
			'主题目录', ...items.filter(c=>c.recordId?.startsWith('view:T')).map(c=>c.text),
			...items.filter(c=>c.recordId==='view:notice').map(c=>c.text)];
		return escapeSerializedJson(lines.join('\n'));
	}
	return escapeSerializedJson(JSON.stringify({ items: items.map(serializeCard) }));
}

export function recallSectionText(items: readonly BudgetCard[]): string {
	return escapeSerializedJson(JSON.stringify({ items: items.map(serializeCard) }));
}

/** 规范要求渲染出的完整参考块文本；与 promptText(promptMessage({ tag, text: sectionText })) 一致。 */
export function residentPayload(items: readonly BudgetCard[]): string {
	return '<resident_memory>\n' + residentSectionText(items) + '\n</resident_memory>';
}

export function recallPayload(items: readonly BudgetCard[]): string {
	return '<recalled_memory>\n' + recallSectionText(items) + '\n</recalled_memory>';
}

function fits(block: 'resident' | 'recall', selected: readonly BudgetCard[], candidate: BudgetCard, cap: number): boolean {
	const next = [...selected, candidate];
	const text = block === 'resident' ? residentPayload(next) : recallPayload(next);
	return estimateTokens(text) <= cap;
}

function previewOf(block: 'resident' | 'recall', cards: readonly BudgetCard[], cap: number, enabled: boolean, limit?: number): { preview: MemoryV2BudgetPreview; overflow: MemoryV2BudgetOverflow[] } {
	const overflow: MemoryV2BudgetOverflow[] = [];
	if (!enabled) {
		const reason = block === 'resident' ? '常驻已关闭' : '快速召回已关闭';
		for (const card of cards) overflow.push({ id: card.id, ...(card.recordId ? { recordId:card.recordId, version:card.version } : {}), title: card.title, reason });
		return {
			preview: { blockEnabled: false, capTokens: cap, usedTokens: 0, items: [], overflow, estimate: 'estimate' },
			overflow,
		};
	}
	const selected: BudgetCard[] = [];
	const items: MemoryV2BudgetPreview['items'] = [];
	for (const card of cards) {
		if (block === 'recall' && limit !== undefined && selected.length >= limit) {
			overflow.push({ id: card.id, ...(card.recordId ? { recordId:card.recordId, version:card.version } : {}), title: card.title, reason: '召回已满' });
			continue;
		}
		if (!fits(block, selected, card, cap)) {
			overflow.push({ id: card.id, ...(card.recordId ? { recordId:card.recordId, version:card.version } : {}), title: card.title, reason: block === 'resident' ? '常驻超额' : '召回超额' });
			continue;
		}
		selected.push(card);
		items.push({ id: card.id, title: card.title, tokens: estimateTextTokens(renderBudgetCard(card)) });
	}
	const payload = block === 'resident' ? residentPayload(selected) : recallPayload(selected);
	const usedTokens = selected.length ? estimateTokens(payload) : 0;
	// 不填空白条目：空块统计为零，但预算仍按完整包装计。
	const preview: MemoryV2BudgetPreview = { blockEnabled: true, capTokens: cap, usedTokens, items, overflow, estimate: 'estimate' };
	return { preview, overflow };
}

export function planResidentBlock(cards: readonly BudgetCard[], cap: number, enabled: boolean): MemoryV2BudgetPreview {
	return previewOf('resident', cards, cap, enabled).preview;
}

export function planRecallBlock(cards: readonly BudgetCard[], cap: number, enabled: boolean, limit: number): MemoryV2BudgetPreview {
	return previewOf('recall', cards, cap, enabled, limit).preview;
}