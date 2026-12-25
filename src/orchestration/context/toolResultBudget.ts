import { obsidianSearchToolName } from '../../tools/workspaceTools';
import type { Message } from '../../types';
import { deferredSearchName } from '../../tools/deferredTools';
import { validateSearchResultShape } from '../memoryV2/toolContract';
import type { MemoryV2SearchResult, MemoryV2DeepClaim } from '../memoryV2/toolTypes';

const rereadable = new Set(['read', 'grep', 'glob']);
const writeConfirmations = new Set(['write', 'edit', 'notebookedit', 'shelljobstop']);
const readHeader = /^([^\r\n]+)(?:（第 \d+[–-]\d+ 行）| \(lines \d+[–-]\d+\))\r?\n/u;
const fullResult = /\r?\n\r?\n(?:（已省略 \d+ 字节。完整结果：[^\r\n]+。用 Read 工具按 offset\/limit 读取，或用 Grep 搜索。）|\(Omitted \d+ bytes\. Full result: [^\r\n]+\. Use Read with offset\/limit, or search with Grep\.\))$/u;
const deliver = /汇报|交付|列出|给出|报告|提交|返回|输出|注明|\b(?:report|list|return|include|cite)\b/iu;
const identifiers = /核验|校验|验证|编号|回执|批次|\b(?:verification|check|id|code|receipt|batch)\b/iu;
const provenance = /版本|来源|出处|\b(?:version|source|reference)\b/iu;

function isNamedSource(path: string, text: string): boolean {
	const stem = path.split(/[\\/]/u).at(-1)!.replace(/\.[^.]+$/u, '');
	const indexed = /^(.*?)(\d+)$/u.exec(stem);
	if (!indexed?.[1]) return Boolean(stem && text.includes(stem));
	const [, name, index] = indexed;
	// 文件名有共同前缀时，识别「材料 1 和 5」这种省略重复名称的引用。
	return text.split(name).slice(1).some((suffix) => /^\d+(?:(?:和|与|及|、|,|&|and|or)\d+)*/u.exec(suffix)?.[0]
		.match(/\d+/gu)?.includes(index!));
}

/** 仅提取本次确实读取到的短原文行，保留文件与原始行号。 */
export function readEvidence(message: Message, instruction: string) {
	if (message.toolName?.toLowerCase() !== 'read' || message.skipped || message.isError) return;
	const match = readHeader.exec(message.content);
	if (!match) return;
	const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
	const path = normalized(match[1]!);
	const output = instruction.split(/[。！？；;\r\n]+/u).filter((clause) => deliver.test(clause) && isNamedSource(path, normalized(clause)));
	const wantsIdentifier = output.some((clause) => identifiers.test(clause));
	const wantsSource = output.some((clause) => provenance.test(clause));
	const requested = wantsIdentifier || wantsSource;
	const body = message.content.slice(match[0].length).split(/\r?\n/u)
		.filter((line) => /^\d+\t\S/u.test(line) && line.length <= 160);
	const lines = body.filter((line) => (wantsIdentifier || !requested) && identifiers.test(line)
		|| wantsSource && provenance.test(line)).slice(0, requested ? 2 : 1);
	return { header: match[0].trimEnd(), requested, lines };
}

function failed(message: Message): boolean {
	return message.isError === true || (message.shellStatus !== undefined && message.shellStatus !== 'success');
}

/** JSON 参数定义只能整项保留。仅有连续偏移的新页可以安全缩短后续页。 */
export function toolDirectoryPreview({ toolName, content }: Message) {
	if ((toolName !== deferredSearchName && toolName !== 'search_mcp_tools') || !content.startsWith('{')) return undefined;
	try {
		const page = JSON.parse(content) as { tools?: unknown[]; offset?: number; nextOffset?: number };
		if (!Array.isArray(page.tools) || !page.tools.length) return undefined;
		const tools = page.tools;
		const offset = page.offset;
		return { length: tools.length, render(keep: number) {
			if (keep >= tools.length) return content;
			if (keep === 0 || offset === undefined) return JSON.stringify({
				tools: [], nextOffset: page.nextOffset, notice: 'This request cannot fit the full definitions on this page; narrow the search by exact tool name.',
			});
			return JSON.stringify({ tools: tools.slice(0, keep), offset, nextOffset: offset + keep }).replaceAll('<', '\\u003c');
		} };
	} catch {
		return undefined;
	}
}

