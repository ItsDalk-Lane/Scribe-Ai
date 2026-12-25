import type { MemoryEntry } from './types';
import { memoryTokens, normalize } from './textTokens';
export { memoryTokens } from './textTokens';

/** 自动经验召回的门槛：绝对相关度与相对最高分的比例同时满足，宁缺毋滥。 */
export const RECALL_ABSOLUTE = 0.4;
export const RECALL_RELATIVE = 0.6;
export const RECALL_LIMIT = 3;

/** 模型提取的语义相似度只有越过本地校准底线才参与混合评分。 */
const SEMANTIC_FLOOR = 0.55;

export function entrySearchText(entry: MemoryEntry): string {
	return [
		entry.title,
		entry.summary,
		entry.tags.join(' '),
		entry.conditions.join(' '),
		entry.experience.success,
		entry.experience.steps.join('\n'),
		entry.failures.join('\n'),
		entry.result,
		entry.verification,
		entry.notes,
	].filter(Boolean).join('\n');
}

export function entryConclusion(entry: MemoryEntry): string {
	return entry.summary.trim() || entry.experience.success.trim() || entry.result.trim() || entry.title.trim();
}

export function lexicalScore(query: string, entry: MemoryEntry): number {
	const terms = memoryTokens(query);
	if (!terms.length) return 0;
	const text = entrySearchText(entry);
	const entryTerms = new Set(memoryTokens(text));
	let matched = 0;
	for (const term of terms) if (entryTerms.has(term)) matched++;
	let score = matched / terms.length;
	const phrase = normalize(query).trim();
	if (phrase.length >= 2 && normalize(text).includes(phrase)) score = Math.min(1, score + 0.25);
	// 标题直接命中是更强的意图信号。
	const title = normalize(entry.title);
	const core = terms.filter(term => term.length > 1);
	if (core.length && core.every(term => title.includes(term) || normalize(entry.summary).includes(term))) {
		score = Math.min(1, score + 0.1);
	}
	return score;
}

export interface ScoredMemory {
	entry: MemoryEntry;
	score: number;
	lexical: number;
	semantic?: number;
}

export interface RankingOptions {
	semantic?: ReadonlyMap<string, number>;
	absolute?: number;
	relative?: number;
	limit?: number;
}

/** 合并关键词与本地向量分数，并按绝对/相对门槛和近重复规则挑选。 */
export function rankMemoryEntries(query: string, entries: readonly MemoryEntry[], options: RankingOptions = {}): ScoredMemory[] {
	const absolute = options.absolute ?? RECALL_ABSOLUTE;
	const relative = options.relative ?? RECALL_RELATIVE;
	const limit = options.limit ?? RECALL_LIMIT;
	const scored: ScoredMemory[] = [];
	for (const entry of entries) {
		const lexical = lexicalScore(query, entry);
		const cosine = options.semantic?.get(entry.id);
		const semantic = cosine !== undefined && cosine >= SEMANTIC_FLOOR ? cosine : undefined;
		const score = Math.max(lexical, semantic ?? 0);
		if (score <= 0 || score < absolute) continue;
		scored.push({ entry, score, lexical, ...(semantic !== undefined && { semantic }) });
	}
	if (!scored.length) return [];
	scored.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt || (a.entry.id < b.entry.id ? -1 : 1));
	const floor = scored[0]!.score * relative;
	const kept: ScoredMemory[] = [];
	for (const item of scored) {
		if (item.score < floor) break;
		if (kept.some(other => nearDuplicateMemory(other.entry, item.entry))) continue;
		kept.push(item);
		if (kept.length >= limit) break;
	}
	return kept;
}

function normalizedEntryText(entry: MemoryEntry): string {
	// 步骤和失败清单经常模板化重复，近重复判断只看结论性字段，避免误删不同经验。
	return [entry.title, entry.summary, entry.experience.success, entry.result]
		.filter(Boolean).join('\n').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 近重复判定：去掉空白和标点后的正文高度重合或标题摘要相同，避免同一经验重复占用名额。 */
export function nearDuplicateMemory(a: MemoryEntry, b: MemoryEntry): boolean {
	if (a.id === b.id) return true;
	if (normalize(a.title).trim() === normalize(b.title).trim()
		&& normalize(a.summary).trim() === normalize(b.summary).trim()
		&& normalize(a.experience.success).trim() === normalize(b.experience.success).trim()) return true;
	const left = normalizedEntryText(a);
	const right = normalizedEntryText(b);
	if (!left || !right) return false;
	if (left === right) return true;
	const shorter = left.length <= right.length ? left : right;
	const longer = left.length <= right.length ? right : left;
	if (shorter.length >= 24 && longer.includes(shorter) && shorter.length / longer.length >= 0.8) return true;
	const leftTerms = new Set(memoryTokens(left));
	const rightTerms = new Set(memoryTokens(right));
	if (!leftTerms.size || !rightTerms.size) return false;
	let shared = 0;
	for (const term of leftTerms) if (rightTerms.has(term)) shared++;
	return shared / (leftTerms.size + rightTerms.size - shared) >= 0.72;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
	if (!a.length || a.length !== b.length) return 0;
	let dot = 0;
	let left = 0;
	let right = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i]! * b[i]!;
		left += a[i]! * a[i]!;
		right += b[i]! * b[i]!;
	}
	const denominator = Math.sqrt(left) * Math.sqrt(right);
	return denominator > 0 ? dot / denominator : 0;
}