import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ScribeServices } from '../../../../types';
import { previewAdoption } from '../../adopt';
import { NovelAssistant, type Preview } from '../../assistant';
import { approvedIndexes, type NovelCard } from '../../cards';
import { NovelDesk } from '../../desk';
import { currentNote, focusKey, linkedScenes, notesOf, novelSteps, stepFields } from '../../model';
import { recordIsCurrent } from '../../records';
import { memoryDrive, testBook } from '../../tests/memoryDrive';
import type { NovelRequest, NovelSearch } from '..';
import { candidate, fixture } from './modelFixture';

async function studio(t: TestContext) {
	const { book, files } = testBook('作品/潮汐', '潮汐');
	const disk = memoryDrive(files);
	const model = fixture();
	const services = { settings: model.settings, communication: { models: model.models } } as unknown as ScribeServices;
	const open = () => NovelDesk.open(disk.drive, disk.store, book.root);
	let desk = await open(), ai = new NovelAssistant(desk, services);
	t.after(async () => { await desk.close(); });
	const card = (id: string) => desk.state.cards.find(c => c.id === id)!;
	const run = async (p: Preview, values: Record<string, string> | string) => {
		model.state.content = typeof values === 'string' ? values : JSON.stringify(candidate(p.plan, values));
		const before = disk.writes();
		let id = '';
		await ai.generate(p, token => { id = token; });
		assert.equal(ai.running, false);
		assert.equal(disk.writes(), before, '模型返回候选时不应写入笔记');
		return card(id);
	};
	const generate = async (r: NovelRequest, values: Record<string, string> | string) => {
		const result = await run(await ai.preview(r), values);
		assert.equal(result.status, 'complete', result.error);
		return result;
	};
	const adoption = (c: NovelCard) => previewAdoption(desk.base, card(c.id), desk.journal.data.accepted);
	const accept = async (c: NovelCard) => {
		const proposal = adoption(c);
		assert.equal(proposal.error, undefined);
		assert.ok(proposal.files.length);
		return desk.accept(c.id, proposal.digest);
	};
	const reopen = async () => {
		await desk.close();
		desk = await open();
		ai = new NovelAssistant(desk, services);
		assert.equal(desk.recovered, false);
		assert.equal(desk.dirty, false);
	};
	return { get desk() { return desk; }, get ai() { return ai; }, disk, model, card, run, generate, adoption, accept, reopen };
}

void test('十步和世界观的整步生成、辅助改稿、确认、回读与显式关联', async t => {
	const s = await studio(t);
	for (const step of [...novelSteps, 11 as const]) {
		s.desk.navigate(step);
		const active = s.desk.active;
		const field = focusKey[step];
		const full = await s.generate({ step, mode: 'full', noteId: active?.id, count: 2 }, {
			name: '条目' + step, role: '主角', pov: '条目3', cast: '条目3', kind: '物品', titles: '潮线、长夜', [field]: '初稿' + step,
		});
		assert.equal(full.alts.length, 2);
		assert.deepEqual(full.alts[0]!.rows.map(r => r.field), stepFields[step]);
		s.desk.patchCard(full.id, { branch: 1 });
		const id = await s.accept(full);
		assert.ok(id);
		if (active) assert.equal(id, active.id);
		await s.reopen();
		const n = currentNote(s.desk.book, step, id)!;
		assert.equal(n.id, id);
		assert.equal(n.fields[field], '初稿' + step);
		for (const row of full.alts[1]!.rows) assert.equal(n.fields[row.field], row.value, '字段回读 ' + step + ' ' + row.field);
		const assist = await s.generate({ step, mode: 'assist', noteId: id, field, tool: 'rewrite' }, { [field]: '修改稿' + step });
		assert.equal(assist.alts[0]!.rows.length, 1);
		assert.equal(assist.alts[0]!.rows[0]!.before, '初稿' + step);
		assert.equal(await s.accept(assist), id);
		await s.reopen();
		assert.equal(currentNote(s.desk.book, step, id)!.fields[field], '修改稿' + step);
		assert.equal(s.card(full.id).branch, 1);
		assert.equal(approvedIndexes(s.card(assist.id), s.desk.journal.data.accepted).size, 1);
		if (step !== 11) await s.desk.apply('手动确认', edit => edit.status(step, 'done'));
	}
	const person = currentNote(s.desk.book, 3)!;
	const scene = currentNote(s.desk.book, 8)!;
	const chapter = currentNote(s.desk.book, 10)!;
	assert.equal(person.fields.outline, '修改稿5');
	assert.equal(person.fields.profile, '修改稿7');
	assert.equal(scene.fields.plan, '修改稿9');
	assert.equal(scene.links.cast?.length ?? 0, 0);
	assert.deepEqual(linkedScenes(s.desk.book, chapter.id), []);
	await s.desk.apply('作者明确建立关联', edit => {
		edit.link(scene.id, 'chapters', [chapter.id]);
		edit.link(scene.id, 'cast', [person.id]);
		edit.link(scene.id, 'pov', [person.id]);
	});
	await s.reopen();
	assert.deepEqual(linkedScenes(s.desk.book, chapter.id).map(n => n.id), [scene.id]);
	const p = await s.ai.preview({ mode: 'assist', step: 10, noteId: chapter.id, tool: 'continue' });
	assert.ok(p.plan.sources.some(r => r.noteId === scene.id && r.text === '修改稿9'));
});

