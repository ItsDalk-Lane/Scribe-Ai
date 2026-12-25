import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTask } from '../../orchestration/taskManager';
import type { Message, ModelRequest, RunContext, ToolCall } from '../../types';
import { emptyModelResponse, fixture } from './agentFixture';
import { deferredSearchName } from '../../tools/deferredTools';
import { ask, assertReplayed, assertStablePrefix, restart, scripted, text } from './deliveryFixture';

const call = (pattern: string, index: number): ToolCall => ({ id: `glob-${index}`, name: 'Glob', input: { pattern } });
/** 第一轮一次性发出的 12 次成功只读调用：任务结束后是历史里连续、完整的一段。 */
const batch: ToolCall[] = Array.from({ length: 12 }, (_, index) => call(`d${index}/*.md`, index));
const summary = /Earlier completed tool calls \(counts only\): Glob 12\./u;
const receipts = (request: ModelRequest) => request.messages.filter(({ toolName }) => toolName === 'Glob');
const reply = (content: string, calls: ToolCall[] = []) => emptyModelResponse(content, calls);
/** 请求里计数摘要所在的消息下标；没有折叠时为 -1。 */
const foldedAt = (request: ModelRequest) => request.messages.findIndex(({ promptSections }) => promptSections?.some(({ text: value }) => summary.test(value)));
/** 那条一次发出 12 次调用的助手消息下标；被折叠时为 -1。 */
const atOf = (request: ModelRequest) => request.messages.findIndex(({ toolCalls }) => toolCalls?.length === 12);

/** 12 个目录各 100 篇长文件名笔记：每次 Glob 的回执约 6 KB，12 次合计足以超出小窗口的预算。 */
async function stock(cwd: string) {
	await Promise.all(Array.from({ length: 12 }, async (_, dir) => {
		await mkdir(join(cwd, `d${dir}`));
		await Promise.all(Array.from({ length: 100 }, (__, index) => writeFile(join(cwd, `d${dir}`,
			`chapter-${String(index).padStart(3, '0')}-a-very-long-note-name-used-to-make-the-receipt-large.md`), `# ${index}\n`)));
	}));
}

/** 同一轮内连续两次请求：后一次的历史部分（不含上一次末尾的临时提醒）必须与上一次逐条相同。 */
function sameReceipts(previous: ModelRequest, next: ModelRequest, what: string) {
	const first = previous.messages.findIndex(({ toolCalls }) => toolCalls?.length === 12);
	const at = next.messages.findIndex(({ toolCalls }) => toolCalls?.length === 12);
	assert.ok(first > 0 && at > 0, `${what}：整批调用仍在`);
	assert.equal(JSON.stringify(next.messages.slice(at, at + 13)), JSON.stringify(previous.messages.slice(first, first + 13)), `${what}：调用与回执逐字节相同`);
}

void test('历史工具回执：正常预算下任务结束后不折叠，续聊、分叉与重启后调用与回执原样回放', async t => {
	const { app, cwd } = await fixture(t);
	await stock(cwd);
	const live = scripted([reply('', batch), '第一轮完成。', '第二轮完成。']);
	const before = restart(app, { service: live.service });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const first = await ask(before.sessions, id, '整理资料。');
	await ask(before.sessions, id, '继续整理。');
	assert.equal(live.requests.length, 3);
	const settled = live.requests[1]!;
	const continued = live.requests[2]!;
	assert.equal(receipts(settled).length, 12, '同一轮内 12 条回执完整发送');
	assert.equal(receipts(continued).length, 12, '任务结束后仍逐条发送');
	assert.equal(foldedAt(continued), -1, '不再为了省 token 把已发送的回执改写成计数摘要');
	// 顺序与批次边界不变：12 条回执紧跟同一条助手调用，连续排列，与同一轮内最后一次发送逐字节一致。
	sameReceipts(settled, continued, '普通续聊');
	assert.deepEqual(continued.messages.slice(atOf(continued) + 1, atOf(continued) + 13).map(({ toolCallId }) => toolCallId), batch.map(({ id }) => id));
	assertStablePrefix(settled, continued, '普通续聊');

	// 分叉只继承分叉点之前的记录；分叉后的新进程从同一份会话记录复原。
	const branch = await before.sessions.forkConversation(id, first.taskId);
	const forked = scripted(['分支完成。']);
	const fork = restart(app, { service: forked.service });
	t.after(() => fork.sessions.dispose());
	await ask(fork.sessions, branch.id, '继续整理。');
	assertReplayed(continued, forked.requests[0]!, '分叉后重启续问');
	assert.equal(receipts(forked.requests[0]!).length, 12);
	assert.equal(foldedAt(forked.requests[0]!), -1);

	// 不分叉直接重启：同样原样回放。
	const reopened = scripted(['第三轮完成。']);
	const after = restart(app, { service: reopened.service });
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '再整理。');
	assertStablePrefix(continued, reopened.requests[0]!, '重启后续聊');
	assert.equal(receipts(reopened.requests[0]!).length, 12);
	assert.equal(foldedAt(reopened.requests[0]!), -1);
});

