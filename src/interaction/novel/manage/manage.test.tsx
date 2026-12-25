import { dispatchInDom, fireEvent, renderInDom } from '../../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { useSyncExternalStore } from 'react';
import type { NovelCard } from '../../../orchestration/novel/cards';
import { memoryDrive, testBook } from '../../../orchestration/novel/tests/memoryDrive';
import { notesOf } from '../../../orchestration/novel/model';
import { isStoryFact, recordIsCurrent, recordKnownBy } from '../../../orchestration/novel/records';
import type { ManageProps } from './actions';

const host = registerHooks({
	resolve: (id, context, next) => id === 'obsidian'
		? { url: 'test:novel-manage', format: 'commonjs', shortCircuit: true } : next(id, context),
	load: (url, context, next) => url === 'test:novel-manage'
		? { source: `Object.assign(global,{ HTMLElement:window.HTMLElement,Element:window.Element,Node:window.Node,
			MutationObserver:window.MutationObserver,getComputedStyle:window.getComputedStyle.bind(window),
			requestAnimationFrame:window.requestAnimationFrame.bind(window),cancelAnimationFrame:window.cancelAnimationFrame.bind(window) });
			exports.getLanguage=()=>'zh-CN'; exports.setIcon=exports.setTooltip=()=>{}; exports.Scope=class {};`,
			format: 'commonjs', shortCircuit: true } : next(url, context),
});
test.after(() => host.deregister());

async function fixture(t: TestContext) {
	const { NovelDesk } = await import('../../../orchestration/novel/desk');
	const { NovelManage } = await import('./index');
	const initial = testBook();
	const storage = memoryDrive(initial.files);
	const desk = await NovelDesk.open(storage.drive, storage.store, initial.book.root);
	t.after(() => desk.close());
	const chapter = () => notesOf(desk.book, 'chapter')[0]!;
	let closed = false;
	type Options = Pick<ManageProps, 'chapterId' | 'recordId'> & Partial<Pick<ManageProps, 'onAI'>>;
	function Panel({ panel, ...options }: Pick<ManageProps, 'panel'> & Options) {
		useSyncExternalStore(desk.subscribe, desk.getVersion);
		return <NovelManage desk={desk} panel={panel} onAI={() => assert.fail('Manual edit invoked AI')}
			onClose={() => { closed = true; }} onOpen={() => {}} onPanel={() => {}} {...options}/>;
	}
	function mount(panel: ManageProps['panel'], options: Options = {}) {
		const view = renderInDom(t, <Panel panel={panel} {...options}/>);
		const click = (label: string) => dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: label })));
		const type = (label: string, value: string) => dispatchInDom(() =>
			fireEvent.change(view.getByLabelText(label), { target: { value } }));
		return { view, click, type };
	}
	return { desk, storage, chapter, mount, closed: () => closed };
}

void test('metadata renaming, volume moves and manuscript export preserve the book identity and unsaved chapter text', async t => {
	const { desk, chapter, storage, mount } = await fixture(t);
	const { moveOrRename } = await import('./actions');
	const meta = notesOf(desk.book, 'meta')[0]!;
	const root = desk.book.root;
	await moveOrRename(desk, meta, '雨夜');
	assert.equal(desk.book.title, '雨夜');
	assert.equal(desk.book.root, root);
	const previous = chapter();
	const path = root + '/50_正文/第一卷/雨.md';
	await moveOrRename(desk, previous, path);
	assert.equal(chapter().path, path);
	assert.equal(chapter().id, previous.id);
	assert.equal(storage.files.has(previous.path), false);
	desk.edit(chapter().id, 'body', '正文尚未自动保存');
	const { click, type } = mount('export');
	type('库内路径', '导出/雨夜.md');
	click('导出正文');
	await setImmediate();
	assert.match(storage.files.get('导出/雨夜.md') ?? '', /# 雨夜\n\n## 雨\n\n正文尚未自动保存/u);
});

void test('manual guidance and confirmed records survive reopening, and stale chapter evidence cannot overwrite them', async t => {
	const { desk, chapter, storage } = await fixture(t);
	const { saveRecord, uniqueEvidence } = await import('./actions');
	const { NovelDesk } = await import('../../../orchestration/novel/desk');
	await saveRecord(desk, undefined, undefined, { intent: '保留悬念' });
	desk.edit(chapter().id, 'body', '停。林舟转身，表又停。');
	await desk.sync();
	const prior = chapter();
	assert.equal(uniqueEvidence(prior, '停。'), false);
	await assert.rejects(saveRecord(desk, undefined, prior, { summary: '停表', evidence: '停。' }));
	const fields = { summary: '停表', evidence: '表又停。', knownBy: '林舟' };
	await saveRecord(desk, undefined, prior, fields);
	const record = notesOf(desk.book, 'memory')[0]!;
	assert.equal(recordIsCurrent(desk.book, record), true);
	const other = await NovelDesk.open(storage.drive, storage.store, desk.book.root);
	assert.equal(notesOf(other.book, 'guide')[0]?.fields.intent, '保留悬念');
	assert.equal(notesOf(other.book, 'memory')[0]?.fields.knownBy, '林舟');
	await other.close();
	desk.edit(prior.id, 'body', '停。沈青转身，表又停。');
	await desk.sync();
	assert.equal(recordIsCurrent(desk.book, record), false);
	await assert.rejects(saveRecord(desk, record, prior, fields));
});

void test('unconfirmed management changes survive a close attempt and a failed save', async t => {
	const { storage, mount, closed } = await fixture(t);
	const { view, click, type } = mount('author');
	type('创作意图', '保留悬念');
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: '关闭' })));
	assert.equal(closed(), false);
	click('返回');
	storage.failWrite(storage.writes() + 1);
	click('保存');
	await setImmediate();
	assert.equal(closed(), false);
	assert.equal(view.getByLabelText<HTMLTextAreaElement>('创作意图').value, '保留悬念');
});