void test('作者的手写不被补缺覆盖，新角色逐项采纳并跨重启续接同一身份', async t => {
	const s = await studio(t);
	const premise = currentNote(s.desk.book, 1)!;
	s.desk.edit(premise.id, 'pitch', '作者保留的核心创意。');
	const fill = await s.generate({ step: 1, mode: 'full', fillOnly: true }, { genre: '悬疑', titles: '潮线' });
	assert.ok(fill.alts[0]!.rows.every(r => r.field !== 'pitch'));
	await s.accept(fill);
	await s.reopen();
	assert.equal(currentNote(s.desk.book, 1)!.fields.pitch, '作者保留的核心创意。');
	const role = await s.generate({ step: 3, mode: 'full', count: 2 }, { name: '纪遥', role: '主角', goal: '登船' });
	s.desk.patchCard(role.id, { selected: { 0: [1] } });
	assert.match(s.adoption(role).error!, /名称/u);
	s.desk.patchCard(role.id, { selected: { 0: [0, 1] } });
	const id = await s.accept(role);
	await s.reopen();
	assert.equal(notesOf(s.desk.book, 'person').length, 1);
	assert.ok(!currentNote(s.desk.book, 3)!.fields.goal);
	s.desk.patchCard(role.id, { branch: 1 });
	assert.match(s.adoption(role).error!, /另一方案/u);
	const index = role.alts[0]!.rows.findIndex(r => r.field === 'goal');
	s.desk.patchCard(role.id, { branch: 0, selected: { 0: [index] }, edits: { 0: { [index]: '抢在黎明前登船' } } });
	assert.equal(await s.accept(role), id);
	await s.reopen();
	const people = notesOf(s.desk.book, 'person');
	assert.equal(people.length, 1);
	assert.equal(people[0]!.fields.goal, '抢在黎明前登船');
	assert.equal(approvedIndexes(s.card(role.id), s.desk.journal.data.accepted).size, 3);
	assert.match(s.adoption(role).error!, /选择/u);
});

void test('局部替换、候选过期、章节证据确认和正文变动后的失效', async t => {
	const s = await studio(t);
	const id = currentNote(s.desk.book, 10)!.id;
	s.desk.edit(id, 'body', '潮来。潮来。');
	const edit = await s.generate({ step: 10, mode: 'assist', noteId: id, tool: 'rewrite',
		selection: { from: 3, to: 6, text: '潮来。' } }, { body: '船到了。' });
	const stale = await s.generate({ step: 10, mode: 'assist', noteId: id, tool: 'continue' }, { body: '风起。' });
	const preview = s.adoption(stale);
	await s.accept(edit);
	await assert.rejects(s.desk.accept(stale.id, preview.digest), /改变/u);
	await s.reopen();
	assert.equal(currentNote(s.desk.book, 10)!.fields.body, '潮来。船到了。');
	const memory = await s.generate({ step: 10, mode: 'memory', noteId: id }, { evidence: '船到了。', knownBy: '未明确' });
	assert.equal(notesOf(s.desk.book, 'memory').length, 0);
	await s.accept(memory);
	await s.reopen();
	const record = notesOf(s.desk.book, 'memory')[0]!;
	assert.ok(recordIsCurrent(s.desk.book, record));
	s.desk.edit(id, 'body', '潮来。船还在港外。');
	const p = await s.ai.preview({ step: 8, mode: 'assist' });
	assert.ok(!p.plan.sources.some(source => source.noteId === record.id));
	assert.equal(recordIsCurrent(s.desk.book, record), false);
});

