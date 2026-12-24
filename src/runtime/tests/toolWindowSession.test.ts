import assert from 'node:assert/strict';
import test from 'node:test';
import { createToolRegistry } from '../../tools';
import { deferredSearchName, deferredTools } from '../../tools/deferredTools';
import { createToolExecutor } from '../../tools/executor';
import type { ModelRequest, ModelResponse, ModelStream, ToolDefinition, ToolLayer } from '../../types';
import { emptyModelResponse, fakeStream, fixture, sessionsFor } from './agentFixture';

const extra: ToolDefinition = {
	name: 'ExtraLookup',
	description: 'Lookup a fixture value.',
	inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
	isReadOnly: true, effects: [], prepare: () => ({ run: () => 'fixture-value' }),
};

function model(respond: (request: ModelRequest) => ModelResponse) {
	return {
		stream(request: ModelRequest): ModelStream {
			const response = Promise.resolve().then(async () => {
				await request.beforeSend?.('https://model.test/chat');
				return respond(request);
			});
			return {
				async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
				result: () => response,
				cancel() {},
			};
		},
	};
}

void test('无 MCP 管理器的普通会话也跨用户轮复用工具声明窗口', async t => {
	const { app } = await fixture(t);
	const requests: ModelRequest[] = [];
	let step = 0;
	const sessions = sessionsFor(app, model((request) => {
		requests.push(request);
		switch (++step) {
			case 1:
				return emptyModelResponse('', [{ id: 'find', name: deferredSearchName, input: { query: 'ExtraLookup' } }]);
			case 2:
				assert.ok(request.tools.some(({ name }) => name === 'ExtraLookup'));
				return emptyModelResponse('', [{ id: 'use', name: 'ExtraLookup', input: { key: 'a' } }]);
			case 3:
				assert.match(request.messages.find(({ toolCallId }) => toolCallId === 'use')?.content ?? '', /fixture-value/u);
				return emptyModelResponse('第一轮完成。');
			case 4:
				// 下一用户轮不再检索，但沿用上一轮追加的声明。
				assert.ok(request.tools.some(({ name }) => name === 'ExtraLookup'));
				assert.match(request.messages.map(({ content }) => content).join('\n'), /第一轮完成/u);
				return emptyModelResponse('第二轮完成。');
			default:
				throw new Error('unexpected model turn');
		}
	}), (() => {
		let registry!: ReturnType<typeof createToolRegistry>;
		registry = createToolRegistry([() => [extra], deferredTools(() => registry.all())]);
		const executor = createToolExecutor(registry);
		return { registry, executor } as unknown as ToolLayer;
	})(), undefined, undefined, undefined);
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const first = await sessions.submit({ conversationId, instruction: '整理资料。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	const second = await sessions.submit({ conversationId, instruction: '继续整理资料。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	assert.equal(requests.length, 4);
	assert.equal(new Set(requests.map(({ system }) => system)).size, 1, '普通续轮保持相同系统模板');
});