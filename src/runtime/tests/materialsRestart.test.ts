import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { App } from 'obsidian';
import type { Message, ModelRequest, NoteRef, RunContext, RunState } from '../../types';
import type { SavedContextDelivery, SavedMaterial } from '../../orchestration/context/contextDelivery';
import { replayableMaterials } from '../../orchestration/context/deliveredMaterials';
import { fileFingerprint } from '../../tools/support/fileAccess';
import { fixture, restart, scripted, type RestartOptions, type Store } from './deliveryFixture';
import { emptyModelResponse } from './agentFixture';
import { createContextBuilder, inputBytes, taskMessage } from '../../orchestration/context/contextBuilder';
import { createReadDelivery } from '../../runtime/readDelivery';
import { toolWindowRoute } from '../../tools/toolWindow';

const note = '会议纪要.md';
const noteText = '第一行：讨论发布时间\n第二行：确认负责人\n第三行：安排下次会议\n';
const open = (app: App, steps: import('./deliveryFixture').Step[], options: Partial<Omit<RestartOptions, 'service'>> = {}) => {
	const live = scripted(steps);
	return { live, ...restart(app, { service: live.service, ...options }) };
};
const askWith = (sessions: import('./deliveryFixture').Sessions, conversationId: string, instruction: string, refs: NoteRef[] = []) =>
	sessions.submit({ conversationId, instruction, refs }, {}, undefined, { executionMode: 'full-access' }).result;
/** 请求里实际送出的全部文字（不含结构）。 */
const body = (request: ModelRequest) => request.messages.map(({ content, promptSections }) =>
	[content, ...(promptSections ?? []).map(({ text }) => text)].join('\n')).join('\n');
const deliveries = async (store: Store, id: string) => (await store.load(id)).runs.flatMap((run) => run.deliveries ?? []);
const materialRecords = (records: readonly SavedContextDelivery[]) => records.flatMap((record) => record.kind === 'materials' ? [record] : []);
const userMessages = (request: ModelRequest) => request.messages.filter(({ taskPrompt }) => taskPrompt);
/** 用户提问上附加的资料段落，按原始顺序。 */
const attached = (request: ModelRequest) => userMessages(request).flatMap(({ promptSections }) => promptSections ?? [])
	.filter(({ tag }) => tag === 'selected-material' || tag === 'reference-material').map(({ text }) => text);

void test('选中的笔记跨轮与重启后原样回到原提问上：改动、删除、撤权、换路由时跳过，不把变化后的内容放进旧位置', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, note), noteText);
	const before = open(app, ['第一轮完成。', '第二轮完成。']);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await askWith(before.sessions, id, '总结这篇笔记。', [{ path: note }]);
	const firstRequest = before.live.requests[0]!;
	assert.match(body(firstRequest), /会议纪要\.md \(full text attached verbatim\)\n第一行：讨论发布时间/u);

	// 普通续聊：历史里的提问仍带着当初交付的原文，顺序不变。
	await askWith(before.sessions, id, '继续。');
	assert.equal(JSON.stringify(before.live.requests[1]!.messages.slice(0, firstRequest.messages.length - 1)),
		JSON.stringify(firstRequest.messages.slice(0, -1)), '续聊后原提问逐字节不变');
	const records = materialRecords(await deliveries(before.store, id));
	assert.equal(records.length, 1, '续聊没有新的交付');
	const record = records[0]!;
	assert.match(record.route, /^[a-f0-9]{64}$/u);
	assert.deepEqual(record.items.map(({ kind }) => kind), ['note']);
	assert.equal((record.items[0] as Extract<SavedMaterial, { kind: 'note' }>).fingerprint, fileFingerprint(noteText));
	assert.equal((record.items[0] as Extract<SavedMaterial, { kind: 'note' }>).lines, undefined);

	// 重启后照常回到原位置。
	const reopened = open(app, ['第三轮完成。']);
	t.after(() => reopened.sessions.dispose());
	await askWith(reopened.sessions, id, '再继续。');
	assert.equal(JSON.stringify(reopened.live.requests[0]!.messages.slice(0, firstRequest.messages.length - 1)),
		JSON.stringify(firstRequest.messages.slice(0, -1)), '重启后原提问逐字节不变');
	assert.equal(materialRecords(await deliveries(reopened.store, id)).length, 1, '内容不变不重复写');

	// 笔记被改写：旧位置不再带原文，也不把新内容塞进去。
	const changed = '改写后的内容：时间推迟\n';
	await writeFile(join(cwd, note), changed);
	const edited = open(app, ['好的。']);
	t.after(() => edited.sessions.dispose());
	await askWith(edited.sessions, id, '这篇笔记讲了什么？');
	assert.doesNotMatch(body(edited.live.requests[0]!), /讨论发布时间|改写后的内容/u, '旧原文与新内容都不在原位置');

	// 改回原样：版本重新有效，提醒照常恢复。
	await writeFile(join(cwd, note), noteText);
	const same = open(app, ['好的。']);
	t.after(() => same.sessions.dispose());
	await askWith(same.sessions, id, '再看一次。');
	assert.equal(JSON.stringify(same.live.requests[0]!.messages.slice(0, firstRequest.messages.length - 1)),
		JSON.stringify(firstRequest.messages.slice(0, -1)), '内容恢复后回到原位置');

	// 读取权限被收回，或换了模型接收方：都不回放；换回后恢复。
	for (const scenario of ['读取权限被收回', '换了模型接收方'] as const) {
		const options: Partial<Omit<RestartOptions, 'service'>> = scenario === '读取权限被收回'
			? { prepare: (ctx) => { ctx.permissions = { ...ctx.permissions, canRead: () => false }; } }
			: { settings: (settings) => { settings.model = 'another-model'; } };
		const denied = open(app, ['好的。'], options);
		t.after(() => denied.sessions.dispose());
		await askWith(denied.sessions, id, '换个话题。');
		assert.doesNotMatch(body(denied.live.requests[0]!), /讨论发布时间/u, scenario);
	}
	const back = open(app, ['好的。']);
	t.after(() => back.sessions.dispose());
	await askWith(back.sessions, id, '又换个话题。');
	assert.equal(JSON.stringify(back.live.requests[0]!.messages.slice(0, firstRequest.messages.length - 1)),
		JSON.stringify(firstRequest.messages.slice(0, -1)), '换回后恢复');

	// 笔记被删除：原位置不再带出原文。
	await unlink(join(cwd, note));
	const removed = open(app, ['好的。']);
	t.after(() => removed.sessions.dispose());
	await askWith(removed.sessions, id, '最后确认。');
	assert.doesNotMatch(body(removed.live.requests[0]!), /讨论发布时间/u);
	assert.equal(materialRecords(await deliveries(removed.store, id)).length, 1, '跳过不产生新记录');
});

