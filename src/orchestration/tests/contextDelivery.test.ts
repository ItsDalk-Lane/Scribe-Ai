import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedReadableReports, commitDeliveries, contextDeliveryKey, flushDeliveries, restoreDeliveryState, isSavedContextDelivery, memoryAnchorKey, savedTaskChain, savedTaskState,
	type DeliveryHost, type SavedContextDelivery, type SavedMemoryDelivery, type SavedTaskDelivery, type TaskDelivery } from '../context/contextDelivery';
import { fullTaskList, placeTaskList, type TaskListState } from '../context/taskListContext';
import type { Message, ModelRequest } from '../../types';
import { createRunPromptContext } from '../context/promptContext';
import { RequestDelivery, TaskDeliveries } from '../context/requestDelivery';

const section = (text: string) => ({ tag: 'reference-material' as const, text });
/** 增量锚定在本轮第 1 条消息之后；记录自身的 after 只是提交位置。 */
const task = (after: number, text?: string, reset = false): SavedTaskDelivery => ({ kind: 'tasks', after, latest: { batch: 1, tasks: [] },
	...(reset && { reset: true as const }), ...(text && { update: { after: 1, section: section(text) } }) });
const memory = (ids: string[], distilled = false): SavedMemoryDelivery => ({ kind: 'memory', after: 2, binding: 'a'.repeat(64),
	anchors: ids.map((id) => ({ anchorKey: id, refs: [{ id: 'entry', version: 1, fileHash: 'b'.repeat(64), category: 'experience', scope: { kind: 'global' as const } }],
		scores: [0.5], distilled })) });
const texts = (disk: readonly SavedContextDelivery[]) => disk.flatMap((item) => item.kind === 'tasks' ? [item.update?.section.text ?? item.base?.text ?? '(开头)'] : []);

void test('交付记录只在派发后写入：内容不变不重复写，写失败留到下次提交或本轮结束补写，按序补齐中间增量', async () => {
	const disk: SavedContextDelivery[] = [];
	let failures = 0;
	const host: DeliveryHost = { saved: new Map(), record: async (deliveries) => {
		if (failures-- > 0) throw new Error('disk full');
		disk.push(...deliveries);
	} };
	assert.equal(contextDeliveryKey(task(1, '一')), contextDeliveryKey(task(9, '一')), '内容标识不含消息位置');
	await commitDeliveries(host, [task(1, '一')]);
	assert.deepEqual(texts(disk), ['一']);
	await commitDeliveries(host, [task(3, '一')]);
	assert.equal(disk.length, 1, '内容不变不重复写');
	await commitDeliveries(undefined, [task(3, '二')]);
	assert.equal(disk.length, 1, '没有记录入口的隔离场景不写');

	// 写失败不影响已发出的请求；后续真实增量即使改回原值，也不能吞掉中间状态。
	failures = 1;
	await commitDeliveries(host, [task(3, '二')]);
	assert.equal(host.unsaved?.length, 1, '写失败留给之后的提交或本轮结束时补写');
	await commitDeliveries(host, [task(5, '一')]);
	assert.equal(host.unsaved, undefined);
	assert.deepEqual(texts(disk), ['一', '二', '一'], '不能把待办增量当作完整快照相互覆盖');

	// 仍是最新状态的没写成：本轮结束时补写一次，成功后才算已保存。
	failures = 1;
	await commitDeliveries(host, [task(5, '三')]);
	await flushDeliveries(host);
	assert.deepEqual(texts(disk), ['一', '二', '一', '三']);
	await flushDeliveries(host);
	assert.equal(disk.length, 4);
	failures = 2;
	await commitDeliveries(host, [task(6, '四')]);
	await flushDeliveries(host);
	await flushDeliveries(host);
	assert.deepEqual(texts(disk), ['一', '二', '一', '三'], '一直写不进去就只沿用上次成功的那份');
	assert.equal((host.unsaved as SavedContextDelivery[] | undefined)?.length, 1, '最终写盘失败不得静默清掉待写内容');
	assert.equal(host.unconfirmed, true, '写盘最终失败必须标出无法确认');
	failures = 0;
	await flushDeliveries(host);
	assert.deepEqual(texts(disk), ['一', '二', '一', '三'], '本轮结束时的补写只做一次，不为补记重发或反复写盘');
});

