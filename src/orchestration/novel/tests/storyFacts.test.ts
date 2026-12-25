import assert from 'node:assert/strict';
import test from 'node:test';
import { BookEdit } from '../edit';
import { readMarkdown } from '../format/markdown';
import { fromFiles, readBook } from '../library';
import { notesOf, type NovelBook } from '../model';
import { factVisible, isRecordPath, isStoryFact, recordIsCurrent, recordKnownBy, validFactRange } from '../records';
import { memoryDrive, testBook } from './memoryDrive';

function setup() {
	const edit = new BookEdit(testBook());
	const first = notesOf(edit.book, 'chapter')[0]!;
	edit.field(first.id, 'body', '林舟收到怀表。沈青看见钟楼停摆。');
	edit.add('person', {name: '林舟'}, 'lin');
	edit.add('person', {name: '沈青'}, 'shen');
	for (let i = 2; i <= 5; i++) edit.add('chapter', {name: '第 ' + i + ' 章', body: '正文 ' + i}, 'ch' + i);
	const base = edit.plan('建立章节').final;
	const chapter = notesOf(base.book, 'chapter')[0]!;
	const common = {knownBy: '林舟', evidence: '林舟收到怀表', sourceVersion: chapter.version, confirmed: 'true'};
	const writes = new BookEdit(base);
	writes.add('memory', {...common, summary: '怀表与钟楼'}, 'summary', chapter.id);
	const watch = writes.add('memory', {...common, fact: 'true', summary: '怀表在林舟手中',
		when: '四年前的初雪\n钟楼敲响十二下时', starts: 'ch3', learned: 'ch4', ends: 'ch5'}, undefined, chapter.id);
	const tower = writes.add('memory', {...common, fact: 'true', summary: '钟楼停摆',
		knownBy: '沈青', evidence: '沈青看见钟楼停摆'}, undefined, chapter.id);
	const final = writes.plan('同章确认两项事实').final;
	return {base, final, first: chapter.id, watch: watch.id, tower: tower.id};
}

const find = (book: NovelBook, id: string) => book.notes.find(n => n.id === id)!;

void test('章节总记录与同章的多份独立事实分开保存，重开后各自保有证据和知情范围', async () => {
	const {final, watch, tower} = setup();
	const {drive} = memoryDrive(final.files);
	const {book} = await readBook(drive, final.book.root);
	const note = find(book, watch), other = find(book, tower), summary = find(book, 'summary');
	const records = notesOf(book, 'memory');
	assert.equal(new Set(records.map(n => n.path)).size, 3);
	assert.ok(records.every(n => isRecordPath(book.root, n.path) && recordIsCurrent(book, n)));
	assert.equal(records.filter(isStoryFact).length, 2);
	assert.ok(!isStoryFact(summary));
	assert.equal(note.fields.when, '四年前的初雪\n钟楼敲响十二下时');
	assert.equal(other.fields.evidence, '沈青看见钟楼停摆');
	assert.ok(recordKnownBy(book, note, 'lin') && !recordKnownBy(book, note, 'shen'));
	assert.ok(recordKnownBy(book, other, 'shen') && !recordKnownBy(book, other, 'lin'));
	const edit = new BookEdit(final);
	edit.field(tower, 'summary', '钟楼已停止报时');
	edit.field(tower, 'confirmed', 'true');
	const updated = edit.plan('仅调整第二项事实');
	assert.deepEqual(updated.batch.changes.map(c => c.path), [other.path]);
	assert.equal(updated.final.files.get(note.path), final.files.get(note.path));
	assert.equal(updated.final.files.get(summary.path), final.files.get(summary.path));
});

void test('发生时间不决定叙事顺序，限知视点需到知情章，失效章起停止提供', () => {
	const {final: {book}, watch, tower} = setup();
	const event = find(book, watch), other = find(book, tower);
	const chapters = notesOf(book, 'chapter');
	assert.deepEqual(chapters.map(c => factVisible(book, event, c)), [false, false, true, true, false]);
	assert.deepEqual(chapters.map(c => factVisible(book, event, c, true)), [false, false, false, true, false]);
	assert.deepEqual(chapters.map(c => factVisible(book, other, c, true)), [false, true, true, true, true]);
	assert.equal(factVisible(book, event), false);
	assert.equal(factVisible(book, other), true);
	assert.equal(factVisible(book, find(book, 'summary'), chapters[0]), true);
});