void test('行选区与多份笔记按原顺序回放；行授权收窄后跳过', async t => {
	const { app, cwd } = await fixture(t);
	const second = '补充材料.md';
	await writeFile(join(cwd, note), noteText);
	await writeFile(join(cwd, second), '补充一\n补充二\n补充三\n补充四\n');
	const before = open(app, ['完成。']);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await askWith(before.sessions, id, '结合这两份资料回答。', [{ path: second, lines: [2, 3] }, { path: note }]);
	const firstRequest = before.live.requests[0]!;
	assert.deepEqual(attached(firstRequest).map((text) => text.split('\n')[0]), ['补充材料.md (lines 2–3 attached verbatim)', '会议纪要.md (full text attached verbatim)']);
	assert.deepEqual(attached(firstRequest), ['补充材料.md (lines 2–3 attached verbatim)\n补充二\n补充三', '会议纪要.md (full text attached verbatim)\n' + noteText]);
	const record = materialRecords(await deliveries(before.store, id))[0]!;
	assert.deepEqual(record.items.map((item) => (item as Extract<SavedMaterial, { kind: 'note' }>).lines), [[2, 3], undefined]);

	const after = open(app, ['好的。']);
	t.after(() => after.sessions.dispose());
	await askWith(after.sessions, id, '继续。');
	assert.equal(JSON.stringify(after.live.requests[0]!.messages.slice(0, firstRequest.messages.length - 1)),
		JSON.stringify(firstRequest.messages.slice(0, -1)), '重启后两份资料的顺序与内容不变');

	// 行授权收窄到第 1 行：当初交付的 2–3 行不再发送。
	const narrowed = open(app, ['好的。'], { prepare: (ctx) => {
		const policy = ctx.permissions;
		ctx.permissions = { ...policy, readLines: (path) => path.endsWith(second) ? [1, 1] as [number, number] : undefined };
	} });
	t.after(() => narrowed.sessions.dispose());
	await askWith(narrowed.sessions, id, '继续核对。');
	const texts = attached(narrowed.live.requests[0]!).join('\n');
	assert.doesNotMatch(texts, /补充二|补充三/u, '收窄后不再回放行选区');
	assert.match(texts, /讨论发布时间/u, '未受影响的整篇笔记照常回放');
});

void test('附件解析报告跨轮与重启后原样回放；附件版本变化后跳过', async t => {
	const { app, cwd } = await fixture(t);
	const path = 'attachment.bin';
	const original = Buffer.from('attachment version one\x00\x01\x02');
	await writeFile(join(cwd, path), original);
	const fingerprint = createHash('sha256').update(original).digest('hex');
	// 用固定的解析报告代替真实的文档解析：这里只关心报告交付之后的回放。
	const analysis = (ctx: RunContext) => {
		ctx.attachmentReports = new Map();
		ctx.attachmentReportChecks = [];
		ctx.fileAnalysis = async () => [{ label: 'File 1 (attachment.bin)', content: 'REPORT-MARK 合同到期日为 2027 年 3 月', source: { path, fingerprint } }];
	};
	const before = open(app, ['第一轮完成。'], { prepare: analysis });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await askWith(before.sessions, id, '这份附件的到期日是哪天？');
	const firstRequest = before.live.requests[0]!;
	assert.match(body(firstRequest), /REPORT-MARK 合同到期日/u);
	const record = materialRecords(await deliveries(before.store, id))[0]!;
	const report = record.items[0] as Extract<SavedMaterial, { kind: 'report' }>;
	assert.deepEqual(report.sources, [{ path, fingerprint, version: report.sources[0]!.version }]);
	assert.ok(report.sources[0]!.version, '记下附件的文件身份');

	// 重启后报告仍在原提问上，即使新的运行不再解析附件。
	const reopened = open(app, ['第二轮完成。']);
	t.after(() => reopened.sessions.dispose());
	await askWith(reopened.sessions, id, '再说一次到期日。');
	assert.equal(JSON.stringify(reopened.live.requests[0]!.messages.slice(0, firstRequest.messages.length - 1)),
		JSON.stringify(firstRequest.messages.slice(0, -1)), '重启后原提问逐字节不变');
	assert.equal(materialRecords(await deliveries(reopened.store, id)).length, 1);

	// 附件换了一个版本：旧报告不再回放。
	await writeFile(join(cwd, path), Buffer.from('attachment version two with more bytes'));
	const changed = open(app, ['好的。'], { prepare: analysis });
	t.after(() => changed.sessions.dispose());
	await askWith(changed.sessions, id, '现在呢？');
	const current = changed.live.requests[0]!;
	assert.doesNotMatch(JSON.stringify(current.messages.slice(0, firstRequest.messages.length)), /REPORT-MARK/u, '旧位置不带旧报告');
	// 新的一轮照常按当前附件重新解析，与新报告各在各的位置。
	assert.match(body(current), /REPORT-MARK/u);
	assert.equal(materialRecords(await deliveries(changed.store, id)).length, 2, '新一轮的交付另记一条');
});