void test('记忆提醒按锚点合并：同一条链上先后交付的形式只留最新，没变化的锚点不重复写', async () => {
	const disk: SavedContextDelivery[] = [];
	let failures = 0;
	const host: DeliveryHost = { saved: new Map(), record: async (deliveries) => {
		if (failures-- > 0) throw new Error('disk full');
		disk.push(...deliveries);
	} };
	failures = 1;
	await commitDeliveries(host, [memory(['task:a:initial'])]);
	assert.equal(host.unsaved?.length, 1);
	await commitDeliveries(host, [memory(['steer:b'])]);
	assert.deepEqual(disk.flatMap((item) => item.kind === 'memory' ? item.anchors.map(({ anchorKey }) => anchorKey) : []), ['task:a:initial', 'steer:b'],
		'上一次没写成的锚点随这次一起补写');
	await commitDeliveries(host, [memory(['steer:b'])]);
	assert.equal(disk.length, 1, '形式没有变化不重复写');
	// 同一锚点改成精简形式：另一条记录覆盖旧形式，引用、版本、分数与完整或精简状态都在。
	// 同一锚点改成精简形式：另记一条覆盖旧形式，只含引用、版本、分数与完整或精简状态。
	await commitDeliveries(host, [memory(['steer:b'], true)]);
	const latest = disk.at(-1)!;
	assert.ok(latest.kind === 'memory');
	assert.deepEqual(latest.anchors.map((anchor) => [anchor.anchorKey, memoryAnchorKey(anchor)]),
		[['steer:b', memoryAnchorKey(memory(['steer:b'], true).kind === 'memory' ? memory(['steer:b'], true).anchors[0]! : latest.anchors[0]!)]]);
	assert.deepEqual(latest.anchors.map(({ distilled }) => distilled), [true]);
	assert.doesNotMatch(JSON.stringify(disk), /title|summary|steps/u, '不保存记忆正文');
});

void test('共享待办的记录按顺序接成增量链：从头或 reset 的那一条重新开始，最近一次发出的清单供下一轮接着算', () => {
	const chain = savedTaskChain([
		task(1, undefined, true), task(2, '甲'), { ...task(4, '乙'), update: { after: 3, section: section('乙') } }, memory(['x']),
	])!;
	assert.equal(chain.base, undefined);
	assert.deepEqual(chain.updates.map(({ after, section }) => [after, section.text]), [[1, '甲'], [3, '乙']]);
	assert.deepEqual(chain.latest, { batch: 1, tasks: [] });
	const restarted = savedTaskChain([task(1, '甲', true), task(2, '乙'), { ...task(5, undefined, true), base: section('丙') }, task(6, '丁')])!;
	assert.equal(restarted.base?.text, '丙', '重新开始时完整清单挂在提问上');
	assert.deepEqual(restarted.updates.map(({ section }) => section.text), ['丁'], 'reset 之前的增量不再属于当前这条链');
	const state = { batch: 2, tasks: [{ id: '9', subject: '九', status: 'pending' as const, blockedBy: [], blocks: [] }] };
	assert.deepEqual(savedTaskState([[task(1, '甲')], [memory(['x'])]]), { batch: 1, tasks: [] });
	assert.deepEqual(savedTaskState([[task(1, '甲')], [{ ...task(2, '乙'), latest: state }]]), state);
	assert.equal(savedTaskChain(undefined), undefined);
	assert.equal(savedTaskState([]), undefined);
});

