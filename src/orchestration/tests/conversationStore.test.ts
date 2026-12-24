import { runProgressFilename } from '../storage/paths';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs, { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { AuxiliaryUsage, ConversationEntry, ConversationSummary, Message, ModelService, QueuedMessage, SubagentRecord } from '../../types';
import { createConversationStore } from '../storage/conversationStore';
import { parseConversationEntry, replayConversation } from '../storage/taskStore';
import { conversationHistory } from '../context/conversationHistory';
import { guardModelConnection } from '../settings/modelConnection';
import { manualConversationSummary } from '../context/manualConversationSummary';
import { conversationMetrics, runUsage } from '../../interaction/chatMetrics';
import { restoreExecution, withSummaryUsage } from '../../interaction/context';

import { createSubagentController } from '../subagents/controller';
import { normalizeSettings } from '../settings/defaults';

async function fixture(context: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-conversation-'));
	context.after(() => rm(directory, { recursive: true, force: true }));
	return { directory, store: createConversationStore(directory) };
}

function start(conversationId: string, id: string, instruction: string): Extract<ConversationEntry, { type: 'start' }> {
	return {
		type: 'start',
		task: {
			id, request: { conversationId, instruction, refs: [{ path: 'note.md' }] },
			status: 'pending', createdAt: 1, updatedAt: 1,
		},
		model: { providerId: 'test-provider', model: 'test-model' },
	};
}

void test('读取旧项目任务和队列时清除自动资料，保留用户选择与工作区', () => {
	const old = start('history', 'one', '原指令');
	const workspace = { mode: 'vault' as const, path: '/vault', name: 'Vault' };
	const request = { ...old.task.request, workspace, refs: [{ path: '手册/术语.md' }, { path: '手册/草稿.md' },
		{ path: '手册/术语.md', lines: [2, 4] }, { path: '参考/流程.md' }], skillScope: ['手册', '参考'],
		skillNotePaths: ['手册/草稿.md', '参考/流程.md'], project: { folder: '手册', references: ['手册/术语.md', '参考/流程.md'] } };
	for (const entry of [{ ...old, task: { ...old.task, request } }, { type: 'queue-add', message: { id: 'q', request } }]) {
		const parsed = parseConversationEntry(JSON.stringify(entry), 1);
		assert.ok(parsed.type === 'start' || parsed.type === 'queue-add');
		const result = parsed.type === 'start' ? parsed.task.request : parsed.message.request;
		assert.deepEqual(result.refs, [{ path: '手册/草稿.md' }, { path: '手册/术语.md', lines: [2, 4] }]);
		assert.deepEqual(result.skillNotePaths, ['手册/草稿.md']);
		assert.deepEqual(result.skillScope, ['手册']);
		assert.deepEqual(result.workspace, workspace);
		assert.equal('project' in result, false);
	}
});

void test('历史摘要从普通对话的首轮或排队记录恢复模式，保留旧 Agent 对话', async (t) => {
	const { store } = await fixture(t);
	const regular = start('regular', 'one', '聊天');
	regular.task.request.conversationKind = 'dialog';
	await store.append('regular', [regular]);
	await store.append('agent', [start('agent', 'two', '任务')]);
	const waiting = queued('waiting', 'three', '队列');
	waiting.request.conversationKind = 'dialog';
	await store.append('waiting', [{ type: 'queue-add', message: waiting }]);
	const rows = new Map((await store.list()).map((row) => [row.id, row]));
	assert.equal(rows.get('regular')?.kind, 'dialog');
	assert.equal(rows.get('waiting')?.kind, 'dialog');
	assert.ok(rows.has('agent'));
	assert.equal(rows.get('agent')?.kind, undefined);
});

function messages(taskId: string, ...items: Message[]): Extract<ConversationEntry, { type: 'messages' }> {
	return { type: 'messages', taskId, messages: items };
}

function queued(conversationId: string, id: string, instruction: string): QueuedMessage {
	return { id, request: { conversationId, instruction, refs: [] } };
}

function subagent(agentId: string, record: SubagentRecord): Extract<ConversationEntry, { type: 'subagent' }> {
	return { type: 'subagent', agentId, record };
}

void test('subagent results stay separate from the main chat and a fork keeps only the recorded prefix', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'subagent-chat';
	const parent = start(id, 'main', '查找并归纳资料');
	const worker = start(id, 'child-run', '检查读书笔记');
	await store.append(id, [parent, subagent('scout', { kind: 'create', agent: {
		id: 'scout', rootTaskId: parent.task.id, name: '查找资料', role: 'explorer', model: worker.model,
	} }), subagent('scout', { kind: 'run', entry: worker }),
	subagent('scout', { kind: 'run', entry: messages(worker.task.id, { role: 'user', content: '检查读书笔记' }) }),
	{ type: 'finish', taskId: parent.task.id, status: 'done', turn: 1 }]);
	await store.append(id, [start(id, 'next', '另一个问题')]);
	await store.append(id, [
		subagent('scout', { kind: 'run', entry: messages(worker.task.id, { role: 'assistant', content: '后台结论' }) }),
		subagent('scout', { kind: 'run', entry: { type: 'finish', taskId: worker.task.id, status: 'done', turn: 1 } }),
		subagent('scout', { kind: 'note', note: { id: 'report', from: 'scout', to: 'root', text: '后台结论', kind: 'result' } }),
		subagent('scout', { kind: 'delivered', ids: ['report'] }),
	]);

	const reopened = createConversationStore(directory);
	const original = await reopened.load(id);
	assert.deepEqual(original.runs.map(({ state }) => state.taskId), ['main', 'next']);
	assert.equal(original.runs[0]?.state.messages.length, 0);
	const childRuns = async (conversationId: string) => {
		const saved = (await reopened.load(conversationId)).subagents ?? [];
		return (await replayConversation(conversationId, saved.flatMap(({ record }) => record.kind === 'run' ? [record.entry] : []))).runs;
	};
	assert.equal((await childRuns(id))[0]?.state.messages.at(-1)?.content, '后台结论');
	const branch = await reopened.fork(id, 'main');
	const [branchedWorker] = await childRuns(branch.id);
	assert.equal(branchedWorker?.state.status, 'interrupted');
	assert.equal(branchedWorker?.request.conversationId, branch.id);
	assert.deepEqual(branchedWorker?.state.messages.map(({ content }) => content), ['检查读书笔记']);
	assert.equal(branch.subagents?.some(({ record }) => record.kind === 'note'), false);

	await reopened.replaceFrom(id, 'main', [start(id, 'replacement', '更换原任务')]);
	await assert.rejects(store.append(id, [subagent('scout', { kind: 'visibility', closed: true })]), /不属于此对话/);
	assert.equal((await reopened.load(id)).subagents, undefined);
	assert.equal((await childRuns(branch.id)).length, 1);
});

void test('a retired subagent checkpoint leaves the saved conversation and its text result readable', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'retired-subagent-checkpoint';
	const parent = start(id, 'main', '请分工核对。');
	const worker = start(id, 'child', '核对原文。');
	const text = '{"verified":true}';
	const entries = [parent,
		{ type: 'subagent', agentId: 'scout', record: { kind: 'create',
			agent: { id: 'scout', name: '核对', role: 'explorer', rootTaskId: 'main', parentTaskId: 'main', model: worker.model },
			resultSchema: { type: 'object' },
		} },
		subagent('scout', { kind: 'run', entry: worker }),
		subagent('scout', { kind: 'run', entry: messages('child', { role: 'assistant', content: text }) }),
		{ type: 'subagent', agentId: 'scout', record: { kind: 'run', entry: {
			type: 'subagent-result', taskId: 'child', result: { attempts: [[]], accepted: text },
		} } },
		subagent('scout', { kind: 'run', entry: { type: 'finish', taskId: 'child', status: 'done', turn: 1 } }),
		subagent('scout', { kind: 'note', note: { kind: 'result', status: 'done', id: 'child', from: 'scout', to: 'root',
			text, path: 'subagents/scout/child', review: { status: 'pending' },
		} }),
		{ type: 'finish', taskId: 'main', status: 'done', turn: 1 },
	];
	const path = join(directory, `${id}.jsonl`);
	const originalBody = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
	await writeFile(path, originalBody);
	const controller = createSubagentController(normalizeSettings(worker.model), store,
		() => assert.fail('opening the conversation must not restart the child'), (model) => model);
	t.after(() => controller.dispose());
	await controller.controls.load(id);
	const snapshot = controller.controls.snapshot(id);
	assert.equal(snapshot.agents[0]?.runs[0]?.state.status, 'done');
	assert.equal(snapshot.agents[0]?.runs[0]?.state.messages.at(-1)?.content, text);
	assert.equal(snapshot.submissions?.child?.text, text);
	assert.equal(await readFile(path, 'utf8'), originalBody);
});