void test('多轮讨论仅续接同一会话和目标，禁用历史、驳回、切换会话或改稿会隔离旧答复', async t => {
	const s = await studio(t);
	const id = currentNote(s.desk.book, 1)!.id;
	s.desk.edit(id, 'pitch', '潮汐。');
	const question = { step: 1, mode: 'discuss', noteId: id, hint: '结尾如何安排？' } as const;
	const reply = await s.generate(question, '最后一艘船可以逆流。');
	assert.equal(reply.alts.length, 0);
	assert.ok(s.adoption(reply).error);
	await s.reopen();
	const next = { ...question, hint: '还有其他写法吗？' };
	const p = await s.ai.preview(next);
	assert.deepEqual(p.plan.history, [{ role: 'user', text: question.hint }, { role: 'assistant', text: reply.text }]);
	assert.deepEqual((await s.ai.preview(next, undefined, false)).plan.history, []);
	assert.throws(() => s.ai.generate(p, () => {}), /失效/u);
	const prior = s.desk.state.session;
	s.desk.changeSession();
	assert.deepEqual((await s.ai.preview(next)).plan.history, []);
	s.desk.changeSession(prior);
	s.desk.patchCard(reply.id, { rejected: true });
	assert.deepEqual((await s.ai.preview(next)).plan.history, []);
	s.desk.patchCard(reply.id, { rejected: false });
	s.desk.edit(id, 'pitch', '重写。');
	assert.deepEqual((await s.ai.preview(next)).plan.history, []);
});

void test('预览后撤权、改写目标、流式取消和不完整回包留下可追踪状态，不能采纳', async t => {
	const s = await studio(t);
	const n = currentNote(s.desk.book, 1)!;
	const c = currentNote(s.desk.book, 10)!;
	s.desk.edit(c.id, 'body', '远处传来一声汽笛。');
	await s.desk.flush();
	const request: NovelRequest = { step: 1, mode: 'assist', noteId: n.id };
	const refs = [{ noteId: c.id, field: 'body' }];
	let granted = true;
	const search: NovelSearch = { kind: 'keyword', message: '模拟', refs, verify: async () => granted };
	const p = await s.ai.preview({ ...request, retrieved: refs }, search);
	s.model.state.beforeSend = () => { granted = false; };
	const revoked = await s.run(p, { pitch: '不应发送' });
	assert.equal(revoked.status, 'error');
	assert.equal(s.model.sent.length, 0);
	const dirtyPreview = await s.ai.preview(request);
	s.desk.edit(n.id, 'pitch', '正在手写。');
	const dirty = await s.run(dirtyPreview, { pitch: '不能覆盖正在写作的内容' });
	assert.equal(dirty.status, 'error');
	assert.equal(s.model.sent.length, 0);
	s.model.state.onStream = () => s.ai.stop();
	const stopped = await s.run(await s.ai.preview(request), { pitch: '不应被采纳' });
	assert.equal(stopped.status, 'cancelled');
	assert.equal(s.model.state.cancelled, true);
	s.model.state.onStream = () => {};
	const bad = await s.run(await s.ai.preview(request), '{"alts":[');
	await s.reopen();
	assert.equal(bad.status, 'error');
	for (const card of [revoked, dirty, stopped, bad]) {
		assert.equal(s.card(card.id).alts.length, 0);
		assert.equal(s.card(card.id).status, card.status);
		assert.ok(s.adoption(card).error);
	}
	assert.equal(currentNote(s.desk.book, 1)!.fields.pitch, '正在手写。');
});