void test('数据样本与批注按版本复核：来源变化或批注变化时跳过对应项', async t => {
	const { app, cwd } = await fixture(t);
	const data = 'rows.csv';
	const content = 'name,amount\n甲,1\n乙,2\n';
	await writeFile(join(cwd, data), content);
	await writeFile(join(cwd, note), noteText);
	let annotation: string | undefined = '批注标题\n> 批注：负责人待定';
	const ctx = {
		cwd, vaultRoot: cwd, app, signal: new AbortController().signal,
		task: { request: { refs: [], conversationId: 'materials' } },
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
		annotations: async () => annotation,
	} as unknown as Parameters<typeof replayableMaterials>[0];
	const fingerprint = fileFingerprint(content);
	const noteFingerprint = fileFingerprint(noteText);
	const sample: SavedMaterial = { kind: 'sample', sources: [{ path: data, fingerprint }], sections: [{ tag: 'reference-material', text: 'sample' }] };
	const whole: SavedMaterial = { kind: 'note', path: note, fingerprint: noteFingerprint, sections: [{ tag: 'selected-material', text: 'note' }] };
	const lines: SavedMaterial = { kind: 'note', path: note, fingerprint: noteFingerprint, lines: [2, 3], sections: [{ tag: 'selected-material', text: 'lines' }] };
	const annotated: SavedMaterial = { kind: 'note', path: note, fingerprint: noteFingerprint, annotations: annotation, sections: [{ tag: 'selected-material', text: 'annotation' }] };
	const counted: SavedMaterial = { kind: 'note', path: note, fingerprint: noteFingerprint, annotationCount: 1, sections: [{ tag: 'selected-material', text: 'summary' }] };
	const texts = async (items: SavedMaterial[]) => (await replayableMaterials(ctx, items)).sections.map(({ text }) => text);
	assert.deepEqual(await texts([sample, whole, lines, annotated, counted]), ['sample', 'note', 'lines', 'annotation', 'summary']);

	await writeFile(join(cwd, data), 'name,amount\n甲,1\n乙,3\n');
	assert.deepEqual(await texts([sample, whole]), ['note'], '数据文件变化后样本跳过');
	await writeFile(join(cwd, data), content);
	annotation = '批注标题\n> 批注：负责人已确定';
	assert.deepEqual(await texts([annotated, counted, whole]), ['summary', 'note'], '批注内容变化后批注段落跳过，条数未变的摘要仍在');
	annotation = undefined;
	assert.deepEqual(await texts([annotated, counted]), [], '批注不可用时都不回放');
	annotation = '批注标题\n> 批注：负责人待定';
	await writeFile(join(cwd, note), '新的正文\n');
	assert.deepEqual(await texts([sample, whole, lines, annotated, counted]), ['sample'], '笔记变化后它的所有项都跳过');
	await writeFile(join(cwd, note), noteText);
	ctx.permissions = { ...ctx.permissions, canRead: () => false };
	assert.deepEqual(await texts([sample, whole]), [], '读取权限收回后都跳过');
});

void test('材料记录只写真正发出的内容：发送前失败不留记录，记录里只有交付文字与版本', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, note), noteText);
	const failing = open(app, ['不应到达。'], { prepare: (ctx) => { ctx.destinationCheck = async () => { throw new Error('发送前失败'); }; } });
	t.after(() => failing.sessions.dispose());
	const id = await failing.sessions.createConversation();
	const failed = await askWith(failing.sessions, id, '总结这篇笔记。', [{ path: note }]);
	assert.equal(failed.status, 'failed');
	assert.deepEqual(await deliveries(failing.store, id), []);

	const ok = open(app, [(request) => emptyModelResponse(attached(request).join('\n').includes(noteText) ? '已读。' : '没读到。')]);
	t.after(() => ok.sessions.dispose());
	const done = await askWith(ok.sessions, id, '总结这篇笔记。', [{ path: note }]);
	assert.equal(done.messages.at(-1)?.content, '已读。');
	const record = materialRecords(await deliveries(ok.store, id))[0]!;
	assert.equal(record.kind === 'materials' && record.items.length, 1);
	const item = record.items[0] as Extract<SavedMaterial, { kind: 'note' }>;
	assert.equal(item.path, note);
	assert.equal(item.sections[0]!.text, '会议纪要.md (full text attached verbatim)\n' + noteText, '记录里是实际交付的文字');
});