void test('a rejected subagent record leaves the whole append batch unwritten', async (t) => {
	const { store } = await fixture(t);
	const parent = start('primary', 'parent-task', '查询资料');
	const scout = subagent('scout', { kind: 'create', agent: { id: 'scout', rootTaskId: parent.task.id,
		name: '资料搜索', role: 'explorer', model: parent.model } });
	await store.append('primary', [parent]);
	await assert.rejects(store.append('other', [scout]), /所属任务无效/);
	await assert.rejects(store.append('primary', [scout, subagent('scout', { kind: 'run', entry: start('other', 'child', '误投') })]),
		/不属于此对话/);
	assert.equal((await store.load('primary')).subagents, undefined);
	await store.append('primary', [scout, subagent('scout', { kind: 'run', entry: start('primary', 'child', '查找') })]);
	await assert.rejects(store.append('primary', [subagent('scout', { kind: 'delivered', ids: ['missing'] })]), /找不到/);
	assert.equal((await store.load('primary')).subagents?.length, 2);
	await store.append('primary', [subagent('reader', { kind: 'create', agent: { id: 'reader', parentId: 'scout',
		rootTaskId: parent.task.id, name: '阅读资料', role: 'explorer', model: parent.model } }),
	subagent('reader', { kind: 'note', note: { id: 'nested-result', from: 'reader', to: 'scout', text: '子任务结论', kind: 'result' } }),
	subagent('reader', { kind: 'delivered', ids: ['nested-result'] })]);
	assert.equal((await store.load('primary')).subagents?.length, 5);
});

void test('independent journals fork at the recorded parent boundary and are removed with their parent', async (t) => {
	const { store } = await fixture(t);
	const id = 'journal-chat';
	const agentId = 'worker';
	const worker = start(id, 'child', '只检查分配的资料');
	const create: SubagentRecord = { kind: 'create', thread: true,
		agent: { id: agentId, rootTaskId: 'main', parentTaskId: 'main', agentPath: '/root/worker', name: '核对', role: 'worker', model: worker.model } };
	await store.append(id, [start(id, 'main', '请分工核对。'), subagent(agentId, create)]);
	await store.subagentThreads.append(id, agentId, [{ agentId, record: { kind: 'run', entry: worker } }]);
	await store.append(id, [{ type: 'finish', taskId: 'main', status: 'done', turn: 1 }, start(id, 'next', '另一个问题')]);
	await store.subagentThreads.append(id, agentId, [{
		agentId, record: { kind: 'submission', taskId: worker.task.id, text: '第二轮才完成的工作' },
	}]);
	assert.deepEqual((await store.load(id)).subagents?.map(({ record }) => record.kind), ['create']);
	assert.deepEqual((await store.list()).map((item) => item.id), [id]);
	const branch = await store.fork(id, 'main');
	const branchedId = branch.subagents?.find(({ record }) => record.kind === 'create')?.agentId;
	assert.ok(branchedId && branchedId !== agentId);
	const branched = await store.subagentThreads.read(branch.id, branchedId);
	assert.deepEqual(branched.map(({ record }) => record.kind), ['run']);
	await store.delete(id);
	assert.deepEqual(await store.subagentThreads.read(id, agentId), []);
	assert.deepEqual(await store.subagentThreads.read(branch.id, branchedId), branched);
});

void test('a staged submission and a finished independent turn recover one pending result', async (t) => {
	const { store } = await fixture(t);
	const id = 'pending-report-recovery';
	const worker = start(id, 'child', '核对资料');
	const agent: SubagentRecord = { kind: 'create', thread: true,
		agent: { id: 'worker', rootTaskId: 'main', parentTaskId: 'main', name: '核对', role: 'worker', model: worker.model } };
	await store.append(id, [start(id, 'main', '请核对。'), subagent('worker', agent)]);
	const saved: SubagentRecord[] = [agent, { kind: 'run', entry: worker },
		{ kind: 'submission', taskId: 'child', text: '审批后交付的原稿' },
		{ kind: 'run', entry: { type: 'finish', taskId: 'child', status: 'done', turn: 1 } },
	];
	await store.subagentThreads.append(id, 'worker', saved.map((record) => ({ agentId: 'worker', record })));
	for (let restart = 0; restart < 2; restart++) {
		const controller = createSubagentController(normalizeSettings(worker.model), store, () => assert.fail('model restarted'), (value) => value);
		try {
			await controller.controls.load(id);
			const result = controller.controls.snapshot(id).submissions?.child;
			assert.equal(result?.text, '审批后交付的原稿');
			assert.equal(result.review?.status, 'pending');
		} finally {
			controller.dispose();
		}
	}
	const records = await store.subagentThreads.read(id, 'worker');
	assert.equal(records.filter(({ record }) => record.kind === 'note').length, 1);
});

void test('reopening old receipts preserves delivered history without sending a new automatic summary', async (t) => {
	const { store } = await fixture(t);
	const id = 'legacy-receipt';
	const worker = start(id, 'child', '核对资料');
	await store.append(id, [
		start(id, 'main', '请核对。'),
		subagent('worker', { kind: 'create', agent: { id: 'worker', rootTaskId: 'main', name: '核对', role: 'worker', model: worker.model } }),
		subagent('worker', { kind: 'run', entry: worker }),
		subagent('worker', { kind: 'run', entry: { type: 'finish', taskId: 'child', status: 'done', turn: 1 } }),
		messages('main', { role: 'assistant', content: '回执', local: true, deliveryAgents: ['worker'] }),
		{ type: 'finish', taskId: 'main', status: 'done', turn: 1 },
		{ type: 'subagent-report', taskId: 'main', report: { content: '已经交付的报告', sentAt: 1 } },
	]);
	const controller = createSubagentController(normalizeSettings(worker.model), store, () => assert.fail('opened a completed thread'), (value) => value, {
		send: () => assert.fail('automatic summary request'),
	});
	t.after(() => controller.dispose());
	await controller.controls.load(id);
	assert.equal((await store.load(id)).runs[0]?.subagentReport?.content, '已经交付的报告');
	assert.equal(controller.controls.snapshot(id).submissions?.child, undefined);
});