void test('历史工具回执：确实放不下时才折叠成计数摘要，摘要留在原位，之后的请求与重启保持折叠', async t => {
	const { app, cwd } = await fixture(t);
	await stock(cwd);
	const tight = () => ({ contextWindow: 48_000, maxTokens: 4_000 });
	const live = scripted([reply('', batch), '第一轮完成。',
		(request) => {
			assert.doesNotMatch(text(request), /chapter-000/u, '放不下时历史里这 12 条回执折成一句计数摘要');
			assert.equal(foldedAt(request) > 0, true);
			return reply('', [call('d0/*.md', 99)]);
		},
		(request) => { assertStablePrefix(live.requests[2]!, request, '折叠后的下一步'); return reply('第二轮完成。'); }]);
	live.service.contextLimits = tight;
	const before = restart(app, { service: live.service });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	assert.equal(foldedAt(live.requests[1]!), -1, '同一轮内从不折叠当前任务的回执');
	await ask(before.sessions, id, '继续整理。');
	assert.equal(live.requests.length, 4);
	const folded = live.requests[2]!;
	const at = foldedAt(folded);
	// 摘要留在原来的位置：当轮提问与它原有的检查点（模式说明）之后、这一轮答复之前；新产生的回执不受影响。
	assert.deepEqual(folded.messages.slice(at - 2, at + 2).map(({ role, content }) => role === 'assistant' ? [role, content] : [role, '']),
		[['user', ''], ['user', ''], ['user', ''], ['assistant', '第一轮完成。']]);
	assert.equal(folded.messages[at - 2]!.content, '整理资料。');
	assert.match(text({ messages: [folded.messages[at - 1]!] } as ModelRequest), /Current permission mode/u);
	assert.match(text(folded), /Original receipts remain in local history\. Recheck current state before relying on details\./u);
	assert.equal(receipts(folded).length, 0, '被折叠的回执不再逐条发送');
	assert.equal(atOf(folded), -1, '对应的调用一并收起');
	assert.equal(receipts(live.requests[3]!).length, 1, '当前任务这一步的回执照常逐条发送');
	assert.equal(foldedAt(live.requests[3]!), at, '下一步请求里摘要仍在原位');

	// 重启后预算同样吃紧：同一位置、同一内容。
	const reopened = scripted([reply('', [call('d1/*.md', 98)]), '第二轮完成。']);
	reopened.service.contextLimits = tight;
	const after = restart(app, { service: reopened.service });
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '继续整理。');
	assertReplayed(folded, reopened.requests[0]!, '重启后同样折叠');
	assert.equal(foldedAt(reopened.requests[0]!), at);

	// 换一个预算宽裕的运行时接手续聊：已折叠的摘要跨任务与重启保持，避免展开再折叠反复改写前缀。
	const roomy = scripted(['第三轮完成。']);
	const roomyRuntime = restart(app, { service: roomy.service });
	t.after(() => roomyRuntime.sessions.dispose());
	await ask(roomyRuntime.sessions, id, '换个模型继续。');
	assert.equal(foldedAt(roomy.requests[0]!), at, '预算变宽也保持已折叠的历史摘要');
	assert.equal(receipts(roomy.requests[0]!).length, 2, '只有未达折叠门槛的近期回执继续逐条发送');
	assertReplayed(folded, roomy.requests[0]!, '跨任务与重启保持折叠');

	// 真实压缩边界（手动摘要覆盖旧批次）后允许重新计算：旧折叠摘要随被压缩历史退出，不再强制沿用。
	const taskIds = (await roomyRuntime.store.load(id)).runs.map((run) => run.state.taskId);
	await roomyRuntime.store.saveManualCompaction(id, { throughTaskId: taskIds[0]!, text: '摘要：第一轮整理完成。' });
	const compacted = scripted(['第四轮完成。']);
	const compactedRuntime = restart(app, { service: compacted.service });
	t.after(() => compactedRuntime.sessions.dispose());
	await ask(compactedRuntime.sessions, id, '继续。');
	assert.equal(foldedAt(compacted.requests[0]!), -1, '真实压缩边界后旧折叠摘要不再强制');
	assert.equal(receipts(compacted.requests[0]!).length, 2, '保留的近期回执照旧逐条');
});