void test('中断续做：此前交付的附带材料原样恢复，中断期间改动过的笔记不顶替旧位置', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, note), noteText);
	await writeFile(join(cwd, 'other.md'), '另一份资料\n');
	let running: { taskId: string; result: Promise<RunState> } | undefined;
	const before = open(app, [
		() => emptyModelResponse('', [{ id: 'read-other', name: 'Read', input: { file_path: 'other.md' } }]),
		(request) => {
			assert.match(body(request), /讨论发布时间/u, '第二个请求仍带着这篇笔记');
			before.sessions.pause(running!.taskId);
			return emptyModelResponse('不应到达。');
		},
	]);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	running = before.sessions.submit({ conversationId: id, instruction: '总结这篇笔记。', refs: [{ path: note }] }, {}, undefined, { executionMode: 'full-access' });
	const paused = await running.result;
	assert.equal(paused.status, 'interrupted');
	const dispatched = before.live.requests[1]!;
	assert.equal(materialRecords(await deliveries(before.store, id)).length, 1, '中断前真正发出的那一次已入库');

	// 笔记没变：续做的首个请求与中断前逐字节一致。
	const sameBranch = await before.sessions.forkConversation(id, paused.taskId);
	const same = open(app, ['续做完成。']);
	t.after(() => same.sessions.dispose());
	const resumed = await same.sessions.resume(sameBranch.id, paused.taskId).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.equal(JSON.stringify(same.live.requests[0]!.messages.slice(0, dispatched.messages.length - 1)),
		JSON.stringify(dispatched.messages.slice(0, -1)), '续做的首个请求与中断前一致');
	assert.equal(materialRecords(await deliveries(same.store, sameBranch.id)).length, 1, '内容不变不重复写');

	// 中断期间笔记被改写：续做时不把新内容放进旧位置，旧原文也不出现。
	const changedBranch = await before.sessions.forkConversation(id, paused.taskId);
	await writeFile(join(cwd, note), '中断期间改写的内容\n');
	const changed = open(app, ['续做完成。']);
	t.after(() => changed.sessions.dispose());
	const afterEdit = await changed.sessions.resume(changedBranch.id, paused.taskId).result;
	assert.equal(afterEdit.status, 'done', afterEdit.error);
	assert.doesNotMatch(body(changed.live.requests[0]!), /讨论发布时间|中断期间改写的内容/u);
});

void test('主聊天里未发出的组装不留下附带材料：下一个任务不会在历史提问上带回未发出的笔记', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, note), noteText);
	const builder = createContextBuilder({ all: () => [], find: () => undefined }, app);
	const context = (taskId: string, instruction: string, refs: NoteRef[], history: Message[], writes: SavedContextDelivery[],
		saved = new Map<string, readonly SavedContextDelivery[]>()) => {
		const task = { id: taskId, status: 'running' as const, createdAt: 0, updatedAt: 0,
			request: { conversationId: 'materials-trial', instruction, refs, workspace: { mode: 'vault' as const, path: cwd } } };
		return {
			cwd, vaultRoot: cwd, model: { providerId: 'test', model: 'test' }, task, observer: {},
			permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			history, historySources: new Map(history.map((message, messageIndex) =>
				[message, { source: { taskId: 'task-unsent', messageIndex }, original: message }])),
			delivered: { saved, record: async (pending: SavedContextDelivery[]) => { writes.push(...pending); } },
		} as unknown as RunContext;
	};
	// 第一个任务组装时附带了笔记，但请求没有发出（预览或发送前失败）。
	const writes: SavedContextDelivery[] = [];
	const first = context('task-unsent', '总结这篇笔记。', [{ path: note }], [], writes);
	const preview = await builder.build(first, [taskMessage(first.task.request)], 400_000);
	assert.match(body(preview), /讨论发布时间/u, '组装时确实附带了笔记原文');
	assert.equal(writes.length, 0, '未发出不写会话记录');
	// 下一个任务：历史里有上一条提问，本身没有附带任何资料。
	const later: Message[] = [taskMessage(first.task.request), { role: 'assistant', content: '已处理。' }];
	const second = context('task-next', '继续。', [], later, writes);
	const next = await builder.build(second, [taskMessage(second.task.request)], 400_000);
	await next.commitTools?.();
	assert.doesNotMatch(body(next), /讨论发布时间/u, '历史提问上没有带回未发出的笔记');
	assert.equal(writes.length, 0);
	// 对照：上一次附带真正发出了，下一个任务的历史提问上才有笔记原文，且原样不变。
	const sentWrites: SavedContextDelivery[] = [];
	const afterWrites: SavedContextDelivery[] = [];
	const sent = context('task-sent', '总结这篇笔记。', [{ path: note }], [], sentWrites);
	const request = await builder.build(sent, [taskMessage(sent.task.request)], 400_000);
	await request.commitTools?.();
	assert.equal(materialRecords(sentWrites).length, 1);
	// 下一个任务的宿主从会话记录里读回上一轮真正发出的交付。
	const after = context('task-after', '继续。', [], [taskMessage(sent.task.request), { role: 'assistant', content: '已处理。' }], afterWrites,
		new Map([['task-unsent', sentWrites]]));
	const replayed = await builder.build(after, [taskMessage(after.task.request)], 400_000);
	const question = replayed.messages.findIndex(({ content }) => content.includes('总结这篇笔记'));
	assert.match(replayed.messages[question]!.promptSections!.at(-1)!.text, /讨论发布时间/u);
	assert.deepEqual(replayed.messages[question]!.promptSections, userMessages(request)[0]!.promptSections, '与当初发出的段落逐项一致');
	assert.equal(sentWrites.length, 1, '回放不新增记录');
	assert.deepEqual(afterWrites, [], '回放不新增记录');
});

