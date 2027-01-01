import { MEMORY_DETAIL_RETRY_HINT, MEMORY_QUERY_STOP_HINT, MEMORY_SOURCE_STOP_HINT } from '../memoryV2/prompt';
import { isMemoryToolCall, sanitizeMessageMemoryArgs } from '../memoryV2/sanitize';
import type { Message, TaskRequest } from '../../types';
import type { PromptSection } from './promptXml';

// 只看当前任务最后几个独立批次的实际投影。校验调用配对，不读取用户资料或把历史参数放回请求。
export function memoryRetryHint(current: readonly Message[], sent: readonly Message[], unverified: string): string | undefined {
	function attempt(index: number) {
		const reply = sent.at(index);
		const previous = sent.at(index - 1);
		const call = previous?.toolCalls?.[0];
		if (reply?.role !== 'tool' || reply.toolName !== 'SearchMemory' || previous?.role !== 'assistant'
			|| previous.toolCalls?.length !== 1 || call?.name !== 'SearchMemory' || reply.toolCallId !== call.id
			|| current.at(index)?.role !== 'tool' || current.at(index)?.toolCallId !== call.id
			|| current.at(index - 1)?.role !== 'assistant' || current.at(index - 1)?.toolCalls?.[0]?.id !== call.id) return;
		return {
			missing: reply.isError && reply.content === unverified,
			mode: (call.input as { mode?: unknown } | undefined)?.mode ?? 'fast',
			reply,
		};
	}
	const last = attempt(-1);
	if (!last?.missing) return;
	const prior = attempt(-3);
	if (prior?.missing) return MEMORY_QUERY_STOP_HINT;
	if (!prior || last.mode !== prior.mode) return;
	// 只有上一份有效详情明确提供下一段时才提醒一次。不提取、补写或重送任何编号。
	if (last.mode === 'detail' && !prior.reply.isError) {
		try {
			const page = JSON.parse(prior.reply.content) as { status?: unknown; truncated?: unknown; detail?: unknown };
			if (page.status === 'ok' && page.truncated === true && typeof page.detail === 'string'
				&& /\n下一段参数 \{"mode":"detail","id":"W_[a-f0-9]{24}"(?:,"limit":\d+)?\}$/u.test(page.detail)) {
				return MEMORY_DETAIL_RETRY_HINT;
			}
		} catch { /* 不能确认仍有下一段。 */ }
		return;
	}
	// 同一种查询夹着一次成功也可能陷入重复。换方式查证或快搜没有匹配时继续允许补查。
	const earlier = attempt(-5);
	if (!earlier?.missing || earlier.mode !== last.mode) return;
	if (last.mode === 'source') return MEMORY_SOURCE_STOP_HINT;
	if (last.mode === 'fast') {
		try {
			const result = JSON.parse(prior.reply.content) as { status?: unknown };
			if (result.status === 'ok') return MEMORY_QUERY_STOP_HINT;
		} catch { /* 不根据破损或裁剪后的回执推断检索成功。 */ }
	}
	return undefined;
}

/** 只读识别两代自动投递。旧召回还可能嵌在 system-reminder 内，不能只按顶层标签过滤。 */
export function automaticMemorySection(section: PromptSection): boolean {
	return section.tag === 'memory-index' || section.tag === 'resident_memory' || section.tag === 'recalled_memory'
		|| section.nested?.some(item => item.tag === 'memories') === true;
}

export function withoutAutomaticMemory(message: Message): Message | undefined {
	if (!message.residentMemory && !message.promptSections?.some(automaticMemorySection)) return message;
	const sections = message.promptSections?.filter(section => !automaticMemorySection(section));
	// 旧请求的独立常驻消息可能只保留正文和标记，不能把正文变成普通历史。
	if (!sections?.length && (!message.content || (message.residentMemory && !message.taskPrompt))) return undefined;
	const { promptSections: _sections, residentMemory: _resident, ...rest } = message;
	return sections?.length ? { ...rest, promptSections: sections } : rest;
}