void test('manual summaries preserve historical report usage and account for each request once', { timeout: 5_000 }, async (t) => {
	const { store, directory } = await fixture(t);
	const id = 'summary-chat';
	const parent = start(id, 'main', '主题'.repeat(230));
	const { model } = parent;
	const origin = 'https://example.test';
	await store.append(id, [
		parent,
		subagent('worker', { kind: 'create', agent: { id: 'worker', rootTaskId: 'main', name: '资料', role: 'worker', model } }),
		subagent('worker', { kind: 'run', entry: start(id, 'child', '查资料') }),
		subagent('worker', { kind: 'run', entry: { type: 'finish', taskId: 'child', status: 'done', turn: 1 } }),
		messages('main', { role: 'assistant', content: '收件回执', local: true, deliveryAgents: ['worker'] }),
		{ type: 'finish', taskId: 'main', status: 'done', turn: 1 },
		{ type: 'subagent-report', taskId: 'main', report: { content: '正式的汇总结论', sentAt: 1 } },
		{ type: 'auxiliary-usage', taskId: 'main', usage: { id: 'legacy-summary', kind: 'summary', reportedUsage: { total: 10 } } },
	]);
	const sent: string[] = ['已保存的历史汇总请求'];
	const service: Pick<ModelService, 'send'> = {
		async send(request, onUsage) {
			await request.beforeSend?.(origin + '/chat');
			await request.onTransmission?.(origin + '/chat');
			onUsage?.({ estimatedUsage: { prompt: 21 }, usageStatus: 'provisional' });
			sent.push(request.messages[0]!.content);
			return { content: '正式的汇总结论', toolCalls: [], stopReason: 'end', reportedUsage: { total: 10 },
				raw: { version: 1, provider: 'test', protocol: 'openai-completions', model: 'test', content: [], timestamp: 1, stopReason: 'end',
					usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
		},
	};
	const settings = normalizeSettings({ ...model, providerModels: { [model.providerId]: ['another', model.model] } });
	const checkModel = guardModelConnection(settings, model);
	const record = (taskId: string, usage: AuxiliaryUsage) => store.append(id, [{ type: 'auxiliary-usage', taskId, usage }]);
	const snapshot = await store.load(id);
	const smallModel: Pick<ModelService, 'send' | 'contextLimits'> = {
		contextLimits: () => ({ contextWindow: 2300, maxTokens: 250 }),
		send: (request, onUsage) => service.send(request, () => {
			onUsage?.({ reportedUsage: { total: 3 }, usageStatus: 'provisional' });
			onUsage?.({ reportedUsage: { total: 6 }, usageStatus: 'provisional' });
		}),
	};
	const ids = new Set<string>();
	const base = snapshot.runs[0];
	assert.ok(base);
	const displayed = restoreExecution(base);
	for (const mode of ['recap', 'compact'] as const) {
		const before = sent.length;
		let preview: AuxiliaryUsage | undefined;
		await manualConversationSummary(snapshot, smallModel, model, mode, new AbortController().signal, async (taskId, usage) => {
			assert.ok(usage.id && !ids.has(usage.id));
			ids.add(usage.id);
			assert.ok(preview);
			assert.equal(usage.id, preview.id);
			assert.equal(preview.reportedUsage?.total, 6);
			const settled = withSummaryUsage(base.state, usage);
			assert.equal(withSummaryUsage(settled, preview), settled);
			assert.equal(runUsage(settled)?.total, 20);
			await record(taskId, usage);
			preview = undefined;
		}, checkModel, (taskId, usage) => {
			assert.equal(taskId, base.state.taskId);
			if (preview) assert.equal(usage.id, preview.id);
			preview = usage;
			const state = withSummaryUsage(base.state, usage);
			const turn = restoreExecution({ ...base, state, displayed });
			assert.ok(turn.state);
			const sum = runUsage(turn.state);
			assert.equal(sum?.count, 2);
			assert.equal(sum.partial?.total?.value, 10 + usage.reportedUsage!.total!);
			assert.deepEqual(conversationMetrics([state]).usage, sum);
		});
		assert.equal(preview, undefined);
		assert.ok(sent.length - before > 1);
		assert.match(sent.slice(before).join(''), /正式的汇总结论/u);
		assert.doesNotMatch(sent.slice(before).join(''), /收件回执/u);
	}
	const reopened = (await createConversationStore(directory).load(id)).runs[0]!;
	assert.equal(runUsage(reopened.state)?.byKind.summary?.count, sent.length);
	assert.equal(runUsage(reopened.state)?.total, 10 * sent.length);
	assert.equal(sent.length, reopened.state.auxiliaryUsage?.length);
	settings.providerModels[model.providerId] = ['another'];
	await assert.rejects(manualConversationSummary(snapshot, smallModel, model, 'compact', new AbortController().signal, record, checkModel), /连接设置已变更/u);
	assert.equal(sent.length, reopened.state.auxiliaryUsage?.length);
	await store.replaceFrom(id, 'main', [start(id, 'replacement', '更换原任务')]);
	await assert.rejects(record('main', { kind: 'summary' }), /任务已变更/u);
	assert.equal((await store.load(id)).runs[0]?.state.auxiliaryUsage, undefined);
});

void test('saved conversations can be listed, reopened and appended independently', async (t) => {
	const { directory, store } = await fixture(t);
	assert.equal(await store.lastOpened(), undefined);
	assert.deepEqual(await store.list(), []);
	await store.append('first', [start('first', 'one', '整理\n 笔记')]);
	await Promise.all([
		store.append('first', [messages('one', { role: 'user', content: '整理笔记' })]),
		store.append('first', [messages('one', { role: 'assistant', content: '已整理' })]),
		store.append('first', [{ type: 'finish', taskId: 'one', status: 'done', turn: 1 }]),
	]);
	await store.append('second', [start('second', 'two', '另一个会话')]);
	await Promise.all([store.setLastOpened('second'), store.setLastOpened('first')]);

	const reopened = createConversationStore(directory);
	assert.equal(await reopened.lastOpened(), 'first');
	assert.deepEqual(new Map((await reopened.list()).map((chat) => [chat.id, chat.title])),
		new Map([['second', '另一个会话'], ['first', '整理 笔记']]));
	const [run] = (await reopened.load('first')).runs;
	assert.ok(run);
	assert.equal(run.state.status, 'done');
	assert.deepEqual(run.state.messages.map((message) => message.content), ['整理笔记', '已整理']);
	assert.equal(run.model.model, 'test-model');
	await reopened.append('first', [start('first', 'three', '用原来的内容继续')]);
	assert.equal((await store.load('first')).runs.length, 2);
	assert.equal((await store.load('second')).runs.length, 1);
});

void test('a saved goal is discoverable before its first round and deletion fences off late writes', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'goal-chat';
	const goal = { objective: '检查会议纪要', status: 'active' as const, usedRounds: 0, totalRounds: 0 };
	const reopened = createConversationStore(directory);
	assert.equal(await reopened.loadGoal(id), undefined);
	const saving = store.saveGoal(id, goal);
	const loading = reopened.loadGoal(id);
	await saving;
	assert.equal((await loading)?.status, 'active');
	assert.deepEqual((await reopened.list()).map(({ title }) => title), [goal.objective]);
	assert.equal((await reopened.load(id)).hasGoal, true);
	await reopened.rename(id, '会后整理');
	await reopened.setArchived(id, true);
	assert.equal((await reopened.list())[0]?.title, '会后整理');
	assert.equal((await reopened.list())[0]?.archived, true);

	await store.saveGoal(id, null);
	assert.equal(await reopened.loadGoal(id), null);
	assert.deepEqual(await reopened.list(), []);

	await store.saveGoal(id, goal);
	await store.append(id, [start(id, 'goal-round', goal.objective)]);
	const fork = await reopened.fork(id, 'goal-round');
	assert.equal(await reopened.loadGoal(fork.id), undefined);
	const deleting = reopened.delete(id);
	await Promise.all([deleting, assert.rejects(store.saveGoal(id, goal), /已删除/)]);
	assert.equal(await reopened.loadGoal(id), null);
	assert.deepEqual(await readdir(directory), [`${fork.id}.jsonl`]);
});

void test('renaming keeps the original transcript and ordering, and deletion removes only the selected chat', async (t) => {
	const { directory, store } = await fixture(t);
	await store.append('first', [start('first', 'one', '原始任务')]);
	await store.append('second', [start('second', 'two', '另一个会话')]);
	await store.setLastOpened('second');
	const before = await store.list();
	const log = await readFile(join(directory, 'first.jsonl'), 'utf8');
	await assert.rejects(store.rename('first', '   '), /对话名称/);
	await assert.rejects(store.rename('first', '字'.repeat(121)), /对话名称/);
	await store.rename('first', '  笔记整理 计划  一  ');
	const reopened = createConversationStore(directory);
	assert.deepEqual(await reopened.list(), before.map((item) => item.id === 'first'
		? { ...item, title: '笔记整理 计划  一' } : item));
	assert.equal(await readFile(join(directory, 'first.jsonl'), 'utf8'), log);
	assert.equal((await reopened.load('first')).runs[0]?.request.instruction, '原始任务');

	const deleting = reopened.delete('first');
	const lateWrite = assert.rejects(store.append('first', [start('first', 'late', '不能恢复')]), /已删除/);
	await Promise.all([deleting, lateWrite]);
	assert.equal(await reopened.lastOpened(), 'second');
	assert.deepEqual((await reopened.list()).map(({ id }) => id), ['second']);
	assert.deepEqual((await readdir(directory)).sort(), ['last-opened', 'second.jsonl']);
	await reopened.delete('second');
	assert.equal(await reopened.lastOpened(), undefined);
	assert.deepEqual(await readdir(directory), []);
});

void test('history summaries follow the saved conversation prefix when reopening, forking or editing', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'history-summary';
	const summary = { throughTaskId: 'earlier', text: '确认周五发布，出处 [[项目/会议.md]]。' };
	await store.append(id, [
		start(id, 'earlier', '确认周五发布'),
		messages('earlier', { role: 'user', content: '确认周五发布' }),
		{ type: 'finish', taskId: 'earlier', status: 'done', turn: 1 },
		start(id, 'summarized', '继续核对'),
		{ type: 'history-summary', taskId: 'summarized', summary },
		{ type: 'finish', taskId: 'summarized', status: 'done', turn: 1 },
	]);
	const reopened = createConversationStore(directory);
	assert.deepEqual((await reopened.load(id)).runs[1]?.historySummary, summary);
	assert.deepEqual((await reopened.load(id)).runs[0]?.state.messages.map(({ content }) => content), ['确认周五发布']);
	assert.equal((await reopened.fork(id, 'earlier')).runs[0]?.historySummary, undefined);
	const branch = await reopened.fork(id, 'summarized');
	assert.deepEqual((await reopened.load(branch.id)).runs[1]?.historySummary, summary);
	await reopened.replaceFrom(id, 'earlier', [start(id, 'revised', '改为周一发布')]);
	// 改写只追加截断：旧正文留在文件里，但不再进入恢复结果。
	assert.match(await readFile(join(directory, `${id}.jsonl`), 'utf8'), /周五发布/u);
	assert.doesNotMatch(JSON.stringify(await reopened.load(id)), /周五发布/u);
	assert.equal((await reopened.load(id)).runs[0]?.historySummary, undefined);
});

