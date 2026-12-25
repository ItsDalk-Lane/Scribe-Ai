import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { MemoryV2SearchResult, MemoryV2ToolCard } from '../toolTypes';
import { makeService, ownerContext, tempVault, seedConversation, startEntry, messagesEntry, finishEntry } from './fixtures';

const main = { providerId: 'main', model: 'a', protocol: 'openai-completions', baseUrl: 'https://main.example/v1', fingerprint: 'main-fp' };
const deep = { providerId: 'deep', model: 'b', protocol: 'anthropic-messages', baseUrl: 'https://deep.example/v1', fingerprint: 'deep-fp' };
const instruction = '星河的定稿日期是周三。';
const answer = '收到，我会提前一天交付。';
const query = '星河';

async function setup(t: TestContext, now = Date.now) {
	const vault = await tempVault(t);
	const { store } = await seedConversation(vault, { id: 'old', taskId: 'prior', instruction,
		messages: [{ role: 'user', content: instruction }, { role: 'assistant', content: answer }] });
	await seedConversation(vault, { id: 'now', taskId: 'other', instruction: '星河当前会话不应出现' });
	await seedConversation(vault, { id: 'other', taskId: 'foreign', instruction: '星河其他工作区不应出现',
		extra: { workspace: { mode: 'directory', path: vault + '/foreign', device: 'elsewhere' } } });
	let allowed = true;
	let policy = 'current';
	const calls: MemoryV2ToolCard[][] = [];
	const service = makeService(t, vault, {
		now, conversations: store, historyPolicy: () => policy, authorizeSource: () => ({ allowed }),
		deep: { resolveReceiver: () => deep, parallel: true, send: async request => {
			await request.beforeSend?.('https://deep.example/v1/messages');
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const { items } = JSON.parse(request.messages[0]!.content.split('\n').slice(1).join('\n')) as { items: MemoryV2ToolCard[] };
			calls.push(items);
			const id = items.find(item => item.text === instruction)?.id ?? items[0]!.id;
			return { content: JSON.stringify({ selected: [id], facts: [{ text: '定稿在周三。', ids: [id] }],
				inferences: [], gaps: [], advice: '' }), toolCalls: [], stopReason: 'end', raw: {} as never };
		} },
	});
	const settings = (historyEnabled: boolean) => service.updateLibrarySettings(ownerContext(), { masterEnabled: true,
		historyEnabled, deepEnabled: true, deepAuthorized: true });
	await settings(true);
	const ctx = ownerContext({ entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId: 'now',
		taskId: 'current', targetVersion: 'test-v', recipient: main });
	const capture = (originalTextAuthorized = true, deepOriginalAuthorized = true) => service.captureGrant(ownerContext(), {
		request: { conversationId: 'now', instruction: query, refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: main,
		workspace: ctx.workspace!, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
		deepAuthorized: true, deepRecipient: deep, originalTextAuthorized, deepOriginalAuthorized,
	});
	const grant = await capture();
	const run = { grant, instruction: query };
	const replay = async (mode: 'history' | 'deep') => {
		const result = await service.search(ctx, { mode, query }, run);
		assert.equal(result.status, 'ok', JSON.stringify(result));
		assert.ok(result.items?.some(card => card.text === instruction));
		const token = service.allocateReceiptToken('SearchMemory');
		const descriptor = await service.issueSearchReceipt(ctx, token, result, { mode, callId: 'history-request' }, run);
		assert.ok(!JSON.stringify(descriptor ?? {}).includes(instruction));
		const project = () => service.projectToolReceipt(ctx, { ...run, token, tool: 'SearchMemory', callId: 'history-request' });
		const visible = await project();
		assert.equal(visible.stale, false, JSON.stringify(visible));
		assert.ok(visible.content.includes(instruction));
		const projected = JSON.parse(visible.content) as MemoryV2SearchResult;
		assert.equal(projected.items[0]?.origin, '用户原话');
		return project;
	};
	return { service, ctx, capture, settings, run, replay, calls, store, vault,
		exclude: () => { allowed = false; }, changePolicy: () => { policy = 'changed'; } };
}

void test('V2 关键词只查同工作区已授权的其他会话，限定日期，不生成记忆，回放重新核验排除项', async t => {
	const { service, ctx, run, replay, exclude, calls } = await setup(t);
	assert.equal((await service.search(ctx, { mode: 'fast', query }, run)).status, 'empty');
	const matches = await service.search(ctx, { mode: 'history', query }, run);
	assert.deepEqual(matches.items?.map(card => card.text), [instruction], JSON.stringify(matches));
	assert.equal(matches.items[0]?.origin, '用户原话');
	assert.equal((await service.search(ctx, { mode: 'history', query, after: '2020-01-01' }, run)).status, 'empty');
	const small = await service.search(ctx, { mode: 'history', query }, { ...run, resultBudgetTokens: 100 });
	assert.equal(small.truncated, true);
	assert.deepEqual(small.items, []);
	const project = await replay('history');
	exclude();
	assert.equal((await project()).stale, true);
	assert.equal((await service.search(ctx, { mode: 'history', query }, run)).status, 'empty');
	assert.equal(calls.length, 0);
});

void test('V2 旧授权不随开关、工作区或来源政策扩大，主模型和深度模型分别授权', async t => {
	const { service, ctx, capture, settings, run, changePolicy, calls } = await setup(t);
	const search = (grant = run.grant) => service.search(ctx, { mode: 'history', query }, { ...run, grant });
	const canPrompt = async (grant = run.grant) => (await service.evaluateTaskGrant(ctx, {
		grant, current: { recipient: main, deepRecipient: deep },
	})).historyAvailable === true;
	assert.ok(await canPrompt());
	assert.equal(await canPrompt(await capture(false)), false);
	assert.equal((await search(await capture(false))).status, 'denied');
	for (const grant of [await capture(false), await capture(true, false)]) {
		assert.equal((await service.search(ctx, { mode: 'deep', query }, { ...run, grant })).status, 'empty');
	}
	assert.equal(calls.length, 0);
	await settings(false);
	const off = await capture();
	await settings(true);
	assert.equal((await search()).status, 'denied');
	assert.equal((await search(off)).status, 'denied');
	const fresh = await capture();
	assert.equal(await canPrompt(), false);
	assert.equal(await canPrompt(off), false);
	assert.ok(await canPrompt(fresh));
	assert.equal((await search(fresh)).status, 'ok');
	changePolicy();
	assert.equal(await canPrompt(fresh), false);
	assert.equal((await search(fresh)).status, 'denied');
});

void test('深度回忆没有记忆命中也能查到原话和对应回答，含原话的结果同步复核，撤权后不再回放', async t => {
	const { service, ctx, run, replay, exclude, calls } = await setup(t);
	const project = await replay('deep');
	assert.deepEqual(calls[0]?.map(item => item.text), [instruction, answer]);
	assert.deepEqual(calls[0]?.map(item => item.origin), ['用户原话', '助手原话']);
	exclude();
	const hidden = await project();
	assert.equal(hidden.stale, true);
	assert.ok(!hidden.content.includes(instruction));
	assert.equal((await service.search(ctx, { mode: 'fast', query }, run)).status, 'empty');
});

void test('深度回忆提取命中记忆中的专名补查，单纯关键词查询不扩大范围', async t => {
	const { service, ctx, run, calls } = await setup(t);
	const summary = '代号鹏程对应星河。';
	await service.createRecord(ctx, { kind: 'episode', scopeType: 'workspace', summary });
	assert.equal((await service.search(ctx, { mode: 'history', query: '鹏程' }, run)).status, 'empty');
	await service.search(ctx, { mode: 'deep', query: '鹏程' }, run);
	assert.ok(calls[0]?.some(item => item.text === instruction), JSON.stringify(calls));
	assert.equal(calls[0]?.find(item => item.text === summary)?.origin, '长期记忆');
	assert.equal(calls[0]?.find(item => item.text === instruction)?.origin, '用户原话');
	assert.equal(calls[0]?.find(item => item.text === answer)?.origin, '助手原话');
});

void test('归档默认关闭，纳入归档后旧授权不扩权，删除原始会话使回执失效', async t => {
	const { service, ctx, store, capture, run, replay } = await setup(t);
	const project = await replay('history');
	await store.setArchived('old', true);
	assert.equal((await project()).stale, true);
	assert.equal((await service.search(ctx, { mode: 'history', query }, run)).status, 'empty');
	await service.updateLibrarySettings(ownerContext(), { historyArchived: true });
	assert.equal((await service.search(ctx, { mode: 'history', query }, run)).status, 'denied');
	const fresh = { ...run, grant: await capture() };
	assert.equal((await service.search(ctx, { mode: 'history', query }, fresh)).status, 'ok');
	await store.delete('old');
	assert.equal((await service.search(ctx, { mode: 'history', query }, fresh)).status, 'empty');
});

void test('授权前列出跨会话原话数量，不展示原文，批准后来源消失不能把旧片段发送给深度模型', async t => {
	const { service, ctx, run, store, calls } = await setup(t);
	const input = { mode: 'deep' as const, query };
	const check = await service.searchDeepPreflight(ctx, input, run);
	assert.ok(check.allowed);
	assert.match(check.approval.summary, /跨会话聊天原话 2 条/u);
	assert.ok(!JSON.stringify(check.approval).includes(instruction));
	await store.delete('old');
	const result = await service.search(ctx, input, { ...run, approvedDigest: check.approval.digest });
	assert.ok(['empty', 'stale'].includes(result.status));
	assert.equal(calls.length, 0);
});

void test('不索引拒绝记忆的轮次、工具回执和受限正文，关闭总开关再开启也不会恢复原话授权', async t => {
	const { service, ctx, run, vault } = await setup(t);
	await seedConversation(vault, { id: 'disabled', taskId: 'd1', instruction: '雨燕排期', extra: { memoryV2Disabled: true } });
	await seedConversation(vault, { id: 'restricted', taskId: 'd2', instruction: '雨燕排期仅限本地，禁止外发。' });
	await seedConversation(vault, { id: 'tools', taskId: 'd3', instruction: '检查输出', messages: [
		{ role: 'assistant', content: '雨燕排期', toolCalls: [{ id: 'call-h', name: 'Bash', input: { command: 'echo' } }] },
		{ role: 'tool', toolCallId: 'call-h', toolName: 'Bash', content: '雨燕排期', isError: false },
	] });
	assert.equal((await service.search(ctx, { mode: 'history', query: '雨燕' }, run)).status, 'empty');
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: false });
	const fresh = await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	assert.equal(fresh.library.historyEnabled, false);
	assert.notEqual((await service.search(ctx, { mode: 'history', query }, run)).status, 'ok');
});