export function historicalMemoryReceipt(message: Message): boolean {
	return message.role === 'tool' && (Boolean(message.memoryV2Receipt)
		|| message.content.startsWith('<!--scribe-memory-v2:') || message.content.startsWith('<!--scribe-memory-recall:')
		|| Boolean(message.toolName && message.toolName !== 'call_tool' && isMemoryToolCall({ name: message.toolName })));
}

type MemoryPair = {
	name: string;
	tool: 'SearchMemory' | 'WriteMemory';
	direct: boolean;
};

/** 按消息顺序匹配，防止后续批次重用编号时改变早先回执。不能仅信旧记录上可选的工具名。 */
export function memoryReceiptPairs(messages: readonly Message[]) {
	const calls = new Map<string, { name: string; input?: unknown }>();
	const pairs = new Map<Message, MemoryPair>();
	for (const message of messages) {
		if (message.role === 'assistant') {
			for (const call of message.toolCalls ?? []) calls.set(call.id, call);
			for (const block of message.rawAssistant?.content ?? []) {
				if (block.type === 'toolCall' && (!calls.has(block.id) || isMemoryToolCall(block))) calls.set(block.id, block);
			}
		}
		if (message.role !== 'tool') continue;
		const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
		const name = message.toolName ?? '';
		const fromCall = call && isMemoryToolCall(call);
		if (!fromCall && !historicalMemoryReceipt(message)) continue;
		const input = call?.input as { name?: unknown } | undefined;
		const target = call?.name === 'call_tool' ? input?.name : call?.name;
		const write = /^(writememory|memory(save|write))$/iu.test(typeof target === 'string' ? target : name)
			|| message.memoryV2Receipt?.tool === 'WriteMemory' || message.content.startsWith('<!--scribe-memory-v2:w:');
		const tool = write ? 'WriteMemory' : 'SearchMemory';
		pairs.set(message, { name: call?.name || name || tool, tool, direct: name === tool && (!call || call.name === tool) });
	}
	return pairs;
}

// 分叉、侧聊和委派只继承普通可见信息。一个投影器只服务同一条消息序列，
// 以便处理工具名缺失或间接调用的回执，同时保留同批普通工具的合法配对。
export function inheritedMemoryFilter() {
	const hidden = new Set<string>();
	return (message: Message): Message | undefined => {
		const visible = withoutAutomaticMemory(message);
		if (!visible || historicalMemoryReceipt(visible)) return undefined;
		if (visible.role === 'tool' && visible.toolCallId && hidden.has(visible.toolCallId)) return undefined;
		const result = { ...sanitizeMessageMemoryArgs(visible) };
		delete result.memoryGrant;
		delete result.memoryV2Grant;
		delete result.memoryV2Receipt;
		if (result.auditPromptSections) result.auditPromptSections = result.auditPromptSections.filter(section => !automaticMemorySection(section));
		if (result.role === 'assistant' && result.toolCalls) {
			const calls = result.toolCalls.filter(call => {
				if (!isMemoryToolCall(call) && !call.name.startsWith('Memory')) { hidden.delete(call.id); return true; }
				hidden.add(call.id);
				return false;
			});
			if (calls.length !== result.toolCalls.length) {
				delete result.rawAssistant;
				// 保留混合签名批次的来源标记，跨分叉落盘后仍能识别剩下的普通调用。
				if (result.historicalSignedMemoryBatch) result.signedMemoryBatch = true;
				delete result.historicalSignedMemoryBatch;
				if (calls.length) result.toolCalls = calls;
				else {
					delete result.signedMemoryBatch;
					delete result.toolCalls;
					if (!result.content) return undefined;
				}
			}
		}
		return result;
	};
}

export function inheritedMessages(messages: Message[]): Message[] {
	const filter = inheritedMemoryFilter();
	return messages.flatMap(message => filter(message) ?? []);
}

export function detachInheritedGrant(request: TaskRequest) {
	if (request.memoryGrant?.allowed === false || request.memoryV2Grant?.revokedAt !== undefined ||
		request.memoryV2Grant?.purposes.read?.decision === 'denied' || request.memoryV2Grant?.purposes['auto-extract']?.decision === 'denied') {
		request.memoryV2Disabled = true;
	}
	delete request.memoryGrant;
	delete request.memoryV2Grant;
}