/** 直接调用组装器的主聊天上下文：带记录宿主，可按需要读回上一轮交付或保留本轮状态。 */
function directContext(options: {
	app: App; cwd: string; taskId: string; instruction: string; refs?: NoteRef[]; history?: Message[];
	sourceTaskId?: string; saved?: Map<string, readonly SavedContextDelivery[]>; writes: SavedContextDelivery[];
	model?: RunContext['model']; fileAnalysis?: RunContext['fileAnalysis'];
}) {
	const history = options.history ?? [];
	const task = { id: options.taskId, status: 'running' as const, createdAt: 0, updatedAt: 0,
		request: { conversationId: 'materials-direct', instruction: options.instruction, refs: options.refs ?? [],
			workspace: { mode: 'vault' as const, path: options.cwd } } };
	const ctx = {
		cwd: options.cwd, vaultRoot: options.cwd, app: options.app,
		model: options.model ?? { providerId: 'test', model: 'test' }, task, observer: {},
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
		history, historySources: new Map(history.map((message, messageIndex) =>
			[message, { source: { taskId: options.sourceTaskId ?? options.taskId, messageIndex }, original: message }])),
		delivered: { saved: options.saved ?? new Map<string, readonly SavedContextDelivery[]>(),
			record: async (pending: SavedContextDelivery[]) => { options.writes.push(...pending); } },
		...(options.fileAnalysis && { fileAnalysis: options.fileAnalysis, attachmentReports: new Map(), attachmentReportChecks: [] }),
	} as unknown as RunContext;
	return ctx;
}

void test('发送前按条目身份与顺序复核历史回放的附带材料：一条失效、另一条恢复时数量相同也要阻止发送', async t => {
	const { app, cwd } = await fixture(t);
	const a = '甲.md';
	const b = '乙.md';
	await writeFile(join(cwd, a), 'AAA-原版\n');
	await writeFile(join(cwd, b), 'BBB-原版\n');
	const builder = createContextBuilder({ all: () => [], find: () => undefined }, app);
	const writes: SavedContextDelivery[] = [];
	const first = directContext({ app, cwd, taskId: 'task-pair', instruction: '总结这两篇笔记。', refs: [{ path: a }, { path: b }], writes });
	const firstRequest = await builder.build(first, [taskMessage(first.task.request)], 400_000);
	await firstRequest.commitTools?.();
	assert.equal(materialRecords(writes).length, 1);
	const history = [taskMessage(first.task.request), { role: 'assistant' as const, content: '已读。' }];
	const continuationWrites: SavedContextDelivery[] = [];
	const continuation = directContext({ app, cwd, taskId: 'task-next', instruction: '继续。', history, sourceTaskId: 'task-pair',
		saved: new Map([['task-pair', writes]]), writes: continuationWrites });
	// B 改版：组装时只回放 A。
	await writeFile(join(cwd, b), 'BBB-改版\n');
	const request = await builder.build(continuation, [taskMessage(continuation.task.request)], 400_000);
	const historyQuestion = request.messages.find(({ content }) => content.includes('总结这两篇笔记。'))!;
	const selected = (historyQuestion.promptSections ?? []).filter(({ tag }) => tag === 'selected-material');
	assert.equal(selected.length, 1);
	assert.match(selected[0]!.text, /AAA-原版/u);
	assert.doesNotMatch(selected[0]!.text, /BBB-/u);
	// 发送前 A 也改版、B 恢复原版：通过数量仍是 1，但已交付的 A 已失效，必须阻止发送。
	await writeFile(join(cwd, a), 'AAA-改版\n');
	await writeFile(join(cwd, b), 'BBB-原版\n');
	assert.ok(request.beforeSend);
	await assert.rejects(request.beforeSend('https://fixture.test/chat'), /附带材料的授权或内容已变化/u);
	// 换回原版 A 后可以正常发送；B 的变化不影响已交付的 A。
	await writeFile(join(cwd, a), 'AAA-原版\n');
	await request.beforeSend?.('https://fixture.test/chat');
	await request.commitTools?.();
	assert.equal(materialRecords(continuationWrites).length, 0, '回放不产生新记录');
	// 组装通过后、发送前读取权限被收回：原有发送前授权校验仍然阻止发送。
	const authWrites: SavedContextDelivery[] = [];
	const authCtx = directContext({ app, cwd, taskId: 'task-next-2', instruction: '继续。', history, sourceTaskId: 'task-pair',
		saved: new Map([['task-pair', writes]]), writes: authWrites });
	const authRequest = await builder.build(authCtx, [taskMessage(authCtx.task.request)], 400_000);
	authCtx.permissions = { ...authCtx.permissions, canRead: () => false };
	assert.ok(authRequest.beforeSend);
	await assert.rejects(authRequest.beforeSend('https://fixture.test/chat'), /授权或内容已变化/u);
});

