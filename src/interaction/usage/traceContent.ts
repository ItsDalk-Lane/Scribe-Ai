import { isDeepStrictEqual } from 'node:util';
import type { ModelRequestSnapshot } from '../../types';
import type { TraceConversation, TraceDetail, TraceRequest } from '../../orchestration/storage/modelTrace';
import type { UsageFilter } from '../../orchestration/usageStats';

type Fields = Record<string, unknown>;
export type PartKind = 'system' | 'user' | 'assistant' | 'thinking' | 'toolResult' | 'toolCall' | 'toolDefinition' | 'raw';
export interface TracePart {
	kind: PartKind;
	value: unknown;
	name?: string;
	id?: string;
	description?: string;
	at?: number;
	durationMs?: number;
}
export interface TraceInput {
	system: TracePart[];
	tools: TracePart[];
	messages: TracePart[];
}

const fields = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : value == null ? [] : [value];
const string = (value: unknown) => typeof value === 'string' ? value : undefined;

export function matchesTraceFilter(request: TraceRequest, filter: UsageFilter): boolean {
	const at = request.endedAt ?? request.at;
	return at >= filter.start && at <= filter.end
		&& (filter.providerId === undefined || request.providerId === filter.providerId)
		&& (filter.model === undefined || request.model === filter.model);
}

/** 严格按单条请求过滤轨迹，与上方用量账本的时间、供应商、模型筛选口径保持一致。 */
export function filterTraceSessions(sessions: TraceConversation[], filter: UsageFilter): TraceConversation[] {
	const matched: TraceConversation[] = [];
	for (const session of sessions) {
		const requests = session.requests.filter(request => matchesTraceFilter(request, filter));
		if (requests.length) matched.push({ ...session, requests });
	}
	return matched;
}

export function partText(value: unknown, pretty = false): string {
	return typeof value === 'string' ? value : JSON.stringify(value, null, pretty ? 2 : undefined) ?? '—';
}

function messageParts(value: unknown, fallback: PartKind): TracePart[] {
	const item = fields(value);
	if (typeof value === 'string') return [{ kind: fallback, value }];
	const type = item.type;
	const call = item.functionCall ?? item.toolUse ?? item.function
		?? (type === 'function_call' || type === 'custom_tool_call' || type === 'tool_use' || type === 'toolCall' ? item : undefined);
	if (call) {
		const data = fields(call);
		return [{ kind: 'toolCall', value: data.arguments ?? data.args ?? data.input ?? data, name: string(data.name),
			id: string(item.call_id ?? item.id ?? data.toolUseId ?? data.id) }];
	}
	const result = item.functionResponse ?? item.toolResult
		?? (item.role === 'tool' || item.role === 'toolResult' || type === 'tool_result'
			|| type === 'function_call_output' || type === 'custom_tool_call_output' ? item : undefined);
	if (result) {
		const data = fields(result);
		const body = data.content ?? data.response ?? data.output ?? data;
		return [{ kind: 'toolResult', value: Array.isArray(body) && body.length === 1 ? fields(body[0]).text ?? body : body,
			name: string(data.name ?? data.toolName), id: string(data.toolUseId ?? data.tool_use_id ?? data.tool_call_id ?? data.toolCallId ?? data.call_id) }];
	}
	if (item.redacted || type === 'redacted_thinking') return [{ kind: fallback, value }];
	if (type === 'thinking' || type === 'reasoning' || item.thought === true || item.reasoningContent) {
		return [{ kind: 'thinking', value: item.thinking ?? item.text ?? item.summary ?? fields(item.reasoningContent).text ?? value }];
	}
	const role: PartKind = item.role === 'system' || item.role === 'developer' ? 'system'
		: item.role === 'user' ? 'user' : item.role === 'assistant' || item.role === 'model' ? 'assistant' : fallback;
	const content = item.content ?? item.parts;
	const history = item.reasoning_content ?? item.reasoning ?? item.reasoning_text;
	return [
		...(typeof history === 'string' && history ? [{ kind: 'thinking' as const, value: history }] : []),
		...(content == null ? item.text !== undefined ? [{ kind: role, value: item.text }]
			: item.tool_calls === undefined ? [{ kind: role, value }] : [] : list(content).flatMap(part => messageParts(part, role))),
		...list(item.tool_calls).flatMap(part => messageParts(part, 'toolCall')),
	];
}

