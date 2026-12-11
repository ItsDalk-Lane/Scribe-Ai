import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { Message } from '../../types';
import { parseConversationEntry } from '../../orchestration/storage/taskStore';
import { omitProgressUpdate } from '../../orchestration/context/promptContext';
import { modelStreamEvent, replayPiReply, savePiReply } from '../piConversation';

const model = { providerId: 'google', model: 'gemini' };
const tool = { type: 'toolCall', id: 'first', name: 'Read', arguments: { file_path: 'a.md' }, thoughtSignature: 'call-sig' } as const;
const reply: AssistantMessage = {
	role: 'assistant', api: 'google-generative-ai', provider: model.providerId, model: model.model,
	content: [{ type: 'text', text: '', textSignature: 'text-sig' },
		{ type: 'thinking', thinking: '', thinkingSignature: 'opaque-sig', redacted: true }, tool,
		{ type: 'toolCall', id: 'second', name: 'Search', arguments: {}, argumentsError: 'invalid JSON', namespace: 'notes' }],
	timestamp: 123, durationMs: 20, stopReason: 'toolUse', rawStopReason: 'STOP', responseId: 'receipt',
	providerThinkingLevel: 'HIGH', responseModel: 'gemini-revision', endTurn: false,
	usage: { input: 4, output: 6, cacheRead: 2, cacheWrite: 0, totalTokens: 12, reasoning: 3, imageOutput: 1,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: true } },
};
const legacy = { role: 'assistant', content: '', rawAssistant: reply };

void test('主聊和子任务的旧回复都保留有序签名和服务商信息，新格式回传同一条助手消息', () => {
	const batch = { type: 'messages', taskId: 'task', messages: [legacy] };
	const entries = [batch, { type: 'subagent', agentId: 'child', record: { kind: 'run', entry: batch } },
		{ type: 'subagent', agentId: 'child', record: { kind: 'create', agent: { id: 'child', rootTaskId: 'task', name: '子任务', role: '助手', model },
			history: [legacy] } }];
	const saved = savePiReply(reply);
	for (const line of entries) {
		const entry = parseConversationEntry(JSON.stringify(line), 1);
		let messages: Message[] | undefined;
		if (entry.type === 'messages') messages = entry.messages;
		if (entry.type === 'subagent' && entry.record.kind === 'create') messages = entry.record.history;
		if (entry.type === 'subagent' && entry.record.kind === 'run' && entry.record.entry.type === 'messages') messages = entry.record.entry.messages;
		const record = messages?.[0]?.rawAssistant;
		assert.ok(record);
		assert.deepEqual(record, JSON.parse(JSON.stringify(saved)));
		const visible = omitProgressUpdate({ ...messages![0]!, progressUpdate: true });
		const thinking = visible.rawAssistant!.content[1];
		assert.ok(thinking?.type === 'thinking');
		thinking.durationMs = 17;
		assert.deepEqual(JSON.parse(JSON.stringify(replayPiReply(visible.rawAssistant!))), reply);
	}
	const malformed = { ...legacy, rawAssistant: { ...reply, content: [{ type: 'toolCall', id: 'x', name: 'Read', input: {} }] } };
	assert.throws(() => parseConversationEntry(JSON.stringify({ ...batch, messages: [malformed] }), 1));
	const future = { ...legacy, rawAssistant: { ...saved, version: 2 } };
	assert.throws(() => parseConversationEntry(JSON.stringify({ ...batch, messages: [future] }), 1));
});

void test('思考可见性到结束才确定时，只交付已公开的完整块；工具流事件不携带可变回复快照', () => {
	const partial = { ...reply, api: 'pi-messages', content: [{ type: 'thinking' as const, thinking: '可见摘要' }] };
	assert.equal(modelStreamEvent({ type: 'thinking_delta', contentIndex: 0, delta: '可见', partial }), undefined);
	assert.deepEqual(modelStreamEvent({ type: 'thinking_end', contentIndex: 0, content: '可见摘要', partial }),
		{ type: 'thinking_end', contentIndex: 0, content: '可见摘要' });
	assert.deepEqual(modelStreamEvent({ type: 'toolcall_end', contentIndex: 2, toolCall: tool, partial: reply }),
		{ type: 'toolcall_end', contentIndex: 2, call: { id: 'first', name: 'Read', input: { file_path: 'a.md' } } });
});