void test('续做的附带材料按条目身份复核，全部失效、放不下或换路由时安全跳过，不回退成首次注入', async t => {
	const { app, cwd } = await fixture(t);
	const a = '甲.md';
	const b = '乙.md';
	await writeFile(join(cwd, a), 'AAA-原版\n');
	await writeFile(join(cwd, b), 'BBB-原版\n');
	const builder = createContextBuilder({ all: () => [], find: () => undefined }, app);
	const writes: SavedContextDelivery[] = [];
	const first = directContext({ app, cwd, taskId: 'task-resume', instruction: '总结这两篇笔记。', refs: [{ path: a }, { path: b }], writes });
	const firstRequest = await builder.build(first, [taskMessage(first.task.request)], 400_000);
	await firstRequest.commitTools?.();
	assert.equal(materialRecords(writes).length, 1);
	const saved = new Map([['task-resume', writes]]);
	// 续做时 B 改版：只恢复 A。
	await writeFile(join(cwd, b), 'BBB-改版\n');
	const resumedWrites: SavedContextDelivery[] = [];
	const resumed = directContext({ app, cwd, taskId: 'task-resume', instruction: '总结这两篇笔记。', refs: [{ path: a }, { path: b }],
		saved, writes: resumedWrites });
	const request = await builder.build(resumed, [taskMessage(resumed.task.request)], 400_000);
	const question = request.messages.find(({ taskPrompt }) => taskPrompt)!;
	assert.match(JSON.stringify(question.promptSections), /AAA-原版/u);
	assert.doesNotMatch(JSON.stringify(question.promptSections), /BBB-/u);
	// 发送前 A 改版、B 恢复：数量仍是 1，同样阻止发送。
	await writeFile(join(cwd, a), 'AAA-改版\n');
	await writeFile(join(cwd, b), 'BBB-原版\n');
	assert.ok(request.beforeSend);
	await assert.rejects(request.beforeSend('https://fixture.test/chat'), /附带材料的授权或内容已变化/u);
	await writeFile(join(cwd, a), 'AAA-原版\n');
	await request.beforeSend?.('https://fixture.test/chat');
	await request.commitTools?.();
	assert.equal(resumedWrites.length, 0, '原版恢复发送，不重复记');
	// 续做组装通过后、发送前读取权限被收回：发送前授权校验仍然阻止发送。
	const permitWrites: SavedContextDelivery[] = [];
	const permit = directContext({ app, cwd, taskId: 'task-resume', instruction: '总结这两篇笔记。', refs: [{ path: a }, { path: b }],
		saved, writes: permitWrites });
	const permitRequest = await builder.build(permit, [taskMessage(permit.task.request)], 400_000);
	permit.permissions = { ...permit.permissions, canRead: () => false };
	assert.ok(permitRequest.beforeSend);
	await assert.rejects(permitRequest.beforeSend('https://fixture.test/chat'), /授权或内容已变化/u);

	// 全部失效（A 被删除、B 改版）：安全跳过，不回退到首次注入把改版后的 B 放回旧提问。
	await import('node:fs/promises').then(({ unlink }) => unlink(join(cwd, a)));
	const invalidWrites: SavedContextDelivery[] = [];
	const invalid = directContext({ app, cwd, taskId: 'task-resume', instruction: '总结这两篇笔记。', refs: [{ path: a }, { path: b }],
		saved, writes: invalidWrites });
	const skipped = await builder.build(invalid, [taskMessage(invalid.task.request)], 400_000);
	assert.doesNotMatch(body(skipped), /BBB-改版|AAA-/u);
	await skipped.commitTools?.();
	assert.equal(invalidWrites.length, 0);

	// 换路由（模型不同）：同样跳过，不回退到首次注入。
	await writeFile(join(cwd, a), 'AAA-原版\n');
	const routeWrites: SavedContextDelivery[] = [];
	const rerouted = directContext({ app, cwd, taskId: 'task-resume', instruction: '总结这两篇笔记。', refs: [{ path: a }, { path: b }],
		model: { providerId: 'test', model: 'another-model' }, saved, writes: routeWrites });
	const censored = await builder.build(rerouted, [taskMessage(rerouted.task.request)], 400_000);
	assert.doesNotMatch(body(censored), /AAA-|BBB-/u);
});

void test('同一任务后续步骤只沿用已交付的原版本：笔记中途改版也不能换成新版，报告改了也不重新解析', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, note), noteText);
	const builder = createContextBuilder({ all: () => [], find: () => undefined }, app);
	const writes: SavedContextDelivery[] = [];
	const ctx = directContext({ app, cwd, taskId: 'task-steps', instruction: '总结这篇笔记。', refs: [{ path: note }], writes });
	const firstMessage = taskMessage(ctx.task.request);
	const first = await builder.build(ctx, [firstMessage], 400_000);
	await first.commitTools?.();
	assert.equal(materialRecords(writes).length, 1);
	// 同一任务的后续步骤：笔记被改写，不能重新读取新版塞回原位置。
	writeFileSync(join(cwd, note), 'NEVER_DELIVERED_BETA\n');
	const second = await builder.build(ctx, [taskMessage(ctx.task.request)], 400_000);
	assert.doesNotMatch(body(second), /NEVER_DELIVERED_BETA|讨论发布时间/u);
	await second.commitTools?.();
	assert.equal(materialRecords(writes).length, 1, '跳过不产生新记录');
	// 笔记恢复原版后，后续步骤沿用原版本（与首次发出的段落完全一致）。
	writeFileSync(join(cwd, note), noteText);
	const third = await builder.build(ctx, [taskMessage(ctx.task.request)], 400_000);
	const question = third.messages.find(({ taskPrompt }) => taskPrompt)!;
	assert.deepEqual(question.promptSections, userMessages(first)[0]!.promptSections);
});

