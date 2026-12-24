// Anthropic Claude 4.5+ 的自定义工具搜索：客户端执行 search_tools，把命中的新增工具
// 以 defer_loading 声明，并在对应搜索回执的 tool_result.content 中追加 tool_reference。

import { normalizeAnthropicToolCacheBreakpoints } from './prefixCache';

interface AnthropicBlock {
	type?: unknown;
	id?: unknown;
	name?: unknown;
	tool_use_id?: unknown;
	is_error?: unknown;
	content?: unknown;
	tool_name?: unknown;
	[key: string]: unknown;
}

interface AnthropicMessage {
	role?: unknown;
	content?: unknown;
	[key: string]: unknown;
}

/** 优先使用 SDK 的对话中工具变更；仅 Claude 4.5+ 且无 SDK 变更能力的官方 Messages 走此路径。 */
export function supportsAnthropicDeferredToolSearch(modelId: string, compat?: Record<string, unknown>): boolean {
	if (compat?.supportsMidConvoSystemMessages === true && compat?.supportsMidConvoToolChanges === true) return false;
	const match = /^claude-(?:sonnet|opus|haiku)-(\d+)(?:[.-](\d+))?(?:$|[-.])/iu.exec(modelId);
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2] ?? 0);
	return major > 4 || (major === 4 && minor >= 5);
}

function namesFromText(text: string): string[] | undefined {
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { return undefined; }
	if (!parsed || typeof parsed !== 'object' || !('tools' in parsed)) return undefined;
	const tools = (parsed as { tools?: unknown }).tools;
	if (!Array.isArray(tools)) return undefined;
	// 只接受直接调用的新声明；direct:false 或旧转发回执不参与延期引用。
	return tools.flatMap((entry) => entry && typeof entry === 'object' && (entry as { direct?: unknown }).direct === true
		&& typeof (entry as { name?: unknown }).name === 'string' ? [(entry as { name: string }).name] : []);
}

function discoveredNames(content: unknown): string[] {
	if (typeof content === 'string') return namesFromText(content) ?? [];
	if (!Array.isArray(content)) return [];
	const texts = content.flatMap((block) => {
		if (!block || typeof block !== 'object') return [];
		const entry = block as AnthropicBlock;
		return entry.type === 'text' && typeof entry.text === 'string' ? [entry.text] : [];
	});
	for (const text of texts) {
		const names = namesFromText(text);
		if (names) return names;
	}
	// 兼容搜索 JSON 被拆在多个文本块里的旧回执。
	return texts.length > 1 ? namesFromText(texts.join('\n')) ?? [] : [];
}

/**
 * 在 Anthropic 实际载荷上标记已搜索命中的新增声明。只追加工具引用，不改动原有文字、
 * 分页或审批信息；没有可关联的搜索回执时保持普通直接声明。
 */
export function applyAnthropicDeferredToolSearch(payload: unknown, deferrable?: ReadonlySet<string>): unknown {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
	const body = payload as Record<string, unknown>;
	const tools = Array.isArray(body.tools) ? body.tools as unknown[] : undefined;
	const messages = Array.isArray(body.messages) ? body.messages as unknown[] : undefined;
	if (!tools || !messages) return payload;
	const toolNames = new Set(tools.flatMap((tool) => tool && typeof tool === 'object' && typeof (tool as { name?: unknown }).name === 'string'
		? [(tool as { name: string }).name] : []));
	if (!toolNames.size) return payload;
	const used = new Set<string>();
	const toolUseNames = new Map<string, string>();
	const referenced = new Set<string>();
	let changed = false;
	const nextMessages = messages.map((message): unknown => {
		if (!message || typeof message !== 'object') return message;
		const entry = message as AnthropicMessage;
		if (!Array.isArray(entry.content)) return message;
		let messageChanged = false;
		const blocks = entry.content.map((block): unknown => {
			if (!block || typeof block !== 'object') return block;
			const item = block as AnthropicBlock;
			if (item.type === 'tool_use' && typeof item.id === 'string' && typeof item.name === 'string') {
				toolUseNames.set(item.id, item.name);
				used.add(item.name);
				return block;
			}
			if (item.type !== 'tool_result' || typeof item.tool_use_id !== 'string' || item.is_error === true) return block;
			const origin = toolUseNames.get(item.tool_use_id);
			if (origin !== 'search_tools' && origin !== 'search_mcp_tools') return block;
			const existing = typeof item.content === 'string'
				? [{ type: 'text', text: item.content }]
				: Array.isArray(item.content) ? item.content as unknown[] : [];
			const alreadyReferenced = new Set(existing.flatMap((child) => child && typeof child === 'object'
				&& (child as AnthropicBlock).type === 'tool_reference' && typeof (child as AnthropicBlock).tool_name === 'string'
				? [(child as AnthropicBlock).tool_name as string] : []));
			const fresh = discoveredNames(item.content).filter((name) =>
				toolNames.has(name) && (!deferrable || deferrable.has(name))
				&& !used.has(name) && !referenced.has(name) && !alreadyReferenced.has(name));
			if (!fresh.length) return block;
			for (const name of fresh) referenced.add(name);
			changed = true;
			messageChanged = true;
			return { ...item, content: [...existing, ...fresh.map((name) => ({ type: 'tool_reference', tool_name: name }))] };
		});
		return messageChanged ? { ...entry, content: blocks } : message;
	});
	if (!changed || !referenced.size) return normalizeAnthropicToolCacheBreakpoints(payload);
	// Anthropic 拒绝全部工具都被延迟的请求；至少保留一个未延迟声明。
	if ([...toolNames].every((name) => referenced.has(name))) return normalizeAnthropicToolCacheBreakpoints(payload);
	const nextTools: unknown[] = tools.map((tool): unknown => {
		if (!tool || typeof tool !== 'object') return tool;
		const name = (tool as { name?: unknown }).name;
		return typeof name === 'string' && referenced.has(name) ? { ...tool, defer_loading: true } : tool;
	});
	// 延迟声明与工具缓存断点不能落在同一项上：整理断点到最后一个稳定非延迟工具。
	return normalizeAnthropicToolCacheBreakpoints({ ...body, tools: nextTools, messages: nextMessages });
}
