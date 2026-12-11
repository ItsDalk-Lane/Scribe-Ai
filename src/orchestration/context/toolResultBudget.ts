import { obsidianSearchToolName } from '../../tools/workspaceTools';
import type { Message } from '../../types';
import { deferredSearchName } from '../../tools/deferredTools';

const rereadable = new Set(['read', 'grep', 'glob']);
const writeConfirmations = new Set(['write', 'edit', 'notebookedit', 'shelljobstop']);
const readHeader = /^([^\r\n]+)（第 \d+[–-]\d+ 行）\r?\n/u;
const fullResult = /\r?\n\r?\n（已省略 \d+ 字节。完整结果：[^\r\n]+。用 Read 工具按 offset\/limit 读取，或用 Grep 搜索。）$/u;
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
				tools: [], nextOffset: page.nextOffset, notice: '本次请求放不下这一页的完整定义，可按工具全名缩小搜索范围。',
			});
			return JSON.stringify({ tools: tools.slice(0, keep), offset, nextOffset: offset + keep }).replaceAll('<', '\\u003c');
		} };
	} catch {
		return undefined;
	}
}

/** 为同一条结果生成不同长度的预览，始终保留出处和已有的全文取回说明。 */
export function toolResultPreview(message: Message, instruction = '', currentResult = false): { length: number; render: (extra: number) => string } {
	// A compact native search receipt puts paths after the query and scope. A prefix can remove every hit.
	if (currentResult && message.toolName === obsidianSearchToolName && !message.isError && message.content.length <= 512) {
		return { length: 0, render: () => message.content };
	}
	const directory = toolDirectoryPreview(message);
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
	const marker = preserveTail ? '\n…（工具结果中间已缩短）\n'
		: kept.length ? '\n…（已保留可直接引用的证据行，其余工具结果已缩短）'
		: source ? '\n…（工具结果已缩短，可按上面的路径和行号重新读取）'
			: '\n…（工具结果已缩短，可缩小范围后重新查询）';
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
	messageBytes: (message: Message) => number, instruction = ''): { history: Message[]; current: Message[]; shortened: number } {
	const messages = [...history, ...current];
	const candidates = [];
	let total = 0;
	for (const [index, message] of messages.entries()) {
		if (message.role !== 'tool') continue;
		const size = messageBytes(message);
		total += size;
		const name = message.toolName?.toLowerCase() ?? '';
		if ((writeConfirmations.has(name) && message.content.length <= 512)
			|| (index >= history.length + protectedCurrentFrom && toolDirectoryPreview(message))) continue;
		const importance = failed(message) ? 2 : rereadable.has(name) ? 0 : 1;
		const priority = (index < history.length + protectedCurrentFrom ? 0 : 3) + importance;
		candidates.push({ index, message, size, priority });
	}
	let shortened = 0;
	if (total > budget) {
		for (const { index, message, size } of candidates.sort((a, b) => a.priority - b.priority)) {
			const { length, render } = toolResultPreview(message, index >= history.length ? instruction : '',
				index >= history.length + protectedCurrentFrom);
			let replacement = { ...message, content: render(0) };
			let reduced = messageBytes(replacement);
			if (reduced >= size) continue;
			const target = size - (total - budget);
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
			messages[index] = replacement;
			shortened++;
			total -= size - reduced;
			if (total <= budget) break;
		}
	}
	return shortened ? { history: messages.slice(0, history.length), current: messages.slice(history.length), shortened }
		: { history, current, shortened };
}
