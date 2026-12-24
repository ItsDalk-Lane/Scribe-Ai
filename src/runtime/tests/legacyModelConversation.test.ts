import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createModelService } from '../../communication/providers';
import { decodedLines } from '../../orchestration/storage/sharedContent';
import type { ConversationEntry } from '../../types';
import { readTools } from '../../tools/readTools';
import { fixture, sessionsFor } from './agentFixture';

void test('旧会话恢复后按原 ID 回传工具结果，执行新工具，再从混合格式日志重开', async t => {
	const { app, cwd } = await fixture(t);
	const conversationId = 'legacy-tools';
	const taskId = 'old-run';
	const model = { providerId: 'test-model-service', model: 'test-model' };
	const oldCall = { id: 'old_call', name: 'Read', input: { file_path: 'old.md', intent: '核对旧资料' } };
	const oldRecords = [
		{ type: 'start', model, task: { id: taskId, status: 'pending', createdAt: 1, updatedAt: 1,
			request: { conversationId, instruction: '继续读取 new.md。', refs: [] } } },
		{ type: 'messages', taskId, messages: [
			{ role: 'user', content: '继续读取 new.md。' },
			{ role: 'assistant', content: '', toolCalls: [oldCall], rawAssistant: {
				role: 'assistant', api: 'openai-completions', provider: model.providerId, model: model.model,
				content: [{ type: 'toolCall', id: oldCall.id, name: oldCall.name, arguments: oldCall.input }],
				usage: { input: 10, output: 2, totalTokens: 12, cacheRead: 0, cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1, stopReason: 'toolUse',
			} },
			{ role: 'tool', toolName: 'Read', toolCallId: oldCall.id, content: '原会话已完成的读取' },
		], step: { phase: 'model', turn: 1 } },
	];
	const directory = join(cwd, 'transcripts');
	await mkdir(directory);
	const file = join(directory, conversationId + '.jsonl');
	const prefix = oldRecords.map(entry => JSON.stringify(entry) + '\n').join('');
	await writeFile(file, prefix);
	await writeFile(join(cwd, 'new.md'), '新资料 293');
	type WireMessage = { role: string; content?: string; tool_call_id?: string;
		tool_calls?: { id: string; function: { name: string; arguments: string } }[] };
	const requests: WireMessage[][] = [];
	const service = createModelService({
		read: async () => ({ type: 'api_key', key: 'fixture' }), readSecret: async () => undefined,
		list: async () => [], modify: async () => undefined, delete: async () => {},
	}, { configure() {}, logs: () => [], fetch: async (input, init) => {
		const { messages } = await new Request(input, init).json() as { messages: WireMessage[] };
		requests.push(messages);
		const choice = requests.length === 1 ? { delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'next_call', type: 'function',
			function: { name: 'Read', arguments: '{"file_path":"new.md","intent":"核对新资料"}' } }] }, finish_reason: 'tool_calls' }
			: { delta: { role: 'assistant', content: '读取完成。' }, finish_reason: 'stop' };
		const chunk = { id: 'reply', model: model.model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, ...choice }] };
		return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
	} }, { customProviders: () => [{ id: model.providerId, label: '测试', baseUrl: 'http://127.0.0.1:1/v1',
		protocol: 'openai-completions', models: [model.model] }] });
	const sessions = sessionsFor(app, service, [readTools]);
	t.after(() => sessions.dispose());
	const executed: string[] = [];
	const result = await sessions.resume(conversationId, taskId, { onEvent(event) {
		if (event.type === 'tool-start') executed.push(event.call.id);
	} }).result;
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual(executed, ['next_call']);
	assert.equal(requests.length, 2);
	const sentCall = requests[0]?.flatMap(m => m.tool_calls ?? []).find(call => call.id === oldCall.id);
	assert.equal(sentCall?.function.name, oldCall.name);
	assert.deepEqual(JSON.parse(sentCall.function.arguments), oldCall.input);
	assert.match(requests[0]?.find(m => m.tool_call_id === oldCall.id)?.content ?? '', /原会话已完成的读取/u);
	assert.match(requests[1]?.find(m => m.tool_call_id === 'next_call')?.content ?? '', /新资料 293/u);
	const disk = await readFile(file, 'utf8');
	assert.ok(disk.startsWith(prefix));
	const records: ConversationEntry[] = [];
	for await (const line of decodedLines(Buffer.from(disk))) records.push(JSON.parse(line) as ConversationEntry);
	assert.deepEqual(records.slice(0, oldRecords.length), oldRecords);
	const newCalls = records.slice(oldRecords.length).flatMap(entry =>
		entry.type === 'messages' ? entry.messages.flatMap(m => m.rawAssistant ? [m.rawAssistant] : []) : []);
	assert.ok(newCalls.some(raw => raw.version === 1 && raw.stopReason === 'tool-calls' && raw.protocol === 'openai-completions'
		&& raw.content.some(block => block.type === 'toolCall' && block.id === 'next_call' && block.input.file_path === 'new.md' && !('arguments' in block))));
	const reopened = await sessions.openConversation(conversationId);
	assert.deepEqual(reopened?.runs[0]?.state.pendingCalls, []);
	assert.equal(reopened?.runs[0]?.state.messages.at(-1)?.content, '读取完成。');
});