void test('archive can be reversed and manual compaction follows the saved fork boundary', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'manual-compaction';
	const summary = { throughTaskId: 'middle', text: '已确定周五发布。' };
	await store.append(id, [
		start(id, 'old', '过时记录'), messages('old', { role: 'user', content: '过时记录' }),
		{ type: 'finish', taskId: 'old', status: 'done', turn: 1 },
		start(id, 'middle', '周五发布'), messages('middle', { role: 'user', content: '周五发布' }),
		{ type: 'finish', taskId: 'middle', status: 'done', turn: 1 },
		start(id, 'new', '新内容'), messages('new', { role: 'user', content: '新内容' }),
	]);
	await store.saveManualCompaction(id, summary);
	await store.setArchived(id, true);
	const reopened = createConversationStore(directory);
	assert.equal((await reopened.list())[0]?.archived, true);
	const original = await reopened.load(id);
	assert.equal(original.runs.length, 3);
	assert.deepEqual(original.manualCompaction, summary);
	const { history, manualSummary, manualSummaryBoundary } = conversationHistory(original);
	assert.doesNotMatch(JSON.stringify(history), /过时记录/u);
	assert.match(JSON.stringify(history), /新内容/u);
	assert.equal(manualSummary, summary.text);
	assert.equal(manualSummaryBoundary, summary.throughTaskId);
	assert.equal((await reopened.fork(id, 'old')).manualCompaction, undefined);
	const branch = await reopened.fork(id, 'middle');
	assert.deepEqual((await reopened.load(branch.id)).manualCompaction, summary);
	await reopened.setArchived(id, false);
	assert.equal((await reopened.list()).find((row) => row.id === id)?.archived, undefined);
	await reopened.replaceFrom(id, 'middle', [start(id, 'revised', '改为周一发布')]);
	assert.equal((await reopened.load(id)).manualCompaction, undefined);
});

void test('a legacy compaction file is dropped when an edit cuts the summarized turn', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'legacy-compaction';
	await store.append(id, [
		start(id, 'old', '过时记录'), messages('old', { role: 'user', content: '过时记录' }),
		{ type: 'finish', taskId: 'old', status: 'done', turn: 1 },
		start(id, 'middle', '周五发布'), messages('middle', { role: 'user', content: '周五发布' },
			{ id: 'steer:cut-point', role: 'user', content: '后半段' }),
		{ type: 'finish', taskId: 'middle', status: 'done', turn: 1 },
		start(id, 'new', '新内容'), messages('new', { role: 'user', content: '新内容' }),
	]);
	// 升级前的摘要只存在单独文件里，不参与流水重放。
	const summary = { throughTaskId: 'middle', text: '已确定周五发布。' };
	await writeFile(join(directory, `${id}.compaction.json`), JSON.stringify(summary));
	const reopened = createConversationStore(directory);
	assert.deepEqual((await reopened.load(id)).manualCompaction, summary);
	await reopened.replaceFrom(id, 'middle', [start(id, 'revised', '改为周一发布')], 'steer:cut-point');
	assert.equal((await reopened.load(id)).manualCompaction, undefined);
	assert.equal((await createConversationStore(directory).load(id)).manualCompaction, undefined);
});

void test('history summaries reject oversized text and references to a later task', async (t) => {
	const { store } = await fixture(t);
	const id = 'invalid-summary';
	await store.append(id, [
		start(id, 'earlier', '早期问题'),
		start(id, 'later', '后面的提问'),
		{ type: 'history-summary', taskId: 'earlier', summary: { throughTaskId: 'later', text: '' } },
	]);
	await assert.rejects(store.load(id), /摘要超出原对话范围/u);
	const large = '超'.repeat(1_370);
	await store.append('oversized-summary', [
		start('oversized-summary', 'first', '早期问题'),
		start('oversized-summary', 'second', '后面的提问'),
		{ type: 'history-summary', taskId: 'second', summary: { throughTaskId: 'first', text: large } },
	]);
	await assert.rejects(store.load('oversized-summary'), /第 4 行/u);
});

void test('completed shell jobs survive reopening in their original conversation', async (t) => {
	const { directory, store } = await fixture(t);
	const original = 'job-chat';
	const other = 'other-chat';
	const bash = {
		id: 'b50b8242-cd9d-46d7-ad51-8ad38fcabb05', name: 'Bash', status: 'success',
		command: 'printf 原始首行；printf 原始末行', startedAt: 1_700_000_000_000,
		finishedAt: 1_700_000_602_000, exitCode: 0,
		content: '原始首行\n…（命令输出中间已截断）\n原始末行',
	} as const;
	const powershell = {
		id: 'dc214397-3260-493d-8558-cbf77304f7ff', name: 'PowerShell', status: 'timed-out',
		command: 'Write-Output 起始输出；Write-Error 末尾诊断', startedAt: 1_700_000_000_000,
		finishedAt: 1_700_000_600_000, exitCode: null,
		content: '命令已超时。\n起始输出\n…（命令输出中间已截断）\n末尾诊断',
	} as const;
	const separate = { ...bash, id: 'a22cc5cd-2681-474d-93a0-519081a821a0', content: '另一聊天的结果' };
	await store.append(original, [start(original, 'launch', '运行后台任务')]);
	await store.append(other, [start(other, 'other-task', '另一聊天')]);
	await Promise.all([
		store.shellJobHistory.save(original, bash),
		store.shellJobHistory.save(original, powershell),
		store.shellJobHistory.save(other, separate),
	]);

	const reopened = createConversationStore(directory);
	const originalJobs = async () => new Map((await reopened.shellJobHistory.list(original)).map((job) => [job.id, job]));
	const expected = new Map<string, typeof bash | typeof powershell>([[bash.id, bash], [powershell.id, powershell]]);
	assert.deepEqual(await originalJobs(), expected);
	assert.deepEqual(await reopened.shellJobHistory.list(other), [separate]);
	const branch = await reopened.fork(original, 'launch');
	assert.deepEqual(await reopened.shellJobHistory.list(branch.id), []);
	await reopened.rename(original, '后台结果');
	await reopened.replaceFrom(original, 'launch', [start(original, 'edited', '改写后的任务')]);
	assert.deepEqual(await originalJobs(), expected);

	await reopened.delete(original);
	assert.deepEqual(await createConversationStore(directory).shellJobHistory.list(original), []);
	await assert.rejects(store.shellJobHistory.save(original, bash), /已删除/);
	assert.deepEqual(await reopened.shellJobHistory.list(other), [separate]);
});