void test('记录校验：只接受结构完整的引用、增量与材料，正文超限或带未知类别的按没有记录处理', () => {
	assert.equal(isSavedContextDelivery(memory(['a'])), true);
	assert.equal(isSavedContextDelivery(memory(['a', 'b'], true)), true);
	assert.equal(isSavedContextDelivery(task(3, '甲', true)), true);
	assert.equal(isSavedContextDelivery({ ...task(3, '甲'), base: section('完整清单') }), true);
	assert.equal(isSavedContextDelivery({ ...task(3, '甲'), update: { after: 9, section: section('越界') } }), false, '增量不能超出记录的消息范围');
	assert.equal(isSavedContextDelivery({ ...task(3, '甲'), latest: { tasks: 'bad' } }), false);
	assert.equal(isSavedContextDelivery({ ...memory(['a']), binding: 'not-a-hash' }), false);
	assert.equal(isSavedContextDelivery({ ...memory(['a']), anchors: [{ anchorKey: 'a', refs: [], scores: [], distilled: false }] }), false, '提醒至少含一条引用');
	assert.equal(isSavedContextDelivery({ kind: 'memory', after: 1, binding: 'a'.repeat(64), anchors: [{ anchorKey: 'a', refs: [{ id: 'e', version: 1, fileHash: 'zz', category: 'experience', scope: { kind: 'global' } }], scores: [1], distilled: false }] }), false, '引用必须是内容摘要');
	const anchor = memory(['a']).kind === 'memory' ? memory(['a']).anchors[0]! : { anchorKey: '', refs: [], scores: [1], distilled: false };
	assert.equal(isSavedContextDelivery({ ...memory(['a']), anchors: [{ ...anchor, scores: [] }] }), false, '分数与引用一一对应');
	assert.equal(isSavedContextDelivery({ ...memory(['a']), anchors: [{ ...anchor, scores: [Number.NaN] }] }), false, '分数必须是有限数值');
	const note = { kind: 'note', path: '笔记.md', fingerprint: 'c'.repeat(64), sections: [{ tag: 'selected-material', text: 'x'.repeat(10) }] };
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [note, { ...note, lines: [2, 3] }, { ...note, lines: [0, 3] }] }), false, '行选区从 1 开始');
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [note, { ...note, lines: [2, 3] }] }), true);
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ ...note, sections: [{ tag: 'system-prompt', text: 'x' }] }] }), false);
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ ...note, sections: [{ tag: 'selected-material', text: 'x'.repeat(40_000) }] }] }), false, '单段正文有上限');
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ kind: 'sample', sources: [], sections: note.sections }] }), false, '数据样本必须写明来源');
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ kind: 'report', sources: [{ path: 'a.pdf', fingerprint: 'e'.repeat(64), version: '1:2:3:4:5' }], sections: note.sections }] }), true);
	// 可选的交付记录逐项校验：清单里混进空值或残缺行时整条跳过，不让之后的增量计算读到 task.id 崩溃。
	assert.equal(isSavedContextDelivery({ kind: 'tasks', after: 1, reset: true, latest: { tasks: [null] } }), false);
	assert.equal(isSavedContextDelivery({ kind: 'tasks', after: 1, reset: true, latest: { tasks: [{ id: '1' }] } }), false);
	assert.equal(isSavedContextDelivery({ kind: 'tasks', after: 1, reset: true, latest: { tasks: [{ id: '1', subject: '甲', status: 'doing', blockedBy: [], blocks: [] }] } }), false, '状态取值受限');
	assert.equal(isSavedContextDelivery({ kind: 'tasks', after: 1, reset: true, latest: { tasks: [{ id: '1', subject: '甲', status: 'pending', blockedBy: [1], blocks: [] }] } }), false);
	assert.equal(isSavedContextDelivery({ kind: 'tasks', after: 1, reset: true, latest: { tasks: [{ id: '1', subject: '甲', status: 'pending', blockedBy: [], blocks: [], extra: 'x' }] } }), false, '未知字段不进入请求');
	assert.equal(isSavedContextDelivery({ kind: 'tasks', after: 1, reset: true, latest: { batch: 1, tasks: [], remaining: -1 } }), false);
	const row = { id: '1', subject: '甲', status: 'pending', blockedBy: [], blocks: [] };
	assert.equal(isSavedContextDelivery({ kind: 'tasks', after: 1, reset: true, latest: { batch: 2, tasks: [row, { ...row, id: '2', status: 'completed', owner: 'root', awaitingPlanApproval: true }], remaining: 3 } }), true);
	// 随记录保存的完整报告：编号、来源指纹与正文上限都要合规，超限的记录整条跳过。
	const report = { kind: 'report', sources: [], sections: note.sections };
	const readable = { reference: 'attachment-report:1', source: { path: 'a.pdf', fingerprint: 'e'.repeat(64) }, content: '全文' };
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ ...report, readable: [readable] }] }), true);
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ ...report, readable: [{ ...readable, reference: 'attachment-report:0' }] }] }), false);
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ ...report, readable: [{ ...readable, content: 1 }] }] }), false);
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ ...report, readable: [{ ...readable, source: { path: 'a.pdf', fingerprint: 'bad' } }] }] }), false);
	assert.equal(isSavedContextDelivery({ kind: 'materials', after: 1, route: 'd'.repeat(64), items: [{ kind: 'sample', sources: [{ path: 'a.csv', fingerprint: 'e'.repeat(64) }], sections: note.sections, readable: [readable] }] }), false, '数据样本不带报告正文');
	// 记录预算放不下时只保存前面的完整报告，其余编号照常回放、续做时不可读。
	const heavy = { reference: 'attachment-report:1', content: 'x'.repeat(70 * 1024) };
	assert.deepEqual(boundedReadableReports([heavy, readable]), [readable]);
	assert.equal(boundedReadableReports([{ ...readable, content: 'y'.repeat(100 * 1024) }, { ...readable, reference: 'attachment-report:2', content: 'z'.repeat(40 * 1024) }]).length, 1);
	const imageCredential = { messageIndex: 2, role: 'tool', toolCallId: 'read-img', toolName: 'Read', imageIndex: 0,
		kind: 'tool', path: '.scribe-ai/conversations/c/cache/root/scribe-ai-image-abc123/image.png',
		fingerprint: 'e'.repeat(64), source: { kind: 'file', path: 'photo.png', resolved: 'photo.png' } };
	assert.equal(isSavedContextDelivery({ kind: 'images', after: 3, route: 'd'.repeat(64), credentials: [imageCredential] }), true);
	assert.equal(isSavedContextDelivery({ kind: 'images', after: 3, route: 'd'.repeat(64), credentials: [{ ...imageCredential, source: { kind: 'url', path: 'https://example.test/a.png' } }] }), false, '远程来源不能作为可回放凭据');
	assert.equal(isSavedContextDelivery({ kind: 'images', after: 3, route: 'd'.repeat(64), credentials: [{ ...imageCredential, fingerprint: 'bad' }] }), false);
	const knowledgeItem = { messageIndex: 2, toolCallId: 'k', origin: 'manual', receiptHash: 'b'.repeat(64),
		delivered: [{ documentPath: 'docs/a.md', chunkIndex: 0, contentHash: 'c', documentVersion: 'v' }], omitted: 0 };
	assert.equal(isSavedContextDelivery({ kind: 'knowledge', after: 3, route: 'd'.repeat(64), workspace: 'vault', items: [knowledgeItem] }), true);
	assert.equal(isSavedContextDelivery({ kind: 'knowledge', after: 3, route: 'bad', workspace: 'vault', items: [knowledgeItem] }), false);
	assert.equal(isSavedContextDelivery({ kind: 'knowledge', after: 3, route: 'd'.repeat(64), workspace: 'vault', items: [{ ...knowledgeItem, delivered: [] }] }), false);
	assert.equal(isSavedContextDelivery({ kind: 'unknown', after: 1 }), false);
	assert.equal(isSavedContextDelivery({ ...task(1), after: -1 }), false);
});