void test('续做时已交付的解析报告失效：跳过旧报告，不重新解析也不把新报告放回旧位置', async t => {
	const { app, cwd } = await fixture(t);
	const path = 'attachment.bin';
	const original = Buffer.from('attachment version one\x00\x01\x02');
	await writeFile(join(cwd, path), original);
	const fingerprint = createHash('sha256').update(original).digest('hex');
	const route = toolWindowRoute({ providerId: 'test', model: 'test' }, undefined, cwd, undefined);
	const saved = new Map<string, readonly SavedContextDelivery[]>([['task-report', [{
		kind: 'materials', after: 1, route, items: [{ kind: 'report', sources: [{ path, fingerprint }],
			sections: [{ tag: 'reference-material', text: 'REPORT-OLD 合同到期日为 2027 年 3 月' }] }],
	}]]]);
	const builder = createContextBuilder({ all: () => [], find: () => undefined }, app);
	await writeFile(join(cwd, path), Buffer.from('attachment version two with more bytes'));
	let analyzed = false;
	const writes: SavedContextDelivery[] = [];
	const ctx = directContext({ app, cwd, taskId: 'task-report', instruction: '这份附件的到期日是哪天？', refs: [{ path, kind: 'file' }],
		saved, writes, fileAnalysis: async () => { analyzed = true; return [{ label: 'File 1 (attachment.bin)', content: 'REPORT-NEW 已重新解析', source: { path, fingerprint: 'f'.repeat(64) } }]; } });
	const request = await builder.build(ctx, [taskMessage(ctx.task.request)], 400_000);
	assert.doesNotMatch(body(request), /REPORT-OLD|REPORT-NEW/u);
	assert.equal(analyzed, false, '已交付报告的续做不重新解析附件');
	await request.commitTools?.();
	assert.equal(writes.length, 0);
});

void test('首个请求发出后立即中断并重建运行时续做：笔记换成从未交付的新版也不放回原用户消息', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, note), noteText);
	let running: { taskId: string; result: Promise<RunState> } | undefined;
	const before = open(app, [() => {
		before.sessions.pause(running!.taskId);
		return emptyModelResponse('不应到达。');
	}]);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	running = before.sessions.submit({ conversationId: id, instruction: '总结这篇笔记。', refs: [{ path: note }] }, {}, undefined, { executionMode: 'full-access' });
	const paused = await running.result;
	assert.equal(paused.status, 'interrupted');
	const dispatched = before.live.requests[0]!;
	assert.match(body(dispatched), /讨论发布时间/u);
	assert.equal(materialRecords(await deliveries(before.store, id)).length, 1, '首个请求真正发出，材料已入库');
	// 笔记未变：续做的首个请求与中断前一致。
	const sameBranch = await before.sessions.forkConversation(id, paused.taskId);
	const same = open(app, ['续做完成。']);
	t.after(() => same.sessions.dispose());
	const sameRun = await same.sessions.resume(sameBranch.id, paused.taskId).result;
	assert.equal(sameRun.status, 'done', sameRun.error);
	assert.equal(JSON.stringify(same.live.requests[0]!.messages.slice(0, dispatched.messages.length - 1)),
		JSON.stringify(dispatched.messages.slice(0, -1)), '同一笔记时续做首个请求一致');
	// 笔记改成从未交付过的新版：原用户消息上既不带旧原文，也不把新版塞进去。
	const betaBranch = await before.sessions.forkConversation(id, paused.taskId);
	await writeFile(join(cwd, note), 'NEVER_DELIVERED_BETA\n');
	const beta = open(app, ['续做完成。']);
	t.after(() => beta.sessions.dispose());
	const betaRun = await beta.sessions.resume(betaBranch.id, paused.taskId).result;
	assert.equal(betaRun.status, 'done', betaRun.error);
	assert.doesNotMatch(body(beta.live.requests[0]!), /NEVER_DELIVERED_BETA|讨论发布时间/u, '旧原文与从未交付的新版都不出现在原消息');
});

void test('续做时已交付的附带材料放不进当前余量：安全跳过，不用改版后的内容顶替', async t => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, note), noteText);
	const builder = createContextBuilder({ all: () => [], find: () => undefined }, app);
	const writes: SavedContextDelivery[] = [];
	const first = directContext({ app, cwd, taskId: 'task-tight', instruction: '总结这篇笔记。', refs: [{ path: note }], writes });
	const firstRequest = await builder.build(first, [taskMessage(first.task.request)], 400_000);
	await firstRequest.commitTools?.();
	// 同一条提问、同样的引用，但不带任何附带材料的基线请求。
	const probeCtx = directContext({ app, cwd, taskId: 'task-tight', instruction: '总结这篇笔记。', refs: [{ path: note }], writes: [] });
	probeCtx.permissions = { ...probeCtx.permissions, canRead: () => false };
	const probe = await builder.build(probeCtx, [taskMessage(probeCtx.task.request)], 400_000);
	const tight = inputBytes(probe) + 20;
	await writeFile(join(cwd, note), 'NEVER_DELIVERED_BETA\n');
	const tightWrites: SavedContextDelivery[] = [];
	const resumed = directContext({ app, cwd, taskId: 'task-tight', instruction: '总结这篇笔记。', refs: [{ path: note }],
		saved: new Map([['task-tight', writes]]), writes: tightWrites });
	const request = await builder.build(resumed, [taskMessage(resumed.task.request)], tight);
	assert.doesNotMatch(body(request), /NEVER_DELIVERED_BETA|讨论发布时间/u);
	await request.commitTools?.();
	assert.equal(tightWrites.length, 0);
});