void test('空白书可从后续步骤建档，批量生成按身份补齐，设定分类只在创建时生成', async t => {
	const s = await studio(t);
	const group = await s.ai.preview({ step: 5, mode: 'full', newCount: 2 });
	const data = candidate(group.plan);
	const ids = [...new Set(group.plan.targets.map(row => row.noteId))];
	assert.equal(ids.length, 2);
	for (const row of data.alts[0]!.rows) {
		const target = group.plan.targets[row.n - 1]!;
		const offset = ids.indexOf(target.noteId);
		row.value = target.field === 'name' ? ['纪遥', '荆实'][offset]! : '大纲' + offset;
	}
	const draft = await s.run(group, JSON.stringify(data));
	await s.accept(draft);
	await s.reopen();
	const people = notesOf(s.desk.book, 'person');
	assert.equal(people.length, 2);
	for (const [i, id] of ids.entries()) assert.equal(people.find(n => n.id === id)!.fields.outline, '大纲' + i);
	const all = await s.generate({ step: 7, mode: 'full', all: true, fillOnly: true }, { profile: '试写人物档案' });
	assert.equal(all.alts[0]!.rows.length, 2);
	await s.accept(all);
	const scene = await s.generate({ step: 9, mode: 'full' }, { name: '登船', plan: '错过末班船。' });
	await s.accept(scene);
	const item = await s.generate({ step: 11, mode: 'assist', tool: 'world' }, { name: '船票', kind: '物品', desc: '通行凭证' });
	const id = await s.accept(item);
	await s.reopen();
	assert.ok(notesOf(s.desk.book, 'person').every(n => n.fields.profile === '试写人物档案'));
	assert.equal(currentNote(s.desk.book, 9)!.fields.plan, '错过末班船。');
	assert.equal(currentNote(s.desk.book, 11)!.fields.kind, '物品');
	assert.match(currentNote(s.desk.book, 11)!.path, /63_物品/u);
	const p = await s.ai.preview({ step: 11, mode: 'full', noteId: id });
	assert.ok(!p.plan.targets.some(row => row.field === 'kind'));
	await assert.rejects(s.ai.preview({ step: 11, mode: 'assist', noteId: id, field: 'kind' }), /种类/u);
});

void test('全书审读意见进入可重开的历史，跨章修改会在发出前中断，意见不能直接采纳', async t => {
	const s = await studio(t);
	const first = currentNote(s.desk.book, 10)!;
	s.desk.edit(first.id, 'body', '岸上还挂着风铃。');
	await s.desk.flush();
	const second = await s.desk.apply('新增一章', edit => edit.add('chapter', { name: '雾起', body: '风铃随船离岸。' }).id);
	const request: NovelRequest = { mode: 'review', step: 10, all: true, noteId: first.id };
	const p = await s.ai.preview(request);
	assert.equal(p.plan.coverage?.full, 2);
	assert.equal(p.plan.targets.length, 0);
	const before = new Map(s.disk.files);
	const review = await s.run(p, '第一章和第二章之间缺少风铃移交的说明。');
	assert.equal(review.status, 'complete');
	assert.equal(review.alts.length, 0);
	assert.equal(review.request.all, true);
	await s.reopen();
	assert.deepEqual(s.disk.files, before);
	assert.equal(s.card(review.id).text, review.text);
	assert.ok(s.adoption(review).error);
	const retry = await s.ai.preview(request);
	s.desk.edit(second, 'body', '水手解下风铃，带上了船。');
	await s.desk.flush();
	const rejected = await s.run(retry, '不可复用旧预览。');
	assert.equal(rejected.status, 'error');
	assert.equal(s.model.sent.length, 1);
});

void test('新场景只采纳名称后，视点留空，余下字段仍可继续采纳', async t => {
	const studioState = await studio(t);
	const card = await studioState.generate({step: 8, mode: 'full', newCount: 1}, {name: '钟楼', pov: '林舟'});
	const name = card.alts[0]!.rows.findIndex(row => row.field === 'name');
	studioState.desk.patchCard(card.id, {selected: {0: [name]}});
	const id = await studioState.accept(card);
	const scene = () => notesOf(studioState.desk.book, 'scene').find(n => n.id === id)!;
	assert.equal(scene().fields.name, '钟楼');
	assert.equal(scene().fields.pov ?? '', '');
	studioState.desk.patchCard(card.id, {selected: {0: card.alts[0]!.rows.map((_, i) => i)}});
	await studioState.accept(card);
	assert.equal(scene().fields.pov, '林舟');
	assert.equal(scene().links.pov, undefined);
	assert.equal(notesOf(studioState.desk.book, 'scene').length, 1);
});