void test('历史工具回执：折叠后的摘要被真实压缩丢弃时，摘要按原始调用与回执取材', async t => {
	const { app, cwd } = await fixture(t);
	await stock(cwd);
	const dropped: Message[][] = [];
	const live = scripted([reply('', batch), '第一轮结论。'.repeat(5_000), '第二轮完成。']);
	live.service.contextLimits = () => ({ contextWindow: 32_000, maxTokens: 4_000 });
	const before = restart(app, { service: live.service, prepare(ctx: RunContext) {
		const summarize = ctx.summarizeHistory!;
		ctx.summarizeHistory = async (messages, room, maxBytes, proactive) => {
			dropped.push([...messages]);
			return summarize(messages, room, maxBytes, proactive);
		};
	} });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	await ask(before.sessions, id, '继续整理。');
	const request = live.requests.at(-1)!;
	// 这一轮的答复太大，折叠之后仍然放不下：历史整体退出请求，请求里不再有逐条回执。
	assert.equal(receipts(request).length, 0);
	assert.equal(foldedAt(request), -1);
	// 历史摘要看到的是折叠前的原始记录：提问、12 次调用和 12 条回执都能回溯到，而不是那句计数摘要。
	const originals = dropped.flat();
	assert.ok(originals.some(({ role, content }) => role === 'user' && content === '整理资料。'), '提问按原始记录取材');
	for (const { id: callId } of batch) {
		assert.ok(originals.some(({ toolCallId, content }) => toolCallId === callId && content.includes('chapter-000')), `回执 ${callId} 按原始记录取材`);
		assert.ok(originals.some(({ toolCalls }) => toolCalls?.some(({ id }) => id === callId)), `调用 ${callId} 按原始记录取材`);
	}
	assert.ok(!originals.some(({ promptSections }) => promptSections?.some(({ text: value }) => summary.test(value))), '计数摘要本身不作为摘要素材');
});

void test('历史工具回执：从中间改写后，被替换的调用与回执不再出现在历史里', async t => {
	const { app, cwd } = await fixture(t);
	await stock(cwd);
	const live = scripted([reply('', batch), '第一轮完成。', '第二轮完成。']);
	const before = restart(app, { service: live.service });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const first = await ask(before.sessions, id, '整理资料。');
	// 从那条整批调用之前改写：这一批调用与回执随被替换的内容一起消失。
	const { runs } = await before.store.load(id);
	await before.store.replaceFrom(id, first.taskId, [{ type: 'start', task: createTask({ conversationId: id, instruction: '换个做法。', refs: [] }), model: runs[0]!.model }],
		`assistant:${first.taskId}:1`);
	await ask(before.sessions, id, '继续。');
	const request = live.requests.at(-1)!;
	assert.equal(receipts(request).length, 0);
	assert.equal(foldedAt(request), -1);
	assert.doesNotMatch(text(request), /chapter-000/u);
});

