import assert from 'node:assert/strict';
import test from 'node:test';
import { candidate, fixture } from './modelFixture';
import { novelSteps, stepFields, stepKind, type NovelBook, type NovelKind, type NovelNote } from '../../model';
import { novelAfter, novelChanged, novelStale, novelToolField, novelTools } from '..';
import { readNovelResponse } from '../response';

function note(kind: NovelKind, id: string, fields: Record<string, string>, order = 1): NovelNote {
	return { id, kind, fields, path: '测试作品/' + id + '.md', order, version: id + '-v1', links: {} };
}
const book = (...notes: NovelNote[]): NovelBook => ({ id: 'book', root: '测试作品', title: '潮汐', notes, status: {} });

void test('十步与世界观生成固定地址，所有辅助入口都只产生当前字段，点评没有写入项', async () => {
	const { preview, run, state, sent } = fixture();
	for (const step of [...novelSteps, 11 as const]) {
		const n = note(stepKind[step], 'target', { name: '主角', body: '海水退了。' });
		const b = book(n);
		const snapshot = JSON.stringify(b);
		const p = preview(b, { step, mode: 'full', count: 3 });
		assert.deepEqual(p.targets.map(t => t.field), stepFields[step].filter(k => k !== 'kind'));
		state.content = JSON.stringify(candidate(p));
		const result = await run(p);
		assert.equal(result.alts.length, 3);
		assert.equal(result.usage?.reportedUsage?.output, 7);
		assert.ok(result.alts.every(alt => alt.rows.every(row => !novelStale(b, row) && row.noteId === n.id)));
		for (const tool of novelTools[step]) {
			const assist = preview(b, { step, mode: 'assist', tool });
			assert.deepEqual(assist.targets.map(t => t.field), tool === 'review' ? [] : [novelToolField(step, tool)]);
		}
		assert.equal(JSON.stringify(b), snapshot);
	}
	assert.ok(sent.every(r => !r.tools.length && r.responseSchema && r.requestCapture?.containsLocalEvidence && r.usageKind === 'quick-action'));
});

void test('按对象补缺、指定条目、新实体和后置步骤，禁止按重名或无效编号覆盖', () => {
	const { preview } = fixture();
	for (const step of [3, 5, 7, 8, 9, 11] as const) {
		const fresh = preview(book(), { step, mode: 'full', newCount: 3 });
		assert.equal(new Set(fresh.targets.map(t => t.noteId)).size, 3);
		assert.equal(fresh.targets.filter(t => t.field === 'name').length, 3);
		assert.ok(fresh.targets.every(t => t.create && !t.before));
		const kind = stepKind[step];
		const b = book(note(kind, 'one', { name: '同名' }), note(kind, 'two', { name: '同名' }));
		const group = preview(b, { step, mode: 'full', all: true, fillOnly: true, newCount: 1 });
		assert.equal(new Set(group.targets.map(t => t.noteId)).size, 3);
		assert.equal(group.targets.filter(t => t.field === 'name').length, 1);
		const picked = preview(b, { step, mode: 'full', ids: ['two'] });
		assert.ok(picked.targets.every(t => t.noteId === 'two'));
		assert.throws(() => preview(b, { step, mode: 'full', ids: ['one', 'one'] }));
		assert.throws(() => preview(b, { step, mode: 'assist', noteId: 'deleted' }));
	}
	assert.throws(() => preview(book(), { step: 10, mode: 'full', newCount: 2 }), /逐章/u);
});