/** 保留完整条目和真实的续查位置，不能把缺少部分证据的预览当成完整回执。 */
function evidencePreview({ toolName, content, isError }: Message) {
	if (content.length <= 512 || !content.startsWith('{') || !toolName
		|| ![obsidianSearchToolName, 'web_search', 'run_code', 'BrowserExtract'].includes(toolName)) return;
	try {
		const data = JSON.parse(content) as Record<string, unknown>;
		const notes = toolName === obsidianSearchToolName;
		const field = notes ? 'paths' : toolName === 'web_search' ? 'results'
			: toolName === 'run_code' ? 'citations' : Array.isArray(data.completed) ? 'completed' : 'rows';
		const items = data[field];
		if (!Array.isArray(items) || !items.length || isError && field !== 'completed') return;
		const limit = items.length;
		const end = data.nextOffset ?? data.total ?? (field === 'rows' ? limit : undefined);
		const offset = typeof end === 'number' && Number.isSafeInteger(end) && end >= limit ? end - limit : undefined;
		const base: Record<string, unknown> = {};
		for (const key of ['total', 'count', 'source', 'sequence', 'verifiedLast', 'failed', 'error', 'firstFile',
			'evidence', 'incomplete', 'toolCalls', 'shortened', 'hint', 'folder']) {
			const value = data[key];
			if (value !== undefined && (typeof value !== 'string' || value.length <= 512)) base[key] = value;
		}
		if (field === 'citations' && data.result !== undefined && JSON.stringify(data.result).length <= 512) base.result = data.result;
		return { length: limit, render(keep: number) {
			if (keep >= limit) return content;
			const kept = items.slice(0, keep) as unknown[];
			const preview: Record<string, unknown> = {
				...base, [field]: kept, complete: false, omittedInContext: limit - keep + Number(data.omittedInContext ?? 0),
				notice: 'Only part of this receipt fits in context. Narrow the scope to fetch missing evidence.',
			};
			if (notes && Array.isArray(data.notes)) preview.notes = data.notes.filter((entry: unknown) =>
				entry && typeof entry === 'object' && 'path' in entry && kept.includes(entry.path));
			if ((notes || field === 'rows') && offset !== undefined) preview.nextOffset = offset + keep;
			return JSON.stringify(preview).replaceAll('<', '\\u003c');
		} };
	} catch { return; }
}


const emptyMemoryResult = (status: MemoryV2SearchResult['status']): string => JSON.stringify({
	status, items: [], analysis: null, excerpt: null, job: null,
	gaps: status === 'stale' ? ['结果已失效'] : [], truncated: false, detail: null,
});

/** 记忆 V2 工具回执必须保持合法 JSON：按完整证据组（卡片及其分析结论）裁减，绝不截成普通省略文字。 */
function memoryReceiptPreview(message: Message): { length: number; render: (extra: number) => string } | undefined {
	const name = message.toolName;
	if (name !== 'SearchMemory' && name !== 'WriteMemory') return undefined;
	if (!message.content.startsWith('{')) return undefined;
	let base: MemoryV2SearchResult;
	try { base = JSON.parse(message.content) as MemoryV2SearchResult; } catch { return undefined; }
	if (name === 'WriteMemory') return { length: 0, render: () => message.content };
	if (!validateSearchResultShape(base)) {
		return { length: 0, render: () => emptyMemoryResult('stale') };
	}
	if (base.status !== 'ok' || !base.items.length) return { length: 0, render: () => message.content };
	const length = base.items.length;
	return {
		length,
		render(keep: number) {
			const count = Math.max(0, Math.min(length, keep));
			if (count >= length) return message.content;
			const items = base.items.slice(0, count);
			const keptIds = new Set(items.map(item => item.id));
			let analysis = base.analysis;
			if (analysis) {
				const selected = analysis.selected.filter(id => keptIds.has(id));
				if (!selected.length) analysis = null;
				else {
					const keepClaims = (claims: MemoryV2DeepClaim[]) =>
						claims.filter(claim => claim.ids.every(id => keptIds.has(id)));
					analysis = {
						...analysis, selected,
						facts: keepClaims(analysis.facts),
						inferences: keepClaims(analysis.inferences),
					};
					if (!analysis.facts.length && !analysis.inferences.length) analysis = null;
				}
			}
			if (!items.length) return emptyMemoryResult('empty');
			const result: MemoryV2SearchResult = {
				status: 'ok', items, analysis,
				excerpt: base.excerpt && items.some(item => item.refs.includes(base.excerpt!.ref)) ? base.excerpt : null,
				job: null, gaps: base.gaps, truncated: true,
				detail: base.detail,
			};
			return validateSearchResultShape(result) ? JSON.stringify(result) : emptyMemoryResult('stale');
		},
	};
}