void test('历史工具回执：原生工具事件留在它依据的那一批回执之后，续聊与重启后次序不变', async t => {
	const { app } = await fixture(t);
	const glob = (index: number): ToolCall => ({ id: `glob-${index}`, name: 'Glob', input: { pattern: `**/*.t${index}` } });
	// 两批共 12 次可折叠的调用；第一批里搜到一项新工具，它的原生事件落在两批之间。
	const first: ToolCall[] = [{ id: 'find', name: deferredSearchName, input: { query: 'TaskCreate' } }, ...Array.from({ length: 5 }, (_, index) => glob(index))];
	const second: ToolCall[] = Array.from({ length: 6 }, (_, index) => glob(index + 5));
	const live = scripted([reply('', first), reply('', second), '第一轮完成。', '第二轮完成。'], { transport: 'native-changes' });
	const before = restart(app, { service: live.service });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const turn = await ask(before.sessions, id, '整理资料。');
	await ask(before.sessions, id, '继续。');
	assert.equal(live.requests.length, 4);
	const settled = live.requests[2]!;
	const continued = live.requests[3]!;
	/** 工具事件所在的消息下标，以及它前面那条回执的调用编号。 */
	const event = (request: ModelRequest) => {
		const index = request.messages.findIndex(({ role, toolsAdded }) => role === 'system' && toolsAdded?.some(({ name }) => name === 'TaskCreate'));
		return [index, request.messages[index - 1]?.toolCallId] as const;
	};
	assert.deepEqual(event(settled), event(continued), '事件仍在它依据的那一批回执之后');
	assert.equal(event(continued)[1], 'glob-4');
	assert.equal(continued.messages.filter(({ role }) => role === 'tool').length, 12, '任务结束后 12 条回执逐条保留，事件没有被折进摘要');
	assert.equal(foldedAt(continued), -1);
	assertStablePrefix(settled, continued, '普通续聊');

	// 重启后同样：回执、事件与它们前后的消息完全一致。
	const reopened = scripted(['第三轮完成。'], { transport: 'native-changes' });
	const after = restart(app, { service: reopened.service });
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '再整理。');
	assert.deepEqual(event(reopened.requests[0]!), event(settled));
	assertStablePrefix(continued, reopened.requests[0]!, '重启后续聊');
	const branch = await before.sessions.forkConversation(id, turn.taskId);
	const forked = scripted(['分支完成。'], { transport: 'native-changes' });
	const fork = restart(app, { service: forked.service });
	t.after(() => fork.sessions.dispose());
	await ask(fork.sessions, branch.id, '继续整理。');
	assert.deepEqual(event(forked.requests[0]!), event(continued));
});

/** 请求时间线上的标记：一批调用、单条回执、原生工具事件、共享待办增量、计数摘要。 */
const timeline = (request: ModelRequest) => request.messages.flatMap((message) => message.toolCalls?.length ? ['call']
	: message.role === 'tool' ? [message.toolCallId]
	: message.toolsAdded?.length ? ['tools']
	: message.promptSections?.some(({ text }) => text.startsWith('Shared task list')) ? ['TASK']
	: message.promptSections?.some(({ text }) => text.includes('(counts only)')) ? ['SUM'] : []);