void test('选区使用确切偏移，重复句、光标和后改稿不会造成覆盖', () => {
	const { preview } = fixture();
	const n = note('chapter', 'chapter', { body: '钟响。钟响。💡' });
	const b = book(n);
	const selection = { from: 3, to: 6, text: '钟响。' };
	const req = { step: 10, mode: 'assist', tool: 'rewrite', selection } as const;
	const p = preview(b, req);
	const row = { ...p.targets[0]!, value: '潮退。' };
	assert.equal(novelAfter(row), '钟响。潮退。💡');
	assert.equal(novelAfter({ ...preview(b, { ...req, tool: 'continue' }).targets[0]!, value: '灯灭。' }), '钟响。钟响。灯灭。💡');
	const cursor = preview(b, { ...req, selection: { from: 3, to: 3, text: '' }, tool: 'continue' });
	assert.equal(novelAfter({ ...cursor.targets[0]!, value: '雨停。' }), '钟响。雨停。钟响。💡');
	assert.throws(() => preview(b, { ...req, selection: { from: 7, to: 7, text: '' } }));
	assert.throws(() => preview(b, { ...req, selection: { ...selection, text: '雨停。' } }));
	n.fields.name = '新标题';
	n.version = 'new';
	assert.equal(novelStale(b, row), false);
	n.fields.body = '有人推开门。' + n.fields.body;
	assert.equal(novelStale(b, row), true);
	assert.equal(novelStale(book(), row), true);
	assert.ok(novelChanged(b, p.sources).length > 0);
});

void test('正文资料限定本章和人物已知事实，排除旧证据、跨章规划、未来章节以及其他书', async () => {
	const { preview, state, run, sent } = fixture();
	const previous = note('chapter', 'previous', { body: '警铃响了。' }, 1);
	const current = note('chapter', 'current', { body: '海水退了。' }, 2);
	const future = note('chapter', 'future', { body: '第八章秘密' }, 8);
	const n = note('person', 'p1', { name: '叶沐', profile: '档案中的结局' });
	const scene = note('scene', 's1', { name: '潮汐', plan: '本章规划', events: '本章事件' });
	scene.links = { chapters: ['current'], pov: ['p1'] };
	const later = note('scene', 's2', { plan: '未来计划', events: '跨章泄漏' });
	later.links = { chapters: ['current', 'future'] };
	const memory = note('memory', 'known', { state: '确认变化', knownBy: '叶沐', confirmed: 'true', sourceVersion: previous.version, evidence: '警铃响了。' });
	memory.links.chapters = ['previous'];
	Object.assign(memory, { witnesses: [['p1', '叶沐']] });
	const b = book(previous, current, future, n, scene, later, memory,
		{ ...memory, id: 'old', fields: { ...memory.fields, sourceVersion: 'old', state: '作废版本' } },
		{ ...memory, id: 'unknown', fields: { ...memory.fields, knownBy: '他人', state: '他人所知' } });
	const p = preview(b, { step: 10, mode: 'assist', noteId: 'current', tool: 'continue',
		refs: [{ noteId: 'future', field: 'body' }, { noteId: 'p1', field: 'profile' }],
		retrieved: [{ noteId: 's2', field: 'events' }, { noteId: 'previous', field: 'body' }],
		attachments: [{ bookId: 'other', label: '其他书', text: '别书候选' }] });
	state.content = JSON.stringify(candidate(p));
	await run(p);
	const raw = sent[0]!.messages[0]!.content;
	for (const text of ['本章事件', '本章规划', '确认变化', '海水退了。']) assert.ok(raw.includes(text));
	assert.doesNotMatch(raw, /第八章秘密|档案中的结局|跨章泄漏|未来计划|别书候选|作废版本|他人所知|\.md/u);
	assert.equal(p.targets.length, 1);
	previous.version = '后改';
	assert.ok(novelChanged(b, p.sources).some(s => s.source === 'memory'));
	b.status[9] = 'skip';
	assert.ok(!preview(b, p.request).sources.some(s => s.text === '本章规划'));
});

void test('记录提取只读本章，证据须连续且唯一，不允许模型指定确认状态和来源版本', () => {
	const { preview } = fixture();
	const b = book(note('chapter', 'ch', { body: '潮退。警铃响了。潮退。' }), note('guide', 'guide', { style: '不得混入记录' }));
	const p = preview(b, { step: 10, mode: 'memory', count: 3 });
	assert.deepEqual(p.sources.map(s => s.text), ['潮退。警铃响了。潮退。']);
	assert.equal(p.request.count, 1);
	for (const evidence of ['潮退。', '捏造的证据']) {
		assert.throws(() => readNovelResponse(p, JSON.stringify(candidate(p, { evidence }))), /证据/u);
	}
	const result = readNovelResponse(p, JSON.stringify(candidate(p, { evidence: '警铃响了。' })));
	assert.ok(result.alts[0]!.rows.every(r => r.chapterId === 'ch' && r.kind === 'memory' && !['confirmed', 'sourceVersion'].includes(r.field)));
});

