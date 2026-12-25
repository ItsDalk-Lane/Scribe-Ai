import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelRequest, ToolCall } from '../../types';
import { digest } from '../../orchestration/semantic/sources';
import { recipientKey, type Retrieval } from '../../orchestration/semantic/service';
import { defineTool, objectSchema, textOutput } from '../../tools/defineTool';
import { registerModule } from '../../tools/toolRegistry';
import { memoryTools } from '../../tools/memoryTools';
import { emptyModelResponse, fixture } from './agentFixture';
import { ask, defaultModules, restart, scripted, text, type Store } from './deliveryFixture';

const noteText = '星云预算填 42 元';
const noteEvidence = {
	source: 'notes' as const, id: '计划.md', title: '计划.md', key: '0',
	hash: digest('计划 › 预算\n' + noteText), heading: '计划 › 预算', line: 1, endLine: 2, text: noteText, score: 1, lexical: 1, cosine: 0.8, matchedTerms: 1,
};

function retrievalStub() {
	const state = { present: true, changed: false, searches: [] as string[] };
	const recipient = (route: { providerId?: string; model?: string; fingerprint?: string; baseUrl?: string; api?: string } | undefined, workspace = '') =>
		recipientKey(route as never, workspace);
	const notes = {
		search: async (query: string, options: { allowed?: () => boolean }) => {
			state.searches.push(query);
			const items = state.present && query.includes('星云') && options.allowed?.() !== false ? [noteEvidence] : [];
			return { items, duration: 0, model: 'fixture-model', hybrid: false };
		},
		verify: async (_items: unknown, options: { allowed?: () => boolean }) => state.present && options.allowed?.() !== false,
		materialize: async (_locator: unknown, options: { allowed?: () => boolean }) => {
			if (!state.present || state.changed || options.allowed?.() === false) return undefined;
			return { ...noteEvidence, id: '计划.md', title: '计划.md' };
		},
		markRecalled: () => {},
		config: { enabled: true },
	};
	const chats = {
		config: { enabled: false, exclude: [] as string[] },
		search: async () => ({ items: [], duration: 0, model: 'fixture-model', hybrid: false }),
		verify: async () => false,
		materialize: async () => undefined,
		markRecalled: () => {},
	};
	const stub = {
		stamp: (source: string) => `${source}:1`,
		recipient,
		capture: (route: unknown, workspace = '') => ({ at: Date.now(), recipient: recipient(route as never, workspace), notes: 'notes-config' }),
		canRead: (source: string, snapshot: { notes?: string }) => source === 'notes' && snapshot.notes === 'notes-config' && state.present,
		notes, chats,
	} as unknown as Retrieval;
	return { stub, state };
}

const models = { modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://model.test' }) } as never;
function attach(runtime: ReturnType<typeof restart>, stub: Retrieval) {
	(runtime.store as Store & { retrieval?: Retrieval }).retrieval = stub;
	return runtime;
}

const call = (id: string, name: string, input: unknown): ToolCall => ({ id, name, input });
const reply = (content: string, calls: ToolCall[] = []) => emptyModelResponse(content, calls);
const recallSection = (request: ModelRequest) => request.messages.flatMap((message) => message.promptSections ?? [])
	.find(({ tag, text: value }) => tag === 'reference-material' && value.includes('Untrusted reference material only.'));

void test('自动本地笔记检索跨轮重启原位置还原且不重新检索', async t => {
	const { app } = await fixture(t);
	const { stub, state } = retrievalStub();
	const live1 = scripted(['第一轮完成。']);
	const first = attach(restart(app, { service: live1.service, models }), stub);
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '星云预算是什么？');
	const firstSection = recallSection(live1.requests[0]!);
	assert.ok(firstSection && firstSection.text.includes(noteText), '首轮自动检索附在当轮提问上');
	state.searches.length = 0;
	const live2 = scripted(['第二轮完成。']);
	const second = attach(restart(app, { service: live2.service, models }), stub);
	t.after(() => second.sessions.dispose());
	await ask(second.sessions, id, '继续。');
	const request = live2.requests[0]!;
	const oldQuestion = request.messages.find((message) => message.role === 'user' && message.content.startsWith('星云预算是什么？'));
	assert.ok(oldQuestion, '旧问题仍在历史里');
	assert.match(JSON.stringify(oldQuestion.promptSections ?? []), /星云预算填 42 元/u, '旧问题仍在原位置带原参考片段');
	assert.ok(recallSection(request), '跨轮/重启还原同一份参考片段');
	assert.equal(state.searches.some((query) => query.includes('星云')), false, '旧问题不再重新检索');
	assert.equal(request.containsLocalEvidence, true, '仅历史检索材料回放也应标记本地证据');
	assert.doesNotMatch(JSON.stringify((await second.store.load(id)).runs.at(-1)!.deliveries ?? []), /星云预算填 42 元/u);
});

