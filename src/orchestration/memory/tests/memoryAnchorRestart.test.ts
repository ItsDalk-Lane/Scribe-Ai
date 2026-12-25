import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConversationStore, Message, ModelRequest, RunContext } from '../../../types';
import { createContextBuilder, inputBytes, taskMessage } from '../../context/contextBuilder';
import { conversationHistory } from '../../context/conversationHistory';
import { createRunPromptContext, type PromptCheckpoint } from '../../context/promptContext';
import { type SavedContextDelivery } from '../../context/contextDelivery';
import { promptText } from '../../context/promptXml';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { createConversationStore } from '../../storage/conversationStore';
import { ask, fixture, restart, scripted, type RestartOptions, type Store } from '../../../runtime/tests/deliveryFixture';
import { createConversationSourceRef } from '../sources';
import { createLongTermMemoryService, type LongTermMemoryService, type MemoryRun } from '../runtime';
import { memoryRef, memoryReminderMessage } from '../render';
import { memoryRecipientBinding } from '../grant';
import type { MemoryStore } from '../store';
import type { SavedRun } from '../../../types';

async function appendConversation(store: ConversationStore, id: string, instruction: string) {
	const taskId = 'task-' + id;
	await store.append(id, [
		{ type: 'start', task: { id: taskId, request: { conversationId: id, instruction, refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
			model: { providerId: 'p', model: 'm' } },
		{ type: 'messages', taskId, messages: [{ role: 'user', content: instruction }, { role: 'assistant', content: '旧回复' }] },
		{ type: 'finish', taskId, status: 'done', turn: 1 },
	]);
	return createConversationSourceRef(store, { conversationId: id, kind: 'conversation' });
}

// 旧服务的写入队列与向量清理必须先于夹具目录释放完成。
async function legacyFixture(t: import('node:test').TestContext) {
	const services: LongTermMemoryService[] = [];
	t.after(async () => {
		for (const value of services) value.dispose();
		await Promise.all(services.map(value => value.whenStopped?.() ?? Promise.resolve()));
	});
	const root = await fixture(t);
	return { ...root, create: (options: Parameters<typeof createLongTermMemoryService>[0]) => {
		const value = createLongTermMemoryService(options);
		services.push(value);
		return value;
	} };
}

const instruction = '数据库迁移失败怎么办';
const body = '先备份再回滚';
/** 预置旧开关，测试升级时旧偏好不会变成新授权。 */
const withMemory: NonNullable<RestartOptions['settings']> = (settings) => { settings.memory = { ...settings.memory, enabled: true }; };

/** 预置另一段已提交会话的有效旧经验，验证即使可读也不再自动召回。 */
async function seed(t: import('node:test').TestContext) {
	const { app, cwd, create } = await legacyFixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const enabled = { value: true };
	// 每次调用都新建服务：内存里的临时引用表是空的，相当于一次重启。
	const service = () => create({ vaultRoot: cwd, enabled: () => enabled.value, conversationStore: store });
	const writer = service();
	const entries = await writer.storeFor(cwd);
	const entry = await entries.save({
		category: 'experience', title: '数据库迁移失败处理', summary: body,
		experience: { success: '先备份数据库', steps: ['备份', '迁移'] }, result: '迁移成功', verification: '已核对',
		sources: [source],
	});
	await writer.pruneVectors();
	return { app, cwd, store, entries, entry, enabled, service };
}

/** 请求里的记忆提醒，连同它在消息里的位置。 */
function reminders(request: ModelRequest) {
	return request.messages.flatMap((message, index) => {
		const nested = message.promptSections?.flatMap(({ nested }) => nested ?? []) ?? [];
		return nested.length ? [{ index, ids: (JSON.parse(nested[0]!.text) as { id: string }[]).map(({ id }) => id) }] : [];
	});
}
/** 动态提醒/常驻记忆块不进入会话历史：核对去掉这些块后的历史前缀仍逐字节保留。 */
function assertHistoryPrefix(previous: ModelRequest, next: ModelRequest, what: string) {
	const stable = (messages: Message[]) => messages.filter((message) => !message.transient
		&& !message.promptSections?.some((section) => section.tag === 'memory-index' || section.nested?.some((child) => child.tag === 'memories')));
	const before = stable(previous.messages);
	const after = stable(next.messages);
	assert.ok(after.length >= before.length, `${what}：历史消息不应丢失`);
	assert.deepEqual(after.slice(0, before.length), before, `${what}：去除记忆相关块后的历史前缀保持稳定`);
}

const delivered = async (store: Store, id: string) => (await store.load(id)).runs.flatMap((run) => run.deliveries ?? []);
const memoryRecords = (records: readonly SavedContextDelivery[]) => records.flatMap((record) => record.kind === 'memory' ? [record] : []);

/** 记下每次为哪个锚点检索；重启后的运行时不应再为旧问题检索。 */
function spying(service: LongTermMemoryService, calls: string[]) {
	const createRun = service.createRun.bind(service);
	service.createRun = (input) => {
		const run = createRun(input);
		const recall = run.recall.bind(run);
		run.recall = (request) => { calls.push(request.key); return recall(request); };
		return run;
	};
	return service;
}

void test('旧版提醒跨轮与重启均不再注入，不写旧引用，不为旧问题重新检索', async t => {
	const { app, entry, service, store } = await seed(t);
	const live = scripted(['第一轮完成。', '第二轮完成。']);
	const before = restart(app, { service: live.service, memory: service(), settings: withMemory });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const first = await ask(before.sessions, id, instruction);
	const firstRequest = live.requests[0]!;
	assert.equal(reminders(firstRequest).length, 0);
	assert.doesNotMatch(JSON.stringify(firstRequest.messages), new RegExp(body, 'u'));

	await ask(before.sessions, id, '换个话题继续。');
	const continued = live.requests[1]!;
	assertHistoryPrefix(firstRequest, continued, '普通续聊');
	assert.deepEqual(reminders(continued).map(({ ids }) => ids), reminders(firstRequest).map(({ ids }) => ids), '同一经验的提醒只在最末临时尾块出现一次');
	assert.doesNotMatch(JSON.stringify(continued.messages), new RegExp(body, 'u'));
	let records = await delivered(store, id);
	assert.deepEqual(memoryRecords(records), []);
	assert.ok(first.taskId && entry.id);
	assert.ok(!JSON.stringify(records).includes(entry.id));

	// 重启后仍不得启动旧服务。
	const calls: string[] = [];
	const reopened = scripted(['第三轮完成。', '第四轮完成。']);
	const after = restart(app, { service: reopened.service, memory: spying(service(), calls), settings: withMemory });
	t.after(() => after.sessions.dispose());
	const second = await ask(after.sessions, id, instruction);
	assertHistoryPrefix(continued, reopened.requests[0]!, '重启后');
	assert.deepEqual(reminders(reopened.requests[0]!).map(({ ids }) => ids), reminders(firstRequest).map(({ ids }) => ids));
	assert.deepEqual(reminders(reopened.requests[0]!), []);
	assert.notEqual(first.taskId, second.taskId);
	assert.deepEqual(calls, [], '没有为任何输入执行旧检索');
	await ask(after.sessions, id, '继续。');
	assertHistoryPrefix(reopened.requests[0]!, reopened.requests[1]!, '重启后再次续聊');
	records = await delivered(after.store, id);
	assert.deepEqual(memoryRecords(records), []);
});

for (const scenario of ['条目被删除', '来源被撤回', '长期记忆被禁用', '换了模型接收方'] as const) {
	void test(`记忆提醒复核：${scenario}后不再回放，不泄漏正文`, async t => {
		const { app, entry, entries, enabled, service } = await seed(t);
		const live = scripted(['第一轮完成。']);
		const before = restart(app, { service: live.service, memory: service(), settings: withMemory });
		t.after(() => before.sessions.dispose());
		const id = await before.sessions.createConversation();
		await ask(before.sessions, id, instruction);
		assert.equal(reminders(live.requests[0]!).length, 0);

		if (scenario === '条目被删除') await entries.delete(entry.id);
		if (scenario === '来源被撤回') await entries.withdrawSource(entry.evidence[0]!.source, 'source-deleted');
		if (scenario === '长期记忆被禁用') enabled.value = false;
		const later = scripted(['好的。']);
		const options: RestartOptions = { service: later.service, memory: service(), settings: withMemory };
		if (scenario === '换了模型接收方') {
			options.settings = (settings) => { withMemory(settings); settings.model = 'another-model'; };
		}
		const after = restart(app, options);
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, id, '继续。');
		assert.deepEqual(reminders(later.requests[0]!), []);
		assert.doesNotMatch(JSON.stringify(later.requests[0]!.messages), /先备份|迁移成功|已核对/u, scenario);
		assert.deepEqual(memoryRecords(await delivered(after.store, id)), []);

		// 换回原来的接收方或重新启用后，仍然有效的提醒照常恢复。
		if (scenario === '长期记忆被禁用' || scenario === '换了模型接收方') {
			if (scenario === '长期记忆被禁用') enabled.value = true;
			const again = scripted(['好的。']);
			const restored = restart(app, { service: again.service, memory: service(), settings: withMemory });
			t.after(() => restored.sessions.dispose());
			await ask(restored.sessions, id, '再继续。');
			assert.deepEqual(reminders(again.requests[0]!), [], '恢复旧配置也不能重新注入');
		}
	});
}

function harness(run: RunContext['memory'], memoryRecords: readonly SavedContextDelivery[], history: Message[],
	writes: SavedContextDelivery[], taskId: string) {
	const workspace = '/vault';
	// 不带常驻索引：基线请求与正式请求只差一条提醒，预算才可控。
	if (run) run.resident = async () => ({ refs: [], trace: [] });
	const task = { id: taskId, status: 'running' as const, createdAt: 0, updatedAt: 0,
		request: { conversationId: 'conv-anchor', instruction, refs: [], workspace: { mode: 'vault' as const, path: workspace } } };
	const ctx = {
		cwd: workspace, vaultRoot: workspace, model: { providerId: 'test', model: 'model-a' },
		task, observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(), memory: run,
		history, historySources: new Map(history.map((message, messageIndex) =>
			[message, { source: { taskId: 'task-a1', messageIndex }, original: message }])),
		delivered: { saved: new Map(memoryRecords.length ? [['task-a1', memoryRecords] as const] : []),
			record: async (pending: SavedContextDelivery[]) => { writes.push(...pending); } },
	} as unknown as RunContext;
	return { ctx, builder: createContextBuilder({ all: () => [], find: () => undefined }) };
}
/** 请求里每条提醒的条目，按出现顺序。 */
const reminderIds = (request: ModelRequest) => request.messages.flatMap(({ promptSections }) => {
	const nested = promptSections?.flatMap(({ nested }) => nested ?? []) ?? [];
	return nested.map((child) => (JSON.parse(child.text) as { id: string; steps?: unknown }[]).map(({ id, steps }) => ({ id, steps })));
});
const measure = (message: Message) => 32 + Buffer.byteLength(JSON.stringify({ role: 'user', content: promptText(message) }));
const anchorKey = 'task:task-a1:initial';

void test('旧完整与精简锚点仍可读取，预算变化与重启均不恢复旧正文', async t => {
	const { cwd, create } = await legacyFixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const service = () => create({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	// 与运行时的工作区一致：条目要落在同一个工作区的记忆库里。
	const entries: MemoryStore = await service().storeFor('/vault');
	// 两条经验的完整形态合计仍在整轮经验预算（缺省 4800 字节）之内；单条的完整形态远大于一条精简结论。
	const longSteps = Array.from({ length: 6 }, (_, index) => `步骤 ${index}：${'检查并验证迁移状态'.repeat(3)}`);
	const role = { category: 'experience' as const, experience: { success: '先备份数据库', steps: longSteps },
		result: '迁移成功', verification: '已核对', sources: [{ ...source, branch: 'branch-old' }] };
	const first = await entries.save({ ...role, title: '数据库迁移失败处理甲', summary: '先备份再回滚甲' });
	const second = await entries.save({ ...role, title: '数据库迁移失败处理乙', summary: '先核对再处理乙' });
	// 只比一条精简结论多出一点：任何一条都放不下完整形态，也放不下两条精简结论。
	const briefTop = Math.max(measure(memoryReminderMessage([first], 'brief')), measure(memoryReminderMessage([second], 'brief')));
	const fullOne = Math.min(measure(memoryReminderMessage([first], 'full')), measure(memoryReminderMessage([second], 'full')));
	assert.ok(measure(memoryReminderMessage([first, second], 'full')) <= 4_800, '预算充足时两条都能以完整形态交付');
	assert.ok(fullOne > briefTop + 200);

	// 在旧码能够放入完整内容的预算下，检查现行产品不生成旧交付。
	const writes: SavedContextDelivery[] = [];
	const opening = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a1' }), [], [], writes, 'task-a1');
	const wide = await opening.builder.build(opening.ctx, [taskMessage(opening.ctx.task.request)], 400_000);
	assert.equal(writes.length, 0, '请求发出之前不写记录');
	await wide.commitTools?.();
	assert.deepEqual(reminderIds(wide), []);
	assert.deepEqual(memoryRecords(writes), []);
	const recipient = memoryRecipientBinding({ providerId: 'test', model: 'model-a' });
	const binding = createHash('sha256').update(JSON.stringify(['/vault', recipient])).digest('hex');
	const legacy: SavedContextDelivery = { kind: 'memory', after: 1, binding, anchors: [
		{ anchorKey, refs: [memoryRef(first), memoryRef(second)], scores: [0.95, 0.84], distilled: false },
	] };
	const original = JSON.stringify(legacy);
	const history: Message[] = [taskMessage(opening.ctx.task.request), { role: 'assistant', content: '已处理。' }];
	const probe = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a2' }), [], history, [], 'task-a2');
	const baseline = await probe.builder.build({ ...probe.ctx, memory: undefined }, [taskMessage(probe.ctx.task.request)], 400_000);
	const tightened: SavedContextDelivery[] = [];
	const tight = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a2' }), [legacy], history, tightened, 'task-a2');
	const squeezed = await tight.builder.build(tight.ctx, [taskMessage(tight.ctx.task.request)], inputBytes(baseline) + briefTop + 40);
	await squeezed.commitTools?.();
	assert.deepEqual(reminderIds(squeezed), []);
	assert.equal(JSON.stringify(legacy), original);
	assert.deepEqual(memoryRecords(tightened), []);
	const brief: SavedContextDelivery = { kind: 'memory', after: 1, binding, anchors: [
		{ anchorKey, refs: [memoryRef(first)], scores: [0.95], distilled: true },
	] };
	const again: SavedContextDelivery[] = [];
	const third = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a3' }), [legacy, brief],
		history, again, 'task-a3');
	const resumed = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 400_000);
	await resumed.commitTools?.();
	assert.deepEqual(reminderIds(resumed), []);
	assert.ok(resumed.messages.some(message => message.content.includes('已处理。')));
	assert.doesNotMatch(JSON.stringify(resumed.messages), /先备份再回滚甲|先核对再处理乙|检查并验证迁移状态/u);
	assert.deepEqual(memoryRecords(again), []);
	assert.equal(JSON.stringify(legacy), original);
});

void test('旧提问与插话保留配对，有无旧授权均不恢复旧锚点', async t => {
	const { cwd, create } = await legacyFixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const service = () => create({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const entries: MemoryStore = await service().storeFor('/vault');
	const role = { category: 'experience' as const, experience: { success: '先备份数据库', steps: ['备份'] },
		result: '迁移成功', verification: '已核对', sources: [{ ...source, branch: 'branch-old' }] };
	const first = await entries.save({ ...role, title: '数据库迁移失败处理甲', summary: '先备份再回滚甲' });
	const second = await entries.save({ ...role, title: '索引重建处理乙', summary: '先重建索引乙' });
	const recipient = memoryRecipientBinding({ providerId: 'test', model: 'model-a' });
	const binding = createHash('sha256').update(JSON.stringify(['/vault', recipient])).digest('hex');
	const records: SavedContextDelivery[] = [{ kind: 'memory', after: 5, binding, anchors: [
		{ anchorKey: 'task:task-a1:initial', refs: [memoryRef(first)], scores: [0.9], distilled: false },
		{ anchorKey: 'steer:insert-1', refs: [memoryRef(second)], scores: [0.8], distilled: false },
	] }];
	const history: Message[] = [taskMessage({ conversationId: 'conv-anchor', instruction, refs: [], memoryGrant: { allowed: true, recipient } }),
		{ role: 'assistant', id: 'assistant:task-a1:1', content: '', toolCalls: [{ id: 'call-1', name: 'Read', input: {} }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Read', content: 'ok' },
		{ role: 'user', id: 'steer:insert-1', content: '顺便说说索引重建', memoryGrant: { allowed: true, recipient } },
		{ role: 'assistant', id: 'assistant:task-a1:2', content: '已处理。' }];
	const writes: SavedContextDelivery[] = [];
	const third = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a2' }), records, history, writes, 'task-a2');
	// 真实入口要求每个锚点自带的授权与当前接收方一致。
	third.ctx.memoryGrantRequired = true;
	third.ctx.task.request.memoryGrant = { allowed: true, recipient };
	const request = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 400_000);
	const positions = reminders(request);
	assert.deepEqual(positions, []);
	assert.equal(request.messages.find(m => m.toolCallId === 'call-1')?.content, 'ok');
	assert.ok(request.messages.some(m => m.content.includes('顺便说说索引重建')));
	assert.doesNotMatch(JSON.stringify(request.messages), /先备份再回滚甲|先重建索引乙/u);
	assert.deepEqual(writes, [], '形式没有变化，不重复写');

	// 插话的授权属于另一个接收方：它的提醒不再回放，原提问的提醒不受影响。
	const historyNow = third.ctx.history!;
	historyNow[3] = { ...historyNow[3]!, memoryGrant: { allowed: true, recipient: 'another-recipient' } };
	third.ctx.historySources = new Map(historyNow.map((message, messageIndex) => [message, { source: { taskId: 'task-a1', messageIndex }, original: message }]));
	const denied = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 400_000);
	assert.deepEqual(reminders(denied), []);
});

void test('紧张预算试组装与最终发送均不得写入旧提醒', async t => {
	const { cwd, create } = await legacyFixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const service = () => create({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const entries: MemoryStore = await service().storeFor('/vault');
	const longSteps = Array.from({ length: 6 }, (_, index) => `步骤 ${index}：${'检查并验证迁移状态'.repeat(3)}`);
	const role = { category: 'experience' as const, experience: { success: '先备份数据库', steps: longSteps },
		result: '迁移成功', verification: '已核对', sources: [{ ...source, branch: 'branch-old' }] };
	const first = await entries.save({ ...role, title: '数据库迁移失败处理甲', summary: '先备份再回滚甲' });
	// 排序并列时按更新时间先后：两次保存隔开一点，对照与试组装的条目顺序才可比。
	await delay(5);
	const second = await entries.save({ ...role, title: '数据库迁移失败处理乙', summary: '先核对再处理乙' });
	const briefTop = Math.max(measure(memoryReminderMessage([first], 'brief')), measure(memoryReminderMessage([second], 'brief')));
	const run = (taskId: string) => service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId });
	// 同分时按更新时间排序，先后保存的两条顺序固定；这里只关心形态（完整或精简）与条目集合。
	const form = (request: ModelRequest) => reminderIds(request).map((entries) => entries.map(({ id, steps }) => [id === first.id ? '甲' : '乙', steps !== undefined]));

	// 对照：预算充足，直接发出，是两条经验的完整形态。
	const expectedWrites: SavedContextDelivery[] = [];
	const control = harness(run('task-a1'), [], [], expectedWrites, 'task-a1');
	const expected = await control.builder.build(control.ctx, [taskMessage(control.ctx.task.request)], 400_000);
	await expected.commitTools?.();
	assert.deepEqual(form(expected), []);

	// 试组装：同一份状态下先按只够一条精简结论的预算组装一次，但不发出。
	const probe = harness(run('task-b1'), [], [], [], 'task-b1');
	const baseline = await probe.builder.build({ ...probe.ctx, memory: undefined }, [taskMessage(probe.ctx.task.request)], 400_000);
	const writes: SavedContextDelivery[] = [];
	const trial = harness(run('task-b1'), [], [], writes, 'task-b1');
	const squeezed = await trial.builder.build(trial.ctx, [taskMessage(trial.ctx.task.request)], inputBytes(baseline) + briefTop + 40);
	assert.deepEqual(reminderIds(squeezed), []);
	assert.deepEqual(writes, [], '试组装不发出就不写记录');

	// 实发和试组装均不写入旧交付。
	const real = await trial.builder.build(trial.ctx, [taskMessage(trial.ctx.task.request)], 400_000);
	await real.commitTools?.();
	assert.deepEqual(form(real), form(expected), '真正发出那次与对照的条目、顺序和形态一致');
	const shape = (records: SavedContextDelivery[]) => memoryRecords(records).map((record) => record.anchors.map(({ refs, distilled }) => [refs.map(({ id }) => id === first.id ? '甲' : '乙'), distilled]));
	assert.deepEqual(shape(writes), shape(expectedWrites));
});

void test('主聊天里未发出的召回不在内存里留下锚点：共用记忆服务的下一个任务不会在历史输入后串入旧提醒', async t => {
	const { cwd, entry, service } = await seed(t);
	// 整个过程共用同一个记忆服务：内存里的临时引用表始终是同一份。
	const shared = service();
	const builder = createContextBuilder({ all: () => [], find: () => undefined });
	const recipient = memoryRecipientBinding({ providerId: 'test', model: 'model-a' });
	const context = (taskId: string, instructionText: string, history: Message[], sourceTaskId: string, writes?: SavedContextDelivery[]) => {
		const task = { id: taskId, status: 'running' as const, createdAt: 0, updatedAt: 0,
			request: { conversationId: 'conv-anchor', instruction: instructionText, refs: [], workspace: { mode: 'vault' as const, path: cwd } } };
		return {
			cwd, vaultRoot: cwd, model: { providerId: 'test', model: 'model-a' }, task, observer: {},
			permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			memory: shared.createRun({ workspacePath: cwd, conversationId: 'conv-anchor', taskId }),
			history, historySources: new Map(history.map((message, messageIndex) => [message, { source: { taskId: sourceTaskId, messageIndex }, original: message }])),
			...(writes && { delivered: { saved: new Map<string, readonly SavedContextDelivery[]>(),
				record: async (pending: SavedContextDelivery[]) => { writes.push(...pending); } } }),
		} as unknown as RunContext;
	};
	const stored = (anchorKey: string) => shared.createRun({ workspacePath: cwd, conversationId: 'conv-anchor', taskId: 'task-probe' }).anchors(recipient, [anchorKey]);

	// 第一个任务召回了经验，但请求没有发出（预览或发送前失败）。
	const writes: SavedContextDelivery[] = [];
	const first = context('task-unsent', instruction, [], 'task-unsent', writes);
	const preview = await builder.build(first, [taskMessage(first.task.request)], 400_000);
	assert.deepEqual(reminders(preview), []);
	assert.ok(!JSON.stringify(preview.messages).includes(entry.id));
	assert.equal(writes.length, 0, '未发出不写会话记录');
	assert.deepEqual(await stored('task:task-unsent:initial'), [], '也未在共用的记忆服务里留下锚点');

	// 下一个任务共用同一个记忆服务：历史里有上一条真实输入，问的是不相关的问题。
	const later: Message[] = [taskMessage(first.task.request), { role: 'assistant', content: '已处理。' }];
	const second = context('task-next', '北京的天气怎样', later, 'task-unsent', writes);
	const next = await builder.build(second, [taskMessage(second.task.request)], 400_000);
	await next.commitTools?.();
	assert.deepEqual(reminders(next), [], '历史输入后没有旧经验提醒，不相关的新问题也没有召回');
	assert.equal(writes.length, 0);

	// 正式派发也不得保留旧提醒。
	const sentWrites: SavedContextDelivery[] = [];
	const sent = context('task-sent', instruction, [], 'task-sent', sentWrites);
	const request = await builder.build(sent, [taskMessage(sent.task.request)], 400_000);
	await request.commitTools?.();
	assert.equal(memoryRecords(sentWrites).length, 0);
	const after = context('task-after', '北京的天气怎样', [taskMessage(sent.task.request), { role: 'assistant', content: '已处理。' }], 'task-sent', []);
	const replayed = await builder.build(after, [taskMessage(after.task.request)], 400_000);
	assert.deepEqual(reminders(replayed), []);
	assert.ok(!JSON.stringify(replayed.messages).includes(entry.id));
	assert.deepEqual(await stored('task:task-sent:initial'), []);

	// 不带记录宿主时也不得写旧临时表。
	const bare = context('task-bare', instruction, [], 'task-bare');
	await builder.build(bare, [taskMessage(bare.task.request)], 400_000);
	assert.equal((await stored('task:task-bare:initial')).length, 0);
});


void test('旧记忆索引与增量检查点不再回放，旧版开关不改变摘要和工具顺序', async t => {
	const { cwd, create } = await legacyFixture(t);
	const enabled = { value: true };
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-exp-source', '旧会话指令');
	const service = () => create({ vaultRoot: cwd, enabled: () => enabled.value, conversationStore: store });
	const writer = service();
	const entries = await writer.storeFor(cwd);
	await entries.save({ category: 'preference', title: '当前偏好标题', summary: '当前常驻索引标记' });
	await entries.save({ category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '迁移成功', verification: '已核对', sources: [source] });
	const workspace = { mode: 'vault' as const, path: cwd };
	const oldRequest = { conversationId: 'conv-legacy-mem', instruction: '旧问题', refs: [], workspace };
	const oldUser = taskMessage(oldRequest);
	const legacyCheckpoints: PromptCheckpoint[] = [
		{ after: 0, key: 'memory-index', section: { tag: 'memory-index', text: 'OLD INDEX SENTINEL 旧开场索引', source: {
			kind: 'memory', path: '.scribe-ai/long-term-memory', fingerprint: 'a'.repeat(64),
		} } },
		{ after: 1, key: 'memory-index', section: { tag: 'memory-index', text: 'OLD INCREMENT SENTINEL 旧增量索引', source: {
			kind: 'memory', path: '.scribe-ai/long-term-memory', fingerprint: 'b'.repeat(64),
		} } },
		{ after: 2, key: 'memory-index', section: { tag: 'system-reminder', text: 'Previously delivered long-term memory index is no longer available.' } },
	];
	const run: SavedRun = { request: oldRequest, model: { providerId: 'test', model: 'model-a' }, promptCheckpoints: legacyCheckpoints,
		state: { taskId: 'task-old', turn: 1, status: 'done', pendingCalls: [], messages: [oldUser, { role: 'assistant', content: '旧回复' }] } };
	const buildWith = async (instruction: string, memory: MemoryRun | undefined) => {
		const request = { conversationId: 'conv-legacy-mem', instruction, refs: [], workspace };
		const ctx = {
			cwd, vaultRoot: cwd, model: { providerId: 'test', model: 'model-a' }, task: { id: 'task-new', status: 'running' as const,
				createdAt: 0, updatedAt: 0, request }, observer: {},
			permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(), memory,
			...conversationHistory({ id: 'conv-legacy-mem', runs: [run] }, false, undefined, cwd),
			manualSummary: '前情摘要标记',
			promptContext: createRunPromptContext([run], undefined, () => Promise.resolve()),
		} as unknown as RunContext;
		return createContextBuilder({ all: () => [], find: () => undefined }).build(ctx, [taskMessage(request)], 200_000);
	};
	// 禁用长期记忆：旧索引/增量/占位都不出现。
	enabled.value = false;
	const disabled = await buildWith('禁用后新问题', service().createRun({ workspacePath: cwd, conversationId: 'conv-legacy-mem', taskId: 'task-new' }));
	const disabledText = disabled.messages.map(promptText).join('\n');
	assert.doesNotMatch(disabledText, /OLD INDEX SENTINEL|OLD INCREMENT SENTINEL|Previously delivered long-term memory index/u);
	assert.doesNotMatch(disabledText, /memory-index|Current preference title|当前常驻索引标记/u);
	assert.equal(disabled.messages.some((message) => message.promptSections?.some((section) => section.tag === 'memory-index')), false);

	// 打开旧开关也不恢复历史注入。
	enabled.value = true;
	const runNow = service().createRun({ workspacePath: cwd, conversationId: 'conv-legacy-mem', taskId: 'task-new' });
	const current = await buildWith('启用后新问题', runNow);
	const currentText = current.messages.map(promptText).join('\n');
	assert.doesNotMatch(currentText, /OLD INDEX SENTINEL|OLD INCREMENT SENTINEL|Previously delivered long-term memory index/u);
	const residentIndexes = current.messages.flatMap((message, index) => message.promptSections?.some((section) => section.tag === 'memory-index') ? [index] : []);
	assert.deepEqual(residentIndexes, []);
	assert.doesNotMatch(currentText, /当前常驻索引标记/u);
	const summaryIndex = current.messages.findIndex((message) => promptText(message).includes('前情摘要标记'));
	const oldQuestion = current.messages.findIndex((message) => promptText(message).includes('旧问题'));
	const newQuestion = current.messages.findIndex((message) => promptText(message).includes('启用后新问题'));
	assert.ok(summaryIndex >= 0 && oldQuestion > summaryIndex && newQuestion > oldQuestion);
	const call: Message = { role: 'assistant', content: '', toolCalls: [{ id: 'call-read', name: 'Read', input: { file_path: 'a.md' } }] };
	const result: Message = { role: 'tool', toolCallId: 'call-read', toolName: 'Read', content: '工具回执' };
	const request = { conversationId: 'conv-legacy-mem', instruction: '数据库迁移失败怎么办', refs: [], workspace };
	const ctx = {
		cwd, vaultRoot: cwd, model: { providerId: 'test', model: 'model-a' }, task: { id: 'task-tail', status: 'running' as const,
			createdAt: 0, updatedAt: 0, request }, observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
		memory: service().createRun({ workspacePath: cwd, conversationId: 'conv-legacy-mem', taskId: 'task-tail' }),
		promptContext: createRunPromptContext([], undefined, () => Promise.resolve()),
	} as unknown as RunContext;
	const tailRequest = await createContextBuilder({ all: () => [], find: () => undefined })
		.build(ctx, [taskMessage(request), call, result], 200_000);
	const tailSynthetic = tailRequest.messages.filter((message) => message.promptSections?.some((section) => section.nested?.some((child) => child.tag === 'memories')));
	assert.equal(tailSynthetic.length, 0);
	assert.equal(tailRequest.messages.find(m => m.toolCallId === 'call-read')?.content, '工具回执');
});
