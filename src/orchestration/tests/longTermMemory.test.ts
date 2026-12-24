import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../../types';
import { historicalMessages } from '../context/conversationHistory';
import { promptText } from '../context/promptXml';

void test('history omits saved memory proposals while retaining results of unrelated calls from the same batch', () => {
	const messages: Message[] = [
		{ role: 'assistant', content: '已核对资料。', toolCalls: [
			{ id: 'same', name: 'MemorySave', input: { topic: 'preference', summary: '偏好', content: '记忆专用正文' } },
			{ id: 'read', name: 'Read', input: { file_path: 'evidence.md' } },
		] },
		{ role: 'tool', toolName: 'MemorySave', toolCallId: 'same', content: '已保存主题：preference' },
		{ role: 'tool', toolName: 'Read', toolCallId: 'read', content: '可独立使用的证据' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'same', name: 'Read', input: { file_path: 'later.md' } }] },
		{ role: 'tool', toolName: 'Read', toolCallId: 'same', content: '后续另一批结果' },
	];
	const replay = historicalMessages(messages);
	assert.equal(replay.length, messages.length);
	assert.doesNotMatch(JSON.stringify(replay), /记忆专用正文|已保存主题/u);
	assert.match(replay.map(promptText).join('\n'), /已核对资料[\s\S]*可独立使用的证据/u);
	assert.deepEqual(replay.slice(-2), messages.slice(-2));
	assert.match(JSON.stringify(messages), /记忆专用正文/u);
});
