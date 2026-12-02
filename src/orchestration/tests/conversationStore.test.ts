import { runProgressFilename } from '../storage/paths';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { AuxiliaryUsage, ConversationEntry, Message, ModelService, QueuedMessage, SubagentRecord } from '../../types';
import { createConversationStore } from '../storage/conversationStore';
import { replayConversation } from '../storage/taskStore';
import { conversationHistory } from '../context/conversationHistory';

import { guardModelConnection, queuedModelDestination } from '../settings/modelConnection';
import { manualConversationSummary } from '../context/manualConversationSummary';
import { createSubagentController } from '../subagents/controller';
import { normalizeSettings } from '../settings/defaults';
import { conversationMetrics, runUsage } from '../../interaction/chatMetrics';
import { restoreExecution, withSummaryUsage } from '../../interaction/context';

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

void test('an automatic report is saved once after its receipt and all its child runs finish', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'automatic-report';
	const main = start(id, 'main', '分别整理两个主题');
	const agents = ['agent-one', 'agent-two'];
	await store.append(id, [main, ...agents.flatMap((agentId) => [
		subagent(agentId, { kind: 'create', agent: {
			id: agentId, rootTaskId: main.task.id, name: agentId, role: 'default', model: main.model,
		} }),
		subagent(agentId, { kind: 'run', entry: start(id, `work-${agentId}`, '整理主题') }),
	])]);
	const sendReport: ConversationEntry = { type: 'subagent-report', taskId: main.task.id,
		report: { content: '## 主题一\n\n第一份结果\n\n## 主题二\n\n第二份结果', sentAt: 10 } };
	const receipt = (deliveryAgents: string[]) =>
		messages(main.task.id, { role: 'assistant', content: '已收到。', local: true, deliveryAgents });
	await assert.rejects(store.append(id, [receipt([agents[0]!, agents[0]!])]), /收件确认的格式无效/);
	await assert.rejects(store.append(id, [messages(main.task.id, { role: 'assistant', content: '未授权', deliveryAgents: agents })]),
		/收件确认的格式无效/);
	await assert.rejects(store.append(id, [receipt(['missing'])]), /关联的后台任务无效/);
	await store.append(id, [receipt(agents)]);
	const finish = (agentId: string, runId = `work-${agentId}`) => subagent(agentId, { kind: 'run',
		entry: { type: 'finish', taskId: runId, status: 'done', turn: 1 } });
	// 第一份分工开始返工，第二次运行结束前不能按第一稿汇总。
	await store.append(id, [finish(agents[0]!), subagent(agents[0]!, { kind: 'run', entry: start(id, 'rework-one', '返工') })]);
	await assert.rejects(store.append(id, [sendReport]), /任务或记录顺序无效/);
	await store.append(id, [{ type: 'finish', taskId: main.task.id, status: 'done', turn: 0, finishedAt: 4 }]);
	await assert.rejects(store.append(id, [sendReport]), /任务或记录顺序无效/);

	// 下一轮已经开始时，报告仍回到最初给出收件确认的任务。
	const later = start(id, 'later', '另一个问题');
	await store.append(id, [later, finish(agents[1]!)]);
	await assert.rejects(store.append(id, [sendReport]), /任务或记录顺序无效/);
	await store.append(id, [finish(agents[0]!, 'rework-one')]);
	await assert.rejects(store.append(id, [{ ...sendReport, report: { content: ' ', sentAt: 10 } }]), /回传的格式无效/);
	await assert.rejects(store.append('other-chat', [sendReport]), /任务或记录顺序无效/);
	await assert.rejects(store.append(id, [subagent(agents[0]!, { kind: 'run', entry: sendReport } as unknown as SubagentRecord)]),
		/子 Agent 记录格式无效/);
	const results = await Promise.allSettled([store.append(id, [sendReport]), store.append(id, [sendReport])]);
	assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected']);

	const reopened = createConversationStore(directory);
	const [first, second] = (await reopened.load(id)).runs;
	assert.equal(first?.state.status, 'done');
	assert.equal(first?.state.finishedAt, 4);
	assert.deepEqual(first?.state.messages[0]?.deliveryAgents, agents);
	assert.deepEqual(first?.subagentReport, sendReport.report);
	assert.equal(second?.subagentReport, undefined);

	const prefix = await reopened.fork(id, main.task.id);
	assert.equal(prefix.runs[0]?.subagentReport, undefined);
	const branch = await reopened.fork(id, later.task.id);
	assert.deepEqual(branch.runs[0]?.subagentReport, sendReport.report);
	await reopened.replaceFrom(id, main.task.id, [start(id, 'replacement', '更换原任务')]);
	await assert.rejects(store.append(id, [sendReport]), /任务或记录顺序无效/);
	assert.equal((await reopened.load(id)).runs[0]?.subagentReport, undefined);
	assert.deepEqual((await reopened.load(branch.id)).runs[0]?.subagentReport, sendReport.report);
});

