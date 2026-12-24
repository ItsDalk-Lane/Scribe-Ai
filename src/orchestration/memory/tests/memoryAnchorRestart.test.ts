import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConversationStore, Message, ModelRequest, RunContext } from '../../../types';
import { createContextBuilder, inputBytes, taskMessage } from '../../context/contextBuilder';
import { conversationHistory } from '../../context/conversationHistory';
import { createRunPromptContext, type PromptCheckpoint } from '../../context/promptContext';
import { memoryAnchorKey, type SavedContextDelivery } from '../../context/contextDelivery';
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

const instruction = '数据库迁移失败怎么办';
const body = '先备份再回滚';
/** 与真实插件一致：设置页启用后，提交时冻结的授权才允许本轮使用记忆。 */
const withMemory: NonNullable<RestartOptions['settings']> = (settings) => { settings.memory = { ...settings.memory, enabled: true }; };

/** 带一条已验证经验的记忆库：经验来自另一段已提交的会话，所以当前会话可以自动召回。 */
async function seed(t: import('node:test').TestContext) {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const enabled = { value: true };
	// 每次调用都新建服务：内存里的临时引用表是空的，相当于一次重启。
	const service = () => createLongTermMemoryService({ vaultRoot: cwd, enabled: () => enabled.value, conversationStore: store });
	const entries = await service().storeFor(cwd);
	const entry = await entries.save({
		category: 'experience', title: '数据库迁移失败处理', summary: body,
		experience: { success: '先备份数据库', steps: ['备份', '迁移'] }, result: '迁移成功', verification: '已核对',
		sources: [source],
	});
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

void test('记忆提醒跨轮与重启后在原消息位置恢复：只存引用不存正文，不为旧问题重新检索', async t => {
	const { app, entry, service, store } = await seed(t);
	const live = scripted(['第一轮完成。', '第二轮完成。']);
	const before = restart(app, { service: live.service, memory: service(), settings: withMemory });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const first = await ask(before.sessions, id, instruction);
	const firstRequest = live.requests[0]!;
	assert.equal(reminders(firstRequest).length, 1);
	assert.match(JSON.stringify(firstRequest.messages), new RegExp(body, 'u'));

	await ask(before.sessions, id, '换个话题继续。');
	const continued = live.requests[1]!;
	assertHistoryPrefix(firstRequest, continued, '普通续聊');
	assert.deepEqual(reminders(continued).map(({ ids }) => ids), reminders(firstRequest).map(({ ids }) => ids), '同一经验的提醒只在最末临时尾块出现一次');
	assert.equal(reminders(continued)[0]!.index, continued.messages.length - 1, '动态提醒位于整个消息序列最末');
	let records = await delivered(store, id);
	assert.equal(records.length, 1, '续聊没有新的交付，不重复写');
	const record = memoryRecords(records)[0]!;
	assert.match(record.binding, /^[a-f0-9]{64}$/u);
	assert.deepEqual(record.anchors.map(({ anchorKey }) => anchorKey), [`task:${first.taskId}:initial`]);
	assert.deepEqual(record.anchors[0]!.refs.map(({ id, version }) => [id, version]), [[entry.id, entry.version]]);
	assert.equal(record.anchors[0]!.distilled, false);
	assert.equal(record.anchors[0]!.scores.length, 1);
	assert.doesNotMatch(JSON.stringify(records), /先备份|迁移|<memories>/u, '记录里没有记忆正文');

	// 重启：新的记忆服务里没有临时引用表，提醒仍从会话记录在原位置恢复。
	const calls: string[] = [];
	const reopened = scripted(['第三轮完成。', '第四轮完成。']);
	const after = restart(app, { service: reopened.service, memory: spying(service(), calls), settings: withMemory });
	t.after(() => after.sessions.dispose());
	const second = await ask(after.sessions, id, instruction);
	assertHistoryPrefix(continued, reopened.requests[0]!, '重启后');
	assert.deepEqual(reminders(reopened.requests[0]!).map(({ ids }) => ids), reminders(firstRequest).map(({ ids }) => ids));
	assert.equal(reminders(reopened.requests[0]!)[0]!.index, reopened.requests[0]!.messages.length - 1);
	assert.equal(reminders(reopened.requests[0]!).length, 1, '同一经验不挂到新输入');
	assert.deepEqual(calls, [`task:${second.taskId}:initial`], '只为本轮的新问题检索，旧锚点不再检索');
	await ask(after.sessions, id, '继续。');
	assertHistoryPrefix(reopened.requests[0]!, reopened.requests[1]!, '重启后再次续聊');
	records = await delivered(after.store, id);
	assert.equal(records.length, 1, '形式没有变化，不重复写');
});

for (const scenario of ['条目被删除', '来源被撤回', '长期记忆被禁用', '换了模型接收方'] as const) {
	void test(`记忆提醒复核：${scenario}后不再回放，不泄漏正文`, async t => {
		const { app, entry, entries, enabled, service } = await seed(t);
		const live = scripted(['第一轮完成。']);
		const before = restart(app, { service: live.service, memory: service(), settings: withMemory });
		t.after(() => before.sessions.dispose());
		const id = await before.sessions.createConversation();
		await ask(before.sessions, id, instruction);
		assert.equal(reminders(live.requests[0]!).length, 1);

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
		assert.equal((await delivered(after.store, id)).length, 1, '没有新的交付');

		// 换回原来的接收方或重新启用后，仍然有效的提醒照常恢复。
		if (scenario === '长期记忆被禁用' || scenario === '换了模型接收方') {
			if (scenario === '长期记忆被禁用') enabled.value = true;
			const again = scripted(['好的。']);
			const restored = restart(app, { service: again.service, memory: service(), settings: withMemory });
			t.after(() => restored.sessions.dispose());
			await ask(restored.sessions, id, '再继续。');
			assert.deepEqual(reminders(again.requests[0]!).map(({ ids }) => ids), [[entry.id]], '恢复后回到原位置');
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

void test('预算紧张时蒸馏出的精简形式随会话记录保留，重启后预算变宽也不重新膨胀', async t => {
	const { cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const service = () => createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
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

	// 第一次运行：完整形态交付，记录随请求发出写入。
	const writes: SavedContextDelivery[] = [];
	const opening = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a1' }), [], [], writes, 'task-a1');
	const wide = await opening.builder.build(opening.ctx, [taskMessage(opening.ctx.task.request)], 400_000);
	assert.equal(writes.length, 0, '请求发出之前不写记录');
	await wide.commitTools?.();
	assert.equal(reminderIds(wide)[0]!.length, 2, '完整形态含两条经验');
	assert.ok(reminderIds(wide)[0]!.every(({ steps }) => steps !== undefined), '预算充足时是完整形态');
	assert.deepEqual(memoryRecords(writes)[0]!.anchors.map(({ anchorKey: key, distilled }) => [key, distilled]), [[anchorKey, false]]);

	// 旧提问仍在历史里：不再检索，只按记录重建；预算只够一条精简结论，交付后蒸馏状态写入记录。
	const history: Message[] = [taskMessage(opening.ctx.task.request), { role: 'assistant', content: '已处理。' }];
	const probe = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a2' }), [], history, [], 'task-a2');
	const baseline = await probe.builder.build({ ...probe.ctx, memory: undefined }, [taskMessage(probe.ctx.task.request)], 400_000);
	const tightened: SavedContextDelivery[] = [];
	const tight = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a2' }), writes, history, tightened, 'task-a2');
	const squeezed = await tight.builder.build(tight.ctx, [taskMessage(tight.ctx.task.request)], inputBytes(baseline) + briefTop + 40);
	await squeezed.commitTools?.();
	const shrunk = reminderIds(squeezed)[0]!;
	assert.equal(shrunk.length, 1, '预算紧张时只留一条精简结论');
	assert.equal(shrunk[0]!.steps, undefined);
	const distilled = memoryRecords(tightened).at(-1)!.anchors[0]!;
	assert.deepEqual([distilled.anchorKey, distilled.distilled, distilled.refs.length], [anchorKey, true, 1]);

	// 再次重启：临时表又是空的，只凭会话记录恢复；预算充足也保持精简形式，且不重复写。
	const again: SavedContextDelivery[] = [];
	const third = harness(service().createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a3' }), [...writes, ...tightened],
		history, again, 'task-a3');
	const resumed = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 400_000);
	await resumed.commitTools?.();
	const resumedEntries = reminderIds(resumed)[0]!;
	const distilledEntry = resumedEntries.find((entry) => entry.id === shrunk[0]!.id);
	assert.ok(distilledEntry, '蒸馏后的旧锚点仍按记录恢复');
	assert.equal(distilledEntry.steps, undefined, '蒸馏后的提醒不因预算变宽重新膨胀');
	assert.equal(resumedEntries.filter((entry) => entry.id === shrunk[0]!.id).length, 1, '同一经验不重复出现');
	const question = resumed.messages.findIndex(({ taskPrompt }) => taskPrompt);
	assert.equal(reminders(resumed)[0]!.index, resumed.messages.length - 1, '动态提醒位于整个消息序列最末');
	assert.ok(reminders(resumed)[0]!.index > question);
	assert.ok(!memoryRecords(again).some((record) => record.anchors.some((anchor) => anchor.anchorKey === anchorKey
		&& memoryAnchorKey(anchor) !== memoryAnchorKey(distilled))));
});

void test('提问与插话两个锚点的提醒都从会话记录在各自消息之后恢复，插话授权不符时不回放', async t => {
	const { cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const service = () => createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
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
	assert.deepEqual(positions.map(({ index }) => index), [request.messages.length - 1], '两个锚点的提醒合并为最末的一个独立尾块');
	assert.deepEqual(positions.map(({ ids }) => ids), [[first.id, second.id]], '原提问与插话的提醒均保留，不重复');
	assert.deepEqual(writes, [], '形式没有变化，不重复写');

	// 插话的授权属于另一个接收方：它的提醒不再回放，原提问的提醒不受影响。
	const historyNow = third.ctx.history!;
	historyNow[3] = { ...historyNow[3]!, memoryGrant: { allowed: true, recipient: 'another-recipient' } };
	third.ctx.historySources = new Map(historyNow.map((message, messageIndex) => [message, { source: { taskId: 'task-a1', messageIndex }, original: message }]));
	const denied = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 400_000);
	assert.deepEqual(reminders(denied).map(({ ids }) => ids), [[first.id]]);
});

void test('未发出的试组装不改变记忆提醒真正发出那次的形态：先按紧张预算组装过也不会被蒸馏', async t => {
	const { cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const service = () => createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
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
	assert.deepEqual([...form(expected)[0]!].sort(), [['乙', true], ['甲', true]].sort(), '对照是两条经验的完整形态');

	// 试组装：同一份状态下先按只够一条精简结论的预算组装一次，但不发出。
	const probe = harness(run('task-b1'), [], [], [], 'task-b1');
	const baseline = await probe.builder.build({ ...probe.ctx, memory: undefined }, [taskMessage(probe.ctx.task.request)], 400_000);
	const writes: SavedContextDelivery[] = [];
	const trial = harness(run('task-b1'), [], [], writes, 'task-b1');
	const squeezed = await trial.builder.build(trial.ctx, [taskMessage(trial.ctx.task.request)], inputBytes(baseline) + briefTop + 40);
	assert.equal(reminderIds(squeezed)[0]![0]!.steps, undefined, '试组装确实走了蒸馏');
	assert.deepEqual(writes, [], '试组装不发出就不写记录');

	// 真正发出的那次与对照一致：锚点相同，仍是完整形态，记录也相同。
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
	assert.deepEqual(reminders(preview).map(({ ids }) => ids), [[entry.id]], '组装时确实召回了经验');
	assert.equal(writes.length, 0, '未发出不写会话记录');
	assert.deepEqual(await stored('task:task-unsent:initial'), [], '也未在共用的记忆服务里留下锚点');

	// 下一个任务共用同一个记忆服务：历史里有上一条真实输入，问的是不相关的问题。
	const later: Message[] = [taskMessage(first.task.request), { role: 'assistant', content: '已处理。' }];
	const second = context('task-next', '北京的天气怎样', later, 'task-unsent', writes);
	const next = await builder.build(second, [taskMessage(second.task.request)], 400_000);
	await next.commitTools?.();
	assert.deepEqual(reminders(next), [], '历史输入后没有旧经验提醒，不相关的新问题也没有召回');
	assert.equal(writes.length, 0);

	// 对照：上一次召回真正发出了，下一个任务的历史输入之后才有那一条提醒，且不重复检索。
	const sentWrites: SavedContextDelivery[] = [];
	const sent = context('task-sent', instruction, [], 'task-sent', sentWrites);
	const request = await builder.build(sent, [taskMessage(sent.task.request)], 400_000);
	await request.commitTools?.();
	assert.equal(memoryRecords(sentWrites).length, 1);
	const after = context('task-after', '北京的天气怎样', [taskMessage(sent.task.request), { role: 'assistant', content: '已处理。' }], 'task-sent', []);
	const replayed = await builder.build(after, [taskMessage(after.task.request)], 400_000);
	assert.deepEqual(reminders(replayed).map(({ ids }) => ids), [[entry.id]], '历史里的旧锚点提醒也合并到最末尾块');
	assert.equal(reminders(replayed)[0]!.index, replayed.messages.length - 1);
	assert.equal((await stored('task:task-sent:initial')).length, 1);

	// 没有记录宿主的独立组装沿用原有语义：组装即记入临时引用表。
	const bare = context('task-bare', instruction, [], 'task-bare');
	await builder.build(bare, [taskMessage(bare.task.request)], 400_000);
	assert.equal((await stored('task:task-bare:initial')).length, 1);
});


void test('旧记忆索引与增量检查点不再回放：禁用不输出占位，启用时只保留当前常驻块并位于历史（含摘要）与本轮任务之间', async t => {
	const { cwd } = await fixture(t);
	const enabled = { value: true };
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-exp-source', '旧会话指令');
	const service = () => createLongTermMemoryService({ vaultRoot: cwd, enabled: () => enabled.value, conversationStore: store });
	const entries = await service().storeFor(cwd);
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

	// 启用长期记忆：只输出当前一份常驻块，位于保留历史与摘要之后、本轮任务消息之前；旧索引和增量不复活。
	enabled.value = true;
	const runNow = service().createRun({ workspacePath: cwd, conversationId: 'conv-legacy-mem', taskId: 'task-new' });
	const current = await buildWith('启用后新问题', runNow);
	const currentText = current.messages.map(promptText).join('\n');
	assert.doesNotMatch(currentText, /OLD INDEX SENTINEL|OLD INCREMENT SENTINEL|Previously delivered long-term memory index/u);
	const residentIndexes = current.messages.flatMap((message, index) => message.promptSections?.some((section) => section.tag === 'memory-index') ? [index] : []);
	assert.deepEqual(residentIndexes.length, 1, '只有一份当前常驻记忆块');
	const resident = current.messages[residentIndexes[0]!]!;
	assert.equal(resident.residentMemory, true, '常驻记忆块由实际受控标志标识');
	assert.match(promptText(resident), /当前常驻索引标记/u);
	assert.doesNotMatch(promptText(resident), /OLD INDEX|OLD INCREMENT/u);
	const summaryIndex = current.messages.findIndex((message) => promptText(message).includes('前情摘要标记'));
	const oldQuestion = current.messages.findIndex((message) => promptText(message).includes('旧问题'));
	const newQuestion = current.messages.findIndex((message) => promptText(message).includes('启用后新问题'));
	assert.ok(summaryIndex >= 0 && oldQuestion > summaryIndex && residentIndexes[0]! > oldQuestion && residentIndexes[0]! < newQuestion,
		'常驻记忆紧跟全部保留历史（含摘要）之后、本轮第一条任务消息之前');
	// 动态提醒只出现在最末临时尾块，排在工具回执与临时提醒之后。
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
	assert.equal(tailSynthetic.length, 1);
	assert.equal(tailRequest.messages.at(-1), tailSynthetic[0], '动态召回/经验提醒合并为全序列最末的临时尾块');
	assert.equal(tailSynthetic[0]!.transient, true, '归入临时尾部边界');
	assert.ok(tailRequest.messages.indexOf(tailSynthetic[0]!) > tailRequest.messages.findIndex((message) => message.toolCallId === 'call-read'),
		'排在工具回执之后');
});