void test('共享待办的放置：空清单不动提问，变化只追加；增量链接不上时重新开始，清空后只发移除增量', () => {
	const tasks = (subjects: string[], batch = 1) => ({ batch, tasks: subjects.map((id) => ({ id, subject: id, status: 'pending' as const, blockedBy: [], blocks: [] })) });
	const user: Message = { role: 'user', content: '核对。', taskPrompt: { instruction: 3, references: 0, quotes: 0 } };
	const place = (previous: TaskDelivery | undefined, latest: Parameters<typeof placeTaskList>[1], room = 1_000_000) => {
		const outgoing = [structuredClone(user)];
		const messages = [...outgoing];
		const delivery = placeTaskList(previous, latest, outgoing, messages, 3, () => room, () => 50);
		return { delivery, user: outgoing[0]!, extra: messages.slice(1) };
	};
	// 首次出现且为空：不注入，也不算开始新的链。
	const empty = place(undefined, tasks([]));
	assert.deepEqual([empty.delivery.base, empty.delivery.restarted, empty.extra.length], [undefined, undefined, 0]);
	assert.equal(empty.user.promptSections, undefined);
	// 之后出现任务：提问不改写，增量跟在后面。
	const grown = place(empty.delivery, tasks(['甲', '乙']));
	assert.deepEqual([grown.delivery.base, grown.delivery.restarted, grown.extra.length], [undefined, undefined, 1]);
	assert.match(grown.extra[0]!.promptSections![0]!.text, /"subject":"甲"/u);
	// 没有变化：不重复，也不产生新的记录。
	const same = place(grown.delivery, tasks(['甲', '乙']));
	assert.deepEqual([same.delivery.appended, same.delivery.restarted, same.extra.length], [undefined, undefined, 1]);
	assert.equal(JSON.stringify(same.extra[0]), JSON.stringify(grown.extra[0]), '已交付的增量原样留在原位置');
	// 增量链放不下：按当前有界清单重新开始，只记完整清单，不记并不存在的增量。
	const tight = place(grown.delivery, tasks(['甲', '乙', '丙']), 0);
	assert.deepEqual([tight.delivery.restarted, tight.delivery.appended, tight.extra.length, tight.delivery.base?.text.startsWith('Shared task list for this conversation')],
		[true, undefined, 0, true]);
	assert.match(tight.user.promptSections!.at(-1)!.text, /"subject":"丙"/u);
	// 曾有任务后清空：不发空清单，只发一条移除增量说明（余量放得下这一条，但接不上旧的增量链）。
	const cleared = place({ ...grown.delivery, latest: tasks(['甲', '乙']) }, tasks([]), 70);
	assert.deepEqual([cleared.delivery.restarted, cleared.delivery.base, cleared.extra.length], [true, undefined, 1]);
	assert.match(cleared.extra[0]!.promptSections![0]!.text, /"removed":\["甲","乙"\]/u);
	assert.equal(cleared.user.promptSections, undefined);
	// 清空之后状态跟着变空：之后的请求不再注入，也不会把空清单当成新的完整清单发出去。
	assert.deepEqual([cleared.delivery.latest.tasks, cleared.delivery.base], [[], undefined]);
	// 清空之后的下一拍：已发出的移除增量原样留在原位，不再追加，也不注入空清单。
	const settled = place(cleared.delivery, tasks([]));
	assert.deepEqual([settled.delivery.appended, settled.delivery.restarted, settled.extra.length, settled.user.promptSections], [undefined, undefined, 1, undefined]);
	assert.equal(JSON.stringify(settled.extra[0]), JSON.stringify(cleared.extra[0]));
	// 整个批次随改写被撤回而消失：同样只说明移除，不注入空清单。
	const vanished = place({ ...grown.delivery, latest: tasks(['甲', '乙']) }, { tasks: [] }, 70);
	assert.match(vanished.extra[0]!.promptSections![0]!.text, /"removed":\["甲","乙"\]/u);
	assert.doesNotMatch(vanished.extra[0]!.promptSections![0]!.text, /Shared task list for this conversation/u);
	// 本来就是空的清单没有变化：什么都不发。
	const nothing = place({ base: undefined, updates: [], latest: { tasks: [] } }, { tasks: [] }, 70);
	assert.deepEqual([nothing.delivery.appended, nothing.delivery.restarted, nothing.extra.length], [undefined, undefined, 0]);
});