void test('rechecking changes from another window preserves unrelated external fields and the active edit', async t => {
	const { desk, mount } = await fixture(t);
	const { saveRecord } = await import('./actions');
	await saveRecord(desk, undefined, undefined, { intent: '爱与代价', style: '短句' });
	const guide = notesOf(desk.book, 'guide')[0]!;
	const { view, click, type } = mount('author');
	type('创作意图', '保留悬念');
	await saveRecord(desk, guide, undefined, { intent: '其他窗口的修改', style: '克制的长句' });
	await setImmediate();
	assert.equal(view.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled, true);
	assert.equal(view.getByLabelText<HTMLTextAreaElement>('文风').value, '克制的长句');
	assert.equal(view.getByLabelText<HTMLTextAreaElement>('创作意图').value, '保留悬念');
	click('我已核对最新版本');
	click('保存');
	await setImmediate();
	assert.equal(notesOf(desk.book, 'guide')[0]!.fields.style, '克制的长句');
	assert.equal(notesOf(desk.book, 'guide')[0]!.fields.intent, '保留悬念');
});

void test('an interrupted journal remains recoverable without trying to flush drafts first', async t => {
	const { storage, desk, mount } = await fixture(t);
	storage.failWrite(storage.writes() + 1);
	await assert.rejects(desk.apply('创建人物', edit => edit.add('person', { name: '林舟' })));
	assert.ok(desk.journal.data.pending);
	const { click } = mount('recovery');
	await setImmediate();
	click('继续未完成项');
	await setImmediate();
	assert.equal(desk.journal.data.pending, undefined);
	assert.equal(notesOf(desk.book, 'person')[0]?.fields.name, '林舟');
});

void test('draft conflicts show both versions and require a separate explicit resolution', async t => {
	const { storage, desk, mount, chapter } = await fixture(t);
	const path = chapter().path;
	desk.edit(chapter().id, 'body', '手写原文');
	storage.files.set(path, storage.files.get(path)! + '\n外部改写');
	await assert.rejects(desk.sync());
	const { click, view } = mount('conflict');
	assert.ok(view.getByText('手写原文'));
	assert.match(view.container.textContent ?? '', /外部改写/u);
	click('保留当前笔记');
	assert.equal(desk.dirty, true);
	click('确认 · 保留当前笔记');
	await setImmediate();
	assert.equal(desk.dirty, false);
	assert.match(storage.files.get(path) ?? '', /外部改写/u);
});

