import { Buffer } from 'node:buffer';
import type { ModelRequest } from '../../../types';
import type { NovelBook } from '../model';
import { novelSources } from './context';
import { instructions } from './instructions';
import { candidateSchema } from './response';
import { reviewCoverage } from './review';
import { planTargets } from './targets';
import type { NovelRequest, NovelSource } from './types';

const priority: Record<NovelSource['source'], number> = {
	target: 0, manual: 1, guide: 2, memory: 3, linked: 4, retrieved: 5,
};
const origin: Record<NovelSource['source'], string> = {
	target: '原稿', manual: '作者附加资料', guide: '作者指导', memory: '已确认记录', linked: '相关笔记', retrieved: '检索片段',
};
const operation = { set: '提供完整字段', replace: '只替换选区', insert: '在光标或选区末尾插入' };
const creative = { safe: '稳健，忠于已有内容', balanced: '均衡', bold: '大胆探索不同可能' };
const estimate = (text: string) => Math.ceil(Buffer.byteLength(text) / 2);
type Prompt = Pick<ModelRequest, 'system' | 'messages' | 'maxTokens' | 'responseSchema'>;

/** Only the allow-listed projections below leave the workbench. No paths, settings or other book fields. */
export function composeNovel(book: NovelBook, request: NovelRequest,
	windowSize: number, outputLimit: number, structured: boolean) {
	const target = planTargets(book, request);
	const { targets } = target;
	const context = novelSources(book, request, target);
	const { omitted, viewpoints, review } = context;
	const system = instructions(request);
	const count = request.count ?? 1;
	const responseSchema = targets.length && structured ? candidateSchema : undefined;
	const ordinals = new Map<string, number>();
	const ordinal = (id: string) => {
		if (!ordinals.has(id)) ordinals.set(id, ordinals.size + 1);
		return ordinals.get(id)!;
	};
	const content = {
		书名: book.title, 步骤: request.step === 11 ? '世界观' : request.step,
		// Reserve space for the final counts. No names of withheld chapters are transmitted.
		审读范围: review ? { 总章节: review.chapters.length, 完整正文: review.chapters.length,
			仅正文片段: review.chapters.length, 有据记录: book.notes.length } : undefined,
		作者要求: request.hint?.trim(), 创造力: creative[request.creative ?? 'balanced'], 类别: request.category,
		视点人物: viewpoints?.length ? viewpoints : undefined,
		待处理字段: targets.map((row, i) => ({
			n: i + 1, 条目: ordinal(row.noteId), 字段: row.label, 操作: operation[row.op],
		})),
		方案数量: targets.length ? count : undefined,
		返回结构: targets.length ? { alts: Array.from({ length: count }, () => ({
			rows: targets.map((_, index) => ({ n: index + 1, value: '创作内容' })),
		})) } : undefined,
	};
	// Budget conservatively for Chinese. Reserve model output and protocol overhead before material.
	const expected = targets.reduce((sum, row) => sum + (row.field === 'body' || row.field === 'long' ? 4096 : 320), 0);
	const maxTokens = Math.min(outputLimit, Math.floor(windowSize * 0.4), Math.max(2048, count * expected));
	const inputBudget = windowSize - maxTokens - Math.max(128, Math.ceil(windowSize * 0.06));
	const fixed = estimate(system) + estimate(JSON.stringify(responseSchema ?? {})) + 64;
	let used = fixed + estimate(JSON.stringify({ ...content, 资料: [], 讨论历史: [] }));
	const tooLong = () => new Error('必要原文、选区或作者要求超过当前模型的容量。请缩小选区、减少条目或引用，分段处理。');
	if (used > inputBudget || maxTokens < 1) throw tooLong();
	const sources: NovelSource[] = [];
	const materials = [];
	const rank = (s: NovelSource) => review && s.source === 'linked' && s.field !== 'body' ? 6 : priority[s.source];
	const supported = new Set<string>();
	for (const item of context.sources.sort((a, b) => rank(a) - rank(b))) {
		if (review && item.source === 'memory' && item.field !== 'evidence' && !supported.has(item.noteId)) continue;
		if (review && item.source === 'retrieved' && sources.some(s => s.noteId === item.noteId
			&& s.field === item.field && s.text.includes(item.text))) {
			omitted.push('检索片段与已提供的原文重复，已合并。');
			continue;
		}
		const material = { 来源: origin[item.source], 条目: ordinals.get(item.noteId), 标题: item.label, 内容: item.text };
		const size = estimate(JSON.stringify(material)) + 1;
		if (used + size > inputBudget) {
			if (priority[item.source] <= priority.guide) throw tooLong();
			omitted.push('容量不足，未附带' + item.label);
			continue;
		}
		sources.push(item);
		if (review && item.field === 'evidence') supported.add(item.noteId);
		materials.push(material);
		used += size;
	}
	const coverage = review && reviewCoverage(review.chapters, sources);
	if (coverage) content.审读范围 = { 总章节: coverage.chapters, 完整正文: coverage.full, 仅正文片段: coverage.excerpts, 有据记录: coverage.records };
	const history: NonNullable<NovelRequest['history']> = [];
	if (!review && request.mode !== 'memory' && request.history?.length) {
		const messages = request.history.filter(m => (m.role === 'user' || m.role === 'assistant') && m.text.trim());
		const last = messages[messages.length - 1];
		if (last?.role === 'user' && last.text.trim() === request.hint?.trim()) messages.pop();
		for (let i = messages.length - 1; i >= 0; i--) {
			const { role, text } = messages[i]!;
			const size = estimate(JSON.stringify({ role, text })) + 1;
			if (used + size > inputBudget) { omitted.push('容量不足，已略去较早的讨论。'); break; }
			history.unshift({ role, text });
			used += size;
		}
		if (history[0]?.role === 'assistant') history.shift();
	}
	const text = JSON.stringify({ ...content, 资料: materials, 讨论历史: history });
	const inputTokens = fixed + estimate(text);
	if (inputTokens > inputBudget) throw tooLong();
	const prompt: Prompt = { system, messages: [{ role: 'user', content: text }], maxTokens, responseSchema };
	return { prompt, sources, history, targets, omitted, maxTokens, inputTokens, coverage, viewpoints: content.视点人物 };
}