void test('共享待办的回退：只记录实际交付的段落，清空与重新开始都有明示，不重复也不超出余量', () => {
	type Status = TaskListState['tasks'][number]['status'];
	const tasks = (statuses: Status[], batch = 1): TaskListState => ({ batch,
		tasks: statuses.map((status, index) => ({ id: String(index + 1), subject: '核对', status, blockedBy: [] as string[], blocks: [] as string[] })) });
	const user: Message = { role: 'user', content: '核对。', taskPrompt: { instruction: 3, references: 0, quotes: 0 } };
	const pending = tasks(['pending']);
	const completed = tasks(['completed']);
	// 与组装器相同：记录里只放重新开始的完整清单和这次真正追加的增量。
	const record = (delivery: ReturnType<typeof placeTaskList>): SavedTaskDelivery => ({ kind: 'tasks', after: 1, latest: delivery.latest,
		...(delivery.restarted && { reset: true as const, ...(delivery.base && { base: delivery.base }) }),
		...(delivery.appended && { update: delivery.appended }) });
	const replay = (records: SavedContextDelivery[]) => { const chain = savedTaskChain(records)!; return (chain.base ? 1 : 0) + chain.updates.length; };
	const run = (previous: TaskDelivery | undefined, latest: TaskListState, room: number,
		extra: Message[] = [], dropped: Message[] = []) => {
		const outgoing = [structuredClone(user), ...extra];
		const messages = [...outgoing.filter((message) => !dropped.includes(message))];
		const delivery = placeTaskList(previous, latest, outgoing, messages, 1 + extra.length, () => room, () => 2);
		const sent = (delivery.base ? 1 : 0) + messages.filter((message) => message !== outgoing[0] && message.promptSections?.length).length;
		return { delivery, sent, replay: replay([record(delivery)]) };
	};

	// 增量放不下：只发当前完整清单，记录里不带没有插入的增量。
	const tight = run({ updates: [], latest: pending }, completed, 1);
	assert.deepEqual([tight.sent, tight.replay, Boolean(tight.delivery.base), Boolean(tight.delivery.appended)], [1, 1, true, false]);
	assert.equal(tight.delivery.base?.text, fullTaskList(completed).text, '发出并记录的都是当前完整清单');

	// 锚点失效（它依据的回执已不在请求里）与超过 64 段：同样只记下重新开始。
	const calls: Message[] = [
		{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'TaskList', input: {} }] },
		{ role: 'tool', toolCallId: 'c1', toolName: 'TaskList', content: '{}' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'TaskList', input: {} }] },
		{ role: 'tool', toolCallId: 'c2', toolName: 'TaskList', content: '{}' },
	];
	const earlier = { after: 3, section: { tag: 'reference-material' as const, text: '更早的增量' } };
	const latest = { after: 5, section: { tag: 'reference-material' as const, text: '靠后的增量' } };
	const lostAnchor = run({ updates: [earlier, latest], latest: pending }, completed, 1_000_000, calls, [calls[3]!]);
	assert.deepEqual([lostAnchor.sent, lostAnchor.replay, Boolean(lostAnchor.delivery.appended)], [1, 1, false], '锚点失效');
	const overflow = run({ updates: Array.from({ length: 64 }, (_, index) => ({ ...earlier, after: 1, section: { ...earlier.section, text: `增量 ${index}` } })), latest: pending },
		completed, 1_000_000, calls);
	assert.deepEqual([overflow.sent, overflow.replay, Boolean(overflow.delivery.appended)], [1, 1, false], '超过 64 段');

	// 曾有任务后清空：放得下就发一条移除说明并如实记录，不附带完整清单。
	const chain = { updates: [{ after: 1, section: { tag: 'reference-material' as const, text: '之前的增量' } }], latest: pending };
	const cleared = run(chain, tasks([]), 3);
	assert.deepEqual([cleared.sent, cleared.replay, Boolean(cleared.delivery.base), Boolean(cleared.delivery.appended)], [1, 1, false, true]);
	assert.match(record(cleared.delivery).update?.section.text ?? '', /"removed":\["1"\]/u);
	// 连移除说明都放不下：什么都不发，只明确记下重新开始，回放也是 0 段。
	const dropped = run(chain, tasks([]), 1);
	assert.deepEqual([dropped.sent, dropped.replay, Boolean(dropped.delivery.base), record(dropped.delivery).update], [0, 0, false, undefined]);
	assert.equal(record(dropped.delivery).reset, true, '清空后的重新开始有明示');

	// 清空之后没有新变化、旧增量链又接不上：这一步没有发旧增量，就要明确记下重新开始，下一轮才不会把它们带回。
	const settled = run({ updates: [{ after: 1, section: { tag: 'reference-material' as const, text: '移除说明' } }], latest: tasks([]) }, tasks([]), 1);
	assert.deepEqual([settled.sent, settled.replay, record(settled.delivery).reset, record(settled.delivery).update], [0, 0, true, undefined]);
	const history: SavedContextDelivery[] = [
		{ kind: 'tasks', after: 1, update: { after: 1, section: { tag: 'reference-material', text: '移除说明' } }, latest: pending },
		record(settled.delivery),
	];
	assert.equal(replay(history), 0, '之前的增量不再随回放出现');
	// 对照：没有这条记录时回放会多出 1 段。
	assert.equal(replay(history.slice(0, 1)), 1);

	// 重新开始之后清单再变：只追加新的增量；连同上一次的完整清单一起回放，两段各一次，不重复。
	const next = run(tight.delivery, tasks(['completed', 'pending']), 1_000_000);
	assert.deepEqual([next.sent, replay([record(tight.delivery), record(next.delivery)]),
		next.delivery.base?.text === fullTaskList(completed).text, Boolean(next.delivery.appended)], [2, 2, true, true]);
	assert.equal(record(next.delivery).reset, undefined, '接得上时不再记重新开始');
	assert.match(fullTaskList(next.delivery.latest).text, /"id":"2"/u);
	assert.doesNotMatch(record(next.delivery).update?.section.text ?? '', /"id":"1"/u, '增量只带变化');
});

