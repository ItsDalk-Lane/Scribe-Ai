import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ScribeServices } from '../../../../types';
import { NovelAssistant } from '../../assistant';
import { NovelDesk } from '../../desk';
import { notesOf } from '../../model';
import { memoryDrive, testBook } from '../../tests/memoryDrive';
import type { NovelRequest } from '..';
import { fixture } from './modelFixture';

async function studio(t: TestContext, pov = '全知视角') {
	const initial = testBook();
	const disk = memoryDrive(initial.files);
	const desk = await NovelDesk.open(disk.drive, disk.store, initial.book.root);
	t.after(() => desk.close());
	const model = fixture();
	const services = { settings: model.settings, communication: { models: model.models } } as unknown as ScribeServices;
	const ai = new NovelAssistant(desk, services);
	const firstId = notesOf(desk.book, 'chapter')[0]!.id;
	desk.edit(firstId, 'body', '沈青独自藏起钥匙。');
	await desk.flush();
	const { second, lin, shen, scene, record } = await desk.apply('准备已确认的章节记录', edit => {
		const second = edit.add('chapter', { name: '雨停', body: '林舟在窗前。' }).id;
		const lin = edit.add('person', { name: '林舟' }).id;
		const shen = edit.add('person', { name: '沈青', profile: '掌握钥匙的下落。' }).id;
		const scene = edit.add('scene', { name: '停表', pov, plan: '门外有人敲门。' }).id;
		edit.link(scene, 'chapters', [second]);
		const record = edit.add('memory', { state: '沈青独占钥匙', evidence: '藏起钥匙', knownBy: '沈青',
			sourceVersion: edit.note(firstId).version, confirmed: 'true' }, undefined, firstId).id;
		return { second, lin, shen, scene, record };
	});
	const request: NovelRequest = { step: 10, mode: 'discuss', noteId: second, hint: '接下来谁会来？' };
	const send = async (input: NovelRequest, answer: string) => {
		model.state.content = answer;
		await ai.generate(await ai.preview(input), () => {});
		const card = desk.state.cards[0]!;
		assert.equal(card.status, 'complete', card.error);
		return card;
	};
	return { desk, ai, model, firstId, second, lin, shen, scene, record, request, send };
}

void test('第九、十步未绑定的视点文字不能作为全知视角。显式指定或绑定后按身份提供记录', async t => {
	const { desk, ai, model, firstId, second, lin, shen, scene, record, request, send } = await studio(t, '林舟');
	for (const step of [9, 10] as const) {
		const local = { ...request, step, noteId: step === 9 ? scene : second,
			refs: [{ noteId: firstId, field: 'body' }, { noteId: shen, field: 'profile', text: '掌握钥匙' }] };
		const card = await send(local, '目前无从知晓。');
		assert.ok(card.omitted.some(reason => reason.includes('视点尚未绑定')));
		assert.doesNotMatch(JSON.stringify(model.sent.at(-1)!.messages), /钥匙/u);
		assert.ok(!(await ai.preview({ ...local, pov: lin })).plan.sources.some(s => s.noteId === record));
		const chosen = await ai.preview({ ...local, pov: shen });
		assert.ok(chosen.plan.sources.some(s => s.noteId === record && s.field === 'state'));
		assert.ok(!chosen.plan.sources.some(s => s.noteId === firstId));
	}
	const review = await ai.preview({ step: 10, mode: 'review', all: true });
	assert.equal(review.plan.coverage?.records, 1);
	await desk.apply('关联视点', edit => edit.link(scene, 'pov', [shen]));
	assert.ok((await ai.preview(request)).plan.sources.some(s => s.noteId === record));
	await desk.apply('切换为未绑定的多人视点', edit => edit.field(scene, 'pov', '多人视角'));
	assert.ok(!(await ai.preview(request)).plan.sources.some(s => s.noteId === record));
});

void test('新增限知场景后，旧答复中包含的不再可见的前章秘密不能通过聊天历史带回', async t => {
	const { desk, ai, model, second, lin, record, request, send } = await studio(t);
	const old = await send(request, '沈青独占钥匙。');
	assert.ok(old.sources.some(s => s.noteId === record));
	assert.equal((await ai.preview(request)).plan.history?.length, 2);
	await desk.apply('增加同章限知场景', edit => {
		const added = edit.add('scene', { name: '独处' });
		edit.link(added.id, 'pov', [lin]);
		edit.link(added.id, 'chapters', [second]);
	});
	const current = await send(request, '林舟并不知情。');
	assert.deepEqual(current.history, []);
	assert.doesNotMatch(JSON.stringify(model.sent.at(-1)!.messages), /钥匙/u);
});

void test('选择排除资料或跳过场景规划后，不再沿用包含该资料的讨论', async t => {
	const { desk, ai, request, send } = await studio(t);
	const card = await send(request, '门外有人敲门。');
	const plan = card.sources.find(s => s.field === 'plan')!;
	assert.ok(plan);
	assert.deepEqual((await ai.preview({ ...request, exclude: [plan.id] })).plan.history, []);
	assert.equal((await ai.preview(request)).plan.history?.length, 2);
	await desk.apply('跳过规划', edit => edit.status(9, 'skip'));
	const next = await ai.preview(request);
	assert.ok(!next.plan.sources.some(s => s.field === 'plan'));
	assert.deepEqual(next.plan.history, []);
});

void test('局部讨论不自动沿用全书审读、无可核对出处的摘录及其衍生历史', async t => {
	const { ai, desk, request, send } = await studio(t);
	const global = await send({ step: 10, mode: 'review', all: true }, '结尾门锁已被撬开。');
	assert.deepEqual((await ai.preview(request)).plan.history, []);
	const excerpt = await send({ ...request, attachments: [{ label: '全书审读', text: global.text }] }, '门锁损坏。');
	const followup = await send(request, '先观察房间。');
	assert.deepEqual(followup.history, []);
	// Simulate a persisted turn created by a prior version that inherited this excerpt.
	desk.putCard({ ...followup, history: [{ role: 'user', text: request.hint! }, { role: 'assistant', text: excerpt.text }] });
	assert.deepEqual((await ai.preview(request)).plan.history, []);
});

void test('同视点可多轮讨论，预览后驳回上游会阻止已预览的请求发出', async t => {
	const { ai, desk, model, request, send } = await studio(t);
	const a = await send(request, '门外是沈青。');
	const b = await send({ ...request, hint: '怎么敲门？' }, '先敲一下，停两秒。');
	assert.equal(b.history?.length, 2);
	const pending = await ai.preview({ ...request, hint: '然后呢？' });
	assert.equal(pending.plan.history?.length, 4);
	desk.patchCard(a.id, { rejected: true });
	await ai.generate(pending, () => {});
	assert.equal(desk.state.cards[0]!.status, 'error');
	assert.equal(model.sent.length, 2);
	assert.deepEqual((await ai.preview(request)).plan.history, []);
});
