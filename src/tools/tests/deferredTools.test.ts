import assert from 'node:assert/strict';
import test from 'node:test';
import { createToolRegistry } from '../index';
import { createToolExecutor } from '../executor';
import { conversationTools } from '../conversationTools';
import { deferredTools } from '../deferredTools';
import { skillTools } from '../skillTools';
import { createRunContext } from '../../orchestration/runContext';
import { createReadDelivery } from '../../runtime/readDelivery';
import type { App } from 'obsidian';
import type { ConversationToolAccess } from '../conversationTools';
import type { PreparedTool, ToolContext } from '../../types';

const app = { vault: { configDir: '.obsidian' } } as unknown as App;

function fixture(intent?: 'plan') {
	const asked: string[] = [];
	const access: ConversationToolAccess = {
		allows: (name) => !intent && name !== 'SendToMainConversation',
		prepare: (name): PreparedTool => name === 'DeleteConversation'
			? { approval: { title: '删除对话', target: '旧对话 · old', humanRequired: true, reason: '无法撤销。' },
				run: () => { asked.push('deleted'); return '已删除'; } }
			: { independent: true, run: () => JSON.stringify({ referenceOnly: true, conversations: [] }) },
	};
	const registry = createToolRegistry([conversationTools, skillTools, deferredTools()]);
	const executor = createToolExecutor(registry);
	const run = async () => {
		const ctx = await createRunContext({ id: 'run', createdAt: 0, updatedAt: 0, status: 'running',
			request: { conversationId: 'chat', instruction: '整理对话', refs: [], ...(intent && { intent }) } },
		{ cwd: process.cwd(), model: { providerId: 'p', model: 'm' }, signal: new AbortController().signal, observer: {} },
		'.obsidian', () => true, false, 'ask');
		// 场景过滤后的候选由上下文组装交付；这里按同一规则准备。
		const deferred = registry.all().filter((tool) => access.allows(tool.name) || tool.name === 'list_skills');
		return { ...ctx, app, conversationTools: access, deferredTools: intent ? [] : deferred,
			readDelivery: createReadDelivery() } as ToolContext;
	};
	return { registry, executor, run, asked };
}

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

void test('计划模式下对话工具既搜不到也调不了', async () => {
	const { executor, run, asked } = fixture('plan');
	const ctx = await run();
	const call = (name: string, input: unknown) => executor.execute({ id: 'c', name, input }, { ...ctx, approve: async () => true });
	const searched = await call('search_tools', { query: 'DeleteConversation' });
	assert.doesNotMatch(searched.content, /DeleteConversation/u);
	assert.equal((await call('call_tool', { name: 'DeleteConversation', arguments: { conversation_id: 'old' } })).isError, true);
	assert.deepEqual(asked, []);
});