void test('严格拒绝额外地址、错序、缺项、空白、控制标记和嵌入链接', () => {
	const { preview } = fixture();
	const plan = preview(book(note('premise', 'p', {})), { step: 1, mode: 'full' });
	const good = candidate(plan);
	const rows = good.alts[0]!.rows;
	for (const bad of [
		{ ...good, path: '新路径' }, { alts: [] }, { alts: [{ rows: rows.slice(1) }] },
		{ alts: [{ rows: rows.map(r => ({ ...r, n: 1 })) }] }, { alts: [{ rows: rows.map(r => ({ ...r, path: '别的文件' })) }] },
		...['', '   ', '[[别的笔记]]', '<!-- snowflake:section:body:end -->', '一、二、三、四、五、六、七'].map(titles => candidate(plan, { titles })),
	]) assert.throws(() => readNovelResponse(plan, JSON.stringify(bad)));
	assert.throws(() => readNovelResponse(plan, JSON.stringify(good).slice(0, -2)));
});

void test('先保留必要原文，再裁去较早讨论。超长选区不静默截断', () => {
	const { preview, state } = fixture();
	state.contextWindow = 4096;
	const n = note('chapter', 'ch', { body: '日落。' });
	const b = book(n);
	const p = preview(b, { step: 10, mode: 'assist', history: [{ role: 'user', text: '早先的讨论'.repeat(5000) }] });
	assert.ok(p.omitted.some(line => line.includes('讨论')));
	assert.deepEqual(p.history, []);
	assert.equal(p.request.history?.length, 1);
	assert.ok(p.maxTokens + p.inputTokens < state.contextWindow);
	const text = n.fields.body = '日落。'.repeat(5000);
	assert.throws(() => preview(b, { step: 10, mode: 'assist', selection: { from: 0, to: text.length, text } }), /容量/u);
});

void test('讨论与点评流式返回纯文本，保留问答顺序和作者显式引用，不产生可写入项', async () => {
	const { preview, run, sent, state } = fixture();
	state.content = '这是简短讨论。';
	const b = book(note('premise', 'p', { pitch: '一座小岛' }));
	const p = preview(b, { step: 1, mode: 'discuss', history: [{ role: 'user', text: '谁遇到了风暴？' }, { role: 'assistant', text: '岛上的人。' }],
		attachments: [{ label: '待审候选', text: '渔船归港' }], hint: '写什么？' });
	const previewText: string[] = [];
	const result = await run(p, { onText: value => previewText.push(value) });
	assert.equal(result.alts.length, 0);
	assert.deepEqual(previewText, [state.content.slice(0, -2), state.content]);
	assert.match(sent[0]!.messages[0]!.content, /渔船归港.*谁遇到了风暴.*岛上的人/u);
	assert.equal(sent[0]!.responseSchema, undefined);
	const review = await run(preview(b, { step: 1, mode: 'review' }));
	assert.equal(review.alts.length, 0);
	assert.equal(sent[1]!.usageKind, 'review');
});

void test('发送前和实际接收地址均要复核，权限撤销、预览篡改和重放均被阻止', async () => {
	const b = book(note('premise', 'p', {}));
	for (const change of ['receiver', 'base', 'authorization', 'mutate', 'credential']) {
		const { preview, run, state, sent, settings } = fixture();
		const p = preview(b, { step: 1, mode: 'full' });
		state.content = JSON.stringify(candidate(p));
		if (change === 'receiver') state.endpoint = 'https://models.example/other';
		if (change === 'base') state.base = 'https://new.example/v1';
		if (change === 'mutate') p.targets[0]!.noteId = 'other';
		if (change === 'credential') settings.communication.credentialIds.test = 'new';
		let verified = 0;
		await assert.rejects(run(p, { verify: async () => change !== 'authorization' || ++verified === 1 }));
		assert.equal(sent.length, 0);
		await assert.rejects(run(p));
	}
});