void test('生效、知情和失效章节需在同一书中按序存在，共用同一生效和知情章可用', () => {
	const {final, first, watch} = setup();
	assert.equal(validFactRange(final.book, first, {starts: 'ch2', learned: 'ch2', ends: 'ch4'}), true);
	assert.equal(validFactRange(final.book, first, {starts: 'ch4'}), true);
	assert.equal(validFactRange(final.book, 'ch5', {}), true);
	const errors: Record<string, string>[] = [
		{starts: first}, {starts: 'missing'}, {learned: 'lin'}, {ends: 'ch2'}, {ends: 'ch4'},
		{learned: 'ch2'}, {starts: 'ch5'}, {learned: 'ch5'}, {ends: 'missing'},
	];
	for (const invalid of errors) {
		const edit = new BookEdit(final);
		for (const [key, value] of Object.entries(invalid)) edit.field(watch, key, value);
		assert.equal(validFactRange(edit.book, first, edit.note(watch).fields), false);
		assert.throws(() => edit.plan('非法时间范围'), /章节/u);
	}
	assert.equal(validFactRange(final.book, first, {ends: 'ch2'}), false);
	const empty = new BookEdit(final);
	empty.field(watch, 'summary', '');
	assert.throws(() => empty.plan('空事实'), /事实/u);
});

void test('改名跟随章节身份，调整顺序、重复、删除、变更证据时只暂停受影响的记录', () => {
	const {final, first, watch, tower} = setup();
	const rename = new BookEdit(final);
	rename.field('ch4', 'name', '追溯');
	const moved = rename.plan('改名').final;
	assert.ok(factVisible(moved.book, find(moved.book, watch), find(moved.book, 'ch4'), true));
	const reorder = new BookEdit(moved);
	reorder.sort('ch4', -1);
	const swapped = reorder.plan('把知情章放到生效章之前').final;
	assert.equal(recordIsCurrent(swapped.book, find(swapped.book, watch)), false);
	assert.equal(recordIsCurrent(swapped.book, find(swapped.book, tower)), true);
	const amended = new BookEdit(final);
	amended.field(first, 'body', '林舟把怀表退回了。沈青看见钟楼停摆。');
	const changed = amended.plan('改写来源章').final;
	assert.equal(recordIsCurrent(changed.book, find(changed.book, watch)), false);
	for (const change of ['remove', 'duplicate', 'readOnly'] as const) {
		const book = structuredClone(final.book);
		const anchor = find(book, 'ch4');
		if (change === 'remove') book.notes = book.notes.filter(n => n !== anchor);
		else if (change === 'duplicate') anchor.order = find(book, 'ch2').order;
		else anchor.readOnly = '错误';
		const note = find(book, watch);
		assert.equal(recordIsCurrent(book, note), false);
		assert.equal(factVisible(book, note, find(book, 'ch3')), false);
		assert.equal(note.fields.summary, '怀表在林舟手中');
		assert.equal(recordIsCurrent(book, find(book, tower)), true);
	}
});

void test('事实时间与生效范围都受确认指纹保护，外部改稿保留内容并等待重新确认', () => {
	const {final, watch} = setup();
	const path = find(final.book, watch).path;
	const raw = readMarkdown(final.files.get(path)!);
	for (const change of [
		raw.write({'scribe-starts': 'ch2'}, raw.body),
		raw.write({'scribe-learned': 'ch3'}, raw.body),
		raw.write({'scribe-ends': ''}, raw.body),
		raw.write({}, raw.body.replace('四年前', '三年前')),
	]) {
		const changed = fromFiles(final.book.root, new Map(final.files).set(path, change));
		const fact = find(changed.book, watch);
		assert.equal(recordIsCurrent(changed.book, fact), false);
		assert.equal(factVisible(changed.book, fact, find(changed.book, 'ch4')), false);
		const edit = new BookEdit(changed);
		edit.field(watch, 'confirmed', 'true');
		const confirmed = edit.plan('重新核对').final;
		assert.equal(recordIsCurrent(confirmed.book, find(confirmed.book, watch)), true);
	}
});