void test('助手连续提取两条独立事实，不会覆盖本章总记录，已知事件与角色知情时间相互独立', async t => {
	const s = await studio(t);
	const first = currentNote(s.desk.book, 10)!;
	const evidence = '林舟收到银表';
	const {second, third, fourth, lin, shen} = await s.desk.apply('准备', edit => {
		edit.field(first.id, 'body', '林舟收到银表。沈青藏起钥匙。两人在钟楼重逢。');
		const ch = (name: string) => edit.add('chapter', {name, body: '暮色沉沉。'}).id;
		return {second: ch('夜访'), third: ch('塔顶'), fourth: ch('天明'),
			lin: edit.add('person', {name: '林舟'}).id, shen: edit.add('person', {name: '沈青'}).id};
	});
	const request = {step: 10, mode: 'memory', noteId: first.id} as const;
	const extract = async (summary: string, evidence: string, knownBy: string, newFact = false) => {
		const c = await s.generate({...request, newFact}, {summary, evidence, knownBy, hooks: '未明确', state: summary});
		assert.ok(c.dispatched);
		return (await s.accept(c))!;
	};
	const original = await extract('重逢', '两人在钟楼重逢', '林舟、沈青');
	const watch = await extract('银表在林舟手上', evidence, '林舟', true);
	const key = await extract('钥匙在沈青手里', '沈青藏起钥匙', '沈青', true);
	assert.equal(new Set([original, watch, key]).size, 3);
	await s.desk.apply('确认时点', edit => {
		edit.field(watch, 'when', '倒叙中的前一晚');
		edit.field(watch, 'starts', second);
		edit.field(watch, 'learned', third);
		edit.field(watch, 'ends', fourth);
		edit.field(watch, 'confirmed', 'true');
	});
	await s.reopen();
	const records = notesOf(s.desk.book, 'memory');
	assert.equal(records.length, 3);
	assert.equal(records.find(n => n.id === original)?.fields.summary, '重逢');
	const preview = async (noteId: string, pov?: string) => {
		const {plan} = await s.ai.preview({step: 10, mode: 'assist', tool: 'continue', noteId, pov});
		return plan.sources.filter(src => src.source === 'memory').map(src => src.text).join(' ');
	};
	assert.match(await preview(second), /银表在林舟手上/u);
	assert.doesNotMatch(await preview(second, lin), /银表在林舟手上|沈青藏起钥匙/u);
	assert.match(await preview(second, shen), /钥匙在沈青手里/u);
	assert.match(await preview(third, lin), /倒叙中的前一晚/u);
	assert.doesNotMatch(await preview(third, shen), /银表在林舟手上/u);
	assert.doesNotMatch(await preview(fourth), /银表在林舟手上/u);
	const review = await s.ai.preview({step: 10, mode: 'review', all: true});
	assert.ok(review.plan.sources.some(source => source.noteId === watch && source.label.includes('第 3 章知情')));
	assert.equal(review.plan.coverage?.records, 3);
	const only = await s.ai.preview({step: 10, mode: 'review', all: true, exclude: [third]});
	assert.ok(!only.plan.sources.some(source => source.noteId === watch));
	const update = await s.ai.preview(request);
	assert.ok(update.plan.targets.every(row => row.noteId === original && !row.create));
	const candidate = await s.generate({step: 10, mode: 'assist', tool: 'continue', noteId: third, pov: lin}, {body: '他拿出了表。'});
	assert.equal(s.adoption(candidate).error, undefined);
	await s.desk.apply('撤销事实对本章的有效性', edit => {
		edit.field(watch, 'learned', second);
		edit.field(watch, 'ends', third);
		edit.field(watch, 'confirmed', 'true');
	});
	assert.match(s.adoption(candidate).error!, /生效范围已变化/u);
	assert.equal(currentNote(s.desk.book, 10, third)?.fields.body, '暮色沉沉。');
});