/** 为同一条结果生成不同长度的预览，始终保留出处和已有的全文取回说明。 */
export function toolResultPreview(message: Message, instruction = '', currentResult = false): { length: number; render: (extra: number) => string } {
	// A compact native search receipt puts paths after the query and scope. A prefix can remove every hit.
	if (currentResult && message.toolName === obsidianSearchToolName && !message.isError && message.content.length <= 512) {
		return { length: 0, render: () => message.content };
	}
	const memoryReceipt = memoryReceiptPreview(message);
	if (memoryReceipt) return memoryReceipt;
	const directory = toolDirectoryPreview(message) ?? evidencePreview(message);
	if (directory) return directory;
	const { content, shellStatus, toolName } = message;
	const source = toolName?.toLowerCase() === 'read' ? readHeader.exec(content)?.[0] ?? '' : '';
	const retrieval = fullResult.exec(content)?.[0] ?? '';
	const originalBody = content.slice(source.length, retrieval ? content.length - retrieval.length : undefined);
	const evidence = instruction ? readEvidence(message, instruction) : undefined;
	const kept = evidence?.requested ? evidence.lines : [];
	const body = kept.length ? originalBody.split(/\r?\n/u).filter((line) => !kept.includes(line)).join('\n') : originalBody;
	const error = failed(message);
	const preserveTail = error || shellStatus !== undefined;
	const minHead = source ? 0 : 64;
	const minTail = error ? 192 : preserveTail ? 96 : 0;
	const length = Math.max(0, body.length - minHead - minTail);
	const marker = preserveTail ? '\n… (middle of tool output omitted)\n'
		: kept.length ? '\n… (directly citable evidence lines preserved; remaining tool output omitted)'
		: source ? '\n… (tool output shortened; re-read using the path and line range above)'
			: '\n… (tool output shortened; narrow the scope and query again)';
	return {
		length,
		render(extra) {
			const extraHead = preserveTail ? Math.floor(extra / 3) : extra;
			const headChars = minHead + extraHead;
			const tailChars = minTail + extra - extraHead;
			if (headChars + tailChars + marker.length >= body.length) return content;
			const head = body.slice(0, headChars).replace(/[\uD800-\uDBFF]$/u, '');
			const tail = tailChars ? body.slice(-tailChars).replace(/^[\uDC00-\uDFFF]/u, '') : '';
			return source + (kept.length ? kept.join('\n') + '\n' : '') + head + marker + tail + retrieval;
		},
	};
}

export function shrinkToolResults(history: Message[], current: Message[], budget: number, protectedCurrentFrom: number,
	messageBytes: (message: Message) => number, instruction = '', minimumToolBytes = 0) {
	let earlier: Message[] | undefined;
	let recent: Message[] | undefined;
	let shortened = 0;
	function shorten(index: number, message: Message, size: number, target: number) {
		const { length, render } = toolResultPreview(message, index >= history.length ? instruction : '',
			index >= history.length + protectedCurrentFrom);
		let replacement = { ...message, content: render(0) };
		let reduced = messageBytes(replacement);
		if (reduced >= size) return 0;
		// 缺口能由这条补足时，保留尽可能多的原文。
		let low = 1;
		let high = length - 1;
		while (reduced <= target && low <= high) {
			const extra = Math.floor((low + high) / 2);
			const preview = { ...message, content: render(extra) };
			const previewSize = messageBytes(preview);
			if (previewSize > target) high = extra - 1;
			else {
				replacement = preview;
				reduced = previewSize;
				low = extra + 1;
			}
		}
		// 只复制真正改写的那一侧，保留旧回执供出处审计。
		if (index < history.length) (earlier ??= history.slice())[index] = replacement;
		else (recent ??= current.slice())[index - history.length] = replacement;
		shortened++;
		return size - reduced;
	}

	// 即使所有回执都只剩固定开销也放不下时，每项都要尝试最短预览，无需保留待排序清单。
	const candidates = [];
	let originalToolBytes = 0;
	for (let index = 0; index < history.length + current.length; index++) {
		const message = index < history.length ? history[index]! : current[index - history.length]!;
		if (message.role !== 'tool') continue;
		const size = messageBytes(message);
		originalToolBytes += size;
		const name = message.toolName?.toLowerCase() ?? '';
		if ((writeConfirmations.has(name) && message.content.length <= 512)
			|| (index >= history.length + protectedCurrentFrom && toolDirectoryPreview(message))) continue;
		if (minimumToolBytes > budget) {
			shorten(index, message, size, 0);
			continue;
		}
		const importance = failed(message) ? 2 : rereadable.has(name) ? 0 : 1;
		const priority = (index < history.length + protectedCurrentFrom ? 0 : 3) + importance;
		candidates.push({ index, message, size, priority });
	}
	let deficit = originalToolBytes - budget;
	if (deficit > 0 && candidates.length) {
		for (const { index, message, size } of candidates.sort((a, b) => a.priority - b.priority)) {
			deficit -= shorten(index, message, size, size - deficit);
			if (deficit <= 0) break;
		}
	}
	return { history: earlier ?? history, current: recent ?? current, shortened, originalToolBytes };
}