void test('前一次写入未结束时收到新一批交付和收尾，增量按顺序补齐，同文不同位置的目录分别保留', async () => {
	const disk: SavedContextDelivery[] = [];
	let writes = 0;
	let resume!: () => void;
	const blocked = new Promise<void>(resolve => { resume = resolve; });
	const host: DeliveryHost = { saved: new Map(), record: async items => {
		if (++writes === 1) {
			await blocked;
			throw new Error('第一次写入失败');
		}
		disk.push(...items);
	} };
	const mcp = (after: number) => ({ kind: 'mcp' as const, after, key: 'a'.repeat(64), entries: [
		{ kind: 'tool' as const, server: 'test', connection: 'b'.repeat(64), name: 'list', label: '查询' },
	] });
	const skills = (path: string) => ({ kind: 'skills' as const, after: 1, scope: [], paths: [path], selected: [], receipts: [], listings: [] });
	const first = commitDeliveries(host, [task(1, '开始'), mcp(1), skills('甲.md')]);
	const second = commitDeliveries(host, [task(2, '完成'), mcp(2), skills('乙.md')]);
	const closing = flushDeliveries(host);
	await Promise.resolve();
	assert.equal(writes, 1);
	resume();
	await Promise.all([first, second, closing]);
	assert.equal(writes, 2);
	assert.deepEqual(texts(disk), ['开始', '完成']);
	assert.deepEqual(disk.filter(item => item.kind === 'mcp').map(item => item.after), [1, 2]);
	assert.deepEqual(disk.filter(item => item.kind === 'skills'), [skills('乙.md')]);
	const reopened: DeliveryHost = { saved: new Map(), record: items => host.record(items) };
	restoreDeliveryState(reopened, disk);
	await commitDeliveries(reopened, [task(2, '完成'), mcp(2), skills('乙.md')]);
	assert.equal(writes, 2);
});