void test('shell job read state survives reopening and concurrent writes in the original conversation', async (t) => {
	const { directory, store } = await fixture(t);
	const owner = 'job-owner';
	const other = 'other-job-owner';
	const legacy = {
		id: 'b50b8242-cd9d-46d7-ad51-8ad38fcabb05', name: 'Bash', status: 'success', content: '旧结果',
	} as const;
	const viewed = {
		id: 'dc214397-3260-493d-8558-cbf77304f7ff', name: 'PowerShell', status: 'failed',
		content: '原始首行\n…（命令输出中间已截断）\n最后的报错',
	} as const;
	const pending = { ...legacy, id: 'a22cc5cd-2681-474d-93a0-519081a821a0', unread: true } as const;
	const separate = { ...pending, id: 'e999f2ae-8577-430a-a2ba-197d88023cdb' };
	const stillUnread = { ...pending, id: 'abda5163-d0b2-47f3-acc4-51027cac2578' };
	await store.append(owner, [start(owner, 'one', '运行后台任务')]);
	await store.append(other, [start(other, 'two', '另一聊天')]);
	await Promise.all([
		store.shellJobHistory.save(owner, legacy),
		store.shellJobHistory.save(owner, { ...viewed, unread: true }),
		store.shellJobHistory.save(owner, stillUnread),
		store.shellJobHistory.save(other, separate),
	]);
	const open = () => createConversationStore(directory).shellJobHistory;
	const unreadChats = async () => (await createConversationStore(directory).list())
		.filter(({ unreadResult }) => unreadResult).map(({ id }) => id).sort();
	const reopened = open();
	assert.deepEqual(await unreadChats(), [other, owner].sort());
	await reopened.markRead(other, viewed.id);
	assert.deepEqual(await reopened.list(owner), [legacy, { ...viewed, unread: true }, stillUnread]);
	await Promise.all([
		reopened.markRead(owner, viewed.id.toUpperCase()),
		store.shellJobHistory.save(owner, pending),
		store.shellJobHistory.markRead(owner, viewed.id),
	]);
	assert.deepEqual(await open().list(owner), [legacy, viewed, stillUnread, pending]);
	assert.deepEqual(await open().list(other), [separate]);
	await reopened.markRead(owner, pending.id);
	assert.deepEqual(await unreadChats(), [other, owner].sort());
	await reopened.markRead(owner, stillUnread.id);
	assert.deepEqual(await unreadChats(), [other]);

	await Promise.all([store.delete(owner), reopened.markRead(owner, pending.id)]);
	await reopened.markRead('missing-chat', separate.id);
	assert.deepEqual(await open().list(owner), []);
	assert.deepEqual((await readdir(directory)).sort(), [`${other}.jsonl`, `${other}.shell-jobs.json`]);
	await writeFile(join(directory, `${other}.shell-jobs.json`), '{');
	const [row] = await createConversationStore(directory).list();
	assert.equal(row?.id, other);
	assert.equal(row?.unreadResult, undefined);
});

void test('追加兼容短行、跨读取边界的行、无序号旧记录和跨块残行', async t => {
	const { directory, store } = await fixture(t);
	const sequences = async (path: string) => (await readFile(path, 'utf8')).trimEnd().split('\n')
		.map(line => (JSON.parse(line) as { seq?: number }).seq);
	const finish = { type: 'finish', taskId: 'task', status: 'done', turn: 0 } as const;
	for (const size of [10, 4095, 4096, 4097, 65537]) {
		const id = 'tail-' + size;
		const path = join(directory, id + '.jsonl');
		const row = JSON.stringify({ seq: 81, type: 'future', sk: true, padding: '' }) + '\n';
		await writeFile(path, '{"seq":80}\n' + row.replace('""', '"' + 'x'.repeat(Math.max(0, size - row.length)) + '"'));
		await store.append(id, [finish]);
		await appendFile(path, '{"seq":83,"partial":"' + '文'.repeat(size));
		await store.append(id, [start(id, 'next', '继续')]);
		assert.deepEqual(await sequences(path), [80, 81, 82, 83]);
	}
	const legacy = join(directory, 'old.jsonl');
	await writeFile(legacy, JSON.stringify(start('old', 'task', '旧记录')) + '\n');
	await store.append('old', [finish]);
	assert.deepEqual(await sequences(legacy), [undefined, 2]);
});

void test('a torn tail cannot hide a completed result or revive a pending approval', async (t) => {
	const { directory, store } = await fixture(t);
	const readCall = { id: 'read1', name: 'Read', input: { file_path: 'note.md' } };
	const editCall = { id: 'edit1', name: 'Edit', input: { file_path: 'note.md' } };
	await store.append('journal', [
		start('journal', 'task', 'Find and edit'),
		messages('task', { role: 'user', content: 'Find and edit' }),
		{ type: 'step', taskId: 'task', step: { phase: 'model', turn: 1 } },
		messages('task', { role: 'assistant', content: '', toolCalls: [readCall, editCall] }),
		messages('task', { role: 'tool', content: '旧内容', toolCallId: readCall.id, toolName: readCall.name }),
		{ type: 'step', taskId: 'task', step: { phase: 'approval', turn: 1, call: editCall } },
	]);
	const file = join(directory, 'journal.jsonl');
	await appendFile(file, '{"type":"finish","status":"done","partial":"未写完');
	const reopened = createConversationStore(directory);
	const [interrupted] = (await reopened.load('journal')).runs;
	assert.ok(interrupted);
	assert.equal(interrupted.step?.phase, 'approval');
	assert.equal(interrupted.state.status, 'interrupted');
	assert.equal(interrupted.state.turn, 1);
	assert.equal(interrupted.state.messages.at(-1)?.content, '旧内容');
	assert.deepEqual(interrupted.state.pendingCalls, [editCall]);

	await reopened.append('journal', [start('journal', 'follow-up', '继续聊天')]);
	assert.doesNotMatch(await readFile(file, 'utf8'), /未写完/);
	const restored = (await reopened.load('journal')).runs;
	assert.deepEqual(restored.map((run) => run.state.taskId), ['task', 'follow-up']);
	assert.equal(restored[0]?.state.status, 'interrupted');
});

void test('committed malformed records and unsafe conversation IDs are rejected', async (t) => {
	const { directory, store } = await fixture(t);
	await assert.rejects(store.load('../escape'), /编号无效/);
	await assert.rejects(store.setLastOpened('../escape'), /编号无效/);
	await assert.rejects(store.rename('../escape', '随便一个名称'), /编号无效/);
	await assert.rejects(store.delete('../escape'), /编号无效/);
	await store.append('bad-log', [start('bad-log', 'task', 'Check history')]);
	await appendFile(join(directory, 'bad-log.jsonl'), 'invalid record\n');
	await store.append('bad-log', [{ type: 'finish', taskId: 'task', status: 'done', turn: 1 }]);
	await assert.rejects(store.load('bad-log'), /第 3 行/);
});