export function requestInput(snapshot: ModelRequestSnapshot): TraceInput {
	let payload = snapshot.body;
	if (payload === undefined && snapshot.bodyText !== undefined) {
		try { payload = JSON.parse(snapshot.bodyText) as unknown; }
		catch { payload = snapshot.bodyText; }
	}
	const body = fields(payload);
	const ctx = fields(body.context);
	const config = fields(body.config);
	const system = body.system ?? body.instructions ?? ctx.systemPrompt ?? config.systemInstruction ?? body.systemInstruction;
	const tools = body.tools ?? ctx.tools ?? config.tools ?? fields(body.toolConfig).tools;
	const messages = body.messages ?? body.input ?? ctx.messages ?? body.contents ?? body.prompt;
	const input: TraceInput = {
		system: list(system).flatMap(part => messageParts(part, 'system')),
		tools: list(tools).flatMap(item => list(fields(item).functionDeclarations ?? item)).map(value => {
			const wrapper = fields(value);
			const definition = fields(wrapper.function ?? wrapper.toolSpec ?? value);
			return { kind: 'toolDefinition', name: string(definition.name ?? definition.type ?? wrapper.type),
				description: string(definition.description), value };
		}),
		messages: list(messages).flatMap(part => messageParts(part, 'user')),
	};
	const firstMessage = input.messages.findIndex(part => part.kind !== 'system');
	input.system.push(...input.messages.splice(0, firstMessage < 0 ? input.messages.length : firstMessage));
	if (!input.system.length && !input.tools.length && !input.messages.length) {
		const raw = payload ?? snapshot.bodyBase64;
		if (raw !== undefined) input.messages.push({ kind: 'raw', value: raw });
	}
	// Match tool names from the preceding assistant message when the protocol only sends a call ID in the result.
	const names = new Map<string, string>();
	for (const part of input.messages) {
		if (part.kind === 'toolCall' && part.id && part.name) names.set(part.id, part.name);
		if (part.kind === 'toolResult' && part.id && !part.name) part.name = names.get(part.id);
	}
	return input;
}

/** Only fold an identical prefix. A changed or shifted input remains visible even if some text has appeared before. */
export function addedInput(input: TraceInput, previous: TraceInput | undefined): TraceInput {
	const added = (current: TracePart[], old: TracePart[] | undefined) => {
		let index = 0;
		while (old && index < old.length && index < current.length && isDeepStrictEqual(old[index], current[index])) index++;
		return current.slice(index);
	};
	return { system: added(input.system, previous?.system), tools: added(input.tools, previous?.tools),
		messages: added(input.messages, previous?.messages) };
}

export function requestOutput(detail: TraceDetail): TracePart[] {
	const { message, batches, rawOutput } = detail;
	const raw = message?.rawAssistant ?? rawOutput;
	const content = fields(raw).content;
	const rawBlocks = Array.isArray(content) && content.length ? content : undefined;
	const blocks = new Map<string, { kind: PartKind; index: number; at: number; last: number; fragments: string[] }>();
	for (const batch of batches) {
		for (const delta of batch.deltas) {
			const kind = delta.kind === 'text' ? 'assistant' : delta.kind === 'tool-input' ? 'toolCall' : 'thinking';
			const key = kind + ':' + delta.contentIndex;
			const time = batch.at + delta.dt;
			const block = blocks.get(key) ?? { kind, index: delta.contentIndex, at: time, last: time, fragments: [] };
			block.last = Math.max(block.last, time);
			if (!rawBlocks) block.fragments.push(delta.text);
			blocks.set(key, block);
		}
	}
	if (rawBlocks) return rawBlocks.flatMap((value: unknown, index: number) => messageParts(value, 'assistant').map(part => {
		const block = blocks.get(part.kind + ':' + index);
		return block ? { ...part, at: block.at, durationMs: block.last - block.at } : part;
	}));
	let tool = 0;
	if (blocks.size) return [...blocks.values()].sort((a, b) => a.index - b.index).map(({ kind, fragments, at, last }) => {
		const call = kind === 'toolCall' ? message?.toolCalls?.[tool++] : undefined;
		return { kind, at, durationMs: last - at, value: fragments.join(''), ...(call && { name: call.name, id: call.id }) };
	});
	if (message) return [
		...list(message.thinkingBlocks).flatMap(part => messageParts(part, 'thinking')),
		...(message.content ? [{ kind: 'assistant' as const, value: message.content }] : []),
		...list(message.toolCalls).map(value => {
			const call = fields(value);
			return { kind: 'toolCall' as const, value: call.input ?? call.arguments ?? value, name: string(call.name), id: string(call.id) };
		}),
	];
	return rawOutput === undefined ? [] : [{ kind: 'raw', value: rawOutput }];
}