void test('派发后才加载的图片通过同一队列补写，重复回调不再写入', async () => {
	const disk: SavedContextDelivery[] = [];
	let writes = 0;
	const host: DeliveryHost = { saved: new Map(), record: async items => {
		if (++writes === 1) throw new Error('图片落盘失败');
		disk.push(...items);
	} };
	const request: ModelRequest = { providerId: 'test', model: 'test', messages: [], tools: [] };
	const pending = new RequestDelivery(new TaskDeliveries(), host);
	pending.bind(request, () => {});
	await request.onDispatch!('https://model.test', 0);
	assert.equal(writes, 0);
	const reference = { kind: 'images' as const, after: 1, route: 'a'.repeat(64), credentials: [{
		messageIndex: 0, role: 'user' as const, imageIndex: 0, kind: 'file' as const, path: '虚构.png',
		fingerprint: 'b'.repeat(64), source: { kind: 'file' as const, path: '虚构.png' },
	}] };
	await pending.images(reference);
	assert.equal(host.unconfirmed, true);
	await flushDeliveries(host);
	await pending.images(reference);
	assert.equal(host.unconfirmed, false);
	assert.equal(writes, 2);
	assert.deepEqual(disk, [reference]);
});

void test('同一请求的多个提示检查点遇到写入失败时排队，收尾按原顺序补齐', async () => {
	const disk: string[] = [];
	let writes = 0;
	const journal = createRunPromptContext([], undefined, async item => {
		if (++writes === 1) throw new Error('暂时不可写');
		disk.push(item.key);
	});
	const items = ['甲', '乙'].map(key => ({ after: 1, key, section: { tag: 'system-reminder' as const, text: key } }));
	await journal.record(items);
	assert.equal(writes, 1);
	assert.deepEqual(journal.updates(items), []);
	assert.equal(await journal.flush(), true);
	await journal.record(items);
	assert.deepEqual(disk, ['甲', '乙']);
	assert.equal(writes, 3);
});
