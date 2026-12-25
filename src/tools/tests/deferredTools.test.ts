import assert from 'node:assert/strict';
import test from 'node:test';
import { createToolRegistry } from '../index';
import { createToolExecutor } from '../executor';
import { conversationTools } from '../conversationTools';
import { memoryTools } from '../memoryTools';
import { deferredTools } from '../deferredTools';
import { skillTools } from '../skillTools';
import { createRunContext } from '../../orchestration/runContext';
import { createReadDelivery } from '../../runtime/readDelivery';
import type { App } from 'obsidian';
import type { ConversationToolAccess } from '../conversationTools';
import type { ToolContext } from '../../types';

const app = { vault: { configDir: 'fixture-vault-config' } } as unknown as App;

function fixture(intent?: 'plan') {
	const asked: string[] = [];
	const access: ConversationToolAccess = {
		allows: (name) => !intent && name !== 'SendToMainConversation',
		prepare: (...[name]) => name === 'DeleteConversation'
			? { approval: { title: '删除对话', target: '旧对话 · old', humanRequired: true, reason: '无法撤销。' },
				run: () => { asked.push('deleted'); return '已删除'; } }
			: { independent: true, run: () => JSON.stringify({ referenceOnly: true, conversations: [] }) },
	};
	const registry = createToolRegistry([conversationTools, skillTools, memoryTools, deferredTools(() => registry.all())]);
	const executor = createToolExecutor(registry);
	const run = async () => {
		const ctx = await createRunContext({ id: 'run', createdAt: 0, updatedAt: 0, status: 'running',
			request: { conversationId: 'chat', instruction: '整理对话', refs: [], ...(intent && { intent }) } },
		{ cwd: process.cwd(), model: { providerId: 'p', model: 'm' }, signal: new AbortController().signal, observer: {} },
		app.vault.configDir, () => true, false, 'ask');
		return { ...ctx, app, conversationTools: access, readDelivery: createReadDelivery() } as ToolContext;
	};
	return { registry, executor, run, asked };
}

void test('按历史原话发现工具时优先返回已获准的记忆查询，不把会话管理当作跨会话检索', async () => {
	const { executor, run } = fixture();
	const ctx = await run();
	const lookup = async (query: string) => {
		const result = await executor.execute({ id: 'find', name: 'search_tools', input: { query } }, ctx);
		return (JSON.parse(result.content) as { tools: { name: string; direct?: boolean }[] }).tools;
	};
	const phrase = '搜索会话历史 memory history';
	assert.ok(!(await lookup(phrase)).some(tool => tool.name === 'SearchMemory'));
	ctx.memoryV2Access = { query: true, write: false, deep: true, entry: 'agent', userTexts: [], steeringTexts: [] };
	for (const query of [phrase, '历史 原话 回忆 回忆', 'deep recall across chats']) {
		assert.deepEqual((await lookup(query))[0], { name: 'SearchMemory', direct: true });
	}
	assert.ok(!(await lookup('当前会话原话')).some(tool => tool.name === 'SearchMemory'));
	assert.equal((await lookup('列出最近会话'))[0]?.name, 'ListConversations');
	ctx.memoryV2Access.query = false;
	assert.ok(!(await lookup(phrase)).some(tool => tool.name === 'SearchMemory'));
});

void test('英文工具说明不会替换技能写入的中文审批文案', async () => {
	const { registry, run } = fixture();
	const ctx = await run();
	const skillRun = { canUse: (name: string): boolean => name === 'propose_skill' || name === 'install_skill' } as ToolContext['skillRun'];
	const permissions = { ...ctx.permissions, executionMode: undefined };
	for (const [name, input, target] of [
		['propose_skill', { content: '草稿' }, /^Let the user inspect, edit and save the complete SKILL\.md draft/u],
		['install_skill', { source: 'example' }, /^Preview a package from the official curated list/u],
	] as const) {
		const tool = registry.find(name)!;
		assert.equal(tool.isReadOnly, false);
		const { approval } = await tool.prepare(input, { ...ctx, skillRun, permissions });
		assert.equal(approval?.title, 'Review skill');
		assert.match(approval.target, target);
	}
});