void test('深度回忆核对紧邻轮次中省略项目名的更正，避免把后面的无关会话内容一并交给模型', async t => {
	let now = Date.now();
	const { service, ctx, store, vault, calls, capture } = await setup(t, () => now);
	const correction = '改成周四。';
	const unrelated = '顺便确认明天的天气。';
	for (const [taskId, text] of [['second', correction], ['third', unrelated]] as const) {
		await store.append('old', [
			startEntry('old', taskId, text, { workspace: { mode: 'vault', path: vault } }),
			messagesEntry(taskId, [{ role: 'user', content: text }]),
			finishEntry(taskId),
		]);
	}
	// 文件修改时间可含小数毫秒。分别在写入前和写入完成后的整数毫秒授权，避免依赖机器时序。
	const row = await store.getSummary('old');
	assert.ok(row);
	const search = async () => service.search(ctx, { mode: 'deep', query }, { grant: await capture(), instruction: query });
	now = Math.ceil(row.updatedAt) - 1;
	assert.equal((await search()).status, 'empty');
	assert.equal(calls.length, 0);
	now++;
	const result = await search();
	assert.equal(result.status, 'ok', JSON.stringify(result));
	const sent = calls[0]?.map(item => item.text) ?? [];
	assert.ok(sent.includes(correction));
	assert.ok(!sent.includes(unrelated));
});