void test('a committed result advances a tool checkpoint even when the next record was torn', async (t) => {
	const { directory, store } = await fixture(t);
	const call = { id: 'edit', name: 'Edit', input: { file_path: 'note.md' } };
	await store.append('progress', [
		start('progress', 'task', 'Make a change'),
		messages('task', { role: 'assistant', content: '', toolCalls: [call] }),
		{ type: 'step', taskId: 'task', step: { phase: 'tool', turn: 1, call } },
		{
			type: 'messages', taskId: 'task',
			messages: [{ role: 'tool', content: '修改已完成。', toolCallId: call.id, toolName: call.name }],
			step: { phase: 'tool-result', turn: 1, call },
		},
	]);
	await appendFile(join(directory, 'progress.jsonl'), '{"type":"step","taskId"');
	const [run] = (await store.load('progress')).runs;
	assert.ok(run);
	assert.equal(run.state.status, 'interrupted');
	assert.equal(run.step?.phase, 'tool-result');
	assert.deepEqual(run.state.pendingCalls, []);
});

void test('queued messages keep their original content and order until a durable start or insert consumes them', async (t) => {
	const { directory, store } = await fixture(t);
	const first = queued('primary', 'queued-a', '第一条\n  保留空白 🌱');
	first.request.target = { kind: 'mcp', id: 'server', label: '服务' };
	const second = queued('primary', 'queued-b', '带资料的第二条');
	second.request.refs = [{ path: 'image.png' }, { path: 'note.md' }, { path: 'other.png' }];
	const other = queued('other', 'queued-a', '其他对话');
	await Promise.all([store.enqueue('primary', first), store.enqueue('primary', second), store.enqueue('other', other)]);

	const reopened = createConversationStore(directory);
	assert.deepEqual((await reopened.load('primary')).queue, [first, second]);
	assert.deepEqual(await reopened.getQueued('other'), [other]);
	assert.equal((await reopened.list()).find(({ id }) => id === 'primary')?.title, '第一条 保留空白 🌱');
	await assert.rejects(reopened.editQueued('primary', second.id, '不能修改文件'), /非文本/);
	await assert.rejects(reopened.editQueued('primary', first.id, '  '), /输入任务/);
	await assert.rejects(reopened.append('primary', [start('primary', 'task-b', '带资料的第二条')],
		{ messages: [second], fifo: true }), /顺序/);

	const edit = reopened.editQueued('primary', first.id, '修改后的消息\n下一行');
	const stale = start('primary', 'stale', first.request.instruction);
	stale.task.request.target = first.request.target;
	const staleStart = assert.rejects(reopened.append('primary', [stale], { messages: [first], fifo: true }), /已经变更/);
	await Promise.all([edit, staleStart]);
	assert.deepEqual((await reopened.load('primary')).runs, []);
	const edited = (await reopened.getQueued('primary'))[0]!;
	assert.equal(edited.request.instruction, '修改后的消息\n下一行');
	assert.deepEqual(edited.request.target, first.request.target);

	const log = join(directory, 'primary.jsonl');
	await appendFile(log, '{"type":"start","consumedQueueIds":["queued-a"]');
	assert.deepEqual(await reopened.getQueued('primary'), [edited, second]);

	const selectedRun = start('primary', 'task-a', edited.request.instruction);
	await assert.rejects(reopened.append('primary', [selectedRun], { messages: [edited], fifo: true }), /记录与排队消息不匹配/);
	selectedRun.task.request.target = edited.request.target;
	await reopened.append('primary', [selectedRun], { messages: [edited], fifo: true });
	assert.deepEqual(await reopened.getQueued('primary'), [second]);
	await assert.rejects(reopened.deleteQueued('primary', edited.id), /找不到/);
	const previous: Message = { id: 'assistant:task-a:1', role: 'assistant', content: '前一轮留下的思考', incomplete: true };
	const draft: Message = { id: 'assistant:task-a:2:retry:1', role: 'assistant', content: '', incomplete: true };
	const reply: Message = { id: draft.id, role: 'assistant', content: '插话后的回复' };
	await reopened.append('primary', [
		messages('task-a', previous),
		{ type: 'step', taskId: 'task-a', step: { phase: 'model', turn: 2 } },
		messages('task-a', draft),
	]);
	await assert.rejects(reopened.append('primary', [messages('task-a', { role: 'user', content: '未转交的正文' })],
		{ messages: [second] }), /记录与排队消息不匹配/);
	const steering: Message = { id: 'steer:queued-b', role: 'user', content: second.request.instruction };
	await reopened.append('primary', [messages('task-a', steering)], { messages: [second] });
	await reopened.append('primary', [messages('task-a', reply)]);
	const snapshot = await createConversationStore(directory).load('primary');
	assert.equal(snapshot.queue, undefined);
	assert.deepEqual(snapshot.runs[0]?.state.messages, [previous, steering, reply]);
	assert.deepEqual(snapshot.runs[0]?.request.target, first.request.target);
	const branch = await reopened.fork('primary', 'task-a');
	assert.deepEqual((await reopened.load(branch.id)).runs[0]?.state.messages, [previous, steering, reply]);
	assert.deepEqual(await reopened.getQueued('other'), [other]);
	await reopened.deleteQueued('other', other.id);
	assert.deepEqual(await createConversationStore(directory).getQueued('other'), []);
	assert.equal((await reopened.list()).some(({ id }) => id === 'other'), false);
});

void test('queued messages can be reordered for later sends and the order survives reopening', async (t) => {
	const { directory, store } = await fixture(t);
	const first = queued('primary', 'queued-a', '第一条');
	const second = queued('primary', 'queued-b', '第二条');
	const third = queued('primary', 'queued-c', '第三条');
	await Promise.all([store.enqueue('primary', first), store.enqueue('primary', second), store.enqueue('primary', third)]);

	await store.reorderQueued('primary', [third.id, first.id, second.id]);
	await assert.rejects(store.reorderQueued('primary', [first.id, second.id]), /顺序/);
	await assert.rejects(store.reorderQueued('primary', [third.id, third.id, first.id]), /顺序/);
	assert.deepEqual(await createConversationStore(directory).getQueued('primary'), [third, first, second]);
	await assert.rejects(store.append('primary', [start('primary', 'stale', first.request.instruction)],
		{ messages: [first], fifo: true }), /顺序/);

	const next = start('primary', 'task-c', third.request.instruction);
	next.task.request.refs = [];
	await store.append('primary', [next], { messages: [third], fifo: true });
	assert.deepEqual(await createConversationStore(directory).getQueued('primary'), [first, second]);

	const fourth = queued('primary', 'queued-d', '后加入');
	await store.enqueue('primary', fourth);
	assert.deepEqual((await createConversationStore(directory).load('primary')).queue, [first, second, fourth]);
});

void test('forking, editing history and deleting preserve isolation of pending messages', async (t) => {
	const { store } = await fixture(t);
	const first = queued('parent', 'used', '原来的消息');
	const pending = queued('parent', 'pending', '仍在排队');
	await store.enqueue('parent', first);
	await store.append('parent', [start('parent', 'original', first.request.instruction)], { messages: [first], fifo: true });
	await store.enqueue('parent', pending);

	const branch = await store.fork('parent', 'original');
	assert.equal(branch.runs[0]?.request.conversationId, branch.id);
	assert.deepEqual(await store.getQueued(branch.id), []);
	await store.replaceFrom('parent', 'original', [start('parent', 'edited', '改写历史')]);
	assert.deepEqual(await store.getQueued('parent'), [pending]);
	assert.equal((await store.load('parent')).runs[0]?.request.instruction, '改写历史');

	const deletion = store.delete('parent');
	const lateEnqueue = assert.rejects(store.enqueue('parent', pending), /已删除/);
	await Promise.all([deletion, lateEnqueue]);
	assert.deepEqual(await store.getQueued('parent'), []);
	assert.equal((await store.load(branch.id)).runs.length, 1);
});