void test('adopted work links back to changed evidence and identifies overwritten fields, missing records and merged chapters', async t => {
	const { desk, chapter, mount } = await fixture(t);
	const { NovelManage } = await import('./index');
	const { saveRecord } = await import('./actions');
	const { impactRows } = await import('./Impact');
	const { previewAdoption } = await import('../../../orchestration/novel/adopt');
	const first = chapter();
	const [originId, targetId] = await desk.apply('增加后两章', edit => [
		edit.add('chapter', { name: '雨夜', body: '林舟打开了门。' }).id,
		edit.add('chapter', { name: '钟声', body: '钟响。' }).id,
	] as const);
	const origin = desk.book.notes.find(note => note.id === originId)!;
	const target = desk.book.notes.find(note => note.id === targetId)!;
	await saveRecord(desk, undefined, origin, { summary: '开门', evidence: '林舟打开了门。' });
	const memory = notesOf(desk.book, 'memory')[0]!;
	const bookId = desk.book.id;
	const card: NovelCard = {
		id: 'card', bookId, branch: 0, started: 1, session: 'session', status: 'complete', model: '', receiver: '',
		text: '', inputTokens: 0, omitted: [], request: { mode: 'assist', step: 10, noteId: targetId, field: 'body' },
		sources: ['summary', 'evidence'].map(field => ({
			id: field, noteId: memory.id, field, version: memory.version, source: 'memory', text: memory.fields[field]!, label: field,
		})),
		alts: [{ label: '', rows: [{ bookId, noteId: targetId, field: 'body', kind: 'chapter', op: 'set', label: '',
			before: target.fields.body!, value: '门外钟响。', version: target.version, create: false }] }],
	};
	desk.putCard(card);
	const preview = previewAdoption(desk.base, card, []);
	assert.equal(preview.error, undefined);
	await desk.accept(card.id, preview.digest);
	const check = () => impactRows(desk.book, desk.state.cards, desk.journal.data.accepted);
	assert.equal(check().origins.length, 0);
	desk.edit(originId, 'body', '开门的人是沈青。');
	await desk.sync();
	const rows = check().origins;
	assert.equal(rows.length, 1);
	assert.equal(rows[0]?.targets.get(targetId)?.fields.get('body')?.modified, false);
	const opened: string[] = [];
	const view = renderInDom(t, <NovelManage desk={desk} panel="records" chapterId={originId}
		onOpen={id => opened.push(id)} onClose={() => {}} onAI={() => {}} onPanel={() => {}}/>);
	assert.ok(view.getByText('正文 · 与采纳稿一致'));
	for (const path of [memory.path, origin.path, target.path]) dispatchInDom(() => fireEvent.click(view.getByText(path)));
	assert.deepEqual(opened, [memory.id, originId, targetId]);
	desk.edit(targetId, 'body', '作者手写此处。');
	await desk.sync();
	assert.equal(check().origins[0]?.targets.get(targetId)?.fields.get('body')?.modified, true);
	await desk.apply('合章', edit => edit.merge(first.id, originId));
	assert.equal(check().missingRecords.size, 1);
	const record = mount('records').view;
	assert.match(record.container.textContent ?? '', /故事记录来源缺失 · 1/u);
	assert.ok(record.getByText('正文 · 采纳后已修改'));
	const withoutMemory = { ...desk.book, notes: desk.book.notes.filter(n => n.id !== memory.id) };
	assert.equal(impactRows(withoutMemory, [card], desk.journal.data.accepted).missingRecords.size, 1);
	assert.equal(impactRows(withoutMemory, [], desk.journal.data.accepted).origins.length, 0);
	assert.equal(impactRows(withoutMemory, [card], []).origins.length, 0);
});

void test('same-chapter facts keep separate identities, evidence and witnesses without replacing the chapter record', async t => {
	const { desk, chapter, mount, closed } = await fixture(t);
	const { saveRecord, relatedRecord } = await import('./actions');
	const person = await desk.apply('加入角色', edit => edit.add('person', { name: '林舟' }));
	desk.edit(chapter().id, 'body', '林舟收下怀表。沈青登上钟楼。');
	await desk.sync();
	const aggregate = await saveRecord(desk, undefined, chapter(), { summary: '两人分开', evidence: '林舟收下怀表。', knownBy: '沈青' });
	const facts = () => notesOf(desk.book, 'memory').filter(isStoryFact);
	const { view, click, type } = mount('records');
	const value = (label: string) => view.getByLabelText<HTMLTextAreaElement>(label).value;
	click('添加事实');
	click('带入本章摘要');
	assert.equal(value('事实内容'), '两人分开');
	assert.equal(value('人物知情范围'), '');
	assert.equal(value('原文证据'), '');
	type('事实内容', '林舟持有怀表');
	type('人物知情范围', '林舟');
	type('故事发生时间', '深夜');
	assert.equal(view.getByRole<HTMLButtonElement>('button', { name: '核对并确认这条事实' }).disabled, true);
	type('原文证据', '林舟收下怀表。');
	click('核对并确认这条事实');
	await setImmediate();
	assert.equal(closed(), false);
	const first = facts()[0]!;
	assert.equal(first.fields.when, '深夜');
	assert.equal(recordKnownBy(desk.book, first, person.id), true);
	click('添加事实');
	assert.equal(value('事实内容'), '');
	type('事实内容', '沈青在钟楼');
	type('原文证据', '沈青登上钟楼。');
	click('核对并确认这条事实');
	await setImmediate();
	const second = facts().find(item => item.id !== first.id)!;
	assert.equal(facts().length, 2);
	assert.notEqual(first.path, second.path);
	assert.equal(recordKnownBy(desk.book, second, person.id), false);
	assert.equal(relatedRecord(desk.book, chapter()).note?.id, aggregate);
	assert.equal(relatedRecord(desk.book, chapter()).duplicate, false);
	desk.edit(chapter().id, 'body', '林舟拒收怀表。沈青登上钟楼。');
	await desk.sync();
	await setImmediate();
	dispatchInDom(() => fireEvent.click(view.getByText('林舟持有怀表')));
	assert.equal(value('原文证据'), '林舟收下怀表。');
	type('事实内容', '怀表仍在门外');
	type('原文证据', '林舟拒收怀表。');
	click('核对并确认这条事实');
	await setImmediate();
	assert.equal(facts().length, 2);
	const revised = facts().find(item => item.id === first.id)!;
	assert.equal(revised.fields.summary, '怀表仍在门外');
	assert.equal(recordIsCurrent(desk.book, revised), true);
	assert.equal(recordIsCurrent(desk.book, second), false);
	click('章节总记录');
	assert.equal(value('本章摘要'), '两人分开');
});

