import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { AssistantBlock, AssistantRecord, ModelStreamEvent, StopReason } from '../modelConversation';
import { promptText } from '../orchestration/context/promptXml';
import { isSensitiveStreamToolName } from '../orchestration/memoryV2/sanitize';

type PiBlock = AssistantMessage['content'][number];

function savedBlock(block: PiBlock): AssistantBlock {
	switch (block.type) {
		case 'text': return { type: 'text', text: block.text, textSignature: block.textSignature };
		case 'thinking': return { type: 'thinking', thinking: block.thinking, thinkingSignature: block.thinkingSignature, redacted: block.redacted };
		case 'toolCall': return { type: 'toolCall', id: block.id, name: block.name, input: block.arguments,
			thoughtSignature: block.thoughtSignature, namespace: block.namespace, argumentsError: block.argumentsError };
	}
}

export function savePiReply(message: AssistantMessage): AssistantRecord {
	const { input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, imageOutput, totalTokens, cost } = message.usage;
	return {
		version: 1, protocol: message.api, provider: message.provider, model: message.model,
		content: message.content.map(savedBlock), stopReason: savedStopReason(message.stopReason),
		usage: { input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, imageOutput, totalTokens,
			cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite,
				total: cost.total, totalFromProvider: cost.totalFromProvider } },
		timestamp: message.timestamp, durationMs: message.durationMs, responseId: message.responseId,
		responseModel: message.responseModel, providerThinkingLevel: message.providerThinkingLevel,
		thinkingLevel: message.thinkingLevel, rawStopReason: message.rawStopReason, endTurn: message.endTurn,
		errorMessage: message.errorMessage, diagnostics: message.diagnostics, deferred: message.deferred,
	};
}

/** 旧会话曾直接保存 pi 回复，并在思考块上附加本地耗时。保留旧字段，交给存储层校验新记录。 */
export function upgradeLegacyPiReply(old: Record<string, unknown>): unknown {
	if (old.version !== undefined || old.role !== 'assistant' || typeof old.api !== 'string' || !Array.isArray(old.content)) return old;
	const { role: _role, api, stopReason, content, ...metadata } = old;
	return { ...metadata, version: 1, protocol: api,
		stopReason: stopReason === 'stop' || stopReason === 'length' || stopReason === 'toolUse' ? modelStopReason(stopReason) : stopReason,
		content: content.map((block: unknown) => {
			if (!block || typeof block !== 'object' || !('type' in block) || block.type !== 'toolCall') return block;
			if (!('arguments' in block)) return undefined;
			const { arguments: input, ...call } = block;
			return { ...call, input };
		}),
	};
}

export function replayPiReply(record: AssistantRecord): AssistantMessage {
	const { version: _version, protocol, content, ...metadata } = record;
	const stopReason = record.stopReason === 'end' ? 'stop' : record.stopReason === 'limit' ? 'length'
		: record.stopReason === 'tool-calls' ? 'toolUse' : record.stopReason;
	return { ...metadata, role: 'assistant', api: protocol, stopReason, content: content.map((block): PiBlock => {
		if (block.type === 'text' && !block.textSignature) return { ...block, text: promptText({ role: 'assistant', content: block.text }) };
		if (block.type === 'toolCall') {
			const { input, ...call } = block;
			return { ...call, arguments: input };
		}
		if (block.type !== 'thinking') return block;
		const { durationMs: _duration, ...thinking } = block;
		return thinking;
	}) };
}

function savedStopReason(reason: AssistantMessage['stopReason']): AssistantRecord['stopReason'] {
	if (reason === 'stop' || reason === 'toolUse' || reason === 'length') return modelStopReason(reason);
	return reason;
}

export function modelStopReason(reason: AssistantMessage['stopReason']): StopReason {
	return reason === 'toolUse' ? 'tool-calls' : reason === 'length' ? 'limit' : 'end';
}

export function modelStreamEvent(event: AssistantMessageEvent): ModelStreamEvent | undefined {
	switch (event.type) {
		case 'start': return { type: 'start' };
		case 'done': return { type: 'done', reason: modelStopReason(event.reason), rawStopReason: event.reason };
		case 'error': return { type: 'error', reason: event.reason, reply: savePiReply(event.error) };
		case 'thinking_start':
		case 'thinking_delta':
		case 'thinking_end': {
			const block = event.partial.content[event.contentIndex];
			if (block?.type === 'thinking' && block.redacted) return;
			// 此协议直到块结束才决定能否公开，完整可见文本由 thinking_end 交付。
			if (event.type === 'thinking_delta' && event.partial.api === 'pi-messages') return;
			if (event.type === 'thinking_delta') return { type: event.type, contentIndex: event.contentIndex, delta: event.delta };
			if (event.type === 'thinking_end') return { type: event.type, contentIndex: event.contentIndex, content: event.content };
			return { type: event.type, contentIndex: event.contentIndex };
		}
		case 'text_start':
		case 'toolcall_start': return { type: event.type, contentIndex: event.contentIndex };
		case 'text_delta': return { type: event.type, contentIndex: event.contentIndex, delta: event.delta };
		case 'toolcall_delta': {
			// 记忆工具（含旧式名）与 call_tool 通道的原始参数分片须待块结束统一脱敏后才落盘，避免在流日志中残留敏感正文。
			const block = event.partial.content[event.contentIndex];
			if (block?.type !== 'toolCall' || !block.name || isSensitiveStreamToolName(block.name)) return;
			return { type: event.type, contentIndex: event.contentIndex, delta: event.delta };
		}
		case 'text_end': return { type: event.type, contentIndex: event.contentIndex, content: event.content };
		case 'toolcall_end': return { type: event.type, contentIndex: event.contentIndex,
			call: { id: event.toolCall.id, name: event.toolCall.name, input: event.toolCall.arguments } };
	}
}
