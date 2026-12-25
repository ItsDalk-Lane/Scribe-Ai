import test from 'node:test';
import assert from 'node:assert/strict';
import { BookEdit } from '../edit';
import { NovelJournal } from '../journal';
import { bookRoots, createBook, exportManuscript, fromFiles, readBook } from '../library';
import { currentNote, focusKey, linkedScenes, notesOf, novelSteps } from '../model';
import { checkConfirmed, confirmations } from '../progress';
import { recordIsCurrent } from '../records';
import { memoryDrive, testBook } from './memoryDrive';

void test('书架只发布完整项目，回读、中文导出、不越界不覆盖', async () => {
	const {drive, files} = memoryDrive();
	const root = '作品/测试';
	await createBook(drive, root, '时钟');
	assert.deepEqual(bookRoots(drive), [root]);
	await assert.rejects(createBook(drive, root, '时钟'));
	await assert.rejects(createBook(drive, root + '/子项目', '子项目'));
	await assert.rejects(createBook(drive, '../库外', '失败'));
	const {book} = await readBook(drive, root);
	assert.equal(book.title, '时钟');
	await exportManuscript(drive, book, 'md', '导出/时钟.md');
	assert.match(files.get('导出/时钟.md')!, /^# 时钟\n\n## 初稿/u);
	await assert.rejects(exportManuscript(drive, book, 'md', '导出/时钟.md'));
	await assert.rejects(exportManuscript(drive, book, 'txt', root + '/内部.txt'));
});

void test('十步逐项手写、前置条件、跳过第九步、外部变化与字段级复核', () => {
	let base = testBook();
	const initial = new BookEdit(base);
	assert.throws(() => initial.status(10, 'done'), /请先确认/u);
	assert.throws(() => initial.status(4, 'skip'));
	for (const step of novelSteps) {
		const edit = new BookEdit(base);
		if (step === 3) edit.add('person', {name: '林舟', role: '主角', goal: '找到寄件人'});
		if (step === 8) edit.add('scene', {name: '停摆'});
		const item = currentNote(edit.book, step)!;
		if (step === 9) edit.status(9, 'skip');
		else {
			edit.field(item.id, focusKey[step], '手写第 ' + step + ' 步\n\n保留段落');
			edit.status(step, 'done');
		}
		base = edit.plan('完成').final;
		assert.equal(base.book.status[step], step === 9 ? 'skip' : 'done');
	}
	assert.equal(base.book.status[1], 'done');
	const before = confirmations(base.book);
	const update = new BookEdit(base);
	const id = currentNote(base.book, 3)!.id;
	update.field(id, 'goal', '找到收件人');
	const {final} = update.plan('更新目标');
	const person = currentNote(final.book, 5)!;
	assert.equal(person.fields.goal, '找到收件人');
	assert.equal(person.fields.outline, '手写第 5 步\n\n保留段落');
	assert.equal(person.fields.profile, '手写第 7 步\n\n保留段落');
	assert.equal(final.book.status[5], 'review');
	assert.equal(final.book.status[1], 'done');
	assert.equal(final.book.status[10], 'todo');
	const external = checkConfirmed({...final.book, status: base.book.status}, before);
	assert.equal(external.status[7], 'review');
	assert.equal(external.status[4], 'done');
});

void test('明确绑定同名实体，跨章反查，拆分与合并、标题和分卷移动均不依赖序号', () => {
	const setup = new BookEdit(testBook());
	const a = setup.add('person', {name: '林舟'});
	const b = setup.add('person', {name: '林舟'});
	const s = setup.add('scene', {name: '来信', events: '停表'});
	const t = setup.add('scene', {name: '雨夜', cast: '林舟'});
	const first = currentNote(setup.book, 10)!;
	setup.field(first.id, 'body', '雨夜。\n\n收到怀表。');
	setup.link(s.id, 'cast', [b.id]);
	setup.link(s.id, 'chapters', [first.id]);
	setup.link(t.id, 'chapters', [first.id]);
	const base = setup.plan('建立关联').final;
	assert.notEqual(a.path, b.path);
	assert.deepEqual(currentNote(base.book, 8, s.id)?.links.cast, [b.id]);
	assert.equal(currentNote(base.book, 8, t.id)?.links.cast, undefined);
	const split = new BookEdit(base);
	const second = split.split(first.id, 5, '后半', [s.id]);
	const divided = split.plan('拆章').final;
	assert.equal(linkedScenes(divided.book, second.id)[0]?.id, s.id);
	assert.equal(linkedScenes(divided.book, first.id)[0]?.id, t.id);
	const move = new BookEdit(divided);
	move.link(t.id, 'chapters', [first.id, second.id]);
	move.move(second.id, base.book.root + '/50_正文/第二卷/倒转.md');
	move.field(b.id, 'name', '沈青');
	const moved = move.plan('分卷移动').final;
	assert.equal(currentNote(moved.book, 10, second.id)?.fields.name, '倒转');
	assert.equal(linkedScenes(moved.book, second.id).length, 2);
	assert.equal(currentNote(moved.book, 8, s.id)?.fields.cast, '沈青');
	const merge = new BookEdit(moved);
	merge.merge(first.id, second.id);
	const merged = merge.plan('合并').final;
	assert.equal(notesOf(merged.book, 'chapter').length, 1);
	assert.equal(linkedScenes(merged.book, first.id).length, 2);
	assert.match(currentNote(merged.book, 10)?.fields.body ?? '', /收到怀表/u);
});

void test('已确认事实与章节证据和确认版本绑定，后改记录或正文会失效', () => {
	const edit = new BookEdit(testBook());
	const chapter = currentNote(edit.book, 10)!;
	edit.field(chapter.id, 'body', '林舟收到怀表。');
	const base = edit.plan('正文').final;
	const record = new BookEdit(base);
	const fact = record.add('memory', {evidence: '收到怀表', knownBy: '林舟', state: '持有怀表',
		sourceVersion: currentNote(base.book, 10)!.version, confirmed: 'true'}, 'fact', chapter.id);
	record.add('guide', {intent: '写命运的循环'});
	const stored = record.plan('确认').final;
	const note = notesOf(stored.book, 'memory')[0]!;
	assert.equal(recordIsCurrent(stored.book, note), true);
	const rewrite = new BookEdit(stored);
	rewrite.field(chapter.id, 'body', '林舟拒收怀表。');
	assert.equal(recordIsCurrent(rewrite.plan('改写').final.book, note), false);
	stored.files.set(fact.path, stored.files.get(fact.path)!.replace('持有怀表', '退还怀表'));
	const external = fromFiles(stored.book.root, stored.files);
	assert.equal(recordIsCurrent(external.book, notesOf(external.book, 'memory')[0]!), false);
});

for (const fail of ['fourth', 'lost-receipt', 'manual-change']) {
	void test('批量写入中断、重开和有条件撤销 ' + fail, async () => {
		const base = testBook();
		const host = memoryDrive(base.files);
		const {book: {root, id}} = base;
		const edit = new BookEdit(base);
		for (let index = 0; index < 10; index++) edit.add('person', {name: '人物' + index});
		const {batch, final} = edit.plan('批量');
		const open = () => new NovelJournal(root, host.drive, host.store(root, id, 'journal'));
		if (fail === 'lost-receipt') host.failPublish(2);
		else host.failWrite(4);
		await assert.rejects(open().commit(batch), /simulated/u);
		const fresh = open();
		await fresh.load();
		assert.equal(fresh.data.pending?.id, batch.id);
		const path = batch.changes[0]!.path;
		if (fail === 'manual-change') {
			host.files.set(path, '作者补写');
			await assert.rejects(fresh.resume(), /已在其他/u);
			await fresh.keepWritten();
			assert.equal(host.files.get(path), '作者补写');
			assert.equal(fresh.data.recent[0]?.changes.length, 2);
			await fresh.undo(batch.id);
			assert.equal(host.files.get(path), '作者补写');
			return;
		}
		await fresh.resume();
		await fresh.commit(batch);
		assert.equal(host.writes(), batch.changes.length + Number(fail === 'fourth'));
		assert.deepEqual(host.files, final.files);
		const approved = host.files.get(path)!;
		host.files.set(path, '手改');
		await assert.rejects(fresh.undo(batch.id), /已在其他/u);
		assert.equal(host.files.get(path), '手改');
		host.files.set(path, approved);
		await fresh.undo(batch.id);
		assert.deepEqual(host.files, base.files);
	});
}