void test('同一任务续做时恢复已交付报告的完整正文读取：只沿用该任务经校验的同一份报告，不重新解析', async t => {
	const { app, cwd } = await fixture(t);
	const path = 'attachment.bin';
	const original = Buffer.from('attachment version one');
	await writeFile(join(cwd, path), original);
	const fingerprint = createHash('sha256').update(original).digest('hex');
	const full = 'SAMPLE_REPORT '.repeat(2000) + 'FOOTER';
	// 每个运行各有一个会计数的解析入口：续做、来源变化或换任务时都不应再为旧报告调用它。
	const analysis = (state: { analyzed: number; ctx?: RunContext }) => (ctx: RunContext) => {
		ctx.attachmentReports = new Map();
		ctx.attachmentReportChecks = [];
		ctx.fileAnalysis = async () => { state.analyzed++; return [{ label: 'File 1 (attachment.bin)', content: full, source: { path, fingerprint } }]; };
		state.ctx = ctx;
	};
	const readReport = (id: string) => emptyModelResponse('', [{ id, name: 'Read', input: { file_path: 'attachment-report:1' } }]);
	const resultOf = (request: ModelRequest, id: string) => request.messages.find(({ toolCallId }) => toolCallId === id)!;

	// 同一轮的后续步骤照常能读到完整报告（原有能力）。
	const liveState = { analyzed: 0, ctx: undefined as RunContext | undefined };
	const live = open(app, [() => readReport('read-live'), (request) => {
		const result = resultOf(request, 'read-live');
		assert.notEqual(result.isError, true);
		assert.match(result.content, /FOOTER/u);
		return emptyModelResponse('完成。');
	}], { prepare: analysis(liveState) });
	t.after(() => live.sessions.dispose());
	await live.sessions.submit({ conversationId: await live.sessions.createConversation(), instruction: '这份附件讲了什么？', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;

	// 首个请求真正发出后立即中断：请求里只有摘录和读取提示，完整报告在该运行的内存里。
	let running: { taskId: string; result: Promise<RunState> } | undefined;
	const first = { analyzed: 0, ctx: undefined as RunContext | undefined };
	const before = open(app, [(request) => {
		assert.equal(first.analyzed, 1);
		assert.match(body(request), /Use Read on attachment-report:1 for the full report/u);
		assert.doesNotMatch(body(request), /FOOTER/u, '请求里只有报告开头的摘录');
		assert.equal(first.ctx!.attachmentReports!.get('attachment-report:1'), full);
		before.sessions.pause(running!.taskId);
		return emptyModelResponse('不应到达。');
	}], { prepare: analysis(first) });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	running = before.sessions.submit({ conversationId: id, instruction: '这份附件讲了什么？', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	const paused = await running.result;
	assert.equal(paused.status, 'interrupted');
	const record = materialRecords(await deliveries(before.store, id))[0]!;
	const item = record.items[0] as Extract<SavedMaterial, { kind: 'report' }>;
	assert.deepEqual(item.readable, [{ reference: 'attachment-report:1', source: { path, fingerprint }, content: full }], '完整报告随交付记录保存');

	// 另起会话续做：摘录与读取提示都在，完整报告能读，且没有为旧轮重新解析。
	const sameBranch = await before.sessions.forkConversation(id, paused.taskId);
	const sameState = { analyzed: 0, ctx: undefined as RunContext | undefined };
	const same = open(app, [(request) => {
		assert.match(body(request), /Use Read on attachment-report:1 for the full report/u, '续做的首个请求仍带着摘录与读取提示');
		assert.equal(sameState.analyzed, 0, '续做不重新解析');
		assert.equal(sameState.ctx!.attachmentReports!.get('attachment-report:1'), full, '完整报告的读取入口已恢复');
		return readReport('read-resumed');
	}, (request) => {
		const result = resultOf(request, 'read-resumed');
		assert.notEqual(result.isError, true, result.content);
		assert.match(result.content, /FOOTER/u, '模型能读到完整报告的末尾');
		assert.equal(sameState.analyzed, 0);
		return emptyModelResponse('续做完成。');
	}], { prepare: analysis(sameState) });
	t.after(() => same.sessions.dispose());
	const resumed = await same.sessions.resume(sameBranch.id, paused.taskId).result;
	assert.equal(resumed.status, 'done', resumed.error);

	// 换一个用户轮次（另一个任务）：历史里的读取提示照常回放，但不借用上一任务的报告。
	const otherState = { ctx: undefined as RunContext | undefined };
	const other = open(app, [(request) => {
		assert.match(body(request), /Use Read on attachment-report:1 for the full report/u, '历史里的提示原样回放');
		assert.equal(otherState.ctx!.attachmentReports!.has('attachment-report:1'), false, '不借用其他任务的报告');
		return readReport('read-other');
	}, (request) => {
		assert.equal(resultOf(request, 'read-other').isError, true, '其他任务里读不到上一任务的报告');
		return emptyModelResponse('好的。');
	}], { prepare: (ctx) => { ctx.attachmentReports = new Map(); otherState.ctx = ctx; } });
	t.after(() => other.sessions.dispose());
	await other.sessions.submit({ conversationId: sameBranch.id, instruction: '继续。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;

	// 中断期间附件换了版本：旧报告不回放，读取入口撤下，也不为旧轮重新解析。
	const changedBranch = await before.sessions.forkConversation(id, paused.taskId);
	await writeFile(join(cwd, path), Buffer.from('attachment version two'));
	const changedState = { analyzed: 0, ctx: undefined as RunContext | undefined };
	const changed = open(app, [(request) => {
		assert.doesNotMatch(body(request), /SAMPLE_REPORT|Use Read on attachment-report:1/u, '来源已变：旧报告不回放');
		return readReport('read-changed');
	}, () => emptyModelResponse('续做完成。')], { prepare: analysis(changedState) });
	t.after(() => changed.sessions.dispose());
	const afterChange = await changed.sessions.resume(changedBranch.id, paused.taskId).result;
	assert.equal(afterChange.status, 'done', afterChange.error);
	const failed = afterChange.messages.find(({ toolCallId }) => toolCallId === 'read-changed')!;
	assert.equal(failed.isError, true, '来源已变后读不到旧报告');
	assert.match(failed.content, /No such attachment analysis report/u);
	assert.equal(changedState.analyzed, 0, '来源已变也不为旧轮重做解析');
});