function pendingReport(id: string) {
	const parent = start(id, 'main', '主题'.repeat(230));
	const model = parent.model;
	const origin = 'https://example.test';
	const modelConnection: ModelService['modelConnection'] = () => ({ baseUrl: origin, api: 'openai-completions', source: 'configured' });
	const reportDestination = queuedModelDestination(model, modelConnection);
	const entries: ConversationEntry[] = [parent,
		subagent('worker', { kind: 'create', modelOrigin: origin, reportDestination, agent: { id: 'worker', rootTaskId: 'main', name: '资料', role: 'worker', model } }),
		subagent('worker', { kind: 'run', entry: start(id, 'child', '查资料') }),
		subagent('worker', { kind: 'run', entry: messages('child', { role: 'assistant', content: '已核对' }) }),
		subagent('worker', { kind: 'run', entry: { type: 'finish', taskId: 'child', status: 'done', turn: 1 } }),
		messages('main', { role: 'assistant', content: '收件回执', local: true, deliveryAgents: ['worker'] }),
		{ type: 'finish', taskId: 'main', status: 'done', turn: 1 },
	];
	return { model, origin, modelConnection, reportDestination, entries };
}

for (const replace of [false, true]) {
	void test(replace ? '编辑移除主任务时取消它正在等待的汇总，不向新任务添加回执'
		: '关闭插件后后台汇总只保存已发出的一次用量，迟到回执不会覆盖估算', { timeout: 5000 }, async (t) => {
		const { store, directory } = await fixture(t);
		const id = 'stopped-report';
		const { model, origin, modelConnection, entries } = pendingReport(id);
		await store.append(id, entries);
		const settings = normalizeSettings({ ...model, providerModels: { [model.providerId]: [model.model] } });
		let started = () => {};
		const pending = new Promise<void>((resolve) => { started = resolve; });
		let sends = 0;
		let reportSignal: AbortSignal | undefined;
		const service: Pick<ModelService, 'send' | 'modelOrigin' | 'modelConnection'> = {
			modelOrigin: () => origin, modelConnection,
			async send(request, onUsage) {
				reportSignal = request.signal;
				await request.beforeSend?.(origin + '/chat');
				await request.onTransmission?.(origin + '/chat');
				sends++;
				onUsage?.({ estimatedUsage: { prompt: 17 }, usageStatus: 'provisional' });
				started();
				await new Promise<void>((resolve) => request.signal!.addEventListener('abort', () => resolve(), { once: true }));
				onUsage?.({ reportedUsage: { prompt: 99 }, usageStatus: 'final' });
				throw request.signal!.reason;
			},
		};
		const controller = createSubagentController(settings, store, () => assert.fail('子任务已完成'), (value) => value, service);
		t.after(() => controller.dispose());
		await controller.controls.load(id);
		await pending;
		const preview = controller.controls.snapshot(id).reportUsage?.main;
		assert.ok(preview?.id);
		assert.equal(preview.estimatedUsage?.prompt, 17);
		const before = (await store.load(id)).runs[0]!.state;
		const visible = withSummaryUsage(before, preview);
		assert.equal(runUsage(visible)?.count, 1);
		assert.equal(conversationMetrics([visible]).usage?.partial?.prompt?.value, 17);
		await controller.reload(id);
		assert.equal(sends, 1);
		assert.deepEqual(controller.controls.snapshot(id).reportUsage?.main, preview);
		if (replace) {
			await store.replaceFrom(id, 'main', [start(id, 'replacement', '新任务')]);
			await controller.reload(id);
			assert.equal(reportSignal?.aborted, true);
			assert.equal(sends, 1);
			assert.equal(controller.controls.snapshot(id).reportUsage?.main, undefined);
			assert.equal((await store.load(id)).runs[0]!.state.auxiliaryUsage, undefined);
			return;
		}
		const stored = new Promise<void>((resolve) => {
			const unsubscribe = controller.controls.subscribe(id, () => { unsubscribe(); resolve(); });
		});
		controller.dispose();
		await stored;
		const state = (await createConversationStore(directory).load(id)).runs[0]!.state;
		assert.deepEqual(state.auxiliaryUsage, [preview]);
		assert.equal(runUsage(state)?.count, 1);
		assert.equal(withSummaryUsage(state, preview), state);
		const reopened = createSubagentController({ ...settings, disabledProviderIds: [model.providerId] }, store,
			() => assert.fail('不应重启子任务'), (value) => value, service);
		t.after(() => reopened.dispose());
		const ready = new Promise<void>((resolve) => {
			const unsubscribe = reopened.controls.subscribe(id, () => {
				if (reopened.controls.snapshot(id).reports?.main) { unsubscribe(); resolve(); }
			});
		});
		await reopened.controls.load(id);
		await ready;
		assert.equal(sends, 1);
		assert.equal(reopened.controls.snapshot(id).reportUsage?.main, undefined);
		assert.deepEqual((await store.load(id)).runs[0]!.state.auxiliaryUsage, [preview]);
	});
}