void test('无原生 JSON 支持也校验，取消和截断后不交付候选，实际发送才通知', async () => {
	const { preview, run, state, sent, controller } = fixture();
	const b = book(note('premise', 'p', {}));
	const make = () => preview(b, { step: 1, mode: 'assist', field: 'pitch' });
	state.structured = false;
	state.content = JSON.stringify(candidate(make()));
	state.stop = 'limit';
	await assert.rejects(run(make()), /未完整/u);
	assert.equal(sent[0]!.responseSchema, undefined);
	state.stop = 'end';
	state.cancelled = false;
	let dispatched = 0;
	await assert.rejects(run(make(), { onDispatch: () => dispatched++, onText: text => {
		assert.doesNotMatch(text, /内部思考|value/u);
		controller.abort();
	} }), { name: 'AbortError' });
	assert.equal(dispatched, 1);
	assert.ok(state.cancelled);
});

void test('全书审读跨章引用有据记录和关联设定，无写入项，选区及局部点评不能扩大范围', async () => {
	const { preview, state, run, sent } = fixture();
	const a = note('chapter', 'a', { name: '潮来', body: '汽笛响了一次。' }, 1);
	const b = note('chapter', 'b', { name: '潮退', body: '船驶出港口。' }, 2);
	const scene = note('scene', 's', { name: '登船', events: '码头发生争执。', plan: '错过发船。' });
	const person = note('person', 'p', { name: '叶沐', profile: '早年曾在码头做工。' });
	const world = note('world', 'w', { name: '旧码头', desc: '凌晨关闭。' });
	scene.links = { chapters: ['a', 'b'], cast: ['p'], pov: ['p'], place: ['w'] };
	const memory = note('memory', 'm', { evidence: '船驶出港口。', state: '离港', knownBy: '其他角色', confirmed: 'true', sourceVersion: b.version });
	memory.links.chapters = ['b'];
	const f = book(b, person, scene, a, world, memory);
	const r = { step: 10, mode: 'review', all: true, noteId: a.id } as const;
	const p = preview(f, r);
	assert.deepEqual(p.targets, []);
	assert.deepEqual(p.coverage, { chapters: 2, full: 2, excerpts: 0, records: 1 });
	assert.deepEqual(p.sources.filter(s => s.field === 'body').map(s => s.noteId), ['a', 'b']);
	assert.ok(p.sources.every(s => s.source !== 'target'));
	assert.equal(p.sources[0]!.field, 'evidence');
	assert.match(p.sources[0]!.label, /第 2 章.*潮退/u);
	for (const text of ['离港', '码头发生争执。', '早年曾在码头做工。', '凌晨关闭。']) assert.ok(p.sources.some(s => s.text === text));
	state.content = '按章节核对汽笛与航次。';
	const result = await run(p);
	assert.deepEqual(result.alts, []);
	assert.match(sent[0]!.system!, /全书只读审读/u);
	assert.match(sent[0]!.messages[0]!.content, /"完整正文":2/u);
	assert.throws(() => preview(f, { ...r, selection: { from: 0, to: 2, text: '汽笛' } }), /选区/u);
	assert.throws(() => preview(f, { ...r, pov: person.id }), /视点/u);
	const local = preview(f, { ...r, mode: 'assist', tool: 'review' });
	assert.equal(local.coverage, undefined);
	assert.ok(!local.sources.some(s => s.noteId === 'b' || s.noteId === 'm'));
});