void test('延迟通道按真实工具执行审批与场景过滤', async () => {
	const { registry, executor, run, asked } = fixture();
	const ctx = await run();
	const call = (name: string, input: unknown, approve?: ToolContext['approve']) =>
		executor.execute({ id: 'c', name, input }, { ...ctx, approve });

	// 常驻集合里没有对话工具，只有通道。
	assert.equal(registry.find('ListConversations') !== undefined, true);
	const found = JSON.parse((await call('search_tools', { query: 'ListConversations' })).content) as { tools: { name: string }[] };
	assert.ok(found.tools.some(({ name }) => name === 'ListConversations'));

	const listed = await call('call_tool', { name: 'ListConversations', arguments: {} });
	assert.equal(listed.isError, false, listed.content);
	assert.equal(listed.execution?.readOnly, true);

	// 破坏性工具经通道调用时仍要人工确认，拒绝则不执行。
	const denied = await call('call_tool', { name: 'DeleteConversation', arguments: { conversation_id: 'old' } }, async (approval) => {
		assert.equal(approval.humanRequired, true);
		assert.equal(approval.title, '删除对话');
		return false;
	});
	assert.equal(denied.isError, true);
	assert.deepEqual(asked, []);
	const allowed = await call('call_tool', { name: 'DeleteConversation', arguments: { conversation_id: 'old' } }, async () => true);
	assert.equal(allowed.isError, false, allowed.content);
	assert.deepEqual(asked, ['deleted']);

	// 未提供或不在候选里的工具调不动。
	assert.equal((await call('call_tool', { name: 'Write', arguments: {} })).isError, true);
});

void test('工具搜索兼容旧版空查询和分页参数，执行时重新筛选授权范围', async () => {
	const { executor, registry, run } = fixture();
	const ctx = await run();
	const search = (input: unknown) => executor.execute({ id: 'find', name: 'search_tools', input }, ctx);
	const first = await search({ query: '', offset: 0 });
	assert.equal(first.isError, false, first.content);
	assert.match(first.content, /"tools":\[\{/u);
	for (const input of [{}, { query: null }, { query: false, offset: '1' }, { query: '  ', offset: -1, extra: true },
		{ offset: 1.2 }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { i: '列出工具' }]) {
		assert.equal((await search(input)).content, first.content);
	}
	for (const input of [null, [], 'query', { query: 'x'.repeat(513) }]) assert.equal((await search(input)).isError, true);
	const normalized = await search({ query: '  ListConversations  ', intent: '查找' });
	assert.match(normalized.content, /ListConversations/u);
	const tool = registry.find('search_tools')!;
	const canCall = ctx.permissions.canCallTool.bind(ctx.permissions);
	let visible = true;
	ctx.permissions.canCallTool = candidate => canCall(candidate) && (visible || candidate.name !== 'ListConversations');
	const prepared = await tool.prepare({ query: 'listconversations' }, ctx);
	visible = false;
	const result = await prepared.run();
	assert.ok(typeof result === 'string');
	assert.doesNotMatch(result, /ListConversations/u);
	visible = true;
	assert.equal((await search({ query: 'listconversations' })).content, normalized.content);
});

void test('计划模式下对话工具既搜不到也调不了', async () => {
	const { executor, run, asked } = fixture('plan');
	const ctx = await run();
	const call = (name: string, input: unknown) => executor.execute({ id: 'c', name, input }, { ...ctx, approve: async () => true });
	const searched = await call('search_tools', { query: 'DeleteConversation' });
	assert.doesNotMatch(searched.content, /DeleteConversation/u);
	assert.equal((await call('call_tool', { name: 'DeleteConversation', arguments: { conversation_id: 'old' } })).isError, true);
	assert.deepEqual(asked, []);
});

void test('调用通道必须经过宿主并保留真实工具、审批身份与编辑内容，目标独立处理旧参数', async () => {
	const { registry, run, executor } = fixture();
	const ctx = await run();
	const channel = registry.find('call_tool')!;
	const received: unknown[] = [];
	ctx.conversationTools = {
		allows: () => true,
		prepare(...[name, args]) {
			received.push([name, args]);
			return { approval: { title: '审阅', target: name, editableNote: true }, approvalIdentity: 'bound', run: edited => edited ?? 'original' };
		},
	};
	const update = { name: 'UpdateConversation', arguments: { title: 'title', archived: undefined, i: 'x' } };
	await assert.rejects(async () => channel.prepare({ name: update.name, arguments: { title: 'title' } }, ctx), /executor/u);
	const result = await executor.execute({ id: 'update', name: 'call_tool', input: update }, {
		...ctx, approve: async (preview, identity) => {
			assert.equal(preview.target, 'UpdateConversation');
			assert.equal(identity, 'bound');
			return { allow: true, editedContent: 'edited' };
		},
	});
	assert.equal(result.content, 'edited');
	assert.deepEqual(received, [['UpdateConversation', { title: 'title' }]]);
	for (const args of [undefined, null, { cursor: undefined }]) {
		const input = { name: 'ListConversations', arguments: args };
		const result = await executor.execute({ id: 'list', name: 'call_tool', input }, { ...ctx, approve: async () => true });
		assert.equal(result.isError, false, result.content);
		assert.deepEqual(received.at(-1), ['ListConversations', {}]);
	}
	for (const args of [[], false, { other: undefined }, { cursor: false }]) {
		const invalid = await executor.execute({ id: 'bad', name: 'call_tool', input: { name: 'ListConversations', arguments: args } }, ctx);
		assert.equal(invalid.isError, true);
		assert.match(invalid.content, /arguments/u);
	}
	assert.equal(received.length, 4);
});