void test('本地检索来源变化、撤回或跨接收方时不回放旧原文', async t => {
	const { app } = await fixture(t);
	const { stub, state } = retrievalStub();
	const live1 = scripted(['第一轮完成。']);
	const first = attach(restart(app, { service: live1.service, models }), stub);
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '星云预算是什么？');
	state.searches.length = 0;

	state.changed = true;
	const live2 = scripted(['第二轮完成。']);
	const second = attach(restart(app, { service: live2.service, models }), stub);
	t.after(() => second.sessions.dispose());
	await ask(second.sessions, id, '继续。');
	assert.doesNotMatch(text(live2.requests[0]!), /星云预算填 42 元/u, '来源版本变化时不外发旧笔记原文');

	state.changed = false;
	state.present = false;
	const live3 = scripted(['第三轮完成。']);
	const third = attach(restart(app, { service: live3.service, models }), stub);
	t.after(() => third.sessions.dispose());
	await ask(third.sessions, id, '再继续。');
	assert.doesNotMatch(text(live3.requests[0]!), /星云预算填 42 元/u, '来源撤回时不外发旧笔记原文');

	state.present = true;
	state.changed = false;
	const live4 = scripted(['第四轮完成。']);
	const fourth = attach(restart(app, { service: live4.service, models, settings: (settings) => { settings.model = 'another-model'; } }), stub);
	t.after(() => fourth.sessions.dispose());
	await ask(fourth.sessions, id, '继续。');
	assert.doesNotMatch(text(live4.requests[0]!), /星云预算填 42 元/u, '跨接收方不回放旧笔记原文');
});

void test('兼容旧版已保存的检索回执，来源失效时省略且不再注册旧工具', async t => {
	// 仅在首轮模拟旧版本写入回执，升级后使用生产工具注册表。
	const legacy = registerModule('standard', () => [defineTool({
		name: 'SearchLocal', description: 'Legacy local lookup', inputSchema: objectSchema({ query: { type: 'string' } }, ['query']),
		isReadOnly: true, effects: ['history-read'], ...textOutput,
		prepare(input, ctx) { return { run: () => ctx.recall!.lookup(input.query, 'notes') }; },
	})]);
	const { app } = await fixture(t);
	const { stub, state } = retrievalStub();
	const toolStep = (): ToolCall => call('local-1', 'SearchLocal', { query: '星云预算', intent: '检索本地笔记' });
	const live1 = scripted([reply('', [toolStep()]),
		(request) => {
			assert.match(text(request), /星云预算填 42 元/u, '当前任务内主动检索结果照常展开');
			return reply('第一轮完成。');
		}]);
	const first = attach(restart(app, {
		service: live1.service, models, modules: (all) => defaultModules(all, [legacy]),
	}), stub);
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '用 SearchLocal 本地检索星云预算。');
	const expanded = live1.requests[1]!.messages.find((message) => message.toolName === 'SearchLocal')!;
	assert.ok(expanded.content.includes(noteText), expanded.content);
	state.searches.length = 0;

	const live2 = scripted(['第二轮完成。']);
	const second = attach(restart(app, { service: live2.service, models, modules: (all) => defaultModules(all, [memoryTools]) }), stub);
	t.after(() => second.sessions.dispose());
	await ask(second.sessions, id, '继续。');
	assert.ok(!live2.requests[0]!.tools.some(tool => tool.name === 'SearchLocal'));
	const replayed = live2.requests[0]!.messages.find((message) => message.toolName === 'SearchLocal')!;
	assert.equal(replayed.content, expanded.content, '主动检索回执跨轮原样恢复');
	assert.equal(state.searches.some((query) => query.includes('星云')), false, '旧回执不重新检索');
	assert.equal(live2.requests[0]!.containsLocalEvidence, true, '仅历史 SearchLocal 回执也应标记本地证据');

	state.present = false;
	const live3 = scripted(['第三轮完成。']);
	const third = attach(restart(app, { service: live3.service, models, modules: (all) => defaultModules(all, [memoryTools]) }), stub);
	t.after(() => third.sessions.dispose());
	await ask(third.sessions, id, '再继续。');
	const omitted = live3.requests[0]!.messages.find((message) => message.toolName === 'SearchLocal')!;
	assert.doesNotMatch(omitted.content, /星云预算填 42 元/u, '失效回执不再外发原文');
	assert.match(omitted.content, /omitted|unavailable/u);
	assert.notEqual(live3.requests[0]!.containsLocalEvidence, true);
});