for (const transport of [undefined, 'native-changes'] as const) {
	void test(`历史工具回执：登记可折叠段不改变共享待办增量的位置，续聊与重启后的时间线和同一轮内一致（${transport ?? 'flat'}）`, async t => {
		const { app } = await fixture(t);
		// 先通过真实搜索发现 TaskCreate，再发三批各 4 次 TaskCreate，共 12 次：每批之后各有一条待办增量。
		const discover = reply('', [{ id: 'find-task-create', name: deferredSearchName, input: { query: 'TaskCreate' } }]);
		const groups = Array.from({ length: 3 }, (_, batch) => reply('', Array.from({ length: 4 }, (_, index): ToolCall =>
			({ id: `create-${batch}-${index}`, name: 'TaskCreate', input: { subject: `step-${batch * 4 + index}`, description: `part-${batch}-${index}` } }))));
		const live = scripted([discover, ...groups, '完成。', '继续任务。'], { transport });
		const session = restart(app, { service: live.service });
		t.after(() => session.sessions.dispose());
		const id = await session.sessions.createConversation();
		await ask(session.sessions, id, '分步创建任务');
		const turn = await ask(session.sessions, id, '继续任务');
		assert.equal(live.requests.length, 6);
		const inTurn = timeline(live.requests[4]!);
		assert.equal(inTurn.filter((mark) => mark === 'TASK').length, 3, '同一轮内每批之后各有一条增量');
		assert.deepEqual(inTurn.filter((mark) => mark === 'call' || mark === 'TASK'), ['call', 'call', 'TASK', 'call', 'TASK', 'call', 'TASK']);
		// 续聊：历史里的增量和同一轮内发出去的位置完全相同，没有挤到整段末尾。
		assert.deepEqual(timeline(live.requests[5]!), inTurn, '续聊后的时间线与同一轮内一致');
		assert.equal(foldedAt(live.requests[5]!), -1);
		assertStablePrefix(live.requests[4]!, live.requests[5]!, '普通续聊');

		// 重启与分叉同样。
		const reopened = scripted(['好的。'], { transport });
		const after = restart(app, { service: reopened.service });
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, id, '再继续。');
		assert.deepEqual(timeline(reopened.requests[0]!), inTurn, '重启后的时间线与同一轮内一致');
		assertStablePrefix(live.requests[5]!, reopened.requests[0]!, '重启后续聊');
		const branch = await session.sessions.forkConversation(id, turn.taskId);
		const forked = scripted(['好的。'], { transport });
		const fork = restart(app, { service: forked.service });
		t.after(() => fork.sessions.dispose());
		await ask(fork.sessions, branch.id, '继续任务。');
		assert.deepEqual(timeline(forked.requests[0]!), inTurn);
	});
}

void test('历史工具回执：真正折叠时按完整批次分段，每条摘要留在原位，共享待办的增量仍跟在它依据的那一批之后', async t => {
	const { app, cwd } = await fixture(t);
	await stock(cwd);
	// 先真实发现 TaskCreate，再发三批（每批一次 TaskCreate 加三次返回大回执的 Glob）：批与批之间各有一条待办增量。
	const discover = reply('', [{ id: 'find-task-create', name: deferredSearchName, input: { query: 'TaskCreate' } }]);
	const batch = (group: number): ToolCall[] => [
		{ id: `create-${group}`, name: 'TaskCreate', input: { subject: `step-${group}`, description: `part-${group}` } },
		...[0, 1, 2].map((index): ToolCall => ({ id: `glob-${group}-${index}`, name: 'Glob', input: { pattern: `d${group * 3 + index}/*.md` } })),
	];
	const live = scripted([discover, reply('', batch(0)), reply('', batch(1)), reply('', batch(2)), '第一轮完成。', '继续任务。', '再继续。']);
	live.service.contextLimits = () => ({ contextWindow: 48_000, maxTokens: 4_000 });
	const session = restart(app, { service: live.service });
	t.after(() => session.sessions.dispose());
	const id = await session.sessions.createConversation();
	await ask(session.sessions, id, '分步整理。');
	// 同一轮内从不折叠当前任务的回执；每批之后的增量都在。
	assert.equal(foldedAt(live.requests[4]!), -1);
	assert.equal(timeline(live.requests[4]!).filter((mark) => mark === 'TASK').length, 3);
	await ask(session.sessions, id, '继续任务。');
	const request = live.requests[5]!;
	// 放不下了才折叠：三段各折成一条摘要，增量的相对位置不变，回执不再逐条发送。
	assert.deepEqual(timeline(request), ['SUM', 'TASK', 'SUM', 'TASK', 'SUM', 'TASK'], '每条摘要后面跟着它依据的那一批的增量');
	assert.equal(request.messages.filter(({ role }) => role === 'tool').length, 0);
	assert.match(text(request), /counts only\): (?:Glob 3, TaskCreate 1|TaskCreate 1, Glob 3)\./u);
	assert.doesNotMatch(text(request), /chapter-000/u, '被折叠的大回执不再发送');
	// 之后保持折叠，且不再变化。
	await ask(session.sessions, id, '再继续。');
	assert.deepEqual(timeline(live.requests[6]!), timeline(request));
	assertStablePrefix(request, live.requests[6]!, '折叠之后续聊');
});