void test('private progress tracks the durable handoff across reopen, fork, and deletion', async (t) => {
	const { directory, store } = await fixture(t);
	const summary = { throughMessage: 2, text: '已核验原文，下一步复核两处引用。' };
	await store.append('progress-chat', [start('progress-chat', 'progress-run', '校对'),
		{ type: 'messages', taskId: 'progress-run', messages: [
			{ role: 'user', content: '校对' }, { role: 'assistant', content: '已看原文' },
		] },
		{ type: 'run-summary', taskId: 'progress-run', summary },
	]);
	await store.saveRunProgress('progress-chat', 'progress-run', summary);
	const reopened = createConversationStore(directory);
	assert.deepEqual((await reopened.load('progress-chat')).runs[0]?.runSummary, summary);
	const branch = await reopened.fork('progress-chat', 'progress-run');
	const file = runProgressFilename('progress-chat', 'progress-run');
	const forked = runProgressFilename(branch.id, 'progress-run');
	assert.equal(await readFile(join(directory, file), 'utf8'), await readFile(join(directory, forked), 'utf8'));
	await reopened.delete('progress-chat');
	const files = await readdir(directory);
	assert.ok(!files.includes(file) && files.includes(forked));
});

void test('父聊天按编号读取与列表一致，保留归档和不存在的语义', async (t) => {
	const { store } = await fixture(t);
	await store.createEmpty('parent', '父聊天');
	await store.createEmpty('parent-2', '其他聊天');
	await store.setArchived('parent', true);
	const fromList = (await store.list()).find(item => item.id === 'parent');
	assert.ok(fromList?.archived);
	assert.deepEqual(await store.list('parent'), [fromList]);
	assert.deepEqual(await store.list('PARENT'), []);
	assert.deepEqual(await store.list('missing'), []);
	assert.deepEqual(await store.list(''), []);
	assert.deepEqual(await store.getSummary('parent'), fromList);
	assert.equal(await store.getSummary('missing'), undefined);
});

void test('分目录的单会话查询只接受原名和真实目录，拒绝同名链接及损坏分段', async (t) => {
	const { directory } = await fixture(t);
	const root = join(await realpath(directory), 'conversations');
	const store = createConversationStore(root, undefined, root, undefined, true);
	assert.deepEqual(await store.list('first'), []);
	await store.createEmpty('First', '第一条');
	await store.setArchived('First', true);
	const [first] = await store.list();
	assert.ok(first?.archived);
	assert.deepEqual(await store.list('First'), [first]);
	await store.rename('First', '新标题');
	assert.deepEqual(await store.list('First'), [{ ...first, title: '新标题' }]);
	for (const id of ['first', 'First-2', '..', 'CON', 'First/child', '']) assert.deepEqual(await store.list(id), []);
	await symlink(join(root, 'First'), join(root, 'alias'), 'junction');
	assert.deepEqual(await store.list('alias'), []);
	await writeFile(join(root, 'First', 'First.seg3.jsonl'), '{}\n');
	await assert.rejects(store.list('First'), /缺少分段/u);
});

void test('列表和单读都须逐次检查私有目录，祖先链接和后来放宽的目录权限不能被复用', async (t) => {
	const { directory } = await fixture(t);
	const base = await realpath(directory);
	const parent = join(base, '资料-é');
	await mkdir(parent, { mode: 0o700 });
	const root = join(parent, 'conversations');
	const store = createConversationStore(root, undefined, root, undefined, true);
	await store.createEmpty('first', '第一条');
	assert.deepEqual(await store.list('first'), await store.list());
	const indirect = join(base, 'indirect');
	await symlink(base, indirect, 'junction');
	const alias = createConversationStore(join(indirect, '资料-é', 'conversations'), undefined, root, undefined, true);
	await assert.rejects(alias.list(), /私有目录已变化/u);
	await assert.rejects(alias.load('first'), /私有目录已变化/u);
	if (process.getuid) {
		await chmod(root, 0o722);
		await assert.rejects(store.list('first'), /私有目录已变化/u);
		await assert.rejects(store.load('first'), /私有目录已变化/u);
		await chmod(root, 0o700);
		assert.equal((await store.list())[0]?.title, '第一条');
	}
});

void test('并行列出历史和单读跨块的消息时，不会混入其他消息或尾部字节', async t => {
	const { store } = await fixture(t);
	const contents = ['长甲' + '𠮷星'.repeat(47_000), '短乙', '长丙' + '文字'.repeat(22_000)];
	const ids = contents.map((_, i) => 'batch-' + i);
	for (const [i, value] of contents.entries()) {
		const id = ids[i]!;
		await store.append(id, [start(id, id, value), messages(id, { role: 'user', content: value },
			{ role: 'assistant', content: value }), { type: 'finish', taskId: id, status: 'done', turn: 1 }]);
	}
	const [left, right, selected, loaded] = await Promise.all([
		store.list(), store.list(), Promise.all(ids.map(id => store.list(id))), Promise.all(ids.map(id => store.load(id))),
	]);
	assert.equal(left.length, ids.length);
	assert.deepEqual(right, left);
	for (const [i, id] of ids.entries()) {
		const summary = left.find(item => item.id === id)!;
		assert.deepEqual(selected[i], [summary]);
		assert.equal(summary.title, contents[i]!.slice(0, 80));
		assert.equal(summary.latestReply, contents[i]!.slice(0, 320) + (contents[i]!.length > 320 ? '…' : ''));
		assert.equal(loaded[i]!.runs[0]!.state.messages.at(-1)?.content, contents[i]);
	}
});

void test('同一条长消息在英文、跨块字符和内嵌 BOM 间切换，下一条消息仍能独立还原', async t => {
	const { directory, store } = await fixture(t);
	const id = 'long-mixed';
	const row = (content: string) => JSON.stringify(messages('t', { role: 'assistant', content }));
	const prefix = Buffer.byteLength(row('标记').split('标记')[0]!);
	const boundary = 3 * 65_536;
	const first = 'a'.repeat(boundary - prefix - 1) + '𠮷' + 'b'.repeat(boundary * 2) + '\uFEFF正文\r\n🧭';
	const second = '文字'.repeat(40_000) + 'z'.repeat(boundary) + '\uFEFF末尾';
	await writeFile(join(directory, id + '.jsonl'), [
		JSON.stringify(start(id, 't', '检查长消息')), row(first), row(second),
		JSON.stringify({ type: 'finish', taskId: 't', status: 'done', turn: 1 }),
		row('没有换行的末条不应回放'),
	].join('\n'));
	const [snapshot, summaries] = await Promise.all([store.load(id), store.list(id)]);
	assert.deepEqual(snapshot.runs[0]!.state.messages.map(message => message.content), [first, second]);
	assert.equal(summaries[0]?.latestReply, second.slice(0, 320) + '…');
});

void test('四字节字符跨越首个读取块的三个位置时，保留整行并忽略末尾未完成的记录', async t => {
	const { directory, store } = await fixture(t);
	const id = 'first-block';
	const row = (content: string) => JSON.stringify(messages('t', { role: 'assistant', content }));
	const prefix = Buffer.byteLength(row('标记').split('标记')[0]!);
	const expected = [1, 2, 3].map(bytes => 'a'.repeat(65_536 - prefix - bytes) + '🧩' + '\uFEFF结尾');
	const complete = [JSON.stringify(start(id, 't', '校验完整消息')), ...expected.map(row), row('后续消息')].join('\n') + '\n';
	const incomplete = Buffer.from(row('x'.repeat(65_536) + '🧩')).subarray(0, prefix + 65_536 + 2);
	await writeFile(join(directory, id + '.jsonl'), Buffer.concat([Buffer.from(complete), incomplete]));
	const snapshot = await store.load(id);
	assert.deepEqual(snapshot.runs[0]!.state.messages.map(message => message.content), [...expected, '后续消息']);
	assert.equal((await store.list(id))[0]?.latestReply, '后续消息');
});