void test('后台汇总、进展小结和分批整理共享同一用量记录，重开与复用不额外计数', { timeout: 5000 }, async (t) => {
	const { store, directory } = await fixture(t);
	const id = 'summary-chat';
	const { model, origin, modelConnection, reportDestination, entries } = pendingReport(id);
	await store.append(id, entries);
	const sent: string[] = [];
	const service: Pick<ModelService, 'send' | 'modelOrigin' | 'modelConnection' | 'contextLimits'> = {
		modelConnection, modelOrigin: () => origin,
		contextLimits: () => ({ contextWindow: 4096, maxTokens: 512 }),
		async send(request, onUsage) {
			await request.beforeSend?.(origin + '/chat');
			await request.onTransmission?.(origin + '/chat');
			onUsage?.({ estimatedUsage: { prompt: 21 }, usageStatus: 'provisional' });
			sent.push(request.messages[0]!.content);
			return { content: '正式的汇总结论', toolCalls: [], stopReason: 'end', reportedUsage: { total: 10 },
				raw: { role: 'assistant', provider: 'test', api: 'openai-completions', model: 'test', content: [], timestamp: 1, stopReason: 'stop',
					usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
		},
	};
	const settings = normalizeSettings({ ...model, providerModels: { [model.providerId]: ['another', model.model] } });
	const checkModel = guardModelConnection(settings, model);
	for (const changes of ['disabled', 'changed', 'legacy'] as const) {
		const copy = changes + '-summary';
		const records: ConversationEntry[] = [
			start(copy, 'main', '原问题'),
			subagent('worker', { kind: 'create', modelOrigin: origin, reportDestination: changes === 'legacy' ? undefined : reportDestination,
				agent: { id: 'worker', rootTaskId: 'main', name: '资料', role: 'worker', model } }),
			subagent('worker', { kind: 'run', entry: start(copy, 'child', '查资料') }),
			subagent('worker', { kind: 'run', entry: messages('child', { role: 'assistant', content: '本地完成的原稿' }) }),
			subagent('worker', { kind: 'run', entry: { type: 'finish', taskId: 'child', status: 'done', turn: 1 } }),
			messages('main', { role: 'assistant', content: '已收到', local: true, deliveryAgents: ['worker'] }),
			{ type: 'finish', taskId: 'main', status: 'done', turn: 1 },
		];
		await store.append(copy, records);
		const restored = createSubagentController({ ...settings, disabledProviderIds: changes === 'disabled' ? [model.providerId] : [] },
			store, () => assert.fail('不应重启已完成的子任务'), (value) => value, {
				...service, modelConnection: changes === 'changed' ? () => ({ ...modelConnection(model.providerId, model.model), baseUrl: origin + '/other' }) : modelConnection,
			});
		const ready = new Promise<void>((resolve) => {
			const unsubscribe = restored.controls.subscribe(copy, () => {
				if (restored.controls.snapshot(copy).reports?.main) { unsubscribe(); resolve(); }
			});
		});
		await restored.controls.load(copy);
		await ready;
		assert.equal(restored.controls.snapshot(copy).reportUsage?.main, undefined);
		restored.dispose();
		assert.match((await store.load(copy)).runs[0]?.subagentReport?.content ?? '', /本地完成的原稿/u);
		assert.equal(sent.length, 0);
	}
	const controller = createSubagentController(settings, store, () => assert.fail('不应重启已完成的子任务'), (value) => value, service);
	t.after(() => controller.dispose());
	let preview: AuxiliaryUsage | undefined;
	const ready = new Promise<void>((resolve) => {
		const unsubscribe = controller.controls.subscribe(id, () => {
			const snapshot = controller.controls.snapshot(id);
			if (snapshot.reportUsage?.main?.estimatedUsage?.prompt === 21) preview = snapshot.reportUsage.main;
			if (snapshot.reports?.main) { unsubscribe(); resolve(); }
		});
	});
	await controller.controls.load(id);
	await ready;
	const record = (taskId: string, usage: AuxiliaryUsage) => store.append(id, [{ type: 'auxiliary-usage', taskId, usage }]);
	const snapshot = await store.load(id);
	assert.equal(sent.length, 1);
	assert.ok(preview?.id);
	const settled = controller.controls.snapshot(id).reportUsage?.main;
	assert.equal(settled?.id, preview.id);
	assert.equal(settled.reportedUsage?.total, 10);
	assert.deepEqual(snapshot.runs[0]?.state.auxiliaryUsage, [settled]);
	const smallModel: Pick<ModelService, 'send' | 'contextLimits'> = {
		contextLimits: () => ({ contextWindow: 2300, maxTokens: 250 }),
		send: (request, onUsage) => service.send(request, () => {
			onUsage?.({ reportedUsage: { total: 3 }, usageStatus: 'provisional' });
			onUsage?.({ reportedUsage: { total: 6 }, usageStatus: 'provisional' });
		}),
	};
	const ids = new Set<string>();
	const base = snapshot.runs[0];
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
	await controller.reload(id);
	assert.equal(controller.controls.snapshot(id).reportUsage?.main, undefined);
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
	const { history, manualSummary } = conversationHistory(original);
	assert.doesNotMatch(JSON.stringify(history), /过时记录/u);
	assert.match(JSON.stringify(history), /新内容/u);
	assert.equal(manualSummary, summary.text);
	assert.equal((await reopened.fork(id, 'old')).manualCompaction, undefined);
	const branch = await reopened.fork(id, 'middle');
	assert.deepEqual((await reopened.load(branch.id)).manualCompaction, summary);
	await reopened.setArchived(id, false);
	assert.equal((await reopened.list()).find((row) => row.id === id)?.archived, undefined);
	await reopened.replaceFrom(id, 'middle', [start(id, 'revised', '改为周一发布')]);
	assert.equal((await reopened.load(id)).manualCompaction, undefined);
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