void test('opening a specific fact follows the linked chapter and protects chapter ranges when the book is reordered', async t => {
	const { desk, chapter, mount } = await fixture(t);
	const { saveRecord, chapterSequence } = await import('./actions');
	desk.edit(chapter().id, 'body', '表盖刻着日期。');
	await desk.sync();
	const [starts, learned, ends] = await desk.apply('追加三章', edit => [
		edit.add('chapter', { name: '第二章' }).id, edit.add('chapter', { name: '第三章' }).id,
		edit.add('chapter', { name: '第四章' }).id,
	] as const);
	const fields = { fact: 'true', summary: '表盖有字', evidence: '表盖刻着日期。', starts, learned, ends };
	await assert.rejects(saveRecord(desk, undefined, chapter(), { ...fields, ends: learned }));
	const recordId = await saveRecord(desk, undefined, chapter(), fields);
	const original = desk.book.notes.find(note => note.id === recordId)!;
	const { view, type } = mount('records', { recordId, chapterId: ends });
	assert.equal(view.getByLabelText<HTMLTextAreaElement>('事实内容').value, '表盖有字');
	assert.match(view.getByLabelText('生效章（含）').textContent ?? '', /第二章/u);
	assert.match(view.getByLabelText('知情起始章（含）').textContent ?? '', /第三章/u);
	assert.match(view.getByLabelText('失效章（不含）').textContent ?? '', /第四章/u);
	type('故事发生时间', '夜半');
	const sequence = chapterSequence(desk.book);
	await desk.apply('调整章序', edit => edit.sort(ends, -1));
	await setImmediate();
	assert.equal(view.getByRole<HTMLButtonElement>('button', { name: '核对并确认这条事实' }).disabled, true);
	assert.ok(view.getByText('我已核对最新版本'));
	assert.equal(view.getByLabelText<HTMLInputElement>('故事发生时间').value, '夜半');
	await assert.rejects(saveRecord(desk, original, chapter(), { ...fields, ends: '' }, sequence));
});

void test('AI extraction is explicit for a fact and cannot discard a manually edited draft', async t => {
	const { desk, chapter, mount } = await fixture(t);
	const calls: unknown[] = [];
	desk.edit(chapter().id, 'body', '雨停了。');
	await desk.sync();
	const { view, click, type } = mount('records', { onAI: (...args) => calls.push(args) });
	click('提取本章变化');
	await setImmediate();
	click('AI 提取独立事实');
	await setImmediate();
	click('添加事实');
	click('AI 提取独立事实');
	await setImmediate();
	type('事实内容', '大雨已停');
	assert.equal(view.getByRole<HTMLButtonElement>('button', { name: 'AI 提取独立事实' }).disabled, true);
	assert.equal(view.getByRole<HTMLButtonElement>('button', { name: '章节总记录' }).disabled, true);
	assert.deepEqual(calls, [[chapter().id], [chapter().id, true], [chapter().id, true]]);
	assert.equal(notesOf(desk.book, 'memory').length, 0);
});

void test('an unregistered witness gains access only when the author rechecks the unchanged fact', async t => {
	const { desk, chapter, mount } = await fixture(t);
	const { saveRecord } = await import('./actions');
	desk.edit(chapter().id, 'body', '沈青听见了一声轻响。');
	await desk.sync();
	const recordId = await saveRecord(desk, undefined, chapter(), {
		fact: 'true', summary: '沈青听见了动静', evidence: '沈青听见了一声轻响。', knownBy: '沈青',
	});
	const person = await desk.apply('新建人物', edit => edit.add('person', { name: '沈青' }));
	const current = () => desk.book.notes.find(note => note.id === recordId)!;
	assert.equal(recordKnownBy(desk.book, current(), person.id), false);
	const { click } = mount('records', { recordId });
	click('核对并确认这条事实');
	await setImmediate();
	assert.equal(recordKnownBy(desk.book, current(), person.id), true);
});