void test('单段回放同时恢复摘要，保留第一条指令、末次回复、手动标题、归档和编辑后的队首', async t => {
	const { directory, store } = await fixture(t);
	const restore = async (id: string) => {
		const pending: Promise<ConversationSummary | undefined>[] = [];
		const snapshot = await store.load(id, summary => pending.push(summary));
		const summaries = await Promise.all(pending);
		assert.deepEqual(snapshot, await store.load(id));
		assert.deepEqual(summaries, await store.list(id));
		assert.equal(summaries.length, 1);
		return summaries[0]!;
	};
	const id = 'selected';
	await store.append(id, [
		start(id, 'first', '最早指令'), messages('first', { role: 'assistant', content: '改写前' }),
		{ type: 'finish', taskId: 'first', status: 'done', turn: 1 },
		{ type: 'truncate-from', taskId: 'first' },
		start(id, 'edited', '改写指令'), messages('edited', { role: 'assistant', content: '改写后' }),
		{ type: 'finish', taskId: 'edited', status: 'done', turn: 1 },
	]);
	const edited = await restore(id);
	assert.equal(edited.title, '最早指令');
	assert.equal(edited.latestReply, '改写后');
	await store.rename(id, '手动标题');
	await store.setArchived(id, true);
	const named = await restore(id);
	assert.equal(named.title, '手动标题');
	assert.equal(named.archived, true);

	const waiting = 'waiting';
	await store.append(waiting, [
		{ type: 'queue-add', message: queued(waiting, 'a', '第一条') },
		{ type: 'queue-add', message: queued(waiting, 'b', '第二条') },
		{ type: 'queue-edit', messageId: 'b', instruction: '新队首' },
		{ type: 'queue-reorder', messageIds: ['b', 'a'] },
	]);
	assert.equal((await restore(waiting)).title, '新队首');

	// 多段列表只处理首尾，不能把全量回放的中间段当成摘要来源。
	await writeFile(join(directory, id + '.seg2.jsonl'), JSON.stringify({ type: 'segment', segment: 2, firstSeq: 9, at: 8, seq: 9 }) + '\n', { mode: 0o600 });
	const snapshot = await store.load(id, () => assert.fail('多段摘要应独立读取'));
	assert.deepEqual(snapshot, await store.load(id));
	const [multi] = await store.list(id);
	assert.equal(multi?.title, named.title);
	assert.equal(multi?.archived, true);
});

void test('磁盘回放允许跳过显式声明的未知记录，单条严格校验、损坏的已知记录和未知必读记录仍会失败', async t => {
	const { directory, store } = await fixture(t);
	const id = 'unknown';
	await store.append(id, [start(id, 'item', '仍然保留')]);
	const path = join(directory, id + '.jsonl');
	const unknown = JSON.stringify({ type: 'unrecognized', sk: true, detail: { name: '未知' } });
	assert.throws(() => parseConversationEntry(unknown, 1));
	await appendFile(path, unknown + '\n');
	assert.equal((await store.load(id)).runs.length, 1);
	const valid = await readFile(path, 'utf8');
	for (const line of [
		'{"type":"unrecognized","sk":false}', '{"type":"start","sk":true}',
		'{"detail":{"type":"finish"},"type":"unrecognized","sk":true}', '非法 JSON',
	]) {
		await writeFile(path, valid + line + '\n');
		let called = false;
		await assert.rejects(store.load(id, () => { called = true; }), /记录/);
		assert.equal(called, false);
		assert.equal((await store.list(id))[0]?.title, '无法读取对话标题');
	}
});

void test('找到首条依据后停止读取当前与后续分段，完整回放仍严格校验', async t => {
	const { directory, store } = await fixture(t);
	const result = {
		id: 'b50b8242-cd9d-46d7-ad51-8ad38fcabb05', name: 'Bash', status: 'success',
		command: 'printf saved', startedAt: 10, finishedAt: 20, exitCode: 0, content: 'saved',
	} as const;
	for (const id of ['broken-line', 'broken-segment']) {
		await writeFile(join(directory, id + '.jsonl'), JSON.stringify(start(id, 'task', '已开始')) + '\n');
		if (id === 'broken-line') await appendFile(join(directory, id + '.jsonl'), '{oops}\n');
		await writeFile(join(directory, id + '.seg2.jsonl.gz'), 'not a compressed file');
		assert.equal(await store.workspaceLocked!(id), true);
		await store.shellJobHistory.save(id, result);
		assert.deepEqual(await store.shellJobHistory.list(id), [result]);
		if (id === 'broken-line') await assert.rejects(store.getQueued(id), /第 2 行/u);
		else await assert.rejects(store.getQueued(id), { code: 'Z_DATA_ERROR' });
	}
});

void test('读取本身和后续回放分别失败时，关闭错误的优先级与逐条回放一致', async t => {
	const { directory, store } = await fixture(t);
	const open = fs.open;
	const failure = new Error('关闭失败');
	let current = '', closed = 0;
	t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
		const file = await open(...args);
		if (args[0] === current) {
			const close = file.close.bind(file);
			file.close = async () => {
				await close();
				closed++;
				throw failure;
			};
		}
		return file;
	});
	for (const archived of [false, true]) {
		const id = archived ? 'archive' : 'plain';
		current = join(directory, id + (archived ? '.jsonl.gz' : '.jsonl'));
		const save = (line: string) => writeFile(current, archived ? gzipSync(line + '\n') : line + '\n');
		await save('{broken');
		await assert.rejects(store.getQueued(id), error => error === failure);
		await save(JSON.stringify({ type: 'queue-edit', messageId: 'missing', instruction: '修改' }));
		await assert.rejects(store.getQueued(id), /找不到要编辑的排队消息/u);
		await save(JSON.stringify(start(id, 'first', '已开始')));
		await assert.rejects(store.workspaceLocked!(id), error => error === failure);
	}
	assert.equal(closed, 6);
});

void test('标题临时文件同步后或旧标题关闭前出现外部修改，改名必须保留并发版本', async t => {
	for (const pause of ['sync', 'close']) for (const replace of [false, true]) {
		const { directory, store } = await fixture(t);
		await store.createEmpty('target', 'original');
		const [expected] = await store.list();
		assert.ok(expected);
		const path = join(directory, 'target.title');
		let hit = false;
		const interfere = async () => {
			hit = true;
			if (replace) await fs.rename(path, path + '.old');
			await writeFile(path, 'concurrent');
		};
		const open = fs.open;
		const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			const file = await open(...args);
			if (pause === 'sync' && String(args[0]).endsWith('.tmp')) {
				const sync = file.sync.bind(file);
				file.sync = async () => { await sync(); await interfere(); };
			}
			if (pause === 'close' && args[0] === path) {
				const close = file.close.bind(file);
				file.close = async () => { await interfere(); await close(); };
			}
			return file;
		});
		try { await assert.rejects(store.rename('target', 'mine', expected), /对话已变化/u); }
		finally { hook.mock.restore(); }
		assert.ok(hit);
		assert.equal((await createConversationStore(directory).list())[0]?.title, 'concurrent');
	}
});

void test('分叉回读失败时必须先撤下主记录，清理中断不能留下失去工作区的可见分叉', async t => {
	const { directory } = await fixture(t);
	const root = join(await realpath(directory), 'conversations');
	const store = createConversationStore(root, undefined, root, undefined, true);
	await store.createEmpty('source');
	const inherited = { workspace: { mode: 'directory' as const, path: root }, locked: true as const };
	const { rename, open, rm } = fs;
	let primary = '', replay = false, cleanup = false;
	const move = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
		await rename(...args);
		if (String(args[1]).endsWith('.jsonl')) primary = String(args[1]);
	});
	const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
		if (primary && args[0] === primary && !replay) { replay = true; throw new Error('readback'); }
		return open(...args);
	});
	const remove = t.mock.method(fs, 'rm', async (...args: Parameters<typeof rm>) => {
		if (primary && args[0] === dirname(primary)) {
			cleanup = true;
			await fs.unlink(primary.replace(/\.jsonl$/u, '.workspace.json'));
			throw new Error('partial cleanup');
		}
		return rm(...args);
	});
	try {
		await assert.rejects(store.fork('source', undefined, undefined, inherited), /readback/u);
		assert.ok(replay && cleanup);
		await assert.rejects(fs.stat(primary), { code: 'ENOENT' });
		assert.deepEqual((await store.list()).map(row => row.id), ['source']);
	} finally { remove.mock.restore(); hook.mock.restore(); move.mock.restore(); }
});