void test('排除整章会同时排除其记录、跨章场景和重复检索，摘要中保留缺章原因且模型收不到隐藏标题', async () => {
	const { preview, state, run, sent } = fixture();
	const a = note('chapter', 'a', { name: '潮来', body: '汽笛。' }, 1);
	const b = note('chapter', 'b', { name: '保密结局', body: '船失踪。' }, 2);
	const c = note('chapter', 'c', { name: '只读旧稿', body: '旧版本。' }, 3);
	c.readOnly = '内容损坏';
	const d = note('chapter', 'd', { name: '空稿' }, 4);
	const scene = note('scene', 'scene', { events: '秘密场景。' });
	scene.links.chapters = ['a', 'b'];
	const memory = note('memory', 'm', { summary: '结局提前。', evidence: '船失踪。', confirmed: 'true', sourceVersion: b.version });
	memory.links.chapters = ['b'];
	const f = book(a, b, c, d, scene, memory);
	const r = { step: 10, mode: 'review', all: true } as const;
	const id = preview(f, r).sources.find(s => s.noteId === b.id)!.id;
	const p = preview(f, { ...r, exclude: [id], retrieved: [{ noteId: 'b', field: 'body', text: '船失踪' }],
		refs: [{ noteId: 'm', field: 'summary' }, { noteId: 'scene', field: 'events' }, { noteId: 'c', field: 'body' }] });
	assert.deepEqual(p.coverage, { chapters: 4, full: 1, excerpts: 0, records: 0 });
	assert.ok(p.sources.every(s => s.noteId === 'a'));
	assert.match(p.omitted.join('\n'), /保密结局.*作者已排除/u);
	assert.match(p.omitted.join('\n'), /只读旧稿.*只读/u);
	assert.match(p.omitted.join('\n'), /空稿.*正文为空/u);
	state.content = '仅依据第一章。';
	await run(p);
	assert.doesNotMatch(sent[0]!.messages[0]!.content, /保密结局|船失踪|旧版本|空稿|秘密场景|结局提前/u);
});

void test('长章无法装入时保留命中摘录并逐章说明缺口，完全没有可读材料时阻止调用', async () => {
	const { preview, state, run, sent } = fixture();
	state.contextWindow = 4096;
	const large = note('chapter', 'a', { name: '超长章节', body: '落日。'.repeat(5000) + '渔船靠岸。' }, 1);
	const small = note('chapter', 'b', { name: '极短章节', body: '雾散。' }, 2);
	const r = { step: 10, mode: 'review', all: true } as const;
	const p = preview(book(large, small), { ...r, retrieved: [{ noteId: large.id, field: 'body', text: '渔船靠岸。' }] });
	assert.deepEqual(p.coverage, { chapters: 2, full: 1, excerpts: 1, records: 0 });
	assert.match(p.omitted.join('\n'), /容量不足.*超长章节/u);
	assert.ok(p.sources.some(s => s.source === 'retrieved' && s.text === '渔船靠岸。'));
	assert.ok(p.inputTokens + p.maxTokens < state.contextWindow);
	const empty = preview(book(large), r);
	assert.deepEqual(empty.coverage, { chapters: 1, full: 0, excerpts: 0, records: 0 });
	await assert.rejects(run(empty), /未纳入任何章节/u);
	assert.equal(sent.length, 0);
});

void test('正文证据重复时，全书审读、单章创作和旧卡检查都不再把它视为有据记录', () => {
	const { preview } = fixture();
	const prior = note('chapter', 'a', { body: '潮来。' }, 1);
	const next = note('chapter', 'b', { body: '退潮。' }, 2);
	const memory = note('memory', 'm', { evidence: '潮来。', summary: '第一轮警报。', sourceVersion: prior.version, confirmed: 'true' });
	memory.links.chapters = ['a'];
	const f = book(prior, next, memory);
	const r = { step: 10, mode: 'review', all: true } as const;
	const original = preview(f, r);
	assert.equal(original.coverage!.records, 1);
	prior.fields.body = '潮来。潮来。';
	assert.equal(preview(f, r).coverage!.records, 0);
	assert.ok(!preview(f, { step: 10, mode: 'assist', noteId: next.id }).sources.some(s => s.noteId === 'm'));
	assert.ok(novelChanged(f, original.sources).some(s => s.noteId === memory.id));
});

void test('自建端点未上报模型容量时预览与发送预算一致，真实限额缩小时仍拒绝', async () => {
	const {preview, run, models, state, sent} = fixture();
	const input = book(note('premise', 'start', {pitch: '钟楼停了。'}));
	models.contextLimits = () => ({contextWindow: 0, maxTokens: 0});
	const approved = preview(input, {step: 1, mode: 'full'});
	state.content = JSON.stringify(candidate(approved));
	await run(approved);
	const stale = preview(input, {step: 1, mode: 'full'});
	models.contextLimits = () => ({contextWindow: 512, maxTokens: 32});
	await assert.rejects(run(stale), /重新预览/u);
	assert.equal(sent.length, 1);
});
